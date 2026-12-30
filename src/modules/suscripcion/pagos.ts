// Cobro de Cubiko a cada inmobiliaria: pagos con comprobante, precio acordado,
// datos para transferir y recordatorios. Los carga la plataforma a mano.
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/errors.js";
import { paymentReminderEmail } from "../../lib/mailer.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { deletePrivateFile, detectPrivateFile, readPrivateFile, savePrivateFile } from "../../lib/rental-documents-storage.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { enviarCorreo } from "../avisos/correos.js";
import { audit, cambios } from "../platform/security.js";
import { acuerdoDe, bloquearCuenta, imputar, type Abono } from "./cuotas.js";
import { rentalDay } from "../rentals/billing.worker.js";
import { cuentaDe, iso, type Transferencia } from "./service.js";

const dia = (fecha: Date | string) => iso(fecha)!.split("-").reverse().join("/");
export const dinero = (moneda: string, importe: Prisma.Decimal | number) => `${moneda} ${Number(importe).toLocaleString("es-AR", { maximumFractionDigits: 2 })}`;

async function inmobiliaria(tx: Tx, id: string) {
  const tenant = await tx.tenant.findUnique({ where: { id }, select: { nombre: true, ciclo: true, plan: { select: { nombre: true } } } });
  if (!tenant) throw new ApiError("NOT_FOUND", "La inmobiliaria no existe.");
  return tenant;
}

/* ── Pagos ───────────────────────────────────────────────────────────── */

type Fila = Prisma.PagoSuscripcionGetPayload<object>;
/** La clave del archivo no sale de acá. */
export const publico = <T extends Fila>({ comprobanteClave: _clave, comprobanteNombre, comprobanteMime: _mime, ...pago }: T) => ({ ...pago, comprobante: comprobanteNombre });

export type NuevoPago = { fecha: string; desde: string; hasta: string; moneda: string; importe: number; medio: string; nota?: string };
export async function registrarPago(auth: AccessClaims, tenantId: string, pago: NuevoPago | Abono) {
  return runWithContext(auth, async (tx) => {
    const tenant = await bloquearCuenta(tx, tenantId);
    if ("acuerdo_id" in pago) {
      const { creado, saldo } = await imputar(tx, auth, tenantId, pago);
      await tx.$executeRaw`SELECT avisar_pago_cuotas(${tenantId}::uuid, ${dinero(creado.moneda,creado.importe)}, ${dinero(creado.moneda,saldo)})`;
      return publico(creado);
    }
    if ((await acuerdoDe(tx, tenantId))?.proximo || await tx.acuerdoSuscripcion.count({ where: {
      tenantId, anuladoAt: null, desde: { lte: new Date(pago.hasta) }, hasta: { gte: new Date(pago.desde) }
    } })) throw new ApiError("CONFLICT", "Hay un acuerdo anual. Registrá el pago contra sus cuotas.");
    if (tenant.ciclo === "anual") {
      // El período es inclusivo. El día anterior al aniversario cierra el año.
      const inicio = new Date(pago.desde);
      const aniversario = new Date(Date.UTC(inicio.getUTCFullYear() + 1, inicio.getUTCMonth(), inicio.getUTCDate()));
      const cubreAnio = new Date(pago.hasta).getTime() >= aniversario.getTime() - 86_400_000;
      if (cubreAnio) {
        const cuenta = await cuentaDe(tx, tenantId, pago.fecha);
        if (cuenta.precio != null && cuenta.moneda === pago.moneda && new Prisma.Decimal(pago.importe).lt(cuenta.precio))
          throw new ApiError("CONFLICT", "El importe no cubre el año. Cargá solo el período de la cuota o ajustá el precio acordado.");
        if (cuenta.precio != null && cuenta.moneda !== pago.moneda && !pago.nota?.trim())
          throw new ApiError("VALIDATION_ERROR", "Documentá en la nota la equivalencia con el precio anual acordado.");
      }
      // Serializar altas repetidas del mismo período. Una cuota anulada se puede volver a cargar.
      const repetido = await tx.pagoSuscripcion.findFirst({ where: { tenantId, anuladoAt: null,
        desde: new Date(pago.desde), hasta: new Date(pago.hasta) }, select: { id: true } });
      if (repetido) throw new ApiError("CONFLICT", "Ya hay un pago vigente que cubre ese período.");
    }
    const creado = await tx.pagoSuscripcion.create({ data: { ...pago, fecha: new Date(pago.fecha), desde: new Date(pago.desde), hasta: new Date(pago.hasta),
      nota: pago.nota || null, tenantId, creadoPor: auth.userId } });
    await audit(tx, auth.userId, "tenant.pago.registrado", tenantId, { importe: dinero(pago.moneda, pago.importe), desde: pago.desde, hasta: pago.hasta });
    await tx.$executeRaw`SELECT avisar_pago(${tenantId}::uuid, ${dinero(pago.moneda, pago.importe)}, ${dia(pago.hasta)})`;
    return publico(creado);
  });
}
/** Deja de contar para el vencimiento. El registro y su comprobante quedan. */
export async function anularPago(auth: AccessClaims, tenantId: string, id: string, motivo: string) {
  await runWithContext(auth, async (tx) => {
    await bloquearCuenta(tx, tenantId);
    const [pago] = await tx.pagoSuscripcion.updateManyAndReturn({ where: { id, tenantId, anuladoAt: null }, data: { anuladoAt: new Date(), anuladoPor: auth.userId, anuladoMotivo: motivo } });
    if (!pago) throw new ApiError("NOT_FOUND", "El pago no existe o ya está anulado.");
    await audit(tx, auth.userId, "tenant.pago.anulado", tenantId, { pago: id, acuerdo: pago.acuerdoId, importe: dinero(pago.moneda, pago.importe), desde: iso(pago.desde), hasta: iso(pago.hasta), porque: motivo });
  });
}

