import {redact} from "../public-site/privacy.js";
import { Prisma } from "@prisma/client";
import type { Tx } from "../../lib/prisma.js";
import type { Estado, Mascotas, Amoblado } from "../../lib/property-opciones.js";
import * as assignment from "../crm/assignment.repo.js";
import { normalizeSearchText, resolvePropertyType, searchTerms, zoneAlternatives, NORTH_ZONE_ALIASES, NORTH_ZONE_CITY } from "./property-search.js";

// ── Propiedades (tool buscar_propiedades) ────────────────────────────────────
// Regla del canal: el agente solo maneja información pública. Este select es
// el de export más el slug para armar el link — sin `notas` y sin `user_id`.
// Tiene test anti-fuga, igual que los endpoints de export (regla 9).
export const AGENT_PROPERTY_SELECT = {
  webLocation:true,webRef:true,webRequirements:true,tenant:{select:{webPrivacy:true,sitePublished:true,configSitio:true}},
  id: true,
  slug: true,
  titulo: true,
  operacion: true,
  tipo: true,
  precio: true,
  moneda: true,
  precioAlquiler: true,
  monedaAlquiler: true,
  descripcion: true,
  requisitos: true,
  direccion: true,
  zona: true,
  ciudad: true,
  ambientes: true,
  dormitorios: true,
  banios: true,
  supCubierta: true,
  supTotal: true,
  estado: true,
  destacada: true,
  linkMaps: true,
  // Datos de alquiler (públicos): Sofi los usa para responder plazo, ajuste,
  // expensas, mascotas y amoblado cuando el lead pregunta.
  destino: true,
  plazoContrato: true,
  plazoOtro: true,
  ajuste: true,
  ajusteOtro: true,
  indiceAjuste: true,
  indiceFijoPct: true,
  expensas: true,
  mascotas: true,
  amoblado: true,
  // Formulario único: los mismos campos públicos que ve la web. Lo interno
  // (detalle de la garantía, llaves, visitas) está en otra tabla y no se lee acá.
  puntoReferencia: true,
  indiceOtro: true,
  garantia: true,
  deposito: true,
  depositoDetalle: true,
  aceptaNinos: true,
  disponibilidad: true,
  disponibleDesde: true,
  cochera: true,
  cocheraCubierta: true,
  ambientesLista: true,
  comodidades: true,
  servicios: true,
  medidasLote: true,
  lat: true,
  lng: true
} satisfies Prisma.PropertySelect;

export interface AgentPropertyFilters {
  q?: string;
  operacion?: "venta" | "alquiler";
  tipo?: string;
  estado?: Estado;
  zona?: string;
  ciudad?: string;
  zonas?: string[];
  moneda?: "ARS" | "USD";
  mascotas?: Mascotas;
  amoblado?: Amoblado;
  conversationId?: string;
  excluirIds?: string[];
  excluirSlugs?: string[];
  precioMin?: number;
  precioMax?: number;
  ambientes?: number;
  dormitorios?: number;
  dormitoriosMax?: number;
  ambientesExactos?: number;
  /** Sin `sort`, ordena por relevancia (ver `relevancia`). */
  sort?: "relevance" | "recent" | "price-asc" | "price-desc";
  page: number;
  limit: number;
}

function normalizedSql(expression: Prisma.Sql) {
  return Prisma.sql`trim(regexp_replace(translate(lower(coalesce(${expression}, '')), ${"\u00e1\u00e9\u00ed\u00f3\u00fa\u00fc\u00f1"}, 'aeiouun'), '[^a-z0-9]+', ' ', 'g'))`;
}

const TENANT_FILTER = Prisma.sql`p.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`;
const privacy=Prisma.sql`coalesce(p.web_location,(SELECT web_privacy FROM tenants WHERE id=p.tenant_id),'oculta')`;
const saleable=Prisma.sql`NOT p.administration_only AND (p.estado='disponible' OR NOT EXISTS
 (SELECT FROM tenants t WHERE t.id=p.tenant_id AND t.site_published AND coalesce(t.config_sitio->>'website_mode','managed')<>'custom'))`;
