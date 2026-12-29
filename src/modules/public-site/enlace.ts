import { config } from "../../config.js";
import { baseSitio } from "../agent/propiedades-compartidas.js";
import { redact } from "./privacy.js";

interface Sitio {
  configSitio: unknown;
  sitePublished: boolean;
  slug: string;
  webPrivacy: string;
}

interface Ficha {
  slug: string;
  titulo: string;
  tipo: string;
  estado: string;
  administrationOnly: boolean;
  webRef: string;
  webLocation: string | null;
}

export const sitioSelect = { configSitio: true, sitePublished: true, slug: true, webPrivacy: true } as const;

/**
 * Dirección de la ficha en la web de la inmobiliaria, o null si hoy no la puede
 * abrir un visitante. Usa el mismo slug que el catálogo: con la ubicación
 * restringida va la referencia, porque el slug común delata la dirección.
 */
export function enlacePublico(sitio: Sitio | null, p: Ficha): string | null {
  const base = baseSitio(sitio);
  if (!sitio || !base || p.administrationOnly) return null;
  // La web de Cubiko solo abre las disponibles. Una web propia decide qué
  // muestra, pero nunca recibe borradores ni privadas.
  const gestionada = base === `${config.WEB_PUBLICA_URL.replace(/\/$/, "")}/s/${sitio.slug}`;
  if (gestionada ? p.estado !== "disponible" : ["borrador", "privado"].includes(p.estado)) return null;
  const { slug, titulo, tipo, webRef, webLocation } = p;
  return `${base}/propiedades/${redact({ slug, titulo, tipo, webRef, webLocation }, sitio.webPrivacy).slug}`;
}
