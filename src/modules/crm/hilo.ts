import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithContext } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { resumenSchema } from "../agent/resumen.js";
import { CONVERSATION_SELECT } from "../agent/repo.js";
import { ediciones, temperatura } from "../agent/ficha-valores.js";
import { VENTANA_MS } from "../agent/respuestas-vendedor.js";
import { conversacionPayload } from "../agent/service.js";

const cursorHilo = z.object({
  ambito: z.string(), fecha: z.string().datetime({ precision: 6 }),
  id: z.string().regex(/^[a-z]+:[0-9a-f-]{1,36}$/)
}).strict();

function leerCursor(valor: string, ambito: string) {
  try {
    const cursor = cursorHilo.parse(JSON.parse(Buffer.from(valor, "base64url").toString()));
    if (cursor.ambito === ambito) return cursor;
  } catch { /* no devolver el cursor ni sus datos */ }
  throw new ApiError("VALIDATION_ERROR", "La página no corresponde al hilo actual.");
}

type Fila = { id: string; fecha: string; autor: string | null; datos: Prisma.JsonObject };

// Una página de actividad de la consulta y de UN solo hilo autorizado. Resolver
// de nuevo la conversación bajo RLS en cada lectura, incluida la paginación.
export function hiloConsulta(auth: AccessClaims, leadId: string, p: { cursor?: string; limit: number }) {
  const tenantId = auth.tenantId!;
  return runWithContext(auth, async tx => {
    const lead = await tx.lead.findUnique({
      where: { id: leadId, tenantId },
      select: { assignedTo: true }
    });
    if (!lead) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const responsable = auth.rol === "admin" || lead.assignedTo === auth.userId;
    const chat = responsable ? await tx.conversation.findFirst({
      where: { tenantId, leadId },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      select: CONVERSATION_SELECT
    }) : null;
    const cid = chat?.id ?? null;
    const ambito = createHash("sha256").update(JSON.stringify([
      tenantId, auth.userId, leadId, lead.assignedTo, responsable, cid, chat?.handoffs[0]?.id
    ])).digest("base64url");
    const cursor = p.cursor ? leerCursor(p.cursor, ambito) : null;
    const corte = cursor ? Prisma.sql`WHERE (fecha, id COLLATE "C") < (${cursor.fecha}::timestamptz, ${cursor.id}::text)` : Prisma.empty;

    // Mantener los microsegundos de PostgreSQL. JS Date truncaría el cursor.
    // El prefijo desambigua tablas y el relleno conserva el orden numérico de BigInt.
    const filas = await tx.$queryRaw<Fila[]>`
      WITH eventos(fecha,id,actor,datos) AS (
        (SELECT m.created_at, 'mensaje:' || lpad(m.id::text,20,'0'), m.autor_panel_id,
          jsonb_build_object('tipo','mensaje','rol',m.rol,'contenido',m.contenido,
            'formato',m.tipo,'media_url',m.media_url,'estado_envio',m.estado_envio)
          || CASE WHEN m.meta ? 'anuncio' THEN jsonb_build_object('anuncio',
            coalesce(m.meta->'anuncio'->>'headline', left(m.meta->'anuncio'->>'body', 160))) ELSE '{}'::jsonb END
          || coalesce((SELECT jsonb_build_object('archivos', jsonb_agg(jsonb_build_object('id',f.id,'nombre',f.name,
            'mime',f.mime,'size',f.size) ORDER BY f.orden)) FROM conversation_files f WHERE f.message_id=m.id HAVING count(*)>0), '{}'::jsonb)
        FROM conversation_messages m WHERE m.tenant_id=${tenantId}::uuid AND m.conversation_id=${cid}::uuid
          ${cursor ? Prisma.sql`AND (m.created_at, ('mensaje:' || lpad(m.id::text,20,'0')) COLLATE "C")
            < (${cursor.fecha}::timestamptz, ${cursor.id}::text)` : Prisma.empty}
        ORDER BY m.created_at DESC,m.id DESC LIMIT ${p.limit + 1})
        UNION ALL
        SELECT n.created_at, 'nota:' || n.id, n.user_id,
          jsonb_build_object('tipo','nota','contenido',n.nota,'origen',n.origen)
        FROM lead_notes n WHERE n.tenant_id=${tenantId}::uuid AND n.lead_id=${leadId}::uuid
        UNION ALL
        SELECT l.tomado_at, 'toma:' || l.id, l.tomado_por,
          jsonb_build_object('tipo','toma','origen',l.tomado_origen)
        FROM leads l WHERE l.id=${leadId}::uuid AND l.tenant_id=${tenantId}::uuid AND l.tomado_at IS NOT NULL
        UNION ALL
        SELECT h.asignado_at, 'pase:' || h.id, h.vendedor_id,
          jsonb_build_object('tipo','pase','motivo',h.motivo,'resultado',h.resultado)
        FROM handoffs h WHERE h.tenant_id=${tenantId}::uuid AND h.conversation_id=${cid}::uuid
        UNION ALL
        SELECT a.creado_at, 'avance:' || a.id, a.actor_id,
          jsonb_build_object('tipo','avance','avance',a.etapa,'contenido',a.nota)
        FROM martina_avances a WHERE a.tenant_id=${tenantId}::uuid AND a.conversation_id=${cid}::uuid
        UNION ALL
        SELECT e.fecha, 'etapa:' || e.id, e.actor_id,
          jsonb_build_object('tipo','etapa','anterior',e.anterior,'etapa',e.etapa,'contenido',e.motivo)
        FROM lead_movimientos e WHERE e.tenant_id=${tenantId}::uuid AND e.lead_id=${leadId}::uuid
          AND ${responsable}
        UNION ALL
        SELECT r.fecha, 'asignacion:' || r.id, r.actor_id,
          jsonb_build_object('tipo','asignacion','anterior',prev.nombre,'responsable',dest.nombre,
            'asignada',r.responsable_id IS NOT NULL)
        FROM lead_reasignaciones r
        LEFT JOIN users prev ON prev.tenant_id=r.tenant_id AND prev.id=r.anterior_id
        LEFT JOIN users dest ON dest.tenant_id=r.tenant_id AND dest.id=r.responsable_id
        WHERE r.tenant_id=${tenantId}::uuid AND r.lead_id=${leadId}::uuid AND ${responsable}
      ), pagina AS (
        SELECT * FROM eventos ${corte} ORDER BY fecha DESC,id COLLATE "C" DESC LIMIT ${p.limit + 1}
      )
      SELECT p.id,to_char(p.fecha AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS fecha,
        u.nombre AS autor,p.datos
      FROM pagina p LEFT JOIN users u ON u.id=p.actor AND u.tenant_id=${tenantId}::uuid
      ORDER BY p.fecha DESC,p.id COLLATE "C" DESC`;
    const fin = filas[p.limit - 1];
    const siguiente = filas.length > p.limit && fin
      ? Buffer.from(JSON.stringify({ ambito, fecha: fin.fecha, id: fin.id })).toString("base64url")
      : null;
    let conversacion = null;
    if (chat) {
      const { id, estado, canal, bot_activo, perfil, vendedor_id, asignacion_id } = conversacionPayload(chat);
      perfil.temperatura = temperatura(await ediciones(tx,tenantId,[leadId]),chat);
      const canalConectado = canal !== "tiktok" && !!chat.channelAccountId;
      const conectado = canalConectado && !!chat.providerConversationId;
      const [cuenta] = conectado
        ? await tx.$queryRaw<{ activa: boolean }[]>`SELECT crm_canal_activo(${id}::uuid) AS activa` : [];
      // El panel solo necesita el resumen comercial del hilo visible.
      const brief = resumenSchema.safeParse(chat.resumen).data;
      conversacion = { id, estado, canal, bot_activo, perfil, vendedor_id, asignacion_id,
        resumen: brief ? {
          estado: brief.estado_conversacion ?? null,
          detalles: brief.detalles_importantes ?? [],
          siguiente: brief.proximo_paso_sugerido ?? null,
          fecha: chat.resumenAt
        } : null,
        martina_habilitada: chat.tenant.agentEnabled,
        // WhatsApp deja escribir libremente hasta 24 horas después del último mensaje de la persona.
        ventana_abierta: canal !== "whatsapp" || !chat.lastLeadMessageAt || Date.now() - chat.lastLeadMessageAt.getTime() < VENTANA_MS,
        canal_conectado: canalConectado, salida_activa: cuenta?.activa ?? false };
    }
    return { ambito, conversacion, siguiente, data: filas.slice(0, p.limit).reverse() };
  }, { isolationLevel: "RepeatableRead" });
}
