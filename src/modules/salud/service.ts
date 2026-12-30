// Salud del servicio. Cada minuto revisa los servicios de los que depende
// Cubiko y las tareas automáticas; la base abre, avisa y cierra los incidentes
// (`revisar_incidente`). Los canales se siguen por los avisos de Zernio y, por
// si alguno no llega, por su estado cada cinco minutos.
import { statfs } from "node:fs/promises";
import { config } from "../../config.js";
import { anotarSalud, PROCESOS, type Proceso } from "../../lib/latidos.js";
import { mailConfigured } from "../../lib/mailer.js";
import { runWithContext } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { zernioFetch } from "../../lib/zernio.js";
import { canalRevisado } from "../integrations/channels.repo.js";
import { audit } from "../platform/security.js";

const WORKER = { rol: "worker" as const }, MIN = 60_000, HORA = 60 * MIN, GB = 1024 ** 3;
type Resultado = { ok: boolean; detalle: string };

/* ── Servicios ───────────────────────────────────────────────────────── */

const numero = (n: number) => n.toLocaleString("es-AR", { maximumFractionDigits: 1 });
const tamano = (bytes: number) => bytes < GB ? `${Math.round(bytes / 1024 ** 2)} MB` : `${numero(bytes / GB)} GB`;
async function base(): Promise<Resultado> {
  const inicio = performance.now();
  const [{ bytes }] = await runWithContext(WORKER, (tx) => tx.$queryRaw<[{ bytes: number }]>`SELECT pg_database_size(current_database())::float8 AS bytes`);
  return { ok: true, detalle: `Ocupa ${tamano(bytes)}. Respondió en ${Math.round(performance.now() - inicio)} ms.` };
}
async function martina(): Promise<Resultado> {
  const res = await fetch(new URL("/health", config.AGENT_SERVICE_URL), { signal: AbortSignal.timeout(5_000) }).catch(() => null);
  return res?.ok ? { ok: true, detalle: "Responde las consultas." } : { ok: false, detalle: res ? `Respondió con el código ${res.status}.` : "No contesta. Las consultas entran igual, pero sin respuesta automática." };
}

type CuentaZernio = { accountId?: string; status?: string; needsReconnect?: boolean; issues?: string[]; disconnectReason?: string | null };
/** Cuentas que fallaron en la revisión anterior. Un error suelto no alcanza para darlas por caídas. */
let sospechosas = new Set<string>();
async function zernio(): Promise<Resultado> {
  let cuentas: CuentaZernio[];
  try { cuentas = (await zernioFetch<{ accounts?: CuentaZernio[] }>("/accounts/health")).accounts ?? []; }
  catch (error) { return { ok: false, detalle: error instanceof Error && error.message.startsWith("Zernio") ? error.message : "No contesta. No entran ni salen mensajes de WhatsApp e Instagram." }; }
  await revisarCanales(cuentas);
  return { ok: true, detalle: cuentas.length === 1 ? "Una cuenta conectada." : `${cuentas.length} cuentas conectadas.` };
}
export async function revisarCanales(cuentas: CuentaZernio[]) {
  // Una lista vacía es más probable que sea un problema de Zernio que de todas las cuentas a la vez.
  if (!cuentas.length) return;
  const nuestras = await runWithContext(WORKER, (tx) => tx.channelAccount.findMany({ where: { estado: { in: ["activa", "error"] }, canal: { not: "web" } }, select: { zernioAccountId: true } }));
  const ahora = new Set<string>();
  for (const { zernioAccountId: id } of nuestras) {
    const c = cuentas.find((x) => x.accountId === id), mal = !c || c.status === "error" || c.needsReconnect === true;
    if (mal) ahora.add(id);
    if (mal && !sospechosas.has(id)) continue;
    await runWithContext(WORKER, (tx) => canalRevisado(tx, id, !mal, mal ? (c ? c.disconnectReason || c.issues?.[0] || "Hay que volver a conectarla." : "Ya no figura en Zernio.").slice(0, 300) : null));
  }
  sospechosas = ahora;
}

