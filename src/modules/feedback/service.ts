// Feedback — sugerencias y reportes de error de los usuarios del panel.
// Un solo módulo con discriminador `tipo`. Solo los reportes ('error') aceptan
// adjuntos (imágenes en el disco del VPS). RLS es la autorización real (ver migración 0014):
// Lectura global del panel; moderación exclusiva del superadmin.
import { ApiError } from "../../lib/errors.js";
import { sendMail } from "../../lib/mailer.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { deleteObjects, newAttachmentKey, presignUpload, publicUrl, verifyUploadedObject } from "../../lib/storage.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { config } from "../../config.js";

const MAX_ADJUNTOS = 6;

const ctxOf = (a: AccessClaims) => ({
  userId: a.userId,
  tenantId: a.tenantId,
  rol: a.rol
});

export type FeedbackTipo = "sugerencia" | "error";
export type FeedbackEstado =
  | "nuevo"
  | "en_revision"
  | "planificada"
  | "resuelta"
  | "descartada";

// Autor + contadores: es lo que muestra el listado de un vistazo.
const ITEM_INCLUDE = {
  _count: { select: { adjuntos: true, comentarios: true } }
} as const;

function visibleItem<T extends { autorId: string; autorNombre: string; urlContexto: string | null; userAgent: string | null }>(item: T, auth: AccessClaims) {
  const technical = item.autorId === auth.userId || auth.rol === "super_admin";
  return { ...item, autor: { id: item.autorId, nombre: item.autorNombre || "Usuario" },
    urlContexto: technical ? item.urlContexto : null, userAgent: technical ? item.userAgent : null };
}
async function authorName(tx: Tx, auth: AccessClaims) {
  return (await tx.user.findUnique({ where: { id: auth.userId }, select: { nombre: true } }))?.nombre ?? "Usuario";
}

export interface FeedbackFilters {
  tipo?: FeedbackTipo;
  estado?: FeedbackEstado;
  q?: string;
  page: number;
  limit: number;
}

export async function listFeedback(auth: AccessClaims, f: FeedbackFilters) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const where = {
      ...(f.tipo ? { tipo: f.tipo } : {}),
      ...(f.estado ? { estado: f.estado } : {}),
      ...(f.q
        ? {
            OR: [
              { titulo: { contains: f.q, mode: "insensitive" as const } },
              { descripcion: { contains: f.q, mode: "insensitive" as const } }
            ]
          }
        : {})
    };
    const [data, total] = await Promise.all([
      tx.feedbackItem.findMany({
        where,
        include: ITEM_INCLUDE,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (f.page - 1) * f.limit,
        take: f.limit
      }),
      tx.feedbackItem.count({ where })
    ]);
    return { data: data.map(item => visibleItem(item, auth)), meta: { page: f.page, limit: f.limit, total } };
  });
}

export async function createFeedback(
  auth: AccessClaims,
  data: {
    tipo: FeedbackTipo;
    titulo: string;
    descripcion: string;
    urlContexto?: string;
    userAgent?: string;
  }
) {
  // El super_admin no tiene tenant: no crea feedback, solo lo triagea.
  if (!auth.tenantId) {
    throw new ApiError("FORBIDDEN", "Solo los usuarios de una inmobiliaria pueden dejar feedback.");
  }
  return runWithContext(ctxOf(auth), async (tx) => {
    const item = await tx.feedbackItem.create({
      data: {
        tenantId: auth.tenantId!,
        autorId: auth.userId,
        autorNombre: await authorName(tx, auth),
        tipo: data.tipo,
        titulo: data.titulo,
        descripcion: data.descripcion,
        urlContexto: data.urlContexto ?? null,
        userAgent: data.userAgent ?? null
      },
      include: ITEM_INCLUDE
    });
    // Los reportes de error suelen ser urgentes: se avisa a los admins del tenant.
    if (data.tipo === "error") await notifyAdmins(tx, auth.tenantId!, item);
    return visibleItem(item, auth);
  });
}

async function notifyAdmins(
  tx: Tx,
  tenantId: string,
  item: { id: string; titulo: string; descripcion: string }
) {
  const admins = await tx.user.findMany({
    where: { tenantId, rol: "admin", estado: "activo" },
    select: { email: true }
  });
  for (const a of admins) {
    await sendMail({
      to: a.email,
      subject: `Nuevo reporte de error: ${item.titulo}`,
      text:
        `Un usuario reportó un error en el sistema.\n\n` +
        `${item.titulo}\n\n${item.descripcion}\n\n` +
        `Verlo: ${config.FRONT_URL}/feedback/${item.id}`
    });
  }
}

export async function getFeedback(auth: AccessClaims, id: string) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const item = await tx.feedbackItem.findUnique({
      where: { id },
      include: {
        adjuntos: { orderBy: { orden: "asc" } },
        // El nombre se conserva en el hilo sin abrir acceso a usuarios de otros tenants.
        comentarios: {
          orderBy: { createdAt: "asc" },
          select: { id: true, autorId: true, autorNombre: true, cuerpo: true, createdAt: true }
        }
      }
    });
    // RLS filtra: si no es visible, findUnique devuelve null → 404.
    if (!item) throw new ApiError("NOT_FOUND", "El recurso no existe.");

    return {
      ...visibleItem(item, auth),
      comentarios: item.comentarios.map((c) => ({
        id: c.id,
        cuerpo: c.cuerpo,
        createdAt: c.createdAt,
        autor: { id: c.autorId, nombre: c.autorNombre || "Usuario" }
      }))
    };
  });
}

