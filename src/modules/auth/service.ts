import { ApiError } from "../../lib/errors.js";
import { config } from "../../config.js";
import { invitationEmail, mailConfigured, resetEmail } from "../../lib/mailer.js";
import { hashPassword, verifyPassword } from "../../lib/passwords.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { enviarCorreo } from "../avisos/correos.js";
import {
  addDays,
  addHours,
  INVITATION_TTL_DAYS,
  randomToken,
  REFRESH_TTL_DAYS,
  RESET_TTL_HOURS,
  sha256,
  signAccessToken,
  type AccessClaims
} from "../../lib/tokens.js";

// Contexto interno del módulo auth — ver migración 0002 y permisos-rls.md §1.
const AUTH_CTX = { rol: "auth" as const };

export interface SafeUser {
  id: string;
  nombre: string;
  email: string;
  rol: "super_admin" | "admin" | "agente" | "community";
  tenantId: string | null;
  tenant: { id: string; nombre: string; slug: string } | null;
}

export interface Session {
  user: SafeUser;
  access: string;
  refresh: string;
  csrf: string;
}

function toSafeUser(u: {
  id: string;
  nombre: string;
  email: string;
  rol: string;
  tenantId: string | null;
  authVersion?: number;
  tenant?: { id: string; nombre: string; slug: string } | null;
}): SafeUser {
  return {
    id: u.id,
    nombre: u.nombre,
    email: u.email,
    rol: u.rol as SafeUser["rol"],
    tenantId: u.tenantId,
    tenant: u.tenant ?? null
  };
}

export async function createSession(
  tx: Tx,
  user: Parameters<typeof toSafeUser>[0],
  userAgent?: string,
  /** La sesión que se renueva. Sin esto, empieza otra. */
  previa?: { sesionId: string; iniciadaAt: Date }
): Promise<Session> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
  const currentUser = await tx.user.findUniqueOrThrow({ where: { id: user.id }, select: { authVersion: true, estado: true, deletedAt: true } });
  if (currentUser.estado !== "activo" || currentUser.deletedAt || currentUser.authVersion !== (user.authVersion ?? 0)) {
    throw new ApiError("UNAUTHORIZED", "La cuenta cambió. Volvé a ingresar.");
  }
  const tenant = user.tenantId
    ? await tx.tenant.findUniqueOrThrow({
        where: { id: user.tenantId },
        select: { estado: true, authVersion: true }
      })
    : null;
  if (tenant?.estado === "suspendido") {
    throw new ApiError("FORBIDDEN", "La cuenta de la inmobiliaria está suspendida.");
  }
  const refresh = randomToken();
  const { sesionId } = await tx.refreshToken.create({
    data: {
      ...previa,
      userId: user.id,
      tokenHash: sha256(refresh),
      expiresAt: addDays(REFRESH_TTL_DAYS),
      userAgent: userAgent ?? null
    }
  });
  const access = await signAccessToken({
    userId: user.id,
    userAuthVersion: currentUser.authVersion,
    tenantId: user.tenantId ?? undefined,
    authVersion: tenant?.authVersion,
    rol: user.rol as AccessClaims["rol"],
    sesion: sesionId
  });
  return { user: toSafeUser(user), access, refresh, csrf: randomToken() };
}

const CREDENCIALES = new ApiError("UNAUTHORIZED", "Email o contraseña incorrectos.");

export async function login(
  email: string,
  password: string,
  userAgent?: string,
  otp?: string
): Promise<Session> {
  return runWithContext(AUTH_CTX, async (tx) => {
    const user = await tx.user.findFirst({
      where: { email: { equals: email.trim(), mode: "insensitive" }, estado: "activo", deletedAt: null },
      include: { tenant: { select: { id: true, nombre: true, slug: true, estado: true } } }
    });
    if (!user) throw CREDENCIALES;
    if (!(await verifyPassword(user.passwordHash, password))) throw CREDENCIALES;
    if (user.tenant && user.tenant.estado === "suspendido") {
      throw new ApiError("FORBIDDEN", "La cuenta de la inmobiliaria está suspendida.");
    }
    const { verifySecondFactor } = await import("../platform/security.js");
    await verifySecondFactor(tx, user.id, otp);
    return createSession(tx, user, userAgent);
  });
}

