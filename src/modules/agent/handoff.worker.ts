import { latido } from "../../lib/latidos.js";
import { runWithContext } from "../../lib/prisma.js";
import { repartirSinVendedor, procesarVencidos } from "./service.js";

/**
 * Todas las inmobiliarias activas, tengan o no a Martina encendida: los
 * pendientes humanos se siguen atendiendo. El plazo y si se reasigna los elige
 * cada una en Gestión comercial.
 */
export async function processHandoffsOnce(tenantIds?: string[]) {
  const ids = tenantIds ?? (await runWithContext({ rol: "auth" }, (tx) =>
    tx.tenant.findMany({ where: { estado: "activo" }, select: { id: true } }))).map((t) => t.id);
  for (const tenantId of ids) {
    try {
      await repartirSinVendedor(tenantId);
      await procesarVencidos(tenantId);
    } catch {
      console.error("[handoffs] Falló la revisión de la inmobiliaria %s. Se reintentará en la próxima pasada.", tenantId);
    }
  }
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startHandoffWorker() {
  if (timer) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await latido("reparto", () => processHandoffsOnce());
    } catch {
      console.error("[handoffs] No se pudieron leer las inmobiliarias. Se reintentará en la próxima pasada.");
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, 30_000);
  timer.unref();
  void tick();
}

export function stopHandoffWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}
