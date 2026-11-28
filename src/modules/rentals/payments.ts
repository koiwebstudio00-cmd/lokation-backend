import express, { Router } from "express";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";
import { deleteRentalPdf, detectPrivateFile, readRentalPdf, savePrivateFile } from "../../lib/rental-documents-storage.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { withActivity } from "./activity.js";
import { rentalDay } from "./billing.worker.js";
import { runWithRentalContext } from "./management-context.js";

/**
 * Cobros, comprobantes y listados de pagos (plan de Alquileres, Etapa 3).
 * - B-5: un cobro es un lote que se aplica a uno o más cargos, de los más
 *   viejos a los más nuevos. Revertir revierte el lote completo.
 * - B-6: comprobante (imagen o PDF, hasta 10 MB) por cobro y comprobante o
 *   factura por pago al propietario.
 * - B-7: listado de pagos recibidos y de pagos a propietarios.
 * - B-10: medio de pago de una lista cerrada.
 */
export const rentalPaymentRoutes = Router();
rentalPaymentRoutes.use(
  ["/rental-payments", "/rental-payment-batches", "/rental-payment-attachments", "/rental-settlements", "/rental-contracts/:id/payments"],
  requireAuth, requireRole("admin", "agente"),
);

export const PAYMENT_METHODS = ["transferencia", "efectivo", "deposito", "cheque", "mercado_pago", "otro"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const methodLabels: Record<PaymentMethod, string> = {
  transferencia: "Transferencia", efectivo: "Efectivo", deposito: "Depósito", cheque: "Cheque", mercado_pago: "Mercado Pago", otro: "Otro",
};

/** Texto libre de medio (formularios anteriores) → medio de la lista. Igual que rental_payment_method() en SQL. */
export function normalizeMethod(raw: string): PaymentMethod {
  const v = raw.normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();
  if ((PAYMENT_METHODS as readonly string[]).includes(v)) return v as PaymentMethod;
  if (/^(transf|transferencia|cbu|cvu)/.test(v)) return "transferencia";
  if (/^(efectivo|cash)/.test(v)) return "efectivo";
  if (/^dep/.test(v)) return "deposito";
  if (/^(cheque|echeq)/.test(v)) return "cheque";
  if (/^(mercado ?pago|mp$)/.test(v)) return "mercado_pago";
  return "otro";
}

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, "Fecha inválida.");
const money = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "Ingresá un importe con hasta dos decimales.")
  .refine((v) => new Prisma.Decimal(v).greaterThan(0), "El importe debe ser mayor que cero.");
export const batchSchema = z.object({
  charge_ids: z.array(uuid).min(1, "Elegí al menos un período.").max(60),
  amount: money,
  paid_at: day,
  method: z.enum(PAYMENT_METHODS),
  payer_person_id: uuid.optional(),
  reference: z.string().trim().max(160).optional(),
  note: z.string().trim().max(1000).optional(),
  idempotency_key: uuid,
}).strict();
const voidSchema = z.object({ reason: z.string().trim().min(5, "Contá el motivo en al menos 5 caracteres.").max(1000) }).strict();

const monthLabel = (date: Date) => `${String(date.getUTCMonth() + 1).padStart(2, "0")}/${date.getUTCFullYear()}`;
const formatMoney = (currency: string, amount: Prisma.Decimal) =>
  `${currency} ${new Intl.NumberFormat("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount.toNumber())}`;