async function correo(): Promise<Resultado> {
  // Tres seguidos sin que haya salido ninguno en el medio: no es una casilla mal escrita.
  const [{ seguidos, error }] = await runWithContext(WORKER, (tx) => tx.$queryRaw<[{ seguidos: number; error: string | null }]>`
    SELECT count(*)::integer AS seguidos, max(error) AS error FROM correos_salientes WHERE proveedor_id IS NULL AND error IS NOT NULL AND created_at > now() - interval '24 hours'
      AND created_at > coalesce((SELECT max(created_at) FROM correos_salientes WHERE enviado_at IS NOT NULL), '-infinity')`);
  return seguidos < 3 ? { ok: true, detalle: "Los últimos correos salieron." } : { ok: false, detalle: `Fallaron los últimos ${seguidos}. ${error}` };
}
async function disco(): Promise<Resultado> {
  const d = await statfs(config.LOCAL_STORAGE_DIR).catch(() => statfs(".")), libre = d.bavail * d.bsize, total = d.blocks * d.bsize;
  return { ok: libre / total >= 0.1, detalle: `Quedan ${tamano(libre)} libres de ${tamano(total)}.` };
}
/** Uno por día, con margen para que termine. */
const RESPALDO_CADA = 26 * HORA;
/** Lo anota Dokploy al terminar cada respaldo. */
const respaldo = (ultimo?: { ok: boolean; detalle: string | null; okAl: Date | null }, ahora = Date.now()): Resultado | null => !ultimo ? null
  : { ok: ultimo.ok && ahora - ultimo.okAl!.getTime() < RESPALDO_CADA, detalle: ultimo.ok ? "El último salió bien." : ultimo.detalle ?? "Falló el último." };

const SERVICIOS = {
  base: { nombre: "Base de datos", falla: "La base de datos no responde", listo: () => true, revisar: base, cada: MIN },
  martina: { nombre: "Martina", falla: "Martina no responde", listo: () => Boolean(config.AGENT_SERVICE_URL), revisar: martina, cada: MIN },
  zernio: { nombre: "Zernio, WhatsApp e Instagram", falla: "Zernio no responde", listo: () => Boolean(config.ZERNIO_API_KEY), revisar: zernio, cada: 5 * MIN },
  correo: { nombre: "Correo", falla: "No salen los correos", listo: mailConfigured, revisar: correo, cada: MIN },
  disco: { nombre: "Espacio en el disco", falla: "Queda poco espacio en el disco", listo: () => true, revisar: disco, cada: MIN },
  respaldo: { nombre: "Respaldo de la base", falla: "No hay un respaldo reciente", listo: () => Boolean(config.BACKUP_WEBHOOK_SECRET), revisar: null, cada: MIN }
} as const;
type Servicio = keyof typeof SERVICIOS;
const claves = Object.keys(SERVICIOS) as Servicio[];

/** Cuánto puede pasar sin una vuelta buena antes de darla por detenida. */
const tolera = (proceso: Proceso) => 2 * PROCESOS[proceso][1] + 5 * MIN;
const incidente = (clave: string, nombre: string, falla: boolean, detalle: string | null, desde: Date, ahora: Date) =>
  runWithContext(WORKER, (tx) => tx.$executeRaw`SELECT revisar_incidente(${clave}, ${nombre}, ${falla}, ${detalle}, ${desde}, ${ahora})`);

const revisados = new Map<Servicio, number>();
let vigilaDesde = new Date();
/** Una pasada. `todo` no espera el turno de cada servicio. */
export async function revisarSalud({ ahora = new Date(), todo = false } = {}) {
  const leer = () => runWithContext(WORKER, (tx) => tx.salud.findMany());
  const antes = new Map((await leer()).map((s) => [s.clave, s]));
  const ultima = antes.get("sistema")?.al, pausa = ultima ? ahora.getTime() - ultima.getTime() : 0;
  // Después de una pausa, las tareas tienen que tener tiempo de volver a correr.
  if (pausa > 3 * MIN) vigilaDesde = ahora;
  if (pausa > 10 * MIN && config.NODE_ENV === "production") await contarCaida(ultima!, ahora);
  await anotarSalud("sistema", true, null, ahora);

  for (const clave of claves) {
    const s = SERVICIOS[clave], anterior = antes.get(clave);
    let r: Resultado | null = null;
    if (s.listo()) {
      if (!s.revisar) r = respaldo(anterior, ahora.getTime());
      else if (todo || ahora.getTime() - (revisados.get(clave) ?? 0) >= s.cada - 5_000) {
        revisados.set(clave, ahora.getTime());
        r = await s.revisar();
        await anotarSalud(clave, r.ok, r.detalle, ahora);
      } else continue;
    }
    // Sin configurar o sin datos todavía, no hay nada caído.
    await incidente(clave, s.falla, r?.ok === false, r?.detalle ?? null, clave !== "respaldo" || !anterior ? ahora : anterior.ok ? new Date(anterior.okAl!.getTime() + RESPALDO_CADA) : anterior.al, ahora);
  }
  for (const [clave, [nombre]] of Object.entries(PROCESOS) as [Proceso, readonly [string, number]][]) {
    const p = antes.get(clave);
    if (!p) continue;
    const desde = new Date(Math.max(p.okAl?.getTime() ?? 0, vigilaDesde.getTime()) + tolera(clave));
    await incidente(clave, `Se detuvo: ${nombre}`, desde < ahora, p.ok ? "Dejó de correr." : p.detalle, desde, ahora);
  }
}
/** La API no puede avisar que está caída: lo cuenta al volver. */
async function contarCaida(desde: Date, hasta: Date) {
  const nombre = "Cubiko dejó de funcionar", minutos = Math.round((hasta.getTime() - desde.getTime()) / MIN);
  await incidente("sistema", nombre, true, "La aplicación o la base no respondían.", desde, desde);
  await incidente("sistema", nombre, false, null, desde, hasta);
  await runWithContext(WORKER, (tx) => tx.$executeRaw`SELECT avisar_desde_api('servicio', ${nombre}, ${`Estuvo caído ${minutos} minutos. Ya volvió.`}, '/salud')`);
}

