import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { completePerson, createPerson, missingData, newPerson, payerSchema, setPayer } from "./contract-people.js";
import { buscarPropiedades } from "./matches.js";
import { cerrarImportacion } from "./imports.js";
import { inicioDeCobro, openingSchema, ponerAlDia, prepararApertura } from "./opening.js";
import { displayStatus, owners as ownersOf, ownershipSchema, saveOwners } from "./portfolio.js";
import { termsOrder, termsSchema } from "./terms.js";
import { randomUUID } from "node:crypto";
import { config } from "../../config.js";
import { TIPOS_FILTRO, tipoDeAlta } from "../../lib/property-opciones.js";
import { ETIQUETAS } from "../properties/completitud.js";
import { faltantesParaEstado } from "../properties/service.js";
import { reservarCupo } from "../properties/cupo.js";
import { ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";
import { runWithRentalContext } from "./management-context.js";
import { recordActivity, withActivity } from "./activity.js";
import { deleteRentalPdf } from "../../lib/rental-documents-storage.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import type { AccessClaims } from "../../lib/tokens.js";

export const rentalContractRoutes = Router();
rentalContractRoutes.use("/rental-contracts", requireAuth, requireRole("admin", "agente"));

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Usá una fecha válida.")
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value, "Usá una fecha válida.");
const money = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "Ingresá un importe con hasta dos decimales.")
  .refine((value) => /[1-9]/.test(value), "El importe debe ser mayor que cero.");

const contractFields = z.object({
  property_id: z.string().uuid(),
  owner_person_id: z.string().uuid(),
  tenant_person_id: z.string().uuid(),
  start_date: dateField,
  end_date: dateField,
  monthly_rent: money,
  currency: z.enum(["ARS", "USD"]),
  due_day: z.number().int().min(1).max(30)
}).strict();

export const createContractSchema = contractFields.refine((data) => data.end_date > data.start_date, {
  message: "La fecha de fin debe ser posterior al inicio.", path: ["end_date"]
}).refine((data) => data.owner_person_id !== data.tenant_person_id, {
  message: "Propietario e inquilino deben ser personas distintas.", path: ["tenant_person_id"]
});
const editContractSchema = contractFields.partial().refine((data) => Object.keys(data).length > 0, "Nada para actualizar.");
const noteSchema = z.object({ note: z.string().trim().min(5).max(1000) }).strict();

const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  q: z.string().trim().max(160).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(24)
});
const details = {
  property: { select: { id: true, titulo: true, slug: true, managed: true, direccion: true, administrationOnly: true, estado: true } },
  owner: { select: { id: true, nombre: true } },
  tenantPerson: { select: { id: true, nombre: true } }
} as const;

function context(auth: AccessClaims) {
  if (!auth.tenantId) throw new ApiError("FORBIDDEN", "Se requiere una inmobiliaria.");
  return { tenantId: auth.tenantId, userId: auth.userId, rol: auth.rol };
}

async function validateParties(tx: Tx, body: z.infer<typeof contractFields>, auth: AccessClaims, previous?: { ownerPersonId: string; tenantPersonId: string }) {
  const [property, owner, tenantPerson] = await Promise.all([
    tx.property.findUnique({ where: { id: body.property_id, ...(auth.rol === "agente" ? { userId: auth.userId } : {}) }, select: { id: true, operacion: true, managed: true } }),
    tx.rentalPerson.findUnique({ where: { id: body.owner_person_id, ...(auth.rol === "agente" && previous?.ownerPersonId !== body.owner_person_id ? { createdById: auth.userId } : {}) }, select: { id: true, roles: true } }),
    tx.rentalPerson.findUnique({ where: { id: body.tenant_person_id, ...(auth.rol === "agente" && previous?.tenantPersonId !== body.tenant_person_id ? { createdById: auth.userId } : {}) }, select: { id: true, roles: true } })
  ]);
  if (!property || !owner || !tenantPerson) throw new ApiError("NOT_FOUND", "La propiedad o persona no existe.");
  if (!property.managed && property.operacion !== "alquiler" && property.operacion !== "ambos") {
    throw new ApiError("VALIDATION_ERROR", "La propiedad no admite alquiler.");
  }
  if (!owner.roles.includes("propietario") || !tenantPerson.roles.includes("inquilino")) {
    throw new ApiError("VALIDATION_ERROR", "Asigná una persona propietaria y otra inquilina.");
  }
  return { property, owner, tenantPerson };
}

function dateOnly(date: Date) { return date.toISOString().slice(0, 10); }
function todayLocal() {
  return new Date(Date.now() + config.TZ_OFFSET_HORAS * 3_600_000).toISOString().slice(0, 10);
}
function snapshot(contract: {
  propertyId: string; ownerPersonId: string; tenantPersonId: string;
  startDate: Date; endDate: Date; monthlyRent: Prisma.Decimal;
  currency: "ARS" | "USD"; dueDay: number;
}) {
  return {
    property_id: contract.propertyId,
    owner_person_id: contract.ownerPersonId,
    tenant_person_id: contract.tenantPersonId,
    start_date: dateOnly(contract.startDate), end_date: dateOnly(contract.endDate),
    monthly_rent: contract.monthlyRent.toFixed(2), currency: contract.currency,
    due_day: contract.dueDay
  };
}

// B-3: listado de contratos con filtro de estado, conteos y propietarios.
const statusFilter = z.enum(["vigente", "borrador", "finalizado", "rescindido", "eliminado", "todos",
  // Valores anteriores, aceptados por compatibilidad.
  "sin_activar", "por_comenzar", "por_vencer"]);
const contractListQuery = listQuery.extend({
  status: statusFilter.optional(),
  pago_del_mes: z.enum(["al_dia", "pendiente", "vencido"]).optional(),
  vence_en_dias: z.coerce.number().int().min(0).max(365).optional(),
  responsable: z.string().uuid().optional(),
  property_id: z.string().uuid().optional(),
  deuda: z.literal("true").optional(),
  renovar: z.literal("true").optional()
});

