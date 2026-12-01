import { Prisma } from "@prisma/client";
import { z } from "zod/v4";
import { notFound, ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { version } from "./portfolio.js";
import { faltantesParaEstado, setEstadoTx } from "../properties/service.js";
import { activateDraft } from "../rentals/contracts.js";
import { recordBatch, batchSchema, PAYMENT_METHODS } from "../rentals/payments.js";

export const approvalScopes = {
  preparar_publicacion: "propiedades:publicar",
  preparar_activacion: "alquileres:activar",
  preparar_cobro: "cobros:registrar",
} as const;
export type ActionName = keyof typeof approvalScopes;
const common = {
  clave_operacion: z.uuid(),
  id: z.uuid().describe("ID de la propiedad o del contrato de la operación"),
};
export const approvalInputs = {
  preparar_publicacion: z.strictObject(common),
  preparar_activacion: z.strictObject({ ...common, motivo: z.string().trim().min(5).max(500) }),
  preparar_cobro: z.strictObject({
    ...common,
    cargos: z
      .array(z.uuid())
      .min(1)
      .max(60)
      .refine((v) => new Set(v).size === v.length),
    importe: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
    moneda: z.enum(["ARS", "USD"]),
    fecha: z.iso.date(),
    medio: z.enum(PAYMENT_METHODS),
  }),
};
type Field = { nombre: string; valor: string };
const field = (nombre: string, valor: string): Field => ({ nombre, valor });
const iso = (date: Date) => date.toISOString().slice(0, 10);

export async function buildPreview(tx: Tx, name: ActionName, input: unknown, operationId: string) {
  if (name === "preparar_publicacion") {
    const { id } = approvalInputs.preparar_publicacion.parse(input);
    const revision = await version(tx, "properties", id, true);
    const p = await tx.property.findUniqueOrThrow({
      where: { id },
      select: { titulo: true, estado: true, precio: true, moneda: true, administrationOnly: true },
    });
    if (p.estado === "disponible" || p.administrationOnly)
      throw new ApiError("CONFLICT", "La propiedad no admite esta publicación.");
    const missing = await faltantesParaEstado(tx, id, "disponible");
    if (missing?.length)
      throw new ApiError("INCOMPLETE", "Completá los campos para publicar: " + missing.join(", "));
    return {
      titulo: "Publicar propiedad",
      version: revision,
      campos: [
        field("Propiedad", p.titulo),
        field("Precio", p.moneda + " " + p.precio),
        field("Estado actual", p.estado),
        field("Visibilidad resultante", "Disponible en el catálogo público"),
      ],
    };
  }
  const { id } = commonId(input);
  const revision = await version(tx, "rental_contracts", id, true);
  const c = await tx.rentalContract.findUnique({
    where: { id },
    select: {
      status: true,
      deletedAt: true,
      property: { select: { titulo: true } },
      owner: { select: { nombre: true } },
      tenantPerson: { select: { nombre: true } },
      tenantPersonId: true,
      startDate: true,
      endDate: true,
      monthlyRent: true,
      currency: true,
    },
  });
  if (!c || c.deletedAt) throw notFound();
  const campos = [
    field("Inmueble", c.property.titulo),
    field("Propietario", c.owner.nombre),
    field("Inquilino", c.tenantPerson.nombre),
  ];
  if (name === "preparar_activacion") {
    const a = approvalInputs.preparar_activacion.parse(input);
    if (c.status !== "borrador") throw new ApiError("CONFLICT", "El contrato debe estar en borrador.");
    return {
      titulo: "Activar contrato",
      version: revision,
      campos: [
        ...campos,
        field("Desde", iso(c.startDate)),
        field("Hasta", iso(c.endDate)),
        field("Alquiler mensual", c.currency + " " + c.monthlyRent),
        field("Motivo", a.motivo),
      ],
    };
  }
  const a = approvalInputs.preparar_cobro.parse(input);
  batchSchema.parse({
    charge_ids: a.cargos,
    amount: a.importe,
    paid_at: a.fecha,
    method: a.medio,
    idempotency_key: operationId,
  });
  if (c.status === "borrador" || a.moneda !== c.currency)
    throw new ApiError("CONFLICT", "Revisá la moneda y el estado del contrato.");
  for (const charge of [...a.cargos].sort())
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${charge},0))::text`;
  const rows = await tx.$queryRaw<
    { id: string; period: Date; due_date: Date; balance: Prisma.Decimal; currency: string; concept: string }[]
  >`
    SELECT id,period,due_date,balance,currency::text,concept FROM rental_charge_balances WHERE contract_id=${id}::uuid AND id=ANY(${a.cargos}::uuid[])
    ORDER BY period,due_date,id`;
  if (rows.length !== a.cargos.length || rows.some((r) => r.currency !== a.moneda || r.balance.lte(0)))
    throw new ApiError(
      "CONFLICT",
      "Los cargos elegidos deben pertenecer al contrato y tener saldo en la moneda indicada.",
    );
  const total = rows.reduce((sum, r) => sum.plus(r.balance), new Prisma.Decimal(0));
  let rest = new Prisma.Decimal(a.importe);
  if (rest.gt(total)) throw new ApiError("CONFLICT", "El importe supera el saldo de los cargos elegidos.");
  const distribution = rows.map((r) => {
    const part = Prisma.Decimal.min(r.balance, rest);
    rest = rest.minus(part);
    return field(
      iso(r.period).slice(0, 7) + " · " + r.concept,
      "Vence " +
        iso(r.due_date) +
        " · saldo " +
        a.moneda +
        " " +
        r.balance.toFixed(2) +
        " · aplicar " +
        a.moneda +
        " " +
        part.toFixed(2),
    );
  });
  const [payer] = await tx.$queryRaw<
    { id: string; nombre: string }[]
  >`SELECT p.id,p.nombre FROM rental_people p WHERE p.id=coalesce(
    (SELECT person_id FROM rental_contract_payers(${id}::uuid) WHERE ended_at IS NULL ORDER BY created_at DESC,id DESC LIMIT 1),${c.tenantPersonId}::uuid)`;
  if (!payer) throw notFound();
  return {
    titulo: "Registrar cobro",
    version: revision,
    pagador_id: payer.id,
    campos: [
      ...campos,
      field("Pagador", payer.nombre),
      field("Fecha", a.fecha),
      field("Medio", a.medio),
      field("Saldo de los cargos", a.moneda + " " + total.toFixed(2)),
      field("Importe", a.moneda + " " + a.importe),
      ...distribution,
      field("Saldo posterior", a.moneda + " " + total.minus(a.importe).toFixed(2)),
    ],
  };
}
const commonId = (input: unknown) => z.object({ id: z.uuid() }).parse(input);
export async function executeApproved(
  tx: Tx,
  auth: AccessClaims,
  name: ActionName,
  input: unknown,
  operationId: string,
  payer?: string,
) {
  if (name === "preparar_publicacion") {
    const { id } = approvalInputs.preparar_publicacion.parse(input);
    const p = await setEstadoTx(tx, auth, id, "disponible");
    return { propiedad_id: p.id, estado: p.estado };
  }
  if (name === "preparar_activacion") {
    const a = approvalInputs.preparar_activacion.parse(input);
    await activateDraft(tx, auth, a.id, a.motivo);
    return { contrato_id: a.id, estado: "vigente" };
  }
  const a = approvalInputs.preparar_cobro.parse(input);
  const payment = await recordBatch(tx, auth, a.id, {
    charge_ids: a.cargos,
    amount: a.importe,
    method: a.medio,
    paid_at: a.fecha,
    payer_person_id: payer,
    idempotency_key: operationId,
  });
  return { cobro_id: payment.batch.id, contrato_id: a.id, importe: a.importe, moneda: a.moneda };
}
