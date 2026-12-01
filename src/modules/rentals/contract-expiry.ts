import { Prisma } from "@prisma/client";
import { config } from "../../config.js";
import type { Tx } from "../../lib/prisma.js";

export function todayLocal() {
  return new Date(Date.now() + config.TZ_OFFSET_HORAS * 3_600_000).toISOString().slice(0, 10);
}

export function expiresWithin(day: string, days: number) {
  return Prisma.sql`c.status = 'vigente' AND c.end_date BETWEEN ${day}::date AND ${day}::date + ${days}::int`;
}

interface ContractPage {
  total: number;
  hasta: string;
  contratos: { id: string; propiedad: string; vencimiento: string }[];
}

export async function expiringContracts(tx: Tx, tenantId: string, days: number, page: number, limit: number) {
  const desde = todayLocal();
  // Un solo snapshot para el total y la página, incluso si la página está vacía.
  const [result] = await tx.$queryRaw<ContractPage[]>`
    WITH matches AS (
      SELECT c.id, p.titulo AS propiedad, c.end_date AS vencimiento
      FROM rental_contracts c JOIN properties p ON p.id = c.property_id AND p.tenant_id = c.tenant_id
      WHERE c.tenant_id = ${tenantId}::uuid AND c.deleted_at IS NULL AND ${expiresWithin(desde, days)}
    ), page AS (
      SELECT * FROM matches ORDER BY vencimiento, id LIMIT ${limit} OFFSET ${(page - 1) * limit}
    )
    SELECT (SELECT count(*)::int FROM matches) AS total,
      to_char(${desde}::date + ${days}::int, 'YYYY-MM-DD') AS hasta,
      coalesce(jsonb_agg(to_jsonb(page) ORDER BY vencimiento, id), '[]'::jsonb) AS contratos FROM page`;
  return { desde, hasta: result!.hasta, pagina: page, limite: limit, total: result!.total, contratos: result!.contratos };
}
