import { contactoConfirmado } from "../crm/movimientos.js";
import { validarNovedad } from "./busquedas.js";
import { propiedadesEnMensaje } from "./propiedades-compartidas.js";
import { plantillaParaChat } from "../integrations/templates.js";
import { ApiError } from "../../lib/errors.js";
import { latido } from "../../lib/latidos.js";
import { runWithContext } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { ZernioApiError } from "../../lib/zernio.js";
import { takeLeadInTx } from "../crm/service.js";
import { providerMessageId, sendThroughZernio } from "./dispatch.service.js";

type Envio = { operacion_id: string; asignacion_id: string | null };
/** Texto libre, o una plantilla con lo que se completó a mano. */
type Respuesta = Envio & ({ contenido: string } | { plantilla_id: string; valores: Record<string, string> });
export const VENTANA_MS = 24 * 60 * 60 * 1000;
const worker = { rol: "worker" as const };

export async function aceptarRespuesta(auth: AccessClaims, id: string, input: Respuesta, oportunidadId?: string) {
  const tenantId = auth.tenantId!;
  return runWithContext({ rol: auth.rol, tenantId, userId: auth.userId }, async tx => {
    await tx.$queryRaw`SELECT id FROM conversations WHERE id=${id}::uuid FOR UPDATE`;
    const chat = await tx.conversation.findFirst({ where: { id, tenantId }, include: {
      lead: true, handoffs: { orderBy: [{ asignadoAt: "desc" }, { id: "desc" }], take: 1 }
    } });
    if (!chat || chat.vendedorId !== auth.userId || chat.lead.assignedTo !== auth.userId)
      throw new ApiError("NOT_FOUND", "La conversación no está asignada a tu usuario.");
    const plantilla = "plantilla_id" in input ? await plantillaParaChat(tx, tenantId, id, input.plantilla_id, {
      responsable: (await tx.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { nombre: true } })).nombre, ...input.valores }) : null;
    if ("plantilla_id" in input && !plantilla) throw new ApiError("CONFLICT", "No se puede enviar esa plantilla. Revisá que esté aprobada y que no falten datos.");
    const contenido = "contenido" in input ? input.contenido : plantilla!.texto;
    const anterior = await tx.conversationMessage.findFirst({ where: { tenantId, operacionPanelId: input.operacion_id } });
    if (anterior) {
      if (anterior.conversationId !== id || anterior.autorPanelId !== auth.userId || anterior.contenido !== contenido ||
          anterior.asignacionEnvioId !== input.asignacion_id) throw new ApiError("CONFLICT", "La operación corresponde a otra respuesta.");
      return { id: String(anterior.id), estado: anterior.estadoEnvio };
    }
    if ((chat.handoffs[0]?.id ?? null) !== input.asignacion_id ||
        !["esperando_humano","humano"].includes(chat.estado) || ["ganada","perdida"].includes(chat.lead.estado))
      throw new ApiError("CONFLICT", "Cambió la atención de este lead. Actualizá la conversación.");
    if (chat.canal === "tiktok" || !chat.channelAccountId || !chat.providerConversationId)
      throw new ApiError("CONFLICT", "Este hilo todavía no tiene un canal de salida conectado.");
    const [cuenta] = await tx.$queryRaw<{ activa: boolean }[]>`SELECT crm_canal_activo(${id}::uuid) AS activa`;
    if (!cuenta?.activa) throw new ApiError("CONFLICT", "El canal ya no está conectado.");
    if (!plantilla && !oportunidadId && chat.canal === "whatsapp" && chat.lastLeadMessageAt && Date.now() - chat.lastLeadMessageAt.getTime() >= VENTANA_MS)
      throw new ApiError("CONFLICT", "Pasaron más de 24 horas del último mensaje de la persona. WhatsApp solo permite enviarle una plantilla.");
    if (oportunidadId) {
      const [habilitada] = await tx.$queryRaw<{id:string}[]>`SELECT o.id FROM martina_oportunidades o JOIN martina_coincidencias m USING(tenant_id,busqueda_id,propiedad_id,conversation_id)
        JOIN conversations c ON c.id=o.conversation_id JOIN tenants t ON t.id=o.tenant_id WHERE c.id=${id}::uuid AND o.id=${oportunidadId}::uuid
        AND o.descartada_at IS NULL AND c.permiso_novedades AND (c.canal='web' OR c.ultimo_mensaje_lead_at>now()-interval '24 hours'
        OR (c.canal='whatsapp' AND 'plantillas'=ANY(t.funciones_activas) AND EXISTS (SELECT FROM whatsapp_templates w WHERE w.id=t.novedades_plantilla_id AND w.status='APPROVED' AND w.deleted_at IS NULL)))`;
      if (!habilitada) throw new ApiError("CONFLICT","Revisá la vigencia de la oferta, el permiso de contacto y la ventana del canal.");
    }
    await takeLeadInTx(tx, auth, chat.leadId);
    const mensaje = await tx.conversationMessage.create({ data: {
      tenantId, conversationId: id, rol: "vendedor", tipo: plantilla ? "plantilla" : "texto", contenido,
      ...(oportunidadId && { meta: { oportunidad_id: oportunidadId } }),
      ...(plantilla && { meta: { plantilla_id: plantilla.id, plantilla: plantilla.template } }),
      autorPanelId: auth.userId, operacionPanelId: input.operacion_id, asignacionEnvioId: input.asignacion_id, estadoEnvio: "pendiente"
    }, select: { id: true, estadoEnvio: true } });
    return { id: String(mensaje.id), estado: mensaje.estadoEnvio };
  });
}

