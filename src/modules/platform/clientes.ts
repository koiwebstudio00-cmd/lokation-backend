// Ficha de cada inmobiliaria para la plataforma: datos comerciales, notas,
// invitaciones, usuarios y baja. Todo queda en la actividad con su detalle.
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { config } from "../../config.js";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { createInvitation, crearEnlaceDeClave, exigirCorreoLibre } from "../auth/service.js";
import { reactivar, suspender } from "../tenants/service.js";
import { cambiarIntegrante, type CambioDeUsuario } from "../users/service.js";
import { audit, cambios, revoke } from "./security.js";

export const MOTIVOS_BAJA = ["precio", "no_lo_usa", "otro_sistema", "cierre", "falta_de_pago", "otro"] as const;
export const DIAS_PARA_BORRAR = 90;
type RolEquipo = "admin" | "agente" | "community";
const ROLES: Record<string, string> = { admin: "Administrador", agente: "Vendedor", community: "Community" };

export const clienteSelect = { responsable: true, telefono: true, email: true, origen: true, bajaAt: true, bajaMotivo: true, bajaDetalle: true } as const;

async function inmobiliaria(tx: Tx, id: string) {
  const tenant = await tx.tenant.findUnique({ where: { id }, select: { id: true, nombre: true, slug: true, estado: true, razonSocial: true, cuit: true, cliente: true, _count: { select: { users: true } } } });
  if (!tenant) throw new ApiError("NOT_FOUND", "La inmobiliaria no existe.");
  return tenant;
}

export type DatosCliente = { nombre: string; razonSocial: string | null; cuit: string | null; responsable: string | null; telefono: string | null; email: string | null; origen: string | null };
export async function guardarDatos(auth: AccessClaims, id: string, data: DatosCliente) {
  return runWithContext(auth, async (tx) => {
    const antes = await inmobiliaria(tx, id), { nombre, razonSocial, cuit, ...cliente } = data;
    await tx.tenant.update({ where: { id }, data: { nombre, razonSocial, cuit } });
    const guardado = await tx.cliente.upsert({ where: { tenantId: id }, create: { tenantId: id, ...cliente }, update: cliente, select: clienteSelect });
    const detalle = cambios({
      Nombre: [antes.nombre, nombre], "Razón social": [antes.razonSocial, razonSocial], CUIT: [antes.cuit, cuit], Responsable: [antes.cliente?.responsable, cliente.responsable],
      Teléfono: [antes.cliente?.telefono, cliente.telefono], Correo: [antes.cliente?.email, cliente.email], Origen: [antes.cliente?.origen, cliente.origen]
    });
    if (detalle.cambios.length) await audit(tx, auth.userId, "tenant.datos.actualizados", id, detalle);
    return guardado;
  });
}

export async function agregarNota(auth: AccessClaims, id: string, texto: string) {
  return runWithContext(auth, async (tx) => {
    await inmobiliaria(tx, id);
    return tx.clienteNota.create({ data: { tenantId: id, autorId: auth.userId, texto }, select: { id: true } });
  });
}
export async function borrarNota(auth: AccessClaims, id: string, nota: string) {
  await runWithContext(auth, async (tx) => {
    const { count } = await tx.clienteNota.deleteMany({ where: { id: nota, tenantId: id } });
    if (!count) throw new ApiError("NOT_FOUND", "La nota no existe.");
    await audit(tx, auth.userId, "tenant.nota.borrada", id);
  });
}

