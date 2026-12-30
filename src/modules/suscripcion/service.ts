// Suscripción de cada inmobiliaria a Cubiko: vencimiento, pagos y pedidos de datos.
import { ApiError } from "../../lib/errors.js";
import { espacioUsadoMb } from "../../lib/espacio.js";
import type { Limites } from "../../lib/limites.js";
import { dataCopyEmail, mailConfigured, sendMail } from "../../lib/mailer.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { audit } from "../platform/security.js";
import { rentalDay } from "../rentals/billing.worker.js";
import type { ReceiptIssuer } from "../rentals/receipt-pdf.js";
import { copiaDeDatos } from "./datos.js";

const iso = (fecha: Date | string | null) => fecha && new Date(fecha).toISOString().slice(0, 10);

/** Vence cuando termina lo último que cubre la prueba o un pago. Sin ninguno, no vence. */
export function estadoDeCuenta(cuenta: { estado: string; baja?: boolean; pruebaHasta: Date | string | null; pagadoHasta: Date | string | null }, hoy = rentalDay()) {
  const prueba = iso(cuenta.pruebaHasta), pagado = iso(cuenta.pagadoHasta);
  const vence = [prueba, pagado].filter((f) => f !== null).sort().at(-1) ?? null;
  const estado = cuenta.baja ? "baja" : cuenta.estado === "suspendido" ? "suspendida" : !vence ? "sin_vencimiento" : vence < hoy ? "vencida" : pagado && pagado >= hoy ? "al_dia" : "prueba";
  return { estado, vence } as const;
}

const vigentes = { anuladoAt: null };
const pagadoHasta = async (tx: Tx, tenantId: string) =>
  (await tx.pagoSuscripcion.aggregate({ where: { tenantId, ...vigentes }, _max: { hasta: true } }))._max.hasta;

/** Lo que ve el administrador de la inmobiliaria en Mi cuenta. */
export async function miCuenta(auth: AccessClaims) {
  const tenantId = auth.tenantId!, espacio_mb = await espacioUsadoMb(tenantId);
  return runWithContext(auth, async (tx) => {
    const [{ cuenta }] = await tx.$queryRaw<[{ cuenta: { estado: string; ciclo: string; prueba_hasta: string | null; limites: Limites; uso: Record<string, number>;
      plan: { nombre: string; moneda: string; precio: number | null } | null; plan_siguiente: { nombre: string; desde: string } | null } }]>`SELECT cuenta_propia() AS cuenta`;
    const [{ perfil, logo }] = await tx.$queryRaw<[{ perfil: ReceiptIssuer & { logo_url?: string | null }; logo: Uint8Array | null }]>`SELECT * FROM rental_receipt_issuer()`;
    const { logo_url, ...inmobiliaria } = perfil;
    const { createdAt } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { createdAt: true } });
    const ultimo = await tx.pagoSuscripcion.findFirst({ where: { tenantId, ...vigentes, desde: { lte: new Date(rentalDay()) } }, orderBy: { hasta: "desc" }, select: { desde: true } });
    return {
      ...estadoDeCuenta({ estado: cuenta.estado, pruebaHasta: cuenta.prueba_hasta, pagadoHasta: await pagadoHasta(tx, tenantId) }),
      // Comienzo del período: el del último pago que empezó o, sin pagos, el alta.
      desde: iso(ultimo?.desde ?? rentalDay(createdAt.getTime())),
      ciclo: cuenta.ciclo, plan: cuenta.plan, plan_siguiente: cuenta.plan_siguiente, limites: cuenta.limites, uso: { ...cuenta.uso, espacio_mb },
      inmobiliaria: { ...inmobiliaria, logo: logo ? `data:image/webp;base64,${Buffer.from(logo).toString("base64")}` : logo_url || null },
      pagos: await tx.pagoSuscripcion.findMany({ where: { tenantId, ...vigentes }, orderBy: [{ fecha: "desc" }, { createdAt: "desc" }], take: 60,
        select: { id: true, fecha: true, desde: true, hasta: true, moneda: true, importe: true, medio: true } }),
      solicitud: await tx.solicitudDatos.findFirst({ where: { tenantId }, orderBy: { createdAt: "desc" }, select: { createdAt: true, enviadaAt: true, user: { select: { nombre: true, email: true } } } })
    };
  });
}