// Lo que Martina puede ofrecer, y lo que solo nombra ("esa ya se reservó").
// Una pausada o en borrador no existe para ella.
export const OFRECIBLES = ["disponible", "privado"] as const;
const SOLO_MENCION = ["reservado", "vendida", "alquilada", "proximamente"] as const;
const CON_FOTOS = Prisma.sql`exists (select 1 from property_images i where i.property_id = p.id)`;
const DIRECCION = normalizedSql(Prisma.sql`case when ${privacy}='exacta' then p.direccion else '' end`);
const IDENTITY_TEXT = normalizedSql(Prisma.sql`case when ${privacy}='exacta' then concat_ws(' ', p.direccion, p.titulo) else '' end`);
const SEARCH_TEXT = normalizedSql(Prisma.sql`concat_ws(' ',case when ${privacy}='exacta' then concat_ws(' ',p.titulo,p.descripcion,p.direccion,p.punto_referencia) end,
  case when ${privacy}<>'oculta' then concat_ws(' ',p.zona,p.ciudad) end,p.tipo,
  case when p.operacion::text = 'ambos' then 'venta alquiler' else p.operacion::text end)`);

function safeRow<T extends {tenant:{webPrivacy:string;sitePublished:boolean;configSitio:unknown};webRef:string;webLocation:string|null;tipo:string;slug:string;webRequirements:string|null;requisitos:string|null}>(row:T){
  const {tenant,...p}=row;
  if(tenant.sitePublished && (tenant.configSitio as {website_mode?:string}|null)?.website_mode!=="custom")p.requisitos=p.webRequirements;
  return redact(p,tenant.webPrivacy);
}

function termMatch(expression: Prisma.Sql, term: string) {
  // Numeric boundaries prevent address 660 from matching 6600.
  return /^\d+$/.test(term)
    ? Prisma.sql`(' ' || ${expression} || ' ') like ${`% ${term} %`}`
    : Prisma.sql`${expression} like ${`%${term}%`}`;
}

function zoneMatch(zone: string) {
  const normalized = normalizeSearchText(zone);
  const storedZone = normalizedSql(Prisma.sql`p.zona`);
  // Un barrio con nombre propio suele cargarse como punto de referencia.
  const literalMatch = Prisma.sql`(${storedZone} like ${`%${normalized}%`}
    OR (${privacy}='exacta' AND ${normalizedSql(Prisma.sql`p.punto_referencia`)} like ${`%${normalized}%`}))`;
  if (!NORTH_ZONE_ALIASES.includes(normalized)) return literalMatch;
  return Prisma.sql`case when ${normalizedSql(Prisma.sql`p.ciudad`)} = ${NORTH_ZONE_CITY}
    then ${storedZone} in (${Prisma.join(NORTH_ZONE_ALIASES)})
    else ${literalMatch} end`;
}

async function publicRows(tx: Tx, ids: string[]) {
  const rows = await tx.property.findMany({
    where: { id: { in: ids } },
    select: { ...AGENT_PROPERTY_SELECT, images: { where: { esPortada: true }, select: { url: true }, take: 1 } }
  });
  return ids.flatMap((id) => rows.filter((row) => row.id === id).map(safeRow));
}

/** Precio y moneda de la operación consultada: `ambos` guarda los dos. */
function precioSql(operacion?: "venta" | "alquiler") {
  return operacion === "alquiler" ? {
    price: Prisma.sql`case when p.operacion::text = 'ambos' then p.precio_alquiler else p.precio end`,
    currency: Prisma.sql`case when p.operacion::text = 'ambos' then p.moneda_alquiler else p.moneda end`
  } : { price: Prisma.sql`p.precio`, currency: Prisma.sql`p.moneda` };
}

function noDescartada(conversationId: string) {
  return Prisma.sql`(
    SELECT r.tipo FROM lead_propiedad_reacciones r WHERE r.tenant_id = p.tenant_id
      AND r.conversacion_id = ${conversationId}::uuid AND r.propiedad_id = p.id
      AND r.tipo IN ('descarte','reconsideracion')
    ORDER BY r.mensaje_id DESC LIMIT 1
  ) IS DISTINCT FROM 'descarte'`;
}
const slugPublico = Prisma.sql`case when ${privacy}='exacta' then p.slug else 'ref-'||p.web_ref end`;

/**
 * Orden por defecto. No deja entrar nada que no cumpla los filtros: decide qué
 * sale primero. Destacada, con fotos, dormitorios justos, precio cerca del
 * presupuesto (quien dice "hasta 90 mil" busca algo cerca de eso) y reciente.
 */
