import { createHash } from "node:crypto";
import type { Lead, LeadEtapa, LeadEstado } from "@prisma/client";
import type { AccessClaims } from "../../lib/tokens.js";
import { ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";
import { programarContacto } from "./seguimiento.js";
import { exigirPipeline } from "./pipeline.js";

export type Operacion = { version: number; operacion_id: string };
export type Cambio = Operacion & {
  etapa: Exclude<LeadEtapa, "ganada" | "perdida" | "con_agente">;
  motivo?: string;
};

function estado(etapa: LeadEtapa): LeadEstado {
  if (etapa === "ganada" || etapa === "perdida") return etapa;
  return etapa === "con_agente" || etapa === "para_contactar" ? "nueva" : "en_contacto";
}

export function resultado(m: Pick<Lead, "id" | "etapa" | "etapaVersion" | "etapaDesde">) {
  return { id: m.id, estado: estado(m.etapa), etapa: m.etapa, etapaVersion: m.etapaVersion, etapaDesde: m.etapaDesde };
}

// Mismo orden de locks que takeLeadInTx. La visibilidad se valida de nuevo bajo lock.
export async function bloquearChatsDelCanal(tx: Tx, leadId: string) {
  await tx.$queryRaw`SELECT id FROM conversations WHERE lead_id=${leadId}::uuid
    AND channel_account_id IS NOT NULL AND estado <> 'cerrada' ORDER BY id FOR UPDATE`;
}

export async function bloquearConsulta(tx: Tx, auth: AccessClaims, id: string) {
  await bloquearChatsDelCanal(tx, id);
  await tx.$queryRaw`SELECT id FROM leads WHERE id=${id}::uuid AND tenant_id=${auth.tenantId}::uuid FOR UPDATE`;
  const lead = await tx.lead.findUnique({ where: { id, tenantId: auth.tenantId } });
  if (!lead) throw new ApiError("NOT_FOUND", "El recurso no existe.");
  if (auth.rol === "agente" && lead.assignedTo !== auth.userId)
    throw new ApiError("FORBIDDEN", "La consulta no está asignada a tu usuario.");
  return lead;
}

// Sólo metadatos del evento actual, con alcance LOCAL a esta transacción.
export async function eventoCRM(tx: Tx, meta: Record<string, string | undefined>) {
  await tx.$executeRaw`SELECT set_config('app.crm_evento',${JSON.stringify(meta)},true)`;
}

// Los cuerpos ya están normalizados por Zod. La firma evita guardar copias de notas o datos del cliente.
export async function preparar(tx: Tx, auth: AccessClaims, lead: Lead, input: Partial<Operacion>,
  destino: LeadEtapa, motivo?: string) {
  const tipo = destino === lead.etapa ? "correccion" : "movimiento";
  if (!input.operacion_id) {
    await eventoCRM(tx, { tipo, motivo, evento: "cierre" });
    return;
  }
  await exigirPipeline(tx, lead.tenantId, true);
  const firma = createHash("sha256").update(JSON.stringify([lead.id, auth.userId, input])).digest("hex");
  const operacionId = input.operacion_id;
  // También serializa dos consultas diferentes que intentan consumir la misma clave.
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lead.tenantId + operacionId},0))`;
  const previo = await tx.leadMovimiento.findUnique({
    where: { tenantId_operacionId: { tenantId: lead.tenantId, operacionId } }
  });
  if (previo) {
    if (previo.firma !== firma) throw new ApiError("CONFLICT", "La operación corresponde a otros datos.");
    return resultado({ id: lead.id, etapa: previo.etapa, etapaVersion: previo.version, etapaDesde: previo.desde });
  }
  if (lead.etapaVersion !== input.version) throw new ApiError("CONFLICT", "La consulta cambió. Actualizá la tarjeta.");
  await eventoCRM(tx, { tipo, motivo, evento: "etapa" in input ? "movimiento" : "cierre",
    operacion_id: operacionId, firma });
}

// Recibe sólo evidencia persistida. Aceptar el borrador para despacho o tomar
// la consulta no cuentan como respuesta. Una confirmación tardía no reabre cierres.
export async function contactoConfirmado(tx: Tx, tenantId: string, leadId: string, evento: string, actorId?: string, fecha = new Date()) {
  await eventoCRM(tx, { evento });
  const { count } = await tx.lead.updateMany({
    where: { id: leadId, tenantId, estado: "nueva", assignedTo: actorId,
      tenant: { crmEscritura: true }, ...(actorId && { etapa: "para_contactar" }) },
    data: { estado: "en_contacto" }
  });
  if (count && actorId) {
    await tx.leadStatusHistory.createMany({ data: [{
      tenantId, leadId, actorId, fromState: "nueva", toState: "en_contacto"
    }] });
  }

  // Los acuses demorados no inician otro ciclo tras una respuesta o una
  // reasignación. Para la app externa la evidencia es el evento del proveedor.
  const [actual] = await tx.$queryRaw<{ etapa: LeadEtapa }[]>`
    SELECT l.etapa FROM leads l JOIN tenants t ON t.id=l.tenant_id
    WHERE l.id=${leadId}::uuid AND l.tenant_id=${tenantId}::uuid AND t.estado='activo'
      AND t.crm_escritura AND t.crm_automatizaciones AND l.assigned_to IS NOT NULL
      AND (${actorId ?? null}::uuid IS NULL OR l.assigned_to=${actorId ?? null}::uuid)
      AND (l.etapa<>'dormida' OR coalesce((SELECT (reglas->'sin_respuesta'->>'activa')::boolean
        FROM crm_politicas WHERE tenant_id=l.tenant_id),true))
      AND l.etapa IN ('dormida','en_seguimiento') AND (${count>0} OR l.etapa_desde<=${fecha})
      AND NOT EXISTS (SELECT FROM conversations c WHERE c.lead_id=l.id AND c.ultimo_mensaje_lead_at>=${fecha})
      AND NOT EXISTS (SELECT FROM conversations c JOIN conversation_messages m ON m.conversation_id=c.id
        WHERE c.lead_id=l.id AND m.rol='vendedor' AND m.aceptado_at>${fecha})
    FOR UPDATE OF l`;
  if (!actual) return;
  // Si respondió antes de la revisión, ya no necesita el aviso de entrada.
  await tx.$executeRaw`UPDATE crm_plazos SET estado='cancelado'
    WHERE tenant_id=${tenantId}::uuid AND lead_id=${leadId}::uuid AND regla='respuesta'
      AND estado='pendiente' AND inicio<${fecha}`;
  const where = { id: leadId, tenantId };
  const lead = actual.etapa === "dormida"
    ? await tx.lead.update({ where, data: { etapa: "recontacto" } })
    : await tx.lead.findUniqueOrThrow({ where });
  await programarContacto(tx, lead, "envio:" + evento, fecha);
}

export function validarMovimiento(actual: LeadEtapa, cambio: Cambio) {
  const destino = cambio.etapa;
  if (actual === destino || actual === "ganada" || actual === "perdida" || actual === "con_agente")
    throw new ApiError("CONFLICT", "La etapa actual no admite este movimiento.");
  if (destino === "recontacto" && (actual !== "dormida" || !cambio.motivo))
    throw new ApiError("VALIDATION_ERROR", "Registrá el contacto realizado desde una consulta dormida.");
  if (destino === "dormida" && actual !== "en_seguimiento")
    throw new ApiError("CONFLICT", "Solo se puede pausar una consulta en seguimiento.");
  if (destino === "para_contactar" && !cambio.motivo)
    throw new ApiError("VALIDATION_ERROR", "Indicá el motivo de la devolución.");
  return estado(destino);
}
