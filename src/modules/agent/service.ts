// Agente de IA — lo que consume n8n con API key, más lo que consume el panel
// con sesión. Ver lamelas-agent/docs/contrato-agente-api.md v2.1.
//
// Principio del módulo: n8n habla, esto recuerda y decide. Todo lo que sea
// estado (quién es el lead, qué se dijo, a quién le tocó) vive acá, para que
// n8n pueda caerse y volver sin perder nada.
import { actualizarPrincipal } from "./busquedas.js";
import { ApiError } from "../../lib/errors.js";
import { emitEvent } from "../../lib/events.js";
import { respuestaEntrante } from "../crm/seguimiento.js";
import { sumarMinutosHabiles, vencimientoDeDerivacion } from "../../lib/horario.js";
import { politica } from "../crm/politica.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { config } from "../../config.js";
import { contextoAlquileres } from "./pedidos-alquiler.js";
import { atiendeOtro, takeLeadInTx } from "../crm/service.js";
import * as repo from "./repo.js";
import { perfilAColumnas, renderResumen, type Resumen } from "./resumen.js";
import { identityTerms, normalizeSearchText, resolvePropertyType, zoneAlternatives } from "./property-search.js";
import { TIPOS_FILTRO, type Mascotas } from "../../lib/property-opciones.js";
import * as followups from "./followup.repo.js";
import { fichaFuente, fichaVigente, resumenConFicha } from "./ficha.js";
import { ajustes, ediciones } from "./ficha-valores.js";
import { reaccionesDelLead, resumenDeReacciones } from "./reacciones.js";
import {countEvent} from "../public-site/metrics.js";
import { slugDelEnlace,baseSitio, compartidasDelLead } from "./propiedades-compartidas.js";

const agentCtx = (tenantId: string) => ({ rol: "agent" as const, tenantId });

export async function configuracionDelAgente(tenantId: string) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { nombre: true, estado: true, agentEnabled: true, agentConfig: true, martinaConfigVersion:true }
    });
    if (!tenant || tenant.estado !== "activo") throw new ApiError("NOT_FOUND", "El recurso no existe.");
    return { enabled: tenant.agentEnabled, config: tenant.agentConfig, version:tenant.martinaConfigVersion,
      inmobiliaria: { nombre: tenant.nombre } };
  });
}
const SIN_RESPUESTA = "seguimiento_sin_respuesta";
const FOLLOWUP_DELAY_MS = 2 * 60 * 60 * 1000;
const FOLLOWUP_RETRY_MS = 5 * 60 * 1000;
const sessionCtx = (a: AccessClaims) => ({
  userId: a.userId,
  tenantId: a.tenantId,
  rol: a.rol
});

// ── Serialización ────────────────────────────────────────────────────────────
// Decimal y BigInt no sobreviven a res.json(): el primero saldría como objeto y
// el segundo directamente tira TypeError. Se convierten acá, una sola vez.
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function mensajePayload(m: {
  estadoEnvio?: string | null; autorPanelId?: string | null;
  id: bigint;
  rol: string;
  tipo: string;
  contenido: string;
  mediaUrl: string | null;
  createdAt: Date;
}) {
  return {
    id: String(m.id),
    estado_envio: m.estadoEnvio ?? null, autor_panel_id: m.autorPanelId ?? null,
    rol: m.rol,
    tipo: m.tipo,
    contenido: m.contenido,
    media_url: m.mediaUrl,
    creado_at: m.createdAt
  };
}

type ConversationRow = Awaited<ReturnType<typeof repo.findConversacion>>;

export function conversacionPayload(c: NonNullable<ConversationRow>) {
  return {
    id: c.id,
    lead_id: c.leadId,
    canal: c.canal,
    canal_ref: c.canalRef,
    channel_account_id: c.channelAccountId,
    provider_conversation_id: c.providerConversationId,
    estado: c.estado,
    bot_activo: c.estado === "bot" && c.tenant.agentEnabled,
    vendedor_id: c.vendedorId,
    asignacion_id: c.handoffs[0]?.id ?? null,
    perfil: {
      intencion: c.intencion,
      tipo_propiedad: c.tipoPropiedad,
      ciudad: c.ciudad,
      zonas: c.zonas,
      presupuesto_min: num(c.presupuestoMin),
      presupuesto_max: num(c.presupuestoMax),
      moneda: c.moneda,
      dormitorios_min: c.dormitoriosMin,
      property_id: c.propertyId,
      temperatura: c.temperatura
    },
    resumen: c.resumen,
    resumen_at: c.resumenAt,
    creada_at: c.createdAt
  };
}

// ── Propiedades: base del sitio y payload compartido ─────────────────────────
// El link que el agente le manda al lead sale de la config del tenant; si no
// está cargada, se cae al default de config y, si tampoco hay slug, se omite en
// vez de inventar un dominio.
type PropertyRow = NonNullable<Awaited<ReturnType<typeof repo.findPropertyByIdOrSlug>>>;

function propertyPayload(p: PropertyRow, base: string) {
  return {
    id: p.id,
    slug: p.slug,
    titulo: p.titulo,
    operacion: p.operacion,
    tipo: p.tipo,
    precio: num(p.precio),
    moneda: p.moneda,
    // operacion=ambos: precio/moneda = venta; estos = alquiler (nulos si no aplica).
    precio_alquiler: num(p.precioAlquiler),
    moneda_alquiler: p.monedaAlquiler,
    estado: p.estado,
    destacada: p.destacada,
    descripcion: p.descripcion,
    requisitos: p.requisitos,
    direccion: p.direccion,
    zona: p.zona,
    punto_referencia: p.puntoReferencia,
    ciudad: p.ciudad,
    ambientes: p.ambientes,
    dormitorios: p.dormitorios,
    banios: p.banios,
    sup_cubierta: num(p.supCubierta),
    sup_total: num(p.supTotal),
    // Datos de alquiler (nulos en venta): Sofi responde con esto.
    destino: p.destino,
    plazo_contrato: p.plazoContrato,
    plazo_otro: p.plazoOtro,
    ajuste: p.ajuste,
    ajuste_otro: p.ajusteOtro,
    indice_ajuste: p.indiceAjuste,
    indice_fijo_pct: num(p.indiceFijoPct),
    indice_otro: p.indiceOtro,
    expensas: p.expensas,
    mascotas: p.mascotas,
    amoblado: p.amoblado,
    // Lo que se pide para alquilarla y lo que tiene, tal como se cargó en la propiedad.
    garantia: p.garantia,
    deposito: p.deposito,
    deposito_detalle: p.depositoDetalle,
    acepta_ninos: p.aceptaNinos,
    disponibilidad: p.disponibilidad,
    disponible_desde: p.disponibleDesde?.toISOString().slice(0, 10) ?? null,
    cochera: p.cochera,
    cochera_cubierta: p.cocheraCubierta,
    ambientes_lista: p.ambientesLista,
    comodidades: p.comodidades,
    servicios: p.servicios,
    medidas_lote: p.medidasLote,
    lat: num(p.lat),
    lng: num(p.lng),
    link_maps: p.linkMaps,
    link_publico: base && p.slug ? `${base}/propiedades/${p.slug}` : null,
    foto_portada: p.images[0]?.url ?? null
  };
}

