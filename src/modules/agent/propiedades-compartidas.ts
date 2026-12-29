import {byPublicSlug,redact} from "../public-site/privacy.js";
import { Prisma } from "@prisma/client";
import { config } from "../../config.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { findTenantSitio } from "./repo.js";

export function baseSitio(tenant: { configSitio: unknown;sitePublished?:boolean;slug?:string } | null): string {
  const sitio = (tenant?.configSitio as { url_publica?: string } | null)?.url_publica;
  const mode=(tenant?.configSitio as {website_mode?:string}|null)?.website_mode;
  if(tenant?.slug && mode!=="custom" && (mode==="managed" || (tenant.sitePublished&&!sitio)))
    return tenant.sitePublished?config.WEB_PUBLICA_URL.replace(/\/$/,"")+"/s/"+tenant.slug:"";
  return (sitio ?? config.SITIO_PUBLICO_URL).replace(/\/+$/, "");
}

export function slugDelEnlace(enlace: string, sitio: URL) {
  if (!URL.canParse(enlace)) return null;
  const url = new URL(enlace);
  const prefijo = sitio.pathname.replace(/\/+$/, "") + "/propiedades/";
  if (url.origin !== sitio.origin || url.username || url.password || !url.pathname.startsWith(prefijo)) return null;
  const slug = url.pathname.slice(prefijo.length).replace(/[.,;:!]+$/, "").replace(/\/$/, "");
  return /^[a-z0-9-]+$/.test(slug) ? slug : null;
}

// Evita publicar un enlace de otra inmobiliaria o de una ficha retirada entre la búsqueda y el envío.
export function managedLinksValid(content:string,verified:{slug:string}[],siteSlug:string){
  const root=new URL(config.WEB_PUBLICA_URL);
  const path=root.pathname.replace(/\/+$/,"")+"/s/";
  for(const link of content.match(/https?:\/\/[^\s<>"'()[\]]+/gi)??[]){
    if(!URL.canParse(link))continue;
    const url=new URL(link);
    if(url.origin!==root.origin||!url.pathname.startsWith(path)||!url.pathname.includes("/propiedades/"))continue;
    const slug=slugDelEnlace(link,new URL(path+siteSlug,root));
    if(!slug||!verified.some(p=>p.slug===slug))return false;
  }
  return true;
}

/** Reconoce los enlaces que efectivamente aparecen en el texto saliente. */
export async function propiedadesEnMensaje(tenantId: string, content: string) {
  const enlaces = content.match(/https?:\/\/[^\s<>"'()[\]]+/gi) ?? [];
  if (!enlaces.length) return [];
  return runWithContext({ rol: "agent", tenantId }, async tx => {
    const tenant=await findTenantSitio(tx,tenantId);
    if(!tenant)return [];
    const base = baseSitio(tenant);
    if (!URL.canParse(base)) return [];
    const sitio = new URL(base);
    const slugs = new Set(enlaces.map(enlace => slugDelEnlace(enlace, sitio)).filter(slug => slug !== null));
    if (!slugs.size) return [];
    const propiedades = await tx.property.findMany({
      where:{tenantId,administrationOnly:false,...(tenant.sitePublished&&(tenant.configSitio as {website_mode?:string}|null)?.website_mode!=="custom"?{estado:"disponible" as const}:{}),OR:[...slugs].map(s=>byPublicSlug(s,tenant.webPrivacy))},
      select:{id:true,slug:true,titulo:true,tipo:true,webRef:true,webLocation:true}
    });
    const porSlug = new Map(propiedades.map(row => {
      const {slug,titulo,id}=redact(row,tenant.webPrivacy);
      return [slug,{slug,titulo,id}];
    }));
    // Si el mensaje contiene un enlace de catálogo sin identificar, desconocemos
    // la numeración comercial completa. El título sigue sirviendo de referencia.
    return [...slugs].flatMap((slug, i) => {
      const propiedad = porSlug.get(slug);
      return propiedad ? [{ ...propiedad, orden: propiedades.length === slugs.size ? i + 1 : null }] : [];
    });
  });
}

export async function compartidasDelLead(tx: Tx, tenantId: string, leadId: string, limite: number, cursor?: string) {
  const [mensaje, propiedad] = cursor?.split(":") ?? [];
  const filas = await tx.leadPropiedadCompartida.findMany({
    where: { tenantId, leadId },
    ...(mensaje && propiedad ? { cursor: { mensajeId_propiedadId: { mensajeId: BigInt(mensaje), propiedadId: propiedad } }, skip: 1 } : {}),
    orderBy: [{ mensajeId: "desc" }, { orden: { sort: "asc", nulls: "last" } }, { propiedadId: "asc" }],
    take: limite + 1,
    select: { mensajeId: true, propiedadId: true, titulo: true, slug: true, orden: true,
      mensaje: { select: { createdAt: true, conversationId: true } } }
  });
  const pagina = filas.slice(0, limite);
  const decisiones = pagina.length ? await tx.$queryRaw<{ conversacion_id: string; propiedad_id: string; tipo: string }[]>`
    SELECT DISTINCT ON (conversacion_id, propiedad_id) conversacion_id, propiedad_id, tipo
    FROM lead_propiedad_reacciones
    WHERE tenant_id = ${tenantId}::uuid AND lead_id = ${leadId}::uuid
      AND propiedad_id IN (${Prisma.join(pagina.map(f => Prisma.sql`${f.propiedadId}::uuid`))})
      AND tipo IN ('descarte','reconsideracion')
    ORDER BY conversacion_id, propiedad_id, mensaje_id DESC` : [];
  const descartadas = new Set(decisiones.filter(d => d.tipo === "descarte").map(d => `${d.conversacion_id}:${d.propiedad_id}`));
  const data = pagina.map(f => ({ propiedad_id: f.propiedadId, titulo: f.titulo, slug: f.slug, orden_en_mensaje: f.orden,
    descartada: descartadas.has(`${f.mensaje.conversationId}:${f.propiedadId}`),
    mensaje_id: String(f.mensajeId), conversacion_id: f.mensaje.conversationId, fecha: f.mensaje.createdAt }));
  const ultima = data.at(-1);
  return { data, siguiente: filas.length > limite && ultima ? `${ultima.mensaje_id}:${ultima.propiedad_id}` : null };
}
