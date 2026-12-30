// Contacto de soporte y acceso al panel de una inmobiliaria. El permiso lo da
// su administrador, dura hasta 24 horas y se corta cuando quiera. Quien entra
// ve lo mismo que esa persona y no puede guardar nada: lo impide `requireAuth`
// y, por debajo, cada transacción se abre en solo lectura.
import { config } from "../../config.js";
import { ApiError } from "../../lib/errors.js";
import { runWithContext } from "../../lib/prisma.js";
import { randomToken, sha256, signAccessToken, type AccessClaims } from "../../lib/tokens.js";
import { audit, cambios } from "../platform/security.js";

export type Contacto = { whatsapp?: string; correo?: string; horario?: string };
const HORA = 3_600_000, CODIGO_MS = 60_000;
const vigente = () => ({ cortadoAt: null, hasta: { gt: new Date() } });
const conEntradas = { administrador: { select: { nombre: true } }, entradas: { select: { id: true, operador: true, createdAt: true }, orderBy: { createdAt: "desc" as const } } };

/* ── En el panel ─────────────────────────────────────────────────────── */

export const contacto = (auth: AccessClaims) => runWithContext(auth, async (tx) => (await tx.$queryRaw<[{ contacto: Contacto }?]>`SELECT contacto_de_soporte() AS contacto`)[0]?.contacto ?? {});
/** Para el cartel: si hay un acceso abierto, hasta cuándo. */
export const accesoVigente = (auth: AccessClaims) => runWithContext(auth, (tx) => tx.accesoSoporte.findFirst({ where: { tenantId: auth.tenantId!, ...vigente() }, select: { id: true, hasta: true } }));
export const accesos = (auth: AccessClaims, tenantId: string) => runWithContext(auth, (tx) => tx.accesoSoporte.findMany({ where: { tenantId }, orderBy: { createdAt: "desc" }, take: 10, include: conEntradas }));

export async function darAcceso(auth: AccessClaims, horas: number) {
  await runWithContext(auth, async (tx) => {
    // Dos a la vez no abren dos accesos.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"soporte:" + auth.tenantId}, 0))`;
    if (await tx.accesoSoporte.findFirst({ where: { tenantId: auth.tenantId!, ...vigente() } })) throw new ApiError("CONFLICT", "Soporte ya tiene acceso. Cortalo antes de dar otro.");
    const createdAt = new Date();
    await tx.accesoSoporte.create({ data: { tenantId: auth.tenantId!, otorgadoPor: auth.userId, createdAt, hasta: new Date(createdAt.getTime() + horas * HORA) } });
  });
}
export async function cortarAcceso(auth: AccessClaims) {
  await runWithContext(auth, async (tx) => {
    const { count } = await tx.accesoSoporte.updateMany({ where: { tenantId: auth.tenantId!, ...vigente() }, data: { cortadoAt: new Date() } });
    if (!count) throw new ApiError("CONFLICT", "Soporte ya no tiene acceso.");
  });
}

/* ── Desde la plataforma ─────────────────────────────────────────────── */

export async function pedirAcceso(auth: AccessClaims, tenantId: string) {
  await runWithContext(auth, async (tx) => {
    const avisados = await tx.$queryRaw<unknown[]>`SELECT * FROM avisar_administradores(${tenantId}::uuid, 'Soporte pide ver tu panel', 'Para ayudarte, necesita que le des acceso. No puede guardar cambios y lo cortás cuando quieras.', '/cuenta?seccion=soporte')`;
    if (!avisados.length) throw new ApiError("CONFLICT", "La inmobiliaria no tiene un administrador activo para pedirle.");
    await audit(tx, auth.userId, "tenant.soporte.pedido", tenantId);
  });
}
/** Una dirección que sirve una vez y por un minuto. */
export async function entrar(auth: AccessClaims, tenantId: string) {
  const codigo = randomToken();
  const acceso = await runWithContext(auth, async (tx) => {
    const acceso = await tx.accesoSoporte.findFirst({ where: { tenantId, ...vigente() } });
    if (!acceso) throw new ApiError("CONFLICT", "La inmobiliaria no tiene un acceso abierto. Pedile que lo dé desde Mi cuenta.");
    const { nombre } = await tx.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { nombre: true } });
    await tx.soporteEntrada.createMany({ data: { accesoId: acceso.id, operadorId: auth.userId, operador: nombre } });
    await audit(tx, auth.userId, "tenant.soporte.entrada", tenantId);
    return acceso;
  });
  await runWithContext({ rol: "auth" }, (tx) => tx.authChallenge.create({ data: { id: sha256(codigo), kind: "soporte", userId: auth.userId, challenge: acceso.id, expiresAt: new Date(Date.now() + CODIGO_MS) } }));
  return { url: `${config.FRONT_URL.replace(/\/+$/, "")}/api/auth/soporte?codigo=${codigo}` };
}
/** Cambia el código por una sesión que termina con el permiso y no se renueva. */
export async function abrirSesion(codigo: string) {
  return runWithContext({ rol: "auth" }, async (tx) => {
    const vencido = new ApiError("UNAUTHORIZED", "El enlace venció o ya se usó. Volvé a entrar desde superadmin.");
    const donde = { id: sha256(codigo), kind: "soporte", expiresAt: { gt: new Date() } }, pase = await tx.authChallenge.findFirst({ where: donde });
    if (!pase?.userId || !(await tx.authChallenge.deleteMany({ where: donde })).count) throw vencido;
    const acceso = await tx.accesoSoporte.findFirst({ where: { id: pase.challenge, ...vigente() }, include: { administrador: { select: { authVersion: true, tenant: { select: { authVersion: true } } } } } });
    if (!acceso) throw vencido;
    const segundos = Math.floor((acceso.hasta.getTime() - Date.now()) / 1000), { authVersion, tenant } = acceso.administrador;
    const access = await signAccessToken({ userId: acceso.otorgadoPor, userAuthVersion: authVersion, tenantId: acceso.tenantId, authVersion: tenant!.authVersion, rol: "admin", soporte: { acceso: acceso.id, operador: pase.userId } }, segundos);
    return { access, csrf: randomToken(), segundos };
  });
}

export async function guardarContacto(auth: AccessClaims, datos: Contacto) {
  await runWithContext(auth, async (tx) => {
    const { contacto } = await tx.ajustesPlataforma.findUniqueOrThrow({ where: { id: true } }), antes = contacto as Contacto;
    await tx.ajustesPlataforma.update({ where: { id: true }, data: { contacto: datos } });
    const detalle = cambios({ WhatsApp: [antes.whatsapp, datos.whatsapp], Correo: [antes.correo, datos.correo], Horario: [antes.horario, datos.horario] });
    if (detalle.cambios.length) await audit(tx, auth.userId, "ajustes.contacto", auth.userId, detalle);
  });
}