/** El reclamo se confirma antes de la llamada de red. Una caída después del reclamo requiere conciliación. */
export async function despacharRespuesta(send = sendThroughZernio) {
  const fila = await runWithContext(worker, async tx => {
    await tx.$executeRaw`UPDATE conversation_messages SET estado_envio='incierto' WHERE estado_envio='enviando'
      AND envio_iniciado_at < now()-interval '2 minutes'`;
    const [m] = await tx.$queryRaw<{ id: bigint; tenant_id: string; conversation_id: string }[]>`
      WITH proximo AS (
        SELECT m.id FROM conversation_messages m WHERE m.estado_envio='pendiente'
        AND NOT EXISTS (SELECT FROM conversation_messages otra WHERE otra.conversation_id=m.conversation_id
          AND otra.id<m.id AND otra.estado_envio IN ('pendiente','enviando'))
        ORDER BY m.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED
      ) UPDATE conversation_messages m SET estado_envio='enviando',envio_iniciado_at=now()
        FROM proximo WHERE m.id=proximo.id RETURNING m.id,m.tenant_id,m.conversation_id`;
    return m;
  });
  if (!fila) return false;
  const ctx = { ...worker, tenantId: fila.tenant_id };
  try {
    await runWithContext(ctx, async tx => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id=${fila.tenant_id}::uuid FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM conversations WHERE id=${fila.conversation_id}::uuid FOR UPDATE`;
      const m = await tx.conversationMessage.findUniqueOrThrow({ where: { id: fila.id }, include: {
        conversation: { include: { channelAccount: true, lead: true, tenant: { select: { estado: true } } } }
      } });
      const c = m.conversation;
      // Una respuesta confirmada antes del cierre conserva su destino y su autor.
      const atencionValida = c.estado === "humano" ||
        (c.estado === "cerrada" && ["ganada", "perdida"].includes(c.lead.estado));
      if (c.canal === "tiktok" || c.tenant.estado !== "activo" || !atencionValida || c.vendedorId !== m.autorPanelId ||
          c.lead.assignedTo !== m.autorPanelId ||
          !c.providerConversationId || c.channelAccount?.estado !== "activa" || c.channelAccount.tenantId !== fila.tenant_id) {
        await tx.conversationMessage.update({ where: { id: m.id }, data: { estadoEnvio: "fallido" } });
        return;
      }
      const { oportunidad_id: oid, plantilla } = (m.meta ?? {}) as { oportunidad_id?: string; plantilla?: object };
      const novedad = oid ? await validarNovedad(tx, fila.tenant_id, c.id, oid, m.contenido) : { template: plantilla };
      if (!novedad) {
        await tx.conversationMessage.update({ where: { id: m.id }, data: { estadoEnvio: "fallido" } });
        return;
      }
      const propiedades = await propiedadesEnMensaje(fila.tenant_id, m.contenido);
      const res = c.canal === "web" ? { id: "web:"+m.operacionPanelId } : await send({ template: novedad.template, accountId: c.channelAccount.zernioAccountId, providerConversationId: c.providerConversationId,
        content: m.contenido, idempotencyKey: m.operacionPanelId! });
      await tx.conversationMessage.update({ where: { id: m.id }, data: {
        estadoEnvio: "aceptado", aceptadoAt: new Date(), providerMessageId: providerMessageId(res)
      } });
      await contactoConfirmado(tx, fila.tenant_id, c.leadId, String(m.id), m.autorPanelId!);
      if (propiedades.length) await tx.leadPropiedadCompartida.createMany({ data: propiedades.map(p => ({
        tenantId: fila.tenant_id, leadId: c.leadId, mensajeId: m.id, propiedadId: p.id, titulo: p.titulo, slug: p.slug, orden: p.orden
      })), skipDuplicates: true });
    }, { timeout: 30000 });
  } catch (err) {
    const rechazo = err instanceof ZernioApiError && err.httpStatus !== undefined && err.httpStatus >= 400 &&
      err.httpStatus < 500 && ![408,409,429].includes(err.httpStatus);
    await runWithContext(ctx, tx => tx.conversationMessage.updateMany({ where: { id: fila.id, estadoEnvio: "enviando" },
      data: { estadoEnvio: rechazo ? "fallido" : "incierto" } }));
  }
  return true;
}

export function iniciarDespachoHumano() {
  let ocupado = false;
  const tick = async () => {
    if (ocupado) return;
    ocupado = true;
    try { await latido("respuestas", async () => { for (let i = 0; i < 25 && await despacharRespuesta(); i++) { /* drenar pendientes */ } }); }
    catch { console.error("[bandeja] Falló el despacho de respuestas."); }
    finally { ocupado = false; }
  };
  setInterval(tick, 500).unref();
}
