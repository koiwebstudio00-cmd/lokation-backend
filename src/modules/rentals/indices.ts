import { Prisma } from "@prisma/client";
import { z } from "zod";
import { runWithContext, type Tx } from "../../lib/prisma.js";

/**
 * Índices para actualizar alquileres. El ICL lo publica el BCRA por día y con
 * unas dos semanas de adelanto. El IPC lo publica el INDEC a mitad del mes
 * siguiente: datos.gob.ar trae el índice exacto y, mientras se demora, se completa
 * con la variación mensual que informa el BCRA (`provisional`).
 */
const BCRA = "https://api.bcra.gob.ar/estadisticas/v4.0/Monetarias/";
const IPC = "https://apis.datos.gob.ar/series/api/series/?ids=148.3_INIVELNAL_DICI_M_26&limit=1000&format=json";
const HOY = () => new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);

const bcraSchema = z.object({ results: z.array(z.object({ detalle: z.array(z.object({ fecha: z.string().min(10), valor: z.number().positive() })) })) });
// La variación mensual puede ser negativa.
const variacionSchema = z.object({ results: z.array(z.object({ detalle: z.array(z.object({ fecha: z.string().min(10), valor: z.number() })) })) });
const ipcSchema = z.object({ data: z.array(z.tuple([z.string().regex(/^\d{4}-\d{2}-01$/), z.number().positive().nullable()])) });

type Valor = { day: string; value: Prisma.Decimal; provisional: boolean };
export type Pedido = (url: string) => Promise<unknown>;

const pedir: Pedido = async (url) => {
  const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`respondió ${res.status}`);
  return res.json();
};

async function guardar(kind: "ICL" | "IPC", valores: Valor[]) {
  if (!valores.length) return;
  await runWithContext({ rol: "worker" }, (tx) => tx.$executeRaw`
    INSERT INTO rental_indices (kind, day, value, provisional)
    SELECT ${kind}, * FROM unnest(${valores.map((v) => v.day)}::date[], ${valores.map((v) => v.value.toString())}::numeric[], ${valores.map((v) => v.provisional)}::boolean[])
    ON CONFLICT (kind, day) DO UPDATE SET value = excluded.value, provisional = excluded.provisional, updated_at = now()
      WHERE (rental_indices.provisional OR NOT excluded.provisional) AND (rental_indices.value, rental_indices.provisional) IS DISTINCT FROM (excluded.value, excluded.provisional)`);
}

const ultimoDia = (kind: "ICL" | "IPC") => runWithContext({ rol: "worker" }, async (tx) => (await tx.rentalIndex.findFirst({
  where: { kind, provisional: false }, orderBy: { day: "desc" }, select: { day: true } }))?.day.toISOString().slice(0, 10));

async function traerICL(get: Pedido) {
  // La primera vez trae casi ocho años: entran en una sola respuesta (tope de 3.000 días).
  const desde = await ultimoDia("ICL") ?? new Date(Date.parse(HOY()) - 2900 * 86_400_000).toISOString().slice(0, 10);
  const hasta = new Date(Date.parse(HOY()) + 60 * 86_400_000).toISOString().slice(0, 10);
  const { results } = bcraSchema.parse(await get(`${BCRA}40?desde=${desde}&hasta=${hasta}&limit=3000`));
  await guardar("ICL", (results[0]?.detalle ?? []).map((v) => ({ day: v.fecha.slice(0, 10), value: new Prisma.Decimal(v.valor), provisional: false })));
}

async function traerIPC(get: Pedido) {
  let exacto = await ultimoDia("IPC");
  let error: unknown;
  try {
    const { data } = ipcSchema.parse(await get(IPC + (exacto ? `&start_date=${exacto}` : "")));
    const valores = data.flatMap(([day, value]) => value === null ? [] : [{ day, value: new Prisma.Decimal(value), provisional: false }]);
    await guardar("IPC", valores);
    exacto = valores.map((v) => v.day).sort().at(-1) ?? exacto;
  } catch (e) { error = e; }
  if (exacto) {
    const base = await runWithContext({ rol: "worker" }, (tx) => tx.rentalIndex.findUniqueOrThrow({ where: { kind_day: { kind: "IPC", day: new Date(exacto!) } } }));
    const { results } = variacionSchema.parse(await get(`${BCRA}27?desde=${exacto}&hasta=${HOY()}&limit=100`));
    const porMes = new Map((results[0]?.detalle ?? []).map((v) => [v.fecha.slice(0, 7), v.valor]));
    const nuevos: Valor[] = [];
    let valor = base.value, mes = sumarMeses(base.day, 1);
    for (let v = porMes.get(clave(mes)); v !== undefined; v = porMes.get(clave(mes))) {
      valor = valor.mul(new Prisma.Decimal(1).plus(new Prisma.Decimal(v).div(100)));
      nuevos.push({ day: mes.toISOString().slice(0, 10), value: valor.toDecimalPlaces(6), provisional: true });
      mes = sumarMeses(mes, 1);
    }
    await guardar("IPC", nuevos);
  }
  if (error) throw error;
}