/** De una que ya no se ofrece solo se cuenta el estado: sin precio, dirección, fotos ni enlace. */
function vista(p: PropertyRow, base: string) {
  return repo.esOfrecible(p.estado) ? propertyPayload(p, base)
    : { id: p.id, titulo: p.titulo, estado: p.estado, disponible: false as const };
}

type Operacion = "venta" | "alquiler";
/** Precio de la operación consultada. 0 y 1 significan "consultar": no sirven de referencia. */
function precioDe(p: Pick<PropertyRow, "operacion" | "precio" | "moneda" | "precioAlquiler" | "monedaAlquiler">, op?: Operacion) {
  const alquiler = op === "alquiler" && p.operacion === "ambos";
  return { precio: num(alquiler ? p.precioAlquiler : p.precio), moneda: alquiler ? p.monedaAlquiler : p.moneda };
}
function conPrecio(p: PropertyRow, base: string, op?: Operacion) {
  const { precio, moneda } = precioDe(p, op);
  return { ...propertyPayload(p, base), precio_consulta: precio, moneda_consulta: moneda };
}

const importe = (n: number, moneda: string) => `${moneda === "ARS" ? "$" : "USD"} ${Math.round(n).toLocaleString("es-AR")}`;
function masMenos(d: number, singular: string, plural: string) {
  const n = Math.abs(d);
  return d ? `${n} ${n === 1 ? singular : plural} ${d > 0 ? "más" : "menos"}` : "";
}
const mismaZona = (a: string | null, b: string | null) => normalizeSearchText(a ?? "") === normalizeSearchText(b ?? "");

/** Margen sobre el tope para mostrar una con más dormitorios, siempre aclarando la diferencia. */
const MARGEN_ALTERNATIVA = 0.1;

// ── Tool: buscar_propiedades ─────────────────────────────────────────────────
export async function buscarPropiedades(tenantId: string, f: repo.AgentPropertyFilters) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    if (f.conversationId) await requireConversacion(tx, f.conversationId);
    const [{ data, total }, tenant] = await Promise.all([
      repo.searchProperties(tx, f),
      repo.findTenantSitio(tx, tenantId)
    ]);

    const base = baseSitio(tenant);
    // Pidió dormitorios exactos con presupuesto: además de lo que cumple, hasta
    // tres con más dormitorios cerca de ese tope. Nunca como si cumplieran.
    const alternativas = f.page === 1 && f.dormitoriosMax !== undefined && f.precioMax !== undefined && f.moneda
      ? (await repo.searchProperties(tx, { ...f, dormitorios: f.dormitoriosMax + 1, dormitoriosMax: undefined, ambientesExactos: undefined,
          precioMax: Math.round(f.precioMax * (1 + MARGEN_ALTERNATIVA)), sort: undefined, limit: 3 })).data : [];
    return {
      data: data.map((p) => conPrecio(p, base, f.operacion)),
      alternativas_mas_dormitorios: alternativas.map((p) => {
        const item = conPrecio(p, base, f.operacion);
        return { ...item, diferencias: [masMenos((p.dormitorios ?? 0) - f.dormitoriosMax!, "dormitorio", "dormitorios"),
          item.precio_consulta !== null && item.precio_consulta > f.precioMax!
            ? `${importe(item.precio_consulta - f.precioMax!, f.moneda!)} arriba del presupuesto` : ""].filter(Boolean) };
      }),
      meta: { page: f.page, limit: f.limit, total,
        filtros_aplicados: { q: f.q ?? null, operacion: f.operacion ?? null, tipo: resolvePropertyType(f.tipo) ?? null,
          estados: f.estado ? [f.estado] : [...repo.OFRECIBLES], sort: f.sort ?? "relevance",
          zonas: zoneAlternatives(f.zona, f.zonas), ciudad: f.ciudad ?? null,
          moneda: f.moneda ?? null, precio_min: f.precioMin ?? null, precio_max: f.precioMax ?? null,
          dormitorios_min: f.dormitorios ?? null, dormitorios_max: f.dormitoriosMax ?? null,
          ambientes: f.ambientes ?? null, ambientes_exactos: f.ambientesExactos ?? null,
          mascotas: f.mascotas ?? null, amoblado: f.amoblado ?? null,
          excluir_ids: f.excluirIds ?? [], excluir_slugs: f.excluirSlugs ?? [] },
        advertencias: [
          ...(f.tipo && !resolvePropertyType(f.tipo) ? ["Tipo no reconocido: no se aplicó ese filtro."] : []),
          ...(f.precioMin !== undefined || f.precioMax !== undefined ? ["El filtro de precio no incluye expensas ni otros gastos."] : []),
          ...(!f.moneda && (f.precioMin !== undefined || f.precioMax !== undefined || f.sort?.startsWith("price")) ? ["Falta indicar moneda; los importes de distintas monedas no son comparables."] : [])
        ]
      }
    };
  });
}

export async function catalogoPropiedades(tenantId: string) {
  return runWithContext(agentCtx(tenantId), async (tx) => ({ tipos: TIPOS_FILTRO, ubicaciones: await repo.propertyCatalog(tx) }));
}

