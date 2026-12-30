import type { Tx } from "../../lib/prisma.js";
import { Prisma } from "@prisma/client";

/** Incorpora al reparto los vendedores activos que todavía no tienen fila. */
export async function syncActiveSellers(tx: Tx, tenantId: string) {
  const users = await tx.user.findMany({
    where: { tenantId, rol: "agente", estado: "activo", deletedAt: null, vendedorAgente: null },
    select: { id: true },
    orderBy: { id: "asc" }
  });
  if (users.length === 0) return;
  await tx.vendedorAgente.createMany({
    data: users.map((user) => ({ userId: user.id, tenantId })),
    skipDuplicates: true
  });
}

function eligibleSellers(tenantId: string, exclude: string[]) {
  return Prisma.sql`from vendedores_agente va
    join users u on u.id = va.user_id and u.tenant_id = va.tenant_id
    where va.tenant_id = ${tenantId}::uuid and va.activo
      and u.rol = 'agente' and u.estado = 'activo' and u.deleted_at is null
      and va.user_id <> all(${exclude}::uuid[])`;
}

/** Distingue un reparto agotado de candidatos bloqueados en otra transacción. */
export async function hasEligibleSeller(tx: Tx, tenantId: string, exclude: string[]) {
  const [row] = await tx.$queryRaw<[{ disponible: boolean }]>`
    select exists(select 1 ${eligibleSellers(tenantId, exclude)}) as disponible
  `;
  return row.disponible;
}

/**
 * Elige al vendedor disponible que hace más tiempo no recibe una consulta. El
 * join con users evita asignar a una cuenta inactiva aunque su fila histórica
 * de vendedores_agente siga marcada activa.
 */
export async function chooseSeller(
  tx: Tx,
  tenantId: string,
  exclude: string[] = []
): Promise<string | null> {
  const rows = await tx.$queryRaw<{ user_id: string }[]>`
    select va.user_id
    ${eligibleSellers(tenantId, exclude)}
    order by va.ultimo_asignado_at asc nulls first,
             va.leads_asignados_count asc,
             random()
    limit 1
    for update of va skip locked
  `;
  return rows[0]?.user_id ?? null;
}

/**
 * Una inmobiliaria sin vendedores activos la atiende su administrador. Si hay
 * vendedores y ninguno está disponible, la derivación espera: no pasa al admin.
 */
export async function chooseAdmin(tx: Tx, tenantId: string, exclude: string[] = []): Promise<string | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    select u.id from users u
    where u.tenant_id = ${tenantId}::uuid and u.rol = 'admin' and u.estado = 'activo' and u.deleted_at is null
      and u.id <> all(${exclude}::uuid[])
      and not exists (select from users v where v.tenant_id = u.tenant_id and v.rol = 'agente'
        and v.estado = 'activo' and v.deleted_at is null)
    order by (select max(h.asignado_at) from handoffs h where h.vendedor_id = u.id) asc nulls first, u.created_at, u.id
    limit 1
  `;
  return rows[0]?.id ?? null;
}

/** El administrador que atiende sin vendedores no participa del reparto: no tiene fila. */
export function markAssigned(tx: Tx, userId: string) {
  return tx.vendedorAgente.updateMany({
    where: { userId },
    data: { ultimoAsignadoAt: new Date(), leadsAsignadosCount: { increment: 1 } }
  });
}
