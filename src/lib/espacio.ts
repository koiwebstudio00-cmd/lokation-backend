// Espacio que ocupa cada inmobiliaria en el disco, contra el límite de su plan.
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { config } from "../config.js";
import { ApiError } from "./errors.js";
import { runWithContext } from "./prisma.js";

const MB = 1024 * 1024, VIGENCIA = 5 * 60_000;
const medidos = new Map<string, { bytes: number; al: number }>();
async function medir(carpeta: string): Promise<number> {
  const archivos = await readdir(carpeta, { recursive: true, withFileTypes: true }).catch(() => []);
  const tamanos = await Promise.all(archivos.filter((a) => a.isFile()).map((a) => stat(join(a.parentPath, a.name)).then((s) => s.size, () => 0)));
  return tamanos.reduce((s, n) => s + n, 0);
}
async function bytesDe(tenantId: string) {
  const medido = medidos.get(tenantId);
  if (medido && Date.now() - medido.al < VIGENCIA) return medido;
  const [publicos, privados] = await Promise.all([tenantId, join("private", tenantId)].map((c) => medir(resolve(config.LOCAL_STORAGE_DIR, c))));
  const nuevo = { bytes: publicos! + privados!, al: Date.now() };
  medidos.set(tenantId, nuevo);
  return nuevo;
}
export const espacioUsadoMb = async (tenantId: string) => Math.ceil((await bytesDe(tenantId)).bytes / MB);

/** Corta con 422 si lo que se sube no entra. Lo que ya está guardado no se toca. */
export async function exigirEspacio(tenantId: string, bytes: number) {
  const [{ limite }] = await runWithContext({ rol: "worker", tenantId }, (tx) => tx.$queryRaw<[{ limite: number | null }]>`SELECT limite_propio('espacio_mb') AS limite`);
  if (limite === null) return;
  const usado = await bytesDe(tenantId);
  if (usado.bytes + bytes > limite * MB) throw new ApiError("LIMIT_EXCEEDED", `Se completó el espacio para archivos de tu plan (${limite.toLocaleString("es-AR")} MB). Borrá los que no uses o pedí más espacio.`);
  usado.bytes += bytes;
}
