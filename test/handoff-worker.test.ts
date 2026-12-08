import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { runWithContext } from "../src/lib/prisma.js";
import { processHandoffsOnce, startHandoffWorker, stopHandoffWorker } from "../src/modules/agent/handoff.worker.js";
import { abrirConversacion, derivar, tomarConversacion } from "../src/modules/agent/service.js";
import { closeLead } from "../src/modules/crm/service.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, truncateAll } from "./helpers.js";

const ayer = () => new Date(Date.now() - 86_400_000);
const haceUnMinuto = () => new Date(Date.now() - 60_000);

async function derivacionVencida(tenantId: string) {
  const { conversation, lead } = await abrirConversacion(tenantId, { canal: "whatsapp", canalRef: randomUUID() });
  const { handoff } = await derivar(tenantId, conversation.id, { motivo: "visita" });
  await adminDb().handoff.update({
    where: { id: handoff.id }, data: { asignadoAt: ayer(), venceAt: haceUnMinuto() }
  });
  return { conversationId: conversation.id, leadId: lead.id, id: handoff.id };
}

describe.runIf(DB_AVAILABLE)("Worker de derivaciones vencidas", () => {
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: typeof a;
  beforeEach(async () => {
    await truncateAll();
    [a, b] = await Promise.all([seedTenantWithUsers("turno-a"), seedTenantWithUsers("turno-b")]);
    await adminDb().tenant.updateMany({ data: { agentEnabled: true } });
  });

  it("conserva el pendiente, avisa una vez a cada admin propio y retoma con un vendedor nuevo", async () => {
    const db = adminDb();
    const h = await derivacionVencida(a.tenant.id);
    const otro = await derivacionVencida(b.tenant.id);
    // Apagar la generación de respuestas no interrumpe una asignación humana.
    await db.tenant.update({ where: { id: a.tenant.id }, data: { agentEnabled: false } });
    const revisar = () => processHandoffsOnce([a.tenant.id]);
    const leer = () => db.handoff.findUniqueOrThrow({ where: { id: h.id } });
    const aviso = { title: "Derivación sin reemplazo" };
    await Promise.all([revisar(), revisar()]);
    const pendiente = await leer();
    expect(pendiente).toMatchObject({ resultado: "pendiente", vendedorId: a.agente.id });
    expect(pendiente.reintentarAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await db.handoff.findUniqueOrThrow({ where: { id: otro.id } })).toMatchObject({ reintentarAt: null });
    expect(await db.notification.findMany({ where: aviso })).toMatchObject([
      { tenantId: a.tenant.id, userId: a.admin.id, href: `/consultas/${h.leadId}` }
    ]);
    const avisosVisibles = (tenantId: string, userId: string, rol: "agente" | "admin") =>
      runWithContext({ tenantId, userId, rol }, tx => tx.notification.count({ where: aviso }));
    expect(await avisosVisibles(a.tenant.id, a.admin.id, "admin")).toBe(1);
    expect(await avisosVisibles(a.tenant.id, a.agente.id, "agente")).toBe(0);
    expect(await avisosVisibles(b.tenant.id, b.admin.id, "admin")).toBe(0);

    await revisar();
    expect((await leer()).reintentarAt).toEqual(pendiente.reintentarAt);
    const adelantarRevision = () => db.handoff.update({ where: { id: h.id }, data: { reintentarAt: haceUnMinuto() } });
    await adelantarRevision();
    await revisar();
    expect(await db.notification.count({ where: aviso })).toBe(1);
    const nuevo = await db.user.create({ data: {
      tenantId: a.tenant.id, rol: "agente", nombre: "Reemplazo", email: "reemplazo@turno.test",
      passwordHash: a.agente.passwordHash
    } });
    await adelantarRevision();
    await Promise.all([revisar(), revisar()]);
    expect((await leer()).resultado).toBe("timeout_reasignado");
    const intentos = await db.handoff.findMany({ where: { conversationId: h.conversationId }, orderBy: { asignadoAt: "asc" } });
    expect(intentos).toHaveLength(2);
    expect(intentos[1]).toMatchObject({ resultado: "pendiente", vendedorId: nuevo.id, reintentarAt: null });
    expect(await db.lead.findUniqueOrThrow({ where: { id: h.leadId } })).toMatchObject({ assignedTo: nuevo.id });
    await tomarConversacion({ rol: "agente", tenantId: a.tenant.id, userId: nuevo.id }, h.conversationId);
    await db.handoff.update({ where: { id: intentos[1].id }, data: { asignadoAt: ayer(), venceAt: haceUnMinuto() } });
    await revisar();
    expect(await db.conversation.findUniqueOrThrow({ where: { id: h.conversationId } })).toMatchObject({
      estado: "humano", vendedorId: nuevo.id
    });
    expect(await db.handoff.count({ where: { conversationId: h.conversationId } })).toBe(2);
    expect(await db.handoff.findUniqueOrThrow({ where: { id: intentos[1].id } })).toMatchObject({ resultado: "tomado" });
  });

  it("omite inmobiliarias suspendidas y respeta tanto la toma del último vendedor como el cierre comercial", async () => {
    const db = adminDb();
    const h = await derivacionVencida(a.tenant.id);
    const otro = await derivacionVencida(b.tenant.id);
    await db.tenant.update({ where: { id: b.tenant.id }, data: { estado: "suspendido" } });
    const revisar = () => processHandoffsOnce([b.tenant.id, a.tenant.id]);
    await revisar();
    expect(await db.handoff.findUniqueOrThrow({ where: { id: otro.id } })).toMatchObject({ resultado: "pendiente", reintentarAt: null });
    const vendedor = { rol: "agente" as const, tenantId: a.tenant.id, userId: a.agente.id };
    await tomarConversacion(vendedor, h.conversationId);
    const cerrada = await derivacionVencida(a.tenant.id);
    await closeLead(vendedor, cerrada.leadId, { resultado: "perdida", motivo: "sin_interes" });
    await revisar();
    expect(await db.handoff.findUniqueOrThrow({ where: { id: h.id } })).toMatchObject({ resultado: "tomado" });
    expect(await db.lead.findUniqueOrThrow({ where: { id: cerrada.leadId } })).toMatchObject({
      estado: "perdida", assignedTo: a.agente.id
    });
    expect(await db.handoff.findUniqueOrThrow({ where: { id: cerrada.id } })).toMatchObject({ resultado: "rechazado" });
    expect(await db.notification.count({ where: { title: "Derivación sin reemplazo" } })).toBe(1);
  });

  it("difiere una reserva concurrente del reemplazo sin alertar al administrador", async () => {
    const db = adminDb();
    const h = await derivacionVencida(a.tenant.id);
    const otro = await db.user.create({ data: {
      tenantId: a.tenant.id, rol: "agente", nombre: "Otro", email: "otro@turno.test", passwordHash: a.agente.passwordHash
    } });
    await db.vendedorAgente.create({ data: { tenantId: a.tenant.id, userId: otro.id } });
    await db.$transaction(async tx => {
      await tx.$queryRaw`select user_id from vendedores_agente where user_id = ${otro.id}::uuid for update`;
      await processHandoffsOnce([a.tenant.id]);
      expect(await db.handoff.findUniqueOrThrow({ where: { id: h.id } })).toMatchObject({ resultado: "pendiente", reintentarAt: null });
    });
    await processHandoffsOnce([a.tenant.id]);
    expect(await db.notification.count({ where: { title: "Derivación sin reemplazo" } })).toBe(0);
    expect(await db.lead.findUniqueOrThrow({ where: { id: h.leadId } })).toMatchObject({ assignedTo: otro.id });
  });

  it("recupera pendientes al arrancar y procesa los vencimientos posteriores desde el temporizador", async () => {
    const h = await derivacionVencida(a.tenant.id);
    const anteriores = config.HANDOFF_WORKER_TENANT_IDS;
    config.HANDOFF_WORKER_TENANT_IDS = [a.tenant.id];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const esperarRevision = (id: string) => vi.waitFor(async () => {
      const fila = await adminDb().handoff.findUniqueOrThrow({ where: { id } });
      expect(fila.reintentarAt).toBeInstanceOf(Date);
    });
    try {
      startHandoffWorker();
      await esperarRevision(h.id);
      const siguiente = await derivacionVencida(a.tenant.id);
      await vi.advanceTimersByTimeAsync(30_000);
      await esperarRevision(siguiente.id);
    } finally {
      stopHandoffWorker();
      vi.useRealTimers();
      config.HANDOFF_WORKER_TENANT_IDS = anteriores;
    }
  });
});
