import { contactoConfirmado } from "../crm/movimientos.js";
import { ApiError } from "../../lib/errors.js";
import { runWithContext } from "../../lib/prisma.js";
import { zernioFetch } from "../../lib/zernio.js";
import { propiedadesEnMensaje } from "./propiedades-compartidas.js";

type Intento = {
  id: string;
  tipo: "vendedor" | "martina";
  texto: string;
  inicio: Date;
  clave: string | null;
};
type Remoto = {
  id: string;
  accountId: string;
  conversationId: string;
  direction: string;
  createdAt: string;
  message: string | null;
};
type Opciones = { tenant: string; chat: string; intento: string; confirmar?: string };
async function mensajesRecientes(cuenta: string, hilo: string) {
  const { messages } = await zernioFetch<{ messages: Remoto[] }>(
    "/inbox/conversations/" + encodeURIComponent(hilo) + "/messages",
    { query: { accountId: cuenta, sortOrder: "desc", limit: "100" } },
  );
  return messages;
}

/** Verifica evidencia del inbox del proveedor. Ninguna ruta de conciliación realiza envíos. */
export async function conciliarEnvio(o: Opciones, leer = mensajesRecientes) {
  const ctx = { rol: "worker" as const, tenantId: o.tenant };
  const { c, intentos } = await runWithContext(ctx, async (tx) => {
    const c = await tx.conversation.findFirst({
      where: { id: o.chat, tenantId: o.tenant },
      select: {
        id: true,
        leadId: true,
        providerConversationId: true,
        canal: true,
        channelAccount: { select: { zernioAccountId: true, tenantId: true } },
      },
    });
    if (
      !c?.channelAccount ||
      c.channelAccount.tenantId !== o.tenant ||
      !c.providerConversationId ||
      c.canal === "web"
    )
      throw new ApiError("NOT_FOUND", "El hilo no tiene un canal externo disponible.");
    const intentos = await tx.$queryRaw<
      Intento[]
    >`SELECT id::text,'vendedor' AS tipo,contenido AS texto,envio_iniciado_at AS inicio,NULL::text AS clave
      FROM conversation_messages WHERE conversation_id=${o.chat}::uuid AND tenant_id=${o.tenant}::uuid AND estado_envio='incierto'
      UNION ALL SELECT id::text,'martina',content,attempted_at,operation_key FROM outbound_message_attempts
      WHERE conversation_id=${o.chat}::uuid AND tenant_id=${o.tenant}::uuid AND
      (status='uncertain' OR (status='attempted' AND attempted_at<now()-interval '2 minutes'))`;
    return {
      c: { cuenta: c.channelAccount.zernioAccountId, hilo: c.providerConversationId, lead: c.leadId },
      intentos,
    };
  });
  const local = intentos.find((i) => i.id === o.intento);
  if (!local) throw new ApiError("NOT_FOUND", "El intento no está pendiente de conciliación en este hilo.");
  const remotos = await leer(c.cuenta, c.hilo);
  const coincide = (m: Remoto, i: Intento) =>
    m.accountId === c.cuenta &&
    m.conversationId === c.hilo &&
    m.direction === "outgoing" &&
    m.message === i.texto &&
    Math.abs(Date.parse(m.createdAt) - i.inicio.getTime()) <= 120000;
  const candidatas = remotos.filter(
    (m) => coincide(m, local) && intentos.filter((i) => coincide(m, i)).length === 1,
  );
  if (!o.confirmar)
    return { confirmado: false, candidatos: candidatas.map((m) => ({ id: m.id, fecha: m.createdAt })) };
  if (candidatas.length !== 1 || candidatas[0]?.id !== o.confirmar)
    throw new ApiError("CONFLICT", "Falta una coincidencia inequívoca de cuenta, hilo, texto y hora.");
  const remoto = candidatas[0],
    fecha = new Date(remoto.createdAt),
    propiedades = await propiedadesEnMensaje(o.tenant, local.texto);
  await runWithContext(ctx, async (tx) => {
    await tx.$queryRaw`SELECT id FROM conversations WHERE id=${o.chat}::uuid AND tenant_id=${o.tenant}::uuid FOR UPDATE`;
    const conocida = await tx.conversationMessage.findFirst({
      where: { tenantId: o.tenant, conversationId: o.chat, providerMessageId: remoto.id },
    });
    if (conocida) throw new ApiError("CONFLICT", "El ID del canal ya figura en el historial.");
    let mensaje: bigint;
    if (local.tipo === "vendedor") {
      mensaje = BigInt(local.id);
      const { count } = await tx.conversationMessage.updateMany({
        where: { id: mensaje, conversationId: o.chat, estadoEnvio: "incierto" },
        data: { estadoEnvio: "aceptado", aceptadoAt: fecha, providerMessageId: remoto.id },
      });
      if (!count) throw new ApiError("CONFLICT", "El intento cambió durante la revisión.");
      const autor = await tx.conversationMessage.findUniqueOrThrow({ where: { id: mensaje }, select: { autorPanelId: true } });
      if (autor.autorPanelId) await contactoConfirmado(tx, o.tenant, c.lead, String(mensaje), autor.autorPanelId, fecha);
    } else {
      const { count } = await tx.outboundMessageAttempt.updateMany({
        where: {
          id: local.id,
          tenantId: o.tenant,
          conversationId: o.chat,
          status: { in: ["uncertain", "attempted"] },
        },
        data: { status: "sent", providerMessageId: remoto.id, resolvedAt: new Date() },
      });
      if (!count) throw new ApiError("CONFLICT", "El intento cambió durante la revisión.");
      const reserva = await tx.martinaReserva.findFirst({
        where: { tenantId: o.tenant, conversationId: o.chat, intentoId: local.id },
        select: { paso: true, plantillaId: true }
      });
      const oid = local.clave?.startsWith("novedad:") ? local.clave.slice(8) : undefined;
      const m = await tx.conversationMessage.create({
        data: {
          tenantId: o.tenant,
          conversationId: o.chat,
          rol: "agente_ia",
          tipo: reserva?.plantillaId ? "plantilla" : "texto",
          contenido: local.texto,
          providerMessageId: remoto.id,
          createdAt: fecha,
          estadoEnvio:"aceptado", aceptadoAt:fecha,
          meta: { outbound_attempt_id: local.id, conciliado: true,
            ...(reserva?.paso && { automatic_followup: true, followup_step: reserva.paso }),
            ...(reserva?.plantillaId && { plantilla_id: reserva.plantillaId }), ...(oid && { oportunidad_id: oid }) },
        },
      });
      mensaje = m.id;
    }
    if (propiedades.length)
      await tx.leadPropiedadCompartida.createMany({
        data: propiedades.map((p) => ({
          tenantId: o.tenant,
          leadId: c.lead,
          mensajeId: mensaje,
          propiedadId: p.id,
          titulo: p.titulo,
          slug: p.slug,
          orden: p.orden,
        })),
        skipDuplicates: true,
      });
  });
  return { confirmado: true, proveedor_id: remoto.id };
}
