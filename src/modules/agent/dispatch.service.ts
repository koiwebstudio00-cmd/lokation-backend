import { esChatDeAlquiler } from "./pedidos-alquiler.js";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { zernioFetch } from "../../lib/zernio.js";
import { validarNovedad } from "./busquedas.js";
import * as outbound from "./outbound.repo.js";
import { managedLinksValid, propiedadesEnMensaje } from "./propiedades-compartidas.js";

const FOLLOWUP_DELAY_MS = 2 * 60 * 60 * 1000;

export interface SendResult {
  data?: { messageId?: string; conversationId?: string };
  id?: string;
  message?: { id?: string; platformMessageId?: string };
}

export interface DispatchInput {
  tenantId: string;
  conversationId: string;
  operationKey: string;
  content: string;
  handoffId?: string;
  oportunidadId?: string;
  avisoLimite?: boolean;
}

type SendMessage = (input: {
  accountId: string;
  providerConversationId: string;
  content: string;
  idempotencyKey: string;
  template?: object;
}) => Promise<SendResult>;

export async function sendThroughZernio(input: Parameters<SendMessage>[0]) {
  return zernioFetch<SendResult>(
    `/inbox/conversations/${encodeURIComponent(input.providerConversationId)}/messages`,
    {
      method: "POST",
      body: { accountId: input.accountId, ...(input.template ? { template: input.template } : { message: input.content }) },
      headers: { "Idempotency-Key": input.idempotencyKey }
    }
  );
}

export function providerMessageId(result: SendResult) {
  return result.data?.messageId ?? result.message?.platformMessageId ?? result.message?.id ?? result.id ?? null;
}

/** Comprueba tenant, canal y última transición humana dentro del contexto interno. */
async function target(tx: Tx, input: DispatchInput) {
  const [tenant, conversation] = await Promise.all([
    tx.tenant.findUnique({ where: { id: input.tenantId },
      select: { slug:true,sitePublished:true,estado: true, agentEnabled: true, followupEnabled: true } }),
    tx.conversation.findFirst({ where: { id: input.conversationId, tenantId: input.tenantId },
      select: { id: true, leadId: true, canal: true, estado: true, channelAccountId: true, providerConversationId: true } })
  ]);
  if (!conversation) throw new ApiError("NOT_FOUND", "El recurso no existe.");
  if (tenant?.estado !== "activo" || !tenant.agentEnabled) return null;
  if (!conversation.channelAccountId || !conversation.providerConversationId) return null;
  if (input.handoffId) {
    if (conversation.estado !== "esperando_humano") return null;
    const handoff = await tx.handoff.findFirst({
      where: { id: input.handoffId, tenantId: input.tenantId,
        conversationId: conversation.id, resultado: "pendiente" },
      select: { id: true }
    });
    if (!handoff) return null;
  } else if (conversation.estado !== "bot") return null;
  const channel = await tx.channelAccount.findFirst({
    where: { id: conversation.channelAccountId, tenantId: input.tenantId, estado: "activa" },
    select: { zernioAccountId: true }
  });
  if (!channel) return null;
  return {
    siteSlug:tenant.slug,sitePublished:tenant.sitePublished,
    canal: conversation.canal,
    accountId: channel.zernioAccountId,
    leadId: conversation.leadId,
    providerConversationId: conversation.providerConversationId,
    followupEnabled: tenant.followupEnabled
  };
}

/**
 * Guarda el intento antes de llamar al proveedor. Un intento sin 2xx local
 * queda incierto: ni un timeout ni un 5xx autorizan un reenvío automático.
 */
