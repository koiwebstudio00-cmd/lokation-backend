import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { createPerson, newPerson, payerSchema, setPayer } from "./contract-people.js";
import { displayStatus, ownershipSchema, saveOwners } from "./portfolio.js";
import { termsOrder, termsSchema } from "./terms.js";
import { config } from "../../config.js";
import { ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";
import { runWithRentalContext } from "./management-context.js";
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
  due_day: z.number().int().min(1).max(28)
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
  property: { select: { id: true, titulo: true, slug: true, managed: true } },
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

rentalContractRoutes.get("/rental-contracts", async (req, res) => {
  const { page, limit, q } = listQuery.parse(req.query);
  const day=todayLocal(),extra=z.object({status:z.enum(["sin_activar","vigente","por_comenzar","por_vencer","finalizado"]).optional(),vence_en_dias:z.coerce.number().int().min(0).max(365).optional(),deuda:z.literal("true").optional(),property_id:z.string().uuid().optional(),renovar:z.literal("true").optional()}).parse(req.query);
  const result = await runWithRentalContext(context(req.auth!), async (tx) => {
    const clauses=[Prisma.sql`true`];
    if(q)clauses.push(Prisma.sql`concat_ws(' ',p.titulo,o.nombre,t.nombre) ILIKE ${"%"+q+"%"}`);
    if(extra.status)clauses.push(Prisma.sql`${displayStatus(day)}=${extra.status}`);
    if(extra.property_id)clauses.push(Prisma.sql`c.property_id=${extra.property_id}::uuid`);
    if(extra.vence_en_dias!==undefined)clauses.push(Prisma.sql`c.status='vigente' AND c.end_date BETWEEN ${day}::date AND ${day}::date+${extra.vence_en_dias}::int`);
    if(extra.renovar)clauses.push(Prisma.sql`NOT EXISTS(SELECT FROM rental_contracts next WHERE next.renewed_from_id=c.id)`);
    if(extra.deuda)clauses.push(Prisma.sql`EXISTS(SELECT FROM rental_charge_balances b WHERE b.contract_id=c.id AND b.due_date<${day}::date AND b.balance>0)`);
    const from=Prisma.sql`FROM rental_contracts c JOIN properties p ON p.id=c.property_id LEFT JOIN rental_people o ON o.id=c.owner_person_id LEFT JOIN rental_people t ON t.id=c.tenant_person_id WHERE ${Prisma.join(clauses," AND ")}`;
    const selected=await tx.$queryRaw<{id:string;display_status:string;days_to_end:number;payment_status:string|null}[]>`SELECT c.id,${displayStatus(day)} AS display_status,c.end_date-${day}::date AS days_to_end,
    (SELECT CASE WHEN sum(balance)=0 THEN 'pagado' WHEN bool_or(balance>0 AND due_date<${day}::date) THEN 'vencido' WHEN sum(paid)>0 THEN 'parcial' ELSE 'pendiente' END
     FROM rental_charge_balances WHERE contract_id=c.id AND period=date_trunc('month',${day}::date)::date HAVING count(*)>0) AS payment_status ${from}
     ORDER BY c.end_date,c.id LIMIT ${limit} OFFSET ${(page-1)*limit}`;
    const where={id:{in:selected.map(r=>r.id)}};
    const [data, total] = await Promise.all([
      tx.rentalContract.findMany({ where, include: { ...details, terms: { where: { effectivePeriod: { lte: new Date(`${todayLocal().slice(0, 7)}-01T00:00:00Z`) } }, orderBy: [{ effectivePeriod: "desc" }, { createdAt: "desc" }, { id: "desc" }], take: 1 }, adjustments: { where: { effectivePeriod: { lte: new Date(`${todayLocal().slice(0, 7)}-01T00:00:00Z`) } }, orderBy: { effectivePeriod: "desc" }, take: 1 } }, orderBy: [{ endDate: "asc" }, { id: "asc" }] }),
      tx.$queryRaw<{n:number}[]>`SELECT count(*)::int AS n ${from}`.then(r=>r[0]!.n)
    ]);
    return { data: data.map(({ adjustments, ...contract }) => ({ ...contract, ...selected.find(r=>r.id===contract.id), currentRent: adjustments[0]?.amount ?? contract.monthlyRent, currentRentSince: adjustments[0]?.effectivePeriod ?? contract.startDate })), meta: { page, limit, total } };
  });
  res.json(result);
});

rentalContractRoutes.post("/rental-contracts", async (req, res) => {
  const {guarantor_ids, payer, condiciones, nuevo_inquilino, titularidad, deposito, ...fields}=req.body;
  const extras=z.object({guarantor_ids:z.array(z.string().uuid()).max(20).default([]),payer:payerSchema.optional(),
    condiciones:termsSchema.optional(),nuevo_inquilino:newPerson.optional(),titularidad:ownershipSchema.optional(),deposito:money.optional()}).parse({guarantor_ids,payer,condiciones,nuevo_inquilino,titularidad,deposito});
  const auth = req.auth!;
  const contract = await runWithRentalContext(context(auth), async (tx) => {
    const body=createContractSchema.parse({...fields,tenant_person_id:extras.nuevo_inquilino?await createPerson(tx,auth,extras.nuevo_inquilino,"inquilino"):fields.tenant_person_id});
    const { property, owner, tenantPerson } = await validateParties(tx, body, auth);
    await tx.property.update({ where: { id: property.id }, data: { managed: true } });
    const draft = await tx.rentalContract.create({ data: {
      tenantId: auth.tenantId!, createdById: auth.userId,
      propertyId: property.id, ownerPersonId: owner.id, tenantPersonId: tenantPerson.id,
      startDate: new Date(`${body.start_date}T00:00:00Z`),
      endDate: new Date(`${body.end_date}T00:00:00Z`),
      monthlyRent: body.monthly_rent, currency: body.currency, dueDay: body.due_day
    }, include: details });
    if(extras.titularidad)await saveOwners(tx,auth,property.id,extras.titularidad);
    for(const id of new Set(extras.guarantor_ids)){
      const person=await tx.rentalPerson.findUnique({where:{id,...(auth.rol==="agente"?{createdById:auth.userId}:{})}});
      if(!person)throw new ApiError("NOT_FOUND","Garante no disponible.");
      if(!person.roles.includes("garante"))await tx.rentalPerson.update({where:{id},data:{roles:{push:"garante"}}});
      await tx.rentalGuarantor.create({data:{tenantId:auth.tenantId!,contractId:draft.id,personId:id}});
    }
    if(extras.payer)await setPayer(tx,auth,draft.id,extras.payer);
    if(extras.deposito)await tx.$executeRaw`UPDATE rental_contracts SET deposit=${extras.deposito}::numeric WHERE id=${draft.id}::uuid`;
    if(extras.condiciones){const t=extras.condiciones;await tx.rentalTerms.create({data:{tenantId:auth.tenantId!,createdById:auth.userId,contractId:draft.id,
      commissionRate:t.commission_rate,commissionBasis:t.commission_basis,adjustmentMethod:t.adjustment_method,frequencyMonths:t.frequency_months,
      effectivePeriod:new Date(t.effective_period+"-01"),firstAdjustmentPeriod:t.first_adjustment_period?new Date(t.first_adjustment_period+"-01"):null,fixedPercent:t.fixed_percent,note:t.note}});}
    return draft;
  });
  res.status(201).json({ contract });
});

rentalContractRoutes.get("/rental-contracts/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const contract = await runWithRentalContext(context(req.auth!), (tx) => tx.rentalContract.findUnique({
    where: { id }, include: { ...details, owner: { select: { id: true, nombre: true, createdById: true } }, tenantPerson: { select: { id: true, nombre: true, createdById: true } }, terms: { where: { effectivePeriod: { lte: new Date(`${todayLocal().slice(0, 7)}-01T00:00:00Z`) } }, orderBy: [{ effectivePeriod: "desc" }, { createdAt: "desc" }, { id: "desc" }], take: 1 }, adjustments: { where: { effectivePeriod: { lte: new Date(`${todayLocal().slice(0, 7)}-01T00:00:00Z`) } }, orderBy: { effectivePeriod: "desc" }, take: 1 }, events: { orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 30,
      select: { id: true, action: true, details: true, actorId: true, createdAt: true } } }
  }));
  if (!contract) throw new ApiError("NOT_FOUND", "El contrato no existe.");
  const [account] = await runWithRentalContext(context(req.auth!), tx => tx.$queryRaw<{outstanding:string;nextDue:string|null}[]>`SELECT coalesce(sum(balance),0)::text AS outstanding,min(due_date) FILTER(WHERE balance>0)::text AS "nextDue" FROM rental_charge_balances WHERE contract_id=${id}::uuid`);
  const { adjustments, owner, tenantPerson, ...record } = contract;
  const party = ({ id, nombre, createdById }: typeof owner) => ({ id, nombre, canOpenProfile: req.auth!.rol === "admin" || createdById === req.auth!.userId });
  res.json({ contract: { ...record,...account, owner: party(owner), tenantPerson: party(tenantPerson), currentRent: adjustments[0]?.amount ?? contract.monthlyRent, currentRentSince: adjustments[0]?.effectivePeriod ?? contract.startDate } });
});