type ContractRow = {
  id: string; status: string; display_status: string; start_date: Date; end_date: Date; days_to_end: number;
  monthly_rent: string; current_rent: string; currency: string; due_day: number; deposit: string | null;
  property_id: string; property_title: string; property_address: string | null; property_user_id: string | null;
  tenant_person_id: string; tenant_name: string | null; owner_person_id: string; owner_name: string | null;
  owners: string[] | null; payment_status: string | null; created_by_id: string; created_at: Date;
  termination_date: Date | null; terminated_by: string | null; deleted_at: Date | null; delete_reason: string | null;
  closed_at: Date | null;
};

function statusClause(status: z.infer<typeof statusFilter> | undefined, day: string) {
  switch (status) {
    case "vigente": return Prisma.sql`c.deleted_at IS NULL AND c.status = 'vigente'`;
    case "borrador": case "sin_activar": return Prisma.sql`c.deleted_at IS NULL AND c.status = 'borrador'`;
    case "finalizado": return Prisma.sql`c.status = 'finalizado'`;
    case "rescindido": return Prisma.sql`c.status = 'rescindido'`;
    case "eliminado": return Prisma.sql`c.deleted_at IS NOT NULL`;
    case "por_comenzar": case "por_vencer": return Prisma.sql`c.deleted_at IS NULL AND ${displayStatus(day)} = ${status}`;
    default: return Prisma.sql`c.deleted_at IS NULL`;
  }
}

const paymentStatus = (day: string) => Prisma.sql`(SELECT CASE WHEN sum(balance) = 0 THEN 'pagado'
    WHEN bool_or(balance > 0 AND due_date < ${day}::date) THEN 'vencido' WHEN sum(paid) > 0 THEN 'parcial' ELSE 'pendiente' END
  FROM rental_charge_balances WHERE contract_id = c.id AND period = date_trunc('month', ${day}::date)::date HAVING count(*) > 0)`;