export type FiltroPagos = { mes?: string; medio?: string; moneda?: string; ver?: "sin_comprobante" | "anulados" };
/** De todas las inmobiliarias. Los totales no cuentan los anulados. */
export async function listarPagos(auth: AccessClaims, { mes, medio, moneda, ver }: FiltroPagos) {
  const desde = mes && new Date(mes + "-01"), hasta = desde && new Date(Date.UTC(desde.getUTCFullYear(), desde.getUTCMonth() + 1, 1));
  const where: Prisma.PagoSuscripcionWhereInput = { medio, moneda, ...(desde && { fecha: { gte: desde, lt: hasta } }),
    anuladoAt: ver === "anulados" ? { not: null } : null, ...(ver === "sin_comprobante" && { comprobanteClave: null }) };
  return runWithContext(auth, async (tx) => {
    // ponytail: sin paginar; alcanza para años de pagos mensuales. Si crece, paginar como la actividad.
    const [pagos, totales] = await Promise.all([
      tx.pagoSuscripcion.findMany({ where, include: { tenant: { select: { nombre: true } } }, orderBy: [{ fecha: "desc" }, { createdAt: "desc" }], take: 2000 }),
      tx.pagoSuscripcion.groupBy({ by: ["moneda"], where, _sum: { importe: true }, _count: true, orderBy: { moneda: "desc" } })
    ]);
    return { data: pagos.map(publico), totales: totales.map((t) => ({ moneda: t.moneda, importe: t._sum.importe, cantidad: t._count })) };
  });
}

/* ── Comprobantes ────────────────────────────────────────────────────── */

export async function adjuntarComprobante(auth: AccessClaims, tenantId: string, id: string, nombre: string, contenido: unknown) {
  if (!Buffer.isBuffer(contenido)) throw new ApiError("VALIDATION_ERROR", "Adjuntá un PDF o una imagen de hasta 10 MB.");
  const { mime, extension } = detectPrivateFile(contenido), donde = { id, tenantId };
  const buscar = (tx: Tx) => tx.pagoSuscripcion.findFirst({ where: donde });
  if (!await runWithContext(auth, buscar)) throw new ApiError("NOT_FOUND", "El pago no existe.");
  const clave = `${tenantId}/comprobantes/${id}/${randomUUID()}.${extension}`;
  await savePrivateFile(clave, contenido);
  try {
    const anterior = await runWithContext(auth, async (tx) => {
      const pago = (await buscar(tx))!;
      await tx.pagoSuscripcion.updateMany({ where: donde, data: { comprobanteClave: clave, comprobanteNombre: nombre, comprobanteMime: mime } });
      await audit(tx, auth.userId, "tenant.pago.comprobante", tenantId, { importe: dinero(pago.moneda, pago.importe), archivo: nombre });
      return pago.comprobanteClave;
    });
    if (anterior) await deletePrivateFile(anterior).catch(() => undefined);
  } catch (error) { await deletePrivateFile(clave).catch(() => undefined); throw error; }
}
/** El administrador ve los de sus pagos; la plataforma, todos. */
export async function comprobante(auth: AccessClaims, tenantId: string, id: string) {
  const pago = await runWithContext(auth, (tx) => tx.pagoSuscripcion.findFirst({ where: { id, tenantId, ...(auth.rol !== "super_admin" && { anuladoAt: null }) } }));
  if (!pago?.comprobanteClave) throw new ApiError("NOT_FOUND", "El comprobante no existe.");
  return { nombre: pago.comprobanteNombre!, mime: pago.comprobanteMime!, contenido: await readPrivateFile(pago.comprobanteClave) };
}

