import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ApiError } from "./errors.js";
import { config } from "../config.js";

const keyPattern = /^[0-9a-f-]{36}\/(?:rental-documents|solicitudes|comprobantes)\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(pdf|jpg|png|webp|mp4)$/;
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
export function detectRequestFile(data: Buffer) {
  if (data.length >= 12 && data.length <= 10*1024*1024 && data.toString("ascii",4,8)==="ftyp"
    && /^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(data.toString("ascii",8,12))) return {mime:"video/mp4",extension:"mp4"};
  return detectPrivateFile(data);
}
export async function savePrivateFile(key: string, data: Buffer) {
  const type = key.includes("/solicitudes/") ? detectRequestFile(data) : detectPrivateFile(data);
  if (!keyPattern.test(key) || !key.endsWith(`.${type.extension}`)) throw new ApiError("VALIDATION_ERROR", "Formato de archivo inválido.");
  const path = localPath(key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, { flag: "wx", mode: 0o640 });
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