rentalContractRoutes.patch("/rental-contracts/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const changes = editContractSchema.parse(req.body);
  const auth = req.auth!;
  const contract = await runWithRentalContext(context(auth), async (tx) => {
    const current = await tx.rentalContract.findUnique({ where: { id } });
    if (!current) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    if (current.status !== "borrador") throw new ApiError("CONFLICT", "Sólo se puede editar un borrador.");
    const before = snapshot(current);
    const merged = createContractSchema.parse({ ...before, ...changes });
    await validateParties(tx, merged, auth, current);
    await tx.property.update({ where: { id: merged.property_id }, data: { managed: true } });
    const { count } = await tx.rentalContract.updateMany({ where: { id, status: "borrador" }, data: {
      propertyId: merged.property_id, ownerPersonId: merged.owner_person_id,
      tenantPersonId: merged.tenant_person_id,
      startDate: new Date(`${merged.start_date}T00:00:00Z`),
      endDate: new Date(`${merged.end_date}T00:00:00Z`),
      monthlyRent: merged.monthly_rent, currency: merged.currency, dueDay: merged.due_day
    } });
    if (!count) throw new ApiError("CONFLICT", "El borrador cambió mientras lo editabas.");
    const updated = await tx.rentalContract.findUniqueOrThrow({ where: { id }, include: details });
    await tx.rentalContractEvent.create({ data: {
      tenantId: auth.tenantId!, contractId: id, actorId: auth.userId,
      action: "edited", details: { before, after: snapshot(updated) }
    } });
    return updated;
  });
  res.json({ contract });
});

