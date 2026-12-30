import { cupoRestante } from "../../lib/limites.js";
import { latido } from "../../lib/latidos.js";
import { runWithContext } from "../../lib/prisma.js";
import { revisarInventario, textoOferta } from "./busquedas.js";
import { dispatchAgentMessage } from "./dispatch.service.js";

export async function enviarNovedades(tenantId: string, enviar = dispatchAgentMessage) {
  const pendientes = await runWithContext({ rol: "agent", tenantId }, async (tx) => {
    const filas = await tx.$queryRaw<{ id: string; chat: string; titulo: string; slug: string }[]>`
      SELECT o.id,c.id AS chat,m.titulo,m.slug FROM martina_coincidencias m
      JOIN martina_oportunidades o USING(tenant_id,busqueda_id,conversation_id,propiedad_id)
      JOIN conversations c ON c.id=m.conversation_id JOIN tenants t ON t.id=m.tenant_id
      WHERE o.tenant_id=${tenantId}::uuid AND t.estado='activo' AND t.agente_activo AND c.estado='bot' AND c.permiso_novedades
      AND (c.canal='web' OR c.ultimo_mensaje_lead_at > now()-interval '24 hours' OR
        (c.canal='whatsapp' AND 'plantillas'=ANY(t.funciones_activas) AND EXISTS (SELECT FROM whatsapp_templates w WHERE w.id=t.novedades_plantilla_id AND w.status='APPROVED' AND w.deleted_at IS NULL)))
      AND o.descartada_at IS NULL AND NOT EXISTS (SELECT FROM martina_intentos_novedad i WHERE i.oportunidad_id=o.id)
      ORDER BY cardinality(m.afinidades) DESC,o.detectada_at,o.id LIMIT 10`;
    return Promise.all(
      filas.map(async (f) => ({ ...f, ...(await textoOferta(tx, tenantId, f.titulo, f.slug)) })),
    );
  });
  if (!pendientes.length) return;
  for (const o of pendientes.slice(0, Math.max(0, await cupoRestante(tenantId, "seguimientos")))) {
    await enviar({
      tenantId,
      conversationId: o.chat,
      operationKey: "novedad:" + o.id,
      oportunidadId: o.id,
      content: o.texto,
    });
  }
}
export function iniciarOportunidades() {
  let ocupado = false;
  const tick = async () => {
    if (ocupado) return;
    ocupado = true;
    try {
      await latido("novedades", async () => {
        await revisarInventario();
        const tenants = await runWithContext({ rol: "auth" }, (tx) =>
          tx.tenant.findMany({ where: { estado: "activo", agentEnabled: true }, select: { id: true } }));
        for (const { id } of tenants) {
          try {
            await enviarNovedades(id);
          } catch {
            console.error("[martina] No se pudieron despachar las novedades de la inmobiliaria", id);
          }
        }
      });
    } catch {
      console.error("[martina] Falló la revisión de inventario.");
    } finally {
      ocupado = false;
    }
  };
  setInterval(tick, 1500).unref();
  void tick();
}
