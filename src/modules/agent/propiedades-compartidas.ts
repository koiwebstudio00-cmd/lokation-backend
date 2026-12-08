import { config } from "../../config.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { findTenantSitio } from "./repo.js";

export function baseSitio(tenant: { configSitio: unknown } | null): string {
  const sitio = (tenant?.configSitio as { url_publica?: string } | null)?.url_publica;
  return (sitio ?? config.SITIO_PUBLICO_URL).replace(/\/+$/, "");
}

/** Reconoce los enlaces que efectivamente aparecen en el texto saliente. */
export async function propiedadesEnMensaje(tenantId: string, content: string) {
  const enlaces = content.match(/https?:\/\/[^\s<>"'()[\]]+/gi) ?? [];
  if (!enlaces.length) return [];
  return runWithContext({ rol: "agent", tenantId }, async tx => {
    const base = baseSitio(await findTenantSitio(tx, tenantId));
    if (!URL.canParse(base)) return [];
    const sitio = new URL(base);
    const prefijo = sitio.pathname.replace(/\/+$/, "") + "/propiedades/";
    const slugs = new Set<string>();
    for (const enlace of enlaces) {
      if (!URL.canParse(enlace)) continue;
      const url = new URL(enlace);
      if (url.origin !== sitio.origin || url.username || url.password || !url.pathname.startsWith(prefijo)) continue;
      const slug = url.pathname.slice(prefijo.length).replace(/[.,;:!]+$/, "").replace(/\/$/, "");
      if (/^[a-z0-9-]+$/.test(slug)) slugs.add(slug);
    }
    return slugs.size ? tx.property.findMany({
      where: { tenantId, slug: { in: [...slugs] } }, select: { id: true, slug: true, titulo: true }
    }) : [];
  });
}

export async function compartidasDelLead(tx: Tx, tenantId: string, leadId: string, limite: number, cursor?: string) {
  const [mensaje, propiedad] = cursor?.split(":") ?? [];
  const filas = await tx.leadPropiedadCompartida.findMany({
    where: { tenantId, leadId, ...(mensaje ? { OR: [
      { mensajeId: { lt: BigInt(mensaje) } }, { mensajeId: BigInt(mensaje), propiedadId: { gt: propiedad } }
    ] } : {}) },
    orderBy: [{ mensajeId: "desc" }, { propiedadId: "asc" }], take: limite + 1,
    select: { mensajeId: true, propiedadId: true, titulo: true, slug: true,
      mensaje: { select: { createdAt: true, conversationId: true } } }
  });
  const data = filas.slice(0, limite).map(f => ({ propiedad_id: f.propiedadId, titulo: f.titulo, slug: f.slug,
    mensaje_id: String(f.mensajeId), conversacion_id: f.mensaje.conversationId, fecha: f.mensaje.createdAt }));
  const ultima = data.at(-1);
  return { data, siguiente: filas.length > limite && ultima ? `${ultima.mensaje_id}:${ultima.propiedad_id}` : null };
}