/** Registra un cobro sobre uno o más cargos del contrato, de los más viejos a los más nuevos. */
export async function recordBatch(tx: Tx, auth: AccessClaims, contractId: string, input: z.infer<typeof batchSchema>) {
  const existing = await tx.rentalPaymentBatch.findUnique({ where: { tenantId_idempotencyKey: { tenantId: auth.tenantId!, idempotencyKey: input.idempotency_key } } });
  if (existing) {
    const charges = (await tx.rentalPayment.findMany({ where: { batchId: existing.id }, select: { chargeId: true } })).map((p) => p.chargeId).sort();
    const same = existing.contractId === contractId && existing.amount.equals(input.amount) && existing.paidAt.toISOString().slice(0, 10) === input.paid_at
      && existing.method === input.method && charges.join() === [...new Set(input.charge_ids)].sort().join()
      && (!input.payer_person_id || existing.payerPersonId === input.payer_person_id);
    if (!same) throw new ApiError("CONFLICT", "La clave de operación ya se usó con otros datos.");
    return { batch: existing, created: false };
  }
  const locked = await tx.$queryRaw<{ id: string; status: string; tenant_person_id: string; currency: string; deleted_at: Date | null }[]>`
    SELECT id, status::text, tenant_person_id, currency::text, deleted_at FROM rental_contracts WHERE id = ${contractId}::uuid FOR UPDATE`;
  const contract = locked[0];
  if (!contract) throw new ApiError("NOT_FOUND", "El contrato no existe.");
  if (contract.status === "borrador" || contract.deleted_at) throw new ApiError("CONFLICT", "Activá el contrato antes de registrar cobros.");
  const ids = [...new Set(input.charge_ids)];
  for (const id of [...ids].sort()) await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))::text`;
  const charges = await tx.$queryRaw<{ id: string; period: Date; due_date: Date; balance: Prisma.Decimal; concept: string }[]>`
    SELECT id, period, due_date, balance, concept FROM rental_charge_balances
    WHERE id = ANY(${ids}::uuid[]) AND contract_id = ${contractId}::uuid ORDER BY period, due_date, id`;
  if (charges.length !== ids.length) throw new ApiError("NOT_FOUND", "Algún período no pertenece al contrato.");
  if (charges.some((c) => new Prisma.Decimal(c.balance).lte(0))) throw new ApiError("CONFLICT", "Algún período ya está pagado.");
  const total = charges.reduce((sum, c) => sum.plus(c.balance), new Prisma.Decimal(0));
  const amount = new Prisma.Decimal(input.amount);
  if (amount.greaterThan(total)) throw new ApiError("CONFLICT", `El cobro supera el saldo de los períodos elegidos (${formatMoney(contract.currency, total)}).`);
  if (input.payer_person_id && input.payer_person_id !== contract.tenant_person_id && !await tx.rentalPerson.findUnique({
    where: { id: input.payer_person_id, ...(auth.rol === "agente" ? { createdById: auth.userId } : {}) }, select: { id: true },
  })) throw new ApiError("NOT_FOUND", "La persona que pagó no está disponible.");
  const [usual] = await tx.$queryRaw<{ person_id: string }[]>`SELECT person_id FROM rental_contract_payers(${contractId}::uuid) WHERE ended_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`;
  const payer = input.payer_person_id ?? usual?.person_id ?? contract.tenant_person_id;

  // Aplicación a los más viejos primero.
  let rest = amount;
  const applied: { chargeId: string; amount: Prisma.Decimal; period: Date }[] = [];
  for (const charge of charges) {
    if (rest.lte(0)) break;
    const part = Prisma.Decimal.min(rest, charge.balance);
    applied.push({ chargeId: charge.id, amount: part, period: charge.period });
    rest = rest.minus(part);
  }
  const periods = [...new Set(applied.map((a) => monthLabel(a.period)))];
  await withActivity(tx, { table: "rental_payment_batches", action: "cobro.registrado",
    summary: `Registró un cobro de ${formatMoney(contract.currency, amount)} por ${methodLabels[input.method].toLowerCase()} (${periods.join(" y ")})` });
  const batch = await tx.rentalPaymentBatch.create({ data: {
    tenantId: auth.tenantId!, contractId, createdById: auth.userId, idempotencyKey: input.idempotency_key,
    amount, currency: contract.currency as "ARS" | "USD", paidAt: new Date(`${input.paid_at}T00:00:00Z`), method: input.method,
    payerPersonId: payer, reference: input.reference || null, note: input.note || null,
  } });
  for (const part of applied) {
    await tx.rentalPayment.create({ data: {
      tenantId: auth.tenantId!, chargeId: part.chargeId, createdById: auth.userId, batchId: batch.id,
      payerPersonId: payer, idempotencyKey: randomUUID(), amount: part.amount, paidAt: batch.paidAt,
      method: input.method, reference: input.reference || null, note: input.note || null,
    } });
  }
  return { batch, created: true };
}

/** Revierte el lote completo: todos los cargos vuelven a tener su saldo. */
export async function voidBatch(tx: Tx, auth: AccessClaims, batchId: string, reason: string) {
  const found = await tx.rentalPaymentBatch.findUnique({ where: { id: batchId }, select: { voidedAt: true } });
  if (!found) throw new ApiError("NOT_FOUND", "El cobro no existe.");
  if (found.voidedAt) throw new ApiError("CONFLICT", "El cobro ya fue revertido.");
  // FOR UPDATE solo ve lotes vigentes (política de reverso): si otro lo revirtió recién, no aparece.
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM rental_payment_batches WHERE id = ${batchId}::uuid FOR UPDATE`;
  if (!rows.length) throw new ApiError("CONFLICT", "El cobro ya fue revertido.");
  const batch = await tx.rentalPaymentBatch.findUniqueOrThrow({ where: { id: batchId } });
  if (batch.voidedAt) throw new ApiError("CONFLICT", "El cobro ya fue revertido.");
  const payments = await tx.rentalPayment.findMany({ where: { batchId, voidedAt: null }, select: { id: true, chargeId: true } });
  const settled = await tx.rentalSettlement.findFirst({ where: { chargeId: { in: payments.map((p) => p.chargeId) }, status: { not: "cancelada" } }, select: { id: true } });
  if (settled) throw new ApiError("CONFLICT", "Cancelá la liquidación preparada antes de revertir el cobro. Una liquidación pagada no admite reversión.");
  await withActivity(tx, { table: "rental_payment_batches", action: "cobro.revertido",
    summary: `Revirtió un cobro de ${formatMoney(batch.currency, batch.amount)}`, reason });
  const now = new Date();
  await tx.rentalPaymentBatch.updateMany({ where: { id: batchId, voidedAt: null }, data: { voidedAt: now, voidReason: reason, voidedById: auth.userId } });
  await tx.rentalPayment.updateMany({ where: { batchId, voidedAt: null }, data: { voidedAt: now, voidReason: reason, voidedById: auth.userId } });
  return tx.rentalPaymentBatch.findUniqueOrThrow({ where: { id: batchId } });
}