type PlanOfrecido = { id: string; nombre: string; descripcion: string | null; moneda: string; precio_mensual: number | null; precio_anual: number | null; limites: Limites; funciones: string[]; recomendado: boolean; actual: boolean };
const ofrecidos = async (tx: Tx) => (await tx.$queryRaw<[{ planes: PlanOfrecido[] }]>`SELECT planes_ofrecidos() AS planes`)[0].planes;
/** Para comparar y pedir un cambio desde Mi cuenta. */
export async function planesDisponibles(auth: AccessClaims) {
  return runWithContext(auth, async (tx) => ({ planes: await ofrecidos(tx),
    pedido: await tx.pedidoPlan.findFirst({ where: { tenantId: auth.tenantId!, resueltoAt: null }, select: { planId: true, createdAt: true } }) }));
}
export async function pedirPlan(auth: AccessClaims, planId: string) {
  await runWithContext(auth, async (tx) => {
    const plan = (await ofrecidos(tx)).find((p) => p.id === planId);
    if (!plan) throw new ApiError("NOT_FOUND", "Ese plan ya no está disponible.");
    if (plan.actual) throw new ApiError("CONFLICT", "Ya tenés ese plan.");
    // El índice único cubre dos pedidos a la vez.
    const { count } = await tx.pedidoPlan.createMany({ data: { tenantId: auth.tenantId!, planId, userId: auth.userId }, skipDuplicates: true });
    if (!count) throw new ApiError("CONFLICT", "Ya hay un pedido de cambio en curso. Te avisamos cuando esté.");
  });
}

export async function pedirDatos(auth: AccessClaims) {
  const tenantId = auth.tenantId!;
  await runWithContext(auth, async (tx) => {
    // El índice único cubre dos pedidos a la vez.
    const { count } = await tx.solicitudDatos.createMany({ data: { tenantId, userId: auth.userId }, skipDuplicates: true });
    if (!count) throw new ApiError("CONFLICT", "Ya hay un pedido en curso. Te avisamos cuando salga.");
  });
}

/** Lo que ve la plataforma en la ficha de la inmobiliaria. */
export async function suscripcionDe(tx: Tx, tenant: { id: string; estado: string; baja: boolean; ciclo: string; pruebaHasta: Date | null }) {
  const [pagos, pagado, solicitud] = await Promise.all([
    tx.pagoSuscripcion.findMany({ where: { tenantId: tenant.id }, orderBy: [{ fecha: "desc" }, { createdAt: "desc" }], take: 60 }),
    pagadoHasta(tx, tenant.id),
    tx.solicitudDatos.findFirst({ where: { tenantId: tenant.id, enviadaAt: null }, select: { createdAt: true, user: { select: { nombre: true, email: true } } } })
  ]);
  return { ...estadoDeCuenta({ ...tenant, pagadoHasta: pagado }), ciclo: tenant.ciclo, pruebaHasta: iso(tenant.pruebaHasta), pagos, solicitud, correo: mailConfigured() };
}

/** Estado de cuenta y pedidos pendientes, para el listado de inmobiliarias. */
export async function resumenDeCuentas(tx: Tx) {
  const [pagos, solicitudes, pedidos] = await Promise.all([
    tx.pagoSuscripcion.groupBy({ by: ["tenantId"], where: vigentes, _max: { hasta: true } }),
    tx.solicitudDatos.findMany({ where: { enviadaAt: null }, select: { tenantId: true } }),
    tx.pedidoPlan.findMany({ where: { resueltoAt: null }, select: { tenantId: true } })
  ]);
  const hasta = new Map(pagos.map((p) => [p.tenantId, p._max.hasta])), piden = new Set(solicitudes.map((s) => s.tenantId)), cambian = new Set(pedidos.map((p) => p.tenantId));
  return (t: { id: string; estado: string; baja: boolean; pruebaHasta: Date | null }) =>
    ({ cuenta: estadoDeCuenta({ ...t, pagadoHasta: hasta.get(t.id) ?? null }), pideDatos: piden.has(t.id), pidePlan: cambian.has(t.id) });
}