export async function invitar(auth: AccessClaims, id: string, data: { email: string; rol: RolEquipo }) {
  return runWithContext(auth, async (tx) => {
    const { nombre, estado } = await inmobiliaria(tx, id);
    if (estado !== "activo") throw new ApiError("CONFLICT", "La inmobiliaria está suspendida.");
    await exigirCorreoLibre(tx, data.email);
    const { devInvitationUrl } = await createInvitation(tx, { tenantId: id, invitedBy: auth.userId, ...data }, nombre);
    await audit(tx, auth.userId, "tenant.invitacion.enviada", id, { email: data.email, rol: ROLES[data.rol]! });
    return { email: data.email, devInvitationUrl };
  });
}
async function invitacionPendiente(tx: Tx, id: string, invitacion: string) {
  const pendiente = await tx.invitation.findFirst({ where: { id: invitacion, tenantId: id, acceptedAt: null } });
  if (!pendiente) throw new ApiError("NOT_FOUND", "La invitación ya no está pendiente.");
  return pendiente;
}
/** Con otro correo la corrige; con el mismo la reenvía. El enlace anterior deja de servir. */
export async function reenviarInvitacion(auth: AccessClaims, id: string, invitacion: string, email?: string) {
  return runWithContext(auth, async (tx) => {
    const { nombre, estado } = await inmobiliaria(tx, id), pendiente = await invitacionPendiente(tx, id, invitacion);
    if (estado !== "activo") throw new ApiError("CONFLICT", "La inmobiliaria está suspendida.");
    const destino = email ?? pendiente.email;
    await exigirCorreoLibre(tx, destino, pendiente.id);
    await tx.invitation.delete({ where: { id: pendiente.id } });
    const { devInvitationUrl } = await createInvitation(tx, { tenantId: id, invitedBy: auth.userId, email: destino, rol: pendiente.rol as RolEquipo }, nombre);
    // El contacto se cargó con ese mismo correo en el alta.
    await tx.cliente.updateMany({ where: { tenantId: id, email: pendiente.email }, data: { email: destino } });
    await audit(tx, auth.userId, "tenant.invitation.renewed", id, destino === pendiente.email ? { email: destino } : cambios({ Correo: [pendiente.email, destino] }));
    return { email: destino, devInvitationUrl };
  });
}
export async function anularInvitacion(auth: AccessClaims, id: string, invitacion: string) {
  await runWithContext(auth, async (tx) => {
    const { email } = await invitacionPendiente(tx, id, invitacion);
    await tx.invitation.delete({ where: { id: invitacion } });
    await audit(tx, auth.userId, "tenant.invitacion.anulada", id, { email });
  });
}

async function integrante(tx: Tx, id: string, usuario: string) {
  const user = await tx.user.findFirst({ where: { id: usuario, tenantId: id, deletedAt: null }, select: { id: true, nombre: true, email: true, rol: true, estado: true, tenantId: true } });
  if (!user) throw new ApiError("NOT_FOUND", "La persona no pertenece a esta inmobiliaria.");
  return user;
}
export async function cambiarUsuario(auth: AccessClaims, id: string, usuario: string, data: CambioDeUsuario) {
  return runWithContext(auth, async (tx) => {
    const antes = await integrante(tx, id, usuario), user = await cambiarIntegrante(tx, antes, data);
    if (data.estado === "inactivo") await revoke(tx, usuario);
    const estado = (valor: string) => valor === "activo" ? "Activo" : "Suspendido";
    await audit(tx, auth.userId, "tenant.usuario.actualizado", id, { persona: antes.nombre, ...cambios({ Rol: [ROLES[antes.rol], ROLES[user.rol]], Estado: [estado(antes.estado), estado(user.estado)] }) });
    return user;
  });
}
export async function cerrarSesiones(auth: AccessClaims, id: string, usuario: string) {
  await runWithContext(auth, async (tx) => {
    const { nombre } = await integrante(tx, id, usuario);
    await revoke(tx, usuario);
    await audit(tx, auth.userId, "tenant.usuario.sesiones", id, { persona: nombre });
  });
}
/** Manda un enlace para crear la clave: la plataforma nunca la conoce. */
export async function enviarEnlaceDeClave(auth: AccessClaims, id: string, usuario: string) {
  const { nombre, email, estado } = await runWithContext(auth, (tx) => integrante(tx, id, usuario));
  if (estado !== "activo") throw new ApiError("CONFLICT", "La persona está suspendida. Reactivala antes de mandarle el enlace.");
  const { enviado, devUrl } = await crearEnlaceDeClave(email);
  if (!enviado && !devUrl) throw new ApiError("CONFLICT", "No se pudo enviar el correo. Revisá la configuración del servidor y probá de nuevo.");
  await runWithContext(auth, (tx) => audit(tx, auth.userId, "tenant.usuario.clave", id, { persona: nombre }));
  return { email, devUrl };
}