function context(auth: AccessClaims) {
  if (!auth.tenantId) throw new ApiError("FORBIDDEN", "Se requiere una inmobiliaria.");
  return { tenantId: auth.tenantId, userId: auth.userId, rol: auth.rol };
}

rentalPaymentRoutes.post("/rental-contracts/:id/payments", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = batchSchema.parse(req.body);
  const result = await runWithRentalContext(context(req.auth!), (tx) => recordBatch(tx, req.auth!, id, body));
  res.status(result.created ? 201 : 200).json(result);
});

rentalPaymentRoutes.post("/rental-payment-batches/:id/void", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { reason } = voidSchema.parse(req.body);
  const batch = await runWithRentalContext(context(req.auth!), (tx) => voidBatch(tx, req.auth!, id, reason));
  res.json({ batch });
});

/* ── Comprobantes (B-6) ───────────────────────────────────────────── */

const fileQuery = z.object({ name: z.string().trim().min(1).max(200), kind: z.enum(["comprobante", "factura"]).default("comprobante") });

async function attach(req: express.Request, owner: { batchId?: string; settlementId?: string }) {
  const auth = req.auth!;
  const { name, kind } = fileQuery.parse(req.query);
  if (!Buffer.isBuffer(req.body)) throw new ApiError("VALIDATION_ERROR", "Adjuntá una imagen o un PDF de hasta 10 MB.");
  const file = detectPrivateFile(req.body);
  const parent = owner.batchId ?? owner.settlementId!;
  // Valida acceso al cobro o pago antes de escribir el archivo.
  await runWithRentalContext(context(auth), async (tx) => {
    const found = owner.batchId
      ? await tx.rentalPaymentBatch.findUnique({ where: { id: owner.batchId }, select: { id: true } })
      : await tx.rentalSettlement.findUnique({ where: { id: owner.settlementId }, select: { id: true } });
    if (!found) throw new ApiError("NOT_FOUND", owner.batchId ? "El cobro no existe." : "El pago al propietario no existe.");
  });
  const key = `${auth.tenantId}/comprobantes/${parent}/${randomUUID()}.${file.extension}`;
  await savePrivateFile(key, req.body);
  let replaced: string[] = [];
  try {
    const attachment = await runWithRentalContext(context(auth), async (tx) => {
      const previous = await tx.rentalPaymentAttachment.findMany({ where: { ...(owner.batchId ? { batchId: owner.batchId } : { settlementId: owner.settlementId, kind }) } });
      replaced = previous.map((p) => p.storageKey);
      if (previous.length) await tx.rentalPaymentAttachment.deleteMany({ where: { id: { in: previous.map((p) => p.id) } } });
      return tx.rentalPaymentAttachment.create({ data: { tenantId: auth.tenantId!, batchId: owner.batchId ?? null,
        settlementId: owner.settlementId ?? null, kind, storageKey: key, mime: file.mime, name, size: req.body.length, createdById: auth.userId },
        select: { id: true, name: true, mime: true, size: true, kind: true, createdAt: true } });
    });
    for (const old of replaced) await deleteRentalPdf(old).catch(() => undefined);
    return attachment;
  } catch (error) {
    await deleteRentalPdf(key).catch(() => undefined);
    throw error;
  }
}