export async function identificarPropiedad(tenantId: string, reference: string, direccionEstricta = false) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    const base = baseSitio(await repo.findTenantSitio(tx, tenantId));
    let key = reference;
    let direct = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(key) || /^(venta|alquiler|ambos|ref)-[a-z0-9-]+$/.test(key);
    if (/^https?:\/\//i.test(reference)) {
      const missing = { resultado: "no_identificada", propiedad: null, candidatos: [], total: 0 };
      try {
        const url = new URL(reference);
        if (url.hostname.replace(/^www\./, "") !== new URL(base).hostname.replace(/^www\./, ""))
          return { ...missing, motivo: "El enlace es externo; se necesita dirección u otra referencia. No se abrió la URL." };
        const site=new URL(base);
        if(site.pathname==="/"&&url.hostname!==site.hostname)url.hostname=site.hostname;
        const slug=slugDelEnlace(url.href,site);
        if(!slug)return missing;
        key=slug;
        direct = true;
      } catch { return missing; }
    }
    if (direct) {
      const property = (await repo.findReferencia(tx, key))?.publica;
      return { resultado: property ? "identificada" : "no_identificada", propiedad: property ? vista(property, base) : null, candidatos: [], total: property ? 1 : 0 };
    }
    const terms = identityTerms(reference);
    const soloDireccion = direccionEstricta && terms.some((term) => /^\d+$/.test(term));
    let found = await repo.identifyCandidates(tx, terms, soloDireccion);
    if (soloDireccion && !found.total) {
      return { resultado: "no_identificada", propiedad: null, candidatos: [], total: 0,
        motivo: "No se pudo confirmar esa dirección. No cambies la altura ni deduzcas disponibilidad." };
    }
    let relaxed = false;
    if (!found.total && terms.some((term) => /^\d+$/.test(term))) {
      found = await repo.identifyCandidates(tx, terms.filter((term) => !/^\d+$/.test(term)));
      relaxed = true;
    }
    const first = found.data[0];
    const address = ` ${normalizeSearchText(first?.direccion ?? "")} `;
    const exactTitle = first && normalizeSearchText(first.titulo) === normalizeSearchText(reference);
    const specificAddress = terms.length >= 2 && terms.some((term) => /^\d+$/.test(term)) &&
      !/\bal\s+\d+\b/i.test(reference) && terms.every((term) => /^\d+$/.test(term) ? address.includes(` ${term} `) : address.includes(term));
    const identified = found.total === 1 && !relaxed && (exactTitle || specificAddress);
    return {
      resultado: identified ? "identificada" : found.total ? "ambigua" : "no_identificada",
      propiedad: identified ? vista(first!, base) : null,
      candidatos: identified ? [] : found.data.map((property) => vista(property, base)),
      total: found.total,
      motivo: identified ? "Coincidencia de referencia dentro del inventario." : relaxed && found.total
        ? "Hay referencias similares, pero la altura no coincide. Confirmar con el cliente; no asumir que es la misma unidad."
        : found.total ? "La referencia no identifica inequívocamente una unidad. Pedir una aclaración." : "No se identificó la propiedad. Esto no confirma que no esté disponible."
    };
  });
}

// ── Tool: ver_propiedad ──────────────────────────────────────────────────────
// Trae UNA propiedad por slug o id. Es la forma confiable de recuperar algo que
// el agente ya le mostró al lead (para pasarle el link o más datos), sin
// depender de que una búsqueda difusa vuelva a encontrarla. Si dejó de
// ofrecerse, devuelve solo su estado para avisar "esa ya se reservó".
export async function verPropiedad(tenantId: string, idOrSlug: string) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    const [referencia, tenant] = await Promise.all([
      repo.findReferencia(tx, idOrSlug),
      repo.findTenantSitio(tx, tenantId)
    ]);
    if (!referencia) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    return { property: vista(referencia.publica, baseSitio(tenant)) };
  });
}

// ── Tool: buscar_similares ───────────────────────────────────────────────────
/** Parecidas a una que la persona consultó, con lo que cambia de una a otra. */
export async function buscarSimilares(tenantId: string, idOrSlug: string, f: {
  operacion?: Operacion; precioMax?: number; moneda?: "ARS" | "USD"; mascotas?: Mascotas;
  conversationId?: string; excluirSlugs?: string[]; limit: number;
}) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    if (f.conversationId) await requireConversacion(tx, f.conversationId);
    const [referencia, tenant] = await Promise.all([repo.findReferencia(tx, idOrSlug), repo.findTenantSitio(tx, tenantId)]);
    if (!referencia) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const { ficha, publica, ofrecible } = referencia;
    const op: Operacion = f.operacion ?? (ficha.operacion === "ambos" ? (ficha.precioAlquiler !== null ? "alquiler" : "venta") : ficha.operacion);
    const ref = precioDe(ficha, op);
    const precio = ref.precio !== null && ref.precio > 1 ? ref.precio : null;
    const { data, total } = await repo.searchSimilar(tx, {
      operacion: op, tipo: ficha.tipo, precio, moneda: ref.moneda, dormitorios: ficha.dormitorios, zona: ficha.zona, ciudad: ficha.ciudad,
      exceptoId: ficha.id, tope: f.precioMax === undefined ? undefined : { max: f.precioMax, moneda: f.moneda ?? ref.moneda },
      mascotas: f.mascotas, conversationId: f.conversationId, excluirSlugs: f.excluirSlugs, limit: f.limit
    });
    const base = baseSitio(tenant);
    return {
      data: data.map((p) => {
        const item = conPrecio(p, base, op);
        const cambia = precio && item.precio_consulta && item.moneda_consulta === ref.moneda ? item.precio_consulta - precio : 0;
        return { ...item, diferencias: [
          p.tipo !== ficha.tipo ? `es ${p.tipo.replaceAll("_", " ")}` : "",
          p.dormitorios !== null && ficha.dormitorios !== null ? masMenos(p.dormitorios - ficha.dormitorios, "dormitorio", "dormitorios") : "",
          p.zona && !mismaZona(p.zona, ficha.zona) ? `queda en ${p.zona}` : "",
          p.ciudad && !mismaZona(p.ciudad, ficha.ciudad) ? `en ${p.ciudad}` : "",
          // De una que ya no se ofrece no se deduce el precio por diferencia.
          ofrecible && cambia ? `${importe(Math.abs(cambia), ref.moneda!)} ${cambia > 0 ? "más cara" : "más barata"}` : ""
        ].filter(Boolean) };
      }),
      meta: { total, referencia: vista(publica, base), operacion: op }
    };
  });
}

// ── Abrir o recuperar conversación ───────────────────────────────────────────
export interface AbrirInput {
  canal: "whatsapp" | "instagram" | "web";
  canalRef: string;
  nombre?: string;
  propertyId?: string;
  mensaje?: string;
  channelAccountId?: string;
  providerConversationId?: string;
}

export async function abrirConversacion(tenantId: string, input: AbrirInput) {
  return runWithContext(agentCtx(tenantId), tx => abrirConversacionEnTx(tx, tenantId, input));
}