rentalContractRoutes.get("/rental-contracts", async (req, res) => {
  const q = contractListQuery.parse(req.query);
  const auth = req.auth!;
  if (q.status === "eliminado" && auth.rol !== "admin") throw new ApiError("FORBIDDEN", "Solo el administrador ve los borradores eliminados.");
  const day = todayLocal();
  const month = `${day.slice(0, 7)}-01`;
  const secondary = [Prisma.sql`true`];
  if (q.q) secondary.push(Prisma.sql`concat_ws(' ', p.titulo, p.direccion, o.nombre, t.nombre, (
      SELECT string_agg(rp.nombre, ' ') FROM rental_owner_shares s JOIN rental_people rp ON rp.id = s.person_id
      WHERE s.version_id = cv.id)) ILIKE ${"%" + q.q + "%"}`);
  if (q.property_id) secondary.push(Prisma.sql`c.property_id = ${q.property_id}::uuid`);
  if (q.vence_en_dias !== undefined) secondary.push(Prisma.sql`c.status = 'vigente' AND c.end_date BETWEEN ${day}::date AND ${day}::date + ${q.vence_en_dias}::int`);
  if (q.renovar) secondary.push(Prisma.sql`NOT EXISTS (SELECT FROM rental_contracts next WHERE next.renewed_from_id = c.id AND next.deleted_at IS NULL)`);
  if (q.deuda) secondary.push(Prisma.sql`EXISTS (SELECT FROM rental_charge_balances b WHERE b.contract_id = c.id AND b.due_date < ${day}::date AND b.balance > 0)`);
  if (q.pago_del_mes) secondary.push(q.pago_del_mes === "al_dia" ? Prisma.sql`${paymentStatus(day)} = 'pagado'`
    : q.pago_del_mes === "vencido" ? Prisma.sql`${paymentStatus(day)} = 'vencido'`
    : Prisma.sql`${paymentStatus(day)} IN ('pendiente', 'parcial')`);
  if (q.responsable && auth.rol === "admin") secondary.push(Prisma.sql`p.user_id = ${q.responsable}::uuid`);
  const from = Prisma.sql`FROM rental_contracts c
    JOIN properties p ON p.id = c.property_id
    LEFT JOIN rental_people o ON o.id = c.owner_person_id
    LEFT JOIN rental_people t ON t.id = c.tenant_person_id
    LEFT JOIN LATERAL (SELECT v.id FROM rental_ownership_versions v WHERE v.property_id = c.property_id
      AND v.effective_date <= ${day}::date ORDER BY v.effective_date DESC, v.created_at DESC LIMIT 1) cv ON true`;
  const where = Prisma.join([...secondary, statusClause(q.status, day)], " AND ");
  const order = q.status === "eliminado" ? Prisma.sql`c.deleted_at DESC, c.id`
    : q.status === "finalizado" || q.status === "rescindido" ? Prisma.sql`coalesce(c.termination_date, c.end_date) DESC, c.id`
    : Prisma.sql`c.end_date, c.id`;
  const result = await runWithRentalContext(context(auth), async (tx) => {
    const [rows, counts] = await Promise.all([
      tx.$queryRaw<ContractRow[]>`SELECT c.id, c.status::text, CASE WHEN c.deleted_at IS NOT NULL THEN 'eliminado'
          WHEN c.status = 'vigente' AND c.start_date > ${day}::date THEN 'por_comenzar' ELSE c.status::text END AS display_status,
        c.start_date, c.end_date, (c.end_date - ${day}::date)::int AS days_to_end, c.monthly_rent::text,
        coalesce((SELECT a.amount FROM rental_adjustments a WHERE a.contract_id = c.id AND a.effective_period <= ${month}::date
          ORDER BY a.effective_period DESC LIMIT 1), c.monthly_rent)::text AS current_rent,
        c.currency::text, c.due_day, c.deposit::text, c.property_id, p.titulo AS property_title, p.direccion AS property_address,
        p.user_id AS property_user_id, c.tenant_person_id, t.nombre AS tenant_name, c.owner_person_id, o.nombre AS owner_name,
        (SELECT array_agg(rp.nombre ORDER BY s.percentage DESC, rp.nombre) FROM rental_owner_shares s
          JOIN rental_people rp ON rp.id = s.person_id WHERE s.version_id = cv.id) AS owners,
        ${paymentStatus(day)} AS payment_status, c.created_by_id, c.created_at, c.termination_date, c.terminated_by,
        c.deleted_at, c.delete_reason, c.closed_at
        ${from} WHERE ${where} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      tx.$queryRaw<{ vigente: number; borrador: number; finalizado: number; rescindido: number; eliminado: number; todos: number; filtered: number }[]>`SELECT
        count(*) FILTER (WHERE c.deleted_at IS NULL AND c.status = 'vigente')::int AS vigente,
        count(*) FILTER (WHERE c.deleted_at IS NULL AND c.status = 'borrador')::int AS borrador,
        count(*) FILTER (WHERE c.status = 'finalizado')::int AS finalizado,
        count(*) FILTER (WHERE c.status = 'rescindido')::int AS rescindido,
        count(*) FILTER (WHERE c.deleted_at IS NOT NULL)::int AS eliminado,
        count(*) FILTER (WHERE c.deleted_at IS NULL)::int AS todos,
        count(*) FILTER (WHERE ${statusClause(q.status, day)})::int AS filtered
        ${from} WHERE ${Prisma.join(secondary, " AND ")}`
    ]);
    return { rows, counts: counts[0]! };
  });
  const { filtered, ...counts } = result.counts;
  res.json({
    data: result.rows.map((r) => ({
      id: r.id, status: r.status, display_status: r.display_status,
      startDate: r.start_date, endDate: r.end_date, days_to_end: r.days_to_end,
      monthlyRent: new Prisma.Decimal(r.monthly_rent).toString(), currentRent: new Prisma.Decimal(r.current_rent).toString(),
      currency: r.currency, dueDay: r.due_day, deposit: r.deposit === null ? null : new Prisma.Decimal(r.deposit).toString(),
      property: { id: r.property_id, titulo: r.property_title, direccion: r.property_address },
      tenantPerson: { id: r.tenant_person_id, nombre: r.tenant_name ?? "—" },
      owner: { id: r.owner_person_id, nombre: r.owner_name ?? "—" },
      owners: r.owners?.length ? r.owners : r.owner_name ? [r.owner_name] : [],
      payment_status: r.payment_status, createdById: r.created_by_id, createdAt: r.created_at,
      terminationDate: r.termination_date, terminatedBy: r.terminated_by, closedAt: r.closed_at,
      deletedAt: r.deleted_at, deleteReason: r.delete_reason,
      responsableId: r.property_user_id
    })),
    counts: auth.rol === "admin" ? counts : { ...counts, eliminado: undefined },
    meta: { page: q.page, limit: q.limit, total: filtered }
  });
});

// Alta de contrato. Además de personas y propiedad existentes, acepta lo que
// carga el asistente «Nuevo alquiler» (plan §6.4), todo en una transacción:
// propiedad nueva (B-9), propietarios, inquilino y garantes nuevos, y «Crear y
// activar». Si algo falla, no queda nada a medio crear.
const newProperty = z.object({
  titulo: z.string().trim().min(3, "El título necesita al menos 3 caracteres.").max(160),
  direccion: z.string().trim().min(3, "Ingresá la dirección.").max(300),
  // `monoambiente` (pantallas viejas) se guarda como departamento.
  tipo: z.enum(TIPOS_FILTRO).transform(tipoDeAlta),
  // Localidad y barrio: para ubicarla en listados, reportes y el mensaje al equipo.
  ciudad: z.string().trim().max(120).optional(),
  zona: z.string().trim().max(120).optional(),
  publicar: z.boolean().default(false)
}).strict();
const wizardShare = z.object({
  person_id: z.string().uuid().optional(),
  nueva: newPerson.optional(),
  percentage: z.coerce.number().positive().max(100).multipleOf(0.01),
  capacity: z.enum(["titular", "condómino", "apoderado", "heredero"]).default("titular"),
  contact: z.boolean()
}).refine((share) => Boolean(share.person_id) !== Boolean(share.nueva), "Elegí una persona o cargá una nueva.");
const wizardOwnership = z.object({ effective_date: dateField, shares: z.array(wizardShare).min(1).max(20) });
const createExtras = z.object({
  guarantor_ids: z.array(z.string().uuid()).max(20).default([]),
  nuevos_garantes: z.array(newPerson).max(10).default([]),
  payer: payerSchema.optional(),
  condiciones: termsSchema.optional(),
  nuevo_inquilino: newPerson.optional(),
  nueva_propiedad: newProperty.optional(),
  titularidad: wizardOwnership.optional(),
  deposito: money.optional(),
  deposito_moneda: z.enum(["ARS", "USD"]).optional(),
  // Cómo se cobra un mes que el contrato no cubre entero, y el importe del primero si se pactó otro.
  meses_incompletos: z.enum(["proporcional", "completo"]).optional(),
  primer_importe: money.optional(),
  situacion: openingSchema.optional(),
  // Datos que le faltaban a una ficha ya registrada. No pisan lo que tiene.
  completar: z.array(missingData).max(30).default([]),
  // PDF importado del que salieron los datos.
  importacion: z.string().uuid().optional(),
  activar: z.object({ note: z.string().trim().min(5).max(1000) }).strict().optional()
});

rentalContractRoutes.post("/rental-contracts", async (req, res) => {
  const { guarantor_ids, nuevos_garantes, payer, condiciones, nuevo_inquilino, nueva_propiedad, titularidad, deposito, deposito_moneda,
    meses_incompletos, primer_importe, situacion, completar, importacion, activar, ...fields } = req.body ?? {};
  const extras = createExtras.parse({ guarantor_ids, nuevos_garantes, payer, condiciones, nuevo_inquilino, nueva_propiedad, titularidad, deposito, deposito_moneda,
    meses_incompletos, primer_importe, situacion, completar, importacion, activar });
  const auth = req.auth!;
  let contract;
  try {
    contract = await runWithRentalContext(context(auth), async (tx) => {
      let propertyId = fields.property_id as string | undefined;
      for (const data of extras.completar) await completePerson(tx, auth, data);
      if (extras.nueva_propiedad) {
        const { publicar, ciudad, zona, ...data } = extras.nueva_propiedad;
        const [repetida] = await buscarPropiedades(tx, auth, data.direccion, ciudad);
        if (repetida?.exact) throw new ApiError("CONFLICT", `Ya está cargada como «${repetida.titulo}». Elegila de la lista o agregá piso o departamento a la dirección.`);
        await reservarCupo(tx, auth.tenantId!);
        // El precio publicado arranca con el alquiler del contrato (antes quedaba en 0).
        const rent = Number(fields.monthly_rent);
        const created = await tx.property.create({ data: { ...data,
          ciudad: ciudad || null, zona: zona || null,
          tenantId: auth.tenantId!, userId: auth.userId, slug: `administracion-${randomUUID()}`,
          managed: true, administrationOnly: !publicar, estado: publicar ? "pausado" : "privado",
          operacion: "alquiler", precio: Number.isFinite(rent) && rent > 0 ? rent : 0,
          moneda: fields.currency === "USD" ? "USD" : "ARS" }, select: { id: true } });
        propertyId = created.id;
      }
      // Titularidad: personas existentes o nuevas, con el interlocutor como propietario del contrato.
      let ownership: z.infer<typeof ownershipSchema> | undefined;
      if (extras.titularidad) {
        const shares = [];
        for (const share of extras.titularidad.shares) {
          const personId = share.nueva ? await createPerson(tx, auth, share.nueva, "propietario") : share.person_id!;
          if (!share.nueva) await ensureRole(tx, auth, personId, "propietario");
          shares.push({ person_id: personId, percentage: share.percentage, capacity: share.capacity, contact: share.contact });
        }
        ownership = ownershipSchema.parse({ effective_date: extras.titularidad.effective_date, shares });
      }
      const ownerId = fields.owner_person_id ?? ownership?.shares.find((s) => s.contact)?.person_id;
      // Una persona ya registrada con otro rol (por ejemplo, propietaria) también puede alquilar.
      if (!extras.nuevo_inquilino && z.string().uuid().safeParse(fields.tenant_person_id).success)
        await ensureRole(tx, auth, fields.tenant_person_id, "inquilino");
      const tenantId = extras.nuevo_inquilino ? await createPerson(tx, auth, extras.nuevo_inquilino, "inquilino") : fields.tenant_person_id;
      const body = createContractSchema.parse({ ...fields, property_id: propertyId, owner_person_id: ownerId, tenant_person_id: tenantId });
      const { property, owner, tenantPerson } = await validateParties(tx, body, auth);
      await tx.property.update({ where: { id: property.id }, data: { managed: true } });
      if (ownership) await saveOwners(tx, auth, property.id, ownership);
      const startDate = new Date(`${body.start_date}T00:00:00Z`), endDate = new Date(`${body.end_date}T00:00:00Z`);
      const opening = extras.situacion && prepararApertura(extras.situacion, { startDate, endDate });
      // El alquiler cargado es el actual: los ajustes anteriores ya están incluidos.
      if (opening && extras.condiciones?.first_adjustment_period && extras.condiciones.first_adjustment_period < todayLocal().slice(0, 7))
        throw new ApiError("VALIDATION_ERROR", "El contrato ya empezó: indicá el próximo ajuste, desde el mes actual en adelante.");
      const draft = await tx.rentalContract.create({ data: {
        tenantId: auth.tenantId!, createdById: auth.userId,
        propertyId: property.id, ownerPersonId: owner.id, tenantPersonId: tenantPerson.id,
        startDate, endDate, monthlyRent: body.monthly_rent, currency: body.currency, dueDay: body.due_day,
        partialMonths: extras.meses_incompletos, firstAmount: extras.primer_importe, opening
      }, select: { id: true } });
      const guarantors = new Set(extras.guarantor_ids);
      for (const person of extras.nuevos_garantes) guarantors.add(await createPerson(tx, auth, person, "garante"));
      for (const id of guarantors) {
        if (id === tenantPerson.id) throw new ApiError("VALIDATION_ERROR", "El inquilino no puede ser su propio garante.");
        await ensureRole(tx, auth, id, "garante");
        await tx.rentalGuarantor.create({ data: { tenantId: auth.tenantId!, contractId: draft.id, personId: id } });
      }
      if (extras.payer) await setPayer(tx, auth, draft.id, extras.payer);
      if (extras.deposito) await tx.$executeRaw`UPDATE rental_contracts SET deposit=${extras.deposito}::numeric,
        deposit_currency=${extras.deposito_moneda ?? fields.currency ?? "ARS"}::moneda_enum WHERE id=${draft.id}::uuid`;
      if (extras.condiciones) {
        const t = extras.condiciones;
        await tx.rentalTerms.create({ data: { tenantId: auth.tenantId!, createdById: auth.userId, contractId: draft.id,
          commissionRate: t.commission_rate, commissionBasis: t.commission_basis, adjustmentMethod: t.adjustment_method, frequencyMonths: t.frequency_months,
          effectivePeriod: new Date(t.effective_period + "-01"), firstAdjustmentPeriod: t.first_adjustment_period ? new Date(t.first_adjustment_period + "-01") : null,
          fixedPercent: t.fixed_percent, note: t.note } });
      }
      if (extras.importacion) await cerrarImportacion(tx, extras.importacion, draft.id);
      if (extras.activar) await activateDraft(tx, auth, draft.id, extras.activar.note);
      return tx.rentalContract.findUniqueOrThrow({ where: { id: draft.id }, include: details });
    });
  } catch (error) {
    if (duplicateVigente(error)) throw new ApiError("CONFLICT", "La propiedad ya tiene un contrato vigente.");
    throw error;
  }
  res.status(201).json({ contract });
});

/** Suma un rol a una persona disponible para quien opera (el vendedor, solo las que cargó). */
async function ensureRole(tx: Tx, auth: AccessClaims, id: string, role: "propietario" | "inquilino" | "garante") {
  const person = await tx.rentalPerson.findUnique({ where: { id, ...(auth.rol === "agente" ? { createdById: auth.userId } : {}) }, select: { roles: true } });
  if (!person) throw new ApiError("NOT_FOUND", `${role[0]!.toUpperCase()}${role.slice(1)} no disponible.`);
  if (!person.roles.includes(role)) await tx.rentalPerson.update({ where: { id }, data: { roles: { push: role } } });
}

rentalContractRoutes.get("/rental-contracts/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const contract = await runWithRentalContext(context(req.auth!), (tx) => tx.rentalContract.findUnique({
    where: { id }, include: { ...details,
      property: { select: { ...details.property.select, images: { select: { url: true },
        orderBy: [{ esPortada: "desc" }, { orden: "asc" }, { id: "asc" }], take: 1 } } },
      owner: { select: { id: true, nombre: true, createdById: true } }, tenantPerson: { select: { id: true, nombre: true, createdById: true } }, terms: { where: { effectivePeriod: { lte: new Date(`${todayLocal().slice(0, 7)}-01T00:00:00Z`) } }, orderBy: [{ effectivePeriod: "desc" }, { createdAt: "desc" }, { id: "desc" }], take: 1 }, adjustments: { where: { effectivePeriod: { lte: new Date(`${todayLocal().slice(0, 7)}-01T00:00:00Z`) } }, orderBy: { effectivePeriod: "desc" }, take: 1 } }
  }));
  if (!contract) throw new ApiError("NOT_FOUND", "El contrato no existe.");
  const [account] = await runWithRentalContext(context(req.auth!), tx => tx.$queryRaw<{outstanding:string;nextDue:string|null}[]>`SELECT coalesce(sum(balance),0)::text AS outstanding,min(due_date) FILTER(WHERE balance>0)::text AS "nextDue" FROM rental_charge_balances WHERE contract_id=${id}::uuid`);
  const { adjustments, owner, tenantPerson, property: { images, ...property }, ...record } = contract;
  const party = ({ id, nombre, createdById }: typeof owner) => ({ id, nombre, canOpenProfile: req.auth!.rol === "admin" || createdById === req.auth!.userId });
  // Datos de lectura de la ficha (plan §6.3): titularidad vigente, garantes,
  // pagador, responsable y categoría de honorarios de la propiedad.
  const day = todayLocal();
  const extra = await runWithRentalContext(context(req.auth!), async (tx) => {
    const [owners, guarantors, payers, responsible, fee, deposit] = await Promise.all([
      ownersOf(tx, contract.propertyId, day),
      tx.$queryRaw<{ id: string; nombre: string; created_by_id: string }[]>`SELECT p.id, p.nombre, p.created_by_id FROM rental_guarantors g
        JOIN rental_people p ON p.id = g.person_id WHERE g.contract_id = ${id}::uuid ORDER BY p.nombre`,
      tx.$queryRaw<{ person_id: string | null; nombre: string }[]>`SELECT person_id, nombre
        FROM rental_contract_payers(${id}::uuid) WHERE ended_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`,
      tx.$queryRaw<{ id: string; nombre: string }[]>`SELECT u.id, u.nombre FROM properties p JOIN users u ON u.id = p.user_id WHERE p.id = ${contract.propertyId}::uuid`,
      tx.$queryRaw<{ percentage: string | null; category: string | null }[]>`SELECT rental_property_fee(${contract.propertyId}::uuid)::text AS percentage,
        (SELECT c.name FROM properties p JOIN rental_fee_categories c ON c.id = p.rental_fee_category_id WHERE p.id = ${contract.propertyId}::uuid) AS category`,
      tx.$queryRaw<{ deposit: string | null; deposit_currency: string | null }[]>`SELECT deposit::text, deposit_currency::text FROM rental_contracts WHERE id = ${id}::uuid`
    ]);
    const participantIds = [owner.id, tenantPerson.id, ...owners.map(o => o.person_id), ...guarantors.map(g => g.id)];
    if (payers[0]?.person_id) participantIds.push(payers[0].person_id);
    // Email y teléfono son de la ficha de Alquileres. WhatsApp usa el perfil
    // administrativo, visible para administración y quien cargó a la persona.
    const contacts = await tx.$queryRaw<{ id: string; email: string | null; telefono: string | null; whatsapp: string | null }[]>`
      SELECT p.id, p.email, p.telefono, CASE WHEN f.same_phone THEN p.telefono ELSE f.whatsapp END AS whatsapp
      FROM rental_people p LEFT JOIN fic_profiles f ON f.person_id = p.id AND f.tenant_id = p.tenant_id
        AND (${req.auth!.rol === "admin"} OR p.created_by_id = ${req.auth!.userId}::uuid)
      WHERE p.tenant_id = ${contract.tenantId}::uuid AND p.id = ANY(${participantIds}::uuid[])`;
    return { owners, guarantors, contacts, payer: payers[0] ?? null, responsible: responsible[0] ?? null, fee: fee[0] ?? null, deposit: deposit[0]?.deposit ?? null,
      depositCurrency: deposit[0]?.deposit_currency ?? null };
  });
  res.json({ contract: { ...record, ...account, property: { ...property, portada: images[0]?.url ?? null }, owner: party(owner), tenantPerson: party(tenantPerson),
    currentRent: adjustments[0]?.amount ?? contract.monthlyRent, currentRentSince: adjustments[0]?.effectivePeriod ?? contract.startDate,
    contacts: extra.contacts, owners: extra.owners, guarantors: extra.guarantors.map((g) => ({ id: g.id, nombre: g.nombre,
      canOpenProfile: req.auth!.rol === "admin" || g.created_by_id === req.auth!.userId })),
    // Sin pagador cargado, paga el inquilino.
    payer: extra.payer ?? { person_id: contract.tenantPersonId, nombre: tenantPerson.nombre, isTenant: true },
    responsible: extra.responsible, fee: extra.fee,
    deposit: extra.deposit === null ? null : new Prisma.Decimal(extra.deposit).toString(),
    depositCurrency: extra.deposit === null ? null : extra.depositCurrency ?? contract.currency } });
});

rentalContractRoutes.patch("/rental-contracts/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const changes = editContractSchema.parse(req.body);
  const auth = req.auth!;
  const contract = await runWithRentalContext(context(auth), async (tx) => {
    const current = await tx.rentalContract.findUnique({ where: { id } });
    if (!current) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    if (current.status !== "borrador" || current.deletedAt) throw new ApiError("CONFLICT", "Sólo se puede editar un borrador.");
    const merged = createContractSchema.parse({ ...snapshot(current), ...changes });
    await validateParties(tx, merged, auth, current);
    await tx.property.update({ where: { id: merged.property_id }, data: { managed: true } });
    await withActivity(tx, { table: "rental_contracts", action: "contrato.editado", summary: "Editó el borrador" });
    const { count } = await tx.rentalContract.updateMany({ where: { id, status: "borrador", deletedAt: null }, data: {
      propertyId: merged.property_id, ownerPersonId: merged.owner_person_id,
      tenantPersonId: merged.tenant_person_id,
      startDate: new Date(`${merged.start_date}T00:00:00Z`),
      endDate: new Date(`${merged.end_date}T00:00:00Z`),
      monthlyRent: merged.monthly_rent, currency: merged.currency, dueDay: merged.due_day,
      // Con otra fecha de inicio, la situación cargada ya no corresponde: se pide al activar.
      ...(merged.start_date !== dateOnly(current.startDate) ? { opening: Prisma.DbNull, firstAmount: null } : {})
    } });
    if (!count) throw new ApiError("CONFLICT", "El borrador cambió mientras lo editabas.");
    return tx.rentalContract.findUniqueOrThrow({ where: { id }, include: details });
  });
  res.json({ contract });
});

/** Activa un borrador dentro de una transacción (lo usan la activación y «Crear y activar»). */
async function activateDraft(tx: Tx, auth: AccessClaims, id: string, note: string) {
  const current = await tx.rentalContract.findUnique({ where: { id } });
  if (!current) throw new ApiError("NOT_FOUND", "El contrato no existe.");
  if (current.status !== "borrador") throw new ApiError("CONFLICT", "El contrato ya no es un borrador.");
  if (current.deletedAt) throw new ApiError("CONFLICT", "Restaurá el borrador antes de activarlo.");
  if (dateOnly(current.endDate) < todayLocal()) {
    throw new ApiError("VALIDATION_ERROR", "La fecha de fin del contrato ya pasó.");
  }
  await validateParties(tx, snapshot(current), auth, current);
  await tx.$queryRaw`SELECT id FROM properties WHERE id=${current.propertyId}::uuid FOR UPDATE`;
  const overlap = await tx.rentalContract.findFirst({ where: {
    propertyId: current.propertyId, status: "vigente", startDate: { lte: current.endDate }, endDate: { gte: current.startDate }
  } });
  if (overlap) throw new ApiError("CONFLICT", "La propiedad tiene otro contrato vigente en esas fechas.");
  // Un borrador queda en borrador: marcarlo alquilado lo publicaría incompleto.
  await tx.property.updateMany({ where: { id: current.propertyId, estado: { not: "borrador" } }, data: { estado: "alquilada" } });
  await withActivity(tx, { table: "rental_contracts", action: "contrato.activado", summary: "Activó el contrato", reason: note });
  const { count } = await tx.rentalContract.updateMany({ where: { id, status: "borrador", deletedAt: null }, data: { status: "vigente", ...inicioDeCobro(current) } });
  if (!count) throw new ApiError("CONFLICT", "El contrato cambió mientras lo activabas.");
  await ponerAlDia(tx, auth, id);
}

function duplicateVigente(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

rentalContractRoutes.post("/rental-contracts/:id/activate", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { note, situacion } = noteSchema.extend({ situacion: openingSchema.optional() }).parse(req.body);
  const auth = req.auth!;
  let contract;
  try {
    contract = await runWithRentalContext(context(auth), async (tx) => {
      if (situacion) {
        const draft = await tx.rentalContract.findUnique({ where: { id }, select: { startDate: true, endDate: true, status: true } });
        if (draft?.status === "borrador") {
          await withActivity(tx, { table: "rental_contracts", action: "contrato.situacion", summary: "Indicó la situación actual del contrato" });
          await tx.rentalContract.update({ where: { id }, data: { opening: prepararApertura(situacion, draft) } });
        }
      }
      await activateDraft(tx, auth, id, note);
      return tx.rentalContract.findUniqueOrThrow({ where: { id }, include: details });
    });
  } catch (error) {
    if (duplicateVigente(error)) throw new ApiError("CONFLICT", "La propiedad ya tiene un contrato vigente.");
    throw error;
  }
  res.json({ contract });
});

rentalContractRoutes.post("/rental-contracts/:id/finish", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { note,effective_date } = noteSchema.extend({effective_date:dateField}).parse(req.body);
  if(effective_date>todayLocal())throw new ApiError("VALIDATION_ERROR","La fecha efectiva no puede ser futura.");
  const auth = req.auth!;
  const contract = await runWithRentalContext(context(auth), async (tx) => {
    const current = await tx.rentalContract.findUnique({ where: { id } });
    if (!current) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    if (current.status !== "vigente") throw new ApiError("CONFLICT", "Sólo se puede finalizar un contrato vigente.");
    // B-1: finalizar es para un contrato que llegó a su fecha (con 30 días de margen).
    // Si termina antes, se rescinde.
    const earliest = new Date(current.endDate.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
    if (effective_date < earliest) {
      throw new ApiError("VALIDATION_ERROR", "El contrato todavía no llegó a su fecha de fin. Si termina antes, rescindilo.");
    }
    await withActivity(tx, { table: "rental_contracts", action: "contrato.finalizado",
      summary: `Finalizó el contrato con fecha ${effective_date.split("-").reverse().join("/")}`, reason: note });
    const { count } = await tx.rentalContract.updateMany({ where: { id, status: "vigente" },
      data: { status: "finalizado", closedAt: new Date(effective_date) } });
    if (!count) throw new ApiError("CONFLICT", "El contrato cambió mientras lo finalizabas.");
    const [balance]=await tx.$queryRaw<{amount:string}[]>`SELECT coalesce(sum(balance),0)::text AS amount FROM rental_charge_balances WHERE contract_id=${id}::uuid`;
    return {contract:await tx.rentalContract.findUniqueOrThrow({where:{id},include:details}),balance:balance!.amount};
  });
  res.json(contract);
});

const renewalSchema = z.object({ start_date: dateField, end_date: dateField }).strict()
  .refine(data => data.end_date > data.start_date, "Revisá la vigencia de la renovación.");

rentalContractRoutes.post("/rental-contracts/:id/renovar", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const body = renewalSchema.parse(req.body);
  const auth = req.auth!;
  const result = await runWithRentalContext(context(auth), async tx => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM rental_contracts WHERE id = ${id}::uuid FOR UPDATE`;
    if (!rows.length) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    const existing = await tx.rentalContract.findUnique({ where: { renewedFromId: id }, select: { id: true } });
    if (existing) return { contract: existing, created: false };
    const start = new Date(body.start_date);
    const end = new Date(body.end_date);
    const previous = await tx.rentalContract.findUniqueOrThrow({ where: { id }, include: {
      guarantors: { select: { personId: true } },
      terms: { where: { effectivePeriod: { lte: start } }, orderBy: [...termsOrder], take: 1 },
      adjustments: { where: { effectivePeriod: { lte: start } }, orderBy: { effectivePeriod: "desc" }, take: 1 }
    } });
    const previousEnd = previous.status === "rescindido" && previous.terminationDate ? previous.terminationDate : previous.endDate;
    if (previous.status === "borrador" || start <= previousEnd) {
      throw new ApiError("VALIDATION_ERROR", "La renovación debe comenzar después del fin del contrato vigente o finalizado.");
    }
    const tenantId = auth.tenantId!;
    await withActivity(tx, { table: "rental_contracts", action: "contrato.renovado",
      summary: `Creó la renovación del ${body.start_date.split("-").reverse().join("/")} al ${body.end_date.split("-").reverse().join("/")}` });
    const contract = await tx.rentalContract.create({ data: {
      renewedFromId: id, tenantId, createdById: auth.userId, propertyId: previous.propertyId,
      ownerPersonId: previous.ownerPersonId, tenantPersonId: previous.tenantPersonId,
      startDate: start, endDate: end, monthlyRent: previous.adjustments[0]?.amount ?? previous.monthlyRent,
      currency: previous.currency, dueDay: previous.dueDay
    }, select: { id: true } });
    if (previous.guarantors.length) {
      await tx.rentalGuarantor.createMany({ data: previous.guarantors.map(({personId}) => ({
        tenantId, contractId: contract.id, personId
      })) });
    }
    const terms = previous.terms[0];
    if (terms) {
      const effectivePeriod = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
      const firstAdjustmentPeriod = terms.frequencyMonths
        ? new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + terms.frequencyMonths, 1)) : null;
      await tx.rentalTerms.create({ data: {
        tenantId, createdById: auth.userId, contractId: contract.id, effectivePeriod,
        commissionRate: terms.commissionRate, commissionBasis: terms.commissionBasis,
        adjustmentMethod: terms.adjustmentMethod, frequencyMonths: terms.frequencyMonths,
        firstAdjustmentPeriod, fixedPercent: terms.fixedPercent, note: "Condiciones del contrato anterior."
      } });
    }
    return { contract, created: true };
  });
  res.status(result.created ? 201 : 200).json(result);
});

