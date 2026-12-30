import type { Lead } from "@prisma/client";
import { latido } from "../../lib/latidos.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { config } from "../../config.js";
import { politica, baseRegla } from "./politica.js";
import { sumarMinutosHabiles } from "../../lib/horario.js";

// Plazos del piloto. La agenda de handoffs y los envíos de Martina son independientes.
export async function programarContacto(tx: Tx, lead: Lead, ciclo: string, inicio: Date) {
  if (!lead.assignedTo || !["en_seguimiento", "recontacto"].includes(lead.etapa)) return;
  if (lead.canal === "web" && lead.canalRef && !await tx.conversation.count({
    where: { tenantId: lead.tenantId, leadId: lead.id, channelAccountId: { not: null } }
  })) return;
  const { reglas } = await politica(tx, lead.tenantId);
  const regla = lead.etapa === "recontacto" ? reglas.sin_respuesta : reglas.avance;
  const vence = sumarMinutosHabiles(inicio, regla.plazo * 60, regla);
  if (lead.etapa === "recontacto") {
    // crm_sincronizar limpia el vencimiento al cambiar de etapa. Persistir
    // después de ese cambio, todavía bajo el mismo bloqueo y transacción.
    await tx.lead.update({ where: { id: lead.id, tenantId: lead.tenantId, etapaVersion: lead.etapaVersion },
      data: { recontactoVenceAt: regla.activa ? vence : null } });
  }
  await tx.$executeRaw`SELECT crm_programar(${lead.id}::uuid,${ciclo},${inicio},${vence},false)`;
}

// Se invoca sólo al persistir una entrada nueva. No modifica quién atiende el chat.
export async function respuestaEntrante(tx: Tx, tenantId: string, leadId: string, fecha: Date) {
  const [lead] = await tx.$queryRaw<{ etapa: string; version: number; automatica: boolean }[]>`
    SELECT l.etapa,l.etapa_version AS version,t.crm_automatizaciones AS automatica
    FROM leads l JOIN tenants t ON l.tenant_id=t.id
    WHERE l.id=${leadId}::uuid AND l.tenant_id=${tenantId}::uuid
      AND t.estado='activo' AND l.etapa IN ('en_seguimiento','recontacto','dormida')
      AND (l.canal<>'web' OR l.canal_ref IS NULL OR EXISTS (
        SELECT FROM conversations c WHERE c.lead_id=l.id AND c.channel_account_id IS NOT NULL))
      AND l.etapa_desde<=${fecha} FOR UPDATE OF l`;
  if (!lead) return;
  const ultimoEnvio = lead.automatica ? await tx.conversationMessage.findFirst({
    where: { tenantId, conversation: { leadId }, rol: "vendedor", aceptadoAt: { not: null } },
    orderBy: [{ aceptadoAt: "desc" }, { id: "desc" }], select: { id: true, aceptadoAt: true }
  }) : null;
  if (ultimoEnvio?.aceptadoAt && ultimoEnvio.aceptadoAt > fecha) return;
  if (lead.etapa === "recontacto") {
    await tx.$executeRaw`SELECT set_config('app.crm_evento','{"evento":"respuesta_entrante"}',true)`;
    await tx.lead.update({ where: { id: leadId, tenantId, etapaVersion: lead.version },
      data: { recontactoVenceAt: null, ...(lead.automatica && { etapa: "en_seguimiento" }) } });
  }
  if (!lead.automatica) return;
  // Agrupar la ráfaga hasta el siguiente envío confirmado del vendedor.
  const version = lead.version + Number(lead.etapa === "recontacto");
  await tx.$executeRaw`SELECT crm_programar(${leadId}::uuid,${"respuesta:" + version + ":" + (ultimoEnvio?.id ?? "")},${fecha},${fecha},true)`;
}

type Plazo = { id: string; tenant_id: string; lead_id: string; intentos: number };

export async function procesarSeguimientos(ahora = new Date()) {
  const local = new Date(ahora.getTime() + config.TZ_OFFSET_HORAS * 3600000);
  const hoy = local.toISOString().slice(0,10);
  const minuto = local.getUTCHours()*60+local.getUTCMinutes();
  const base = baseRegla(0);
  const lote = await runWithContext({ rol: "worker" }, tx => tx.$queryRaw<Plazo[]>`
    SELECT id,tenant_id,lead_id,intentos FROM crm_plazos WHERE estado='pendiente'
      AND proximo<=${ahora}
      AND coalesce(calendario->'dias',${JSON.stringify(base.dias)}::jsonb) @> ${JSON.stringify([local.getUTCDay()])}::jsonb
      AND coalesce((calendario->>'desde')::int,${base.desde})<=${minuto}
      AND coalesce((calendario->>'hasta')::int,${base.hasta})>${minuto}
    ORDER BY proximo,id LIMIT 50`);
  for (const p of lote) {
    const ctx = { rol: "worker" as const, tenantId: p.tenant_id };
    try {
      await runWithContext(ctx, async tx => {
        // Igual orden que en la bandeja. Si está entrando una respuesta,
        // esperar su persistencia antes de decidir sobre el plazo.
        await tx.$queryRaw`SELECT id FROM conversations WHERE tenant_id=${p.tenant_id}::uuid
          AND lead_id=${p.lead_id}::uuid ORDER BY id FOR UPDATE`;
        const locked = await tx.$queryRaw<unknown[]>`SELECT id FROM leads WHERE tenant_id=${p.tenant_id}::uuid
          AND id=${p.lead_id}::uuid FOR UPDATE SKIP LOCKED`;
        if (locked.length) await tx.$executeRaw`SELECT crm_resolver(${p.id}::uuid,${ahora},${hoy}::date)`;
      });
    } catch {
      // Un rollback deja el intento disponible. Sólo uno de los procesos
      // concurrentes puede contar la falla del mismo intento.
      await runWithContext(ctx, tx => tx.$executeRaw`UPDATE crm_plazos SET intentos=intentos+1,
        estado=CASE WHEN intentos>=2 THEN 'error' ELSE 'pendiente' END,
        proximo=${ahora}::timestamptz + interval '5 minutes' * (intentos+1)
        WHERE id=${p.id}::uuid AND intentos=${p.intentos} AND estado='pendiente'`);
      console.error("[crm] No se pudo procesar un plazo de seguimiento.");
    }
  }
}

export function iniciarSeguimientos() {
  let ocupado = false;
  const tick = async () => {
    if (ocupado) return;
    ocupado = true;
    try { await latido("plazos", () => procesarSeguimientos()); }
    catch { console.error("[crm] Falló la revisión de plazos."); }
    finally { ocupado = false; }
  };
  setInterval(tick, 30000).unref();
  void tick();
}
