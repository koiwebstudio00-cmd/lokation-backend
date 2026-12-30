import type { NextFunction, Request, Response } from "express";
import { config } from "../config.js";
import { ApiError, SOPORTE_NO_GUARDA } from "../lib/errors.js";
import { exigirFuncionDeRuta } from "../lib/funciones.js";
import { ACCESS_COOKIE, CSRF_COOKIE } from "../lib/cookies.js";
import { verifyAccessToken, type AccessClaims } from "../lib/tokens.js";
import { exigirNivel, type Nivel } from "../lib/niveles.js";
import { runWithContext, soloLectura, type Tx } from "../lib/prisma.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AccessClaims;
    }
  }
}

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** Consultas que bajan carpetas enteras o empiezan a conectar una cuenta de Meta. */
const SOPORTE_NO = /^\/(?:rental-documents\/archive(?:-ticket)?|integrations\/channels\/[^/]+\/connect-url)$/;

/**
 * Autentica por cookie httpOnly y aplica CSRF double-submit en mutations:
 * el header X-CSRF-Token debe coincidir con la cookie csrf_token.
 */
export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const token = req.cookies?.[ACCESS_COOKIE] as string | undefined;
  if (!token) throw new ApiError("UNAUTHORIZED", "Sesión requerida.");

  try {
    req.auth = await verifyAccessToken(token);
  } catch {
    throw new ApiError("UNAUTHORIZED", "Sesión expirada o inválida.");
  }

  // El JWT puede seguir vigente después de suspender un tenant o desactivar
  // un usuario. Validamos su estado actual en cada request autenticado.
  const claims = req.auth;
  const ruta = (req.originalUrl.split("?")[0] ?? "").replace(/^\/v1/, "");
  const { funciones, nivel, falta2fa } = await validarSesionActiva(claims);
  Object.assign(claims, { nivel, falta2fa });
  if (falta2fa && !/^\/(?:auth|platform\/security|users\/me)(?:\/|$)/.test(ruta)) throw new ApiError("FORBIDDEN", "Activá la verificación en dos pasos para usar la plataforma.");
  exigirNivel(nivel, req.method, ruta);
  if (claims.tenantId) exigirFuncionDeRuta(ruta, funciones);

  if (claims.rol === "community") {
    const allowed = /^\/auth(?:\/|$)/.test(ruta)
      || /^\/users\/me(?:\/password)?$/.test(ruta)
      || (req.method === "GET" && /^\/properties(?:\/|$)/.test(ruta))
      || /^\/(tasks|feedback|notifications|rental-documents|vault-folders|file-transfers)(?:\/|$)/.test(ruta);
    if (!allowed) throw new ApiError("FORBIDDEN", "Tu rol Community no tiene acceso a esta funcionalidad.");
  }

  if (UNSAFE.has(req.method)) {
    const cookie = req.cookies?.[CSRF_COOKIE] as string | undefined;
    const header = req.get("x-csrf-token");
    if (!cookie || !header || cookie !== header) {
      throw new ApiError("FORBIDDEN", "CSRF token inválido.");
    }
  }
  if (!claims.soporte) { next(); return; }
  if ((UNSAFE.has(req.method) && ruta !== "/auth/logout") || SOPORTE_NO.test(ruta)) throw new ApiError("FORBIDDEN", SOPORTE_NO_GUARDA);
  soloLectura.run(true, next);
}

/** Fail-fast de rol (UX). La garantía real es RLS. */
export function requireRole(...roles: AccessClaims["rol"][]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) throw new ApiError("UNAUTHORIZED", "Sesión requerida.");
    if (!roles.includes(req.auth.rol)) {
      throw new ApiError("FORBIDDEN", "No tenés permisos para esta acción.");
    }
    next();
  };
}

/** Se corta cuando vence, cuando el administrador lo cierra o cuando esa persona deja el equipo de Cubiko. */
async function accesoAbierto(tx: Tx, { userId, tenantId, soporte }: AccessClaims) {
  const [acceso, operador] = [await tx.accesoSoporte.findFirst({ where: { id: soporte!.acceso, tenantId, otorgadoPor: userId, cortadoAt: null, hasta: { gt: new Date() } }, select: { id: true } }),
    await tx.user.findFirst({ where: { id: soporte!.operador, rol: "super_admin", estado: "activo", deletedAt: null }, select: { id: true } })];
  return Boolean(acceso && operador);
}

export async function validarSesionActiva(claims: AccessClaims) {
  const plataforma = claims.rol === "super_admin";
  const [user, abierta] = await runWithContext({ rol: "auth" }, async (tx) => [
    await tx.user.findUnique({
      where: { id: claims.userId },
      select: { authVersion: true, deletedAt: true, estado: true, rol: true, tenantId: true, nivel: plataforma, security: plataforma && { select: { enabled: true } }, tenant: { select: { estado: true, authVersion: true, funcionesActivas: true } } }
    }),
    claims.soporte ? await accesoAbierto(tx, claims)
      : !plataforma || !claims.sesion || Boolean(await tx.refreshToken.findFirst({ where: { sesionId: claims.sesion, revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true } }))
  ] as const);
  if (!abierta) throw new ApiError("UNAUTHORIZED", claims.soporte ? "El acceso de soporte terminó." : "Sesión expirada o inválida.");
  if (!user || user.deletedAt || user.authVersion !== (claims.userAuthVersion ?? 0) || user.estado !== "activo" || user.rol !== claims.rol ||
      (user.tenantId ?? undefined) !== claims.tenantId) {
    throw new ApiError("UNAUTHORIZED", "Sesión expirada o inválida.");
  }
  if (user.tenant?.estado === "suspendido") {
    throw new ApiError("FORBIDDEN", "La cuenta de la inmobiliaria está suspendida.");
  }
  if (user.tenant && user.tenant.authVersion !== claims.authVersion) {
    throw new ApiError("UNAUTHORIZED", "Sesión expirada o inválida.");
  }
  return { funciones: user.tenant?.funcionesActivas ?? [], ...(plataforma && { nivel: user.nivel as Nivel, falta2fa: config.EXIGIR_2FA && !user.security?.enabled }) };
}
