import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithRentalContext } from "./management-context.js";
import { rentalDay } from "./billing.worker.js";
import type { Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";

export const portfolioRoutes = Router();
portfolioRoutes.use(
  [
    "/rental-charges",
    "/rental-properties",
    "/honorarios-alquiler",
  ],
  requireAuth,
  requireRole("admin", "agente"),
);
const uuid = z.string().uuid();
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const pagination = z.coerce.number().int().min(1).max(100000).default(1);
export const displayStatus = (
  day: string,
) => Prisma.sql`CASE WHEN c.deleted_at IS NOT NULL THEN 'eliminado' WHEN c.status='borrador' THEN 'sin_activar' WHEN c.status='finalizado' THEN 'finalizado' WHEN c.status='rescindido' THEN 'rescindido'
 WHEN c.start_date>${day}::date THEN 'por_comenzar' WHEN c.end_date<=${day}::date+60 THEN 'por_vencer' ELSE 'vigente' END`;
const propertyScope = (auth: AccessClaims) =>
  Prisma.sql`p.tenant_id=${auth.tenantId}::uuid AND (${auth.rol}='admin' OR p.user_id=${auth.userId}::uuid)`;
const balanceState = (day: string) =>
  Prisma.sql`CASE WHEN b.balance<=0 THEN 'pagado' WHEN b.due_date<${day}::date THEN 'vencido' WHEN b.paid>0 THEN 'parcial' ELSE 'pendiente' END`;
export async function paged(
  tx: Tx,
  sql: Prisma.Sql,
  page: number,
  order: Prisma.Sql,
  limit = 24,
) {
  const [count] = await tx.$queryRaw<
    { total: number }[]
  >`SELECT count(*)::int AS total FROM (${sql}) rows`;
  const data =
    await tx.$queryRaw`SELECT * FROM (${sql}) rows ORDER BY ${order} LIMIT ${limit} OFFSET ${(page - 1) * limit}`;
  return { data, meta: { page, limit, total: count!.total } };
}
export const propertySummary = (
  auth: AccessClaims,
  day: string,
) => Prisma.sql`SELECT p.id,p.titulo,p.direccion,p.user_id,p.rental_fee_category_id,
 c.id AS contract_id,c.end_date,c.start_date,c.owner_person_id,c.tenant_person_id,tenant.nombre AS tenant_name,
 coalesce(ownership.owner_name,owner.nombre) AS owner_name,coalesce(ownership.owners,0)::int AS owners,
 CASE WHEN c.status IS NULL THEN 'libre' WHEN c.end_date<=${day}::date+60 THEN 'por_vencer' ELSE 'alquilada' END AS occupancy,
 (SELECT count(*)::int FROM rental_requests r WHERE r.property_id=p.id AND status NOT IN ('resuelta','cancelada')) AS requests,
 payment.currency,payment.balance,coalesce(payment.overdue,false) AS overdue,assignment.user_id AS assignee
 FROM properties p
 LEFT JOIN LATERAL (SELECT c.* FROM rental_contracts c WHERE c.property_id=p.id AND status='vigente' AND c.start_date<=${day}::date AND c.end_date>=${day}::date LIMIT 1) c ON TRUE
 LEFT JOIN rental_people owner ON owner.id=c.owner_person_id LEFT JOIN rental_people tenant ON tenant.id=c.tenant_person_id
 LEFT JOIN LATERAL (SELECT count(*) AS owners,max(person.nombre) FILTER(WHERE s.contact) AS owner_name FROM rental_owner_shares s LEFT JOIN rental_people person ON person.id=s.person_id
 WHERE s.version_id=(SELECT id FROM rental_ownership_versions WHERE property_id=p.id AND effective_date<=${day}::date ORDER BY effective_date DESC LIMIT 1)) ownership ON TRUE
 LEFT JOIN LATERAL (SELECT b.currency,sum(b.balance)::text AS balance,bool_or(b.balance>0 AND b.due_date<${day}::date) AS overdue FROM rental_charge_balances b WHERE b.contract_id=c.id AND b.period=date_trunc('month',${day}::date)::date GROUP BY b.currency LIMIT 1) payment ON TRUE
 LEFT JOIN LATERAL (SELECT user_id FROM rental_property_assignments WHERE property_id=p.id ORDER BY created_at DESC,id DESC LIMIT 1) assignment ON TRUE
 WHERE ${propertyScope(auth)} AND EXISTS(SELECT FROM rental_contracts history WHERE history.property_id=p.id)`;
export async function owners(tx: Tx, id: string, day: string) {
  return tx.$queryRaw<{ person_id: string; nombre: string | null; percentage: string; capacity: string; contact: boolean; effective_date: Date; modalidad: string | null }[]>`SELECT s.person_id,p.nombre,s.percentage::text,s.capacity,s.contact,v.effective_date,fp.modalidad FROM rental_owner_shares s
 JOIN rental_ownership_versions v ON v.id=s.version_id LEFT JOIN rental_people p ON p.id=s.person_id LEFT JOIN fic_profiles fp ON fp.person_id=s.person_id
 WHERE v.id=(SELECT id FROM rental_ownership_versions WHERE property_id=${id}::uuid AND effective_date<=${day}::date ORDER BY effective_date DESC LIMIT 1) ORDER BY s.contact DESC,p.nombre`;
}
const share = z.object({
  person_id: uuid,
  percentage: z.coerce.number().positive().max(100).multipleOf(0.01),
  capacity: z.enum(["titular", "condómino", "apoderado", "heredero"]),
  contact: z.boolean(),
});
export const ownershipSchema = z
  .object({
    effective_date: z.string().date(),
    shares: z.array(share).min(1).max(100),
  })
  .refine(
    (v) =>
      v.shares.filter((s) => s.contact).length === 1 &&
      new Set(v.shares.map((s) => s.person_id)).size === v.shares.length &&
      v.shares.reduce((a, s) => a + Math.round(s.percentage * 100), 0) ===
        10000,
    "La titularidad debe sumar 100 % y tener un interlocutor.",
  );
export async function saveOwners(
  tx: Tx,
  auth: AccessClaims,
  id: string,
  input: z.infer<typeof ownershipSchema>,
) {
  const users = await tx.rentalPerson.count({
    where: {
      id: { in: input.shares.map((s) => s.person_id) },
      ...(auth.rol === "agente" ? { createdById: auth.userId } : {}),
    },
  });
  if (users !== input.shares.length)
    throw new ApiError(
      "NOT_FOUND",
      "Alguna de las personas no está disponible.",
    );
  const [version] = await tx.$queryRaw<
    { id: string }[]
  >`INSERT INTO rental_ownership_versions(tenant_id,property_id,created_by,effective_date) VALUES(${auth.tenantId}::uuid,${id}::uuid,${auth.userId}::uuid,${input.effective_date}::date)
 ON CONFLICT(property_id,effective_date) DO NOTHING RETURNING id`;
  if (!version)
    throw new ApiError("CONFLICT", "Ya existe una titularidad para esa fecha.");
  for (const s of input.shares)
    await tx.$executeRaw`INSERT INTO rental_owner_shares VALUES(${auth.tenantId}::uuid,${version.id}::uuid,${s.person_id}::uuid,${s.percentage},${s.capacity},${s.contact})`;
}
async function property(tx: Tx, auth: AccessClaims, id: string) {
  const p = await tx.property.findUnique({
    where: { id, ...(auth.rol === "agente" ? { userId: auth.userId } : {}) },
    select: { id: true, titulo: true, direccion: true, managed: true },
  });
  if (!p) throw new ApiError("NOT_FOUND", "Inmueble no disponible.");
  return p;
}
portfolioRoutes.post("/rental-properties/:id/titularidad", async (req, res) => {
  const id = uuid.parse(req.params.id),
    auth = req.auth!,
    input = ownershipSchema.parse(req.body);
  await runWithRentalContext(auth, async (tx) => {
    await property(tx, auth, id);
    await saveOwners(tx, auth, id, input);
  });
  res.sendStatus(204);
});
portfolioRoutes.post(
  "/rental-properties/:id/responsable",
  requireRole("admin"),
  async (req, res) => {
    const id = uuid.parse(req.params.id),
      auth = req.auth!,
      input = z
        .object({ user_id: uuid, reason: z.string().trim().min(3).max(500) })
        .parse(req.body);
    await runWithRentalContext(auth, async (tx) => {
      await property(tx, auth, id);
      if (
        !(await tx.user.findFirst({
          where: {
            id: input.user_id,
            tenantId: auth.tenantId!,
            rol: { in: ["admin", "agente"] },
            estado: "activo",
          },
        }))
      )
        throw new ApiError("VALIDATION_ERROR", "Responsable inválido.");
      await tx.$executeRaw`INSERT INTO rental_property_assignments(tenant_id,property_id,user_id,assigned_by,reason) VALUES(${auth.tenantId}::uuid,${id}::uuid,${input.user_id}::uuid,${auth.userId}::uuid,${input.reason})`;
    });
    res.sendStatus(204);
  },
);
portfolioRoutes.get("/rental-charges", async (req, res) => {
  const q = z
      .object({
        page: pagination,
        estado: z
          .enum(["pendiente", "parcial", "vencido", "pagado", "adeudado"])
          .optional(),
        vence: z.coerce.number().int().min(1).max(30).optional(),
        periodo: period.optional(),
        moneda: z.enum(["ARS", "USD"]).optional(),
        property_id: uuid.optional(),
        person_id: uuid.optional(),
      })
      .parse(req.query),
    day = rentalDay();
  const filters = [Prisma.sql`true`];
  if (q.vence)
    filters.push(
      Prisma.sql`b.balance>0 AND b.due_date BETWEEN ${day}::date AND ${day}::date+${q.vence}::int`,
    );
  if (q.estado)
    filters.push(
      q.estado === "adeudado"
        ? Prisma.sql`b.balance>0`
        : Prisma.sql`${balanceState(day)}=${q.estado}`,
    );
  if (q.periodo) filters.push(Prisma.sql`b.period=${q.periodo + "-01"}::date`);
  if (q.moneda) filters.push(Prisma.sql`b.currency::text=${q.moneda}`);
  if (q.property_id)
    filters.push(Prisma.sql`c.property_id=${q.property_id}::uuid`);
  if (q.person_id)
    filters.push(
      Prisma.sql`${q.person_id}::uuid IN(c.owner_person_id,c.tenant_person_id)`,
    );
  res.json(
    await runWithRentalContext(req.auth!, (tx) =>
      paged(
        tx,
        Prisma.sql`SELECT b.id,b.contract_id,p.titulo,b.period,b.concept,b.due_date,b.amount,b.currency,b.paid,b.balance,${balanceState(day)} AS status
 FROM rental_charge_balances b JOIN rental_contracts c ON c.id=b.contract_id JOIN properties p ON p.id=c.property_id WHERE ${Prisma.join(filters, " AND ")}`,
        q.page,
        Prisma.sql`due_date,id`,
      ),
    ),
  );
});

portfolioRoutes.get(
  "/honorarios-alquiler",
  requireRole("admin"),
  async (req, res) => {
    const data = await runWithRentalContext(
      req.auth!,
      (tx) =>
        tx.$queryRaw`SELECT id,name,percentage::text,active FROM rental_fee_categories ORDER BY name`,
    );
    res.json({ data });
  },
);
portfolioRoutes.post(
  "/honorarios-alquiler",
  requireRole("admin"),
  async (req, res) => {
    const input = z
      .object({
        name: z.string().trim().min(1).max(120),
        percentage: z.coerce.number().min(0).max(100),
        active: z.boolean().default(true),
        id: uuid.optional(),
      })
      .parse(req.body);
    await runWithRentalContext(req.auth!, async (tx) => {
      const rows = input.id
        ? await tx.$executeRaw`UPDATE rental_fee_categories SET name=${input.name},percentage=${input.percentage},active=${input.active} WHERE id=${input.id}::uuid`
        : await tx.$executeRaw`INSERT INTO rental_fee_categories(tenant_id,name,percentage) VALUES(${req.auth!.tenantId}::uuid,${input.name},${input.percentage}) ON CONFLICT(tenant_id,name) DO NOTHING`;
      if (!rows)
        throw new ApiError(
          "CONFLICT",
          "La categoría no está disponible o ese nombre ya existe.",
        );
    });
    res.sendStatus(204);
  },
);
portfolioRoutes.post(
  "/rental-properties/:id/honorarios",
  requireRole("admin"),
  async (req, res) => {
    const id = uuid.parse(req.params.id),
      fee = uuid.nullable().parse(req.body.category_id);
    await runWithRentalContext(req.auth!, async (tx) => {
      await property(tx, req.auth!, id);
      if (
        fee &&
        !(
          await tx.$queryRaw<
            unknown[]
          >`SELECT id FROM rental_fee_categories WHERE id=${fee}::uuid AND active`
        ).length
      )
        throw new ApiError("NOT_FOUND", "Categoría no disponible.");
      await tx.$executeRaw`UPDATE properties SET rental_fee_category_id=${fee}::uuid WHERE id=${id}::uuid`;
    });
    res.sendStatus(204);
  },
);