export type NuevoPago = { fecha: string; desde: string; hasta: string; moneda: string; importe: number; medio: string; nota?: string };
export async function registrarPago(auth: AccessClaims, tenantId: string, pago: NuevoPago) {
  return runWithContext(auth, async (tx) => {
    if (!await tx.tenant.findUnique({ where: { id: tenantId }, select: { id: true } })) throw new ApiError("NOT_FOUND", "La inmobiliaria no existe.");
    const creado = await tx.pagoSuscripcion.create({ data: { ...pago, fecha: new Date(pago.fecha), desde: new Date(pago.desde), hasta: new Date(pago.hasta),
      nota: pago.nota || null, tenantId, creadoPor: auth.userId } });
    await audit(tx, auth.userId, "tenant.pago.registrado", tenantId, { importe: `${pago.moneda} ${pago.importe}`, desde: pago.desde, hasta: pago.hasta });
    return creado;
  });
}

export async function anularPago(auth: AccessClaims, tenantId: string, id: string) {
  await runWithContext(auth, async (tx) => {
    const [pago] = await tx.pagoSuscripcion.updateManyAndReturn({ where: { id, tenantId, ...vigentes }, data: { anuladoAt: new Date(), anuladoPor: auth.userId } });
    if (!pago) throw new ApiError("NOT_FOUND", "El pago no existe o ya está anulado.");
    await audit(tx, auth.userId, "tenant.pago.anulado", tenantId, { importe: `${pago.moneda} ${pago.importe}`, desde: iso(pago.desde), hasta: iso(pago.hasta) });
  });
}

async function pedidoPendiente(auth: AccessClaims, tenantId: string) {
  const pedido = await runWithContext(auth, (tx) => tx.solicitudDatos.findFirst({ where: { tenantId, enviadaAt: null },
    select: { id: true, user: { select: { id: true, nombre: true, email: true } }, tenant: { select: { nombre: true } } } }));
  if (!pedido) throw new ApiError("NOT_FOUND", "No hay un pedido de datos pendiente.");
  return pedido;
}

/** Se pueden bajar solo si la inmobiliaria los pidió o si está dada de baja. */
export async function descargarDatos(auth: AccessClaims, tenantId: string) {
  const deBaja = await runWithContext(auth, (tx) => tx.user.findFirst({ where: { tenantId, rol: "admin", tenant: { cliente: { bajaAt: { not: null } } } }, orderBy: { createdAt: "asc" }, select: { id: true } }));
  const { id } = deBaja ?? (await pedidoPendiente(auth, tenantId)).user;
  const archivo = await copiaDeDatos(tenantId, id);
  await runWithContext(auth, (tx) => audit(tx, auth.userId, "tenant.datos.descargados", tenantId));
  return archivo;
}

/** `manual`: la plataforma ya los mandó por su cuenta. */
export async function enviarDatos(auth: AccessClaims, tenantId: string, por: "correo" | "manual") {
  const { id, user, tenant } = await pedidoPendiente(auth, tenantId);
  if (por === "correo") {
    if (!mailConfigured()) throw new ApiError("CONFLICT", "Falta configurar el correo en el servidor. Descargá el archivo y mandalo vos.");
    if (!await sendMail(dataCopyEmail(user.email, user.nombre, tenant.nombre, await copiaDeDatos(tenantId, user.id)))) {
      throw new ApiError("CONFLICT", "No se pudo enviar el correo. Probá de nuevo o descargá el archivo y mandalo vos.");
    }
  }
  await runWithContext(auth, async (tx) => {
    await tx.solicitudDatos.updateMany({ where: { id, enviadaAt: null }, data: { enviadaAt: new Date(), enviadaPor: auth.userId } });
    await audit(tx, auth.userId, "tenant.datos.enviados", tenantId);
  });
}

/** Un aviso cinco días antes de vencer y otro al vencer. */
export async function avisarSuscripciones(hoy = rentalDay()) {
  const [{ total }] = await runWithContext({ rol: "worker" }, (tx) => tx.$queryRaw<[{ total: number }]>`SELECT avisar_suscripciones(${hoy}::date) AS total`);
  return total;
}
/** Cambios de plan programados que ya llegaron a su día. */
export async function aplicarPlanes(hoy = rentalDay()) {
  const [{ total }] = await runWithContext({ rol: "worker" }, (tx) => tx.$queryRaw<[{ total: number }]>`SELECT aplicar_planes(${hoy}::date) AS total`);
  return total;
}
export function startSubscriptionWorker() {
  const tick = async () => {
    await aplicarPlanes().catch((error) => console.error("[suscripción] No se pudieron aplicar los cambios de plan", error));
    await avisarSuscripciones().catch((error) => console.error("[suscripción] No se pudieron enviar los avisos", error));
  };
  setInterval(() => void tick(), 3_600_000).unref();
  void tick();
}
