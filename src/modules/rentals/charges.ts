import { withActivity } from "./activity.js";
import { currentPeriod, commissionProposal, termsAt, termsOrder } from "./terms.js";
import { normalizeMethod, recordBatch, voidBatch } from "./payments.js";
import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithRentalContext } from "./management-context.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import type { AccessClaims } from "../../lib/tokens.js";

export const rentalChargeRoutes = Router();
rentalChargeRoutes.use("/rental-contracts", requireAuth, requireRole("admin", "agente"));
rentalChargeRoutes.use("/rental-charges", requireAuth, requireRole("admin", "agente"));
rentalChargeRoutes.use("/rental-payments", requireAuth, requireRole("admin", "agente"));

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value, "Fecha inválida.");
const money = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/)
  .refine((value) => Number(value) > 0, "El importe debe ser positivo.");
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const paymentSchema = z.object({
  idempotency_key: uuid,
  payer_person_id: uuid.optional(),
  amount: money,
  paid_at: date,
  method: z.string().trim().min(1).max(80),
  reference: z.string().trim().max(160).optional(),
  note: z.string().trim().max(1000).optional()
}).strict();
const voidSchema = z.object({ reason: z.string().trim().min(5).max(1000) }).strict();

function context(auth: AccessClaims) {
  if (!auth.tenantId) throw new ApiError("FORBIDDEN", "Se requiere una inmobiliaria.");
  return { tenantId: auth.tenantId, userId: auth.userId, rol: auth.rol };
}
function summary<T extends { amount: Prisma.Decimal; payments: { amount: Prisma.Decimal; voidedAt: Date | null }[] }>(charge: T) {
  const paid = charge.payments.reduce((sum, payment) => payment.voidedAt ? sum : sum.plus(payment.amount), new Prisma.Decimal(0));
  return { ...charge, paid: paid.toFixed(2), balance: charge.amount.minus(paid).toFixed(2) };
}

function chargeDueDate(first: Date, contract: { dueDay: number; startDate: Date }) {
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const due = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(contract.dueDay, lastDay)));
  return due < contract.startDate ? contract.startDate : due;
}

rentalChargeRoutes.get("/rental-contracts/:id/charges", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const page = z.coerce.number().int().min(1).parse(req.query.page ?? 1);
  const result = await runWithRentalContext(context(req.auth!), async (tx) => {
    const contract = await tx.rentalContract.findUnique({ where: { id }, select: { id: true } });
    if (!contract) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    const [charges, total, terms] = await Promise.all([
      tx.rentalCharge.findMany({ where: { contractId: id }, include: { payments: { orderBy: { createdAt: "desc" } } },
        orderBy: { period: "desc" }, skip: (page - 1) * 24, take: 24 }),
      tx.rentalCharge.count({ where: { contractId: id } }),
      tx.rentalTerms.findMany({ where: { contractId: id }, orderBy: [...termsOrder] })
    ]);
    return { data: charges.map(charge => { const item = summary(charge); return { ...item, commissionProposal: commissionProposal(termsAt(terms, charge.period), charge, new Prisma.Decimal(item.paid)) }; }), meta: { page, limit: 24, total } };
  });
  res.json(result);
});

rentalChargeRoutes.post("/rental-contracts/:id/charges", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const input = z.object({ period, concept: z.string().trim().min(1).max(80).optional(), amount: money.optional() }).strict().parse(req.body);
  const requestedPeriod = input.period;
  if (!!input.concept !== !!input.amount || input.concept?.toLowerCase() === "alquiler") throw new ApiError("VALIDATION_ERROR", "Ingresá concepto e importe del cargo extra.");
  if (input.concept?.toLowerCase() === "expensas") throw new ApiError("VALIDATION_ERROR", "Cargá las expensas desde Expensas del edificio.");
  const concept = input.concept ?? "alquiler";
  const auth = req.auth!;
  const result = await runWithRentalContext(context(auth), async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM rental_contracts WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked.length) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    const contract = await tx.rentalContract.findUniqueOrThrow({ where: { id } });
    if (contract.status !== "vigente") throw new ApiError("CONFLICT", "Solo se pueden generar cargos de contratos vigentes.");
    const first = new Date(`${requestedPeriod}-01T00:00:00Z`);
    const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0));
    if (first > contract.endDate || last < contract.startDate) {
      throw new ApiError("VALIDATION_ERROR", "El período queda fuera de la vigencia del contrato.");
    }
    const existing = await tx.rentalCharge.findUnique({ where: {
      contractId_period_concept: { contractId: id, period: first, concept }
    } });
    if (existing && input.amount && !existing.amount.equals(input.amount)) throw new ApiError("CONFLICT", "Ya existe este concepto con otro importe.");
    if (existing) return { charge: existing, created: false };
    if (!input.amount) {
      const [{ estado }] = await tx.$queryRaw<[{ estado: string }]>`SELECT rental_contract_month(${id}::uuid, ${first.toISOString().slice(0, 10)}::date) AS estado`;
      if (estado === "ajuste_pendiente") throw new ApiError("CONFLICT", "Primero confirmá el ajuste del alquiler. El mes sale con el importe nuevo.");
      if (estado === "fuera") throw new ApiError("VALIDATION_ERROR", "Ese mes ya está cubierto por el anterior.");
      return { charge: await tx.rentalCharge.findUniqueOrThrow({ where: { contractId_period_concept: { contractId: id, period: first, concept } } }), created: true };
    }
    const dueDate = chargeDueDate(first, contract);
    const charge = await tx.rentalCharge.create({ data: {
      tenantId: auth.tenantId!, contractId: id, createdById: auth.userId,
      period: first, dueDate, amount: input.amount, currency: contract.currency,
      concept
    } });
    return { charge, created: true };
  });
  res.status(result.created ? 201 : 200).json(result);
});

