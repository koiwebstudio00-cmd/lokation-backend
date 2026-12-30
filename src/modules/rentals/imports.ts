import express, { Router } from "express";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { config } from "../../config.js";
import { signAgentServiceToken } from "../../lib/agent-service-token.js";
import { ACCESS_COOKIE } from "../../lib/cookies.js";
import { ApiError } from "../../lib/errors.js";
import { exigirEspacio } from "../../lib/espacio.js";
import { sealTransfer } from "../../lib/file-transfer-tickets.js";
import { cupoRestante, registrarConsumoIA } from "../../lib/limites.js";
import { latido } from "../../lib/latidos.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { deleteRentalPdf, newDocumentKey, readRentalPdf, saveRentalPdf } from "../../lib/rental-documents-storage.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { rentalDay } from "./billing.worker.js";
import { normalizeCuit } from "./fic.js";
import { leerIndices, proponer, sumarMeses, type Indices } from "./indices.js";
import { runWithRentalContext } from "./management-context.js";
import { buscarPersonas, buscarPropiedades } from "./matches.js";

/**
 * Importar un contrato en PDF. El archivo se guarda, se lee con IA en segundo plano y
 * una persona revisa los datos con el PDF al lado antes de registrar el contrato.
 * Si la lectura falla o se terminó el cupo, los completa a mano.
 */
export const rentalImportRoutes = Router();
rentalImportRoutes.use("/rental-imports", requireAuth, requireRole("admin", "agente"));
const uuid = z.string().uuid();
const MAX = 10 * 1024 * 1024;

/* ── Lo que devuelve la lectura ─────────────────────────────────────── */

const texto = (max: number) => z.string().nullish().transform((v) => v?.replace(/\s+/g, " ").trim().slice(0, max) || null);
const uno = <T extends string>(valores: readonly [T, ...T[]]) => z.enum(valores).nullish().catch(null).transform((v) => v ?? null);
const numero = (min: number, max: number) => z.number().min(min).max(max).nullish().catch(null).transform((v) => v ?? null);
const entero = (min: number, max: number) => z.number().int().min(min).max(max).nullish().catch(null).transform((v) => v ?? null);
const fecha = z.string().nullish().transform((v) => v && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) === v ? v : null);
const importe = z.object({ importe: numero(0.01, 999_999_999_999), moneda: uno(["ARS", "USD"]) }).nullish().transform((v) => v ?? { importe: null, moneda: null });
const persona = z.object({ rol: z.enum(["propietario", "inquilino", "garante", "apoderado"]), nombre: z.string().transform((v) => v.replace(/\s+/g, " ").trim().slice(0, 200)),
  dni: texto(30), cuit: texto(16), telefono: texto(50), email: texto(320), porcentaje: numero(0.01, 100), representa: texto(200) });
/** Cada dato se valida por separado: uno mal leído queda vacío y no invalida el resto. */
export const lecturaSchema = z.object({
  es_contrato: z.boolean(),
  propiedad: z.object({ direccion: texto(250), unidad: texto(50), localidad: texto(120), barrio: texto(120),
    tipo: uno(["departamento", "casa", "duplex", "quinta", "local_comercial", "oficina", "galpon", "estacionamiento", "terreno", "otro"]) }),
  personas: z.array(persona).max(40).transform((l) => l.filter((p) => p.nombre)),
  inicio: fecha, fin: fecha, alquiler: importe, primer_mes: numero(0.01, 999_999_999_999), vencimiento_dia: entero(1, 31), deposito: importe,
  actualizacion: z.object({ metodo: uno(["ICL", "IPC", "fijo", "otro", "sin_actualizacion"]), frecuencia_meses: entero(1, 36), porcentaje: numero(0.01, 9999),
    primer_ajuste: z.string().nullish().transform((v) => v && /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? v : null) }),
  adendas: z.array(z.object({ fecha: texto(40), cambio: z.string().max(2000) })).max(20).catch([]),
  avisos: z.array(z.string().max(2000)).max(30).catch([])
});
export type Lectura = z.infer<typeof lecturaSchema>;

function limpiar(l: Lectura): Lectura {
  // Un CUIT con el dígito verificador mal leído frenaría el alta: queda para completar.
  const cuit = (v: string | null) => { try { return normalizeCuit(v); } catch { return null; } };
  const email = (v: string | null) => v && z.string().email().safeParse(v).success ? v : null;
  return { ...l, personas: l.personas.map((p) => ({ ...p, dni: p.dni?.replace(/\D/g, "") || null, cuit: cuit(p.cuit), email: email(p.email) })),
    vencimiento_dia: l.vencimiento_dia && Math.min(l.vencimiento_dia, 30), fin: l.inicio && l.fin && l.fin <= l.inicio ? null : l.fin };
}

