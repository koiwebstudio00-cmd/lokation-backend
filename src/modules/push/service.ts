// Avisos push al celular (PWA). Plan: docs/PLAN_FORM_UNICO_Y_PWA.md (repo raíz).
//
// El push es un canal más de los avisos de la campana: cada aviso nuevo se
// encola solo (trigger en `notifications`) si la persona activó los avisos y
// tiene un dispositivo. Acá está lo que maneja cada persona desde su perfil:
// activar o apagar, registrar o quitar dispositivos y mandarse una prueba.
// Todo es de la sesión: no hay rutas para tocar dispositivos ajenos.
import { config } from "../../config.js";
import { ApiError } from "../../lib/errors.js";
import { runWithContext } from "../../lib/prisma.js";
import { pushConfigurado } from "../../lib/push.js";
import type { AccessClaims } from "../../lib/tokens.js";

const ctxOf = (a: AccessClaims) => ({ userId: a.userId, tenantId: a.tenantId, rol: a.rol });

const DISPOSITIVO_SELECT = { id: true, etiqueta: true, createdAt: true, ultimoUso: true } as const;

const AVISO_PRUEBA = {
  titulo: "Avisos activados",
  cuerpo: "Así te van a llegar los avisos de Cubiko en este dispositivo."
} as const;

/** Estado para la sección de avisos del perfil. */
export async function getEstado(auth: AccessClaims) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const user = await tx.user.findUnique({ where: { id: auth.userId }, select: { notifPush: true } });
    if (!user) throw new ApiError("UNAUTHORIZED", "Sesión inválida.");
    const dispositivos = await tx.pushSubscription.findMany({
      where: { userId: auth.userId },
      select: DISPOSITIVO_SELECT,
      orderBy: { createdAt: "asc" }
    });
    return {
      // null = el servidor no tiene claves: el panel no ofrece activar.
      vapid_public_key: pushConfigurado() ? config.VAPID_PUBLIC_KEY! : null,
      notif_push: user.notifPush,
      push_activo: user.notifPush && dispositivos.length > 0,
      dispositivos
    };
  });
}

/**
 * Alta o re-alta de un dispositivo, y prende los avisos de la persona. Si el
 * endpoint estaba a nombre de otra sesión (mismo celular, otra persona u otra
 * inmobiliaria), primero se libera: el endpoint solo lo conoce el navegador
 * que lo generó, así que quien lo presenta es quien tiene el celular.
 */
export async function registrarDispositivo(
  auth: AccessClaims,
  d: { endpoint: string; p256dh: string; auth: string; etiqueta: string | null }
) {
  if (!pushConfigurado()) {
    throw new ApiError("CONFLICT", "Los avisos al celular no están configurados en el servidor.");
  }
  return runWithContext(ctxOf(auth), async (tx) => {
    await tx.$executeRaw`select push_liberar_endpoint(${d.endpoint})`;
    const dispositivo = await tx.pushSubscription.upsert({
      where: { endpoint: d.endpoint },
      create: {
        tenantId: auth.tenantId,
        userId: auth.userId,
        endpoint: d.endpoint,
        p256dh: d.p256dh,
        auth: d.auth,
        etiqueta: d.etiqueta
      },
      update: { p256dh: d.p256dh, auth: d.auth, etiqueta: d.etiqueta },
      select: DISPOSITIVO_SELECT
    });
    await tx.user.update({ where: { id: auth.userId }, data: { notifPush: true } });
    return dispositivo;
  });
}

/** Quita un dispositivo propio, por id (perfil) o por endpoint (al cerrar sesión). */
export async function quitarDispositivo(auth: AccessClaims, by: { id: string } | { endpoint: string }) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const where = "id" in by ? { id: by.id, userId: auth.userId } : { endpoint: by.endpoint, userId: auth.userId };
    const { count } = await tx.pushSubscription.deleteMany({ where });
    return { quitado: count > 0 };
  });
}

/** Prende o apaga los avisos al celular. Prender exige un dispositivo registrado. */
export async function actualizarPreferencias(auth: AccessClaims, push: boolean) {
  return runWithContext(ctxOf(auth), async (tx) => {
    if (push && (await tx.pushSubscription.count({ where: { userId: auth.userId } })) === 0) {
      throw new ApiError("VALIDATION_ERROR", "Activá los avisos desde el dispositivo donde los querés recibir.");
    }
    await tx.user.update({ where: { id: auth.userId }, data: { notifPush: push } });
    return { notif_push: push };
  });
}

/** Aviso de prueba a los dispositivos propios. Devuelve el id del envío. */
export async function enviarPrueba(auth: AccessClaims) {
  return runWithContext(ctxOf(auth), async (tx) => {
    if ((await tx.pushSubscription.count({ where: { userId: auth.userId } })) === 0) {
      throw new ApiError("VALIDATION_ERROR", "No tenés dispositivos con avisos activos.");
    }
    const envio = await tx.pushSaliente.create({
      data: { tenantId: auth.tenantId, userId: auth.userId, tipo: "prueba", ...AVISO_PRUEBA, link: auth.tenantId ? "/cuenta?seccion=perfil" : "/notificaciones?seccion=avisos" },
      select: { id: true }
    });
    return { envio_id: envio.id };
  });
}

/** Resultado de un envío propio (para la prueba del perfil). */
export async function getEnvio(auth: AccessClaims, id: string) {
  const envio = await runWithContext(ctxOf(auth), (tx) =>
    tx.pushSaliente.findFirst({
      where: { id, userId: auth.userId },
      select: { id: true, estado: true, error: true, enviadoAt: true }
    })
  );
  if (!envio) throw new ApiError("NOT_FOUND", "El recurso no existe.");
  return { id: envio.id, estado: envio.estado, error: envio.error, enviado_at: envio.enviadoAt };
}
