import { runWithContext } from "../../lib/prisma.js";
import { ApiError } from "../../lib/errors.js";
import { espacioUsadoMb } from "../../lib/espacio.js";
import { sinImportes, type Nivel } from "../../lib/niveles.js";
import { hashPassword } from "../../lib/passwords.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { suscripcionDe } from "../suscripcion/service.js";
import { clienteSelect } from "./clientes.js";
import { audit, avisarAcceso, cambios, revoke } from "./security.js";
const safe = { id: true, nombre: true, email: true, estado: true, createdAt: true } as const, operador = { ...safe, nivel: true } as const;
const NIVELES: Record<string, string> = { completo: "Completo", soporte: "Soporte" };
export async function listOperators(auth: AccessClaims) {
  const operadores = await runWithContext(auth, (tx) => tx.user.findMany({ where: { rol: "super_admin", deletedAt: null }, select: operador, orderBy: { createdAt: "asc" } }));
  return runWithContext({ rol: "auth" }, async (tx) => {
    const ids = { in: operadores.map((o) => o.id) };
    const [seguros, sesiones] = await Promise.all([tx.userSecurity.findMany({ where: { userId: ids, enabled: true }, select: { userId: true } }),
      tx.refreshToken.findMany({ where: { userId: ids }, orderBy: { createdAt: "desc" }, select: { userId: true, createdAt: true, revokedAt: true, expiresAt: true } })]);
    return operadores.map((o) => { const suyas = sesiones.filter((s) => s.userId === o.id);
      return { ...o, dosPasos: seguros.some((s) => s.userId === o.id), ultimo_ingreso: suyas[0]?.createdAt ?? null, sesiones: suyas.filter((s) => !s.revokedAt && s.expiresAt > new Date()).length }; });
  });
}
export async function createOperator(auth: AccessClaims, data: { nombre: string; email: string; password: string; nivel: Nivel }) {
  const passwordHash = await hashPassword(data.password);
  return runWithContext(auth, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(710011)`;
    if (await tx.user.findUnique({ where: { email: data.email } })) throw new ApiError("CONFLICT", "Ese email ya tiene una cuenta.");
    const user = await tx.user.create({ data: { nombre: data.nombre, email: data.email, passwordHash, rol: "super_admin", nivel: data.nivel }, select: operador });
    await audit(tx, auth.userId, "operator.created", user.id, { persona: user.nombre, alcance: `Nivel ${NIVELES[user.nivel]}` });
    return user;
  });
}
export async function updateOperator(auth: AccessClaims, id: string, data: { nombre?: string; email?: string; estado?: "activo" | "inactivo"; nivel?: Nivel }, remove = false) {
  return runWithContext(auth, async (tx) => {
    // Serializa las bajas para proteger al último operador incluso con dos solicitudes simultáneas.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(710011)`;
    const target = await tx.user.findFirst({ where: { id, rol: "super_admin", deletedAt: null } });
    if (!target) throw new ApiError("NOT_FOUND", "Superadministrador no encontrado.");
    if (remove || data.estado === "inactivo" || (data.nivel && data.nivel !== target.nivel)) {
      if (id === auth.userId) throw new ApiError("CONFLICT", "No podés suspender, eliminar ni cambiar el nivel de tu propia cuenta.");
      if (!await tx.user.count({ where: { rol: "super_admin", nivel: "completo", estado: "activo", deletedAt: null, id: { not: id } } })) throw new ApiError("CONFLICT", "Debe quedar un superadministrador completo activo.");
    }
    if (data.email && await tx.user.findFirst({ where: { email: data.email, id: { not: id } } })) throw new ApiError("CONFLICT", "Ese email ya tiene una cuenta.");
    const user = await tx.user.update({ where: { id }, data: { ...data, ...(data.email ? { googleSubject: null } : {}), ...(remove ? { deletedAt: new Date(), estado: "inactivo" as const } : {}) }, select: operador });
    if (remove || data.estado || data.email || user.nivel !== target.nivel) await revoke(tx, id);
    if (id !== auth.userId) await avisarAcceso(tx, id, "Otro superadministrador cambió los datos de tu cuenta.");
    await audit(tx, auth.userId, remove ? "operator.deleted" : "operator.updated", id, { persona: user.nombre, ...cambios(remove ? {} : { Nombre: [target.nombre, user.nombre], Correo: [target.email, user.email], Estado: [target.estado, user.estado], Nivel: [NIVELES[target.nivel], NIVELES[user.nivel]] }) });
    return user;
  });
}
export async function cerrarSesionesDe(auth: AccessClaims, id: string) {
  await runWithContext(auth, async (tx) => {
    const target = await tx.user.findFirst({ where: { id, rol: "super_admin", deletedAt: null }, select: { nombre: true } });
    if (!target) throw new ApiError("NOT_FOUND", "Superadministrador no encontrado.");
    await revoke(tx, id);
    await audit(tx, auth.userId, "operator.sesiones", id, { persona: target.nombre });
  });
}
export async function tenantDetail(auth: AccessClaims, id: string) {
  return runWithContext(auth, async (tx) => {
    const tenant = await tx.tenant.findUnique({ where: { id }, select: {
      id: true, nombre: true, slug: true, estado: true, createdAt: true, sitePublished: true, logoUrl: true,
      agentEnabled: true, martinaHabilitada: true, limites: true, funciones: true, funcionesActivas: true, ciclo: true, pruebaHasta: true, plan: true, planSiguiente: { select: { id: true, nombre: true } }, planSiguienteDesde: true,
      pedidosPlan: { where: { resueltoAt: null }, select: { id: true, createdAt: true, plan: { select: { id: true, nombre: true } }, user: { select: { nombre: true } } } }, configSitio: true,
      _count: { select: { users: true, properties: true, leads: true, conversations: true } },
      razonSocial: true, cuit: true, cliente: { select: clienteSelect },
      notasCliente: { select: { id: true, texto: true, createdAt: true, autor: { select: { nombre: true } } }, orderBy: { createdAt: "desc" }, take: 100 },
      users: { where: { deletedAt: null }, select: { ...safe, rol: true }, orderBy: { createdAt: "asc" } },
      invitations: { where: { acceptedAt: null }, select: { id: true, email: true, rol: true, expiresAt: true }, orderBy: { createdAt: "asc" } }
    } });
    if (!tenant) throw new ApiError("NOT_FOUND", "Inmobiliaria no encontrada.");
    const [[{ metricas }], sesiones, espacio_mb] = await Promise.all([
      tx.$queryRaw<[{ metricas: { uso: object } }]>`SELECT plataforma_metricas(${id}::uuid) AS metricas`,
      tx.$queryRaw<{ id: string; ultimo: Date; abiertas: number }[]>`SELECT r.user_id AS id, max(r.created_at) AS ultimo, count(*) FILTER (WHERE r.revoked_at IS NULL AND r.expires_at > now())::int AS abiertas
        FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE u.tenant_id = ${id}::uuid GROUP BY 1`,
      espacioUsadoMb(id)
    ]);
    return { ...tenant, users: tenant.users.map((u) => { const s = sesiones.find((x) => x.id === u.id); return { ...u, ultimo_ingreso: s?.ultimo ?? null, sesiones: s?.abiertas ?? 0 }; }),
      metricas: { ...metricas, uso: { ...metricas.uso, espacio_mb } }, suscripcion: sinPagos(await suscripcionDe(tx, tenant), auth.nivel), plan: tenant.plan && (auth.nivel === "soporte" ? { ...tenant.plan, precioMensual: null, precioAnual: null } : tenant.plan) };
  });
}
/** Los pagos no llegan a leerse; el precio acordado sí, y se quita acá. */
const sinPagos = <T extends Awaited<ReturnType<typeof suscripcionDe>>>(s: T, nivel?: Nivel): T => nivel === "soporte" ? { ...sinImportes(s, nivel), acordado: null } : s;