export async function abrirConversacionEnTx(tx: Tx, tenantId: string, input: AbrirInput) {
  const tieneIdentidad = Boolean(input.channelAccountId && input.providerConversationId);
  if (tieneIdentidad) {
    const cuenta = await repo.findActiveChannelAccount(tx, input.channelAccountId!);
    if (!cuenta || cuenta.canal !== input.canal) {
      throw new ApiError("NOT_FOUND", "La cuenta del canal no existe o no está activa.");
    }
  }

  let viva = tieneIdentidad
    ? await repo.findConversacionVivaPorProveedor(
        tx,
        input.channelAccountId!,
        input.providerConversationId!
      )
    : await repo.findConversacionViva(tx, input.canal, input.canalRef);

  // Primera entrada posterior a la adopción: reutiliza la conversación
  // existente y le agrega la identidad Zernio, sin duplicar lead ni chat.
  if (!viva && tieneIdentidad && input.canal === "whatsapp") {
    const legada = await repo.findConversacionLegada(tx, input.canal, input.canalRef);
    if (legada) {
      viva = await repo.updateConversacion(tx, legada.id, {
        channelAccount: { connect: { id: input.channelAccountId! } },
        providerConversationId: input.providerConversationId
      });
    }
  }
  if (viva) {
    const lead = await repo.findLead(tx, viva.leadId);
    return {
      conversation: conversacionPayload(viva),
      lead: leadPayload(lead!),
      creada: false
    };
  }

  // Si vino por el link de una propiedad, tiene que ser del tenant de la key.
  let propertyId: string | null = null;
  if (input.propertyId) {
    const prop = await tx.property.findFirst({
      where: { id: input.propertyId, tenantId },
      select: { id: true }
    });
    if (!prop) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    propertyId = prop.id;
  }

  const anterior = input.channelAccountId && await tx.conversation.findFirst({ where: {
    tenantId, channelAccountId: input.channelAccountId, canal: input.canal, canalRef: input.canalRef, estado: "cerrada"
  }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { leadId: true } });
  const memoria = anterior ? await fichaVigente(tx, tenantId, anterior.leadId) : {};
  const { estado_conversacion: _estado, proximo_paso_sugerido: _paso, urgencia: _urgencia, ...preferencias } = memoria;
  const atiendeMartina = tieneIdentidad && await tx.tenant.findFirst({
    where: { id: tenantId, estado: "activo", agentEnabled: true }, select: { id: true }
  });
  const lead = await repo.insertLead(tx, {
    ...(atiendeMartina && { etapa: "con_agente" }),
    fichaAnterior: preferencias,
    tenantId,
    propertyId,
    canal: input.canal,
    canalRef: input.canalRef,
    nombre: input.nombre?.trim() || nombreProvisorio(input.canal),
    telefono: input.canal === "whatsapp" ? input.canalRef : null,
    // El primer mensaje del lead. Si todavía no dijo nada (el widget web
    // abre la sesión antes de que escriba), queda una marca legible en vez
    // de un string vacío, que sería raro en la ficha del panel.
    mensaje: input.mensaje?.trim() || `(consulta iniciada por ${input.canal})`
  });

  const conversation = await repo.insertConversacion(tx, {
    tenantId,
    leadId: lead.id,
    canal: input.canal,
    canalRef: input.canalRef,
    channelAccountId: input.channelAccountId ?? null,
    providerConversationId: input.providerConversationId ?? null,
    propertyId
  });

  if (anterior) await actualizarPrincipal(tx, tenantId, lead.id, conversation.id, preferencias);
  await emitEvent(tx, "lead.created", leadPayload(lead));

  // Sin notificación por email acá: el lead todavía no tiene vendedor y no
  // sabemos si el agente va a derivarlo. El aviso sale en el handoff.
  return { conversation: conversacionPayload(conversation), lead: leadPayload(lead), creada: true };
}

function nombreProvisorio(canal: string): string {
  return canal === "whatsapp" ? "Contacto de WhatsApp" : canal === "instagram" ? "Contacto de Instagram" : "Visitante del sitio";
}

function leadPayload(l: {
  id: string;
  tenantId: string;
  propertyId: string | null;
  assignedTo: string | null;
  canal: string;
  canalRef: string | null;
  nombre: string;
  email: string | null;
  telefono: string | null;
  mensaje: string;
  estado: string;
}) {
  return {
    id: l.id,
    tenant_id: l.tenantId,
    property_id: l.propertyId,
    assigned_to: l.assignedTo,
    canal: l.canal,
    canal_ref: l.canalRef,
    nombre: l.nombre,
    email: l.email,
    telefono: l.telefono,
    mensaje: l.mensaje,
    estado: l.estado
  };
}

// ── Mensajes ─────────────────────────────────────────────────────────────────
export interface MensajeInput {
  rol: "lead" | "agente_ia" | "vendedor" | "sistema";
  tipo?: "texto" | "audio" | "imagen" | "documento" | "plantilla";
  contenido: string;
  mediaUrl?: string;
  providerMessageId?: string;
  meta?: Record<string, unknown>;
}

export async function registrarMensajes(
  tenantId: string,
  conversationId: string,
  mensajes: MensajeInput[]
) {
  return runWithContext(agentCtx(tenantId), tx => registrarMensajesEnTx(tx, tenantId, conversationId, mensajes));
}

export async function registrarMensajesEnTx(tx: Tx, tenantId: string, conversationId: string, mensajes: MensajeInput[], recibidoAt?:Date) {
  let conv = await requireConversacion(tx, conversationId);
  const inserted = await repo.insertMensajes(
    tx,
    mensajes.map((m) => ({
      tenantId,
      conversationId,
      rol: m.rol,
      tipo: m.tipo ?? "texto",
      contenido: m.contenido,
      mediaUrl: m.mediaUrl ?? null,
      providerMessageId: m.providerMessageId,
      meta: m.meta
    }))
  );

  const now = new Date();
  let lastLeadIndex = -1;
  let lastAgentIndex = -1;
  inserted.forEach((message, index) => {
    if (message.rol === "lead") lastLeadIndex = index;
    if (message.rol === "agente_ia") lastAgentIndex = index;
  });
  const lastAgent = lastAgentIndex >= 0 ? inserted[lastAgentIndex] : undefined;
  const automaticFollowup = lastAgent?.meta?.automatic_followup === true;

  if (lastLeadIndex >= 0) {
    conv = await repo.updateConversacion(tx, conversationId, {
      lastLeadMessageAt: recibidoAt ? new Date(Math.max(conv.lastLeadMessageAt?.getTime()??0,Math.min(now.getTime(),recibidoAt.getTime()))) : now,
      followupStep: 0,
      followupDueAt: null,
      followupClaimedAt: null
    });
  }

  const retomada = lastLeadIndex >= 0 ? await retomarDormida(tx, conv) : null;
  if (retomada) conv = retomada;
  else if (lastLeadIndex >= 0 && conv.estado !== "cerrada") {
    await respuestaEntrante(tx, tenantId, conv.leadId, recibidoAt ?? now);
  }

  // El mensaje normal de Sofi abre la ventana. Los mensajes del propio
  // worker llevan metadata y avanzan su paso por una operación atómica
  // separada, por lo que nunca deben reiniciar el reloj desde el paso 1.
  if (
    conv.canal === "whatsapp" &&
    conv.estado === "bot" &&
    conv.tenant.agentEnabled &&
    conv.channelAccountId &&
    conv.providerConversationId &&
    lastAgentIndex > lastLeadIndex &&
    !automaticFollowup
  ) {
    const settings = await repo.findTenantFollowupSettings(tx, tenantId);
    if (settings?.followupEnabled) {
      conv = await repo.updateConversacion(tx, conversationId, {
        followupStep: 1,
        followupDueAt: new Date(now.getTime() + FOLLOWUP_DELAY_MS),
        followupClaimedAt: null
      });
    }
  }
  return { creados: inserted.length, conversation: conversacionPayload(conv) };
}

/**
 * El lead que dejó de contestar queda en Dormida y con un responsable. Si vuelve
 * a escribir antes de que alguien tome el chat, lo retoma Martina.
 */