function relevancia(f: AgentPropertyFilters, price: Prisma.Sql) {
  const partes = [
    Prisma.sql`(case when p.destacada then 3 else 0 end)`,
    Prisma.sql`(case when ${CON_FOTOS} then 2 else 0 end)`,
    Prisma.sql`(case when p.created_at > now() - interval '60 days' then 1 else 0 end)`
  ];
  if (f.dormitorios !== undefined && f.dormitoriosMax === undefined)
    partes.push(Prisma.sql`(case when p.dormitorios = ${f.dormitorios} then 2 else 0 end)`);
  const objetivo = f.precioMax === undefined ? 0 : f.precioMin === undefined ? f.precioMax * 0.85 : (f.precioMin + f.precioMax) / 2;
  if (objetivo > 0)
    partes.push(Prisma.sql`coalesce(2 * greatest(0, 1 - abs(${price} - ${objetivo}) / ${objetivo}), 0)`);
  return Prisma.join(partes, " + ");
}

export async function searchProperties(tx: Tx, f: AgentPropertyFilters) {
  const { price, currency } = precioSql(f.operacion);
  const clauses = [TENANT_FILTER,saleable, Prisma.sql`p.estado::text in (${Prisma.join(f.estado ? [f.estado] : ["disponible", "privado"])})`];
  if (f.conversationId) clauses.push(noDescartada(f.conversationId));
  if (f.operacion) clauses.push(Prisma.sql`p.operacion::text in (${f.operacion}, 'ambos')`);
  const type = resolvePropertyType(f.tipo);
  // Un monoambiente se carga como departamento sin dormitorios; el tipo viejo sigue en fichas anteriores.
  if (type === "monoambiente") clauses.push(Prisma.sql`(p.tipo::text = 'monoambiente' OR (p.tipo::text = 'departamento' AND p.dormitorios = 0))`);
  else if (type) clauses.push(Prisma.sql`p.tipo::text = ${type}`);
  if (f.ciudad) clauses.push(Prisma.sql`${normalizedSql(Prisma.sql`p.ciudad`)} like ${`%${normalizeSearchText(f.ciudad)}%`}`);
  const zones = zoneAlternatives(f.zona, f.zonas);
  if(zones.length||f.ciudad)clauses.push(Prisma.sql`${privacy}<>'oculta'`);
  if (zones.length) clauses.push(Prisma.sql`(${Prisma.join(zones.map(zoneMatch), " OR ")})`);
  if (f.moneda) clauses.push(Prisma.sql`${currency}::text = ${f.moneda}`);
  if (f.precioMin !== undefined) clauses.push(Prisma.sql`${price} >= ${f.precioMin}`);
  if (f.precioMax !== undefined) clauses.push(Prisma.sql`${price} <= ${f.precioMax}`);
  if (f.dormitorios !== undefined) clauses.push(Prisma.sql`p.dormitorios >= ${f.dormitorios}`);
  if (f.dormitoriosMax !== undefined) clauses.push(Prisma.sql`p.dormitorios <= ${f.dormitoriosMax}`);
  if (f.ambientes !== undefined) clauses.push(Prisma.sql`p.ambientes >= ${f.ambientes}`);
  if (f.ambientesExactos !== undefined) clauses.push(Prisma.sql`p.ambientes = ${f.ambientesExactos}`);
  if (f.mascotas) clauses.push(Prisma.sql`p.mascotas::text = ${f.mascotas}`);
  if (f.amoblado) clauses.push(Prisma.sql`p.amoblado::text = ${f.amoblado}`);
  if (f.excluirIds?.length) clauses.push(Prisma.sql`p.id::text not in (${Prisma.join(f.excluirIds)})`);
  if (f.excluirSlugs?.length) clauses.push(Prisma.sql`${slugPublico} not in (${Prisma.join(f.excluirSlugs)})`);
  for (const term of searchTerms(f.q ?? "")) clauses.push(termMatch(SEARCH_TEXT, term));
  const where = Prisma.join(clauses, " AND ");
  // Without a currency filter, group by currency rather than comparing ARS with USD.
  const order = f.sort === "price-asc" ? Prisma.sql`${currency} asc, ${price} asc nulls last, p.id asc`
    : f.sort === "price-desc" ? Prisma.sql`${currency} asc, ${price} desc nulls last, p.id asc`
    : f.sort === "recent" ? Prisma.sql`p.destacada desc, p.created_at desc, p.id asc`
    : Prisma.sql`${relevancia(f, price)} desc, p.created_at desc, p.id asc`;
  const [count] = await tx.$queryRaw<{ total: bigint }[]>`select count(*) as total from properties p where ${where}`;
  const ids = await tx.$queryRaw<{ id: string }[]>`select p.id from properties p where ${where} order by ${order} limit ${f.limit} offset ${(f.page - 1) * f.limit}`;
  return { data: await publicRows(tx, ids.map((row) => row.id)), total: Number(count!.total) };
}

