import { randomUUID } from "node:crypto";
import { ApiError } from "./errors.js";
import { assertLocalObject, deleteLocalObjects, localUploadUrl } from "./local-storage.js";
import { config } from "../config.js";

// Imágenes públicas (fotos de propiedades y adjuntos de reportes) guardadas en
// el disco persistente del VPS y servidas por la API en /media.
// Flujo: presign (URL firmada de subida) → PUT del navegador → confirm.

export function newImageKey(tenantId: string, propertyId: string): string {
  return `${tenantId}/${propertyId}/${randomUUID()}.webp`;
}

export function newAttachmentKey(tenantId: string, feedbackId: string): string {
  return `${tenantId}/feedback/${feedbackId}/${randomUUID()}.webp`;
}

export function publicUrl(key: string): string {
  return `${config.LOCAL_STORAGE_URL}/${key}`;
}

export async function presignUpload(key: string): Promise<string> {
  return localUploadUrl(key);
}

export async function deleteObjects(keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  try {
    await deleteLocalObjects(keys);
  } catch (err) {
    // No frenar el flujo por un archivo huérfano: la BD ya quedó consistente.
    console.error("[storage] error borrando archivos:", err);
  }
}

export async function verifyUploadedObject(key: string) {
  try {
    await assertLocalObject(key);
  } catch {
    throw new ApiError("VALIDATION_ERROR", "La imagen no fue subida correctamente.");
  }
}