async function retomarDormida(tx: Tx, conv: NonNullable<ConversationRow>) {
  if (conv.estado !== "esperando_humano" || !conv.tenant.agentEnabled) return null;
  const pendiente = await repo.handoffPendienteDe(tx, conv.id);
  if (pendiente?.motivo !== SIN_RESPUESTA) return null;
  await repo.cerrarHandoff(tx, pendiente.id, "rechazado");
  await tx.$executeRaw`SELECT set_config('app.crm_evento','{"evento":"respuesta_entrante"}',true)`;
  await repo.updateLead(tx, conv.leadId, { estado: "nueva", etapa: "con_agente", clasificacion: null });
  const actual = await repo.updateConversacion(tx, conv.id, { estado: "bot", vendedor: { disconnect: true } });
  const lead = await repo.findLead(tx, conv.leadId);
  if (lead) await emitEvent(tx, "lead.updated", leadPayload(lead));
  return actual;
}

async function requireConversacion(tx: Tx, id: string) {
  const conv = await repo.findConversacion(tx, id);
  if (!conv) throw new ApiError("NOT_FOUND", "El recurso no existe.");
  return conv;
}

type MetaMensaje = { cita_proveedor_id?: unknown; anuncio?: { headline?: string; body?: string }; automatic_followup?: unknown } | null;
/** Suma a qué mensaje responde cada uno, el aviso por el que llegó y si fue un recordatorio automático. */
async function mensajesConOrigen(tx: Tx, conversationId: string, filas: Awaited<ReturnType<typeof repo.ultimosMensajes>>) {
  const citados = filas.map((m) => (m.meta as MetaMensaje)?.cita_proveedor_id).filter((v): v is string => typeof v === "string");
  const origen = citados.length ? await tx.conversationMessage.findMany({
    where: { conversationId, providerMessageId: { in: citados } }, select: { providerMessageId: true, rol: true, contenido: true }
  }) : [];
  return filas.map((m) => {
    const meta = m.meta as MetaMensaje;
    const citado = origen.find((o) => o.providerMessageId === meta?.cita_proveedor_id);
    return {
      ...mensajePayload(m),
      ...(typeof meta?.cita_proveedor_id === "string" && { cita: citado ? { rol: citado.rol, extracto: citado.contenido.slice(0, 300) } : { desconocida: true } }),
      ...(meta?.anuncio && { anuncio: { headline: meta.anuncio.headline ?? null, body: meta.anuncio.body ?? null } }),
      ...(meta?.automatic_followup === true && { automatico: true })
    };
  });
}

// ── Contexto para el modelo ──────────────────────────────────────────────────
export async function contextoDelModelo(tenantId: string, conversationId: string, k: number) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    const conv = await requireConversacion(tx, conversationId);
    const [mensajes, mensajesTotal, mensajesDesdeResumen, lead, ubicaciones, ficha, compartidas, reacciones, correcciones, tenant] = await Promise.all([
      repo.ultimosMensajes(tx, conversationId, k),
      repo.contarMensajes(tx, conversationId),
      repo.contarMensajesDesde(tx, conversationId, conv.resumenAt),
      repo.findLead(tx, conv.leadId),
      repo.propertyCatalog(tx),
      fichaVigente(tx, tenantId, conv.leadId),
      compartidasDelLead(tx, tenantId, conv.leadId, 20),
      reaccionesDelLead(tx, tenantId, conv.leadId, 20),
      ediciones(tx, tenantId, [conv.leadId]),
      tx.tenant.findUnique({ where: { id: tenantId }, select: { nombre: true } })
    ]);
    const visitor=conv.canal==="web" && conv.channelAccountId && conv.providerConversationId && /^[0-9a-f-]{36}$/i.test(conv.providerConversationId)
      ?await tx.martinaVisitante.findFirst({where:{tenantId,cuentaId:conv.channelAccountId,hilo:conv.providerConversationId,venceAt:{gt:new Date()}},select:{contexto:true}}):null;
    const view=visitor?.contexto as {propiedad?:string}|null;
    const current=view?.propiedad?await repo.findPropertyByIdOrSlug(tx,view.propiedad):null;
    return {
      contexto_web:view?{...view,propiedad:current?.estado==="disponible"?current.slug:null,retirada:Boolean(view.propiedad&&!current)}:null,
      conversation: conversacionPayload(conv),
      busquedas: await tx.$queryRaw`SELECT nombre,activa,criterios,principal FROM martina_busquedas WHERE lead_id=${conv.leadId}::uuid ORDER BY creada_at,id LIMIT 50`,
      configuracion_inicial:conv.martinaConfigInicial, version_inicial:conv.martinaVersionInicial,
      respuesta_durable: true,
      inmobiliaria: { nombre: tenant!.nombre },
      resumen: conv.resumen,
      ficha,
      campos_corregidos: Object.keys(ajustes(correcciones)),
      alquileres: await contextoAlquileres(tx, conversationId),
      propiedades_compartidas: compartidas.data,
      reacciones_propiedades: reacciones.data,
      catalogo_propiedades: { tipos: TIPOS_FILTRO, ubicaciones },
      mensajes: await mensajesConOrigen(tx, conversationId, mensajes),
      mensajes_total: mensajesTotal,
      mensajes_desde_resumen: mensajesDesdeResumen,
      lead: { id: lead!.id, nombre: lead!.nombre }
    };
  });
}

// ── Resumen periódico ────────────────────────────────────────────────────────
export async function guardarResumen(
  tenantId: string,
  conversationId: string,
  resumen: Resumen
) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    await requireConversacion(tx, conversationId);
    const conv = await repo.updateConversacion(tx, conversationId, {
      ...perfilAColumnas(resumen),
      resumen: repo.aJson(resumen),
      resumenAt: new Date()
    });
    // La clasificación (potencial/fantasma) vive en el lead, no en la
    // conversación: es la métrica del negocio y también aplica a leads manuales.
    if (resumen.clasificacion === "potencial") {
      await repo.updateLead(tx, conv.leadId, { clasificacion: "potencial" });
    }
    return conversacionPayload(conv);
  });
}