// El consorcio informa cada liquidación por período. Los conceptos históricos
// escritos desde Extras se reconocen también cuando usan otras mayúsculas.
rentalChargeRoutes.get("/rental-contracts/:id/building-expenses", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const data = await runWithRentalContext(context(req.auth!), async (tx) => {
    const contract = await tx.rentalContract.findUnique({ where: { id }, select: { id: true } });
    if (!contract) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    return tx.$queryRaw<{ period: string; amount: string; locked: boolean }[]>`
      SELECT ch.period::text, ch.amount::text,
        (EXISTS (SELECT FROM rental_payments p WHERE p.charge_id = ch.id)
          OR count(*) OVER (PARTITION BY ch.period) > 1) AS locked
      FROM rental_charges ch WHERE ch.contract_id = ${id}::uuid AND lower(trim(ch.concept)) = 'expensas'
        AND ch.period >= ${currentPeriod().toISOString().slice(0, 10)}::date ORDER BY ch.period`;
  });
  res.json({ data });
});

rentalChargeRoutes.post("/rental-contracts/:id/building-expenses", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const input = z.object({ period, amount: money, expected_amount: money.nullable() }).strict().parse(req.body);
  const auth = req.auth!;
  const result = await runWithRentalContext(context(auth), async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM rental_contracts WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked.length) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    const contract = await tx.rentalContract.findUniqueOrThrow({ where: { id } });
    if (contract.status !== "vigente") throw new ApiError("CONFLICT", "El contrato debe estar vigente.");
    const first = new Date(input.period + "-01T00:00:00Z");
    if (first < currentPeriod() || input.period < contract.startDate.toISOString().slice(0, 7) || first > contract.endDate)
      throw new ApiError("VALIDATION_ERROR", "Elegí un mes vigente del contrato a partir del mes actual.");
    const matches = await tx.$queryRaw<{ id: string; amount: Prisma.Decimal }[]>`
      SELECT id, amount FROM rental_charges WHERE contract_id = ${id}::uuid AND period = ${input.period + "-01"}::date AND lower(trim(concept)) = 'expensas'`;
    if (matches.length > 1) throw new ApiError("CONFLICT", "Hay varias expensas históricas para este período. Revisá los cargos en Pagos.");
    const previous = matches[0];
    if (previous?.amount.equals(input.amount)) return { created: false };
    if (previous ? !input.expected_amount || !previous.amount.equals(input.expected_amount) : input.expected_amount !== null)
      throw new ApiError("CONFLICT", "El importe cambió. Actualizá la ficha para revisarlo.");
    if (previous && await tx.rentalPayment.count({ where: { chargeId: previous.id } }))
      throw new ApiError("CONFLICT", "Estas expensas ya tienen cobros registrados.");
    await withActivity(tx, { table: "rental_charges", action: previous ? "cargo.editado" : "cargo.generado",
      summary: `${previous ? "Actualizó" : "Cargó"} las expensas del edificio de ${input.period}` });
    if (previous) {
      await tx.rentalCharge.update({ where: { id: previous.id }, data: { amount: input.amount } });
    } else {
      await tx.rentalCharge.create({ data: { tenantId: auth.tenantId!, contractId: id, createdById: auth.userId,
        concept: "Expensas", period: first, dueDate: chargeDueDate(first, contract),
        amount: input.amount, currency: contract.currency } });
    }
    return { created: !previous };
  });
  res.status(result.created ? 201 : 200).json(result);
});

// Formularios anteriores: un cobro sobre un cargo. Queda como un lote de un
// solo período (B-5) y el medio en texto libre se lleva a la lista (B-10).
rentalChargeRoutes.post("/rental-charges/:id/payments", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = paymentSchema.parse(req.body);
  const auth = req.auth!;
  const method = normalizeMethod(body.method);
  const reference = method === "otro" && body.method.trim().toLowerCase() !== "otro"
    ? [body.method.trim(), body.reference].filter(Boolean).join(" · ").slice(0, 160) : body.reference;
  const result = await runWithRentalContext(context(auth), async (tx) => {
    const charge = await tx.rentalCharge.findUnique({ where: { id }, select: { contractId: true } });
    if (!charge) throw new ApiError("NOT_FOUND", "El cargo no existe.");
    const { batch, created } = await recordBatch(tx, auth, charge.contractId, {
      charge_ids: [id], amount: body.amount, paid_at: body.paid_at, method, payer_person_id: body.payer_person_id,
      reference, note: body.note, idempotency_key: body.idempotency_key });
    const payment = await tx.rentalPayment.findFirstOrThrow({ where: { batchId: batch.id } });
    return { payment, created };
  });
  res.status(result.created ? 201 : 200).json(result);
});

// Revertir un cobro revierte su lote completo (B-5).
rentalChargeRoutes.post("/rental-payments/:id/void", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { reason } = voidSchema.parse(req.body);
  const auth = req.auth!;
  const payment = await runWithRentalContext(context(auth), async (tx) => {
    const existing = await tx.rentalPayment.findUnique({ where: { id }, select: { batchId: true } });
    if (!existing) throw new ApiError("NOT_FOUND", "El cobro no existe.");
    await voidBatch(tx, auth, existing.batchId, reason);
    return tx.rentalPayment.findUniqueOrThrow({ where: { id } });
  });
  res.json({ payment });
});
