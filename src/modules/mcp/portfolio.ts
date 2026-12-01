import { Prisma } from "@prisma/client";
import { z } from "zod/v4";
import type { Tx } from "../../lib/prisma.js";
import { notFound } from "../../lib/errors.js";
import { ESTADOS_PROPIEDAD, TIPOS_ALTA } from "../../lib/property-opciones.js";
import { defineTool, pagination } from "./catalog.js";
import { parseFilters } from "../analytics/filters.js";
import { overviewLeads } from "../analytics/repo.js";
import { rentalIndicators } from "../rentals/summary.js";
import { rentalDay } from "../rentals/billing.worker.js";

const propertySelect = {
  id: true,
  titulo: true,
  tipo: true,
  estado: true,
  operacion: true,
  precio: true,
  moneda: true,
};
export async function version(tx: Tx, table: "properties" | "rental_contracts", id: string, lock = false) {
  const [row] = await tx.$queryRaw<
    { version: string }[]
  >`SELECT xmin::text AS version FROM ${Prisma.raw(table)}
    WHERE id = ${id}::uuid ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  if (!row) throw notFound();
  return row.version;
}
export const extraReads = [
  defineTool(
    "resumen_inmobiliaria",
    "resumen:leer",
    "Resumen comercial del período y estado actual de alquileres. Por defecto usa el mes en curso.",
    z
      .strictObject({
        desde: z.iso.date().optional(),
        hasta: z.iso.date().optional(),
        zona_horaria: z.string().default("America/Argentina/Tucuman"),
      })
      .refine((a) => !!a.desde === !!a.hasta, "Indicá ambas fechas o ninguna."),
    async (tx, grant, a) => {
      const filters = parseFilters({ from: a.desde, to: a.hasta, timezone: a.zona_horaria }, "month-to-date");
      const day = rentalDay();
      const leads = await overviewLeads(tx, filters);
      const disponibles = await tx.property.count({
        where: { tenantId: grant.actor.tenantId, estado: "disponible" },
      });
      const r = await rentalIndicators(tx, day, Prisma.sql`p.tenant_id = ${grant.actor.tenantId}::uuid`);
      return {
        comercial: {
          desde: filters.from,
          hasta: filters.to,
          zona_horaria: filters.timezone,
          consultas: leads.leadsCreated,
        },
        inventario: { fecha_corte: day, disponibles },
        alquileres: {
          fecha_corte: day,
          contratos_vigentes: r.contracts.vigentes,
          unidades_administradas: r.occupancy.managed,
          unidades_ocupadas: r.occupancy.rented,
          mes_de_cobro: day.slice(0, 7),
          cobros: r.collected.map((c) => ({ moneda: c.currency, cobrado: c.paid, esperado: c.expected })),
          pendientes: r.receivable.map((c) => ({
            moneda: c.currency,
            saldo: c.balance,
            cargos_vencidos: c.overdue,
          })),
        },
      };
    },
  ),
  defineTool(
    "buscar_propiedades",
    "propiedades:leer",
    "Buscá fichas administrativas por título, dirección, estado, tipo u operación.",
    z.strictObject({
      texto: z.string().trim().min(1).max(160).optional(),
      estado: z.enum(ESTADOS_PROPIEDAD).optional(),
      tipo: z.enum(TIPOS_ALTA).optional(),
      operacion: z.enum(["venta", "alquiler", "ambos"]).optional(),
      ...pagination,
    }),
    async (tx, grant, a) => {
      const where: Prisma.PropertyWhereInput = {
        tenantId: grant.actor.tenantId,
        estado: a.estado,
        tipo: a.tipo,
        operacion: a.operacion,
        OR: a.texto
          ? [
              { titulo: { contains: a.texto, mode: "insensitive" } },
              { direccion: { contains: a.texto, mode: "insensitive" } },
            ]
          : undefined,
      };
      const total = await tx.property.count({ where });
      const rows = await tx.property.findMany({
        where,
        select: propertySelect,
        orderBy: [{ titulo: "asc" }, { id: "asc" }],
        skip: (a.pagina - 1) * a.limite,
        take: a.limite,
      });
      return {
        total,
        pagina: a.pagina,
        propiedades: rows.map((p) => ({ ...p, precio: p.precio.toString() })),
      };
    },
  ),
  defineTool(
    "ver_propiedad",
    "propiedades:leer",
    "Consultá una ficha por ID. Incluye la versión para editar un borrador.",
    z.strictObject({ id: z.uuid() }),
    async (tx, grant, a) => {
      const p = await tx.property.findFirst({
        where: { id: a.id, tenantId: grant.actor.tenantId },
        select: propertySelect,
      });
      if (!p) throw notFound();
      return { ...p, precio: p.precio.toString(), version: await version(tx, "properties", p.id) };
    },
  ),
  defineTool(
    "buscar_contratos",
    "alquileres:leer",
    "Resolvé el ID de un contrato por título o dirección del inmueble. Pedí aclaración si hay varias coincidencias.",
    z.strictObject({ texto: z.string().trim().min(1).max(160), ...pagination }),
    async (tx, grant, a) => {
      const where: Prisma.RentalContractWhereInput = {
        tenantId: grant.actor.tenantId,
        deletedAt: null,
        property: {
          OR: [
            { titulo: { contains: a.texto, mode: "insensitive" } },
            { direccion: { contains: a.texto, mode: "insensitive" } },
          ],
        },
      };
      const total = await tx.rentalContract.count({ where });
      const rows = await tx.rentalContract.findMany({
        where,
        select: { id: true, status: true, endDate: true, property: { select: { titulo: true } } },
        orderBy: [{ endDate: "asc" }, { id: "asc" }],
        skip: (a.pagina - 1) * a.limite,
        take: a.limite,
      });
      return {
        total,
        contratos: rows.map((c) => ({
          id: c.id,
          propiedad: c.property.titulo,
          estado: c.status,
          vence: c.endDate.toISOString().slice(0, 10),
        })),
      };
    },
  ),
  defineTool(
    "consultar_saldo",
    "alquileres:leer",
    "Consultá saldo total por moneda, cargos paginados y vencimiento de un contrato.",
    z.strictObject({ contrato_id: z.uuid(), ...pagination }),
    async (tx, grant, a) => {
      const c = await tx.rentalContract.findFirst({
        where: { id: a.contrato_id, tenantId: grant.actor.tenantId, deletedAt: null },
        select: { id: true, status: true, endDate: true, currency: true },
      });
      if (!c) throw notFound();
      const cargos = await tx.$queryRaw<
        Record<string, unknown>[]
      >`SELECT id, currency::text AS moneda, to_char(period,'YYYY-MM') AS periodo,
        to_char(due_date,'YYYY-MM-DD') AS vencimiento, amount::text AS importe, balance::text AS saldo FROM rental_charge_balances
        WHERE contract_id=${c.id}::uuid ORDER BY period,due_date,id LIMIT ${a.limite} OFFSET ${(a.pagina - 1) * a.limite}`;
      const totals = await tx.$queryRaw<
        { moneda: string; saldo: string; cargos: number }[]
      >`SELECT currency::text AS moneda,
        sum(balance)::text AS saldo,count(*)::int AS cargos FROM rental_charge_balances WHERE contract_id=${c.id}::uuid GROUP BY currency ORDER BY currency`;
      return {
        id: c.id,
        estado: c.status,
        version: await version(tx, "rental_contracts", c.id),
        vencimiento: c.endDate.toISOString().slice(0, 10),
        pagina: a.pagina,
        total: totals.reduce((sum, x) => sum + x.cargos, 0),
        saldos: totals.length ? totals : [{ moneda: c.currency, saldo: "0.00", cargos: 0 }],
        cargos,
      };
    },
  ),
];
