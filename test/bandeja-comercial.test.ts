import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { io } from "socket.io-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { processHandoffsOnce } from "../src/modules/agent/handoff.worker.js";
import { conectarBandeja } from "../src/modules/bandeja/realtime.js";
import { despacharRespuesta } from "../src/modules/agent/respuestas-vendedor.js";
import { ingresarPendientes, processChannelEventsOnce } from "../src/modules/integrations/zernioWebhook.worker.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Bandeja privada de vendedores", () => {
  const app = buildTestApp();
  conectarBandeja(app);
  const db = adminDb;
  let equipo: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let otro: typeof equipo;
  let par: { id: string; email: string };
  let cuenta: string, hilo: string, lead: string, asignacion: string;
  const thread = "hilo-prueba", account = "cuenta-prueba";
  const ruta = () => `/v1/conversations/${hilo}/messages`;

  async function sesion(email: string) {
    const browser = request.agent(app);
    const login = await browser.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return { browser, post: (path: string) => browser.post(path).set("x-csrf-token", login.body.csrf_token) };
  }
  async function evento(event: string, id: string, texto?: string) {
    return db().channelWebhookEvent.create({ data: { evento: event, zernioEventId: randomUUID(),
      payload: { event, account: { id: account, platform: "whatsapp" }, message: { id, text: texto ?? "",
        conversationId: thread, sender: { id: "5493800000000" } } } } });
  }
  beforeEach(async () => {
    await truncateAll();
    [equipo, otro] = await Promise.all([seedTenantWithUsers("bandeja"), seedTenantWithUsers("otra")]);
    par = await db().user.create({ data: { tenantId: equipo.tenant.id, rol: "agente", email: "par@example.test",
      nombre: "Par", passwordHash: equipo.agente.passwordHash } });
    cuenta = (await db().channelAccount.create({ data: { tenantId: equipo.tenant.id,
      canal: "whatsapp", zernioProfileId: "perfil", zernioAccountId: account, conectadaPor: equipo.admin.id } })).id;
    await evento("message.received", "entrada-1", "Quiero información");
    await ingresarPendientes(new Set([equipo.tenant.id]));
    const c = await db().conversation.findFirstOrThrow({ where: { channelAccountId: cuenta } });
    hilo = c.id; lead = c.leadId;
    await db().lead.update({ where: { id: lead }, data: { assignedTo: equipo.agente.id } });
    await db().conversation.update({ where: { id: hilo }, data: { estado: "esperando_humano", vendedorId: equipo.agente.id } });
    asignacion = (await db().handoff.create({ data: { tenantId: equipo.tenant.id, conversationId: hilo,
      vendedorId: equipo.agente.id, motivo: "visita", venceAt: new Date(Date.now() + 900000) } })).id;
  });

  it("registra con Martina pausada, toma al responder y conserva la autoría y los acuses", async () => {
    const usuarios = await Promise.all([equipo.agente, par, otro.agente, equipo.admin].map(u => sesion(u.email)));
    const [titular, vecino, externo, admin] = usuarios;
    const operacion = { contenido: "Coordinamos por acá", operacion_id: randomUUID(), asignacion_id: asignacion };
    for (const ajeno of [vecino!, externo!]) {
      await ajeno.browser.get(ruta()).expect(404);
      await ajeno.post(ruta()).send(operacion).expect(404);
    }
    await admin!.post(ruta()).send(operacion).expect(404);
    await titular!.post(ruta()).send({ ...operacion, asignacion_id: randomUUID() }).expect(409);
    await evento("message.received", "entrada-2", "Prefiero una casa");
    await evento("message.received", "entrada-2", "Prefiero una casa");
    await ingresarPendientes(new Set([equipo.tenant.id]));
    expect((await titular!.browser.get(ruta()).expect(200)).body.data.map((m: { contenido: string }) => m.contenido))
      .toEqual(["Quiero información", "Prefiero una casa"]);
    const inmueble = await db().property.create({ data: { tenantId: equipo.tenant.id, userId: par.id, titulo: "Casa de prueba",
      tipo: "casa", operacion: "venta", moneda: "USD", precio: 80000 } });
    await db().lead.update({ where: { id: lead }, data: { propertyId: inmueble.id } });
    await vecino!.browser.get(`/v1/leads/${lead}`).expect(404);
    await vecino!.browser.get(ruta()).expect(404);
    const respuestas = await Promise.all([0,1].map(() => titular!.post(ruta()).send(operacion).expect(202)));
    expect(respuestas[0]!.body.id).toBe(respuestas[1]!.body.id);
    expect(await db().handoff.findUniqueOrThrow({ where: { id: asignacion } })).toMatchObject({ resultado: "tomado" });
    expect(await db().lead.findUniqueOrThrow({ where: { id: lead } })).toMatchObject({ tomadoPor: equipo.agente.id });
    await admin!.post(`/v1/conversations/${hilo}/release`).expect(409);
    const send = vi.fn(async () => ({ id: "salida-1" }));
    expect(await despacharRespuesta(send)).toBe(true);
    expect(await despacharRespuesta(send)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ accountId: account, providerConversationId: thread,
      content: operacion.contenido, idempotencyKey: operacion.operacion_id });
    for (const tipo of ["message.read","message.delivered"]) {
      await evento(tipo, "salida-1");
      await processChannelEventsOnce({ bufferMs: 0, codeTenantIds: new Set([equipo.tenant.id]) });
    }
    expect((await titular!.browser.get(ruta()).expect(200)).body.data.at(-1)).toMatchObject({
      estado_envio: "leido", autor_panel_id: equipo.agente.id, contenido: operacion.contenido });
    await titular!.post(ruta()).send({ ...operacion, operacion_id: randomUUID() }).expect(202);
    await titular!.post(`/v1/leads/${lead}/close`).send({ resultado: "ganada", operacion: "venta" }).expect(200);
    await titular!.post(ruta()).send({ ...operacion, operacion_id: randomUUID() }).expect(409);
    const ambiguo = vi.fn(async () => { throw new Error("timeout"); });
    await despacharRespuesta(ambiguo);
    expect(ambiguo).toHaveBeenCalledTimes(1);
    expect(await despacharRespuesta(ambiguo)).toBe(false);
    expect((await titular!.browser.get(ruta()).expect(200)).body.data.at(-1).estado_envio).toBe("incierto");
  });

  it("avisa a ambos vendedores al cambiar de dueño y reconcilia al reconectar con otro ticket", async () => {
    const base = "http://127.0.0.1:" + (app.address() as AddressInfo).port;
    const [primero, segundo] = await Promise.all([sesion(equipo.agente.email), sesion(par.email)]);
    const ticket = async (usuario: typeof primero) => (await usuario.post("/v1/conversations/realtime-ticket").expect(200)).body.ticket;
    const abrir = (valor: string) => io(base, { path: "/bandeja/socket.io", transports: ["websocket"], extraHeaders: {
      Origin: new URL(config.FRONT_URL).origin }, auth: { ticket: valor }, reconnection: false, forceNew: true });
    const anterior = await ticket(primero);
    const a = abrir(anterior), b = abrir(await ticket(segundo));
    const verA = vi.fn(), verB = vi.fn();
    a.on("bandeja.actualizada", verA); b.on("bandeja.actualizada", verB);
    try {
      await vi.waitFor(() => { expect(verA).toHaveBeenCalled(); expect(verB).toHaveBeenCalled(); }, { timeout: 3500 });
      const replay = abrir(anterior);
      try { await new Promise<void>(resolve => replay.once("connect_error", () => resolve())); }
      finally { replay.close(); }
      verA.mockClear(); verB.mockClear();
      await db().conversationMessage.create({ data: { tenantId: equipo.tenant.id, conversationId: hilo, contenido: "Nueva consulta", rol: "lead" } });
      await vi.waitFor(() => expect(verA).toHaveBeenCalled(), { timeout: 3000 });
      expect(verB).not.toHaveBeenCalled();
      expect(Object.keys(verA.mock.calls[0]![0])).toEqual(["version"]);
      verA.mockClear();
      await db().handoff.update({ where: { id: asignacion }, data: {
        asignadoAt: new Date(Date.now() - 20 * 60000), venceAt: new Date(Date.now() - 60000)
      } });
      await processHandoffsOnce([equipo.tenant.id]);
      expect((await db().handoff.findUniqueOrThrow({ where: { id: asignacion } })).resultado).toBe("timeout_reasignado");
      await vi.waitFor(() => { expect(verA).toHaveBeenCalled(); expect(verB).toHaveBeenCalled(); }, { timeout: 3000 });
      await primero.browser.get(ruta()).expect(404);
      await primero.post(ruta()).send({ contenido: "Borrador viejo", operacion_id: randomUUID(), asignacion_id: asignacion }).expect(404);
      b.close();
      await evento("message.received", "entrada-3", "Sigo interesado");
      await ingresarPendientes(new Set([equipo.tenant.id]));
      const reconectado = abrir(await ticket(segundo));
      try {
        await new Promise(resolve => reconectado.once("bandeja.actualizada", resolve));
        expect((await segundo.browser.get(ruta()).expect(200)).body.data.at(-1).contenido).toBe("Sigo interesado");
      } finally { reconectado.close(); }
    } finally { a.close(); b.close(); }
  }, 15000);
});
