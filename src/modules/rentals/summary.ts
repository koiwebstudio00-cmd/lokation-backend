import { Router } from "express";
import { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/errors.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { rentalDay } from "./billing.worker.js";
import { runWithRentalContext } from "./management-context.js";

/**
 * B-4: Resumen de alquileres (plan §6.1).
 * El Vendedor ve lo mismo limitado a sus inmuebles (RLS del módulo).
 */
export const rentalSummaryRoutes = Router();

type TodoRow = { kind: "cobro" | "ajuste" | "vencimiento" | "pago_propietario" | "solicitud"; ref_id: string; contract_id: string | null;
  title: string; subtitle: string | null; period: Date | null; date: Date; amount: string | null; currency: string | null };
rentalSummaryRoutes.use("/rental-summary", requireAuth, requireRole("admin", "agente"));

function context(auth: AccessClaims) {
  if (!auth.tenantId) throw new ApiError("FORBIDDEN", "Se requiere una inmobiliaria.");
  return { tenantId: auth.tenantId, userId: auth.userId, rol: auth.rol };
}

export async function rentalIndicators(tx: import("../../lib/prisma.js").Tx, day: string, scope: Prisma.Sql) {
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
  return { contracts: contracts!, occupancy: occupancy!, collected, receivable };
}

rentalSummaryRoutes.get("/rental-summary", async (req, res) => {
  const auth = req.auth!;
  const day = rentalDay();
  const scope = Prisma.sql`(${auth.rol} = 'admin' OR p.user_id = ${auth.userId}::uuid)`;
  const result = await runWithRentalContext(context(auth), async (tx) => {
    const { contracts, occupancy, collected, receivable } = await rentalIndicators(tx, day, scope);
    const [requests] = await tx.$queryRaw<{ open: number; urgent: number; awaiting: number }[]>`SELECT
        count(*)::int AS open, count(*) FILTER (WHERE priority = 'urgente')::int AS urgent,
        count(*) FILTER (WHERE follow_up <= ${day}::date)::int AS awaiting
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
        p.titulo AS property, r.priority, r.status, coalesce(r.follow_up <= ${day}::date,false) AS awaiting_team, r.created_at
      FROM rental_requests r JOIN properties p ON p.id = r.property_id WHERE r.status NOT IN ('resuelta', 'cancelada')
      ORDER BY (r.priority = 'urgente') DESC, r.follow_up ASC NULLS LAST, r.created_at LIMIT 5`;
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
    // Plan 2 §3.1: composición de la cartera (grupos disjuntos).
    const [portfolio] = await tx.$queryRaw<{ vigentes: number; por_vencer: number; borradores: number; rescindidos: number; finalizados: number }[]>`SELECT
        count(*) FILTER (WHERE status = 'vigente' AND end_date > ${day}::date + 90)::int AS vigentes,
        count(*) FILTER (WHERE status = 'vigente' AND end_date <= ${day}::date + 90)::int AS por_vencer,
        count(*) FILTER (WHERE status = 'borrador')::int AS borradores,
        count(*) FILTER (WHERE status = 'rescindido' AND date_trunc('year', coalesce(termination_date, closed_at::date)) = date_trunc('year', ${day}::date))::int AS rescindidos,
        count(*) FILTER (WHERE status = 'finalizado' AND date_trunc('year', coalesce(closed_at::date, end_date)) = date_trunc('year', ${day}::date))::int AS finalizados
      FROM rental_contracts WHERE deleted_at IS NULL`;
    // Plan 2 §3.1: «Para hacer», una acción concreta por renglón.
    const todo = await tx.$queryRaw<TodoRow[]>`SELECT * FROM (
      (SELECT 'cobro' AS kind, b.id AS ref_id, b.contract_id, coalesce(t.nombre, 'Sin inquilino') AS title, p.titulo AS subtitle,
          b.period AS period, b.due_date AS date, b.balance::text AS amount, b.currency::text AS currency
        FROM rental_charge_balances b JOIN rental_contracts c ON c.id = b.contract_id JOIN properties p ON p.id = c.property_id
        LEFT JOIN rental_people t ON t.id = c.tenant_person_id
        WHERE b.balance > 0 AND b.due_date < ${day}::date ORDER BY b.due_date LIMIT 20)
      UNION ALL
      (SELECT 'ajuste', c.id, c.id, p.titulo, t.adjustment_method, nxt.period, nxt.period, NULL, NULL
        FROM rental_contracts c JOIN properties p ON p.id = c.property_id
        JOIN LATERAL (SELECT * FROM rental_terms WHERE contract_id = c.id AND effective_period <= ${day}::date
          ORDER BY effective_period DESC, created_at DESC, id DESC LIMIT 1) t ON true
        LEFT JOIN LATERAL (SELECT max(effective_period) AS last_period FROM rental_adjustments WHERE contract_id = c.id) a ON true
        JOIN LATERAL (SELECT min(d)::date AS period FROM generate_series(t.first_adjustment_period::timestamp, c.end_date::timestamp,
            make_interval(months => greatest(t.frequency_months, 1))) d
          WHERE a.last_period IS NULL OR d > a.last_period) nxt ON nxt.period IS NOT NULL
        WHERE c.status = 'vigente' AND c.deleted_at IS NULL AND t.frequency_months > 0 AND nxt.period <= ${day}::date + 30
        ORDER BY nxt.period LIMIT 20)
      UNION ALL
      (SELECT 'vencimiento', c.id, c.id, p.titulo, t.nombre, NULL, c.end_date, NULL, NULL
        FROM rental_contracts c JOIN properties p ON p.id = c.property_id LEFT JOIN rental_people t ON t.id = c.tenant_person_id
        WHERE c.status = 'vigente' AND c.deleted_at IS NULL AND c.end_date BETWEEN ${day}::date AND ${day}::date + 60
          AND NOT EXISTS (SELECT FROM rental_contracts n WHERE n.renewed_from_id = c.id AND n.deleted_at IS NULL)
        ORDER BY c.end_date LIMIT 20)
      UNION ALL
      (SELECT 'pago_propietario', s.id, s.contract_id, coalesce(o.nombre, 'Propietario'), p.titulo, ch.period, s.created_at::date,
          s.net::text, s.currency::text
        FROM rental_settlements s JOIN rental_contracts c ON c.id = s.contract_id JOIN properties p ON p.id = c.property_id
        LEFT JOIN rental_people o ON o.id = c.owner_person_id LEFT JOIN rental_charges ch ON ch.id = s.charge_id
        WHERE s.status = 'preparada' ORDER BY s.created_at LIMIT 20)
      UNION ALL
      (SELECT 'solicitud', r.id, r.contract_id, r.title, r.type, NULL, r.follow_up, NULL, NULL
        FROM rental_requests r
        WHERE r.follow_up <= ${day}::date AND r.status NOT IN ('resuelta', 'cancelada')
        ORDER BY r.follow_up LIMIT 20)
    ) x ORDER BY date, kind, ref_id`;
    return { contracts: contracts!, occupancy: occupancy!, collected, receivable, requests: requests!, charges, activeRequests, series, methods, ending, upcoming: upcoming!, portfolio: portfolio!, todo };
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
    portfolio: { vigentes: r.portfolio.vigentes, porVencer: r.portfolio.por_vencer, borradores: r.portfolio.borradores,
      rescindidos: r.portfolio.rescindidos, finalizados: r.portfolio.finalizados },
    todo: {
      items: r.todo.slice(0, 12).map((t) => ({ kind: t.kind, id: t.ref_id, contractId: t.contract_id, title: t.title, subtitle: t.subtitle,
        period: t.period, date: t.date, amount: t.amount, currency: t.currency })),
      counts: r.todo.reduce<Record<string, number>>((acc, t) => ({ ...acc, [t.kind]: (acc[t.kind] ?? 0) + 1 }), {}),
      total: r.todo.length
    },
    upcoming: { ...r.upcoming, endingContracts: r.ending.map((c) => ({ id: c.id, property: c.property, tenant: c.tenant, endDate: c.end_date })) }
  });
});
