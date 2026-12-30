import { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { audit } from "../platform/security.js";
import { rentalDay } from "../rentals/billing.worker.js";
import { cuentaDe } from "./service.js";

type Cuota = { numero: number; importe: string; saldo: string; vencimiento: string; hasta: string };
export type Acuerdo = { id: string; moneda: string; precio: string; saldo: string; desde: string; hasta: string;
  proximo: string | null; cubierto: string | null; cuotas: Cuota[] };
type Calendario = { moneda: string; cuotas: { importe: number; vencimiento: string }[] };
export type Abono = { acuerdo_id: string; operacion_id: string; saldo_esperado: number;
  fecha: string; moneda: string; importe: number; medio: string; nota?: string };

export async function bloquearCuenta(tx: Tx, tenantId: string) {
  const filas = await tx.$queryRaw<{ ciclo: string }[]>`SELECT ciclo FROM tenants WHERE id=${tenantId}::uuid FOR UPDATE`;
  if (!filas[0]) throw new ApiError("NOT_FOUND", "La inmobiliaria no existe.");
  return filas[0];
}

export async function acuerdoDe(tx: Tx, tenantId: string) {
  const [fila] = await tx.$queryRaw<{ acuerdo: Acuerdo }[]>`SELECT acuerdo FROM acuerdos_de(${tenantId}::uuid)`;
  return fila?.acuerdo ?? null;
}

export function crearAcuerdo(auth: AccessClaims, tenantId: string, datos: Calendario) {
  return runWithContext(auth, async tx => {
    const { ciclo } = await bloquearCuenta(tx, tenantId);
    const desde = datos.cuotas[0]!.vencimiento;
    const [y,m,d] = desde.split("-").map(Number);
    // Del 29/02 al 28/02 inclusive cuando el año siguiente es común.
    const hasta = new Date(Date.UTC(y! + 1, m! - 1, d! - 1));
    const cuenta = await cuentaDe(tx, tenantId, desde);
    if (ciclo !== "anual" || cuenta.estado === "baja" || cuenta.estado === "suspendida" ||
        !cuenta.precio || cuenta.moneda !== datos.moneda)
      throw new ApiError("CONFLICT", "Revisá el ciclo, la moneda y el precio anual vigente al inicio.");
    if (cuenta.acuerdo?.proximo || (cuenta.vence && desde <= cuenta.vence) ||
        (cuenta.acuerdo && desde <= cuenta.acuerdo.hasta))
      throw new ApiError("CONFLICT", "Hay cuotas pendientes o un período ya cubierto. Revisá la fecha de inicio.");
    const cuotas = datos.cuotas.map(({ vencimiento, importe }, i) => {
      const siguiente = datos.cuotas[i+1];
      const fin = siguiente ? new Date(Date.parse(siguiente.vencimiento) - 86400000) : hasta;
      if (new Date(vencimiento) > fin || fin > hasta)
        throw new ApiError("VALIDATION_ERROR", "Los vencimientos deben ser consecutivos, en orden y dentro del año.");
      return { numero: i+1, importe: new Prisma.Decimal(importe), vencimiento: new Date(vencimiento), hasta: fin };
    });
    if (!cuotas.reduce((s,q) => s.plus(q.importe),new Prisma.Decimal(0)).equals(cuenta.precio))
      throw new ApiError("VALIDATION_ERROR", "La suma de las cuotas debe coincidir con el precio anual.");
    const a = await tx.acuerdoSuscripcion.create({ data: { tenantId, moneda: datos.moneda, precio: cuenta.precio,
      desde: new Date(desde), hasta, creadoPor: auth.userId } });
    await tx.cuotaSuscripcion.createMany({ data: cuotas.map(q => ({ ...q, tenantId, acuerdoId: a.id })) });
    await audit(tx, auth.userId, "tenant.pago.acuerdo", tenantId, { acuerdo: a.id, desde,
      hasta: hasta.toISOString().slice(0,10), precio: a.precio.toString(), moneda: a.moneda, cuotas: cuotas.length });
    return acuerdoDe(tx, tenantId);
  });
}

export function anularAcuerdo(auth: AccessClaims, tenantId: string, id: string, motivo: string) {
  return runWithContext(auth, async tx => {
    await bloquearCuenta(tx, tenantId);
    const a = await acuerdoDe(tx, tenantId);
    if (a?.id !== id) throw new ApiError("NOT_FOUND","El acuerdo no está vigente.");
    if (await tx.pagoSuscripcion.count({ where: { tenantId, acuerdoId: id, anuladoAt: null } }))
      throw new ApiError("CONFLICT","El acuerdo todavía tiene pagos vigentes.");
    await tx.acuerdoSuscripcion.update({ where: { tenantId_id: { tenantId, id } },
      data: { anuladoAt: new Date(), anuladoPor: auth.userId, motivo } });
    await audit(tx, auth.userId, "tenant.pago.acuerdo_anulado", tenantId, { acuerdo: id, porque: motivo });
  });
}

/** La cuenta ya está bloqueada. El importe va al primer saldo abierto y luego a los siguientes. */
export async function imputar(tx: Tx, auth: AccessClaims, tenantId: string, pago: Abono) {
  const a = await acuerdoDe(tx, tenantId);
  if (!a || a.id !== pago.acuerdo_id) throw new ApiError("NOT_FOUND","El acuerdo no está vigente.");
  const saldo = new Prisma.Decimal(a.saldo);
  if (!saldo.equals(pago.saldo_esperado) || !a.proximo)
    throw new ApiError("CONFLICT","El saldo cambió. Actualizá la cuenta antes de registrar otro pago.");
  if (await tx.pagoSuscripcion.findUnique({ where: { tenantId_operacionId: { tenantId, operacionId: pago.operacion_id } } }))
    throw new ApiError("CONFLICT","Este pago ya se procesó.");
  if (pago.moneda !== a.moneda || saldo.lt(pago.importe) || pago.fecha > rentalDay())
    throw new ApiError("VALIDATION_ERROR","Revisá la moneda, el saldo pendiente y la fecha del pago.");
  let resto = new Prisma.Decimal(pago.importe);
  const partes = [];
  let hasta = a.proximo;
  for (const cuota of a.cuotas) {
    if (resto.isZero()) break;
    const importe = Prisma.Decimal.min(resto, cuota.saldo);
    if (importe.isZero()) continue;
    partes.push({ numero: cuota.numero, importe });
    hasta = cuota.hasta;
    resto = resto.minus(importe);
  }
  if (!resto.isZero()) throw new ApiError("CONFLICT", "No se pudo distribuir el pago.");
  const creado = await tx.pagoSuscripcion.create({ data: {
    tenantId, creadoPor: auth.userId, operacionId: pago.operacion_id, acuerdoId: a.id,
    fecha: new Date(pago.fecha), moneda: a.moneda, importe: pago.importe, medio: pago.medio, nota: pago.nota || null,
    desde: new Date(a.proximo), hasta: new Date(hasta)
  } });
  await tx.imputacionSuscripcion.createMany({ data: partes.map(q => ({ ...q, tenantId, acuerdoId: a.id, pagoId: creado.id })) });
  await audit(tx, auth.userId, "tenant.pago.registrado", tenantId, { acuerdo: a.id, pago: creado.id,
    importe: a.moneda+" "+creado.importe, cuotas: partes.map(p => p.numero), saldo: saldo.minus(creado.importe).toString() });
  return { creado, saldo: saldo.minus(creado.importe) };
}
