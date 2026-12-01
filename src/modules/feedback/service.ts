// Sugerencias y reportes: canal de soporte entre las inmobiliarias y Koi.
// Un solo módulo con discriminador `tipo`. Errores y problemas aceptan
// capturas (imágenes en el disco del VPS). RLS es la autorización real (ver
// migración feedback_soporte): cada inmobiliaria ve lo suyo; Koi (super_admin)
// ve todo, responde, cambia estados y borra. Quien publicó puede darla por
// resuelta. Avisos y registro de actividad los escriben triggers.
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

export type FeedbackTipo = "sugerencia" | "problema" | "error";
export type FeedbackEstado =
  | "nuevo"
  | "en_revision"
  | "planificada"
  | "resuelta"
  | "descartada";

/** Los errores y problemas aceptan capturas; las sugerencias no. */
export const TIPOS_CON_ADJUNTOS: FeedbackTipo[] = ["error", "problema"];

const esKoi = (auth: AccessClaims) => auth.rol === "super_admin";

/** Nombre que ve cada lado cuando responde Koi. */
const SOPORTE = "Soporte";

// Contadores y fecha de la última respuesta: es lo que muestra el listado.
// RLS se aplica también acá: los conteos solo incluyen respuestas visibles.
const itemInclude = (auth: AccessClaims) =>
  ({
    _count: { select: { adjuntos: true, comentarios: true } },
    comentarios: { select: { createdAt: true }, orderBy: { createdAt: "desc" as const }, take: 1 },
    ...(esKoi(auth) ? { tenant: { select: { id: true, nombre: true } } } : {})
  }) as const;

type ItemRow = {
  autorId: string;
  autorNombre: string;
  comentarios?: { createdAt: Date }[];
  tenant?: { id: string; nombre: string };
};

function visibleItem<T extends ItemRow>(item: T) {
  const { comentarios, tenant, ...rest } = item;
  return {
    ...rest,
    autor: { id: item.autorId, nombre: item.autorNombre || "Usuario" },
    ultimaRespuestaAt: comentarios?.[0]?.createdAt ?? null,
    ...(tenant ? { inmobiliaria: tenant } : {})
  };
}

async function authorName(tx: Tx, auth: AccessClaims) {
  return (await tx.user.findUnique({ where: { id: auth.userId }, select: { nombre: true } }))?.nombre ?? "Usuario";
}

export interface FeedbackFilters {
  tipo?: FeedbackTipo;
  estado?: FeedbackEstado;
  q?: string;
  /** Solo Koi: una inmobiliaria. */
  tenantId?: string;
  /** Solo Koi: publicaciones que Koi todavía no respondió. */
  sinResponder?: boolean;
  page: number;
  limit: number;
}

export async function listFeedback(auth: AccessClaims, f: FeedbackFilters) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const koi = esKoi(auth);
    const where = {
      ...(f.tipo ? { tipo: f.tipo } : {}),
      ...(f.estado ? { estado: f.estado } : {}),
      ...(koi && f.tenantId ? { tenantId: f.tenantId } : {}),
      ...(koi && f.sinResponder ? { comentarios: { none: { autorTenantId: null } } } : {}),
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
        include: itemInclude(auth),
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (f.page - 1) * f.limit,
        take: f.limit
      }),
      tx.feedbackItem.count({ where })
    ]);
    return { data: data.map(visibleItem), meta: { page: f.page, limit: f.limit, total } };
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
  // Koi no tiene inmobiliaria: no publica, atiende.
  if (!auth.tenantId) {
    throw new ApiError("FORBIDDEN", "Solo los usuarios de una inmobiliaria pueden publicar.");
  }
  const { item, inmobiliaria } = await runWithContext(ctxOf(auth), async (tx) => {
    const created = await tx.feedbackItem.create({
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
      include: itemInclude(auth)
    });
    const tenant = await tx.tenant.findUnique({ where: { id: auth.tenantId! }, select: { nombre: true } });
    return { item: visibleItem(created), inmobiliaria: tenant?.nombre ?? "" };
  });
  // Fuera de la transacción: un correo lento o caído no frena la publicación.
  if (data.tipo !== "sugerencia") await avisarPorCorreo(item, inmobiliaria);
  return item;
}

/** Errores y problemas suelen ser urgentes: además de la campana, un correo a Koi. */
async function avisarPorCorreo(
  item: { id: string; tipo: FeedbackTipo; titulo: string; descripcion: string; autor: { nombre: string } },
  inmobiliaria: string
) {
  if (!config.SUPPORT_EMAIL) return;
  const tipo = item.tipo === "error" ? "Error" : "Problema";
  await sendMail({
    to: config.SUPPORT_EMAIL,
    subject: `${tipo} reportado por ${inmobiliaria}: ${item.titulo}`,
    text:
      `${item.autor.nombre} (${inmobiliaria}) reportó un ${tipo.toLowerCase()}.\n\n` +
      `${item.titulo}\n\n${item.descripcion}\n\n` +
      `Verlo: ${config.SUPER_ADMIN_URL.replace(/\/$/, "")}/sugerencias/${item.id}`
  });
}

