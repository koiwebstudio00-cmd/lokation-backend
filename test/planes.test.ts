import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signAgentServiceToken } from "../src/lib/agent-service-token.js";
import { cupoRestante, registrarConsumoIA } from "../src/lib/limites.js";
import { runWithContext } from "../src/lib/prisma.js";
import { enviarNovedades } from "../src/modules/agent/oportunidades.worker.js";
import { processChannelEventsOnce } from "../src/modules/integrations/zernioWebhook.worker.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Planes, límites y consumo", () => {
  const app = buildTestApp();
  const db = adminDb;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let plataforma: Awaited<ReturnType<typeof sesion>>, admin: typeof plataforma;
  async function sesion(email: string) {
    const s = request.agent(app);
    const { body } = await s.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const enviar = (metodo: "post" | "patch" | "delete", ruta: string, datos: object = {}) => s[metodo]("/v1" + ruta).set("x-csrf-token", body.csrf_token).send(datos);
    return { get: (ruta: string) => s.get("/v1" + ruta), enviar };
  }
  const inicial = () => db().plan.findFirstOrThrow({ where: { nombre: "Inicial" } });
  const cambiar = (datos: object, id = a.tenant.id) => plataforma.enviar("patch", "/tenants/" + id, datos);
  const vigente = (id = a.tenant.id) => db().tenant.findUniqueOrThrow({ where: { id } });

  beforeEach(async () => {
    await truncateAll();
    await db().plan.deleteMany({ where: { nombre: { not: "Inicial" } } });
    a = await seedTenantWithUsers("plan-a");
    b = await seedTenantWithUsers("plan-b");
    const op = await seedSuperAdmin();
    plataforma = await sesion(op.email);
    admin = await sesion(a.admin.email);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("la plataforma administra los planes; nadie más los ve ni los cambia", async () => {
    const datos = { nombre: "Asistente", limites: { propiedades: 30, usuarios: 1, canales: 1, mensajes_ia: 1000, seguimientos: 50 } };
    const { body: { plan } } = await plataforma.enviar("post", "/platform/plans", datos).expect(201);
    await plataforma.enviar("post", "/platform/plans", { ...datos, nombre: "asistente" }).expect(409);
    await plataforma.enviar("post", "/platform/plans", { ...datos, nombre: "Otro", limites: { propiedades: -1 } }).expect(400);
    await plataforma.enviar("patch", "/platform/plans/" + plan.id, { ...datos, limites: { propiedades: null } }).expect(200);
    await cambiar({ plan_id: plan.id }).expect(200);
    await plataforma.enviar("delete", "/platform/plans/" + plan.id).expect(409);
    expect((await plataforma.get("/platform/plans")).body.data.map((p: { nombre: string; _count: { tenants: number } }) => [p.nombre, p._count.tenants])).toEqual([["Inicial", 0], ["Asistente", 1]]);
    for (const ruta of ["/platform/plans", "/platform/tenants/" + a.tenant.id]) await admin.get(ruta).expect(403);
    await admin.enviar("patch", "/tenants/" + a.tenant.id, { limites: { propiedades: 999 } }).expect(403);
    const ctx = { rol: "admin" as const, tenantId: a.tenant.id, userId: a.admin.id };
    expect(await runWithContext(ctx, tx => tx.plan.count())).toBe(0);
    for (const data of [{ limites: {} , planId: null }, { martinaHabilitada: true }])
      await expect(runWithContext(ctx, tx => tx.tenant.update({ where: { id: a.tenant.id }, data }))).rejects.toThrow();
    await cambiar({ plan_id: null }).expect(200);
    await plataforma.enviar("delete", "/platform/plans/" + plan.id).expect(204);
  });

  it("el alta asigna plan y Martina, y las excepciones pisan el plan", async () => {
    const alta = (datos: object) => plataforma.enviar("post", "/tenants", { nombre: "Nueva", slug: "nueva-" + randomUUID().slice(0, 8), admin_email: randomUUID().slice(0, 8) + "@nueva.test", ...datos });
    const porDefecto = (await alta({}).expect(201)).body.tenant;
    expect(porDefecto).toMatchObject({ planId: (await inicial()).id, martinaHabilitada: false, agentEnabled: false });
    expect((await alta({ martina: true }).expect(201)).body.tenant).toMatchObject({ martinaHabilitada: true, agentEnabled: true });
    await alta({ plan_id: randomUUID() }).expect(404);
    // El identificador es el subdominio de su web.
    await alta({ slug: "nueva-" }).expect(400);
    expect((await alta({ slug: "app" }).expect(409)).body.error.message).toContain("reservado");

    const cupo = async () => (await admin.get("/properties/quota").expect(200)).body.limite;
    expect(await cupo()).toBeNull();
    await cambiar({ plan_id: (await inicial()).id }).expect(200);
    expect(await cupo()).toBe(80);
    await cambiar({ limites: { propiedades: 34 } }).expect(200);
    expect(await cupo()).toBe(34);
    await cambiar({ limites: { propiedades: null } }).expect(200);
    expect(await cupo()).toBeNull();
    await cambiar({ limites: {} }).expect(200);
    expect(await cupo()).toBe(80);
    await cambiar({}).expect(400);
    await cambiar({ estado: "suspendido", limites: {} }).expect(400);
    expect(await vigente(b.tenant.id)).toMatchObject({ planId: null, limites: {} });
  });

  it("Martina se habilita desde la plataforma y la inmobiliaria solo la pausa", async () => {
    const encender = (agente_activo: boolean) => admin.enviar("patch", "/tenants/current", { agente_activo });
    const config = () => request(app).get("/v1/agent/config").set("X-Agent-Service-Token", signAgentServiceToken(a.tenant.id));
    await encender(true).expect(409);
    await config().expect(403);
    await cambiar({ funciones: { martina: true } }).expect(200);
    expect(await vigente()).toMatchObject({ martinaHabilitada: true, agentEnabled: true });
    await config().expect(200);
    await encender(false).expect(200);
    // Guardar el plan no reanuda lo que la inmobiliaria pausó.
    await cambiar({ funciones: { martina: true }, limites: {} }).expect(200);
    expect(await vigente()).toMatchObject({ martinaHabilitada: true, agentEnabled: false });
    await encender(true).expect(200);
    await cambiar({ funciones: {} }).expect(200);
    expect(await vigente()).toMatchObject({ martinaHabilitada: false, agentEnabled: false });
    const { body: { data } } = await plataforma.get("/platform/actividad?inmobiliaria=" + a.tenant.id).expect(200);
    expect(data.map((x: { action: string; detalle: { cambios: object[] } }) => [x.action, x.detalle.cambios])).toEqual([["Incluida", "Según el plan"], ["Según el plan", "Incluida"]]
      .map(([antes, despues]) => ["tenant.plan.updated", [{ campo: "Martina", antes, despues }]]));
  });

  it("corta usuarios y canales al llegar al límite", async () => {
    await cambiar({ limites: { usuarios: 3, canales: 1 } }).expect(200);
    const invitar = (email: string) => admin.enviar("post", "/invitations", { email, rol: "agente" });
    await invitar("uno@plan.test").expect(201);
    await invitar("uno@plan.test").expect(201);
    expect((await invitar("dos@plan.test").expect(422)).body.error).toMatchObject({ code: "LIMIT_EXCEEDED", message: expect.stringContaining("3 usuarios") });
    await db().invitation.deleteMany({});
    await admin.enviar("patch", "/users/" + a.agente.id, { estado: "inactivo" }).expect(200);
    await cambiar({ limites: { usuarios: 1, canales: 1 } }).expect(200);
    await admin.enviar("patch", "/users/" + a.agente.id, { estado: "activo" }).expect(422);

    await db().channelAccount.createMany({ data: [["whatsapp", "cuenta-1"], ["web", "web:1"]].map(([canal, id]) => ({ tenantId: a.tenant.id, conectadaPor: a.admin.id, canal: canal!, zernioProfileId: "p", zernioAccountId: id! })) });
    expect((await admin.get("/integrations/channels/instagram/connect-url").expect(422)).body.error.message).toContain("1 canal conectado");
  });

  describe("consumo de Martina", () => {
    let cuenta: string, turnos: number, enviados: string[];
    beforeEach(async () => {
      await db().tenant.updateMany({ data: { martinaHabilitada: true, agentEnabled: true } });
      cuenta = (await db().channelAccount.create({ data: { tenantId: a.tenant.id, conectadaPor: a.admin.id, canal: "whatsapp", zernioProfileId: "p", zernioAccountId: "cuenta-a" } })).id;
      turnos = 0; enviados = [];
      vi.stubGlobal("fetch", async (url: URL | string, o: RequestInit = {}) => {
        if (String(url).endsWith("/turn")) { turnos++; return Response.json({ status: "sent", uso: [{ modelo: "gpt-prueba", entrada: 1200, salida: 80 }] }); }
        enviados.push(JSON.parse(String(o.body)).message);
        return Response.json({ id: randomUUID() });
      });
    });
    const chatDe = async (tenantId = a.tenant.id) => {
      const lead = await db().lead.create({ data: { tenantId, canal: "whatsapp", nombre: "Nombre privado", mensaje: "Texto privado" } });
      return db().conversation.create({ data: { tenantId, leadId: lead.id, canal: "whatsapp", canalRef: randomUUID(), tipoPropiedad: [], zonas: [] } });
    };
    const mensajes = async (cantidad: number, meta = {}, tenantId = a.tenant.id) => {
      const chat = await chatDe(tenantId);
      await db().conversationMessage.createMany({ data: Array.from({ length: cantidad }, () => ({ tenantId, conversationId: chat.id, rol: "agente_ia" as const, contenido: "Hola", meta })) });
      return chat;
    };
    const entra = async (hilo: string) => {
      await db().channelWebhookEvent.create({ data: { evento: "message.received", zernioEventId: randomUUID(), payload: { event: "message.received", account: { id: "cuenta-a", platform: "whatsapp" },
        message: { platformMessageId: randomUUID(), text: "Hola", conversationId: hilo, sender: { id: "549" + hilo.length + "11" } } } } });
      await processChannelEventsOnce({ ahora: new Date(Date.now() + 60_000) });
      return db().conversation.findFirstOrThrow({ where: { channelAccountId: cuenta, providerConversationId: hilo } });
    };
    const avisos = (userId: string) => db().notification.findMany({ where: { userId, title: { contains: "Martina" } }, orderBy: { createdAt: "asc" }, select: { body: true } }).then(x => x.map(n => n.body));

    it("al completar el cupo avisa y pasa las consultas al equipo sin usar el modelo", async () => {
      await cambiar({ limites: { mensajes_ia: 5 } }).expect(200);
      await mensajes(4);
      expect(await avisos(a.admin.id)).toEqual(["Martina usó 4 de los 5 mensajes de este mes."]);
      expect((await entra("uno")).estado).toBe("bot");
      expect(turnos).toBe(1);
      const borrado = await mensajes(1);
      expect((await avisos(a.admin.id)).at(-1)).toMatch(/^Martina completó los 5 mensajes/);
      const op = await db().user.findFirstOrThrow({ where: { rol: "super_admin" } });
      expect(await avisos(op.id)).toEqual(["Inmo plan-a usó los 5 mensajes de este mes."]);
      // Borrar la consulta no devuelve cupo.
      await db().lead.delete({ where: { id: borrado.leadId } });
      expect(await cupoRestante(a.tenant.id, "mensajes_ia")).toBe(0);
      expect((await entra("dos!")).estado).toBe("esperando_humano");
      expect(turnos).toBe(1);
      expect(await cupoRestante(a.tenant.id, "mensajes_ia")).toBe(0);
      expect(enviados).toEqual(["¡Gracias por escribirnos! Una persona del equipo te va a responder por acá."]);
      expect(await db().handoff.findFirst({ select: { motivo: true } })).toEqual({ motivo: "limite_mensual" });
      expect(await cupoRestante(b.tenant.id, "mensajes_ia")).toBe(Infinity);
      await cambiar({ limites: { mensajes_ia: 100 } }).expect(200);
      expect((await entra("tres-")).estado).toBe("bot");
      expect(turnos).toBe(2);
    });

    it("la excepción de plantillas distingue ausencia, cero y sin límite", async () => {
      for (const tope of [0, 50, null]) {
        await cambiar({ limites: { seguimientos: 1, seguimientos_plantilla: tope } }).expect(200);
        expect(await cupoRestante(a.tenant.id, "seguimientos_plantilla")).toBe(tope ?? Infinity);
        expect((await admin.get("/tenants/current/consumo").expect(200)).body.seguimientos_plantilla)
          .toEqual({ usado: 0, limite: tope });
      }
      await mensajes(1, { oportunidad_id: randomUUID() });
      expect(await cupoRestante(a.tenant.id,"seguimientos")).toBe(0);
      expect(await cupoRestante(a.tenant.id,"seguimientos_plantilla")).toBe(Infinity);
    });

    it("los seguimientos tienen su propio cupo", async () => {
      await cambiar({ limites: { seguimientos: 2 } }).expect(200);
      await mensajes(2, { automatic_followup: true, followup_step: 1 });
      expect(await cupoRestante(a.tenant.id, "seguimientos")).toBe(0);
      expect(await cupoRestante(a.tenant.id, "mensajes_ia")).toBe(Infinity);
      expect((await admin.get("/tenants/current/consumo").expect(200)).body).toEqual({ mensajes_ia: { usado: 0, limite: null }, seguimientos: { usado: 2, limite: 2 } });
      const enviar = vi.fn();
      await enviarNovedades(a.tenant.id, enviar);
      expect(enviar).not.toHaveBeenCalled();
    });

    it("muestra a la plataforma totales y tokens, sin contenido privado ni datos de otra inmobiliaria", async () => {
      await mensajes(3);
      await mensajes(7, {}, b.tenant.id);
      await entra("uno");
      await registrarConsumoIA(a.tenant.id, "prueba", { uso: [{ modelo: "gpt-prueba", entrada: 10, salida: 5 }] });
      for (const invalido of [null, {}, { uso: "x" }, { uso: [{ modelo: "", entrada: -1, salida: 0 }] }]) await registrarConsumoIA(a.tenant.id, "prueba", invalido);
      const { body } = await plataforma.get("/platform/tenants/" + a.tenant.id).expect(200);
      expect(body.tenant.metricas.uso).toEqual({ propiedades: 0, usuarios: 2, canales: 1, mensajes_ia: 3, seguimientos: 0, contratos_ia: 0, espacio_mb: 0 });
      const mes = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 7), datos = async (id: string) => Object.fromEntries((await plataforma.get(`/platform/estadisticas?desde=${mes}&hasta=${mes}&inmobiliaria=${id}`).expect(200)).body.serie
        .filter((f: { tema: string }) => /^(mensajes|ia_)/.test(f.tema)).map((f: { tema: string; clave: string; valor: number }) => [f.tema + " " + f.clave, f.valor]));
      expect(await datos(a.tenant.id)).toEqual({ "mensajes ": 3, "ia_cantidad prueba|gpt-prueba": 1, "ia_entrada prueba|gpt-prueba": 10, "ia_salida prueba|gpt-prueba": 5, "ia_cantidad respuesta|gpt-prueba": 1, "ia_entrada respuesta|gpt-prueba": 1200, "ia_salida respuesta|gpt-prueba": 80 });
      expect(await datos(b.tenant.id)).toEqual({ "mensajes ": 7 });
      expect(JSON.stringify(body)).not.toMatch(/privado/);
      const lista = (await plataforma.get("/tenants").expect(200)).body.data as { slug: string; mensajes_mes: number }[];
      expect(Object.fromEntries(lista.map(t => [t.slug, t.mensajes_mes]))).toEqual({ "plan-a": 3, "plan-b": 7 });
      const ctx = { rol: "admin" as const, tenantId: a.tenant.id, userId: a.admin.id };
      expect(await runWithContext(ctx, tx => tx.consumoMensual.count({ where: { tenantId: b.tenant.id } }))).toBe(0);
      expect(await runWithContext(ctx, tx => tx.$queryRaw`SELECT plataforma_metricas(${b.tenant.id}::uuid) AS m`)).toEqual([{ m: null }]);
      await expect(runWithContext(ctx, tx => tx.$executeRaw`UPDATE consumo_mensual SET cantidad=0`)).rejects.toThrow();
      await expect(runWithContext({ ...ctx, rol: "agente", userId: a.agente.id }, tx => tx.$executeRaw`SELECT consumo_ia('respuesta','x',1,1)`)).rejects.toThrow();
    });
  });
});