// ── Propiedades similares (tool buscar_similares) ────────────────────────────
/** Tipos que se pueden ofrecer como alternativa de otro. */
export const TIPOS_COMPATIBLES: Record<string, string[]> = {
  monoambiente: ["monoambiente", "departamento"],
  departamento: ["departamento", "duplex", "monoambiente"],
  duplex: ["duplex", "departamento", "casa"],
  casa: ["casa", "duplex", "quinta"],
  quinta: ["quinta", "casa"]
};
/** Banda de precio alrededor del de la propiedad de referencia. */
export const BANDA_SIMILAR = { min: 0.7, max: 1.3 };

export interface SimilarFilters {
  operacion: "venta" | "alquiler";
  tipo: string;
  precio: number | null;
  moneda: string | null;
  dormitorios: number | null;
  zona: string | null;
  ciudad: string | null;
  exceptoId: string;
  /** Tope de la persona: reemplaza el techo de la banda. */
  tope?: { max: number; moneda: string | null };
  mascotas?: Mascotas;
  conversationId?: string;
  excluirSlugs?: string[];
  limit: number;
}

export async function searchSimilar(tx: Tx, f: SimilarFilters) {
  const { price, currency } = precioSql(f.operacion);
  const clauses = [TENANT_FILTER, saleable, Prisma.sql`p.estado::text in (${Prisma.join([...OFRECIBLES])})`,
    Prisma.sql`p.id <> ${f.exceptoId}::uuid`,
    Prisma.sql`p.operacion::text in (${f.operacion}, 'ambos')`,
    Prisma.sql`p.tipo::text in (${Prisma.join(TIPOS_COMPATIBLES[f.tipo] ?? [f.tipo])})`];
  if (f.conversationId) clauses.push(noDescartada(f.conversationId));
  const moneda = f.tope?.moneda ?? f.moneda;
  // Un tope en otra moneda no se convierte: se busca en esa moneda y sin piso.
  const base = f.precio && f.moneda === moneda ? f.precio : null;
  const techo = f.tope?.max ?? (base ? base * BANDA_SIMILAR.max : null);
  if (moneda && techo) {
    clauses.push(Prisma.sql`${currency}::text = ${moneda}`, Prisma.sql`${price} <= ${techo}`);
    if (base) clauses.push(Prisma.sql`${price} >= ${Math.min(base * BANDA_SIMILAR.min, techo)}`);
  }
  if (f.dormitorios !== null)
    clauses.push(Prisma.sql`p.dormitorios between ${Math.max(0, f.dormitorios - 1)} and ${f.dormitorios + 1}`);
  if (f.mascotas) clauses.push(Prisma.sql`p.mascotas::text = ${f.mascotas}`);
  if (f.excluirSlugs?.length) clauses.push(Prisma.sql`${slugPublico} not in (${Prisma.join(f.excluirSlugs)})`);
  const where = Prisma.join(clauses, " AND ");
  // La zona y la ciudad solo pesan si la inmobiliaria las muestra.
  const igual = (columna: Prisma.Sql, valor: string | null) => valor
    ? Prisma.sql`(${privacy}<>'oculta' and ${normalizedSql(columna)} = ${normalizeSearchText(valor)})` : Prisma.sql`false`;
  const parecido = Prisma.join([
    Prisma.sql`(case when ${igual(Prisma.sql`p.zona`, f.zona)} then 3 else 0 end)`,
    Prisma.sql`(case when ${igual(Prisma.sql`p.ciudad`, f.ciudad)} then 1 else 0 end)`,
    Prisma.sql`(case when p.tipo::text = ${f.tipo} then 2 else 0 end)`,
    f.dormitorios !== null ? Prisma.sql`(case when p.dormitorios = ${f.dormitorios} then 2 else 0 end)` : Prisma.sql`0`,
    base ? Prisma.sql`coalesce(2 * greatest(0, 1 - abs(${price} - ${base}) / ${base * 0.3}), 0)` : Prisma.sql`0`,
    Prisma.sql`(case when p.destacada then 1 else 0 end)`,
    Prisma.sql`(case when ${CON_FOTOS} then 1 else 0 end)`
  ], " + ");
  const [count] = await tx.$queryRaw<{ total: bigint }[]>`select count(*) as total from properties p where ${where}`;
  const ids = await tx.$queryRaw<{ id: string }[]>`select p.id from properties p where ${where} order by ${parecido} desc, p.created_at desc, p.id asc limit ${f.limit}`;
  return { data: await publicRows(tx, ids.map((row) => row.id)), total: Number(count!.total) };
}

