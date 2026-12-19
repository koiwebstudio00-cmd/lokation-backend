import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { abrirConversacion, derivar } from "../src/modules/agent/service.js";
import { runWithContext } from "../src/lib/prisma.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";
import { buildTestApp } from "./http-app.js";

describe.runIf(DB_AVAILABLE)("Etapas del CRM", () => {
  const app = buildTestApp();
  const db = adminDb;
  const base = "/v1/leads";
  async function sesion(email: string) {
    const client = request.agent(app);
    const { body } = await client.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return {
      get: (url: string) => client.get(base + url),
      patch: (url: string) => client.patch(base + url).set("x-csrf-token", body.csrf_token),
      post: (url: string) => client.post(base + url).set("x-csrf-token", body.csrf_token)
    };
  }
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: typeof a;
  let admin: Awaited<ReturnType<typeof sesion>>;
  let vendedor: typeof admin, vecino: typeof admin, externo: typeof admin, community: typeof admin;
  let par: string;
  const alta = (nombre = "Nueva") => db().lead.create({ data: {
    tenantId: a.tenant.id, canal: "manual", assignedTo: a.agente.id, nombre, mensaje: "Consulta"
  } });
  const cambio = (etapa: string, version = 1) => ({ etapa, version, operacion_id: randomUUID() });
  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("etapas-a");
    b = await seedTenantWithUsers("etapas-b");
    const nuevo = (rol: "agente" | "community") => db().user.create({ data: {
      tenantId: a.tenant.id, nombre: rol, rol, email: rol + "@par.test", passwordHash: a.agente.passwordHash
    } });
    const otro = await nuevo("agente");
    par = otro.id;
    const cm = await nuevo("community");
    await db().tenant.update({ where: { id: a.tenant.id }, data: { crmLectura: true, crmEscritura: true } });
    admin = await sesion(a.admin.email);
    vendedor = await sesion(a.agente.email);
    vecino = await sesion(otro.email);
    community = await sesion(cm.email);
    externo = await sesion(b.admin.email);
  });

  it("separa capacidades, aplica RLS al historial y retira acceso al reasignar", async () => {
    const l = await alta();
    await community.get("/pipeline").expect(403);
    await externo.get("/pipeline").expect(403);
    expect((await externo.get("/capacidades")).body).toMatchObject({ crmLectura: false, crmEscritura: false });
    expect((await vendedor.get("/capacidades")).body).toMatchObject({ crmLectura: true, crmEscritura: true,
      crmAutomatizaciones: false, crmFichaEditable: false, crmAvisos: false });
    await db().tenant.update({ where: { id: b.tenant.id }, data: { crmLectura: true } });
    const propio = await externo.post("").send({ nombre: "Otro", mensaje: "Información" }).expect(201);
    await externo.patch("/" + propio.body.lead.id + "/etapa").send(cambio("visita")).expect(403);
    await externo.get("/" + l.id + "/actividad").expect(404);
    await vecino.get("/" + l.id + "/actividad").expect(404);
    await vendedor.get("/" + l.id + "/actividad").expect(200);
    for (const u of [b.admin, { ...a.agente, id: par }]) {
      const count = await runWithContext({ tenantId: u.tenantId!, userId: u.id, rol: u.rol },
        tx => tx.leadMovimiento.count({ where: { leadId: l.id } }));
      expect(count).toBe(0);
    }
    await admin.patch("/" + l.id).send({ assigned_to: par }).expect(200);
    await vendedor.patch("/" + l.id + "/etapa").send(cambio("visita")).expect(404);
    await vecino.get("/" + l.id + "/actividad").expect(200);
    const pantalla = (await externo.get("/pipeline").expect(200)).body;
    expect(pantalla.columnas).toHaveLength(9);
    expect(pantalla.columnas.flatMap((c: { tarjetas: unknown[] }) => c.tarjetas)).toHaveLength(1);
  });

  it("rechaza claves repetidas aun cuando el movimiento previo es privado", async () => {
    const una = await alta();
    const otra = await alta();
    await admin.patch("/" + otra.id).send({ assigned_to: par }).expect(200);
    const intento = cambio("visita");
    await vendedor.patch("/" + una.id + "/etapa").send(intento).expect(200);
    await vecino.patch("/" + otra.id + "/etapa").send(intento).expect(409);
    expect((await vecino.get("/" + otra.id)).body.lead.etapaVersion).toBe(1);
  });

  it("pagina por columna bajo los mismos filtros sin exponer mensajes", async () => {
    const iguales = new Date();
    await db().lead.createMany({ data: [1,2,3].map(n => ({
      tenantId: a.tenant.id, canal: "manual" as const, assignedTo: a.agente.id,
      nombre: "Filtrada " + n, mensaje: "Privado", createdAt: iguales
    })) });
    const q = { q: "Filtrada", canal: "manual", sin_tomar: true, etapa: "para_contactar", limit: 2 };
    const lista = (await vendedor.get("").query(q).expect(200)).body;
    const primera = (await vendedor.get("/pipeline").query(q).expect(200)).body.columnas[0];
    expect(primera.total).toBe(3);
    expect(primera.total).toBe(lista.meta.total);
    expect(primera.tarjetas[0]).not.toHaveProperty("mensaje");
    const cursor = primera.siguiente;
    expect(cursor).toBeTruthy();
    for(const usuario of [externo,admin,vecino]) {
      await usuario.get("/pipeline").query({...q,cursor}).expect(400);
    }
    await vendedor.get("/pipeline").query({...q,cursor,q:"Distinta"}).expect(400);
    for(const usuario of [externo,vecino]) {
      const consulta=await usuario.get("/pipeline").query(q).expect(200);
      expect(consulta.body.columnas[0]).toMatchObject({total:0,tarjetas:[],siguiente:null});
    }
    const segunda = (await vendedor.get("/pipeline").query({ ...q, cursor }).expect(200)).body.columnas[0];
    expect(segunda.siguiente).toBeNull();
    expect(new Set([...primera.tarjetas, ...segunda.tarjetas].map(t => t.id)).size).toBe(3);
    await vendedor.get("/pipeline").query({ ...q, cursor, etapa: "visita" }).expect(400);
    await vendedor.get("/pipeline?cursor=inv").expect(400);
    await vendedor.get("/pipeline?limit=200").expect(400);
  });

  it("invalida la actividad paginada al retirar la lectura de etapas", async () => {
    const l = await alta();
    const ruta = "/" + l.id;
    await vendedor.post(ruta + "/notes").send({ nota: "Seguimiento" }).expect(201);
    const hilo = ruta + "/hilo";
    const inicial = (await vendedor.get(hilo + "?limit=1").expect(200)).body;
    expect(inicial.siguiente).toBeTruthy();
    const anterior = (await vendedor.get(hilo).query({ cursor: inicial.siguiente }).expect(200)).body;
    expect(anterior.ambito).toEqual(inicial.ambito);
    expect(anterior.data[0].datos.tipo).toBe("etapa");
    const lectura = (activa: boolean) => db().tenant.update({ where: { id: a.tenant.id },
      data: { crmLectura: activa, crmEscritura: activa } });
    await lectura(false);
    try {
      await vendedor.get(hilo).query({ cursor: inicial.siguiente }).expect(400);
      const actual = (await vendedor.get(hilo).expect(200)).body;
      expect(actual.ambito).not.toEqual(inicial.ambito);
      expect(actual.data).toHaveLength(1);
      expect(actual.data[0].datos.tipo).toBe("nota");
    } finally {
      await lectura(true);
    }
  });

  it("registra solo cambios de responsable y valida el cursor por usuario y consulta", async () => {
    const l = await alta(), otra = await alta();
    const ruta = "/" + l.id;
    await vendedor.post(ruta + "/notes").send({ nota: "Solo para el equipo" }).expect(201);
    const pagina = (await vendedor.get(ruta + "/hilo?limit=1").expect(200)).body;
    expect(pagina.siguiente).toBeTruthy();
    await vendedor.get("/" + otra.id + "/hilo").query({ cursor: pagina.siguiente }).expect(400);
    await admin.get(ruta + "/hilo").query({ cursor: pagina.siguiente }).expect(400);
    await community.get(ruta + "/hilo").expect(403);
    await vendedor.post(ruta + "/take").expect(200);
    for (let i = 0; i < 2; i++) await admin.patch(ruta).send({ assigned_to: par }).expect(200);
    await vendedor.get(ruta + "/hilo").expect(404);
    const { data, conversacion } = (await vecino.get(ruta + "/hilo").expect(200)).body;
    expect(conversacion).toBeNull();
    expect(data.map((f: { datos: { tipo: string } }) => f.datos.tipo)).toEqual(["etapa", "nota", "toma", "asignacion"]);
    expect(await runWithContext({ rol: "agente", tenantId: a.tenant.id, userId: a.agente.id },
      tx => tx.leadReasignacion.count({ where: { leadId: l.id } }))).toBe(0);
  });

  it("serializa dos sesiones, preserva la etapa ante PATCH compatible y admite reintentos tardíos", async () => {
    const l = await alta();
    const ruta = "/" + l.id;
    const toma = await vendedor.post(ruta + "/take").expect(200);
    expect(toma.body.lead).toMatchObject({ etapa: "para_contactar", etapaVersion: 1 });
    const cambios = [cambio("visita"), cambio("negociacion")];
    const respuestas = await Promise.all([admin, vendedor].map((s, i) => s.patch(ruta + "/etapa").send(cambios[i]!)));
    expect(respuestas.map(r => r.status).sort()).toEqual([200,409]);
    const i = respuestas.findIndex(r => r.status === 200);
    const ganador = [admin, vendedor][i]!;
    const primero = respuestas[i]!.body;
    const compatible = await admin.patch(ruta).send({ estado: "en_contacto" }).expect(200);
    expect(compatible.body.lead).toMatchObject(primero.lead);
    await admin.patch(ruta + "/etapa").send(cambio("en_seguimiento", 2)).expect(200);
    const replay = await ganador.patch(ruta + "/etapa").send(cambios[i]!).expect(200);
    expect(replay.body).toEqual(primero);
    await ganador.patch(ruta + "/etapa").send({ ...cambios[i], motivo: "cambio" }).expect(409);
    expect(await db().leadStatusHistory.count({ where: { leadId: l.id } })).toBe(1);
    const hist = (await admin.get(ruta + "/actividad?limit=2").expect(200)).body;
    expect(hist.data.map((x: {version:number}) => x.version)).toEqual([3,2]);
    expect(hist.data[1].origen).toBe("humano");
    const anterior = await admin.get(ruta + "/actividad").query({ cursor: hist.siguiente }).expect(200);
    expect(anterior.body.data[0].version).toBe(1);
  });

  it("respeta la evidencia de recontacto, exige el cierre completo y no duplica la corrección", async () => {
    const l = await alta();
    const ruta = "/" + l.id;
    for (const e of ["con_agente","ganada","perdida","recontacto"])
      await vendedor.patch(ruta + "/etapa").send(cambio(e)).expect(400);
    await vendedor.patch(ruta).send({ estado: "en_contacto" }).expect(200);
    await vendedor.patch(ruta + "/etapa").send(cambio("dormida",2)).expect(200);
    await vendedor.patch(ruta + "/etapa").send(cambio("recontacto",3)).expect(400);
    await vendedor.patch(ruta + "/etapa").send({ ...cambio("recontacto",3), motivo: "Llamada registrada" }).expect(200);
    const cierre = { resultado: "ganada", operacion: "alquiler", version: 4, operacion_id: randomUUID() };
    await vendedor.post(ruta + "/close").send({ resultado: "ganada" }).expect(400);
    await vendedor.post(ruta + "/close").send({ ...cierre, version: undefined }).expect(400);
    const res = await Promise.all([0,1].map(() => vendedor.post(ruta + "/close").send(cierre).expect(200)));
    expect(res[0]!.body).toEqual(res[1]!.body);
    await vendedor.patch(ruta + "/etapa").send(cambio("visita",5)).expect(409);
    const correccion = { ...cierre, operacion: "venta", version: 5, operacion_id: randomUUID() };
    const final = await vendedor.post(ruta + "/close").send(correccion).expect(200);
    await vendedor.post(ruta + "/close").send(correccion).expect(200);
    expect(final.body.lead.etapaDesde).toBe(res[0]!.body.lead.etapaDesde);
    expect(final.body.lead.etapaVersion).toBe(6);
    expect(await db().leadStatusHistory.count({ where: { leadId: l.id, toState: "ganada" } })).toBe(2);
    expect(await db().leadMovimiento.count({ where: { leadId: l.id } })).toBe(6);
  });

  it("deriva un bot conectado sin dar por hecho un primer contacto humano", async () => {
    const tenantId = a.tenant.id;
    await db().tenant.update({ where: { id: tenantId }, data: { agentEnabled: true } });
    const cuenta = await db().channelAccount.create({ data: { tenantId, canal: "whatsapp",
      zernioProfileId: "simulado", zernioAccountId: "prueba-etapas", conectadaPor: a.admin.id } });
    const hilo = await abrirConversacion(tenantId, { canal: "whatsapp", canalRef: "123456789",
      channelAccountId: cuenta.id, providerConversationId: "conversacion-1", mensaje: "Visita" });
    const ruta = "/" + hilo.lead.id;
    expect((await admin.get(ruta)).body.lead.etapa).toBe("con_agente");
    await vendedor.get(ruta + "/actividad").expect(404);
    await admin.patch(ruta + "/etapa").send(cambio("visita")).expect(409);
    const r = await derivar(tenantId, hilo.conversation.id, { motivo: "visita" });
    expect(r.lead.estado).toBe("nueva");
    expect((await admin.get(ruta)).body.lead).toMatchObject({
      etapa: "para_contactar", tomadoAt: null, etapaVersion: 2
    });
    const body = { resultado: "perdida", motivo: "sin_respuesta", operacion_id: randomUUID(), version: 2 };
    await admin.post(ruta + "/close").send(body).expect(200);
    await admin.post(ruta + "/close").send(body).expect(200);
    const chat = await db().conversation.findUniqueOrThrow({ where: { id: hilo.conversation.id } });
    expect(chat).toMatchObject({ estado: "cerrada", followupDueAt: null });
    expect(await db().leadStatusHistory.count({ where: { leadId: hilo.lead.id } })).toBe(1);
  });

  it("permite repetir el backfill sin tocar fechas originales, avisos o responsables", async () => {
    // Reconstruir el instante entre expansión y conciliación en la base de test.
    // PostgreSQL revierte incluso los cambios de DDL al salir de la transacción.
    const l = await alta();
    const abortar = new Error("rollback de la migración simulada");
    await expect(db().$transaction(async tx => {
      await tx.$executeRaw`ALTER TABLE leads ALTER COLUMN etapa DROP NOT NULL,
        ALTER COLUMN etapa_desde DROP NOT NULL, DISABLE TRIGGER crm_sincronizar,
        DISABLE TRIGGER crm_auditar, DISABLE TRIGGER trg_leads_updated_at`;
      await tx.leadMovimiento.deleteMany({ where: { leadId: l.id } });
      await tx.$executeRaw`UPDATE leads SET etapa=NULL, etapa_desde=NULL,
        updated_at='2026-10-11 10:12:44.000123+00' WHERE id=${l.id}::uuid`;
      await tx.$executeRaw`ALTER TABLE leads ENABLE TRIGGER crm_sincronizar,
        ENABLE TRIGGER crm_auditar, ENABLE TRIGGER trg_leads_updated_at`;
      const control = () => tx.$queryRaw`SELECT updated_at::text,created_at::text,assigned_to,
        (SELECT sum(version)::text FROM bandeja_versiones) AS bandeja,
        (SELECT count(*) FROM notifications) AS avisos FROM leads WHERE id=${l.id}::uuid`;
      const antes = await control();
      expect(await tx.$queryRaw`SELECT crm_importar_lote(1) AS n`).toEqual([{ n: 1 }]);
      expect(await tx.$queryRaw`SELECT crm_importar_lote(1) AS n`).toEqual([{ n: 0 }]);
      expect(await control()).toEqual(antes);
      const historial = await tx.leadMovimiento.findMany({ where: { leadId: l.id } });
      expect(historial).toHaveLength(1);
      expect(historial[0]).toMatchObject({ origen: "importacion", actorId: null, etapa: "para_contactar" });
      throw abortar;
    })).rejects.toBe(abortar);
  });

});