export async function refresh(refreshToken: string, userAgent?: string): Promise<Session> {
  return runWithContext(AUTH_CTX, async (tx) => {
    const stored = await tx.refreshToken.findUnique({
      where: { tokenHash: sha256(refreshToken) },
      include: {
        user: {
          include: { tenant: { select: { id: true, nombre: true, slug: true, estado: true } } }
        }
      }
    });
    if (!stored || stored.revokedAt || stored.expiresAt < new Date()) {
      throw new ApiError("UNAUTHORIZED", "Sesión expirada o inválida.");
    }
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${stored.userId}::uuid FOR UPDATE`;
    if (stored.user.estado !== "activo") {
      throw new ApiError("UNAUTHORIZED", "Usuario inactivo.");
    }
    if (stored.user.tenant?.estado === "suspendido") {
      throw new ApiError("FORBIDDEN", "La cuenta de la inmobiliaria está suspendida.");
    }
    // Rotación: el token usado queda revocado.
    const rotated = await tx.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null }, data: { revokedAt: new Date() }
    });
    if (!rotated.count) throw new ApiError("UNAUTHORIZED", "Sesión expirada o inválida.");
    return createSession(tx, stored.user, userAgent, { sesionId: stored.sesionId, iniciadaAt: stored.iniciadaAt });
  });
}

export async function logout(refreshToken: string | undefined, all: boolean, userId: string) {
  await runWithContext(AUTH_CTX, async (tx) => {
    if (all) {
      await tx.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() }
      });
    } else if (refreshToken) {
      await tx.refreshToken.updateMany({
        where: { tokenHash: sha256(refreshToken), userId },
        data: { revokedAt: new Date() }
      });
    }
  });
}

/** Sin correo configurado, en desarrollo devuelve el enlace para entregarlo a mano. */
export async function crearEnlaceDeClave(email: string) {
  return runWithContext(AUTH_CTX, async (tx) => {
    const user = await tx.user.findFirst({ where: { email, estado: "activo" } });
    if (!user) return { enviado: false };
    const token = randomToken();
    await tx.passwordReset.create({
      data: { userId: user.id, tokenHash: sha256(token), expiresAt: addHours(RESET_TTL_HOURS) }
    });
    return { enviado: await enviarCorreo(resetEmail(user.email, token), { tipo: "clave", tenantId: user.tenantId, userId: user.id }),
      devUrl: config.NODE_ENV !== "production" && !mailConfigured() ? `${config.FRONT_URL}/actualizar-clave?token=${token}` : undefined };
  });
}
export async function forgotPassword(email: string) {
  await crearEnlaceDeClave(email); // misma respuesta exista o no
}

export async function resetPassword(token: string, password: string) {
  await runWithContext(AUTH_CTX, async (tx) => {
    const reset = await tx.passwordReset.findUnique({ where: { tokenHash: sha256(token) } });
    if (!reset || reset.usedAt || reset.expiresAt < new Date()) {
      throw new ApiError("UNAUTHORIZED", "El link expiró o ya fue usado.");
    }
    await tx.passwordReset.update({ where: { id: reset.id }, data: { usedAt: new Date() } });
    await tx.user.update({
      where: { id: reset.userId },
      data: { passwordHash: await hashPassword(password), authVersion: { increment: 1 } }
    });
    // Cierra todas las sesiones abiertas.
    await tx.refreshToken.updateMany({
      where: { userId: reset.userId, revokedAt: null },
      data: { revokedAt: new Date() }
    });
  });
}

export async function acceptInvitation(
  token: string,
  nombre: string,
  password: string,
  userAgent?: string
): Promise<Session> {
  return runWithContext(AUTH_CTX, async (tx) => {
    const inv = await tx.invitation.findUnique({
      where: { tokenHash: sha256(token) },
      include: { tenant: { select: { id: true, nombre: true, slug: true } } }
    });
    if (!inv || inv.acceptedAt || inv.expiresAt < new Date()) {
      throw new ApiError("UNAUTHORIZED", "La invitación expiró o ya fue usada.");
    }
    const existing = await tx.user.findUnique({ where: { email: inv.email } });
    if (existing) throw new ApiError("CONFLICT", "Ya existe una cuenta con ese email.");

    const user = await tx.user.create({
      data: {
        nombre,
        email: inv.email,
        passwordHash: await hashPassword(password),
        rol: inv.rol,
        tenantId: inv.tenantId
      }
    });
    await tx.invitation.update({ where: { id: inv.id }, data: { acceptedAt: new Date() } });
    return createSession(tx, { ...user, tenant: inv.tenant }, userAgent);
  });
}

/** El correo identifica a la persona en toda la plataforma. */
export async function exigirCorreoLibre(tx: Tx, email: string, invitacion?: string) {
  if (await tx.user.findUnique({ where: { email }, select: { id: true } })) throw new ApiError("CONFLICT", "Ese email ya tiene una cuenta en Cubiko.");
  if (await tx.invitation.findFirst({ where: { email, acceptedAt: null, expiresAt: { gt: new Date() }, id: { not: invitacion } }, select: { id: true } })) {
    throw new ApiError("CONFLICT", "Ese email ya tiene una invitación pendiente.");
  }
}

/** Crea una invitación + email. Reutilizado por tenants (alta) y users (equipo). */
export async function createInvitation(
  tx: Tx,
  data: { tenantId: string; invitedBy: string; email: string; rol: "admin" | "agente" | "community" },
  tenantNombre: string
) {
  const existing = await tx.invitation.findFirst({
    where: { tenantId: data.tenantId, email: data.email, acceptedAt: null }
  });
  if (existing) await tx.invitation.delete({ where: { id: existing.id } });

  const token = randomToken();
  const inv = await tx.invitation.create({
    data: {
      tenantId: data.tenantId,
      invitedBy: data.invitedBy,
      email: data.email,
      rol: data.rol,
      tokenHash: sha256(token),
      expiresAt: addDays(INVITATION_TTL_DAYS)
    }
  });
  // El enlace local sustituye al envío. Registrar un supuesto rechazo desde
  // otra conexión fallaría porque la cuenta recién creada aún no es visible.
  if (config.NODE_ENV !== "production" && !mailConfigured()) {
    return { ...inv, devInvitationUrl: `${config.FRONT_URL}/aceptar-invitacion?token=${token}` };
  }
  const delivered = await enviarCorreo(invitationEmail(data.email, token, tenantNombre), { tipo: "invitacion", tenantId: data.tenantId }, tx);
  if (mailConfigured() && !delivered) {
    throw new ApiError("INTERNAL", "No pudimos enviar la invitación. Probá de nuevo.");
  }
  return { ...inv, devInvitationUrl: undefined };
}

export async function me(ctx: AccessClaims): Promise<SafeUser & { funciones: string[]; nivel?: string; falta2fa?: boolean; soporte?: boolean }> {
  return runWithContext(
    { userId: ctx.userId, tenantId: ctx.tenantId, rol: ctx.rol },
    async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: ctx.userId },
        include: { tenant: { select: { id: true, nombre: true, slug: true, funcionesActivas: true } } }
      });
      if (!user) throw new ApiError("UNAUTHORIZED", "Sesión inválida.");
      const { funcionesActivas = [], ...tenant } = user.tenant ?? {};
      return { ...toSafeUser({ ...user, tenant: user.tenant && tenant as SafeUser["tenant"] }), funciones: funcionesActivas,
        ...(ctx.rol === "super_admin" && { nivel: ctx.nivel, falta2fa: ctx.falta2fa }), ...(ctx.soporte && { soporte: true }) };
    }
  );
}