rentalContractRoutes.post("/rental-contracts/:id/activate", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { note } = noteSchema.parse(req.body);
  const auth = req.auth!;
  let contract;
  try {
    contract = await runWithRentalContext(context(auth), async (tx) => {
      const current = await tx.rentalContract.findUnique({ where: { id } });
      if (!current) throw new ApiError("NOT_FOUND", "El contrato no existe.");
      if (current.status !== "borrador") throw new ApiError("CONFLICT", "El contrato ya no es un borrador.");
      const currentDate = todayLocal();
      if (dateOnly(current.endDate) < currentDate) {
        throw new ApiError("VALIDATION_ERROR", "La fecha de fin del contrato ya pasó.");
      }
      await validateParties(tx, snapshot(current), auth, current);
      await tx.$queryRaw`SELECT id FROM properties WHERE id=${current.propertyId}::uuid FOR UPDATE`;
      const overlap = await tx.rentalContract.findFirst({ where: {
        propertyId: current.propertyId, status: "vigente", startDate: { lte: current.endDate }, endDate: { gte: current.startDate }
      } });
      if (overlap) throw new ApiError("CONFLICT", "La propiedad tiene otro contrato vigente en esas fechas.");
      await tx.property.update({where:{id:current.propertyId},data:{estado:"alquilada"}});
      const { count } = await tx.rentalContract.updateMany({ where: { id, status: "borrador" }, data: { status: "vigente" } });
      if (!count) throw new ApiError("CONFLICT", "El contrato cambió mientras lo activabas.");
      await tx.rentalContractEvent.create({ data: {
        tenantId: auth.tenantId!, contractId: id, actorId: auth.userId,
        action: "activated", details: { note }
      } });
      return tx.rentalContract.findUniqueOrThrow({ where: { id }, include: details });
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ApiError("CONFLICT", "La propiedad ya tiene un contrato vigente.");
    }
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
    const { count } = await tx.rentalContract.updateMany({ where: { id, status: "vigente" },
      data: { status: "finalizado", closedAt: new Date(effective_date) } });
    if (!count) throw new ApiError("CONFLICT", "El contrato cambió mientras lo finalizabas.");
    await tx.rentalContractEvent.create({ data: {
      tenantId: auth.tenantId!, contractId: id, actorId: auth.userId,
      action: "finished", details: { note,effective_date }
    } });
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
    if (previous.status === "borrador" || start <= previous.endDate) {
      throw new ApiError("VALIDATION_ERROR", "La renovación debe comenzar después del fin del contrato vigente o finalizado.");
    }
    const tenantId = auth.tenantId!;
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
  if(c.status!=="finalizado")throw new ApiError("CONFLICT","Finalizá el contrato antes de publicar.");
  await tx.$queryRaw`SELECT id FROM properties WHERE id=${c.propertyId}::uuid FOR UPDATE`;
  if(await tx.rentalContract.count({where:{propertyId:c.propertyId,status:"vigente"}}))throw new ApiError("CONFLICT","Hay otro contrato activo para este inmueble.");
  const updated=await tx.property.updateMany({where:{id:c.propertyId,administrationOnly:false},data:{estado:"disponible"}});
  if(!updated.count)throw new ApiError("CONFLICT","La propiedad es de administración privada.");
 });res.sendStatus(204);
});
