import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithRentalContext } from "./management-context.js";

/**
 * Personas y propiedades que ya están cargadas. El vendedor solo compara contra
 * las suyas: son las únicas que puede usar en un contrato.
 */
export const rentalMatchRoutes = Router();
rentalMatchRoutes.use("/rental-matches", requireAuth, requireRole("admin", "agente"));

const digitos = (v?: string | null) => (v ?? "").replace(/\D/g, "");
export const plano = (v: string) => v.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** DNI sin puntos ni ceros adelante. Si solo hay CUIT de una persona, el DNI sale de ahí. */
export function documento(dni?: string | null, cuit?: string | null) {
  const d = digitos(dni).replace(/^0+/, "");
  if (d.length >= 6 && d.length <= 8) return d;
  const c = digitos(cuit) || (d.length === 11 ? d : "");
  return c.length === 11 && c.startsWith("2") ? c.slice(2, 10).replace(/^0+/, "") : "";
}
/** Número argentino sin 54, 9, 0 ni 15: los últimos 10 dígitos que identifican la línea. */
export function telefono(v?: string | null) {
  let d = digitos(v).replace(/^00/, "").replace(/^54/, "").replace(/^9(?=\d{10})/, "").replace(/^0/, "");
  if (d.length === 12) d = d.replace(/^(\d{2,4})15(\d{6,8})$/, "$1$2");
  return d.length === 10 ? d : "";
}
/** «Pérez, Juan Carlos» y «Juan Pérez» se parecen; «Juan Gómez» no. */
export function mismoNombre(a: string, b: string) {
  const [corto, largo] = [plano(a), plano(b)].map((s) => s.split(" ").filter((t) => t.length > 1)).sort((x, y) => x.length - y.length) as [string[], string[]];
  return corto.length >= 2 && corto.every((t) => largo.includes(t));
}
const EQUIVALENTES: [RegExp, string][] = [
  [/\b(avenida|avda|av)\b/g, "av"], [/\b(nro|numero|num|n)\b(?= \d)/g, ""], [/\b(calle|pasaje|pje|pasje)\b/g, ""],
  [/\b(departamento|depto|dpto|dto|dep|unidad|uf)\b/g, "u"], [/\bpiso\b/g, "p"], [/\b(general|gral)\b/g, "gral"], [/\bplanta baja\b/g, "pb"],
  [/(\d+)(ro|do|to|vo|mo|er|o)\b/g, "$1"]
];
/** Dirección comparable: calle y número por un lado, la dirección entera por el otro. */
export function direccion(v: string) {
  let s = plano(v.replace(/[º°ª]/g, " ").split(/,\s*(?:san miguel de|yerba buena|tucum|tafi|provincia)/i)[0]!);
  for (const [de, a] of EQUIVALENTES) s = s.replace(de, a);
  s = s.replace(/\s+/g, " ").trim();
  const m = /^(.*?[a-z].*?) (\d{1,6})\b/.exec(s);
  // «2 B», «p 2 u b» y «2b» son la misma unidad.
  const resto = (m ? s.slice(m[0].length) : "").replace(/\b[pu]\b/g, "").replace(/\s+/g, "");
  return { calle: m ? `${m[1]} ${m[2]}` : s, completa: m ? `${m[1]} ${m[2]}|${resto}` : s };
}