export async function darDeBaja(auth: AccessClaims, id: string, data: { motivo: (typeof MOTIVOS_BAJA)[number]; detalle?: string }) {
  await runWithContext(auth, async (tx) => {
    const { cliente } = await inmobiliaria(tx, id);
    if (cliente?.bajaAt) throw new ApiError("CONFLICT", "La inmobiliaria ya está dada de baja.");
    const baja = { bajaAt: new Date(), bajaMotivo: data.motivo, bajaDetalle: data.detalle || null };
    await suspender(tx, id);
    await tx.cliente.upsert({ where: { tenantId: id }, create: { tenantId: id, ...baja }, update: baja });
    await audit(tx, auth.userId, "tenant.baja", id, { motivo: data.motivo });
  });
}
export async function cambiarEstado(auth: AccessClaims, id: string, estado: "activo" | "suspendido") {
  return runWithContext(auth, async (tx) => {
    await inmobiliaria(tx, id);
    const tenant = await (estado === "activo" ? reactivar : suspender)(tx, id);
    await audit(tx, auth.userId, `tenant.${estado}`, id);
    return tenant;
  });
}

/** Sin vuelta atrás. La base exige 90 días desde la baja, o que nadie haya entrado nunca. */
export async function borrar(auth: AccessClaims, id: string, confirmacion: string) {
  await runWithContext(auth, async (tx) => {
    const { nombre, slug, cliente, _count } = await inmobiliaria(tx, id);
    if (confirmacion !== slug) throw new ApiError("VALIDATION_ERROR", `Para borrarla escribí ${slug}.`);
    if (_count.users && !(cliente?.bajaAt && cliente.bajaAt.getTime() <= Date.now() - DIAS_PARA_BORRAR * 86_400_000)) {
      throw new ApiError("CONFLICT", `Se puede borrar a los ${DIAS_PARA_BORRAR} días de la baja.`);
    }
    await tx.$executeRaw`SELECT borrar_inmobiliaria(${id}::uuid)`;
    await audit(tx, auth.userId, "tenant.borrada", id, { inmobiliaria: nombre });
  }, { timeout: 120_000 });
  // Los archivos van al final: si la base falla, no se pierde nada.
  for (const carpeta of [id, `private/${id}`]) await rm(resolve(config.LOCAL_STORAGE_DIR, carpeta), { recursive: true, force: true });
}

export type FiltroActividad = { inmobiliaria?: string; persona?: string; tipo?: keyof typeof TIPOS; pagina: number };
const TIPOS = { clientes: { startsWith: "tenant." }, pagos: { startsWith: "tenant.pago." }, planes: { startsWith: "plan." }, avisos: { startsWith: "aviso." }, equipo: { startsWith: "operator." }, soporte: { startsWith: "tenant.soporte." } } as const;
const POR_PAGINA = 30;
/** Soporte no ve lo de pagos, planes y ajustes, que trae importes. */
export const visibles = (auth: AccessClaims) => auth.nivel === "soporte" ? { NOT: ["tenant.pago.", "plan.", "ajustes."].map((p) => ({ action: { startsWith: p } })) } : {};
export async function actividad(auth: AccessClaims, f: FiltroActividad) {
  return runWithContext(auth, async (tx) => {
    const where = { ...visibles(auth), targetId: f.inmobiliaria, actorId: f.persona, action: f.tipo && TIPOS[f.tipo] };
    const [filas, total] = await Promise.all([
      tx.platformAudit.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: POR_PAGINA, skip: (f.pagina - 1) * POR_PAGINA }),
      tx.platformAudit.count({ where })
    ]);
    return { data: await conNombres(tx, filas), total, paginas: Math.max(1, Math.ceil(total / POR_PAGINA)) };
  });
}
type Fila = { actorId: string; targetId: string; action: string };
/** Quién lo hizo y sobre qué. Si ya no existe, queda el nombre guardado en el detalle. */
export async function conNombres<T extends Fila>(tx: Tx, filas: T[]) {
  const ids = [...new Set(filas.flatMap((f) => [f.actorId, f.targetId]))], donde = { where: { id: { in: ids } }, select: { id: true, nombre: true } };
  const [personas, tenants, planes] = await Promise.all([tx.user.findMany(donde), tx.tenant.findMany(donde), tx.plan.findMany(donde)]);
  const nombres = new Map([...personas, ...tenants, ...planes].map((x) => [x.id, x.nombre]));
  return filas.map((f) => ({ ...f, actor: nombres.get(f.actorId) ?? null, destino: f.targetId === f.actorId ? null : nombres.get(f.targetId) ?? null }));
}
