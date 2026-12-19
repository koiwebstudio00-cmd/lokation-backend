import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { TIPOS_FILTRO } from "../../lib/property-opciones.js";
import { baseSitio } from "./propiedades-compartidas.js";
import { findTenantSitio } from "./repo.js";

const lista = z.array(z.string().trim().min(1).max(120)).max(10);
export const criteriosSchema = z
  .object({
    operacion: z.enum(["alquilar", "comprar"]),
    ciudad: z.string().trim().min(1).max(120).optional(),
    zonas: lista.optional(),
    tipo_propiedad: z.array(z.enum(TIPOS_FILTRO)).max(5).optional(),
    dormitorios_min: z.number().int().min(0).max(20).optional(),
    moneda: z.enum(["ARS", "USD"]).optional(),
    presupuesto_min: z.number().nonnegative().max(999999999999.99).optional(),
    presupuesto_max: z.number().nonnegative().max(999999999999.99).optional(),
    requisitos: lista.optional(),
    preferencias: lista.optional(),
  })
  .refine(
    (c) => c.presupuesto_min == null || c.presupuesto_max == null || c.presupuesto_min <= c.presupuesto_max,
    "El mínimo de presupuesto supera el máximo.",
  )
  .refine(
    (c) => (c.presupuesto_min == null && c.presupuesto_max == null) || c.moneda,
    "Indicá la moneda del presupuesto.",
  );
export const busquedaSchema = z
  .object({
    nombre: z.string().trim().min(1).max(120),
    criterios: criteriosSchema,
    siguiente_paso: z.string().trim().max(300).nullable().optional(),
    fecha_paso: z.string().date().nullable().optional(),
  })
  .strict();

export async function actualizarPrincipal(
  tx: Tx,
  tenantId: string,
  leadId: string,
  chat: string,
  ficha: Record<string, unknown>,
) {
  const criterios = criteriosSchema.safeParse(
    Object.fromEntries(
      Object.entries(ficha).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length)),
    ),
  );
  if (!criterios.success) {
    await tx.$executeRaw`UPDATE martina_busquedas SET criterios='{}' WHERE tenant_id=${tenantId}::uuid AND lead_id=${leadId}::uuid AND principal AND coalesce(criterios_fuente,criterios)<>'{}'`;
    return;
  }
  const datos = JSON.stringify(criterios.data);
  await tx.$executeRaw`INSERT INTO martina_busquedas(tenant_id,lead_id,conversation_id,nombre,principal,criterios)
    VALUES (${tenantId}::uuid,${leadId}::uuid,${chat}::uuid,'Búsqueda de la ficha',true,${datos}::jsonb)
    ON CONFLICT (lead_id) WHERE principal DO UPDATE SET criterios=EXCLUDED.criterios_fuente
    WHERE coalesce(martina_busquedas.criterios_fuente,martina_busquedas.criterios) IS DISTINCT FROM EXCLUDED.criterios_fuente`;
}

type Revision = { tenant_id: string; clase: string; recurso: string };
export async function revisarInventario() {
  const eventos = await runWithContext(
    { rol: "worker" },
    (tx) => tx.$queryRaw<Revision[]>`
    SELECT tenant_id,clase,recurso FROM martina_revisiones ORDER BY pendiente_at LIMIT 50`,
  );
  for (const e of eventos) {
    await runWithContext({ rol: "agent", tenantId: e.tenant_id }, async (tx) => {
      if (
        !(await tx.$executeRaw`DELETE FROM martina_revisiones WHERE tenant_id=${e.tenant_id}::uuid AND clase=${e.clase} AND recurso=${e.recurso}::uuid`)
      )
        return;
      const filtro =
        e.clase === "propiedad"
          ? Prisma.sql`propiedad_id=${e.recurso}::uuid`
          : Prisma.sql`busqueda_id=${e.recurso}::uuid`;
      await tx.$executeRaw`INSERT INTO martina_oportunidades(tenant_id,busqueda_id,conversation_id,propiedad_id)
        SELECT tenant_id,busqueda_id,conversation_id,propiedad_id FROM martina_coincidencias
        WHERE tenant_id=${e.tenant_id}::uuid AND ${filtro} ON CONFLICT DO NOTHING`;
    });
  }
  return eventos.length;
}