type Persona = { id: string; nombre: string; roles: string[]; telefono: string | null; email: string | null; dni: string | null; cuit: string | null; propia: boolean };
type Buscada = { nombre?: string | null; dni?: string | null; cuit?: string | null; telefono?: string | null };
/** `reason` dice por qué coincide. Con «documento» es la misma persona; con el resto, puede serlo. */
export async function buscarPersonas(tx: Tx, auth: AccessClaims, q: Buscada) {
  const doc = documento(q.dni, q.cuit), cuit = digitos(q.cuit).length === 11 ? digitos(q.cuit) : "", tel = telefono(q.telefono);
  const palabra = plano(q.nombre ?? "").split(" ").sort((a, b) => b.length - a.length)[0] ?? "";
  if (!doc && !cuit && !tel && palabra.length < 3) return [];
  const dni = Prisma.sql`ltrim(regexp_replace(coalesce(f.dni, ''), '\\D', '', 'g'), '0')`, tax = Prisma.sql`regexp_replace(coalesce(f.cuit, ''), '\\D', '', 'g')`;
  const filas = await tx.$queryRaw<Persona[]>`
    SELECT p.id, p.nombre, p.roles::text[] AS roles, p.telefono, p.email, f.dni, f.cuit, (p.xmin = pg_current_xact_id()::xid) AS propia
    FROM rental_people p LEFT JOIN fic_profiles f ON f.person_id = p.id
    WHERE p.tenant_id = ${auth.tenantId}::uuid AND p.deleted_at IS NULL AND (${auth.rol} = 'admin' OR p.created_by_id = ${auth.userId}::uuid)
      AND ((${doc} <> '' AND (${dni} = ${doc} OR (${tax} LIKE '2%' AND ltrim(substr(${tax}, 3, 8), '0') = ${doc})))
        OR (${cuit} <> '' AND ${tax} = ${cuit})
        OR (${tel} <> '' AND right(regexp_replace(coalesce(p.telefono, ''), '\\D', '', 'g'), 6) = ${tel.slice(-6)})
        OR (length(${palabra}) >= 3 AND public.unaccent(lower(p.nombre)) LIKE ${`%${palabra}%`}))
    ORDER BY p.created_at LIMIT 200`;
  const orden = { documento: 0, telefono: 1, nombre: 2 };
  return filas.flatMap((p) => {
    const suyo = documento(p.dni, p.cuit);
    const reason = (doc && suyo === doc) || (cuit && digitos(p.cuit) === cuit) ? "documento" as const
      // Con documentos distintos no es la misma persona, aunque compartan nombre o teléfono.
      : doc && suyo ? null
      : tel && telefono(p.telefono) === tel ? "telefono" as const
      : q.nombre && mismoNombre(q.nombre, p.nombre) ? "nombre" as const : null;
    return reason ? [{ id: p.id, nombre: p.nombre, roles: p.roles, dni: p.dni, cuit: p.cuit, telefono: p.telefono, email: p.email, reason, propia: p.propia }] : [];
  }).sort((a, b) => orden[a.reason] - orden[b.reason]).slice(0, 5);
}

/** `exact`: misma dirección completa. Si no, misma calle y número en otra unidad. `contrato`: el alquiler vigente, si tiene. */
export async function buscarPropiedades(tx: Tx, auth: AccessClaims, texto: string, ciudad?: string | null) {
  const buscada = direccion(texto);
  const numero = /(\d{1,6})$/.exec(buscada.calle)?.[1];
  if (!numero) return [];
  const filas = await tx.$queryRaw<{ id: string; titulo: string; direccion: string; ciudad: string | null; zona: string | null; tipo: string; administrationOnly: boolean; portada: string | null; elegible: boolean; ocupada: boolean;
    contrato: { id: string; inicio: string; fin: string; alquiler: string; moneda: string; inquilino: string | null } | null }[]>`
    SELECT p.id, p.titulo, p.direccion, p.ciudad, p.zona, p.tipo::text, p.administration_only AS "administrationOnly", (p.managed OR p.operacion::text IN ('alquiler', 'ambos')) AS elegible,
      (SELECT i.url FROM property_images i WHERE i.property_id = p.id ORDER BY i.es_portada DESC, i.orden, i.id LIMIT 1) AS portada, c.contrato IS NOT NULL AS ocupada, c.contrato
    FROM properties p LEFT JOIN LATERAL (SELECT json_build_object('id', k.id, 'inicio', k.start_date, 'fin', k.end_date, 'alquiler', k.monthly_rent::text, 'moneda', k.currency, 'inquilino', t.nombre) AS contrato
      FROM rental_contracts k LEFT JOIN rental_people t ON t.id = k.tenant_person_id WHERE k.property_id = p.id AND k.status = 'vigente' LIMIT 1) c ON true
    WHERE p.tenant_id = ${auth.tenantId}::uuid AND (${auth.rol} = 'admin' OR p.user_id = ${auth.userId}::uuid)
      AND p.direccion LIKE ${`%${numero}%`} ORDER BY p.created_at LIMIT 200`;
  const lugar = plano(ciudad ?? "");
  return filas.flatMap((p) => {
    const suya = direccion(p.direccion);
    if (suya.calle !== buscada.calle || (lugar && p.ciudad && plano(p.ciudad) !== lugar)) return [];
    return [{ ...p, exact: suya.completa === buscada.completa }];
  }).sort((a, b) => Number(b.exact) - Number(a.exact)).slice(0, 5);
}

const texto = z.string().trim().max(300).optional();
const buscar = z.object({
  personas: z.array(z.object({ nombre: texto, dni: texto, cuit: texto, telefono: texto }).strict()).max(20).default([]),
  direccion: texto, ciudad: texto
}).strict();
// Con POST los documentos no quedan en la dirección ni en los registros del servidor.
rentalMatchRoutes.post("/rental-matches", async (req, res) => {
  const q = buscar.parse(req.body);
  const auth = req.auth!;
  const data = await runWithRentalContext(auth, async (tx) => {
    const personas = [];
    for (const p of q.personas) personas.push((await buscarPersonas(tx, auth, p)).map(({ propia: _, ...m }) => m));
    return { personas, propiedades: q.direccion ? await buscarPropiedades(tx, auth, q.direccion, q.ciudad) : [] };
  });
  res.json(data);
});