export async function getFeedback(auth: AccessClaims, id: string) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const koi = esKoi(auth);
    const item = await tx.feedbackItem.findUnique({
      where: { id },
      include: {
        ...itemInclude(auth),
        adjuntos: { orderBy: { orden: "asc" } },
        comentarios: {
          orderBy: { createdAt: "asc" },
          select: { id: true, autorId: true, autorNombre: true, autorTenantId: true, cuerpo: true, createdAt: true }
        }
      }
    });
    // RLS filtra: si no es visible, findUnique devuelve null → 404.
    if (!item) throw new ApiError("NOT_FOUND", "El recurso no existe.");

    const { comentarios, ...rest } = item;
    const ultima = comentarios.at(-1);
    const actividad = koi
      ? await tx.feedbackActividad.findMany({
          where: { feedbackId: id },
          orderBy: { createdAt: "desc" },
          take: 50,
          select: { id: true, actorNombre: true, accion: true, detalle: true, createdAt: true }
        })
      : undefined;

    return {
      ...visibleItem({ ...rest, comentarios: ultima ? [ultima] : [] }),
      comentarios: comentarios.map((c) => {
        const soporte = c.autorTenantId === null;
        return {
          id: c.id,
          cuerpo: c.cuerpo,
          createdAt: c.createdAt,
          soporte,
          // La inmobiliaria ve "Soporte"; Koi ve qué operador respondió.
          autor: soporte && !koi
            ? { id: "soporte", nombre: SOPORTE }
            : { id: c.autorId, nombre: c.autorNombre || "Usuario" }
        };
      }),
      ...(actividad ? { actividad } : {})
    };
  });
}

export async function updateFeedbackEstado(
  auth: AccessClaims,
  id: string,
  estado: FeedbackEstado
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const actual = await tx.feedbackItem.findUnique({ where: { id }, select: { autorId: true } });
    if (!actual) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    if (!esKoi(auth) && (actual.autorId !== auth.userId || estado !== "resuelta")) {
      throw new ApiError("FORBIDDEN", "Solo quien publicó puede marcarla como resuelta.");
    }
    // updateMany (no update) para que RLS devuelva 0 filas en vez de excepción.
    const { count } = await tx.feedbackItem.updateMany({ where: { id }, data: { estado } });
    if (count === 0) throw new ApiError("FORBIDDEN", "No tenés permisos para esta acción.");
    return visibleItem((await tx.feedbackItem.findUnique({ where: { id }, include: itemInclude(auth) }))!);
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
    // El comentario lleva el tenant del ítem, no el del autor: así Koi (sin
    // tenant) también puede responder. autor_tenant_id NULL lo marca como
    // soporte. La policy valida las dos cosas.
    const comment = await tx.feedbackComentario.create({
      data: {
        tenantId: item.tenantId,
        feedbackId,
        autorId: auth.userId,
        autorTenantId: auth.tenantId ?? null,
        autorNombre: await authorName(tx, auth),
        cuerpo
      }
    });
    return {
      id: comment.id,
      cuerpo: comment.cuerpo,
      createdAt: comment.createdAt,
      soporte: comment.autorTenantId === null,
      autor: { id: comment.autorId, nombre: comment.autorNombre }
    };
  });
}

/** Cada uno borra sus respuestas; Koi, cualquiera. */
export async function removeComentario(auth: AccessClaims, comentarioId: string) {
  await runWithContext(ctxOf(auth), async (tx) => {
    const comment = await tx.feedbackComentario.findUnique({
      where: { id: comentarioId },
      select: { autorId: true }
    });
    if (!comment) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    if (!esKoi(auth) && comment.autorId !== auth.userId) {
      throw new ApiError("FORBIDDEN", "Solo podés borrar tus respuestas.");
    }
    const { count } = await tx.feedbackComentario.deleteMany({ where: { id: comentarioId } });
    if (count === 0) throw new ApiError("FORBIDDEN", "No tenés permisos para esta acción.");
  });
}

// ── Adjuntos (solo errores y problemas) ──────────────────────────────────────

/** El ítem tiene que aceptar capturas y ser de quien adjunta (o Koi). */
async function itemParaAdjunto(tx: Tx, auth: AccessClaims, feedbackId: string) {
  const item = await tx.feedbackItem.findUnique({ where: { id: feedbackId } });
  if (!item) throw new ApiError("NOT_FOUND", "El recurso no existe.");
  if (!TIPOS_CON_ADJUNTOS.includes(item.tipo)) {
    throw new ApiError("VALIDATION_ERROR", "Solo los errores y problemas aceptan imágenes.");
  }
  if (item.autorId !== auth.userId && !esKoi(auth)) {
    throw new ApiError("FORBIDDEN", "No podés adjuntar imágenes a esta publicación.");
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
        `Máximo ${MAX_ADJUNTOS} imágenes por publicación (tenés ${existing}).`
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
      throw new ApiError("VALIDATION_ERROR", "Alguna key no corresponde a esta publicación.");
    }

    const existing = await tx.feedbackAdjunto.count({ where: { feedbackId } });
    if (existing + storageKeys.length > MAX_ADJUNTOS) {
      throw new ApiError("LIMIT_EXCEEDED", `Máximo ${MAX_ADJUNTOS} imágenes por publicación.`);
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
