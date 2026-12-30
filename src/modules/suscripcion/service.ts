// Suscripción de cada inmobiliaria a Cubiko: vencimiento, pagos y pedidos de datos.
import { ApiError } from "../../lib/errors.js";
import { espacioUsadoMb } from "../../lib/espacio.js";
import type { Limites } from "../../lib/limites.js";
import { sinImportes, type Nivel } from "../../lib/niveles.js";
import { dataCopyEmail, mailConfigured } from "../../lib/mailer.js";
import { latido } from "../../lib/latidos.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { enviarCorreo } from "../avisos/correos.js";
import { audit } from "../platform/security.js";
import { rentalDay } from "../rentals/billing.worker.js";
import type { ReceiptIssuer } from "../rentals/receipt-pdf.js";
import { copiaDeDatos } from "./datos.js";
import type { Acuerdo } from "./cuotas.js";
import { publico } from "./pagos.js";

export const iso = (fecha: Date | string | null) => fecha && new Date(fecha).toISOString().slice(0, 10);

export type Cuenta = { acuerdo: Acuerdo | null; estado: "baja" | "suspendida" | "sin_vencimiento" | "vencida" | "al_dia" | "prueba"; vence: string | null; moneda: string | null; precio: number | null; precio_propio: boolean };
export type Transferencia = { alias?: string; titular?: string; indicaciones?: string };
/** Estado, vencimiento y precio. La regla está en la base, en `cuentas()`: vence cuando termina lo último que cubre la prueba o un pago. */
export async function cuentasDe(tx: Tx, solo: string | null = null, hoy = rentalDay()) {
  const filas = await tx.$queryRaw<(Cuenta & { tenant_id: string })[]>`SELECT c.tenant_id, estado, vence::text, moneda, precio::float8, precio_propio, a.acuerdo
    FROM cuentas(${hoy}::date, ${solo}::uuid) c LEFT JOIN acuerdos_de(${solo}::uuid) a USING (tenant_id)`;
  return new Map(filas.map(({ tenant_id, ...cuenta }) => [tenant_id, cuenta]));
}
export async function cuentaDe(tx: Tx, tenantId: string, hoy?: string) {
  const cuenta = (await cuentasDe(tx, tenantId, hoy)).get(tenantId);
  if (!cuenta) throw new ApiError("NOT_FOUND", "La inmobiliaria no existe.");
  return cuenta;
}
const vigentes = { anuladoAt: null };

