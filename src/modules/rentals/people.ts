import { Router } from "express";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { Prisma } from "@prisma/client";
import { runWithContext } from "../../lib/prisma.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { rentalDay } from "./billing.worker.js";
import { runWithRentalContext } from "./management-context.js";

export const rentalPeopleRoutes = Router();
rentalPeopleRoutes.use(["/rental-people", "/clients"], requireAuth, requireRole("admin", "agente"));

const personFields = z.object({
  nombre: z.string().trim().min(1).max(200),
  email: z.union([z.string().trim().email().max(320), z.literal("")]).optional(),
  telefono: z.string().trim().max(50).optional(),
  roles: z.array(z.enum(["propietario", "inquilino", "garante", "contacto", "comprador"]))
    .min(1).max(5).refine((items) => new Set(items).size === items.length, "No repitas roles.")
}).strict();
const updateFields = personFields.partial().refine((value) => Object.keys(value).length > 0, "Nada para actualizar.");
const listQuery = z.object({
  role: z.enum(["alquiler", "propietario", "inquilino", "garante", "contacto", "comprador"]).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(24)
});
const idParam = z.string().uuid();

function context(auth: AccessClaims) {
  if (!auth.tenantId) throw new ApiError("FORBIDDEN", "Se requiere una inmobiliaria.");
  return { tenantId: auth.tenantId, userId: auth.userId, rol: auth.rol };
}

type PersonSummary = {
  id: string; dni: string | null; cuit: string | null; vigentes: number;
  saldo: { currency: string; amount: string }[] | null; portal: "activo" | "pendiente" | "sin_invitar";
};

// Desde Alquileres (/rental-people) el Vendedor ve también a quienes participan
// en contratos de sus inmuebles; /clients conserva su alcance comercial.
const rentalScope = (url: string) => url.startsWith("/v1/rental-people") || url.startsWith("/rental-people");

