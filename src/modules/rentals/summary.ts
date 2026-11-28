import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { rentalDay } from "./billing.worker.js";
import { runWithRentalContext } from "./management-context.js";

/**
 * B-4: Resumen de alquileres (plan §6.1). Reemplaza a rental-overview,
 * rental-attention y rental-upcoming, que se retiran en la Etapa 5.
 * El Vendedor ve lo mismo limitado a sus inmuebles (RLS del módulo).
 *
 * También expone una primera versión del listado de pagos recibidos
 * (B-7, filtros por mes), para que «Cobrado en el mes» abra lo correcto.
 */
export const rentalSummaryRoutes = Router();
rentalSummaryRoutes.use(["/rental-summary", "/rental-payments"], requireAuth, requireRole("admin", "agente"));

function context(auth: AccessClaims) {
  if (!auth.tenantId) throw new ApiError("FORBIDDEN", "Se requiere una inmobiliaria.");
  return { tenantId: auth.tenantId, userId: auth.userId, rol: auth.rol };
}

rentalSummaryRoutes.get("/rental-summary", async (req, res) => {
  const auth = req.auth!;
  const day = rentalDay();
  const scope = Prisma.sql`(${auth.rol} = 'admin' OR p.user_id = ${auth.userId}::uuid)`;
  const result = await runWithRentalContext(context(auth), async (tx) => {
    const [contracts] = await tx.$queryRaw<{ total: number; vigentes: number; por_comenzar: number; borradores: number }[]>`SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE status = 'vigente')::int AS vigentes,
        count(*) FILTER (WHERE status = 'vigente' AND start_date > ${day}::date)::int AS por_comenzar,
        count(*) FILTER (WHERE status = 'borrador')::int AS borradores
      FROM rental_contracts WHERE deleted_at IS NULL`;
    const [occupancy] = await tx.$queryRaw<{ managed: number; rented: number }[]>`SELECT count(*)::int AS managed,
        count(*) FILTER (WHERE EXISTS (SELECT FROM rental_contracts c WHERE c.property_id = p.id AND c.status = 'vigente'
          AND ${day}::date BETWEEN c.start_date AND c.end_date))::int AS rented
      FROM properties p WHERE ${scope} AND EXISTS (SELECT FROM rental_contracts c WHERE c.property_id = p.id AND c.deleted_at IS NULL)`;
    const collected = await tx.$queryRaw<{ currency: string; expected: string; paid: string }[]>`SELECT cur AS currency,
        coalesce((SELECT sum(amount) FROM rental_charges WHERE currency::text = cur
          AND due_date >= date_trunc('month', ${day}::date) AND due_date < date_trunc('month', ${day}::date) + interval '1 month'), 0)::text AS expected,
        coalesce((SELECT sum(pm.amount) FROM rental_payments pm JOIN rental_charges ch ON ch.id = pm.charge_id
          WHERE pm.voided_at IS NULL AND ch.currency::text = cur
          AND pm.paid_at >= date_trunc('month', ${day}::date) AND pm.paid_at < date_trunc('month', ${day}::date) + interval '1 month'), 0)::text AS paid
      FROM (SELECT DISTINCT currency::text AS cur FROM rental_charges
        WHERE due_date >= date_trunc('month', ${day}::date) - interval '5 months') m ORDER BY cur`;
    const receivable = await tx.$queryRaw<{ currency: string; balance: string; overdue: number; due_soon: number }[]>`SELECT currency::text,
        sum(balance)::text AS balance,
        count(*) FILTER (WHERE due_date < ${day}::date)::int AS overdue,
        count(*) FILTER (WHERE due_date BETWEEN ${day}::date AND ${day}::date + 7)::int AS due_soon
      FROM rental_charge_balances WHERE balance > 0 GROUP BY currency ORDER BY currency`;
    const [requests] = await tx.$queryRaw<{ open: number; urgent: number; awaiting: number }[]>`SELECT
        count(*)::int AS open, count(*) FILTER (WHERE priority = 'urgente')::int AS urgent,
        count(*) FILTER (WHERE awaiting_team)::int AS awaiting
      FROM rental_requests WHERE status NOT IN ('resuelta', 'cancelada')`;
    const charges = await tx.$queryRaw<{ id: string; contract_id: string; tenant: string | null; property: string; period: Date;
        due_date: Date; balance: string; amount: string; currency: string; concept: string; status: string }[]>`SELECT b.id, b.contract_id,
        t.nombre AS tenant, p.titulo AS property, b.period, b.due_date, b.balance::text, b.amount::text, b.currency::text, b.concept,
        CASE WHEN b.due_date < ${day}::date THEN 'vencido' WHEN b.paid > 0 THEN 'parcial' ELSE 'pendiente' END AS status
      FROM rental_charge_balances b JOIN rental_contracts c ON c.id = b.contract_id JOIN properties p ON p.id = c.property_id
      LEFT JOIN rental_people t ON t.id = c.tenant_person_id
      WHERE b.balance > 0 ORDER BY (b.due_date < ${day}::date) DESC, b.due_date, b.id LIMIT 8`;
    const activeRequests = await tx.$queryRaw<{ id: string; number: number; type: string; title: string; property: string;
        priority: string; status: string; awaiting_team: boolean; created_at: Date }[]>`SELECT r.id, r.number, r.type, r.title,
        p.titulo AS property, r.priority, r.status, r.awaiting_team, r.created_at
      FROM rental_requests r JOIN properties p ON p.id = r.property_id WHERE r.status NOT IN ('resuelta', 'cancelada')
      ORDER BY (r.priority = 'urgente') DESC, r.awaiting_team DESC, r.created_at LIMIT 5`;
    const series = await tx.$queryRaw<{ month: Date; currency: string; expected: string; collected: string }[]>`SELECT m.month, cur.currency,
        coalesce((SELECT sum(amount) FROM rental_charges WHERE currency::text = cur.currency AND period = m.month), 0)::text AS expected,
        coalesce((SELECT sum(pm.amount) FROM rental_payments pm JOIN rental_charges ch ON ch.id = pm.charge_id
          WHERE pm.voided_at IS NULL AND ch.currency::text = cur.currency
          AND pm.paid_at >= m.month AND pm.paid_at < m.month + interval '1 month'), 0)::text AS collected
      FROM generate_series(date_trunc('month', ${day}::date) - interval '5 months', date_trunc('month', ${day}::date), interval '1 month') AS m(month)
      CROSS JOIN (SELECT DISTINCT currency::text AS currency FROM rental_charges) cur
      ORDER BY cur.currency, m.month`;
    const methods = await tx.$queryRaw<{ method: string; currency: string; amount: string; count: number }[]>`SELECT pm.method,
        ch.currency::text, sum(pm.amount)::text AS amount, count(*)::int
      FROM rental_payments pm JOIN rental_charges ch ON ch.id = pm.charge_id
      WHERE pm.voided_at IS NULL AND pm.paid_at >= date_trunc('month', ${day}::date)
        AND pm.paid_at < date_trunc('month', ${day}::date) + interval '1 month'
      GROUP BY pm.method, ch.currency ORDER BY sum(pm.amount) DESC`;
    const ending = await tx.$queryRaw<{ id: string; property: string; tenant: string | null; end_date: Date }[]>`SELECT c.id,
        p.titulo AS property, t.nombre AS tenant, c.end_date
      FROM rental_contracts c JOIN properties p ON p.id = c.property_id LEFT JOIN rental_people t ON t.id = c.tenant_person_id
      WHERE c.status = 'vigente' AND c.end_date BETWEEN ${day}::date AND ${day}::date + 30 ORDER BY c.end_date LIMIT 5`;
    const [upcoming] = await tx.$queryRaw<{ ending: number; adjustments: number; renewals: number }[]>`SELECT
        (SELECT count(*)::int FROM rental_contracts WHERE status = 'vigente' AND end_date BETWEEN ${day}::date AND ${day}::date + 30) AS ending,
        (SELECT count(*)::int FROM rental_contracts c
          JOIN LATERAL (SELECT * FROM rental_terms WHERE contract_id = c.id AND effective_period <= ${day}::date
            ORDER BY effective_period DESC, created_at DESC, id DESC LIMIT 1) t ON true
          LEFT JOIN LATERAL (SELECT max(effective_period) AS last_period FROM rental_adjustments WHERE contract_id = c.id) a ON true
          JOIN LATERAL (SELECT min(d)::date AS period FROM generate_series(t.first_adjustment_period::timestamp, c.end_date::timestamp,
              make_interval(months => greatest(t.frequency_months, 1))) d
            WHERE a.last_period IS NULL OR d > a.last_period) nxt ON nxt.period IS NOT NULL
          WHERE c.status = 'vigente' AND t.frequency_months > 0 AND nxt.period <= ${day}::date + 30) AS adjustments,
        (SELECT count(*)::int FROM rental_contracts c WHERE c.status = 'vigente' AND c.end_date BETWEEN ${day}::date AND ${day}::date + 90
          AND NOT EXISTS (SELECT FROM rental_contracts n WHERE n.renewed_from_id = c.id AND n.deleted_at IS NULL)) AS renewals`;
    return { contracts: contracts!, occupancy: occupancy!, collected, receivable, requests: requests!, charges, activeRequests, series, methods, ending, upcoming: upcoming! };
  });
  const r = result;
  res.json({
    date: day,
    empty: r.contracts.total === 0,
    indicators: {
      contracts: { vigentes: r.contracts.vigentes, porComenzar: r.contracts.por_comenzar, borradores: r.contracts.borradores,
        managed: r.occupancy.managed, rented: r.occupancy.rented },
      collected: r.collected.map((c) => ({ currency: c.currency, paid: c.paid, expected: c.expected })),
      receivable: r.receivable.map((c) => ({ currency: c.currency, balance: c.balance, overdue: c.overdue, dueSoon: c.due_soon })),
      requests: r.requests
    },
    charges: r.charges.map((c) => ({ id: c.id, contractId: c.contract_id, tenant: c.tenant, property: c.property,
      period: c.period, dueDate: c.due_date, balance: c.balance, amount: c.amount, currency: c.currency, concept: c.concept, status: c.status })),
    requests: r.activeRequests.map((q) => ({ id: q.id, number: q.number, type: q.type, title: q.title, property: q.property,
      priority: q.priority, status: q.status, awaitingTeam: q.awaiting_team, createdAt: q.created_at })),
    series: r.series.map((s) => ({ month: s.month, currency: s.currency, expected: s.expected, collected: s.collected })),
    methods: r.methods,
    upcoming: { ...r.upcoming, endingContracts: r.ending.map((c) => ({ id: c.id, property: c.property, tenant: c.tenant, endDate: c.end_date })) }
  });
});

