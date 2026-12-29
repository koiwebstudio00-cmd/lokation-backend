import { config } from "../../config.js";

/** Web de una inmobiliaria: su subdominio si `WEB_PUBLICA_URL` es `https://*.dominio`; si no, `/s/<slug>`. */
export function webDe(slug: string) {
  const raiz = config.WEB_PUBLICA_URL.replace(/\/+$/, "");
  return raiz.includes("://*.") ? raiz.replace("*", slug) : `${raiz}/s/${slug}`;
}

/** Si el enlace lleva a la web de alguna inmobiliaria de Cubiko. */
export function esWebDeCubiko(url: URL) {
  const ejemplo = new URL(webDe("x"));
  return ejemplo.pathname === "/"
    ? url.host.endsWith(ejemplo.host.slice(1))
    : url.origin === ejemplo.origin && url.pathname.startsWith(ejemplo.pathname.slice(0, -1));
}

/** Nombres que usa la plataforma en su dominio. Una inmobiliaria no puede tomarlos. */
export const RESERVADOS = new Set(["www", "app", "panel", "admin", "superadmin", "api", "agente", "martina", "web", "cubiko", "portal",
  "mail", "correo", "smtp", "imap", "pop", "webmail", "autodiscover", "autoconfig", "ftp", "ns1", "ns2", "cdn", "media", "static", "assets",
  "docs", "ayuda", "soporte", "status", "blog", "dev", "staging", "test"]);
