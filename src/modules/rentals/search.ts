import { Prisma } from "@prisma/client";

/**
 * Búsqueda de Alquileres: texto libre sobre `text` (nombres, propiedad,
 * dirección…) o, si escriben 7 dígitos o más, DNI o CUIT de alguna de las
 * personas (`people`, expresiones que devuelven un person_id). El DNI se
 * compara solo con dígitos, así que "30.123.456" y "30123456" encuentran lo mismo.
 */
export function searchFilter(q: string, text: Prisma.Sql, people: Prisma.Sql[]) {
  const like = Prisma.sql`${text} ILIKE ${"%" + q + "%"}`;
  const digits = q.replace(/\D/g, "");
  if (digits.length < 7) return like;
  return Prisma.sql`(${like} OR EXISTS (SELECT FROM fic_profiles fp WHERE fp.person_id IN (${Prisma.join(people)})
    AND (regexp_replace(coalesce(fp.dni, ''), '\\D', '', 'g') = ${digits} OR regexp_replace(coalesce(fp.cuit, ''), '\\D', '', 'g') = ${digits})))`;
}