/**
 * Alquiler de hoy de un contrato que ya empezó: el inicial con los ajustes que pasaron,
 * incluido el de este mes. Es una referencia: lo confirma quien carga el contrato.
 */
export function estimarAlquiler(l: Lectura, indices: Indices, hoy = rentalDay()) {
  const { metodo, frecuencia_meses: n, porcentaje, primer_ajuste } = l.actualizacion;
  if (!l.inicio || !l.alquiler.importe || !metodo || !["ICL", "IPC", "fijo"].includes(metodo) || !n) return null;
  const actual = new Date(`${hoy.slice(0, 7)}-01T00:00:00Z`);
  let mes = primer_ajuste ? new Date(`${primer_ajuste}-01T00:00:00Z`) : sumarMeses(new Date(`${l.inicio}T00:00:00Z`), n);
  let rent = new Prisma.Decimal(l.alquiler.importe), ajustes = 0, desde: Date | null = null;
  for (; mes <= actual; mes = sumarMeses(mes, n)) {
    const [p] = proponer(rent, { method: metodo, frequency: n, fixedPercent: porcentaje === null ? null : String(porcentaje) }, mes, indices).proposals;
    if (!p) return null;
    rent = new Prisma.Decimal(p.amount); ajustes += 1; desde = mes;
  }
  return ajustes ? { amount: rent.toFixed(2), adjustments: ajustes, since: desde!.toISOString().slice(0, 7) } : null;
}

/* ── Subida, lista y revisión ───────────────────────────────────────── */

const PARADO = { cupo: "Ya usaste las lecturas de contratos de este mes.", servicio: (codigo: string) => `La lectura automática no está disponible en este momento (código ${codigo}).`,
  ajeno: "El archivo no parece un contrato de alquiler o no se puede leer.", fallo: "No pudimos leer este archivo." };

const nombre = z.string().transform((v) => v.replace(/[\p{Cc}/\\]+/gu, " ").trim().slice(0, 255)).pipe(z.string().min(1));
rentalImportRoutes.post("/rental-imports/upload-ticket", async (req, res) => {
  const info = z.object({ name: nombre, size: z.number().int().min(8, "El archivo está vacío.").max(MAX, "El archivo supera los 10 MB.") }).strict().parse(req.body);
  res.set("Cache-Control", "no-store").json(sealTransfer({ operation: "upload", path: `/rental-imports?${new URLSearchParams({ name: info.name })}`,
    credential: req.cookies[ACCESS_COOKIE], portal: false, size: info.size }));
});

rentalImportRoutes.post("/rental-imports", express.raw({ type: ["application/pdf", "application/octet-stream"], limit: "10mb" }), async (req, res) => {
  const name = nombre.parse(req.query.name);
  if (!Buffer.isBuffer(req.body)) throw new ApiError("VALIDATION_ERROR", "Subí un archivo PDF.");
  const auth = req.auth!, data = req.body;
  const sha256 = createHash("sha256").update(data).digest("hex");
  const key = newDocumentKey(auth.tenantId!, auth.userId);
  await exigirEspacio(auth.tenantId!, data.length);
  await saveRentalPdf(key, data);
  try {
    const item = await runWithContext(auth, async (tx) => {
      const previo = await tx.rentalImport.findFirst({ where: { sha256, status: { not: "descartado" } } });
      // Un archivo que quedó sin confirmar se retoma: no se lee de nuevo.
      if (previo && previo.status !== "cargado") return { id: previo.id, status: previo.status, retomado: true };
      if (previo) {
        const contrato = previo.contractId && await tx.rentalContract.findUnique({ where: { id: previo.contractId }, select: { deletedAt: true } });
        // Si el contrato se eliminó, el PDF se puede volver a importar.
        if (contrato && !contrato.deletedAt) throw new ApiError("CONFLICT", "Este contrato ya está cargado.");
        await tx.rentalImport.update({ where: { id: previo.id }, data: { status: "descartado", closedById: auth.userId } });
      }
      return tx.rentalImport.create({ data: { tenantId: auth.tenantId!, createdById: auth.userId, name, size: data.length, sha256, storageKey: key }, select: { id: true, status: true } });
    });
    if ("retomado" in item) await deleteRentalPdf(key);
    else leerPendientes();
    res.status("retomado" in item ? 200 : 201).json({ import: { id: item.id, status: item.status } });
  } catch (error) {
    await deleteRentalPdf(key);
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new ApiError("CONFLICT", "Otra persona del equipo ya subió este contrato.");
    throw error;
  }
});

