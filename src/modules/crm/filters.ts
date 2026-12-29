import type { Tx } from "../../lib/prisma.js";
import type { LeadEtapa, LeadTemperatura, Prisma } from "@prisma/client";

export interface LeadFilters {
  etapa?: LeadEtapa;
  temperatura?: LeadTemperatura | "sin_evaluar";
  estado?: "nueva" | "en_contacto" | "ganada" | "perdida";
  canal?: "web" | "whatsapp" | "instagram" | "messenger" | "tiktok" | "manual";
  clasificacion?: "potencial" | "fantasma";
  assignedTo?: string;
  propertyId?: string;
  q?: string;
  sinTomar?: boolean;
  /** true = solo leads con una derivación de Agente IA todavía sin tomar. */
  atencion?: boolean;
  excluirAgenteWeb?: boolean;
  page: number;
  limit: number;
}

// El perfil que se muestra es siempre el del último hilo visible. Un hilo
// anterior con otra temperatura no debe dar una coincidencia falsa.
export async function filtroTemperatura(tx: Tx, valor: LeadFilters["temperatura"]): Promise<Prisma.LeadWhereInput> {
  if (!valor) return {};
  const sinDato = valor === "sin_evaluar";
  const rows = await tx.$queryRaw<{ lead_id: string }[]>`
    SELECT lead_id FROM (
      SELECT DISTINCT ON (c.lead_id) c.lead_id,
        CASE WHEN e.accion='corregir' THEN e.valor #>> '{}' ELSE c.temperatura::text END AS temperatura
      FROM conversations c LEFT JOIN LATERAL (
        SELECT accion,valor FROM lead_ficha_ediciones
        WHERE tenant_id=c.tenant_id AND lead_id=c.lead_id AND conversation_id=c.id AND campo='temperatura'
        ORDER BY version DESC LIMIT 1
      ) e ON true WHERE c.tenant_id=ctx_tenant_id() ORDER BY c.lead_id,c.updated_at DESC,c.id DESC
    ) vigente WHERE temperatura IS NOT NULL AND (${sinDato} OR temperatura::text=${valor})`;
  const ids = rows.map(row => row.lead_id);
  return { id: sinDato ? { notIn: ids } : { in: ids } };
}

export function leadWhere(f: LeadFilters): Prisma.LeadWhereInput {
  return {
    etapa: f.etapa,
    ...(f.estado ? { estado: f.estado } : {}),
    ...(f.canal ? { canal: f.canal } : {}),
    ...(f.clasificacion ? { clasificacion: f.clasificacion } : {}),
    ...(f.assignedTo ? { assignedTo: f.assignedTo } : {}),
    ...(f.propertyId ? { propertyId: f.propertyId } : {}),
    ...(f.sinTomar === true
      ? { tomadoAt: null }
      : f.sinTomar === false
        ? { tomadoAt: { not: null } }
        : {}),
    // "Necesita atención": Agente IA derivó a un humano y el handoff sigue
    // pendiente. Es distinto de `sinTomar`, que mira el lead y también
    // incluye las consultas de la web (que no tienen derivación).
    ...(f.atencion === true
      ? { conversations: { some: { handoffs: { some: { resultado: "pendiente" } } } } }
      : {}),
    // Separacion agente/consultas: el panel esconde las conversaciones del
    // agente web (canal "web" con canal_ref seteado). El formulario deja
    // canal_ref en null, asi que las consultas reales quedan.
    ...(f.excluirAgenteWeb
      ? { NOT: { canal: "web", canalRef: { not: null }, conversations:{none:{channelAccountId:{not:null}}} } }
      : {}),
    ...(f.q
      ? {
          OR: [
            { nombre: { contains: f.q, mode: "insensitive" as const } },
            { email: { contains: f.q, mode: "insensitive" as const } },
            { telefono: { contains: f.q, mode: "insensitive" as const } }
          ]
        }
      : {})
  };
}