/** `soloDireccion`: un título o una descripción no reemplazan a la calle con su altura. */
export async function identifyCandidates(tx: Tx, terms: string[], soloDireccion = false) {
  if (!terms.length) return { data: [], total: 0 };
  const where = Prisma.join([TENANT_FILTER, Prisma.sql`NOT p.administration_only`,
    Prisma.sql`((p.estado::text in (${Prisma.join([...OFRECIBLES])}) AND ${saleable}) OR p.estado::text in (${Prisma.join([...SOLO_MENCION])}))`,
    ...terms.map((term) => termMatch(soloDireccion ? DIRECCION : IDENTITY_TEXT, term))], " AND ");
  const [count] = await tx.$queryRaw<{ total: bigint }[]>`select count(*) as total from properties p where ${where}`;
  const ids = await tx.$queryRaw<{ id: string }[]>`select p.id from properties p where ${where} order by p.id limit 5`;
  return { data: await publicRows(tx, ids.map((row) => row.id)), total: Number(count!.total) };
}

export async function propertyCatalog(tx: Tx) {
  return tx.$queryRaw<{ciudad:string|null;zona:string|null}[]>`SELECT DISTINCT ciudad,zona FROM properties p
    WHERE ${TENANT_FILTER} AND ${saleable} AND p.estado IN ('disponible','privado') AND ${privacy}<>'oculta' ORDER BY ciudad,zona`;
}

const PROPERTY_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function filaPorIdOSlug(tx: Tx, idOrSlug: string) {
  const where: Prisma.PropertyWhereUniqueInput = PROPERTY_UUID_RE.test(idOrSlug)
    ? { id: idOrSlug }
    : idOrSlug.startsWith("ref-")&&PROPERTY_UUID_RE.test(idOrSlug.slice(4))?{webRef:idOrSlug.slice(4)}:{ slug: idOrSlug };
  const row=await tx.property.findUnique({
    where:{...where,administrationOnly:false},
    select: {
      ...AGENT_PROPERTY_SELECT,
      images: { where: { esPortada: true }, select: { url: true }, take: 1 }
    }
  });
  if(!row)return null;
  const publica=safeRow(row);
  return where.id||publica.slug===idOrSlug?{row,publica}:null;
}

/**
 * Trae UNA propiedad por id o slug (tool ver_propiedad). Mismo SELECT que la
 * búsqueda — sin `notas` ni `user_id` — más la portada. En el sitio gestionado
 * solo existe la disponible. RLS `prop_select` ya la acota al tenant del
 * contexto 'agent'.
 */
export async function findPropertyByIdOrSlug(tx: Tx, idOrSlug: string) {
  const fila = await filaPorIdOSlug(tx, idOrSlug);
  if (!fila) return null;
  const { row, publica } = fila;
  if (row.tenant.sitePublished && (row.tenant.configSitio as {website_mode?:string}|null)?.website_mode!=="custom" && row.estado!=="disponible") return null;
  return publica;
}

/**
 * La propiedad que alguien nombra, aunque ya no se ofrezca. `ficha` conserva los
 * datos para buscar parecidas y no sale del servicio; de una reservada, vendida
 * o alquilada solo se cuenta el estado.
 */
export async function findReferencia(tx: Tx, idOrSlug: string) {
  const ofrecible = await findPropertyByIdOrSlug(tx, idOrSlug);
  if (ofrecible && esOfrecible(ofrecible.estado)) return { ficha: ofrecible, publica: ofrecible, ofrecible: true as const };
  const fila = await filaPorIdOSlug(tx, idOrSlug);
  if (!fila || !(SOLO_MENCION as readonly string[]).includes(fila.row.estado)) return null;
  const { zona, ciudad } = fila.publica;
  return { ficha: { ...fila.row, zona, ciudad }, publica: fila.publica, ofrecible: false as const };
}

export const esOfrecible = (estado: string) => (OFRECIBLES as readonly string[]).includes(estado);

export function findTenantSitio(tx: Tx, tenantId: string) {
  return tx.tenant.findUnique({ where: { id: tenantId }, select: { configSitio: true,sitePublished:true,slug:true,webPrivacy:true } });
}

export function findTenantFollowupSettings(tx: Tx, tenantId: string) {
  return tx.tenant.findUnique({
    where: { id: tenantId },
    select: {
      estado: true,
      agentEnabled: true,
      followupEnabled: true,
      followupFirstMessage: true,
      followupSecondMessage: true,
      followupTemplateId: true,
      followupTemplateDays: true
    }
  });
}