export async function updateFeedbackEstado(
  auth: AccessClaims,
  id: string,
  estado: FeedbackEstado
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    // updateMany (no update) para que RLS devuelva 0 filas en vez de excepción.
    const { count } = await tx.feedbackItem.updateMany({ where: { id }, data: { estado } });
    if (count === 0) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    return visibleItem((await tx.feedbackItem.findUnique({ where: { id }, include: ITEM_INCLUDE }))!, auth);
  });
}

/** Borra el ítem (cascade limpia adjuntos y comentarios). Borra también los archivos. */
export async function deleteFeedback(auth: AccessClaims, id: string) {
  const storageKeys = await runWithContext(ctxOf(auth), async (tx) => {
    const adjuntos = await tx.feedbackAdjunto.findMany({
      where: { feedbackId: id },
      select: { storageKey: true }
    });
    const { count } = await tx.feedbackItem.deleteMany({ where: { id } });
    if (count === 0) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    return adjuntos.map((a) => a.storageKey);
  });
  await deleteObjects(storageKeys);
}

export async function addComentario(auth: AccessClaims, feedbackId: string, cuerpo: string) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const item = await tx.feedbackItem.findUnique({
      where: { id: feedbackId },
      select: { id: true, tenantId: true }
    });
    if (!item) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    // El comentario lleva el tenant del ítem, no el del autor: así el super_admin
    // (sin tenant) también puede comentar. La policy lo valida.
    const comment = await tx.feedbackComentario.create({
      data: { tenantId: item.tenantId, feedbackId, autorId: auth.userId, autorNombre: await authorName(tx, auth), cuerpo },
    });
    return { ...comment, autor: { id: comment.autorId, nombre: comment.autorNombre } };
  });
}

// ── Adjuntos (solo reportes de error) ────────────────────────────────────────

/** El ítem tiene que ser un reporte visible que el usuario pueda editar. */
async function itemParaAdjunto(tx: Tx, auth: AccessClaims, feedbackId: string) {
  const item = await tx.feedbackItem.findUnique({ where: { id: feedbackId } });
  if (!item) throw new ApiError("NOT_FOUND", "El recurso no existe.");
  if (item.tipo !== "error") {
    throw new ApiError("VALIDATION_ERROR", "Solo los reportes de error aceptan imágenes.");
  }
  const esAutor = item.autorId === auth.userId;
  const esAdmin = auth.rol === "super_admin";
  if (!esAutor && !esAdmin) {
    throw new ApiError("FORBIDDEN", "No podés adjuntar imágenes a este reporte.");
  }
  return item;
}

export async function presignAdjuntos(auth: AccessClaims, feedbackId: string, count: number) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const item = await itemParaAdjunto(tx, auth, feedbackId);
    const existing = await tx.feedbackAdjunto.count({ where: { feedbackId } });
    if (existing + count > MAX_ADJUNTOS) {
      throw new ApiError(
        "LIMIT_EXCEEDED",
        `Máximo ${MAX_ADJUNTOS} imágenes por reporte (tenés ${existing}).`
      );
    }
    return Promise.all(
      Array.from({ length: count }, async () => {
        const storageKey = newAttachmentKey(item.tenantId, feedbackId);
        return { storage_key: storageKey, upload_url: await presignUpload(storageKey) };
      })
    );
  });
}

export async function confirmAdjuntos(auth: AccessClaims, feedbackId: string, storageKeys: string[]) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const item = await itemParaAdjunto(tx, auth, feedbackId);

    const prefix = `${item.tenantId}/feedback/${feedbackId}/`;
    if (storageKeys.some((k) => !k.startsWith(prefix))) {
      throw new ApiError("VALIDATION_ERROR", "Alguna key no corresponde a este reporte.");
    }

    const existing = await tx.feedbackAdjunto.count({ where: { feedbackId } });
    if (existing + storageKeys.length > MAX_ADJUNTOS) {
      throw new ApiError("LIMIT_EXCEEDED", `Máximo ${MAX_ADJUNTOS} imágenes por reporte.`);
    }

    const maxOrden = await tx.feedbackAdjunto.aggregate({
      where: { feedbackId },
      _max: { orden: true }
    });
    let orden = (maxOrden._max.orden ?? -1) + 1;

    const created = [];
    for (const key of storageKeys) await verifyUploadedObject(key);
    for (const storageKey of storageKeys) {
      created.push(
        await tx.feedbackAdjunto.create({
          data: { tenantId: item.tenantId, feedbackId, storageKey, url: publicUrl(storageKey), orden: orden++ }
        })
      );
    }
    return created;
  });
}

export async function removeAdjunto(auth: AccessClaims, adjuntoId: string) {
  const storageKey = await runWithContext(ctxOf(auth), async (tx) => {
    const adjunto = await tx.feedbackAdjunto.findUnique({ where: { id: adjuntoId } });
    if (!adjunto) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const { count } = await tx.feedbackAdjunto.deleteMany({ where: { id: adjuntoId } });
    if (count === 0) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    return adjunto.storageKey;
  });
  await deleteObjects([storageKey]);
}