export type Oferta = {
  id: string;
  busqueda_id: string;
  titulo: string;
  slug: string;
  moneda: string;
  importe: string;
  zona: string | null;
  afinidades: string[];
  ciudad: string | null;
};
export function leerOfertas(tx: Tx, lead: string, chat: string) {
  return tx.$queryRaw<
    Oferta[]
  >`SELECT o.id,m.busqueda_id,m.titulo,m.slug,m.importe::text,m.moneda,m.zona,m.ciudad,m.afinidades
    FROM martina_coincidencias m JOIN martina_oportunidades o USING(busqueda_id,propiedad_id,tenant_id,conversation_id)
    WHERE m.lead_id=${lead}::uuid AND m.conversation_id=${chat}::uuid AND o.descartada_at IS NULL ORDER BY cardinality(m.afinidades) DESC,o.detectada_at DESC,o.id LIMIT 100`;
}
export function contextoPanel(auth: AccessClaims) {
  return { rol: auth.rol, userId: auth.userId, tenantId: auth.tenantId };
}
export async function hiloDelLead(tx: Tx, leadId: string, escritura = false) {
  const chat = await tx.conversation.findFirst({
    where: { leadId },
    select: {
      id: true,
      estado: true,
      vendedorId: true,
      permisoNovedades: true,
      channelAccountId: true,
      lead: { select: { estado: true, assignedTo: true } },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });
  if (!chat || (escritura && !chat.channelAccountId)) throw new ApiError("NOT_FOUND", "El chat no está disponible.");
  if (escritura && (chat.estado === "cerrada" || ["ganada", "perdida"].includes(chat.lead.estado)))
    throw new ApiError("CONFLICT", "La consulta está cerrada.");
  return chat;
}
export async function panelBusquedas(auth: AccessClaims, lead: string) {
  return runWithContext(contextoPanel(auth), async (tx) => {
    const chat = await hiloDelLead(tx, lead);
    if (auth.rol === "agente" && chat.lead.assignedTo !== auth.userId) throw new ApiError("NOT_FOUND","Consulta no disponible.");
    const abierta = !!chat.channelAccountId && chat.estado !== "cerrada" && !["ganada","perdida"].includes(chat.lead.estado);
    const busquedas =
      await tx.$queryRaw`SELECT id,nombre,activa,principal,criterios,siguiente_paso,fecha_paso::text
      FROM martina_busquedas WHERE lead_id=${lead}::uuid AND conversation_id=${chat.id}::uuid ORDER BY principal DESC,creada_at,id`;
    const avances =
      await tx.$queryRaw`SELECT a.id,a.etapa,a.nota,a.creado_at,u.nombre AS autor FROM martina_avances a JOIN users u ON u.id=a.actor_id
      WHERE a.conversation_id=${chat.id}::uuid ORDER BY a.creado_at DESC,a.id LIMIT 100`;
    const ofertasEnviadas =
      await tx.$queryRaw`SELECT DISTINCT o.id,p.titulo FROM martina_oportunidades o JOIN properties p ON p.id=o.propiedad_id
      JOIN conversation_messages m ON m.conversation_id=o.conversation_id AND m.meta->>'oportunidad_id'=o.id::text
      WHERE o.conversation_id=${chat.id}::uuid AND (m.rol='agente_ia' OR m.aceptado_at IS NOT NULL) ORDER BY p.titulo,o.id`;
    return {
      chat: chat.id,
      avances,
      ofertas_enviadas: ofertasEnviadas,
      tomada: abierta && chat.estado === "humano",
      permiso: chat.permisoNovedades,
      responsable: chat.vendedorId === auth.userId,
      abierta,
      busquedas,
      oportunidades: abierta ? await leerOfertas(tx, lead, chat.id) : [],
    };
  });
}
export async function textoOferta(tx: Tx, tenantId: string, titulo: string, slug: string) {
  const sitio = baseSitio(await findTenantSitio(tx, tenantId));
  if (!sitio || !URL.canParse(sitio) || !/^https?:$/.test(new URL(sitio).protocol))
    throw new ApiError("CONFLICT", "Falta el sitio público de la inmobiliaria.");
  return {
    enlace: sitio + "/propiedades/" + slug,
    texto: `Encontramos una propiedad que coincide con tu búsqueda: ${titulo}. ${sitio}/propiedades/${slug}`,
  };
}

type Destino = {
  titulo: string;
  slug: string;
  libre: boolean;
  plantilla: string | null;
  idioma: string | null;
};
export async function validarNovedad(
  tx: Tx,
  tenant: string,
  chat: string,
  oferta: string,
  contenido: string,
) {
  const [d] = await tx.$queryRaw<
    Destino[]
  >`SELECT * FROM martina_validar_envio(${oferta}::uuid,${chat}::uuid)`;
  if (!d) return null;
  const { enlace, texto } = await textoOferta(tx, tenant, d.titulo, d.slug);
  if (texto !== contenido) return null;
  if (d.libre) return {};
  if (!d.plantilla || !d.idioma) return null;
  return {
    template: {
      elements: [
        {
          name: d.plantilla,
          language: d.idioma,
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: d.titulo },
                { type: "text", text: enlace },
              ],
            },
          ],
        },
      ],
    },
  };
}