// ── Derivación ───────────────────────────────────────────────────────────────
export async function derivar(
  tenantId: string,
  conversationId: string,
  input: { motivo: string; resumen?: Resumen; operationKey?: string }
) {
  let web=false;
  const { response } = await runWithContext(agentCtx(tenantId), async (tx) => {
    // Serializa dos ejecuciones del mismo turno antes de elegir vendedor.
    if (!(await followups.lock(tx, conversationId))) {
      throw new ApiError("NOT_FOUND", "El recurso no existe.");
    }
    const conv = await requireConversacion(tx, conversationId);
    if (input.operationKey) {
      const previous = await repo.findHandoffByOperationKey(tx, tenantId, input.operationKey);
      if (previous) {
        if (previous.conversationId !== conversationId || previous.motivo !== input.motivo) {
          throw new ApiError("CONFLICT", "La clave de derivación ya se usó con otros datos.");
        }
        const vendedor = await repo.findVendedor(tx, previous.vendedorId);
        const lead = await repo.findLead(tx, conv.leadId);
        return { response: {
          handoff: { id: previous.id, resultado: previous.resultado, asignado_at: previous.asignadoAt,
            vence_at: vencimientoDeDerivacion(previous) },
          vendedor,
          conversation: conversacionPayload(conv),
          lead: { id: conv.leadId, estado: lead!.estado, assigned_to: lead!.assignedTo }
        } };
      }
    }
    if (input.operationKey && conv.estado==="esperando_humano" && !conv.vendedorId) {
      const [pendiente] = await tx.$queryRaw<{motivo:string}[]>`SELECT motivo FROM martina_derivaciones_pendientes
        WHERE conversation_id=${conversationId}::uuid AND operacion=${input.operationKey}`;
      if (pendiente?.motivo===input.motivo) return {response:{en_espera:true,handoff:null,vendedor:null,conversation:conversacionPayload(conv),
        lead:{id:conv.leadId,estado:"nueva",assigned_to:null}}};
    }
    if (conv.estado !== "bot" || !conv.tenant.agentEnabled) {
      throw new ApiError("CONFLICT", "El agente ya no controla esta conversación.");
    }

    await repo.sincronizarVendedores(tx, tenantId);
    web=conv.canal==="web" && Boolean(conv.channelAccountId);
    // Quien ya tenía la consulta la conserva cuando Martina la vuelve a derivar.
    const vendedorId = (await repo.responsableDisponible(tx, tenantId, conv.leadId)) ?? await repo.elegirVendedor(tx, tenantId);
    if (!vendedorId && conv.channelAccountId) {
      await tx.$executeRaw`INSERT INTO martina_derivaciones_pendientes(tenant_id,conversation_id,motivo,operacion)
        VALUES (${tenantId}::uuid,${conversationId}::uuid,${input.motivo},${input.operationKey??null})`;
      const enEspera=await repo.updateConversacion(tx,conversationId,{estado:"esperando_humano",followupDueAt:null,followupStep:0,followupClaimedAt:null,
        ...(input.resumen && {resumen:repo.aJson(input.resumen),resumenAt:new Date()})});
      await tx.lead.updateMany({ where: { id: conv.leadId, tenantId, etapa: "con_agente" }, data: { etapa: "para_contactar" } });
      return {response:{en_espera:true,handoff:null,vendedor:null,conversation:conversacionPayload(enEspera),
        lead:{id:conv.leadId,estado:"nueva",assigned_to:null}}};
    }
    if (!vendedorId) {
      throw new ApiError(
        "CONFLICT",
        "No hay vendedores disponibles para tomar la consulta."
      );
    }

    const asignado = await asignar(tx, {
      tenantId,
      conversationId,
      leadId: conv.leadId,
      vendedorId,
      motivo: input.motivo,
      resumen: input.resumen,
      operationKey: input.operationKey
    });

    return {
      response: {
        handoff: {
          id: asignado.handoff.id,
          resultado: asignado.handoff.resultado,
          asignado_at: asignado.handoff.asignadoAt,
          vence_at: asignado.handoff.venceAt
        },
        vendedor: asignado.vendedor,
        conversation: conversacionPayload(asignado.conversation),
        lead: { id: conv.leadId, estado: asignado.estado, assigned_to: vendedorId }
      },
    };
  });
  if(web)await countEvent(tenantId,"derivacion");
  return response;
}

export async function consultarDerivacionDelTurno(
  tenantId: string,
  conversationId: string,
  operationKey: string
) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    const conv = await requireConversacion(tx, conversationId);
    const handoff = await repo.findHandoffByOperationKey(tx, tenantId, operationKey);
    if (!handoff || handoff.conversationId !== conversationId) {
      throw new ApiError("NOT_FOUND", "El recurso no existe.");
    }
    return {
      handoff: { id: handoff.id, motivo: handoff.motivo,
        resultado: handoff.resultado, asignado_at: handoff.asignadoAt,
        vence_at: vencimientoDeDerivacion(handoff) },
      conversation: conversacionPayload(conv)
    };
  });
}

/**
 * El corazón del handoff, compartido entre la derivación y la reasignación por
 * timeout. Todo pasa en la transacción del caller: elegir, asignar, dejar el
 * brief y encolar el evento de webhook. La notificación de asignación encola
 * el correo para el worker, que verifica el destinatario tras el commit.
 */
async function asignar(
  tx: Tx,
  p: {
    tenantId: string;
    conversationId: string;
    leadId: string;
    vendedorId: string;
    motivo: string;
    operationKey?: string;
    resumen?: Resumen;
    reassignable?: boolean;
    clasificacion?: "potencial" | "fantasma";
  }
) {
  await repo.marcarAsignado(tx, p.vendedorId);

  const ficha = await fichaFuente(tx, p.tenantId, p.leadId);
  const previa = p.resumen ?? (await requireConversacion(tx, p.conversationId)).resumen;
  const resumen = previa || Object.keys(ficha).length ? resumenConFicha(previa, ficha) : undefined;
  const conversation = await repo.updateConversacion(tx, p.conversationId, {
    estado: "esperando_humano",
    vendedor: { connect: { id: p.vendedorId } },
    followupStep: 0,
    followupDueAt: null,
    followupClaimedAt: null,
    ...(resumen
      ? { ...perfilAColumnas(resumen),
          ...(ficha.operacion === null && { intencion: null }),
          ...(ficha.tipo_propiedad === null && { tipoPropiedad: [] }),
          ...(ficha.zonas === null && { zonas: [] }),
          ...(ficha.ciudad === null && { ciudad: null }),
          ...(ficha.presupuesto_min === null && { presupuestoMin: null }),
          ...(ficha.presupuesto_max === null && { presupuestoMax: null }),
          ...(ficha.moneda === null && { moneda: null }),
          ...(ficha.dormitorios_min === null && { dormitoriosMin: null }),
          resumen: repo.aJson(resumen), resumenAt: new Date() }
      : {})
  });

  // La derivación no equivale al primer contacto ni pisa avances de una
  // reasignación. Si dejó de contestar, no es una consulta nueva por contactar.
  await tx.lead.updateMany({ where: { id: p.leadId, tenantId: p.tenantId, etapa: "con_agente" },
    data: p.motivo === SIN_RESPUESTA ? { etapa: "dormida", estado: "en_contacto" } : { etapa: "para_contactar" } });
  await repo.updateLead(tx, p.leadId, {
    assignedTo: p.vendedorId,
    ...(p.clasificacion ? { clasificacion: p.clasificacion } : {})
  });

  const asignadoAt = new Date();
  const { reglas } = await politica(tx,p.tenantId);
  const turno = reglas.asignacion;
  const reassignable = (p.reassignable ?? true) && turno.activa;
  const handoff = await repo.insertHandoff(tx, {
    tenantId: p.tenantId,
    conversationId: p.conversationId,
    vendedorId: p.vendedorId,
    motivo: p.motivo,
    operationKey: p.operationKey,
    reassignable,
    asignadoAt,
    venceAt: reassignable ? sumarMinutosHabiles(asignadoAt, turno.plazo, turno) : null
  });

  const vendedor = await repo.findVendedor(tx, p.vendedorId);
  const lead = await repo.findLead(tx, p.leadId);

  // El brief queda como nota del lead: el vendedor lo encuentra donde ya mira.
  const reacciones = await reaccionesDelLead(tx, p.tenantId, p.leadId, 5, { conversacionId: p.conversationId });
  const efectivo = resumenConFicha(resumen, await fichaVigente(tx, p.tenantId, p.leadId));
  const brief = [Object.keys(efectivo).length ? renderResumen(efectivo) : null,
    resumenDeReacciones(reacciones.data)].filter(Boolean).join("\n\n");
  if (brief) await repo.insertNotaDelAgente(tx, p.tenantId, p.leadId, brief);

  await emitEvent(tx, "lead.assigned", {
    lead_id: p.leadId,
    conversation_id: p.conversationId,
    vendedor_id: p.vendedorId,
    motivo: p.motivo,
    handoff_id: handoff.id
  });

  return { handoff, conversation, vendedor, estado: lead!.estado };
}