/** Actualiza los índices. Devuelve los que no se pudieron traer: se reintenta en la próxima vuelta. */
export async function actualizarIndices(get: Pedido = pedir) {
  const fallas: string[] = [];
  for (const [kind, traer] of [["ICL", traerICL], ["IPC", traerIPC]] as const) {
    try { await traer(get); } catch (error) {
      const causa = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code ?? error.message : "";
      fallas.push(`${kind} (${String(causa).slice(0, 120)})`);
    }
  }
  return fallas;
}

/* ── Cálculo ────────────────────────────────────────────────────────── */

export function sumarMeses(d: Date, n: number) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)); }
const clave = (d: Date) => d.toISOString().slice(0, 7);
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const nombreMes = (d: Date) => `${MESES[d.getUTCMonth()]} de ${d.getUTCFullYear()}`;
const fecha = (d: Date) => d.toISOString().slice(0, 10).split("-").reverse().join("/");
const numero = (v: Prisma.Decimal) => v.toDecimalPlaces(2).toNumber().toLocaleString("es-AR", { minimumFractionDigits: 2 });

export type Indices = Map<string, { value: Prisma.Decimal; provisional: boolean }>;
/** Solo los valores del día 1: alcanza para meses completos. */
export async function leerIndices(tx: Tx): Promise<Indices> {
  const filas = await tx.$queryRaw<{ kind: string; day: Date; value: Prisma.Decimal; provisional: boolean }[]>`
    SELECT kind, day, value, provisional FROM rental_indices WHERE extract(day FROM day) = 1`;
  return new Map(filas.map((f) => [`${f.kind}:${clave(f.day)}`, { value: new Prisma.Decimal(f.value), provisional: f.provisional }]));
}

export type Propuesta = {
  id: "fijo" | "icl" | "ipc" | "ipc_mes_anterior";
  amount: string; percent: string; label: string; detail: string; provisional: boolean;
};
export type Regla = { method: string; frequency: number | null; fixedPercent: Prisma.Decimal | string | null };

/**
 * Importe que corresponde desde `mes`, tomando la variación de los últimos
 * `frequency` meses. Con IPC hay dos criterios de uso: el último índice publicado
 * al empezar el mes (se conoce a tiempo) o el del mes anterior (sale a mitad de mes).
 */
export function proponer(rent: Prisma.Decimal, regla: Regla, mes: Date, indices: Indices): { proposals: Propuesta[]; waiting: string | null } {
  const n = regla.frequency ?? 0;
  const proposals: Propuesta[] = [];
  const sumar = (id: Propuesta["id"], factor: Prisma.Decimal, label: string, detail: string, provisional = false) => proposals.push({ id, label, detail, provisional,
    amount: rent.mul(factor).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2), percent: factor.minus(1).mul(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2) });
  const entre = (kind: string, desde: Date, hasta: Date) => {
    const a = indices.get(`${kind}:${clave(desde)}`), b = indices.get(`${kind}:${clave(hasta)}`);
    return a && b ? { a, b, factor: b.value.div(a.value), provisional: a.provisional || b.provisional } : null;
  };
  if (regla.method === "fijo" && regla.fixedPercent !== null) {
    const p = new Prisma.Decimal(regla.fixedPercent);
    sumar("fijo", new Prisma.Decimal(1).plus(p.div(100)), "Porcentaje fijo", "Aumento pactado en el contrato");
  }
  if (regla.method === "ICL" && n) {
    const r = entre("ICL", sumarMeses(mes, -n), mes);
    if (r) sumar("icl", r.factor, "ICL", `${numero(r.b.value)} al ${fecha(mes)} sobre ${numero(r.a.value)} al ${fecha(sumarMeses(mes, -n))}`);
    else return { proposals, waiting: `El BCRA publica el ICL del ${fecha(mes)} alrededor del 16 del mes anterior.` };
  }
  if (regla.method === "IPC" && n) {
    const tramo = (hasta: Date) => n === 1 ? nombreMes(hasta) : `${MESES[sumarMeses(hasta, 1 - n).getUTCMonth()]} a ${nombreMes(hasta)}`;
    for (const [id, atras, label] of [["ipc", 2, "Último IPC publicado al empezar el mes"], ["ipc_mes_anterior", 1, "IPC hasta el mes anterior"]] as const) {
      const hasta = sumarMeses(mes, -atras), r = entre("IPC", sumarMeses(hasta, -n), hasta);
      if (r) sumar(id, r.factor, label, `IPC de ${tramo(hasta)}`, r.provisional);
    }
    if (!proposals.length) return { proposals, waiting: `Falta que el INDEC publique el IPC de ${nombreMes(sumarMeses(mes, -2))}.` };
  }
  return { proposals, waiting: null };
}