export const anotarRespaldo = (ok: boolean, detalle: string | null) => anotarSalud("respaldo", ok, detalle);

export function startSaludWorker() {
  let ocupado = false;
  const tick = async () => {
    if (ocupado) return;
    ocupado = true;
    try { await revisarSalud(); } catch (error) { console.error("[salud] No se pudo revisar", error); } finally { ocupado = false; }
  };
  setInterval(() => void tick(), MIN).unref();
  // Deja arrancar a las tareas antes de mirarlas.
  setTimeout(() => void tick(), 20_000).unref();
}

/* ── Lo que ve la plataforma ─────────────────────────────────────────── */

const arranque = new Date();
export const verSalud = (auth: AccessClaims) => runWithContext(auth, async (tx) => {
  const [filas, colas, incidentes] = await Promise.all([
    tx.salud.findMany(), tx.$queryRaw<{ clave: string; pendientes: number; desde: Date }[]>`SELECT * FROM colas()`,
    tx.incidente.findMany({ where: { OR: [{ resueltoAt: null }, { desde: { gt: new Date(Date.now() - 30 * 24 * HORA) } }] }, orderBy: { desde: "desc" }, take: 50, include: { tenant: { select: { nombre: true } } } })
  ]);
  const de = new Map(filas.map((f) => [f.clave, f])), cola = new Map(colas.map((c) => [c.clave, c])), abiertos = new Set(incidentes.filter((i) => !i.resueltoAt).map((i) => i.clave));
  const estado = (clave: string, listo = true) => !listo ? "sin_configurar" : !de.has(clave) ? "sin_datos" : abiertos.has(clave) ? "falla" : "ok";
  const comun = (clave: string) => ({ clave, detalle: de.get(clave)?.detalle ?? null, al: de.get(clave)?.al ?? null, okAl: de.get(clave)?.okAl ?? null });
  return {
    servicios: [{ clave: "api", nombre: "Aplicación", estado: "ok", detalle: null, al: new Date(), okAl: arranque }, ...claves.map((c) => ({ ...comun(c), nombre: SERVICIOS[c].nombre, estado: estado(c, SERVICIOS[c].listo()) }))],
    procesos: (Object.entries(PROCESOS) as [Proceso, readonly [string, number]][]).map(([clave, [nombre, cada]]) => ({ ...comun(clave), nombre, cada, estado: de.get(clave)?.ok === false ? "falla" : estado(clave), pendientes: cola.get(clave)?.pendientes ?? 0, espera: cola.get(clave)?.desde ?? null })),
    incidentes: incidentes.map(({ clave: _, tenant, ...i }) => ({ ...i, inmobiliaria: tenant?.nombre ?? null }))
  };
});
export const canales = (auth: AccessClaims, solo?: string) => runWithContext(auth, (tx) => tx.$queryRaw<object[]>`SELECT * FROM salud_canales(${solo ?? null}::uuid)`);
export const fallas = (auth: AccessClaims) => runWithContext(auth, (tx) => tx.$queryRaw<object[]>`SELECT * FROM fallas()`);
export const reintentar = (auth: AccessClaims, tipo: string, id?: string) => runWithContext(auth, async (tx) => {
  const [{ total }] = await tx.$queryRaw<[{ total: number }]>`SELECT reintentar_fallas(${tipo}, ${id ?? null}) AS total`;
  if (total) await audit(tx, auth.userId, "salud.reintento", auth.userId, { alcance: total === 1 ? "Una falla" : `${total} fallas` });
  return total;
});