export async function dispatchAgentMessage(input: DispatchInput, send: SendMessage = sendThroughZernio) {
  const ctx = { rol: "worker" as const, tenantId: input.tenantId };
  const propiedades = await propiedadesEnMensaje(input.tenantId, input.content);
  const prepared = await runWithContext(ctx, async (tx) => {
    const owned = await tx.conversation.findFirst({
      where: { id: input.conversationId, tenantId: input.tenantId }, select: { id: true }
    });
    if (!owned) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const existing = await tx.outboundMessageAttempt.findUnique({
      where: { tenantId_operationKey: { tenantId: input.tenantId, operationKey: input.operationKey } }
    });
    if (!existing && !await target(tx, input)) return null;
    // La plantilla de una novedad puede diferir de la oferta de texto. El
    // intento debe conservar lo que verá el destinatario para conciliarlo.
    const novedad = input.oportunidadId ? await validarNovedad(tx, input.tenantId, input.conversationId, input.oportunidadId, input.content) : {};
    if (!novedad) return null;
    const content = novedad.texto ?? input.content;
    const preparado = existing ? { attempt: existing, created: false } : await outbound.prepareAttempt(tx, {
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      operationKey: input.operationKey,
      content,
      handoffId: input.handoffId
    }, { clase: input.avisoLimite ? "aviso" : input.oportunidadId ? "seguimiento" : "mensaje", plantillaId: novedad.id });
    return { ...preparado, content, plantillaId: novedad.id };
  }).catch((error: unknown) => {
    if (error instanceof outbound.SinCupo) return "agotado" as const;
    throw error;
  });
  if (prepared === "agotado") return { status: "cancelled" as const, sinCupo: true };
  if (!prepared) return { status: "cancelled" as const };
  const { attempt, created } = prepared;
  if (attempt.conversationId !== input.conversationId || attempt.content !== prepared.content ||
    attempt.handoffId !== (input.handoffId ?? null)) {
    throw new ApiError("CONFLICT", "La clave de envío ya fue usada con otro mensaje.");
  }
  if (!created) {
    if (attempt.status === "sent") return { status: "replayed" as const, providerMessageId: attempt.providerMessageId };
    if (attempt.status === "cancelled") return { status: "cancelled" as const };
    throw new ApiError("CONFLICT", "El resultado del envío requiere revisión antes de continuar.");
  }

  try {
    return await runWithContext(ctx, async (tx) => {
      // El envío espera a una suspensión o toma humana en curso. A la inversa,
      // esas transiciones esperan a que termine esta llamada corta al proveedor.
      await tx.$queryRaw`select id from tenants where id = ${input.tenantId}::uuid for share`;
      await tx.$queryRaw`select id from conversations where id = ${input.conversationId}::uuid for update`;
      const current = await target(tx, input);
      const novedad = input.oportunidadId ? await validarNovedad(tx, input.tenantId, input.conversationId, input.oportunidadId, input.content) : {};
      if (!current || !novedad || novedad.id !== prepared.plantillaId || (novedad.texto ?? input.content) !== attempt.content ||
          !managedLinksValid(input.content,current.sitePublished?propiedades:[],current.siteSlug)) {
        await outbound.markCancelled(tx, attempt.id);
        return { status: "cancelled" as const };
      }
      const result = current.canal === "web" ? { id: "web:"+attempt.id } : await send({
        template: novedad.template, accountId: current.accountId,
        providerConversationId: current.providerConversationId,
        content: attempt.content,
        idempotencyKey: attempt.id
      });
      const messageId = providerMessageId(result);
      await outbound.markSent(tx, attempt.id, messageId);
      const mensaje = await tx.conversationMessage.create({ select: { id: true }, data: {
        tenantId: input.tenantId,
        conversationId: input.conversationId,
        rol: "agente_ia",
        tipo: novedad.template ? "plantilla" : "texto",
        contenido: novedad.texto ?? attempt.content,
        providerMessageId: messageId,
        estadoEnvio: "aceptado", aceptadoAt:new Date(),
        meta: { outbound_attempt_id: attempt.id, ...(input.oportunidadId && { oportunidad_id: input.oportunidadId }), ...(novedad.id && { plantilla_id: novedad.id }), ...(input.handoffId ? { handoff_id: input.handoffId } : {}) }
      } });
      if (propiedades.length) await tx.leadPropiedadCompartida.createMany({ data: propiedades.map(p => ({
        tenantId: input.tenantId, leadId: current.leadId, mensajeId: mensaje.id,
        propiedadId: p.id, slug: p.slug, titulo: p.titulo, orden: p.orden
      })) });
      if (!input.handoffId && current.canal === "whatsapp" && current.followupEnabled &&
          !await esChatDeAlquiler(tx, input.conversationId)) {
        await tx.conversation.update({ where: { id: input.conversationId }, data: {
          followupStep: 1,
          followupDueAt: new Date(Date.now() + FOLLOWUP_DELAY_MS),
          followupClaimedAt: null
        } });
      }
      return { status: "sent" as const, providerMessageId: messageId };
    }, { maxWait: 5000, timeout: 30000 });
  } catch (error) {
    await runWithContext(ctx, (tx) => outbound.resolverFallo(tx, attempt.id, error));
    throw error;
  }
}