rentalImportRoutes.get("/rental-imports", async (req, res) => {
  const auth = req.auth!;
  const { items, usage } = await runWithContext(auth, async (tx) => {
    // Los que quedaron sin confirmar.
    const items = await tx.$queryRaw<{ id: string; name: string; status: string; createdAt: Date; address: string | null; tenant: string | null }[]>`
      SELECT i.id, i.name, i.status, i.created_at AS "createdAt",
        nullif(concat_ws(', ', i.reading->'propiedad'->>'direccion', i.reading->'propiedad'->>'unidad'), '') AS address,
        jsonb_path_query_first(i.reading, '$.personas[*] ? (@.rol == "inquilino").nombre') #>> '{}' AS tenant
      FROM rental_imports i WHERE i.status NOT IN ('descartado', 'cargado') ORDER BY i.created_at DESC, i.id LIMIT 100`;
    const [usage] = await tx.$queryRaw<[{ limit: number | null; left: number | null }]>`SELECT limite_propio('contratos_ia') AS limit, cupo_restante('contratos_ia') AS left`;
    return { items, usage };
  });
  res.json({ data: items, usage: { limit: usage.limit, left: usage.left === null ? null : Math.max(0, usage.left) } });
});

async function encontrar(tx: Tx, id: string) {
  const item = await tx.rentalImport.findUnique({ where: { id } });
  if (!item || item.status === "descartado") throw new ApiError("NOT_FOUND", "El contrato importado no está disponible.");
  return item;
}

/** Datos leídos con las fichas y propiedades ya cargadas que coinciden. */
async function revision(tx: Tx, auth: AccessClaims, l: Lectura) {
  const people = [];
  for (const p of l.personas) people.push((await buscarPersonas(tx, auth, p)).map(({ propia: _, ...m }) => m));
  const { direccion, unidad, localidad } = l.propiedad;
  const properties = direccion ? await buscarPropiedades(tx, auth, [direccion, unidad].filter(Boolean).join(", "), localidad) : [];
  return { reading: l, matches: { people, properties }, estimate: estimarAlquiler(l, await leerIndices(tx)) };
}
rentalImportRoutes.get("/rental-imports/:id", async (req, res) => {
  const id = uuid.parse(req.params.id), auth = req.auth!;
  res.json(await runWithRentalContext(auth, async (tx) => {
    const item = await encontrar(tx, id);
    const lectura = item.reading ? lecturaSchema.parse(item.reading) : null;
    return { import: { id: item.id, name: item.name, status: item.status, problem: item.problem, contractId: item.contractId }, ...(lectura ? await revision(tx, auth, lectura) : { reading: null, matches: null, estimate: null }) };
  }));
});

rentalImportRoutes.get("/rental-imports/:id/file", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { storageKey } = await runWithContext(req.auth!, (tx) => encontrar(tx, id));
  const bytes = await readRentalPdf(storageKey!);
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="contrato.pdf"', "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).send(bytes);
});

rentalImportRoutes.post("/rental-imports/:id/retry", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { count } = await runWithContext(req.auth!, (tx) => tx.rentalImport.updateMany({ where: { id, status: { in: ["sin_leer", "listo"] } },
    data: { status: "pendiente", attempts: 0, leaseUntil: null, problem: null, reading: Prisma.DbNull } }));
  if (!count) throw new ApiError("CONFLICT", "Este contrato ya no se puede volver a leer.");
  leerPendientes();
  res.json({ ok: true });
});

// El contrato ya estaba registrado: solo se le agrega el PDF.
rentalImportRoutes.post("/rental-imports/:id/attach", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { contract_id } = z.object({ contract_id: uuid }).strict().parse(req.body);
  await runWithRentalContext(req.auth!, async (tx) => {
    if (!await tx.rentalContract.findUnique({ where: { id: contract_id }, select: { id: true } })) throw new ApiError("NOT_FOUND", "El contrato no existe.");
    await cerrarImportacion(tx, id, contract_id);
  });
  res.json({ ok: true });
});

rentalImportRoutes.delete("/rental-imports/:id", async (req, res) => {
  const id = uuid.parse(req.params.id), auth = req.auth!;
  const key = await runWithContext(auth, async (tx) => {
    const item = await encontrar(tx, id);
    const { count } = await tx.rentalImport.updateMany({ where: { id, status: { notIn: ["cargado", "descartado"] } },
      data: { status: "descartado", storageKey: null, reading: Prisma.DbNull, problem: null, closedById: auth.userId } });
    if (!count) throw new ApiError("CONFLICT", "Este contrato ya está cargado.");
    return item.storageKey!;
  });
  await deleteRentalPdf(key);
  res.json({ ok: true });
});