/** Lo que ve el administrador de la inmobiliaria en Mi cuenta. */
export async function miCuenta(auth: AccessClaims) {
  const tenantId = auth.tenantId!, espacio_mb = await espacioUsadoMb(tenantId);
  return runWithContext(auth, async (tx) => {
    const [{ cuenta, acuerdo }] = await tx.$queryRaw<[{ acuerdo: Acuerdo | null; cuenta: Pick<Cuenta, "estado" | "vence"> & { ciclo: string; limites: Limites; uso: Record<string, number>; plan: string | null; precio: { moneda: string; importe: number } | null;
      plan_siguiente: { nombre: string; desde: string } | null; transferencia: Transferencia | null } }]>`SELECT cuenta_propia(${rentalDay()}::date) AS cuenta,
        (SELECT acuerdo FROM acuerdos_de(${tenantId}::uuid)) AS acuerdo`;
    const [{ perfil, logo }] = await tx.$queryRaw<[{ perfil: ReceiptIssuer & { logo_url?: string | null }; logo: Uint8Array | null }]>`SELECT * FROM rental_receipt_issuer()`;
    const { logo_url, ...inmobiliaria } = perfil;
    const { createdAt } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { createdAt: true } });
    const ultimo = await tx.pagoSuscripcion.findFirst({ where: { tenantId, ...vigentes, acuerdoId: null, desde: { lte: new Date(rentalDay()) } }, orderBy: { hasta: "desc" }, select: { desde: true } });
    return {
      ...cuenta, acuerdo: auth.soporte ? null : acuerdo, uso: { ...cuenta.uso, espacio_mb },
      // Comienzo del período: el del último pago que empezó o, sin pagos, el alta.
      desde: acuerdo?.cubierto && acuerdo.cubierto === cuenta.vence ? acuerdo.desde : iso(ultimo?.desde ?? rentalDay(createdAt.getTime())),
      inmobiliaria: { ...inmobiliaria, logo: logo ? `data:image/webp;base64,${Buffer.from(logo).toString("base64")}` : logo_url || null },
      pagos: (await tx.pagoSuscripcion.findMany({ where: { tenantId, ...vigentes }, orderBy: [{ fecha: "desc" }, { createdAt: "desc" }], take: 60,
        select: { id: true, acuerdoId: true, fecha: true, desde: true, hasta: true, moneda: true, importe: true, medio: true, comprobanteNombre: true } })).map(({ comprobanteNombre, ...p }) => ({ ...p, comprobante: comprobanteNombre })),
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
export async function suscripcionDe(tx: Tx, tenant: { id: string; ciclo: string; pruebaHasta: Date | null }) {
  const [cuenta, pagos, acordado, solicitud] = await Promise.all([
    cuentaDe(tx, tenant.id),
    tx.pagoSuscripcion.findMany({ where: { tenantId: tenant.id }, orderBy: [{ fecha: "desc" }, { createdAt: "desc" }], take: 60 }),
    tx.cliente.findUnique({ where: { tenantId: tenant.id }, select: { precio: true, precioMoneda: true, precioCiclo: true, precioMotivo: true, precioHasta: true } }),
    tx.solicitudDatos.findFirst({ where: { tenantId: tenant.id, enviadaAt: null }, select: { createdAt: true, user: { select: { nombre: true, email: true } } } })
  ]);
  return { ...cuenta, ciclo: tenant.ciclo, pruebaHasta: iso(tenant.pruebaHasta), pagos: pagos.map(publico), solicitud, correo: mailConfigured(),
    acordado: acordado?.precio != null ? { importe: Number(acordado.precio), moneda: acordado.precioMoneda, ciclo: acordado.precioCiclo, motivo: acordado.precioMotivo, hasta: iso(acordado.precioHasta) } : null };
}

/** Estado de cuenta y pedidos pendientes, para el listado de inmobiliarias. */
export async function resumenDeCuentas(tx: Tx, nivel?: Nivel) {
  const [cuentas, solicitudes, pedidos] = await Promise.all([
    cuentasDe(tx),
    tx.solicitudDatos.findMany({ where: { enviadaAt: null }, select: { tenantId: true } }),
    tx.pedidoPlan.findMany({ where: { resueltoAt: null }, select: { tenantId: true } })
  ]);
  const piden = new Set(solicitudes.map((s) => s.tenantId)), cambian = new Set(pedidos.map((p) => p.tenantId));
  return (id: string) => ({ cuenta: sinImportes(cuentas.get(id)!, nivel), pideDatos: piden.has(id), pidePlan: cambian.has(id) });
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
    if (!await enviarCorreo(dataCopyEmail(user.email, user.nombre, tenant.nombre, await copiaDeDatos(tenantId, user.id)), { tipo: "datos", tenantId, userId: user.id })) {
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
/** Cómo está cada inmobiliaria en el mes. Se pisa hasta que el mes termina. */
export async function guardarFotos(hoy = rentalDay()) {
  const [{ total }] = await runWithContext({ rol: "worker" }, (tx) => tx.$queryRaw<[{ total: number }]>`SELECT guardar_fotos(${hoy}::date) AS total`);
  return total;
}
export function startSubscriptionWorker() {
  const tick = async () => {
    // Las tres se intentan siempre. Si falla alguna, queda a la vista en Salud.
    await latido("suscripciones", async () => {
      const fallas: unknown[] = [];
      for (const paso of [aplicarPlanes, avisarSuscripciones, guardarFotos]) await paso().catch((error) => fallas.push(error));
      if (fallas.length) throw fallas[0];
    }).catch((error) => console.error("[suscripción] Falló la revisión de cada hora", error));
  };
  setInterval(() => void tick(), 3_600_000).unref();
  void tick();
}
