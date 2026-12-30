// Avisos de Cubiko. A quién le llega cada uno y por dónde lo decide la base en
// `avisar_plataforma`, `avisar_inmobiliaria` y `enviar_programados`; acá está
// lo que maneja la plataforma: sus activadores, los envíos, los textos y el historial.
import { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/errors.js";
import { mailConfigured } from "../../lib/mailer.js";
import { runWithContext } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { audit, cambios } from "../platform/security.js";
import { rentalDay } from "../rentals/billing.worker.js";
import { iso } from "../suscripcion/service.js";
import { procesarCorreos, purgarCorreos } from "./correos.js";

export type Canales = { campana: boolean; correo: boolean; push: boolean };
const NOMBRES = { campana: "Campana", correo: "Correo", push: "Push" } as const;
const enTexto = (c: Canales) => (Object.keys(NOMBRES) as (keyof Canales)[]).filter((canal) => c[canal]).map((canal) => NOMBRES[canal]).join(", ") || "Ninguno";

/* ── Los míos ────────────────────────────────────────────────────────── */

export const misAvisos = (auth: AccessClaims) => runWithContext(auth, async (tx) => ({ correo: mailConfigured(),
  tipos: await tx.$queryRaw<(Canales & { tipo: string; nombre: string })[]>`
    SELECT t.tipo, t.nombre, coalesce(p.campana, t.campana) AS campana, coalesce(p.correo, t.correo) AS correo, coalesce(p.push, t.push) AS push
    FROM tipos_aviso t LEFT JOIN preferencias_avisos p ON p.tipo = t.tipo AND p.user_id = ${auth.userId}::uuid ORDER BY t.orden` }));
export async function elegirAvisos(auth: AccessClaims, tipo: string, canales: Canales) {
  await runWithContext(auth, async (tx) => {
    if (!(await tx.$queryRaw<unknown[]>`SELECT FROM tipos_aviso WHERE tipo = ${tipo}`).length) throw new ApiError("NOT_FOUND", "Ese aviso no existe.");
    await tx.preferenciaAviso.upsert({ where: { userId_tipo: { userId: auth.userId, tipo } }, create: { userId: auth.userId, tipo, ...canales }, update: canales });
  });
}

/* ── Enviar ──────────────────────────────────────────────────────────── */

export type Destino = { a: "todas" } | { a: "plan" | "cuenta" | "elegidas"; valores: string[] };
export type NuevoEnvio = Canales & { clase: string; titulo: string; texto: string; destino: Destino; equipo: boolean; fijoHasta: string | null; programadoPara: string | null };

export const alcance = (auth: AccessClaims, destino: Destino, equipo: boolean) => runWithContext(auth, async (tx) => (await tx.$queryRaw<[{ inmobiliarias: number; personas: number }]>`
  SELECT count(DISTINCT tenant_id)::integer AS inmobiliarias, count(*)::integer AS personas FROM destinatarios(${destino}::jsonb, ${equipo}, ${rentalDay()}::date)`)[0]);

export async function crearEnvio(auth: AccessClaims, { fijoHasta, programadoPara, ...datos }: NuevoEnvio) {
  const cuando = programadoPara ? new Date(programadoPara) : null;
  if (cuando && cuando <= new Date()) throw new ApiError("VALIDATION_ERROR", "Elegí una fecha y hora que no hayan pasado.");
  if (fijoHasta && fijoHasta < rentalDay(cuando?.getTime())) throw new ApiError("VALIDATION_ERROR", "El aviso fijo tiene que durar al menos hasta el día en que sale.");
  if (!(await alcance(auth, datos.destino, datos.equipo)).personas) throw new ApiError("CONFLICT", "No hay nadie para recibirlo con ese destino.");
  const { id } = await runWithContext(auth, async (tx) => {
    const envio = await tx.envio.create({ data: { ...datos, fijoHasta: fijoHasta && new Date(fijoHasta), programadoPara: cuando ?? undefined, creadoPor: auth.userId } });
    await audit(tx, auth.userId, cuando ? "aviso.programado" : "aviso.enviado", auth.userId, { titulo: datos.titulo });
    return envio;
  });
  if (!cuando) await enviarProgramados();
  return { id };
}
export async function cancelarEnvio(auth: AccessClaims, id: string) {
  await runWithContext(auth, async (tx) => {
    const envio = await tx.envio.findUnique({ where: { id } });
    const { count } = await tx.envio.updateMany({ where: { id, estado: "programado" }, data: { estado: "cancelado" } });
    if (!envio || !count) throw new ApiError("CONFLICT", "Ese aviso ya salió o ya estaba cancelado.");
    await audit(tx, auth.userId, "aviso.cancelado", auth.userId, { titulo: envio.titulo });
  });
}
export const envios = (auth: AccessClaims) => runWithContext(auth, async (tx) => {
  const [filas, entregas] = await Promise.all([
    tx.envio.findMany({ orderBy: { createdAt: "desc" }, take: 50 }),
    tx.$queryRaw<{ envio_id: string; canal: string; total: number; abiertos: number; fallidos: number }[]>`SELECT envio_id, canal, count(*)::integer AS total,
      count(*) FILTER (WHERE estado = 'abierto')::integer AS abiertos, count(*) FILTER (WHERE estado = 'fallido')::integer AS fallidos FROM historial_avisos() WHERE envio_id IS NOT NULL GROUP BY 1, 2`
  ]);
  const personas = new Map((await tx.user.findMany({ where: { id: { in: filas.flatMap((f) => f.creadoPor ?? []) } }, select: { id: true, nombre: true } })).map((p) => [p.id, p.nombre]));
  return filas.map(({ creadoPor, fijoHasta, ...f }) => ({ ...f, fijoHasta: iso(fijoHasta), por: personas.get(creadoPor!) ?? null, entregas: entregas.filter((e) => e.envio_id === f.id).map(({ envio_id: _, ...e }) => e) }));
});

/* ── Automáticos ─────────────────────────────────────────────────────── */

export const automaticos = (auth: AccessClaims) => runWithContext(auth, (tx) => tx.avisoAutomatico.findMany({ orderBy: { orden: "asc" } }));
export async function guardarAutomatico(auth: AccessClaims, tipo: string, { titulo, texto, ...canales }: Canales & { titulo: string; texto: string }) {
  await runWithContext(auth, async (tx) => {
    const antes = await tx.avisoAutomatico.findUnique({ where: { tipo } });
    if (!antes) throw new ApiError("NOT_FOUND", "Ese aviso no existe.");
    const desconocida = [...(titulo + texto).matchAll(/\{([^{}]*)\}/g)].find(([, nombre]) => !antes.variables.includes(nombre!));
    if (desconocida) throw new ApiError("VALIDATION_ERROR", `${desconocida[0]} no se puede completar en este aviso. Usá ${antes.variables.map((v) => `{${v}}`).join(", ")}.`);
    await tx.avisoAutomatico.updateMany({ where: { tipo }, data: { ...canales, titulo: titulo === antes.tituloOriginal ? null : titulo, texto: texto === antes.textoOriginal ? null : texto } });
    const detalle = cambios({ Canales: [enTexto(antes), enTexto(canales)], Título: [antes.titulo ?? antes.tituloOriginal, titulo], Texto: [antes.texto ?? antes.textoOriginal, texto] });
    if (detalle.cambios.length) await audit(tx, auth.userId, "aviso.automatico", auth.userId, { titulo: antes.nombre, ...detalle });
  });
}

/* ── Historial ───────────────────────────────────────────────────────── */

export type FiltroHistorial = { canal?: string; estado?: string; inmobiliaria?: string; envio?: string; pagina: number };
type Fila = { id: string; canal: string; tipo: string; envio_id: string | null; tenant_id: string | null; inmobiliaria: string | null; persona: string | null; para: string | null; asunto: string; estado: string; error: string | null; reintentable: boolean; created_at: Date };
const POR_PAGINA = 30;
export const historial = (auth: AccessClaims, { canal, estado, inmobiliaria, envio, pagina }: FiltroHistorial) => runWithContext(auth, async (tx) => {
  const donde = Prisma.sql`FROM historial_avisos() WHERE (${canal ?? null}::text IS NULL OR canal = ${canal ?? null}) AND (${estado ?? null}::text IS NULL OR estado = ${estado ?? null})
    AND (${inmobiliaria ?? null}::uuid IS NULL OR tenant_id = ${inmobiliaria ?? null}::uuid) AND (${envio ?? null}::uuid IS NULL OR envio_id = ${envio ?? null}::uuid)`;
  const [data, [{ total }]] = await Promise.all([
    tx.$queryRaw<Fila[]>`SELECT * ${donde} ORDER BY created_at DESC, id LIMIT ${POR_PAGINA} OFFSET ${(pagina - 1) * POR_PAGINA}`,
    tx.$queryRaw<[{ total: number }]>`SELECT count(*)::integer AS total ${donde}`
  ]);
  return { data, total, paginas: Math.max(1, Math.ceil(total / POR_PAGINA)) };
});
export async function reintentar(auth: AccessClaims, canal: string, id: string) {
  await runWithContext(auth, async (tx) => {
    const [{ ok }] = await tx.$queryRaw<[{ ok: boolean }]>`SELECT reintentar_aviso(${canal}, ${id}::uuid) AS ok`;
    if (!ok) throw new ApiError("CONFLICT", "Este aviso no se puede reintentar desde acá.");
    await audit(tx, auth.userId, "aviso.reintentado", auth.userId, { canal: NOMBRES[canal as keyof Canales] });
  });
}

/* ── En el panel ─────────────────────────────────────────────────────── */

export const fijos = (auth: AccessClaims) => runWithContext(auth, (tx) => tx.$queryRaw<{ id: string; clase: string; titulo: string; texto: string }[]>`SELECT id, clase, titulo, texto FROM avisos_fijos_vigentes(${rentalDay()}::date)`);
export const cerrarFijo = (auth: AccessClaims, id: string) => runWithContext(auth, (tx) => tx.$executeRaw`UPDATE avisos_fijos SET cerrado_at = now() WHERE envio_id = ${id}::uuid AND user_id = ${auth.userId}::uuid AND cerrado_at IS NULL`);

/* ── Tareas ──────────────────────────────────────────────────────────── */

const enWorker = async (consulta: Prisma.Sql) => (await runWithContext({ rol: "worker" }, (tx) => tx.$queryRaw<[{ total: number }]>(consulta)))[0].total;
export const enviarProgramados = (ahora = new Date()) => enWorker(Prisma.sql`SELECT enviar_programados(${ahora}, ${rentalDay(ahora.getTime())}::date) AS total`);
/** Inmobiliarias a las que no entra nadie hace 14 días. */
export const avisarSinUso = (ahora = new Date()) => enWorker(Prisma.sql`SELECT avisar_sin_uso(${ahora}) AS total`);

export function startAvisosWorker() {
  const tarea = (cada: number, nombre: string, hacer: () => Promise<unknown>) => {
    let ocupada = false;
    const tick = async () => {
      if (ocupada) return;
      ocupada = true;
      try { await hacer(); } catch (error) { console.error(`[avisos] ${nombre}`, error); } finally { ocupada = false; }
    };
    setInterval(() => void tick(), cada).unref();
    void tick();
  };
  tarea(5_000, "No se pudo procesar la cola de correos.", () => procesarCorreos());
  tarea(30_000, "No se pudieron mandar los avisos programados.", () => enviarProgramados());
  tarea(3_600_000, "Falló la revisión de cada hora.", async () => { await avisarSinUso(); await purgarCorreos(); });
}