// Primera versión de B-7: pagos recibidos de un mes. La Etapa 3 suma filtros,
// comprobantes y lotes.
const paymentsQuery = z.object({
  mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(24),
  revertidos: z.literal("true").optional()
});

rentalSummaryRoutes.get("/rental-payments", async (req, res) => {
  const q = paymentsQuery.parse(req.query);
  const auth = req.auth!;
  const month = `${q.mes ?? rentalDay().slice(0, 7)}-01`;
  const where = Prisma.sql`pm.paid_at >= ${month}::date AND pm.paid_at < ${month}::date + interval '1 month'
    ${q.revertidos ? Prisma.empty : Prisma.sql`AND pm.voided_at IS NULL`}`;
  const result = await runWithRentalContext(context(auth), async (tx) => {
    const [rows, [count], totals] = await Promise.all([
      tx.$queryRaw<{ id: string; paid_at: Date; amount: string; currency: string; method: string; reference: string | null;
          voided_at: Date | null; contract_id: string; property: string; tenant: string | null; payer: string | null;
          payer_is_tenant: boolean; period: Date; concept: string; created_by: string | null }[]>`SELECT pm.id, pm.paid_at,
          pm.amount::text, ch.currency::text, pm.method, pm.reference, pm.voided_at, c.id AS contract_id, p.titulo AS property,
          t.nombre AS tenant, py.nombre AS payer, (pm.payer_person_id IS NULL OR pm.payer_person_id = c.tenant_person_id) AS payer_is_tenant,
          ch.period, ch.concept, u.nombre AS created_by
        FROM rental_payments pm JOIN rental_charges ch ON ch.id = pm.charge_id JOIN rental_contracts c ON c.id = ch.contract_id
        JOIN properties p ON p.id = c.property_id LEFT JOIN rental_people t ON t.id = c.tenant_person_id
        LEFT JOIN rental_people py ON py.id = pm.payer_person_id LEFT JOIN users u ON u.id = pm.created_by_id
        WHERE ${where} ORDER BY pm.paid_at DESC, pm.created_at DESC, pm.id LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM rental_payments pm WHERE ${where}`,
      tx.$queryRaw<{ currency: string; amount: string }[]>`SELECT ch.currency::text, sum(pm.amount)::text AS amount
        FROM rental_payments pm JOIN rental_charges ch ON ch.id = pm.charge_id
        WHERE pm.paid_at >= ${month}::date AND pm.paid_at < ${month}::date + interval '1 month' AND pm.voided_at IS NULL
        GROUP BY ch.currency ORDER BY ch.currency`
    ]);
    return { rows, total: count!.n, totals };
  });
  res.json({
    data: result.rows.map((r) => ({ id: r.id, paidAt: r.paid_at, amount: r.amount, currency: r.currency, method: r.method,
      reference: r.reference, voidedAt: r.voided_at, contractId: r.contract_id, property: r.property, tenant: r.tenant,
      payer: r.payer_is_tenant ? null : r.payer, period: r.period, concept: r.concept, createdBy: r.created_by })),
    totals: result.totals,
    meta: { page: q.page, limit: q.limit, total: result.total, mes: month.slice(0, 7) }
  });
});