/* ── Precio, transferencia y recordatorio ────────────────────────────── */

export type PrecioAcordado = { importe: number; moneda: string; motivo: string; hasta: string | null };
/** Vale para la forma de pago actual. Con `null` vuelve a regir el del plan. */
export async function acordarPrecio(auth: AccessClaims, tenantId: string, precio: PrecioAcordado | null) {
  await runWithContext(auth, async (tx) => {
    const { ciclo } = await inmobiliaria(tx, tenantId), antes = await tx.cliente.findUnique({ where: { tenantId } });
    const datos = precio ? { precio: precio.importe, precioMoneda: precio.moneda, precioCiclo: ciclo, precioMotivo: precio.motivo, precioHasta: precio.hasta && new Date(precio.hasta) }
      : { precio: null, precioMoneda: null, precioCiclo: null, precioMotivo: null, precioHasta: null };
    const despues = await tx.cliente.upsert({ where: { tenantId }, create: { tenantId, ...datos }, update: datos });
    const texto = (c: typeof antes) => c?.precio == null ? "Según el plan" : `${dinero(c.precioMoneda!, c.precio)} ${c.precioCiclo === "anual" ? "por año" : "por mes"}`;
    const detalle = cambios({ Precio: [texto(antes), texto(despues)], Motivo: [antes?.precioMotivo, despues.precioMotivo], "Vale hasta": [antes?.precioHasta && dia(antes.precioHasta), despues.precioHasta && dia(despues.precioHasta)] });
    if (detalle.cambios.length) await audit(tx, auth.userId, "tenant.pago.precio", tenantId, detalle);
  });
}

export const leerTransferencia = (auth: AccessClaims) => runWithContext(auth, async (tx) =>
  ((await tx.ajustesPlataforma.findUnique({ where: { id: true } }))?.transferencia ?? {}) as Transferencia);
export async function guardarTransferencia(auth: AccessClaims, datos: Transferencia) {
  await runWithContext(auth, async (tx) => {
    const antes = await tx.ajustesPlataforma.findUniqueOrThrow({ where: { id: true } }), previos = antes.transferencia as Transferencia;
    await tx.ajustesPlataforma.update({ where: { id: true }, data: { transferencia: datos } });
    const detalle = cambios({ Alias: [previos.alias, datos.alias], Titular: [previos.titular, datos.titular], Indicaciones: [previos.indicaciones, datos.indicaciones] });
    if (detalle.cambios.length) await audit(tx, auth.userId, "ajustes.transferencia", auth.userId, detalle);
  });
}

/** Aviso en el panel y correo a los administradores. Devuelve a cuántos les salió el correo. */
export async function recordarPago(auth: AccessClaims, tenantId: string) {
  const { nombre, cuenta, transferencia, destinos } = await runWithContext(auth, async (tx) => {
    const { nombre } = await inmobiliaria(tx, tenantId), cuenta = await cuentaDe(tx, tenantId);
    const cuota = cuenta.acuerdo?.cuotas.find(c => Number(c.saldo) > 0);
    const vence = cuota?.vencimiento ?? cuenta.vence;
    if (!vence || ["baja", "suspendida"].includes(cuenta.estado)) throw new ApiError("CONFLICT", "La cuenta no tiene un vencimiento para recordar.");
    const importe = cuenta.precio != null ? ` Son ${dinero(cuenta.moneda!, cuenta.precio)}.` : "";
    const texto = cuota
      ? `La cuota ${cuota.numero} ${vence < rentalDay() ? "venció" : "vence"} el ${dia(vence)}. Quedan ${dinero(cuenta.acuerdo!.moneda, Number(cuota.saldo))} de esa cuota.`
      : `Tu plan ${cuenta.estado === "vencida" ? "venció" : "vence"} el ${dia(vence)}.${importe}`;
    const destinos = await tx.$queryRaw<{ nombre: string; email: string }[]>`SELECT * FROM avisar_administradores(${tenantId}::uuid, 'Recordatorio de pago', ${texto}, '/cuenta')`;
    if (!destinos.length) throw new ApiError("CONFLICT", "La inmobiliaria no tiene un administrador activo para avisarle.");
    await audit(tx, auth.userId, "tenant.pago.recordatorio", tenantId, { vence });
    return { nombre, cuenta: texto, transferencia: ((await tx.ajustesPlataforma.findUnique({ where: { id: true } }))?.transferencia ?? {}) as Transferencia, destinos };
  });
  const enviados = await Promise.all(destinos.map((d) => enviarCorreo(paymentReminderEmail(d.email, d.nombre, nombre, cuenta, transferencia), { tipo: "recordatorio", tenantId })));
  return { correos: enviados.filter(Boolean).length };
}