/** Dentro del alta: vincula el PDF con el contrato nuevo y cierra la importación. */
export async function cerrarImportacion(tx: Tx, id: string, contractId: string) {
  const [{ ok }] = await tx.$queryRaw<[{ ok: boolean }]>`SELECT rental_import_finish(${id}::uuid, ${contractId}::uuid) AS ok`;
  if (!ok) throw new ApiError("CONFLICT", "Este PDF ya se cargó o se descartó.");
}

/* ── Lectura en segundo plano ───────────────────────────────────────── */

const worker = { rol: "worker" as const };
type Tomado = { id: string; tenant_id: string; storage_key: string; attempts: number };
const tomar = () => runWithContext(worker, async (tx) => (await tx.$queryRaw<Tomado[]>`
  UPDATE rental_imports SET status = 'leyendo', attempts = attempts + 1, problem = NULL, lease_until = now() + interval '5 minutes', updated_at = now()
  WHERE id = (SELECT id FROM rental_imports WHERE status IN ('pendiente','leyendo') AND coalesce(lease_until, '-infinity') < now()
    ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1)
  RETURNING id, tenant_id, storage_key, attempts`)[0]);

async function leer(item: Tomado): Promise<{ lectura: Lectura } | { motivo: string }> {
  /** El lector está apagado, sin actualizar o sin acceso al proveedor de IA: el archivo no tiene la culpa. */
  const sinServicio = (codigo: string) => {
    console.error(`[importar] Sin servicio de lectura (agent-ia): ${codigo}.`);
    return { motivo: PARADO.servicio(codigo) };
  };
  if (!config.AGENT_SERVICE_URL || !config.AGENT_SERVICE_SECRET) return sinServicio("SIN-CONFIGURAR");
  // Una lectura que se cortó varias veces no se repite sola: cada intento consume.
  if (item.attempts > 3) return { motivo: PARADO.fallo };
  if (await cupoRestante(item.tenant_id, "contratos_ia") <= 0) return { motivo: PARADO.cupo };
  const datos = await readRentalPdf(item.storage_key);
  let res: Response;
  try {
    res = await fetch(new URL("/contrato", config.AGENT_SERVICE_URL), { method: "POST", body: new Uint8Array(datos), signal: AbortSignal.timeout(270_000),
      headers: { "Content-Type": "application/pdf", "X-Agent-Service-Token": signAgentServiceToken(item.tenant_id) } });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") return { motivo: PARADO.fallo };
    return sinServicio("AGENTE-APAGADO");
  }
  if ([401, 403, 404].includes(res.status)) return sinServicio(`AGENTE-${res.status}`);
  const cuerpo = await res.json().catch(() => null) as { lectura?: unknown; motivo?: unknown } | null;
  if (res.status === 502) return sinServicio(`IA-${typeof cuerpo?.motivo === "string" && /^\w{1,60}$/.test(cuerpo.motivo) ? cuerpo.motivo : 502}`);
  await registrarConsumoIA(item.tenant_id, "contrato", cuerpo);
  const leida = lecturaSchema.safeParse(res.ok ? cuerpo?.lectura : null);
  if (!leida.success) return { motivo: PARADO.fallo };
  return leida.data.es_contrato ? { lectura: limpiar(leida.data) } : { motivo: PARADO.ajeno };
}

/** Lee el próximo de la cola. Devuelve si había uno. */
export async function leerSiguiente() {
  const item = await tomar();
  if (!item) return false;
  const resultado = await leer(item).catch(() => {
    // Sin registrar el contenido ni el nombre del archivo.
    console.error("[importar] No se pudo leer un contrato.");
    return { motivo: PARADO.fallo };
  });
  // Si no se pudo leer, se completa a mano o se pide otra lectura desde la pantalla.
  const data = "lectura" in resultado ? { status: "listo", reading: resultado.lectura, problem: null, leaseUntil: null }
    : { status: "sin_leer", problem: resultado.motivo, leaseUntil: null };
  // Si lo descartaron o cargaron mientras tanto, no se toca.
  await runWithContext(worker, (tx) => tx.rentalImport.updateMany({ where: { id: item.id, status: "leyendo" }, data }));
  return true;
}

const EN_PARALELO = 3;
let activos = 0;
/** Arranca la lectura de lo pendiente sin esperar. Los que quedan los toma la revisión periódica. */
export function leerPendientes() {
  if (config.NODE_ENV === "test") return;
  while (activos < EN_PARALELO) {
    activos += 1;
    void latido("contratos", async () => { while (await leerSiguiente()); }).catch(() => console.error("[importar] No se pudo revisar la cola de contratos."))
      .finally(() => { activos -= 1; });
  }
}
export function startContractImportWorker() {
  setInterval(leerPendientes, 20_000).unref();
  leerPendientes();
}