// ── Conversaciones ───────────────────────────────────────────────────────────
export const CONVERSATION_SELECT = {
  martinaConfigInicial:true, martinaVersionInicial:true,
  handoffs: { select: { id: true }, orderBy: [{ asignadoAt: "desc" }, { id: "desc" }], take: 1 },
  id: true,
  leadId: true,
  canal: true,
  canalRef: true,
  channelAccountId: true,
  providerConversationId: true,
  estado: true,
  vendedorId: true,
  followupStep: true,
  followupDueAt: true,
  followupClaimedAt: true,
  lastLeadMessageAt: true,
  intencion: true,
  tipoPropiedad: true,
  ciudad: true,
  zonas: true,
  presupuestoMin: true,
  presupuestoMax: true,
  moneda: true,
  dormitoriosMin: true,
  propertyId: true,
  temperatura: true,
  resumen: true,
  resumenAt: true,
  createdAt: true,
  updatedAt: true,
  tenant: { select: { agentEnabled: true, estado:true } }
} satisfies Prisma.ConversationSelect;

export function findConversacionViva(
  tx: Tx,
  canal: "whatsapp" | "instagram" | "web",
  canalRef: string
) {
  return tx.conversation.findFirst({
    where: { canal, canalRef, estado: { not: "cerrada" } },
    select: CONVERSATION_SELECT
  });
}

export function findConversacionVivaPorProveedor(
  tx: Tx,
  channelAccountId: string,
  providerConversationId: string
) {
  return tx.conversation.findFirst({
    where: {
      channelAccountId,
      providerConversationId,
      estado: { not: "cerrada" }
    },
    select: CONVERSATION_SELECT
  });
}

export function findConversacionLegada(
  tx: Tx,
  canal: "whatsapp" | "instagram" | "web",
  canalRef: string
) {
  return tx.conversation.findFirst({
    where: {
      canal,
      canalRef,
      channelAccountId: null,
      providerConversationId: null,
      estado: { not: "cerrada" }
    },
    select: CONVERSATION_SELECT
  });
}

export function findActiveChannelAccount(tx: Tx, id: string) {
  return tx.channelAccount.findFirst({
    where: { id, estado: "activa" },
    select: { id: true, canal: true, zernioAccountId: true }
  });
}

export function findConversacion(tx: Tx, id: string) {
  return tx.conversation.findUnique({ where: { id }, select: CONVERSATION_SELECT });
}

export function insertConversacion(tx: Tx, data: Prisma.ConversationUncheckedCreateInput) {
  return tx.conversation.create({ data, select: CONVERSATION_SELECT });
}

export function updateConversacion(tx: Tx, id: string, data: Prisma.ConversationUpdateInput) {
  return tx.conversation.update({ where: { id }, data, select: CONVERSATION_SELECT });
}

// ── Mensajes ─────────────────────────────────────────────────────────────────
export const MESSAGE_SELECT = {
  estadoEnvio: true, autorPanelId: true,
  id: true,
  rol: true,
  tipo: true,
  contenido: true,
  mediaUrl: true,
  createdAt: true
} satisfies Prisma.ConversationMessageSelect;

export interface MensajeNuevo {
  tenantId: string;
  conversationId: string;
  rol: "lead" | "agente_ia" | "vendedor" | "sistema";
  tipo: "texto" | "audio" | "imagen" | "documento" | "plantilla";
  contenido: string;
  mediaUrl: string | null;
  providerMessageId?: string | null;
  meta?: Record<string, unknown>;
}

export async function insertMensajes(tx: Tx, data: MensajeNuevo[]) {
  const inserted: MensajeNuevo[] = [];
  // La clave única está acotada a la conversación. Insertar de a uno permite
  // distinguir los mensajes nuevos de los reintentos dentro de un mismo lote.
  for (const message of data) {
    const { count } = await tx.conversationMessage.createMany({
      data: [{ ...message, meta: aJson(message.meta) }],
      skipDuplicates: true
    });
    if (count) inserted.push(message);
  }
  return inserted;
}

/**
 * Prisma tipa las columnas jsonb como `InputJsonValue`, que no acepta
 * `Record<string, unknown>`: un `unknown` podría no ser serializable y el
 * compilador no tiene cómo descartarlo. Acá sí lo sabemos — esto viene de un
 * body HTTP que ya pasó por Zod, o sea que es JSON por construcción. El cast
 * queda encerrado en esta función en vez de repetirse en cada llamada.
 */
