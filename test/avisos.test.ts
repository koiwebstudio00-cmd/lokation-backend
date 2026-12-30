import { createHmac } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { runWithContext } from "../src/lib/prisma.js";
import { procesarCorreos } from "../src/modules/avisos/correos.js";
import { avisarSinUso, enviarProgramados } from "../src/modules/avisos/service.js";
import { firmaValida } from "../src/modules/avisos/webhook.js";
import { processPushOnce } from "../src/modules/push/worker.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

const dia = (dias: number) => new Date(Date.now() - 3 * 3_600_000 + dias * 86_400_000).toISOString().slice(0, 10);
const luego = (minutos: number) => new Date(Date.now() + minutos * 60_000);
const dispositivo = (n: string) => ({ endpoint: `https://push.example.com/send/${n}`, keys: { p256dh: `p-${n}`, auth: `a-${n}` }, etiqueta: "Computadora" });

describe.runIf(DB_AVAILABLE)("Avisos de Cubiko", () => {
  const app = buildTestApp(), db = adminDb;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a, super1: Awaited<ReturnType<typeof seedSuperAdmin>>, super2: typeof super1;
  let plataforma: Awaited<ReturnType<typeof sesion>>, admin: typeof plataforma, otro: typeof plataforma;
  async function sesion(email: string) {
    const s = request.agent(app);
    const { body } = await s.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return { get: (ruta: string) => s.get("/v1" + ruta), enviar: (metodo: "post" | "patch" | "put", ruta: string, datos: object = {}) => s[metodo]("/v1" + ruta).set("x-csrf-token", body.csrf_token).send(datos) };
  }
  const envio = (datos: object = {}) => ({ clase: "novedad", titulo: "Agenda nueva", texto: "Ya podés usar la agenda.", campana: true, correo: true, push: true, destino: { a: "todas" }, equipo: false, fijoHasta: null, programadoPara: null, ...datos });
  const historial = async (filtro = "") => (await plataforma.get("/platform/avisos/historial" + filtro).expect(200)).body.data as { id: string; canal: string; estado: string; tipo: string; persona: string; para: string; inmobiliaria: string; error: string; reintentable: boolean; asunto: string }[];

  beforeEach(async () => {
    await truncateAll();
    await db().$executeRaw`UPDATE avisos_automaticos SET titulo = NULL, texto = NULL, campana = true, push = true, correo = tipo NOT IN ('cupo_80', 'cupo_seguimientos')`;
    super1 = await seedSuperAdmin();
    super2 = await db().user.create({ data: { nombre: "Otro super", email: "otro@test.test", passwordHash: super1.passwordHash, rol: "super_admin" } });
    [a, b] = [await seedTenantWithUsers("avisos-a"), await seedTenantWithUsers("avisos-b")];
    [plataforma, admin, otro] = [await sesion(super1.email), await sesion(a.admin.email), await sesion(b.admin.email)];
    await db().notification.deleteMany();
  });
  afterEach(() => { vi.unstubAllGlobals(); config.RESEND_API_KEY = undefined; config.RESEND_WEBHOOK_SECRET = undefined; });

  it("cada superadministrador elige qué le llega y por dónde, y solo cambia lo suyo", async () => {
    const { body } = await plataforma.get("/platform/avisos/preferencias").expect(200);
    expect(body.tipos).toHaveLength(13);
    expect(body.tipos.find((t: { tipo: string }) => t.tipo === "datos")).toEqual({ tipo: "datos", nombre: "Pedido de una copia de los datos", campana: true, correo: true, push: false });
    await plataforma.enviar("put", "/platform/avisos/preferencias/datos", { campana: true, correo: false, push: false }).expect(200);
    await plataforma.enviar("put", "/platform/avisos/preferencias/inventado", { campana: true, correo: false, push: false }).expect(404);

    await admin.enviar("post", "/cuenta/datos").expect((r) => expect(r.status).toBeLessThan(300));
    expect((await db().correoSaliente.findMany({ where: { tipo: "datos" } })).map((c) => [c.para, c.tenantId, c.enlace])).toEqual([[super2.email, null, "/inmobiliarias/" + a.tenant.id]]);
    expect(await db().notification.count({ where: { tipo: "datos", userId: { in: [super1.id, super2.id] } } })).toBe(2);
    // El correo de los demás avisos sigue.
    const { id } = (await db().plan.findFirst()) ?? (await db().plan.create({ data: { nombre: "Uno", limites: {} } }));
    await db().pedidoPlan.create({ data: { tenantId: a.tenant.id, planId: id, userId: a.admin.id } });
    expect(await db().correoSaliente.count({ where: { tipo: "pedido_plan" } })).toBe(2);
    // Sin ningún canal, no queda nada.
    await plataforma.enviar("put", "/platform/avisos/preferencias/sitio", { campana: false, correo: false, push: false }).expect(200);
    await db().tenant.update({ where: { id: a.tenant.id }, data: { sitePublished: true } });
    expect((await db().notification.findMany({ where: { tipo: "sitio" } })).map((n) => n.userId)).toEqual([super2.id]);
  });

  it("un superadministrador recibe push en su dispositivo, con enlace a su app", async () => {
    await plataforma.enviar("post", "/push/dispositivos", dispositivo("super")).expect(201);
    expect((await plataforma.get("/push").expect(200)).body).toMatchObject({ push_activo: true, dispositivos: [{ etiqueta: "Computadora" }] });
    await plataforma.enviar("post", "/push/prueba").expect(200);
    await db().feedbackItem.create({ data: { tenantId: a.tenant.id, autorId: a.admin.id, autorNombre: "Admin", tipo: "error", titulo: "No abre", descripcion: "Nada" } });
    const salieron: string[] = [];
    await processPushOnce({ now: luego(1), enviar: async (d, m) => { salieron.push(`${d.endpoint.slice(-5)} ${m.titulo} ${m.url}`); } });
    expect(salieron[0]).toBe(`super Avisos activados ${config.SUPER_ADMIN_URL}/notificaciones?seccion=avisos`);
    expect(salieron[1]).toMatch(new RegExp(`^super Nuevo reporte de error ${config.SUPER_ADMIN_URL}/sugerencias/`));
    expect((await otro.get("/push")).body.dispositivos).toEqual([]);
    // El mismo navegador pasa a la persona que entra después.
    await admin.enviar("post", "/push/dispositivos", dispositivo("super")).expect(201);
    expect((await plataforma.get("/push")).body.dispositivos).toEqual([]);
  });

  it("una novedad llega a un solo plan, por los tres canales y con cartel fijo", async () => {
    const plan = await db().plan.create({ data: { nombre: "Elegido " + Date.now(), limites: {} } });
    await db().tenant.update({ where: { id: a.tenant.id }, data: { planId: plan.id } });
    await admin.enviar("post", "/push/dispositivos", dispositivo("a")).expect(201);
    await otro.enviar("post", "/push/dispositivos", dispositivo("b")).expect(201);
    const destino = { a: "plan", valores: [plan.id] };
    expect((await plataforma.enviar("post", "/platform/avisos/alcance", { destino, equipo: false }).expect(200)).body).toEqual({ inmobiliarias: 1, personas: 1 });
    expect((await plataforma.enviar("post", "/platform/avisos/alcance", { destino, equipo: true }).expect(200)).body).toEqual({ inmobiliarias: 1, personas: 2 });
    const { id } = (await plataforma.enviar("post", "/platform/avisos/envios", envio({ destino, fijoHasta: dia(2) })).expect(201)).body;
    const filas = await historial("?envio=" + id);
    expect(filas.map((f) => f.canal).sort()).toEqual(["campana", "correo", "push"]);
    expect(new Set(filas.map((f) => f.inmobiliaria))).toEqual(new Set([a.tenant.nombre]));
    expect((await plataforma.get("/platform/avisos/envios")).body.data[0]).toMatchObject({ estado: "enviado", inmobiliarias: 1, personas: 1, por: "Super Test", fijoHasta: dia(2) });
    // El de la inmobiliaria se encola una sola vez por canal.
    expect(await db().pushSaliente.count()).toBe(1);

    expect((await admin.get("/avisos-fijos").expect(200)).body.data).toEqual([{ id, clase: "novedad", titulo: "Agenda nueva", texto: "Ya podés usar la agenda." }]);
    expect((await otro.get("/avisos-fijos").expect(200)).body.data).toEqual([]);
    await otro.enviar("post", `/avisos-fijos/${id}/cerrar`).expect(200);
    expect((await admin.get("/avisos-fijos")).body.data).toHaveLength(1);
    await db().envio.update({ where: { id }, data: { fijoHasta: new Date(dia(-1)) } });
    expect((await admin.get("/avisos-fijos")).body.data).toEqual([]);
    await db().envio.update({ where: { id }, data: { fijoHasta: new Date(dia(1)) } });
    await admin.enviar("post", `/avisos-fijos/${id}/cerrar`).expect(200);
    expect((await admin.get("/avisos-fijos")).body.data).toEqual([]);
  });

  it("programar, cancelar y los destinos por estado de la cuenta o elegidas", async () => {
    await db().tenant.update({ where: { id: a.tenant.id }, data: { pruebaHasta: new Date(dia(3)) } });
    await db().tenant.update({ where: { id: b.tenant.id }, data: { pruebaHasta: new Date(dia(-3)) } });
    const manda = async (datos: object) => (await plataforma.enviar("post", "/platform/avisos/envios", envio({ correo: false, push: false, ...datos })).expect(201)).body.id as string;
    const reciben = async (id: string) => (await db().notification.findMany({ where: { envioId: id } })).map((n) => n.userId);
    expect(await reciben(await manda({ destino: { a: "cuenta", valores: ["vencida"] } }))).toEqual([b.admin.id]);
    expect(await reciben(await manda({ destino: { a: "elegidas", valores: [a.tenant.id] } }))).toEqual([a.admin.id]);
    const programado = await manda({ programadoPara: luego(60).toISOString() }), cancelado = await manda({ programadoPara: luego(60).toISOString() });
    await plataforma.enviar("post", `/platform/avisos/envios/${cancelado}/cancelar`).expect(200);
    await plataforma.enviar("post", `/platform/avisos/envios/${cancelado}/cancelar`).expect(409);
    expect(await enviarProgramados()).toBe(0);
    expect(await enviarProgramados(luego(61))).toBe(1);
    expect(await enviarProgramados(luego(62))).toBe(0);
    expect((await reciben(programado)).sort()).toEqual([a.admin.id, b.admin.id].sort());
    expect(await reciben(cancelado)).toEqual([]);
    for (const mal of [{ campana: false }, { programadoPara: luego(-5).toISOString() }, { fijoHasta: dia(-1) }, { destino: { a: "plan", valores: [] } }]) {
      await plataforma.enviar("post", "/platform/avisos/envios", envio({ correo: false, push: false, ...mal })).expect(400);
    }
    // Las suspendidas no reciben: sus usuarios no pueden entrar.
    await db().tenant.updateMany({ data: { estado: "suspendido" } });
    await plataforma.enviar("post", "/platform/avisos/envios", envio()).expect(409);
  });

  it("los automáticos usan el texto y los canales que elige la plataforma", async () => {
    const guardar = (datos: object) => plataforma.enviar("put", "/platform/avisos/automaticos/pago", { campana: true, correo: false, push: false, titulo: "Gracias, {inmobiliaria}", texto: "Registramos {importe}. Hasta el {fecha}.", ...datos });
    expect((await guardar({ texto: "Hola {nombre}" }).expect(400)).body.error.message).toContain("{nombre}");
    await guardar({}).expect(200);
    const pagar = () => plataforma.enviar("post", `/platform/tenants/${a.tenant.id}/pagos`, { fecha: dia(0), desde: "2027-01-01", hasta: "2027-01-31", moneda: "USD", importe: 49, medio: "transferencia" }).expect(201);
    await pagar();
    expect(await db().notification.findMany({ where: { tipo: "pago" } })).toMatchObject([{ userId: a.admin.id, title: `Gracias, ${a.tenant.nombre}`, body: "Registramos USD 49. Hasta el 31/01/2027." }]);
    expect(await db().correoSaliente.count({ where: { tipo: "pago" } })).toBe(0);
    const { tituloOriginal: titulo, textoOriginal: texto } = await db().avisoAutomatico.findUniqueOrThrow({ where: { tipo: "pago" } });
    await guardar({ campana: false, correo: true, titulo, texto }).expect(200);
    expect(await db().avisoAutomatico.findUnique({ where: { tipo: "pago" } })).toMatchObject({ titulo: null, texto: null, correo: true });
    await pagar();
    expect(await db().correoSaliente.findMany({ where: { tipo: "pago" } })).toMatchObject([{ para: a.admin.email, tenantId: a.tenant.id, texto: "Recibimos tu pago de USD 49. Cubre hasta el 31/01/2027." }]);
    expect((await plataforma.get("/platform/actividad?tipo=avisos").expect(200)).body.data[0]).toMatchObject({ action: "aviso.automatico", detalle: { titulo: "Pago registrado" } });
  });

  it("un correo que falla se reintenta solo, queda en el historial y se puede volver a mandar", async () => {
    await plataforma.enviar("post", "/platform/avisos/envios", envio({ campana: false, push: false, destino: { a: "elegidas", valores: [a.tenant.id] } })).expect(201);
    config.RESEND_API_KEY = "test-only";
    const falla = async () => ({ ok: false as const, error: "El proveedor de correo no respondió." });
    for (const minutos of [1, 3, 10, 60]) expect(await procesarCorreos({ now: luego(minutos), enviar: falla })).toBe(0);
    const [fallido] = await historial("?estado=fallido");
    expect(fallido).toMatchObject({ canal: "correo", para: a.admin.email, persona: a.admin.nombre, error: "El proveedor de correo no respondió.", reintentable: true });
    await plataforma.enviar("post", `/platform/avisos/historial/correo/${fallido!.id}/reintentar`).expect(200);
    const claves: (string | undefined)[] = [];
    expect(await procesarCorreos({ now: luego(1), enviar: async (mail, clave) => { claves.push(clave); expect(mail.text).toBe(`Ya podés usar la agenda.\n\n${config.FRONT_URL}/notificaciones\n\nCubiko`); return { ok: true, id: "re_1" }; } })).toBe(1);
    expect(claves).toEqual(["aviso-" + fallido!.id]);
    expect(await historial()).toMatchObject([{ estado: "enviado", error: null, reintentable: false }]);
    await plataforma.enviar("post", `/platform/avisos/historial/correo/${fallido!.id}/reintentar`).expect(409);

    // El proveedor cuenta qué pasó después.
    config.RESEND_WEBHOOK_SECRET = "whsec_" + Buffer.from("secreto").toString("base64");
    const contar = (type: string, firmar = "secreto") => {
      const cuerpo = JSON.stringify({ type, created_at: new Date().toISOString(), data: { email_id: "re_1" } }), fecha = String(Math.floor(Date.now() / 1000));
      return request(app).post("/webhooks/resend").set({ "svix-id": "m1", "svix-timestamp": fecha, "svix-signature": "v1," + createHmac("sha256", firmar).update(`m1.${fecha}.${cuerpo}`).digest("base64") }).type("application/json").send(cuerpo);
    };
    await contar("email.opened", "otro").expect(401);
    await contar("email.delivered").expect(200);
    expect(await historial()).toMatchObject([{ estado: "entregado" }]);
    await contar("email.opened").expect(200);
    expect(await historial()).toMatchObject([{ estado: "abierto" }]);
    expect(firmaValida("whsec_", Buffer.from("x"), "m1", String(Math.floor(Date.now() / 1000) - 3600), "v1,")).toBe(false);
  });

  it("las invitaciones quedan anotadas y del portal no se guarda la dirección", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "re_" + Math.random() }))));
    config.RESEND_API_KEY = "test-only";
    await plataforma.enviar("post", "/tenants", { nombre: "Nueva Inmo", slug: "nueva-inmo", admin_email: "nueva@test.test" }).expect(201);
    expect(await historial("?canal=correo")).toMatchObject([{ tipo: "invitacion", para: "nueva@test.test", inmobiliaria: "Nueva Inmo", estado: "enviado", reintentable: false }]);
    expect((await db().correoSaliente.findFirstOrThrow({ where: { tipo: "invitacion" } })).texto).toBeNull();
    await admin.enviar("post", "/invitations", { email: "vendedor@test.test", rol: "agente" });
    expect((await historial("?inmobiliaria=" + a.tenant.id)).map((h) => h.para)).toEqual(["vendedor@test.test"]);
  });

  it("avisa una vez por cada ausencia de catorce días", async () => {
    await db().refreshToken.updateMany({ where: { user: { tenantId: a.tenant.id } }, data: { createdAt: luego(-15 * 1440) } });
    expect(await avisarSinUso()).toBe(2);
    expect(await avisarSinUso()).toBe(0);
    expect((await db().notification.findMany({ where: { tipo: "sin_uso" } })).map((n) => n.body)).toEqual(Array(2).fill(`${a.tenant.nombre} no entra hace 14 días.`));
  });

  it("los cambios de acceso avisan a su dueño y a nadie más", async () => {
    await plataforma.enviar("patch", "/platform/operators/" + super2.id, { nombre: "Otro nombre" }).expect(200);
    expect((await db().notification.findMany({ where: { tipo: "acceso" } })).map((n) => n.userId)).toEqual([super2.id]);
  });

  it("nadie más que la plataforma maneja avisos, y cada inmobiliaria ve solo los suyos", async () => {
    for (const ruta of ["preferencias", "envios", "automaticos", "historial"]) await admin.get("/platform/avisos/" + ruta).expect(403);
    await admin.enviar("post", "/platform/avisos/envios", envio()).expect(403);
    await plataforma.get("/avisos-fijos").expect(403);
    await plataforma.enviar("post", "/platform/avisos/envios", envio({ fijoHasta: dia(1) })).expect(201);
    const ctx = { rol: "admin" as const, userId: a.admin.id, tenantId: a.tenant.id };
    expect(await runWithContext(ctx, (tx) => tx.correoSaliente.count())).toBe(0);
    expect(await runWithContext(ctx, (tx) => tx.envio.count())).toBe(0);
    expect(await runWithContext(ctx, (tx) => tx.$queryRaw`SELECT * FROM historial_avisos()`)).toEqual([]);
    expect(await runWithContext(ctx, (tx) => tx.$queryRaw`SELECT * FROM destinatarios('{"a":"todas"}', true, now()::date)`)).toEqual([]);
    expect(await runWithContext(ctx, (tx) => tx.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM avisos_fijos`)).toEqual([{ user_id: a.admin.id }]);
    for (const sql of ["SELECT avisar_desde_api('acceso', 'x', 'x', '/', NULL)", "SELECT enviar_programados(now(), now()::date)", "SELECT avisar_sin_uso(now())",
      `INSERT INTO correos_salientes(tenant_id, tipo, para, asunto, texto) VALUES ('${a.tenant.id}', 'envio', 'x@x.x', 'x', 'x')`,
      `INSERT INTO correos_salientes(tenant_id, tipo, para, asunto, estado) VALUES ('${b.tenant.id}', 'invitacion', 'x@x.x', 'x', 'enviado')`]) {
      await expect(runWithContext(ctx, (tx) => tx.$executeRawUnsafe(sql))).rejects.toThrow();
    }
    for (const interna of ["avisar_plataforma('acceso', 'x', 'x', '/')", `despachar_aviso('${a.admin.id}', 'x', true, true, true, 'x', 'x', '/')`, `avisar_inmobiliaria('${a.tenant.id}', 'pago', '{}', '/')`]) {
      await expect(runWithContext({ rol: "super_admin", userId: super1.id }, (tx) => tx.$executeRawUnsafe("SELECT " + interna))).rejects.toThrow(/permission denied/);
    }
  });
});
