// Audios, imágenes, archivos y videos que llegan por el chat. El backend los baja
// de Zernio (la API key no sale de acá), guarda una copia privada para el equipo y
// agent-ia los pasa a texto. Lo que no se puede leer queda marcado: Martina sabe
// que llegó, pide que se lo cuenten y sigue la charla.
import { randomUUID } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { config } from "../../config.js";
import { signAgentServiceToken } from "../../lib/agent-service-token.js";
import { registrarConsumoIA } from "../../lib/limites.js";
import { runWithContext } from "../../lib/prisma.js";
import { deletePrivateFile, detectRequestFile, readPrivateFile, savePrivateFile, type RequestFileKind } from "../../lib/rental-documents-storage.js";

export interface Adjunto { type?: string; url?: string; name?: string; filename?: string; fileName?: string }
export interface Archivo { id: string; orden: number; kind: RequestFileKind; mime: string; name: string; storage_key: string }

const MB = 1024 * 1024;
const MAX_BYTES = 20 * MB;
const ETIQUETA: Record<RequestFileKind, string> = { audio: "Audio", imagen: "Imagen", video: "Video", documento: "Archivo" };

async function descargar(url: string) {
  const origen = new URL(url);
  // La dirección viene en el webhook y la descarga lleva nuestra API key: solo Zernio.
  if (origen.protocol !== "https:" || !/(?:^|\.)zernio\.com$/.test(origen.hostname) || !config.ZERNIO_API_KEY) return null;
  const res = await fetch(origen, { headers: { Authorization: `Bearer ${config.ZERNIO_API_KEY}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok || !res.body || Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) return null;
  const partes: Uint8Array[] = [];
  let bytes = 0;
  for await (const parte of res.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += parte.byteLength;
    if (bytes > MAX_BYTES) return null;
    partes.push(parte);
  }
  return { datos: Buffer.concat(partes), mime: (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() };
}

const OFFICE = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  doc: "application/msword", xls: "application/vnd.ms-excel"
};
/** El tipo sale del contenido. Un formato desconocido no se guarda. */
export function detectar(datos: Buffer, mime: string, nombre = "", tipo = ""): { mime: string; extension: string; kind: RequestFileKind } | null {
  const documento = (extension: string, real: string) => datos.length <= 10 * MB ? { mime: real, extension, kind: "documento" as const } : null;
  if (datos.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4]))) {
    let extension: "docx" | "xlsx" | undefined;
    unzipSync(datos, { filter: ({ name }) => {
      if (name === "word/document.xml") extension = "docx";
      if (name === "xl/workbook.xml") extension = "xlsx";
      return false;
    } });
    return extension ? documento(extension, OFFICE[extension]) : null;
  }
  if (datos.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) {
    const extension = /\.(doc|xls)$/i.exec(nombre)?.[1]?.toLowerCase() as "doc" | "xls" | undefined;
    return extension ? documento(extension, OFFICE[extension]) : null;
  }
  if (/^text\/(?:plain|csv)$/.test(mime) && datos.length && !datos.includes(0)) return documento(mime === "text/csv" ? "csv" : "txt", mime);
  try { return detectRequestFile(datos, /^(?:audio|voice)/i.test(tipo) || mime.startsWith("audio/") ? "audio" : undefined); }
  catch { return null; }
}

const TOPE_TEXTO = 30_000;
/** Texto de un Word, una planilla o un archivo plano. El tope evita abrir un comprimido desmedido. */
export function extraerTexto(datos: Buffer, extension: string) {
  if (extension === "txt" || extension === "csv") return datos.toString("utf8").slice(0, TOPE_TEXTO);
  const entradas = extension === "docx" ? /^word\/document\.xml$/ : /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/;
  const partes = unzipSync(datos, { filter: (f) => entradas.test(f.name) && f.originalSize <= 5 * MB });
  const xml = Object.keys(partes).sort().map((nombre) => strFromU8(partes[nombre]!)).join("\n");
  return xml.replace(/<\/(?:w:p|w:tr|row|si)>/g, "\n").replace(/<\/(?:w:tc|c)>/g, " | ").replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, TOPE_TEXTO);
}

const nombreDe = (a: Adjunto) => [a.filename, a.fileName, a.name].find((n) => typeof n === "string" && n.trim())
  ?.replace(/[\p{Cc}«»[\]/\\]+/gu, " ").trim().slice(0, 120);

/**
 * Guarda los adjuntos de un mensaje, uno por posición. Repetir el evento no los
 * duplica. `null` en la posición de los que no se pudieron bajar o no se admiten.
 */
export async function guardarAdjuntos(tenantId: string, chat: string, mensaje: bigint, adjuntos: Adjunto[]): Promise<(Archivo | null)[]> {
  const ctx = { rol: "worker" as const, tenantId };
  const leer = () => runWithContext(ctx, (tx) => tx.$queryRaw<Archivo[]>`
    SELECT id, orden, kind, mime, name, storage_key FROM conversation_files WHERE message_id = ${mensaje} ORDER BY orden`);
  const previos = await leer();
  await Promise.all(adjuntos.slice(0, 5).map(async (adjunto, orden) => {
    if (previos.some((p) => p.orden === orden) || typeof adjunto?.url !== "string" || !URL.canParse(adjunto.url)) return;
    let clave: string | undefined;
    try {
      const archivo = await descargar(adjunto.url);
      const nombre = nombreDe(adjunto);
      const tipo = archivo && detectar(archivo.datos, archivo.mime, nombre, adjunto.type);
      if (!archivo || !tipo) return;
      const id = randomUUID();
      const key = `${tenantId}/chats/${chat}/${id}.${tipo.extension}`;
      await savePrivateFile(key, archivo.datos);
      clave = key;
      const guardado = await runWithContext(ctx, (tx) => tx.$executeRaw`
        INSERT INTO conversation_files(id, tenant_id, conversation_id, message_id, orden, kind, mime, size, name, storage_key)
        VALUES (${id}::uuid, ${tenantId}::uuid, ${chat}::uuid, ${mensaje}, ${orden}, ${tipo.kind}, ${tipo.mime}, ${archivo.datos.length},
          ${nombre ?? `${ETIQUETA[tipo.kind]}.${tipo.extension}`}, ${key}) ON CONFLICT DO NOTHING`);
      if (guardado) clave = undefined;
    } catch {
      // Sin registrar la dirección ni el contenido. El mensaje igual queda en el chat.
      console.error("[adjuntos] No se pudo guardar un adjunto del chat.");
    } finally {
      if (clave) await deletePrivateFile(clave).catch(() => undefined);
    }
  }));
  const guardados = await leer();
  return adjuntos.map((_, orden) => guardados.find((g) => g.orden === orden) ?? null);
}

const LEGIBLE = /^(?:audio\/|image\/(?:jpeg|png|webp)$|application\/pdf$)/;
/** Lo que dice el archivo, marcado por tipo. Si no se puede leer, lo aclara. */
export async function leerArchivo(tenantId: string, archivo: Archivo): Promise<string> {
  const sinLeer = `[${ETIQUETA[archivo.kind]}${archivo.kind === "documento" ? ` «${archivo.name}»` : ""}, sin leer]`;
  if (!config.AGENT_SERVICE_URL || !config.AGENT_SERVICE_SECRET) return sinLeer;
  try {
    let datos = await readPrivateFile(archivo.storage_key);
    let mime = archivo.mime;
    const extension = archivo.storage_key.split(".").at(-1)!;
    if (/^(?:docx|xlsx|txt|csv)$/.test(extension)) {
      datos = Buffer.from(extraerTexto(datos, extension), "utf8");
      mime = "text/plain";
    } else if (!LEGIBLE.test(mime)) return sinLeer;
    if (!datos.length) return sinLeer;
    const res = await fetch(new URL("/adjunto", config.AGENT_SERVICE_URL), {
      method: "POST", body: new Uint8Array(datos), signal: AbortSignal.timeout(45_000),
      headers: { "Content-Type": mime, "X-Agent-Service-Token": signAgentServiceToken(tenantId) }
    });
    if (!res.ok) return sinLeer;
    const cuerpo = await res.json() as { texto?: unknown };
    await registrarConsumoIA(tenantId, "adjunto", cuerpo);
    const { texto } = cuerpo;
    return typeof texto === "string" && texto.trim() ? texto.trim().slice(0, 8000) : sinLeer;
  } catch {
    return sinLeer;
  }
}

const recortar = (v: unknown, max: number) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;

/** Aviso de Facebook o Instagram por el que llegó. No se guarda el identificador de atribución de Meta. */
export function anuncioDe(referral: unknown) {
  if (!referral || typeof referral !== "object") return null;
  const r = referral as Record<string, unknown>;
  const aviso = Object.fromEntries(([["headline", 200], ["body", 1000], ["image_url", 1000], ["source_url", 1000], ["source_type", 50]] as const)
    .map(([campo, max]) => [campo, recortar(r[campo], max)]).filter(([, v]) => v)) as Record<string, string>;
  return aviso.headline || aviso.body ? aviso : null;
}
