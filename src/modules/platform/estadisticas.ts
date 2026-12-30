// Estadísticas de toda la plataforma o de una inmobiliaria, por mes calendario.
import type { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/errors.js";
import { runWithContext } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { rentalDay } from "../rentals/billing.worker.js";
import { audit } from "./security.js";

type Dato = { tema: string; clave: string; valor: number };
type Fila = Dato & { tenant_id: string; mes: string };
/** El primer día del mes que está a `meses` de otro. */
const mover = (mes: string, meses: number) => { const [a, m] = mes.split("-").map(Number) as [number, number]; return new Date(Date.UTC(a, m - 1 + meses, 1)).toISOString().slice(0, 10); };
/** Suma las filas que comparten la clave que devuelve `por`. */
function sumar<T extends Dato, K extends object>(filas: T[], por: (f: T) => K): (K & Dato)[] {
  const totales = new Map<string, K & Dato>();
  for (const f of filas) {
    const grupo = { ...por(f), tema: f.tema, clave: f.clave }, id = JSON.stringify(grupo), previo = totales.get(id);
    if (previo) previo.valor += f.valor; else totales.set(id, { ...grupo, valor: f.valor });
  }
  return [...totales.values()];
}

/** `desde` y `hasta` son meses, los dos incluidos. Se compara con la misma cantidad de meses anteriores. */
export async function estadisticas(auth: AccessClaims, desde: string, hasta: string, solo: string | null = null) {
  const numero = (mes: string) => +mes.slice(0, 4) * 12 + +mes.slice(5, 7);
  const n = numero(hasta) - numero(desde) + 1, inicio = mover(desde, 0), fin = mover(hasta, 1), previo = mover(desde, -n);
  return runWithContext(auth, async (tx) => {
    // A Soporte no le llegan los ingresos ni el costo de IA.
    const filas = (a: string, b: string) => tx.$queryRaw<Fila[]>`SELECT tenant_id, to_char(mes, 'YYYY-MM') AS mes, tema, clave, valor FROM estadisticas(${a}::date, ${b}::date, ${solo}::uuid) WHERE ${auth.nivel !== "soporte"} OR tema !~ '^(cobrado|esperado|ia_costo)'`;
    const respuesta = (a: string, b: string) => tx.$queryRaw<{ tenant_id: string | null; minutos: number | null }[]>`SELECT * FROM tiempos_de_respuesta(${a}::date, ${b}::date, ${solo}::uuid)`;
    const [actuales, anteriores, ahora, tiempos, tiemposAntes] = await Promise.all([filas(inicio, fin), filas(previo, inicio),
      tx.$queryRaw<(Dato & { tenant_id: string })[]>`SELECT * FROM estado_actual(${rentalDay()}::date, ${solo}::uuid)`, respuesta(inicio, fin), respuesta(previo, inicio)]);
    const total = (t: typeof tiempos) => t.find((x) => x.tenant_id === null)?.minutos ?? null;
    return {
      meses: Array.from({ length: n }, (_, i) => mover(desde, i).slice(0, 7)),
      serie: sumar(actuales, (f) => ({ mes: f.mes })), anterior: sumar(anteriores, () => ({})), ahora: sumar(ahora, () => ({})),
      respuesta: { actual: total(tiempos), anterior: total(tiemposAntes) },
      ...(!solo && { inmobiliarias: sumar(actuales, (f) => ({ tenant_id: f.tenant_id })), ahoraPorInmobiliaria: ahora, respuestas: tiempos.filter((t) => t.tenant_id) })
    };
  });
}

export type PrecioIA = { modelo: string; desde: string; entrada: number; salida: number; unidad: number };
export async function preciosIA(auth: AccessClaims) {
  return runWithContext(auth, async (tx) => {
    const [precios, usados] = await Promise.all([tx.precioIA.findMany({ orderBy: [{ modelo: "asc" }, { desde: "desc" }] }),
      tx.$queryRaw<{ modelo: string }[]>`SELECT DISTINCT split_part(clave, '|', 2) AS modelo FROM estadisticas('2020-01-01', ${mover(rentalDay().slice(0, 7), 1)}::date) WHERE tema = 'ia_cantidad' ORDER BY 1`]);
    return { precios: precios.map((p) => ({ modelo: p.modelo, desde: p.desde.toISOString().slice(0, 7), entrada: Number(p.entrada), salida: Number(p.salida), unidad: Number(p.unidad) })), modelos: usados.map((u) => u.modelo) };
  });
}
const texto = (p: { entrada: Prisma.Decimal | number; salida: Prisma.Decimal | number; unidad: Prisma.Decimal | number } | null) => p ? `USD ${Number(p.entrada)} / ${Number(p.salida)}${Number(p.unidad) ? ` · ${Number(p.unidad)} por archivo` : ""}` : "";
export async function guardarPrecioIA(auth: AccessClaims, { modelo, desde, ...precio }: PrecioIA) {
  await runWithContext(auth, async (tx) => {
    const id = { modelo, desde: new Date(mover(desde, 0)) }, antes = await tx.precioIA.findUnique({ where: { modelo_desde: id } });
    await tx.precioIA.upsert({ where: { modelo_desde: id }, create: { ...id, ...precio }, update: precio });
    if (texto(antes) !== texto(precio)) await audit(tx, auth.userId, "ajustes.precio_ia", auth.userId, { modelo, cambios: [{ campo: `Desde ${desde}`, antes: texto(antes), despues: texto(precio) }] });
  });
}
export async function borrarPrecioIA(auth: AccessClaims, modelo: string, desde: string) {
  await runWithContext(auth, async (tx) => {
    const { count } = await tx.precioIA.deleteMany({ where: { modelo, desde: new Date(mover(desde, 0)) } });
    if (!count) throw new ApiError("NOT_FOUND", "Ese precio no existe.");
    await audit(tx, auth.userId, "ajustes.precio_ia.borrado", auth.userId, { modelo });
  });
}
