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
    "/cartera-alquileres",
    "/rental-attention",
    "/rental-upcoming",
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
portfolioRoutes.get(
  ["/cartera-alquileres/propiedades", "/rental-properties"],
  async (req, res, next) => {
    if (
      req.path === "/rental-properties" &&
      (req.query.scope ||
        !(
          req.query.ocupacion ||
          req.query.deuda ||
          req.query.solicitudes ||
          req.query.vista === "cartera"
        ))
    )
      return next();
    const q = z
      .object({
        page: pagination,
        q: z.string().max(160).default(""),
        ocupacion: z.enum(["alquilada", "libre", "por_vencer"]).optional(),
        deuda: z.literal("true").optional(),
        solicitudes: z.literal("true").optional(),
      })
      .parse(req.query);
    const filters = [Prisma.sql`true`];
    if (q.q)
      filters.push(
        Prisma.sql`concat_ws(' ',titulo,direccion,owner_name,tenant_name) ILIKE ${"%" + q.q + "%"}`,
      );
    if (q.ocupacion)
      filters.push(
        q.ocupacion === "alquilada"
          ? Prisma.sql`occupancy<>'libre'`
          : Prisma.sql`occupancy=${q.ocupacion}`,
      );
    if (q.deuda) filters.push(Prisma.sql`overdue`);
    if (q.solicitudes) filters.push(Prisma.sql`requests>0`);
    res.json(
      await runWithRentalContext(req.auth!, (tx) =>
        paged(
          tx,
          Prisma.sql`SELECT * FROM (${propertySummary(req.auth!, rentalDay())}) p WHERE ${Prisma.join(filters, " AND ")}`,
          q.page,
          Prisma.sql`titulo,id`,
        ),
      ),
    );
  },
);
export async function owners(tx: Tx, id: string, day: string) {
  return tx.$queryRaw`SELECT s.person_id,p.nombre,s.percentage::text,s.capacity,s.contact,v.effective_date,fp.modalidad FROM rental_owner_shares s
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
portfolioRoutes.get("/rental-properties/:id/rental", async (req, res) => {
  const id = uuid.parse(req.params.id),
    auth = req.auth!,
    day = rentalDay();
  res.json(
    await runWithRentalContext(auth, async (tx) => {
      const p = await property(tx, auth, id);
      const [summary] = await tx.$queryRaw<
        Record<string, unknown>[]
      >`SELECT * FROM (${propertySummary(auth, day)}) r WHERE id=${id}::uuid`;
      const contracts =
        await tx.$queryRaw`SELECT c.id,c.start_date,c.end_date,c.monthly_rent,c.currency,${displayStatus(day)} AS status,
    o.nombre AS owner,t.nombre AS renter FROM rental_contracts c LEFT JOIN rental_people o ON o.id=c.owner_person_id LEFT JOIN rental_people t ON t.id=c.tenant_person_id
    WHERE c.property_id=${id}::uuid AND c.deleted_at IS NULL ORDER BY c.start_date DESC`;
      const periods =
        await tx.$queryRaw`SELECT b.id,b.contract_id,b.period,b.concept,b.currency,b.amount,b.balance,${balanceState(day)} AS status
   FROM rental_charge_balances b JOIN rental_contracts c ON c.id=b.contract_id WHERE c.property_id=${id}::uuid ORDER BY b.period DESC,b.id`;
      const services = await tx.rentalServiceAccount.findMany({
        where: { propertyId: id },
      });
      const documents = await tx.rentalDocument.findMany({
        where: { contract: { propertyId: id }, deletedAt: null },
        select: {
          id: true,
          title: true,
          kind: true,
          visibility: true,
          createdAt: true,
        },
      });
      const subjects=await tx.$queryRaw<{id:string;nombre:string}[]>`SELECT d.id,p.nombre FROM rental_documents d JOIN rental_contracts c ON c.id=d.contract_id JOIN rental_people p ON p.id=coalesce(d.subject_person_id,d.person_id) AND p.tenant_id=d.tenant_id WHERE c.property_id=${id}::uuid AND d.deleted_at IS NULL`;
      const assignment =
        await tx.$queryRaw`SELECT a.user_id,u.nombre,a.created_at,a.reason FROM rental_property_assignments a LEFT JOIN users u ON u.id=a.user_id WHERE property_id=${id}::uuid ORDER BY created_at DESC,a.id DESC`;
      const [fee] = await tx.$queryRaw<
        { percentage: string }[]
      >`SELECT rental_property_fee(${id}::uuid)::text AS percentage`;
      const payouts = await tx.rentalSettlement.findMany({
        where: { contract: { propertyId: id } },
        include: { charge: { select: { period: true } } },
        orderBy: { createdAt: "desc" },
      });
      const current = await tx.rentalContract.findFirst({
        where: {
          propertyId: id,
          status: "vigente",
          endDate: { gte: new Date(day) },
        },
        orderBy: { startDate: "asc" },
        include: {
          guarantors: { select: { personId: true } },
          adjustments: {
            where: { effectivePeriod: { lte: new Date(day) } },
            orderBy: { effectivePeriod: "desc" },
            take: 1,
          },
        },
      });
      const guarantors = current
        ? await tx.rentalPerson.findMany({
            where: { id: { in: current.guarantors.map((g) => g.personId) } },
            select: { id: true, nombre: true },
          })
        : [];
      const [payer] = current
        ? await tx.$queryRaw<
            { nombre: string }[]
          >`SELECT nombre FROM rental_contract_payers(${current.id}::uuid) WHERE ended_at IS NULL ORDER BY created_at DESC,id DESC LIMIT 1`
        : [];
      return {
        fee: fee?.percentage ?? null,
        payouts,
        guarantors,
        payer: payer?.nombre ?? null,
        currentRent:
          current?.adjustments[0]?.amount ?? current?.monthlyRent ?? null,
        property: p,
        summary: summary ?? null,
        contracts,
        periods,
        owners: await owners(tx, id, day),
        services,
        documents:documents.map(d=>({...d,subject:subjects.find(p=>p.id===d.id)?.nombre??null})),
        assignment,
      };
    }),
  );
});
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

portfolioRoutes.get("/rental-upcoming", async (req, res) => {
  const day = rentalDay(),
    auth = req.auth!;
  res.json(
    await runWithRentalContext(auth, async (tx) => {
      const [data] = (await tx.$queryRaw`SELECT
   (SELECT count(*)::int FROM rental_charge_balances WHERE balance>0 AND due_date BETWEEN ${day}::date AND ${day}::date+7) AS charges,
   (SELECT count(*)::int FROM rental_contracts WHERE status='vigente' AND end_date BETWEEN ${day}::date AND ${day}::date+30) AS expiring,
   (SELECT count(*)::int FROM rental_contracts WHERE status='vigente' AND end_date BETWEEN ${day}::date AND ${day}::date+90 AND NOT EXISTS(SELECT FROM rental_contracts n WHERE n.renewed_from_id=rental_contracts.id)) AS renewal,
   (SELECT count(*)::int FROM (${propertySummary(auth, day)}) p WHERE occupancy='libre') AS free`) as Record<
        string,
        number
      >[];
      return data;
    }),
  );
});
portfolioRoutes.get("/rental-attention", async (req, res) => {
  const page = pagination.parse(req.query.page),
    day = rentalDay();
  const sql = Prisma.sql`SELECT 1 AS rank,'cobro_vencido' AS type,b.id,c.id AS contract_id,p.titulo AS property,t.nombre AS person,b.balance AS amount,b.currency,b.due_date AS since
 FROM rental_charge_balances b JOIN rental_contracts c ON c.id=b.contract_id JOIN properties p ON p.id=c.property_id LEFT JOIN rental_people t ON t.id=c.tenant_person_id WHERE b.balance>0 AND b.due_date<${day}::date
 UNION ALL SELECT CASE WHEN r.priority='urgente' THEN 2 ELSE 3 END,CASE WHEN r.priority='urgente' THEN 'solicitud_urgente' ELSE 'solicitud_sin_responder' END,r.id,r.contract_id,p.titulo,r.title,NULL,NULL,r.last_message_at::date
 FROM rental_requests r JOIN properties p ON p.id=r.property_id WHERE r.status NOT IN ('resuelta','cancelada') AND (r.priority='urgente' OR r.awaiting_team)
 UNION ALL SELECT 4,'ajuste_pendiente',c.id,c.id,p.titulo,NULL,NULL,c.currency,next.period::date
 FROM rental_contracts c JOIN properties p ON p.id=c.property_id JOIN LATERAL(SELECT * FROM rental_terms WHERE contract_id=c.id AND effective_period<=${day}::date ORDER BY effective_period DESC,created_at DESC,id DESC LIMIT 1) t ON TRUE
 LEFT JOIN LATERAL(SELECT max(effective_period) AS last_period FROM rental_adjustments WHERE contract_id=c.id) a ON TRUE
 JOIN LATERAL(SELECT min(d) AS period FROM generate_series(t.first_adjustment_period::timestamp,least(c.end_date,${day}::date)::timestamp, make_interval(months=>greatest(t.frequency_months,1))) d WHERE a.last_period IS NULL OR d>a.last_period) next ON next.period IS NOT NULL
 WHERE c.status='vigente' AND t.frequency_months>0
 UNION ALL SELECT 5,'pago_propietario_pendiente',b.id,c.id,p.titulo,o.nombre,b.paid,b.currency,b.period FROM rental_charge_balances b JOIN rental_contracts c ON c.id=b.contract_id JOIN properties p ON p.id=c.property_id LEFT JOIN rental_people o ON o.id=c.owner_person_id WHERE b.balance=0 AND NOT EXISTS(SELECT FROM rental_settlements s WHERE s.charge_id=b.id AND s.status='pagada')
 UNION ALL SELECT 6,'contrato_sin_activar',c.id,c.id,p.titulo,NULL,c.monthly_rent,c.currency,c.start_date FROM rental_contracts c JOIN properties p ON p.id=c.property_id WHERE c.status='borrador' AND c.deleted_at IS NULL`;
  res.json(
    await runWithRentalContext(req.auth!, (tx) =>
      paged(tx, sql, page, Prisma.sql`rank,since,id`),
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
