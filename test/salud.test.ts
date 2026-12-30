import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { anotarSalud, latido } from "../src/lib/latidos.js";
import { runWithContext } from "../src/lib/prisma.js";
import { processChannelEventsOnce } from "../src/modules/integrations/zernioWebhook.worker.js";
import { revisarCanales, revisarSalud } from "../src/modules/salud/service.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

// El disco de quien corre las pruebas puede estar lleno.
vi.mock("node:fs/promises", async (original) => ({ ...await original<typeof import("node:fs/promises")>(), statfs: async () => ({ bavail: 50, blocks: 100, bsize: 1024 ** 3 }) }));

describe.runIf(DB_AVAILABLE)("Salud del servicio", () => {
  const app = buildTestApp(), db = adminDb;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a, plataforma: Awaited<ReturnType<typeof sesion>>, admin: typeof plataforma;
  async function sesion(email: string) {
    const s = request.agent(app);
    const { body } = await s.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return { get: (ruta: string) => s.get("/v1" + ruta), post: (ruta: string, datos: object = {}) => s.post("/v1" + ruta).set("x-csrf-token", body.csrf_token).send(datos) };
  }
  const canal = (tenant: typeof a, cuenta: string, datos: object = {}) => db().channelAccount.create({ data: { tenantId: tenant.tenant.id, canal: "whatsapp", zernioProfileId: "p", zernioAccountId: cuenta, displayPhone: "+54 381 555 0000", ...datos } });
  const evento = (tipo: string, cuenta: string, datos: object = {}) => db().channelWebhookEvent.create({ data: { zernioEventId: randomUUID(), evento: tipo, payload: { event: tipo, account: { accountId: cuenta, platform: "whatsapp" }, ...datos } } });
  const estado = async (cuenta: string) => (await db().channelAccount.findUniqueOrThrow({ where: { zernioAccountId: cuenta } })).estado;
  const avisos = async (tipo: string) => (await db().notification.findMany({ where: { tipo }, orderBy: { createdAt: "asc" } })).map((n) => [n.userId, n.title]);
  let superId = "";

  beforeEach(async () => {
    await truncateAll();
    await db().salud.deleteMany(); await db().incidente.deleteMany(); await db().webhookEndpoint.deleteMany();
    superId = (await seedSuperAdmin()).id;
    [a, b] = [await seedTenantWithUsers("salud-a"), await seedTenantWithUsers("salud-b")];
    [plataforma, admin] = [await sesion("super@test.test"), await sesion(a.admin.email)];
    await canal(a, "za"); await canal(b, "zb");
  });
  afterEach(() => { vi.unstubAllGlobals(); config.AGENT_SERVICE_URL = undefined; config.ZERNIO_API_KEY = undefined; config.BACKUP_WEBHOOK_SECRET = undefined; });

  it("al desconectarse un canal avisa a la inmobiliaria y a la plataforma, y al volver también", async () => {
    await evento("account.disconnected", "za", { account: { accountId: "za", platform: "whatsapp", reason: "Token vencido" } });
    await processChannelEventsOnce();
    expect([await estado("za"), await estado("zb")]).toEqual(["error", "activa"]);
    expect(await avisos("canal")).toEqual([[a.admin.id, "Se desconectó WhatsApp"]]);
    expect(await avisos("whatsapp")).toEqual([[superId, "WhatsApp desconectado"]]);
    expect((await plataforma.get("/platform/salud/canales").expect(200)).body.data).toMatchObject([{ tenant_id: a.tenant.id, estado: "error", motivo: "Token vencido" }, { tenant_id: b.tenant.id, estado: "activa", motivo: null }]);
    expect((await plataforma.get("/platform/salud/canales?inmobiliaria=" + b.tenant.id)).body.data).toHaveLength(1);
    expect((await plataforma.get("/platform/inicio")).body.incidentes).toMatchObject([{ nombre: "WhatsApp desconectado", tenantId: a.tenant.id }]);
    // Repetido no vuelve a avisar.
    await evento("account.disconnected", "za"); await processChannelEventsOnce();
    expect(await avisos("canal")).toHaveLength(1);

    await evento("account.connected", "za"); await processChannelEventsOnce();
    expect(await estado("za")).toBe("activa");
    expect(await avisos("canal_volvio")).toEqual([[a.admin.id, "WhatsApp volvió a funcionar"]]);
    expect((await db().incidente.findMany()).every((i) => i.resueltoAt)).toBe(true);
  });

  it("si entra un mensaje, la cuenta que figuraba caída vuelve; si ya hay otra, no", async () => {
    await db().channelAccount.updateMany({ data: { estado: "error" } });
    await canal(b, "zb2");
    const mensaje = (cuenta: string) => ({ message: { id: "m" + cuenta, platformMessageId: "m" + cuenta, conversationId: "c" + cuenta, sender: { id: "5493815550000", name: "Ana" }, text: "Hola" } });
    await evento("message.received", "za", mensaje("za")); await evento("message.received", "zb", mensaje("zb"));
    await processChannelEventsOnce();
    expect([await estado("za"), await estado("zb"), await estado("zb2")]).toEqual(["activa", "error", "activa"]);
    expect(await db().lead.count({ where: { tenantId: a.tenant.id } })).toBe(1);
  });

  it("la revisión de las cuentas necesita dos fallas seguidas y no le cree a una lista vacía", async () => {
    const bien = { accountId: "zb", status: "healthy" }, mal = { accountId: "za", status: "error", needsReconnect: true, issues: ["Token expired"] };
    await revisarCanales([mal, bien]);
    expect(await estado("za")).toBe("activa");
    await revisarCanales([]);
    await revisarCanales([mal, bien]);
    expect([await estado("za"), await estado("zb")]).toEqual(["error", "activa"]);
    expect((await db().incidente.findFirstOrThrow()).detalle).toBe("Token expired");
    await revisarCanales([{ accountId: "za", status: "warning" }, bien]);
    expect(await estado("za")).toBe("activa");
  });

  it("Martina caída avisa a los diez minutos y se cierra cuando vuelve", async () => {
    config.AGENT_SERVICE_URL = "http://agente.test";
    let anda = false;
    vi.stubGlobal("fetch", vi.fn(async () => anda ? new Response('{"ok":true}') : Promise.reject(new Error("caída"))));
    const inicio = Date.now(), en = (minutos: number) => revisarSalud({ ahora: new Date(inicio + minutos * 60_000), todo: true });
    await en(0); await en(9);
    const servicio = async () => (await plataforma.get("/platform/salud").expect(200)).body.servicios.find((s: { clave: string }) => s.clave === "martina");
    expect(await servicio()).toMatchObject({ estado: "falla" });
    expect(await avisos("servicio")).toEqual([]);
    await en(10); await en(11);
    expect(await avisos("servicio")).toEqual([[superId, "Martina no responde"]]);
    anda = true; await en(12);
    expect(await avisos("servicio")).toEqual([[superId, "Martina no responde"], [superId, "Resuelto: Martina no responde"]]);
    expect(await servicio()).toMatchObject({ estado: "ok" });
    // Sin configurar no es una falla.
    config.AGENT_SERVICE_URL = undefined;
    expect(await servicio()).toMatchObject({ estado: "sin_configurar" });
  });

  it("una tarea detenida se avisa; después de una pausa se le da tiempo", async () => {
    const inicio = Date.now(), en = (minutos: number) => new Date(inicio + minutos * 60_000);
    await expect(latido("push", async () => { throw new Error("sin conexión"); })).rejects.toThrow("sin conexión");
    await latido("cargos", async () => 1);
    expect((await plataforma.get("/platform/salud")).body.procesos.find((p: { clave: string }) => p.clave === "push")).toMatchObject({ detalle: "sin conexión", okAl: null });
    // El equipo estuvo apagado: arranca de nuevo la cuenta.
    await anotarSalud("sistema", true, null, en(0)); await revisarSalud({ ahora: en(600) });
    expect(await db().incidente.count()).toBe(0);
    for (let m = 602; m <= 618; m += 2) await revisarSalud({ ahora: en(m) });
    expect((await db().incidente.findMany({ where: { resueltoAt: null } })).map((i) => i.nombre)).toEqual(["Se detuvo: Avisos push"]);
    expect(await avisos("servicio")).toEqual([[superId, "Se detuvo: Avisos push"]]);
  });

  it("el respaldo lo informa Dokploy, con su clave", async () => {
    config.BACKUP_WEBHOOK_SECRET = "clave-larga-de-respaldo";
    const contar = (datos: object, clave = "clave-larga-de-respaldo") => request(app).post("/webhooks/respaldo").set("Authorization", "Bearer " + clave).send(datos);
    const servicio = async () => (await plataforma.get("/platform/salud")).body.servicios.find((s: { clave: string }) => s.clave === "respaldo");
    await contar({ type: "databaseBackup", status: "success" }, "otra").expect(401);
    await contar({ type: "dokployRestart", status: "success" }).expect(200);
    expect(await servicio()).toMatchObject({ estado: "sin_datos" });
    await contar({ type: "databaseBackup", databaseName: "cubiko", status: "success" }).expect(200);
    await revisarSalud({ ahora: new Date() });
    expect(await servicio()).toMatchObject({ estado: "ok" });
    await contar({ databaseName: "cubiko", status: "error", errorMessage: "Sin permiso en el destino" }).expect(200);
    await revisarSalud({ ahora: new Date() });
    expect(await servicio()).toMatchObject({ estado: "falla", detalle: "Sin permiso en el destino" });
    await db().incidente.deleteMany();
    await db().salud.update({ where: { clave: "respaldo" }, data: { ok: true, okAl: new Date(Date.now() - 27 * 3_600_000) } });
    await revisarSalud({ ahora: new Date() });
    expect(await avisos("servicio")).toEqual([[superId, "No hay un respaldo reciente"]]);
  });

  it("las fallas se reintentan solo si no pueden mandar dos veces lo mismo", async () => {
    const viejo = await evento("message.received", "za"), nuevo = await evento("message.received", "zb");
    await db().channelWebhookEvent.updateMany({ data: { estado: "error", errorDetalle: "agent-ia respondió 500 al turno", intentos: 5 } });
    await db().channelWebhookEvent.update({ where: { id: viejo.id }, data: { recibidoAt: new Date(Date.now() - 30 * 3_600_000) } });
    const destino = await db().webhookEndpoint.create({ data: { tenantId: a.tenant.id, url: "https://x.test", eventos: ["lead.created"], secret: "x" } });
    const entrega = await db().webhookDelivery.create({ data: { endpointId: destino.id, evento: "lead.created", payload: { nombre: "Ana" }, estado: "fallida", intentos: 6, httpStatus: 500 } });
    const { body } = await plataforma.get("/platform/salud/fallas").expect(200);
    expect(body.data.map((f: { id: string; reintentable: boolean; inmobiliaria: string }) => [f.id, f.reintentable, f.inmobiliaria])).toEqual(expect.arrayContaining([[viejo.id, false, a.tenant.nombre], [nuevo.id, true, b.tenant.nombre], [entrega.id, true, a.tenant.nombre]]));
    expect(JSON.stringify(body)).not.toContain("Ana");
    await plataforma.post("/platform/salud/fallas/reintentar", { tipo: "entrante", id: viejo.id }).expect(409);
    expect((await plataforma.post("/platform/salud/fallas/reintentar", { tipo: "entrante" }).expect(200)).body).toEqual({ total: 1 });
    expect(await db().channelWebhookEvent.findUnique({ where: { id: nuevo.id } })).toMatchObject({ estado: "pendiente", intentos: 0, ingresoAt: null });
    await plataforma.post("/platform/salud/fallas/reintentar", { tipo: "webhook", id: entrega.id }).expect(200);
    expect(await db().webhookDelivery.findUnique({ where: { id: entrega.id } })).toMatchObject({ estado: "pendiente", intentos: 0 });
    expect((await plataforma.get("/platform/salud")).body.procesos.find((p: { clave: string }) => p.clave === "webhooks")).toMatchObject({ pendientes: 1 });
  });

  it("solo la plataforma ve la salud, y nadie cambia el estado de un canal desde la API", async () => {
    for (const ruta of ["", "/canales", "/fallas"]) await admin.get("/platform/salud" + ruta).expect(403);
    await admin.post("/platform/salud/fallas/reintentar", { tipo: "entrante" }).expect(403);
    const ctx = { rol: "admin" as const, userId: a.admin.id, tenantId: a.tenant.id };
    await anotarSalud("push", true);
    expect(await runWithContext(ctx, (tx) => tx.salud.count())).toBe(0);
    for (const funcion of ["salud_canales()", "fallas()", "colas()"]) expect(await runWithContext(ctx, (tx) => tx.$queryRawUnsafe("SELECT * FROM " + funcion))).toEqual([]);
    for (const funcion of ["canal_revisado('za', false)", "reintentar_fallas('entrante')", "revisar_incidente('x', 'x', true, 'x', now(), now())"]) {
      await expect(runWithContext(ctx, (tx) => tx.$executeRawUnsafe("SELECT " + funcion))).rejects.toThrow();
    }
    expect(await estado("za")).toBe("activa");
  });
});
