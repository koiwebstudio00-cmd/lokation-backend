import { config } from "../../config.js";
import { repartirSinVendedor, procesarVencidos } from "./service.js";

export async function processHandoffsOnce(tenantIds = config.HANDOFF_WORKER_TENANT_IDS) {
  for (const tenantId of tenantIds) {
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
  if (timer || !config.HANDOFF_WORKER_TENANT_IDS.length) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await processHandoffsOnce();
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