/**
 * Último paso del seguimiento: bajo lock confirma que el lead siguió en
 * silencio, lo marca fantasma y lo deriva una única vez. Si momentáneamente no
 * hay vendedor, conserva a Sofi y reintenta: nunca deja el lead varado.
 */
export async function finalizarSeguimientoFantasma(
  tenantId: string,
  conversationId: string,
  claimedAt: Date,
  now = new Date()
) {
  const { result } = await runWithContext(agentCtx(tenantId), async (tx) => {
    if (!(await followups.lock(tx, conversationId))) {
      return { result: { assigned: false, reason: "not_found" } };
    }
    const conv = await repo.findConversacion(tx, conversationId);
    if (
      !conv ||
      conv.estado !== "bot" ||
      conv.followupStep !== 3 ||
      conv.followupClaimedAt?.getTime() !== claimedAt.getTime() ||
      !conv.followupDueAt ||
      conv.followupDueAt > now
    ) {
      return { result: { assigned: false, reason: "cancelled" } };
    }

    await repo.sincronizarVendedores(tx, tenantId);
    const vendedorId = await repo.elegirVendedor(tx, tenantId);
    if (!vendedorId) {
      await followups.retryLater(
        tx,
        conversationId,
        claimedAt,
        new Date(now.getTime() + FOLLOWUP_RETRY_MS)
      );
      return { result: { assigned: false, reason: "no_seller" } };
    }

    const assigned = await asignar(tx, {
      tenantId,
      conversationId,
      leadId: conv.leadId,
      vendedorId,
      motivo: SIN_RESPUESTA,
      reassignable: false,
      clasificacion: "fantasma"
    });
    return {
      result: {
        assigned: true,
        leadId: conv.leadId,
        sellerId: vendedorId,
        handoffId: assigned.handoff.id
      },
    };
  });
  return result;
}

// ── Vendedores ───────────────────────────────────────────────────────────────
export async function listarVendedores(tenantId: string) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    await repo.sincronizarVendedores(tx, tenantId);
    const filas = await repo.listarVendedores(tx, tenantId);
    return filas.map((v) => ({
      id: v.userId,
      nombre: v.user.nombre,
      email: v.user.email,
      activo: v.activo,
      ultimo_asignado_at: v.ultimoAsignadoAt,
      leads_asignados_count: v.leadsAsignadosCount
    }));
  });
}

export async function setDisponibilidad(tenantId: string, userId: string, activo: boolean) {
  return runWithContext(agentCtx(tenantId), async (tx) => {
    await repo.sincronizarVendedores(tx, tenantId);
    const { count } = await repo.setVendedorActivo(tx, tenantId, userId, activo);
    if (count === 0) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    return { id: userId, activo };
  });
}

// ── Timeout de toma ──────────────────────────────────────────────────────────
const REINTENTO_SIN_REEMPLAZO_MS = 5 * 60_000;

async function revisarDerivacion(tx: Tx, tenantId: string, id: string, ahora: Date) {
  const h = await repo.bloquearDerivacionPendiente(tx, id, tenantId, ahora);
  if (!h) return null;
  if (h.tomadoAt) {
    await tx.handoff.update({ where: { id }, data: { resultado: "tomado", tomadoAt: h.tomadoAt } });
    return null;
  }
  if (!h.vigente) {
    await repo.cerrarHandoff(tx, id, "rechazado");
    return null;
  }

  // Fijar también el plazo de los intentos históricos la primera vez que se revisan.
  if (h.venceAt === null) {
    const venceAt = sumarMinutosHabiles(h.asignadoAt, config.HANDOFF_TIMEOUT_MIN);
    await tx.handoff.update({ where: { id }, data: { venceAt } });
    if (venceAt > ahora) return null;
  }

  await repo.sincronizarVendedores(tx, tenantId);
  const previos = await repo.vendedoresPrevios(tx, h.conversationId);
  const excluir = previos.map(p => p.vendedorId);
  const siguiente = await repo.elegirVendedor(tx, tenantId, excluir);
  if (!siguiente) {
    // Si sólo están bloqueados, volver en la próxima pasada sin alertar al admin.
    if (await repo.hayVendedorElegible(tx, tenantId, excluir)) return null;
    const reintentarAt = new Date(ahora.getTime() + REINTENTO_SIN_REEMPLAZO_MS);
    await tx.handoff.update({ where: { id }, data: { reintentarAt } });
    return {
      cambio: { conversation_id: h.conversationId, anterior: h.vendedorId,
        nuevo: null, motivo: "sin_vendedores_disponibles" }
    };
  }

  await repo.cerrarHandoff(tx, id, "timeout_reasignado");
  const asignado = await asignar(tx, {
    tenantId, conversationId: h.conversationId, leadId: h.leadId,
    vendedorId: siguiente, motivo: h.motivo
  });
  return {
    cambio: { conversation_id: h.conversationId, lead_id: h.leadId, anterior: h.vendedorId,
      nuevo: siguiente, vendedor: asignado.vendedor, handoff_id: asignado.handoff.id },
  };
}

