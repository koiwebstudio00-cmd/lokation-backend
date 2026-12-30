import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { hashPassword } from "../../lib/passwords.js";

/**
 * Para cuando nadie puede entrar a superadmin. Devuelve una clave nueva y deja
 * la cuenta sin dos pasos ni passkeys y con las sesiones cerradas. Al entrar
 * tiene que volver a activar los dos pasos. Necesita acceso directo a la base.
 */
export async function recuperarSuperadmin(prisma: PrismaClient, correo: string) {
  const email = correo.trim().toLowerCase(), clave = randomBytes(18).toString("base64url");
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, rol: true, nombre: true, deletedAt: true } });
  if (user?.rol !== "super_admin" || user.deletedAt) throw new Error(`No hay un superadministrador con el email '${email}'.`);
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(clave), estado: "activo", nivel: "completo", authVersion: { increment: 1 } } }),
    prisma.userSecurity.deleteMany({ where: { userId: user.id } }),
    prisma.passkey.deleteMany({ where: { userId: user.id } }),
    prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } }),
    prisma.platformAudit.create({ data: { actorId: user.id, targetId: user.id, action: "operator.recuperado", detalle: { persona: user.nombre } } })
  ]);
  return clave;
}