export function aJson(v: unknown): Prisma.InputJsonValue | undefined {
  return v === undefined || v === null ? undefined : (v as Prisma.InputJsonValue);
}

/** Últimos K, devueltos en orden cronológico (que es como los lee el modelo). */
export async function ultimosMensajes(tx: Tx, conversationId: string, k: number) {
  const filas = await tx.conversationMessage.findMany({
    where: { conversationId },
    select: { ...MESSAGE_SELECT, providerMessageId: true, meta: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: k
  });
  return filas.reverse();
}

/** Total real de mensajes, independiente del limite usado para el contexto del modelo. */
export function contarMensajes(tx: Tx, conversationId: string) {
  return tx.conversationMessage.count({ where: { conversationId } });
}

/** Mensajes posteriores al ultimo resumen, para no depender de una ventana truncada. */
export function contarMensajesDesde(tx: Tx, conversationId: string, desde: Date | null) {
  return tx.conversationMessage.count({
    where: { conversationId, ...(desde ? { createdAt: { gt: desde } } : {}) }
  });
}

export function listarMensajes(tx: Tx, conversationId: string, after?: bigint) {
  return tx.conversationMessage.findMany({
    where: { conversationId, ...(after !== undefined ? { id: { gt: after } } : {}) },
    select: MESSAGE_SELECT,
    orderBy: { id: "asc" },
    take: 500
  });
}

// ── Vendedores y reparto ─────────────────────────────────────────────────────
/**
 * Da de alta en el reparto a los vendedores del tenant que todavía no estén.
 * Sin esto, el primer handoff fallaría por tabla vacía y cada alta de personal
 * exigiría un paso manual que alguien se va a olvidar.
 */
export async function sincronizarVendedores(tx: Tx, tenantId: string) {
  return assignment.syncActiveSellers(tx, tenantId);
}

export function listarVendedores(tx: Tx, tenantId: string) {
  return tx.vendedorAgente.findMany({
    where: { tenantId },
    select: {
      userId: true,
      activo: true,
      ultimoAsignadoAt: true,
      leadsAsignadosCount: true,
      user: { select: { nombre: true, email: true } }
    },
    orderBy: { ultimoAsignadoAt: "asc" }
  });
}

export function setVendedorActivo(tx: Tx, tenantId: string, userId: string, activo: boolean) {
  return tx.vendedorAgente.updateMany({ where: { userId, tenantId }, data: { activo } });
}

/**
 * Elige a quién le toca: activo, de este tenant, el que hace más tiempo que no
 * recibe (los que nunca recibieron primero), desempatando **al azar**.
 *
 * El azar puro repartiría mal en muestras chicas (con 30 vendedores y ~10
 * consultas por día alguien se come cuatro seguidas). Ordenar por antigüedad
 * garantiza equidad; el random() del desempate hace que el vendedor no pueda
 * predecir su turno. `for update skip locked` evita que dos derivaciones
 * simultáneas caigan sobre el mismo.
 *
 * Sin vendedores activos en la inmobiliaria, le toca al administrador.
 */
export async function elegirVendedor(
  tx: Tx,
  tenantId: string,
  excluir: string[] = []
): Promise<string | null> {
  return (await assignment.chooseSeller(tx, tenantId, excluir)) ?? assignment.chooseAdmin(tx, tenantId, excluir);
}

/** Responsable actual de la consulta, si sigue activo y recibe consultas. */
export async function responsableDisponible(tx: Tx, tenantId: string, leadId: string) {
  const [fila] = await tx.$queryRaw<{ id: string }[]>`
    select u.id from leads l join users u on u.id = l.assigned_to and u.tenant_id = l.tenant_id
      left join vendedores_agente va on va.user_id = u.id and va.tenant_id = u.tenant_id
    where l.id = ${leadId}::uuid and l.tenant_id = ${tenantId}::uuid and u.estado = 'activo' and u.deleted_at is null
      and (u.rol = 'admin' or (u.rol = 'agente' and va.activo))`;
  return fila?.id ?? null;
}

export const hayVendedorElegible = assignment.hasEligibleSeller;

export function marcarAsignado(tx: Tx, userId: string) {
  return assignment.markAssigned(tx, userId);
}

// ── Handoffs ─────────────────────────────────────────────────────────────────
export function insertHandoff(tx: Tx, data: Prisma.HandoffUncheckedCreateInput) {
  return tx.handoff.create({
    data,
    select: { id: true, resultado: true, asignadoAt: true, venceAt: true, vendedorId: true }
  });
}

export function findHandoffByOperationKey(tx: Tx, tenantId: string, operationKey: string) {
  return tx.handoff.findUnique({
    where: { tenantId_operationKey: { tenantId, operationKey } },
    select: { id: true, conversationId: true, motivo: true, resultado: true,
      asignadoAt: true, venceAt: true, reassignable: true, vendedorId: true }
  });
}

export function vendedoresPrevios(tx: Tx, conversationId: string) {
  return tx.handoff.findMany({
    where: { conversationId },
    select: { vendedorId: true }
  });
}

export function handoffsPendientes(tx: Tx, tenantId: string, ahora: Date) {
  return tx.$queryRaw<{ id: string }[]>`
    select h.id from handoffs h join tenants t on t.id = h.tenant_id
    where h.tenant_id = ${tenantId}::uuid and t.estado = 'activo'
      and h.resultado = 'pendiente' and h.reasignable
      and coalesce(h.reintentar_at, h.vence_at, h.asignado_at) <= ${ahora}
    order by coalesce(h.reintentar_at, h.vence_at, h.asignado_at), h.id
    limit 200
  `;
}

export function cerrarHandoff(
  tx: Tx,
  id: string,
  resultado: "tomado" | "timeout_reasignado" | "rechazado"
) {
  return tx.handoff.updateMany({
    where: { id, resultado: "pendiente" },
    data: { resultado, ...(resultado === "tomado" ? { tomadoAt: new Date() } : {}) }
  });
}

/** La toma también modifica el lead, el hilo y el intento. Si están en uso,
 * la próxima revisión volverá a leer el estado confirmado. */
export async function bloquearDerivacionPendiente(tx: Tx, id: string, tenantId: string, ahora: Date) {
  const [actual] = await tx.$queryRaw<{
    vigente: boolean;
    conversationId: string;
    vendedorId: string;
    motivo: string;
    asignadoAt: Date;
    venceAt: Date | null;
    leadId: string;
    tomadoAt: Date | null;
  }[]>`
    select h.conversation_id as "conversationId", h.vendedor_id as "vendedorId", h.motivo,
      h.asignado_at as "asignadoAt", h.vence_at as "venceAt", l.id as "leadId", l.tomado_at as "tomadoAt",
      (c.estado = 'esperando_humano' and l.estado in ('nueva','en_contacto')
        and c.vendedor_id = h.vendedor_id and l.assigned_to = h.vendedor_id) is true as vigente
    from handoffs h
    join tenants t on t.id = h.tenant_id and t.estado = 'activo'
    join conversations c on c.id = h.conversation_id and c.tenant_id = h.tenant_id
    join leads l on l.id = c.lead_id and l.tenant_id = h.tenant_id
    where h.id = ${id}::uuid and h.tenant_id = ${tenantId}::uuid and h.resultado = 'pendiente' and h.reasignable
      and coalesce(h.reintentar_at, h.vence_at, h.asignado_at) <= ${ahora}
    for update of l, c, h skip locked
  `;
  return actual;
}

export function handoffPendienteDe(tx: Tx, conversationId: string) {
  return tx.handoff.findFirst({
    where: { conversationId, resultado: "pendiente" },
    orderBy: { asignadoAt: "desc" },
    select: { id: true, vendedorId: true, motivo: true }
  });
}

// ── Leads ────────────────────────────────────────────────────────────────────
export function insertLead(tx: Tx, data: Prisma.LeadUncheckedCreateInput) {
  return tx.lead.create({ data });
}

export function findLead(tx: Tx, id: string) {
  return tx.lead.findUnique({ where: { id } });
}

// `updateMany` no acepta relaciones anidadas (`assignee: { connect }`): hay que
// escribir el escalar. Por eso el tipo es Unchecked y no LeadUpdateInput.
// Se usa updateMany y no update para que RLS pueda devolver 0 filas en vez de
// tirar excepción cuando la fila no es visible.
export function updateLead(tx: Tx, id: string, data: Prisma.LeadUncheckedUpdateInput) {
  return tx.lead.updateMany({ where: { id }, data });
}

export function insertNotaDelAgente(tx: Tx, tenantId: string, leadId: string, nota: string) {
  return tx.leadNote.create({
    data: { tenantId, leadId, origen: "agente", nota }
  });
}

export function findVendedor(tx: Tx, id: string) {
  return tx.user.findUnique({
    where: { id },
    select: { id: true, nombre: true, email: true }
  });
}