/** Reintenta el reparto inicial. Tomar el mismo lock del chat impide asignarlo dos veces. */
export async function repartirSinVendedor(tenantId: string) {
  const ctx = agentCtx(tenantId);
  const pendientes = await runWithContext(ctx, tx=>tx.$queryRaw<{conversation_id:string}[]>`SELECT conversation_id
    FROM martina_derivaciones_pendientes WHERE tenant_id=${tenantId}::uuid AND proximo_intento<=now() ORDER BY proximo_intento LIMIT 50`);
  for(const {conversation_id:id} of pendientes) {
    await runWithContext(ctx,async tx=>{
      if(!await followups.lock(tx,id)) return null;
      const [q]=await tx.$queryRaw<{motivo:string;operacion:string|null}[]>`SELECT motivo,operacion FROM martina_derivaciones_pendientes
        WHERE conversation_id=${id}::uuid AND proximo_intento<=now() FOR UPDATE`;
      if(!q) return null;
      const c=await requireConversacion(tx,id);
      if(c.tenant.estado!=="activo") return null;
      if(c.estado==="esperando_humano" && !c.vendedorId){
        await repo.sincronizarVendedores(tx,tenantId);
        const vendedorId=await repo.elegirVendedor(tx,tenantId);
        if(!vendedorId){
          await tx.$executeRaw`UPDATE martina_derivaciones_pendientes SET proximo_intento=now()+interval '1 minute' WHERE conversation_id=${id}::uuid`;
          return null;
        }
        await asignar(tx,{tenantId,conversationId:id,leadId:c.leadId,vendedorId,motivo:q.motivo,operationKey:q.operacion??undefined});
        await tx.$executeRaw`DELETE FROM martina_derivaciones_pendientes WHERE conversation_id=${id}::uuid`;
        return;
      }
      await tx.$executeRaw`DELETE FROM martina_derivaciones_pendientes WHERE conversation_id=${id}::uuid`;
      return null;
    });
  }
}

/** El endpoint y el worker reservan y confirman cada intento por separado. */
export async function procesarVencidos(tenantId: string) {
  const ctx = agentCtx(tenantId);
  const ahora = new Date();
  const pendientes = await runWithContext(ctx, tx => repo.handoffsPendientes(tx, tenantId, ahora));
  const reasignados = [];
  let primerError: unknown;
  for (const { id } of pendientes) {
    try {
      const revision = await runWithContext(ctx, tx => revisarDerivacion(tx, tenantId, id, new Date()));
      if (revision) {
        reasignados.push(revision.cambio);
      }
    } catch (error) {
      // Una fila fallida se conserva para la próxima pasada. Las demás avanzan.
      primerError ??= error;
    }
  }
  if (primerError) throw primerError;
  return { revisados: pendientes.length, reasignados };
}

// ── Panel (sesión de vendedor/admin) ─────────────────────────────────────────
export async function listarConversaciones(
  auth: AccessClaims,
  f: { leadId?: string; estado?: string; page: number; limit: number }
) {
  return runWithContext(sessionCtx(auth), async (tx) => {
    const where = {
      ...(f.leadId ? { leadId: f.leadId } : {}),
      ...(f.estado ? { estado: f.estado as "bot" } : {})
    };
    const [filas, total] = await Promise.all([
      tx.conversation.findMany({
        where,
        select: repo.CONVERSATION_SELECT,
        orderBy: { updatedAt: "desc" },
        skip: (f.page - 1) * f.limit,
        take: f.limit
      }),
      tx.conversation.count({ where })
    ]);
    return {
      data: filas.map(conversacionPayload),
      meta: { page: f.page, limit: f.limit, total }
    };
  });
}

export async function mensajesDeConversacion(
  auth: AccessClaims,
  conversationId: string,
  after?: bigint
) {
  return runWithContext(sessionCtx(auth), async (tx) => {
    await requireConversacion(tx, conversationId);
    const filas = await repo.listarMensajes(tx, conversationId, after);
    return { data: filas.map(mensajePayload) };
  });
}

/** Un archivo del chat, si quien lo pide puede ver el mensaje. */
export async function archivoDelChat(auth: AccessClaims, id: string) {
  const [archivo] = await runWithContext(sessionCtx(auth), (tx) => tx.$queryRaw<{ mime: string; name: string; storage_key: string }[]>`
    SELECT mime, name, storage_key FROM conversation_files WHERE id = ${id}::uuid`);
  if (!archivo) throw new ApiError("NOT_FOUND", "El recurso no existe.");
  return archivo;
}

/** El vendedor asignado o un admin toma el chat: el bot queda mudo y se frena el timeout. */
export async function tomarConversacion(auth: AccessClaims, conversationId: string, asignacionId?: string | null) {
  return runWithContext(sessionCtx(auth), async (tx) => {
    await followups.lock(tx, conversationId);
    const conv = await requireConversacion(tx, conversationId);
    if (conv.estado === "cerrada") {
      throw new ApiError("CONFLICT", "La conversación ya está cerrada.");
    }

    if (asignacionId !== undefined && asignacionId !== (conv.handoffs[0]?.id ?? null))
      throw new ApiError("CONFLICT", "Cambió la asignación del chat.");
    if (conv.channelAccountId && conv.vendedorId !== auth.userId && auth.rol !== "admin")
      throw new ApiError("FORBIDDEN", "Solo el vendedor asignado puede tomar este chat.");
    if (conv.channelAccountId && atiendeOtro(conv, auth.userId))
      throw new ApiError("CONFLICT", "Otra persona del equipo ya está atendiendo este chat.");
    await takeLeadInTx(tx, auth, conv.leadId);

    // El lead puede haber sido tomado antes que este chat (por ejemplo, desde
    // el CRM). La auditoría de esa primera toma no se sobrescribe, pero tomar
    // la conversación igualmente debe silenciar al bot.
    const pending = await repo.handoffPendienteDe(tx, conversationId);
    if (pending) await repo.cerrarHandoff(tx, pending.id, "tomado");

    const updated = await repo.updateConversacion(tx, conversationId, {
      estado: "humano",
      vendedor: { connect: { id: auth.userId } }
    });
    return conversacionPayload(updated);
  });
}

/** Devolver el chat al bot (se atendió por otro lado, o fue un falso positivo). */
export async function liberarConversacion(auth: AccessClaims, conversationId: string) {
  return runWithContext(sessionCtx(auth), async (tx) => {
    await followups.lock(tx, conversationId);
    const actual = await requireConversacion(tx, conversationId);
    const lead = await tx.lead.findUnique({ where: { id: actual.leadId }, select: { estado: true, assignedTo: true } });
    if (!lead || (auth.rol === "agente" && lead.assignedTo !== auth.userId))
      throw new ApiError("NOT_FOUND", "El recurso no existe.");
    if (actual.estado === "cerrada" || ["ganada", "perdida"].includes(lead.estado))
      throw new ApiError("CONFLICT", "La consulta ya está cerrada.");
    if (actual.channelAccountId && actual.vendedorId)
      throw new ApiError("CONFLICT", "La atención asignada continúa hasta el cierre.");
    const conv = await repo.updateConversacion(tx, conversationId, { estado: "bot" });
    return conversacionPayload(conv);
  });
}