const raw = express.raw({ type: "application/octet-stream", limit: "10mb" });
rentalPaymentRoutes.post("/rental-payment-batches/:id/attachments", raw, async (req, res) => {
  res.status(201).json({ attachment: await attach(req, { batchId: uuid.parse(req.params.id) }) });
});
rentalPaymentRoutes.post("/rental-settlements/:id/attachments", raw, async (req, res) => {
  res.status(201).json({ attachment: await attach(req, { settlementId: uuid.parse(req.params.id) }) });
});

rentalPaymentRoutes.get("/rental-payment-attachments/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const row = await runWithRentalContext(context(req.auth!), (tx) => tx.rentalPaymentAttachment.findUnique({ where: { id } }));
  if (!row) throw new ApiError("NOT_FOUND", "El comprobante no existe.");
  const inline = req.query.preview === "1";
  res.set("Cache-Control", "private, no-store").type(row.mime)
    .attachment(row.name);
  if (inline) res.set("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(row.name)}`);
  res.send(await readRentalPdf(row.storageKey));
});

rentalPaymentRoutes.delete("/rental-payment-attachments/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const key = await runWithRentalContext(context(req.auth!), async (tx) => {
    const row = await tx.rentalPaymentAttachment.findUnique({ where: { id } });
    if (!row) throw new ApiError("NOT_FOUND", "El comprobante no existe.");
    await tx.rentalPaymentAttachment.delete({ where: { id } });
    return row.storageKey;
  });
  await deleteRentalPdf(key).catch(() => undefined);
  res.sendStatus(204);
});

/* ── Listados (B-7) ───────────────────────────────────────────────── */

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const listQuery = z.object({
  mes: month.optional(),
  medio: z.enum(PAYMENT_METHODS).optional(),
  comprobante: z.enum(["con", "sin"]).optional(),
  q: z.string().trim().max(120).optional(),
  revertidos: z.literal("true").optional(),
  contract_id: uuid.optional(),
  person_id: uuid.optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(24),
  formato: z.enum(["json", "csv"]).default("json"),
});

type BatchRow = {
  id: string; paid_at: Date; amount: string; currency: string; method: string; reference: string | null; note: string | null;
  voided_at: Date | null; void_reason: string | null; created_at: Date; contract_id: string; property: string; tenant: string | null;
  payer: string | null; payer_is_tenant: boolean; created_by: string | null; voided_by: string | null;
  periods: { charge_id: string; period: string; concept: string; amount: string }[] | null;
  attachment: { id: string; name: string; mime: string; size: number } | null;
};

const batchSelect = Prisma.sql`SELECT b.id, b.paid_at, b.amount::text, b.currency::text, b.method, b.reference, b.note, b.voided_at, b.void_reason,
    b.created_at, b.contract_id, p.titulo AS property, t.nombre AS tenant, py.nombre AS payer,
    (b.payer_person_id IS NULL OR b.payer_person_id = c.tenant_person_id) AS payer_is_tenant,
    u.nombre AS created_by, vu.nombre AS voided_by,
    (SELECT json_agg(json_build_object('charge_id', ch.id, 'period', ch.period, 'concept', ch.concept, 'amount', pm.amount::text) ORDER BY ch.period, ch.id)
      FROM rental_payments pm JOIN rental_charges ch ON ch.id = pm.charge_id WHERE pm.batch_id = b.id) AS periods,
    (SELECT json_build_object('id', a.id, 'name', a.name, 'mime', a.mime, 'size', a.size) FROM rental_payment_attachments a
      WHERE a.batch_id = b.id ORDER BY a.created_at DESC LIMIT 1) AS attachment
  FROM rental_payment_batches b JOIN rental_contracts c ON c.id = b.contract_id JOIN properties p ON p.id = c.property_id
  LEFT JOIN rental_people t ON t.id = c.tenant_person_id LEFT JOIN rental_people py ON py.id = b.payer_person_id
  LEFT JOIN users u ON u.id = b.created_by_id LEFT JOIN users vu ON vu.id = b.voided_by_id`;