rentalContractRoutes.put("/rental-contracts/:id/pagador",async(req,res)=>{
 const id=z.string().uuid().parse(req.params.id),auth=req.auth!,payer=payerSchema.parse(req.body);
 await runWithRentalContext(auth,async tx=>{
   if(!await tx.rentalContract.findUnique({where:{id},select:{id:true}}))throw new ApiError("NOT_FOUND","Contrato no disponible.");
   await setPayer(tx,auth,id,payer);
 });res.sendStatus(204);
});

rentalContractRoutes.post("/rental-contracts/:id/republicar",async(req,res)=>{
 const auth=req.auth!,id=z.string().uuid().parse(req.params.id);
 await runWithRentalContext(auth,async tx=>{
  const c=await tx.rentalContract.findUnique({where:{id},select:{status:true,propertyId:true}});if(!c)throw new ApiError("NOT_FOUND","Contrato no disponible.");
  if(c.status!=="finalizado"&&c.status!=="rescindido")throw new ApiError("CONFLICT","Finalizá o rescindí el contrato antes de publicar.");
  await tx.$queryRaw`SELECT id FROM properties WHERE id=${c.propertyId}::uuid FOR UPDATE`;
  if(await tx.rentalContract.count({where:{propertyId:c.propertyId,status:"vigente"}}))throw new ApiError("CONFLICT","Hay otro contrato activo para este inmueble.");
  // Republicar un borrador exige que esté completo, como cualquier publicación.
  const faltan=await faltantesParaEstado(tx,c.propertyId,"disponible");
  if(faltan?.length)throw new ApiError("INCOMPLETE",`Completá la propiedad antes de publicarla: ${faltan.map(f=>ETIQUETAS[f]??f).join(", ")}.`,
   faltan.map(field=>({field,message:`Falta: ${ETIQUETAS[field]??field}.`})));
  const updated=await tx.property.updateMany({where:{id:c.propertyId,administrationOnly:false},data:{estado:"disponible"}});
  if(!updated.count)throw new ApiError("CONFLICT","La propiedad es de administración privada.");
  // La propiedad no es una tabla del módulo: la republicación se registra a mano.
  await recordActivity(tx,{contractId:id,propertyId:c.propertyId,action:"propiedad.republicada",summary:"Volvió a publicar la propiedad"});
 });res.sendStatus(204);
});

