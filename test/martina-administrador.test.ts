import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { derivar, setDisponibilidad } from "../src/modules/agent/service.js";
import { despacharRespuesta } from "../src/modules/agent/respuestas-vendedor.js";
import { ingresarPendientes } from "../src/modules/integrations/zernioWebhook.worker.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("El administrador atiende los chats de Martina", () => {
  const app = buildTestApp();
  const db = adminDb;
  const cuenta = "cuenta-admin", thread = "hilo-admin";
  let equipo: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let otra: typeof equipo;
  let hilo: string, lead: string;

  async function sesion(email: string) {
    const browser = request.agent(app);
    const login = await browser.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return { get: (ruta: string) => browser.get("/v1" + ruta),
      post: (ruta: string, body: object = {}) => browser.post("/v1" + ruta).set("x-csrf-token", login.body.csrf_token).send(body) };
  }
  const chat = () => db().conversation.findUniqueOrThrow({ where: { id: hilo } });
  const consulta = () => db().lead.findUniqueOrThrow({ where: { id: lead } });
  const visita = () => derivar(equipo.tenant.id, hilo, { motivo: "visita", operationKey: "handoff:" + "b".repeat(64) });
  const sinVendedores = () => db().user.updateMany({ where: { tenantId: equipo.tenant.id, rol: "agente" }, data: { estado: "inactivo" } });

  beforeEach(async () => {
    await truncateAll();
    [equipo, otra] = await Promise.all([seedTenantWithUsers("jose"), seedTenantWithUsers("vecina")]);
    await db().tenant.update({ where: { id: equipo.tenant.id }, data: { martinaHabilitada: true, agentEnabled: true } });
    await db().channelAccount.create({ data: { tenantId: equipo.tenant.id, canal: "whatsapp",
      zernioProfileId: "perfil", zernioAccountId: cuenta, conectadaPor: equipo.admin.id } });
    await db().channelWebhookEvent.create({ data: { evento: "message.received", zernioEventId: randomUUID(),
      payload: { event: "message.received", account: { id: cuenta, platform: "whatsapp" },
        message: { id: "entrada", text: "Quiero visitar la casa", conversationId: thread, sender: { id: "5493810000000" } } } } });
    await ingresarPendientes();
    ({ id: hilo, leadId: lead } = await db().conversation.findFirstOrThrow({ where: { providerConversationId: thread } }));
  });

  it("sin vendedores recibe la derivación y responde desde el panel", async () => {
    await sinVendedores();
    expect(await visita()).toMatchObject({ vendedor: { id: equipo.admin.id }, handoff: { resultado: "pendiente" },
      lead: { assigned_to: equipo.admin.id } });
    expect(await visita()).toMatchObject({ vendedor: { id: equipo.admin.id } });
    expect(await db().handoff.count()).toBe(1);
    expect(await db().notification.count({ where: { userId: equipo.admin.id, title: "Consulta asignada" } })).toBe(1);

    const admin = await sesion(equipo.admin.email);
    const { conversacion } = (await admin.get(`/leads/${lead}/hilo`).expect(200)).body;
    expect(conversacion).toMatchObject({ vendedor_id: equipo.admin.id, salida_activa: true });
    await admin.post(`/conversations/${hilo}/messages`, { contenido: "¿Te queda bien el jueves?", operacion_id: randomUUID(),
      asignacion_id: conversacion.asignacion_id }).expect(202);
    const enviar = vi.fn(async () => ({ id: "wa-1" }));
    await despacharRespuesta(enviar);
    expect(enviar).toHaveBeenCalledWith(expect.objectContaining({ content: "¿Te queda bien el jueves?", accountId: cuenta }));
    expect(await chat()).toMatchObject({ estado: "humano", vendedorId: equipo.admin.id });
    expect(await consulta()).toMatchObject({ tomadoPor: equipo.admin.id, estado: "en_contacto" });
  });

  it("con vendedores el reparto no cambia, aunque ninguno esté disponible", async () => {
    await setDisponibilidad(equipo.tenant.id, equipo.agente.id, false);
    expect(await visita()).toMatchObject({ en_espera: true, vendedor: null });
    expect((await consulta()).assignedTo).toBeNull();
  });

  it("toma un chat que atiende Martina y la silencia", async () => {
    const admin = await sesion(equipo.admin.email);
    await admin.post(`/conversations/${hilo}/take`).expect(200);
    expect(await chat()).toMatchObject({ estado: "humano", vendedorId: equipo.admin.id, followupDueAt: null });
    expect(await consulta()).toMatchObject({ assignedTo: equipo.admin.id, tomadoPor: equipo.admin.id, etapa: "para_contactar" });
    await expect(visita()).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("toma uno que esperaba a un vendedor sin contarlo como toma del vendedor", async () => {
    expect(await visita()).toMatchObject({ vendedor: { id: equipo.agente.id } });
    const vendedor = await sesion(equipo.agente.email);
    await vendedor.get(`/leads/${lead}/hilo`).expect(200);
    const admin = await sesion(equipo.admin.email);
    await admin.post(`/conversations/${hilo}/take`).expect(200);
    expect(await db().handoff.findFirstOrThrow()).toMatchObject({ vendedorId: equipo.agente.id, resultado: "rechazado", tomadoAt: null });
    expect((await consulta()).assignedTo).toBe(equipo.admin.id);
    await vendedor.get(`/leads/${lead}/hilo`).expect(404);
  });

  it("no le saca el chat a quien ya lo atiende", async () => {
    await visita();
    const vendedor = await sesion(equipo.agente.email);
    await vendedor.post(`/conversations/${hilo}/take`).expect(200);
    const admin = await sesion(equipo.admin.email);
    for (const ruta of [`/conversations/${hilo}/take`, `/leads/${lead}/take`])
      expect((await admin.post(ruta).expect(409)).body.error.message).toContain("Otra persona");
    expect(await chat()).toMatchObject({ vendedorId: equipo.agente.id });
  });

  it("sigue desde el panel lo que se respondió desde el celular", async () => {
    await db().conversation.update({ where: { id: hilo }, data: { estado: "humano" } });
    const tomadoAt = new Date("2026-12-01T12:00:00Z");
    await db().lead.update({ where: { id: lead }, data: { tomadoAt, tomadoOrigen: "whatsapp_business_app" } });
    const admin = await sesion(equipo.admin.email);
    await admin.post(`/conversations/${hilo}/take`).expect(200);
    expect(await chat()).toMatchObject({ estado: "humano", vendedorId: equipo.admin.id });
    expect(await consulta()).toMatchObject({ assignedTo: equipo.admin.id, tomadoAt, tomadoOrigen: "whatsapp_business_app" });
  });

  it("un vendedor sin asignar y el administrador de otra inmobiliaria siguen sin acceso", async () => {
    await (await sesion(equipo.agente.email)).post(`/conversations/${hilo}/take`).expect(404);
    await (await sesion(otra.admin.email)).post(`/conversations/${hilo}/take`).expect(404);
    expect((await chat()).estado).toBe("bot");
  });
});
