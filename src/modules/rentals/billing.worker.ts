import { config } from "../../config.js";
import { Prisma } from "@prisma/client";
import { latido } from "../../lib/latidos.js";
import { runWithContext } from "../../lib/prisma.js";
import { actualizarIndices, leerIndices, proponer, sumarMeses } from "./indices.js";

export function rentalDay(momento = Date.now()) {
  return new Date(momento + config.TZ_OFFSET_HORAS * 3600000)
    .toISOString()
    .slice(0, 10);
}
/** Emite el alquiler del mes de cada contrato vigente. Los que esperan un ajuste quedan afuera. */
export async function issueRentalCharges(day = rentalDay()) {
  const [row] = await runWithContext(
    { rol: "worker" },
    (tx) =>
      tx.$queryRaw<
        { count: number }[]
      >`SELECT rental_period_charges(${day}::date) AS count`,
  );
  return row!.count;
}
/** Avisa una sola vez por contrato y mes, cuando el importe ya se puede confirmar. */
export async function notifyAdjustments(day = rentalDay()) {
  const hasta = sumarMeses(new Date(`${day.slice(0, 7)}-01T00:00:00Z`), 1);
  return runWithContext({ rol: "worker" }, async (tx) => {
    const due = await tx.$queryRaw<{ contract_id: string; period: Date; method: string; frequency: number; fixed: Prisma.Decimal | null; rent: Prisma.Decimal }[]>`
      SELECT * FROM rental_adjustments_due(${hasta.toISOString().slice(0, 10)}::date)`;
    if (!due.length) return 0;
    const indices = await leerIndices(tx);
    // Con un acuerdo manual no hay índice que esperar: se avisa cuando falta un mes.
    const listos = due.filter((d) => !proponer(new Prisma.Decimal(d.rent), { method: d.method, frequency: d.frequency, fixedPercent: d.fixed }, d.period, indices).waiting);
    if (!listos.length) return 0;
    const [row] = await tx.$queryRaw<[{ count: number }]>`
      SELECT rental_notify_adjustments(${listos.map((l) => l.contract_id)}::uuid[], ${listos.map((l) => l.period.toISOString().slice(0, 10))}::date[]) AS count`;
    return row.count;
  });
}

const HORA = 3_600_000;
export function startRentalBillingWorker() {
  let running = false, indicesAl = 0;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (Date.now() - indicesAl > 6 * HORA) {
        await latido("indices", async () => {
          const fallas = await actualizarIndices();
          if (fallas.length) throw new Error("No se pudieron actualizar los índices: " + fallas.join(", "));
          indicesAl = Date.now();
        }).catch((error: Error) => console.error("[alquileres]", error.message));
      }
      await latido("cargos", async () => { await issueRentalCharges(); await notifyAdjustments(); });
    } catch (error) {
      console.error("[alquileres] No se pudieron emitir los cargos", error);
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), HORA).unref();
  void tick();
}