// B-1: rescisión (el contrato termina antes de su fecha de fin). La penalidad
// opcional queda como concepto extra del período de la rescisión.
const terminatedByLabel = { inquilino: "por el inquilino", propietario: "por el propietario", mutuo: "de común acuerdo" } as const;
const rescindSchema = z.object({
  effective_date: dateField,
  terminated_by: z.enum(["inquilino", "propietario", "mutuo"]),
  reason: z.string().trim().min(5, "Contá el motivo en al menos 5 caracteres.").max(1000),
  penalty_amount: money.optional()
}).strict();

rentalContractRoutes.post("/rental-contracts/:id/rescind", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const body = rescindSchema.parse(req.body);
  if (body.effective_date > todayLocal()) throw new ApiError("VALIDATION_ERROR", "La fecha efectiva no puede ser futura.");
  const auth = req.auth!;
  const result = await runWithRentalContext(context(auth), async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM rental_contracts WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked.length) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    const current = await tx.rentalContract.findUniqueOrThrow({ where: { id } });
    if (current.status !== "vigente") throw new ApiError("CONFLICT", "Sólo se puede rescindir un contrato vigente.");
    // Un contrato que todavía no empezó se puede rescindir con fecha anterior a su inicio.
    const notStarted = dateOnly(current.startDate) > todayLocal();
    if ((!notStarted && body.effective_date < dateOnly(current.startDate)) || body.effective_date >= dateOnly(current.endDate)) {
      throw new ApiError("VALIDATION_ERROR", "La fecha de rescisión tiene que estar dentro de la vigencia y antes de la fecha de fin.");
    }
    if (body.penalty_amount) {
      const period = new Date(`${body.effective_date.slice(0, 7)}-01T00:00:00Z`);
      const existing = await tx.rentalCharge.findUnique({ where: { contractId_period_concept: { contractId: id, period, concept: "Penalidad por rescisión" } } });
      if (existing) throw new ApiError("CONFLICT", "Ya hay una penalidad por rescisión en ese período.");
      await tx.rentalCharge.create({ data: {
        tenantId: auth.tenantId!, contractId: id, createdById: auth.userId, period,
        dueDate: new Date(`${body.effective_date}T00:00:00Z`), amount: body.penalty_amount,
        currency: current.currency, concept: "Penalidad por rescisión"
      } });
    }
    const date = body.effective_date.split("-").reverse().join("/");
    await withActivity(tx, { table: "rental_contracts", action: "contrato.rescindido",
      summary: `Rescindió el contrato ${terminatedByLabel[body.terminated_by]} con fecha ${date}`, reason: body.reason });
    const { count } = await tx.rentalContract.updateMany({ where: { id, status: "vigente" }, data: {
      status: "rescindido", terminationDate: new Date(`${body.effective_date}T00:00:00Z`),
      terminatedBy: body.terminated_by, terminationReason: body.reason, closedAt: new Date(`${body.effective_date}T00:00:00Z`)
    } });
    if (!count) throw new ApiError("CONFLICT", "El contrato cambió mientras lo rescindías.");
    const [balance] = await tx.$queryRaw<{ amount: string }[]>`SELECT coalesce(sum(balance), 0)::text AS amount FROM rental_charge_balances WHERE contract_id = ${id}::uuid`;
    return { contract: await tx.rentalContract.findUniqueOrThrow({ where: { id }, include: details }), balance: balance!.amount };
  });
  res.json(result);
});

