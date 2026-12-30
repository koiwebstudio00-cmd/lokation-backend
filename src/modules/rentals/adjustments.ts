import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { withActivity } from "./activity.js";
import { rentalDay } from "./billing.worker.js";
import { leerIndices, proponer, sumarMeses } from "./indices.js";
import { runWithRentalContext } from "./management-context.js";

/**
 * Ajustes del alquiler. El importe se calcula con el índice pactado y lo confirma
 * una persona; hasta entonces ese mes no se emite. Al confirmar salen los meses
 * que estaban esperando.
 */
export const rentalAdjustmentRoutes = Router();
rentalAdjustmentRoutes.use("/rental-adjustments", requireAuth, requireRole("admin", "agente"));

const uuid = z.string().uuid();
export const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const money = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).refine((v) => Number(v) > 0, "Ingresá un importe mayor que cero.");
const primero = (v: string) => new Date(`${v}-01T00:00:00Z`);
const etiqueta = (d: Date) => `${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;

/** Registra el ajuste, corrige los meses ya emitidos sin liquidar y emite los que esperaban. */
export async function aplicarAjuste(tx: Tx, auth: AccessClaims, id: string, body: { effective_period: string; amount: string; reason: string }) {
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM rental_contracts WHERE id = ${id}::uuid FOR UPDATE`;
  if (!locked.length) throw new ApiError("NOT_FOUND", "El contrato no existe.");
  const contract = await tx.rentalContract.findUniqueOrThrow({ where: { id } });
  if (contract.status !== "vigente") throw new ApiError("CONFLICT", "Sólo se ajusta un contrato vigente.");
  const desde = primero(body.effective_period), hoy = rentalDay(), mes = primero(hoy.slice(0, 7));
  const [{ next }] = await tx.$queryRaw<[{ next: Date | null }]>`SELECT rental_next_adjustment(${id}::uuid, greatest(${desde.toISOString().slice(0, 10)}::date, ${mes.toISOString().slice(0, 10)}::date)) AS next`;
  // Un mes pasado solo se acepta si es el ajuste que quedó sin confirmar.
  if (desde < mes && next?.getTime() !== desde.getTime()) throw new ApiError("CONFLICT", "Elegí el mes actual o uno posterior.");
  if (desde > contract.endDate || sumarMeses(desde, 1) <= contract.startDate) throw new ApiError("VALIDATION_ERROR", "El período queda fuera del contrato.");
  const last = await tx.rentalAdjustment.findFirst({ where: { contractId: id }, orderBy: { effectivePeriod: "desc" }, select: { effectivePeriod: true } });
  if (last && desde <= last.effectivePeriod) throw new ApiError("CONFLICT", `Ya hay un ajuste desde ${etiqueta(last.effectivePeriod)}. Elegí un mes posterior.`);
  const emitidos = await tx.rentalCharge.findMany({ where: { contractId: id, concept: "alquiler", period: { gte: desde } }, orderBy: { period: "asc" },
    include: { payments: { where: { voidedAt: null }, select: { amount: true } }, settlements: { where: { status: { not: "cancelada" } }, select: { id: true } } } });
  for (const cargo of emitidos) {
    if (cargo.settlements.length) throw new ApiError("CONFLICT", `El mes ${etiqueta(cargo.period)} ya se liquidó al propietario. Elegí un mes posterior.`);
    const pagado = cargo.payments.reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
    if (pagado.greaterThan(body.amount)) throw new ApiError("CONFLICT", `En ${etiqueta(cargo.period)} ya se cobró más que ese importe.`);
  }
  await withActivity(tx, { table: "rental_adjustments", action: "ajuste.registrado",
    summary: `Actualizó el alquiler desde ${etiqueta(desde)}`, reason: body.reason });
  const adjustment = await tx.rentalAdjustment.create({ data: { tenantId: auth.tenantId!, contractId: id, createdById: auth.userId,
    effectivePeriod: desde, amount: body.amount, reason: body.reason } });
  if (emitidos.length) await tx.$queryRaw`SELECT rental_reprice(${id}::uuid, ${desde.toISOString().slice(0, 10)}::date)`;
  const [{ issued }] = await tx.$queryRaw<[{ issued: number }]>`SELECT rental_contract_charges(${id}::uuid, ${hoy}::date) AS issued`;
  return { adjustment, issued, repriced: emitidos.length };
}