rentalPeopleRoutes.get(["/rental-people", "/clients"], async (req, res) => {
  const query = listQuery.parse(req.query);
  const auth = req.auth!;
  const run = rentalScope(req.originalUrl) ? runWithRentalContext : runWithContext;
  const result = await run(context(auth), async (tx) => {
    const digits = query.q?.replace(/\D/g, "") ?? "";
    const where: Prisma.RentalPersonWhereInput = {
      ...(query.role === "alquiler" ? { roles: { hasSome: ["inquilino", "propietario", "garante"] } } : query.role ? { roles: { has: query.role } } : {}),
      ...(query.q ? { OR: [
        { nombre: { contains: query.q, mode: "insensitive" as const } },
        { email: { contains: query.q, mode: "insensitive" as const } },
        ...(digits.length >= 3 ? [{ fic_profiles: { some: { OR: [{ dni: { contains: digits } }, { cuit: { contains: digits } }] } } }] : [])
      ] } : {})
    };
    const [data, total] = await Promise.all([
      tx.rentalPerson.findMany({ where, orderBy: [{ nombre: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit, take: query.limit }),
      tx.rentalPerson.count({ where })
    ]);
    const ids = data.map((p) => p.id);
    const today = rentalDay();
    // Contratos vigentes donde participa, deuda exigible como inquilino y estado del portal (solo Admin).
    const summaries = ids.length ? await tx.$queryRaw<PersonSummary[]>`
      SELECT rp.id, fp.dni, fp.cuit,
        (SELECT count(DISTINCT c.id)::int FROM rental_contracts c WHERE c.status = 'vigente' AND c.deleted_at IS NULL AND (
          rp.id IN (c.owner_person_id, c.tenant_person_id)
          OR EXISTS (SELECT FROM rental_guarantors g WHERE g.contract_id = c.id AND g.person_id = rp.id)
          OR EXISTS (SELECT FROM fic_payers f WHERE f.contract_id = c.id AND f.person_id = rp.id AND f.ended_at IS NULL))) AS vigentes,
        (SELECT json_agg(json_build_object('currency', x.currency, 'amount', x.amount::text) ORDER BY x.currency)
          FROM (SELECT b.currency::text AS currency, sum(b.balance) AS amount FROM rental_charge_balances b
            JOIN rental_contracts c ON c.id = b.contract_id
            WHERE c.tenant_person_id = rp.id AND c.deleted_at IS NULL AND b.balance > 0 AND b.due_date <= ${today}::date
            GROUP BY b.currency) x) AS saldo,
        CASE WHEN EXISTS (SELECT FROM rental_portal_accesses a WHERE a.person_id = rp.id AND a.active) THEN 'activo'
          WHEN EXISTS (SELECT FROM rental_portal_invitations i WHERE i.person_id = rp.id AND i.accepted_at IS NULL AND i.expires_at > now()) THEN 'pendiente'
          ELSE 'sin_invitar' END AS portal
      FROM rental_people rp LEFT JOIN fic_profiles fp ON fp.person_id = rp.id
      WHERE rp.id = ANY(${ids}::uuid[])` : [];
    const byId = new Map(summaries.map((s) => [s.id, s]));
    return { data: data.map((p) => {
      const s = byId.get(p.id);
      // Para el Vendedor, las partes que no cargó se proyectan solo con su identidad contractual.
      const own = auth.rol === "admin" || p.createdById === auth.userId;
      return { ...p, dni: own ? s?.dni ?? null : null, cuit: own ? s?.cuit ?? null : null, vigentes: s?.vigentes ?? 0, saldo: s?.saldo ?? [],
        // El Vendedor no tiene acceso a los accesos del portal: no se informa.
        portal: auth.rol === "admin" ? s?.portal ?? "sin_invitar" : null };
    }), meta: { page: query.page, limit: query.limit, total } };
  });
  res.json(result);
});

// Ficha de persona → Alquileres (plan §6.8): contratos donde participa y con
// qué rol, e inmuebles de los que es titular con su porcentaje vigente.
rentalPeopleRoutes.get("/rental-people/:id/rentals", async (req, res) => {
  const id = idParam.parse(req.params.id);
  const today = rentalDay();
  const result = await runWithRentalContext(context(req.auth!), async (tx) => {
    if (!await tx.rentalPerson.findUnique({ where: { id }, select: { id: true } })) throw new ApiError("NOT_FOUND", "La persona no existe.");
    const [contracts, properties] = await Promise.all([
      tx.$queryRaw<Record<string, unknown>[]>`
        SELECT c.id, c.status::text, c.start_date, c.end_date, c.termination_date, c.currency::text, c.deleted_at,
          p.id AS property_id, p.titulo AS property, t.nombre AS tenant,
          c.tenant_person_id = ${id}::uuid AS inquilino, c.owner_person_id = ${id}::uuid AS propietario,
          EXISTS (SELECT FROM rental_guarantors g WHERE g.contract_id = c.id AND g.person_id = ${id}::uuid) AS garante,
          EXISTS (SELECT FROM fic_payers f WHERE f.contract_id = c.id AND f.person_id = ${id}::uuid AND f.ended_at IS NULL) AS pagador,
          (SELECT s.percentage::text FROM rental_owner_shares s WHERE s.person_id = ${id}::uuid AND s.version_id = (
            SELECT v.id FROM rental_ownership_versions v WHERE v.property_id = c.property_id AND v.effective_date <= ${today}::date
            ORDER BY v.effective_date DESC LIMIT 1)) AS percentage,
          CASE WHEN c.tenant_person_id = ${id}::uuid THEN (SELECT coalesce(sum(b.balance), 0)::text FROM rental_charge_balances b
            WHERE b.contract_id = c.id AND b.balance > 0 AND b.due_date <= ${today}::date) END AS saldo
        FROM rental_contracts c JOIN properties p ON p.id = c.property_id LEFT JOIN rental_people t ON t.id = c.tenant_person_id
        WHERE c.deleted_at IS NULL AND (${id}::uuid IN (c.owner_person_id, c.tenant_person_id)
          OR EXISTS (SELECT FROM rental_guarantors g WHERE g.contract_id = c.id AND g.person_id = ${id}::uuid)
          OR EXISTS (SELECT FROM fic_payers f WHERE f.contract_id = c.id AND f.person_id = ${id}::uuid AND f.ended_at IS NULL)
          OR EXISTS (SELECT FROM rental_owner_shares s JOIN rental_ownership_versions v ON v.id = s.version_id
            WHERE s.person_id = ${id}::uuid AND v.property_id = c.property_id))
        ORDER BY (c.status = 'vigente') DESC, c.start_date DESC, c.id`,
      tx.$queryRaw<Record<string, unknown>[]>`
        SELECT p.id, p.titulo, p.direccion, s.percentage::text, s.capacity, s.contact, v.effective_date,
          (SELECT c.id FROM rental_contracts c WHERE c.property_id = p.id AND c.status = 'vigente' AND c.deleted_at IS NULL
            ORDER BY c.start_date DESC LIMIT 1) AS contract_id
        FROM rental_owner_shares s JOIN rental_ownership_versions v ON v.id = s.version_id JOIN properties p ON p.id = v.property_id
        WHERE s.person_id = ${id}::uuid AND v.id = (SELECT v2.id FROM rental_ownership_versions v2 WHERE v2.property_id = v.property_id
          AND v2.effective_date <= ${today}::date ORDER BY v2.effective_date DESC LIMIT 1)
        ORDER BY p.titulo, p.id`
    ]);
    return { contracts, properties };
  });
  res.json(result);
});

rentalPeopleRoutes.post(["/rental-people", "/clients"], async (req, res) => {
  const body = personFields.parse(req.body);
  const auth = req.auth!;
  const person = await runWithContext(context(auth), (tx) => tx.rentalPerson.create({ data: {
    tenantId: auth.tenantId!, createdById: auth.userId,
    nombre: body.nombre, email: body.email || null, telefono: body.telefono || null,
    roles: body.roles
  } }));
  res.status(201).json({ person });
});

rentalPeopleRoutes.get(["/rental-people/:id", "/clients/:id"], async (req, res) => {
  const id = idParam.parse(req.params.id);
  const run = rentalScope(req.originalUrl) ? runWithRentalContext : runWithContext;
  const person = await run(context(req.auth!), (tx) => tx.rentalPerson.findUnique({ where: { id }, include: {
    ownedContracts: { include: { property: { select: { id: true, titulo: true } } }, orderBy: { createdAt: "desc" } },
    occupiedContracts: { include: { property: { select: { id: true, titulo: true } } }, orderBy: { createdAt: "desc" } },
    commercialLinks: { include: { lead: { select: { id: true, nombre: true, estado: true, createdAt: true,
      property: { select: { id: true, titulo: true } } } } }, orderBy: { createdAt: "desc" } }
  } }));
  if (!person) throw new ApiError("NOT_FOUND", "La persona no existe.");
  res.json({ person });
});

rentalPeopleRoutes.patch(["/rental-people/:id", "/clients/:id"], async (req, res) => {
  const id = idParam.parse(req.params.id);
  const body = updateFields.parse(req.body);
  const person = await runWithContext(context(req.auth!), async (tx) => {
    const { count } = await tx.rentalPerson.updateMany({ where: { id }, data: {
      ...body,
      ...(body.email !== undefined ? { email: body.email || null } : {}),
      ...(body.telefono !== undefined ? { telefono: body.telefono || null } : {})
    } });
    if (!count) throw new ApiError("NOT_FOUND", "La persona no existe.");
    return tx.rentalPerson.findUniqueOrThrow({ where: { id } });
  });
  res.json({ person });
});

rentalPeopleRoutes.use("/clients", requireRole("admin"));

// Opciones paginadas: se vincula por ID, nunca por coincidencia de nombre/email.
rentalPeopleRoutes.get("/clients/:id/operation-candidates", async (req, res) => {
  const id = idParam.parse(req.params.id);
  const query = listQuery.parse(req.query);
  const result = await runWithContext(context(req.auth!), async (tx) => {
    if (!await tx.rentalPerson.findUnique({ where: { id } })) throw new ApiError("NOT_FOUND", "El cliente no existe.");
    const where = { clientLinks: { none: { personId: id } }, ...(query.q ? { OR: [
      { nombre: { contains: query.q, mode: "insensitive" as const } },
      { email: { contains: query.q, mode: "insensitive" as const } }
    ] } : {}) };
    const [data, total] = await Promise.all([
      tx.lead.findMany({ where, select: { id: true, nombre: true, email: true, estado: true,
        property: { select: { titulo: true } } }, orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit, take: query.limit }), tx.lead.count({ where })
    ]);
    return { data, meta: { page: query.page, limit: query.limit, total } };
  });
  res.json(result);
});

rentalPeopleRoutes.post("/clients/:id/operations", async (req, res) => {
  const personId = idParam.parse(req.params.id);
  const { lead_id: leadId } = z.object({ lead_id: idParam }).strict().parse(req.body);
  await runWithContext(context(req.auth!), async (tx) => {
    const [person, lead] = await Promise.all([
      tx.rentalPerson.findUnique({ where: { id: personId } }), tx.lead.findUnique({ where: { id: leadId } })
    ]);
    if (!person || !lead) throw new ApiError("NOT_FOUND", "El cliente o la operación no existe.");
    await tx.clientOperation.createMany({ data: { personId, leadId, tenantId: req.auth!.tenantId! }, skipDuplicates: true });
  });
  res.status(201).json({ ok: true });
});

rentalPeopleRoutes.delete("/clients/:id/operations/:leadId", async (req, res) => {
  const personId = idParam.parse(req.params.id);
  const leadId = idParam.parse(req.params.leadId);
  await runWithContext(context(req.auth!), async (tx) => {
    if (!await tx.rentalPerson.findUnique({ where: { id: personId } })) throw new ApiError("NOT_FOUND", "El cliente no existe.");
    await tx.clientOperation.deleteMany({ where: { personId, leadId } });
  });
  res.json({ ok: true });
});

rentalPeopleRoutes.get("/clients/operations/:leadId/people", async (req, res) => {
  const leadId = idParam.parse(req.params.leadId);
  const data = await runWithContext(context(req.auth!), async (tx) => {
    if (!await tx.lead.findUnique({ where: { id: leadId } })) throw new ApiError("NOT_FOUND", "La operación no existe.");
    return tx.clientOperation.findMany({ where: { leadId }, select: { person: { select: { id: true, nombre: true, roles: true } } } });
  });
  res.json({ data });
});
