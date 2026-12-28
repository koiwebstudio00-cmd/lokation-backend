import { z } from "zod";
import { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { withActivity } from "./activity.js";
import { rentalDay } from "./billing.worker.js";
import { sumarMeses } from "./indices.js";

/**
 * Situación de un contrato que ya empezó: hasta qué mes pagó el inquilino, qué
 * quedó debiendo y si tiene saldo a favor. Se guarda con el borrador y se aplica
 * al activarlo. Desde `desde` cobra el sistema.
 */
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const money = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "Ingresá un importe con hasta dos decimales.");
export const openingSchema = z.object({
  pagado_hasta: period.nullable(),
  pendientes: z.array(z.object({ period, amount: money }).strict()).max(60).default([]),
  saldo_a_favor: money.optional()
}).strict();
export type Opening = z.infer<typeof openingSchema> & { desde: string };

const mes = (v: string | Date) => (typeof v === "string" ? v : v.toISOString()).slice(0, 7);
const primero = (v: string) => new Date(`${v}-01T00:00:00Z`);
const etiqueta = (v: string) => `${v.slice(5)}/${v.slice(0, 4)}`;

/** Completa la situación con el primer mes a cargo del sistema y revisa que sea coherente. */
export function prepararApertura(body: z.infer<typeof openingSchema>, contract: { startDate: Date; endDate: Date }): Opening {
  const actual = rentalDay().slice(0, 7), inicio = mes(contract.startDate), fin = mes(contract.endDate);
  if (inicio >= actual) throw new ApiError("VALIDATION_ERROR", "La situación actual es para contratos que ya empezaron.");
  const { pagado_hasta: hasta } = body;
  if (hasta && (hasta < inicio || hasta > fin)) throw new ApiError("VALIDATION_ERROR", "El último mes pagado tiene que estar dentro del contrato.");
  const desde = hasta && hasta >= actual ? mes(sumarMeses(primero(hasta), 1)) : actual;
  const vistos = new Set<string>();
  for (const p of body.pendientes) {
    if (vistos.has(p.period)) throw new ApiError("VALIDATION_ERROR", `El mes ${etiqueta(p.period)} está repetido.`);
    vistos.add(p.period);
    if (p.period < inicio || p.period >= desde) throw new ApiError("VALIDATION_ERROR", `El mes ${etiqueta(p.period)} no corresponde a la deuda anterior.`);
    if (hasta && p.period <= hasta) throw new ApiError("VALIDATION_ERROR", `El mes ${etiqueta(p.period)} figura como pagado.`);
  }
  // Un mes sin declarar no puede quedar en el aire: ni pagado ni adeudado.
  for (let m = hasta ? sumarMeses(primero(hasta), 1) : primero(inicio); mes(m) < desde; m = sumarMeses(m, 1)) {
    if (!vistos.has(mes(m))) throw new ApiError("VALIDATION_ERROR", `Indicá cuánto quedó debiendo en ${etiqueta(mes(m))}.`);
  }
  return { ...body, desde };
}

/** Primer mes que cobra el sistema y saldo a favor. Se guardan junto con la activación. */
export function inicioDeCobro(c: { startDate: Date; opening: Prisma.JsonValue }) {
  const actual = primero(rentalDay().slice(0, 7)), inicio = primero(mes(c.startDate));
  const apertura = c.opening as Opening | null;
  return { billingFrom: apertura ? primero(apertura.desde) : inicio > actual ? inicio : actual, credit: apertura?.saldo_a_favor ?? "0" };
}

/** Con el contrato ya vigente: carga la deuda anterior y emite lo que corresponda. */
export async function ponerAlDia(tx: Tx, auth: AccessClaims, id: string) {
  const c = await tx.rentalContract.findUniqueOrThrow({ where: { id } });
  const deuda = ((c.opening as Opening | null)?.pendientes ?? []).filter((p) => Number(p.amount) > 0);
  if (deuda.length) {
    await withActivity(tx, { table: "rental_charges", action: "cargo.deuda_anterior", summary: "Cargó deuda anterior al ingreso del contrato" });
    await tx.rentalCharge.createMany({ data: deuda.map((p) => {
      const first = primero(p.period), ultimo = new Date(sumarMeses(first, 1).getTime() - 86_400_000).getUTCDate();
      const vence = new Date(first.getTime() + (Math.min(c.dueDay, ultimo) - 1) * 86_400_000);
      return { tenantId: c.tenantId, contractId: id, createdById: auth.userId, period: first, dueDate: vence < c.startDate ? c.startDate : vence,
        amount: p.amount, currency: c.currency, concept: "alquiler" };
    }) });
  }
  await tx.$queryRaw`SELECT rental_contract_charges(${id}::uuid, ${rentalDay()}::date)`;
}
