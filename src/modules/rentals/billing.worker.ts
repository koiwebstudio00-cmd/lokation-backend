import { config } from "../../config.js";
import { runWithContext } from "../../lib/prisma.js";

export function rentalDay() {
  return new Date(Date.now() + config.TZ_OFFSET_HORAS * 3600000)
    .toISOString()
    .slice(0, 10);
}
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
export function startRentalBillingWorker() {
  if (!config.RENTAL_CHARGES_WORKER) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await issueRentalCharges();
    } catch (error) {
      console.error("[alquileres] No se pudieron emitir los cargos", error);
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), 3600000).unref();
  void tick();
}