type Fila = {
  id: string; property: string; address: string | null; tenant: string | null; currency: string; period: Date;
  method: string; frequency: number; fixed: Prisma.Decimal | null; rent: Prisma.Decimal; since: Date;
};
/** Ajustes sin confirmar hasta el mes que viene, con el importe calculado. */
export async function ajustesPendientes(tx: Tx, contractId?: string) {
  const hoy = rentalDay(), mes = primero(hoy.slice(0, 7)), hasta = sumarMeses(mes, 1);
  const filas = await tx.$queryRaw<Fila[]>`
    SELECT c.id, p.titulo AS property, p.direccion AS address, t.nombre AS tenant, c.currency::text, x.period,
      r.adjustment_method AS method, r.frequency_months AS frequency, r.fixed_percent AS fixed,
      coalesce(a.amount, c.monthly_rent) AS rent, coalesce(a.effective_period, c.start_date) AS since
    FROM rental_contracts c JOIN properties p ON p.id = c.property_id LEFT JOIN rental_people t ON t.id = c.tenant_person_id
    CROSS JOIN LATERAL (SELECT rental_next_adjustment(c.id, ${hasta.toISOString().slice(0, 10)}::date) AS period) x
    JOIN LATERAL (SELECT * FROM rental_terms WHERE contract_id = c.id AND effective_period <= ${hasta.toISOString().slice(0, 10)}::date
      ORDER BY effective_period DESC, created_at DESC, id DESC LIMIT 1) r ON true
    LEFT JOIN LATERAL (SELECT amount, effective_period FROM rental_adjustments WHERE contract_id = c.id ORDER BY effective_period DESC LIMIT 1) a ON true
    WHERE c.status = 'vigente' AND c.deleted_at IS NULL AND x.period <= ${hasta.toISOString().slice(0, 10)}::date
      AND (${contractId ?? null}::uuid IS NULL OR c.id = ${contractId ?? null}::uuid)
    ORDER BY x.period, p.titulo, c.id LIMIT 300`;
  if (!filas.length) return [];
  const indices = await leerIndices(tx);
  return filas.map((f) => ({
    contractId: f.id, property: f.property, address: f.address, tenant: f.tenant, currency: f.currency, period: f.period,
    method: f.method, frequency: f.frequency, rent: new Prisma.Decimal(f.rent).toFixed(2), since: f.since,
    // El mes ya empezó y no se emitió: está frenando el cobro.
    blocking: f.period <= mes,
    ...proponer(new Prisma.Decimal(f.rent), { method: f.method, frequency: f.frequency, fixedPercent: f.fixed }, f.period, indices)
  }));
}

rentalAdjustmentRoutes.get("/rental-adjustments", async (req, res) => {
  res.json({ data: await runWithRentalContext(req.auth!, (tx) => ajustesPendientes(tx)) });
});

const confirmSchema = z.object({ items: z.array(z.object({ contract_id: uuid, period, amount: money, note: z.string().trim().max(300).optional() }).strict()).min(1).max(100) }).strict();
rentalAdjustmentRoutes.post("/rental-adjustments/confirm", async (req, res) => {
  const { items } = confirmSchema.parse(req.body);
  const auth = req.auth!;
  // Cada contrato se guarda por separado: un problema en uno no frena a los demás.
  const results = [];
  for (const item of items) {
    try {
      const { issued } = await runWithRentalContext(auth, async (tx) => {
        const [pendiente] = await ajustesPendientes(tx, item.contract_id);
        if (!pendiente || pendiente.period.toISOString().slice(0, 7) !== item.period) throw new ApiError("CONFLICT", "Este ajuste ya cambió. Actualizá la página.");
        const usada = pendiente.proposals.find((p) => Number(p.amount) === Number(item.amount));
        const reason = [usada ? `${usada.label}: ${usada.detail} (${Number(usada.percent).toLocaleString("es-AR")} %)` : "Importe acordado", item.note].filter(Boolean).join(". ");
        return aplicarAjuste(tx, auth, item.contract_id, { effective_period: item.period, amount: item.amount, reason: reason.slice(0, 500) });
      });
      results.push({ contract_id: item.contract_id, ok: true, issued });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      results.push({ contract_id: item.contract_id, ok: false, error: error.message });
    }
  }
  res.json({ results });
});
