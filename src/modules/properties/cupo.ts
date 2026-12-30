// Límite de propiedades del plan de la inmobiliaria. Toda alta de propiedades hecha por una persona pasa por
// `reservarCupo`: Propiedades, la administración y el asistente de alquileres.
import { ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";

export interface Cupo {
  usadas: number;
  /** `null`: sin límite. */
  limite: number | null;
}

/** Cuántas propiedades tiene cargadas la inmobiliaria y cuántas puede tener. */
export async function cupoPropiedades(tx: Tx): Promise<Cupo> {
  const [cupo] = await tx.$queryRaw<Cupo[]>`SELECT usadas, limite FROM property_quota()`;
  if (!cupo) throw new ApiError("FORBIDDEN", "Esta acción requiere una inmobiliaria.");
  return cupo;
}

/**
 * Corta con 422 LIMIT_EXCEEDED si no queda lugar para otra propiedad. Va dentro
 * de la transacción del alta: el bloqueo serializa las altas de la inmobiliaria
 * para que dos simultáneas no ocupen el último lugar.
 */
export async function reservarCupo(tx: Tx, tenantId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`property_limit:${tenantId}`}, 0))::text`;
  const { usadas, limite } = await cupoPropiedades(tx);
  if (limite === null || usadas < limite) return;
  throw new ApiError(
    "LIMIT_EXCEEDED",
    `La inmobiliaria llegó al límite de ${limite} propiedades. Para cargar otra, eliminá una que ya no uses o pedí que amplíen el límite.`
  );
}