function batchJson(r: BatchRow) {
  return { id: r.id, paidAt: r.paid_at, amount: r.amount, currency: r.currency, method: r.method, reference: r.reference, note: r.note,
    voidedAt: r.voided_at, voidReason: r.void_reason, createdAt: r.created_at, contractId: r.contract_id, property: r.property,
    tenant: r.tenant, payer: r.payer_is_tenant ? null : r.payer, createdBy: r.created_by, voidedBy: r.voided_by,
    periods: r.periods ?? [], attachment: r.attachment };
}

rentalPaymentRoutes.get("/rental-payments", async (req, res) => {
  const q = listQuery.parse(req.query);
  const auth = req.auth!;
  // Por defecto, el mes actual. Desde la ficha de un contrato, sin mes, todos los cobros del contrato.
  const allMonths = Boolean((q.contract_id || q.person_id) && !q.mes);
  const mes = `${q.mes ?? rentalDay().slice(0, 7)}-01`;
  const base = allMonths ? [Prisma.sql`true`] : [Prisma.sql`b.paid_at >= ${mes}::date`, Prisma.sql`b.paid_at < ${mes}::date + interval '1 month'`];
  if (q.contract_id) base.push(Prisma.sql`b.contract_id = ${q.contract_id}::uuid`);
  // Ficha de persona → Pagos: cobros donde es el inquilino o quien pagó.
  if (q.person_id) base.push(Prisma.sql`(c.tenant_person_id = ${q.person_id}::uuid OR b.payer_person_id = ${q.person_id}::uuid)`);
  if (q.medio) base.push(Prisma.sql`b.method = ${q.medio}`);
  if (q.comprobante) base.push(q.comprobante === "con"
    ? Prisma.sql`EXISTS (SELECT FROM rental_payment_attachments a WHERE a.batch_id = b.id)`
    : Prisma.sql`NOT EXISTS (SELECT FROM rental_payment_attachments a WHERE a.batch_id = b.id)`);
  if (q.q) base.push(Prisma.sql`concat_ws(' ', p.titulo, p.direccion, t.nombre, py.nombre) ILIKE ${"%" + q.q + "%"}`);
  const shown = [...base, ...(q.revertidos ? [] : [Prisma.sql`b.voided_at IS NULL`])];
  const from = Prisma.sql`FROM rental_payment_batches b JOIN rental_contracts c ON c.id = b.contract_id JOIN properties p ON p.id = c.property_id
    LEFT JOIN rental_people t ON t.id = c.tenant_person_id LEFT JOIN rental_people py ON py.id = b.payer_person_id`;
  const limit = q.formato === "csv" ? 5000 : q.limit;
  const result = await runWithRentalContext(context(auth), async (tx) => {
    const [rows, [count], totals, byMethod] = await Promise.all([
      tx.$queryRaw<BatchRow[]>`${batchSelect} WHERE ${Prisma.join(shown, " AND ")}
        ORDER BY b.paid_at DESC, b.created_at DESC, b.id LIMIT ${limit} OFFSET ${q.formato === "csv" ? 0 : (q.page - 1) * q.limit}`,
      tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n ${from} WHERE ${Prisma.join(shown, " AND ")}`,
      tx.$queryRaw<{ currency: string; amount: string }[]>`SELECT b.currency::text, sum(b.amount)::text AS amount ${from}
        WHERE ${Prisma.join([...base, Prisma.sql`b.voided_at IS NULL`], " AND ")} GROUP BY b.currency ORDER BY b.currency`,
      tx.$queryRaw<{ method: string; currency: string; amount: string }[]>`SELECT b.method, b.currency::text, sum(b.amount)::text AS amount ${from}
        WHERE ${Prisma.join([...base, Prisma.sql`b.voided_at IS NULL`], " AND ")} GROUP BY b.method, b.currency ORDER BY sum(b.amount) DESC`,
    ]);
    return { rows, total: count!.n, totals, byMethod };
  });
  if (q.formato === "csv") {
    const cell = (v: string) => (/[";\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
    const d = (v: Date | string) => new Date(v).toISOString().slice(0, 10).split("-").reverse().join("/");
    const amount = (v: string) => new Intl.NumberFormat("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(v));
    const header = ["Fecha", "Inquilino", "Pagó", "Propiedad", "Períodos", "Medio", "Moneda", "Importe", "Comprobante", "Estado", "Registró"];
    const lines = result.rows.map((r) => [d(r.paid_at), r.tenant ?? "", r.payer_is_tenant ? "" : (r.payer ?? ""), r.property,
      (r.periods ?? []).map((p) => d(p.period).slice(3)).join(", "), methodLabels[r.method as PaymentMethod] ?? r.method, r.currency, amount(r.amount),
      r.attachment ? "Sí" : "No", r.voided_at ? "Revertido" : "Registrado", r.created_by ?? ""].map((v) => cell(String(v))).join(";"));
    res.set("Content-Type", "text/csv; charset=utf-8").set("Content-Disposition", 'attachment; filename="pagos-recibidos.csv"')
      .send("﻿" + [header.join(";"), ...lines].join("\r\n"));
    return;
  }
  res.json({ data: result.rows.map(batchJson), totals: result.totals, byMethod: result.byMethod,
    meta: { page: q.page, limit: q.limit, total: result.total, mes: allMonths ? null : mes.slice(0, 7) } });
});

rentalPaymentRoutes.get("/rental-payment-batches/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const [row] = await runWithRentalContext(context(req.auth!), (tx) => tx.$queryRaw<BatchRow[]>`${batchSelect} WHERE b.id = ${id}::uuid`);
  if (!row) throw new ApiError("NOT_FOUND", "El cobro no existe.");
  res.json({ batch: batchJson(row) });
});

const settlementQuery = z.object({
  mes: month.optional(),
  estado: z.enum(["preparada", "pagada", "cancelada"]).optional(),
  person_id: uuid.optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(24),
});

rentalPaymentRoutes.get("/rental-settlements", async (req, res) => {
  const q = settlementQuery.parse(req.query);
  const filters = [Prisma.sql`true`];
  if (q.mes) filters.push(Prisma.sql`ch.period = ${`${q.mes}-01`}::date`);
  if (q.estado) filters.push(Prisma.sql`s.status = ${q.estado}`);
  // Ficha de persona → Pagos: liquidaciones del propietario del contrato o de un titular del inmueble.
  if (q.person_id) filters.push(Prisma.sql`(c.owner_person_id = ${q.person_id}::uuid OR EXISTS (SELECT FROM rental_owner_shares os
    JOIN rental_ownership_versions ov ON ov.id = os.version_id WHERE os.person_id = ${q.person_id}::uuid AND ov.property_id = c.property_id))`);
  const where = Prisma.join(filters, " AND ");
  const result = await runWithRentalContext(context(req.auth!), async (tx) => {
    const [rows, [count]] = await Promise.all([
      tx.$queryRaw<Record<string, unknown>[]>`SELECT s.id, s.contract_id, ch.period, ch.concept, p.titulo AS property, o.nombre AS owner,
          s.gross::text, s.commission::text, s.expenses::text, s.net::text, s.currency::text, s.status, s.paid_at, s.payment_method,
          s.payment_reference, s.cancel_reason, s.created_at,
          (SELECT coalesce(json_agg(json_build_object('id', a.id, 'name', a.name, 'mime', a.mime, 'kind', a.kind) ORDER BY a.created_at), '[]'::json)
            FROM rental_payment_attachments a WHERE a.settlement_id = s.id) AS attachments
        FROM rental_settlements s JOIN rental_charges ch ON ch.id = s.charge_id JOIN rental_contracts c ON c.id = s.contract_id
        JOIN properties p ON p.id = c.property_id LEFT JOIN rental_people o ON o.id = c.owner_person_id
        WHERE ${where} ORDER BY ch.period DESC, s.created_at DESC, s.id LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM rental_settlements s JOIN rental_charges ch ON ch.id = s.charge_id
        JOIN rental_contracts c ON c.id = s.contract_id WHERE ${where}`,
    ]);
    return { rows, total: count!.n };
  });
  res.json({ data: result.rows, meta: { page: q.page, limit: q.limit, total: result.total } });
});
