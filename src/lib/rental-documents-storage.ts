import { createReadStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ApiError } from "./errors.js";
import { config } from "../config.js";

const keyPattern = /^[0-9a-f-]{36}\/(?:rental-documents|solicitudes|comprobantes|chats)\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(pdf|jpg|png|webp|heic|mp4|mov|webm|ogg|mp3|m4a|docx|xlsx|doc|xls|txt|csv)$/;
// Documentos privados en el disco persistente del VPS, bajo LOCAL_STORAGE_DIR/private.
// No se exponen en /media: se leen solo a través de rutas autenticadas.
function localPath(key: string) {
  if (!keyPattern.test(key)) throw new ApiError("VALIDATION_ERROR", "Clave de documento inválida.");
  return resolve(config.LOCAL_STORAGE_DIR, "private", key);
}
export function newDocumentKey(tenantId: string, contractId: string) {
  return `${tenantId}/rental-documents/${contractId}/${randomUUID()}.pdf`;
}
export function detectPrivateFile(data: Buffer): { mime: string; extension: string } {
  if (data.length < 8 || data.length > 10 * 1024 * 1024) throw new ApiError("VALIDATION_ERROR", "El archivo debe tener hasta 10 MB.");
  if (data.subarray(0, 5).toString() === "%PDF-") return { mime: "application/pdf", extension: "pdf" };
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return { mime: "image/jpeg", extension: "jpg" };
  if (data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { mime: "image/png", extension: "png" };
  if (data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP") return { mime: "image/webp", extension: "webp" };
  throw new ApiError("VALIDATION_ERROR", "Formato no admitido. Usá PDF, JPG, PNG o WebP.");
}
export async function saveRentalPdf(key: string, data: Buffer) {
  if (detectPrivateFile(data).mime !== "application/pdf") throw new ApiError("VALIDATION_ERROR", "Subí un PDF válido.");
  return savePrivateFile(key, data);
}
const MB = 1024 * 1024;
/** Límites por tipo de los archivos de solicitudes (plan 2 §3.4). */
export const REQUEST_LIMITS = { imagen: 10 * MB, documento: 10 * MB, audio: 16 * MB, video: 50 * MB } as const;
export type RequestFileKind = keyof typeof REQUEST_LIMITS;
type Detected = { mime: string; extension: string; kind: RequestFileKind };

/**
 * Archivos de solicitudes: imágenes (JPG, PNG, WebP, HEIC), PDF, audio (WebM,
 * OGG, M4A, MP3) y video (MP4, MOV, WebM). El tipo sale del contenido. MP4 y
 * WebM pueden ser audio o video: `hint` = "audio" (grabación del micrófono) los
 * marca como audio.
 */
export function detectRequestFile(data: Buffer, hint?: string): Detected {
  const check = (found: Detected) => {
    if (data.length > REQUEST_LIMITS[found.kind]) {
      throw new ApiError("VALIDATION_ERROR", `El archivo supera el límite de ${REQUEST_LIMITS[found.kind] / MB} MB para ${found.kind === "documento" ? "documentos" : found.kind === "imagen" ? "imágenes" : found.kind === "audio" ? "audios" : "videos"}.`);
    }
    return found;
  };
  if (data.length < 12) throw new ApiError("VALIDATION_ERROR", "El archivo está vacío o dañado.");
  const audio = hint === "audio";
  if (data.toString("ascii", 4, 8) === "ftyp") {
    const brand = data.toString("ascii", 8, 12);
    if (/^(heic|heix|hevc|mif1|msf1)$/.test(brand)) return check({ mime: "image/heic", extension: "heic", kind: "imagen" });
    if (brand === "M4A ") return check({ mime: "audio/mp4", extension: "m4a", kind: "audio" });
    if (brand === "qt  ") return check({ mime: "video/quicktime", extension: "mov", kind: "video" });
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/.test(brand)) {
      return check(audio ? { mime: "audio/mp4", extension: "m4a", kind: "audio" } : { mime: "video/mp4", extension: "mp4", kind: "video" });
    }
  }
  if (data.readUInt32BE(0) === 0x1a45dfa3) {
    const head = data.subarray(0, Math.min(data.length, 8192)).toString("latin1");
    const hasVideo = /V_VP8|V_VP9|V_AV1|V_MPEG4/.test(head);
    return check(audio || !hasVideo ? { mime: "audio/webm", extension: "webm", kind: "audio" } : { mime: "video/webm", extension: "webm", kind: "video" });
  }
  if (data.toString("ascii", 0, 4) === "OggS") return check({ mime: "audio/ogg", extension: "ogg", kind: "audio" });
  if (data.toString("ascii", 0, 3) === "ID3" || (data[0] === 0xff && (data[1]! & 0xe0) === 0xe0)) {
    return check({ mime: "audio/mpeg", extension: "mp3", kind: "audio" });
  }
  if (data.length > REQUEST_LIMITS.imagen) throw new ApiError("VALIDATION_ERROR", "Formato no admitido. Usá imágenes, PDF, audio o video.");
  const file = detectPrivateFile(data);
  return { ...file, kind: file.mime === "application/pdf" ? "documento" : "imagen" };
}
export async function savePrivateFile(key: string, data: Buffer) {
  // La extensión ya la eligió quien detectó el tipo (en solicitudes y chats, con la pista de audio).
  const extension = /\/(?:solicitudes|chats)\//.test(key) ? key.slice(key.lastIndexOf(".") + 1) : detectPrivateFile(data).extension;
  if (!keyPattern.test(key) || !key.endsWith(`.${extension}`)) throw new ApiError("VALIDATION_ERROR", "Formato de archivo inválido.");
  const path = localPath(key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, { flag: "wx", mode: 0o640 });
}
export function openRentalDocument(key: string, signal: AbortSignal) {
  return createReadStream(localPath(key), { signal });
}
export async function readRentalPdf(key: string): Promise<Buffer> {
  if (!keyPattern.test(key)) throw new ApiError("NOT_FOUND", "Documento no disponible.");
  try { return await readFile(localPath(key)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ApiError("NOT_FOUND", "Documento no disponible.");
    throw error;
  }
}
export async function deleteRentalPdf(key: string) {
  if (!keyPattern.test(key)) return;
  await unlink(localPath(key)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}
// Mismo almacenamiento para los archivos que llegan por el chat.
export { readRentalPdf as readPrivateFile, deleteRentalPdf as deletePrivateFile, localPath as privateFilePath };