// B-2: eliminar y restaurar borradores. Solo borradores sin cargos; Admin o el
// vendedor que lo cargó (A-2).
const deleteSchema = z.object({ reason: z.string().trim().min(5, "Contá el motivo en al menos 5 caracteres.").max(1000) }).strict();

async function draftForRemoval(tx: Tx, id: string, auth: AccessClaims) {
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM rental_contracts WHERE id = ${id}::uuid FOR UPDATE`;
  if (!locked.length) throw new ApiError("NOT_FOUND", "El contrato no existe.");
  const current = await tx.rentalContract.findUniqueOrThrow({ where: { id } });
  if (auth.rol !== "admin" && current.createdById !== auth.userId) {
    throw new ApiError("FORBIDDEN", "Solo el administrador o quien cargó el borrador puede eliminarlo o restaurarlo.");
  }
  return current;
}

rentalContractRoutes.delete("/rental-contracts/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { reason } = deleteSchema.parse(req.body ?? {});
  const auth = req.auth!;
  const contract = await runWithRentalContext(context(auth), async (tx) => {
    const current = await draftForRemoval(tx, id, auth);
    if (current.deletedAt) throw new ApiError("CONFLICT", "El borrador ya está eliminado.");
    if (current.status !== "borrador") throw new ApiError("CONFLICT", "Un contrato activado no se elimina: se rescinde o se finaliza.");
    if (await tx.rentalCharge.count({ where: { contractId: id } })) {
      throw new ApiError("CONFLICT", "El borrador tiene cargos o cobros: no se puede eliminar.");
    }
    await withActivity(tx, { table: "rental_contracts", action: "contrato.eliminado", summary: "Eliminó el borrador", reason });
    const { count } = await tx.rentalContract.updateMany({ where: { id, status: "borrador", deletedAt: null },
      data: { deletedAt: new Date(), deletedById: auth.userId, deleteReason: reason } });
    if (!count) throw new ApiError("CONFLICT", "El borrador cambió mientras lo eliminabas.");
    return tx.rentalContract.findUniqueOrThrow({ where: { id }, include: details });
  });
  res.json({ contract });
});

rentalContractRoutes.post("/rental-contracts/:id/restore", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const auth = req.auth!;
  const contract = await runWithRentalContext(context(auth), async (tx) => {
    const current = await draftForRemoval(tx, id, auth);
    if (!current.deletedAt) throw new ApiError("CONFLICT", "El borrador no está eliminado.");
    await withActivity(tx, { table: "rental_contracts", action: "contrato.restaurado", summary: "Restauró el borrador" });
    await tx.rentalContract.update({ where: { id }, data: { deletedAt: null, deletedById: null, deleteReason: null } });
    return tx.rentalContract.findUniqueOrThrow({ where: { id }, include: details });
  });
  res.json({ contract });
});

// Plan 2 §2.2: borrado definitivo. Solo Admin y sobre un borrador ya eliminado
// y sin movimientos. La base lo vuelve a validar en rental_contract_purge().
rentalContractRoutes.delete("/rental-contracts/:id/permanent", requireRole("admin"), async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { reason } = deleteSchema.parse(req.body ?? {});
  const auth = req.auth!;
  let keys: string[];
  try {
    keys = await runWithRentalContext(context(auth), async (tx) =>
      (await tx.$queryRaw<{ key: string }[]>`SELECT rental_contract_purge(${id}::uuid, ${reason}) AS key`).map((r) => r.key));
  } catch (error) {
    const code = error instanceof Prisma.PrismaClientKnownRequestError
      ? String((error.meta as { code?: string } | undefined)?.code ?? "") : "";
    const message = error instanceof Error ? error.message : "";
    if (code === "P0002" || message.includes("Contrato no disponible")) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    if (code === "42501" || message.includes("Solo el administrador")) throw new ApiError("FORBIDDEN", "Solo el administrador puede borrar definitivamente.");
    if (message.includes("Primero hay que eliminar")) throw new ApiError("CONFLICT", "Primero eliminá el borrador; después se puede borrar definitivamente.");
    if (message.includes("Solo se borran")) throw new ApiError("CONFLICT", "Solo se borran definitivamente los borradores.");
    if (message.includes("movimientos")) throw new ApiError("CONFLICT", "El contrato tiene cargos, cobros o solicitudes: no se puede borrar definitivamente.");
    throw error;
  }
  for (const key of keys) await deleteRentalPdf(key).catch(() => undefined);
  res.sendStatus(204);
});
