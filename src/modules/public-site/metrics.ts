import { config } from "../../config.js";
import { runWithContext } from "../../lib/prisma.js";
import { z } from "zod";
export const browserEvent = z.enum(["whatsapp", "ficha", "sin_resultados", "error"]);
type Event = z.infer<typeof browserEvent> | "formulario" | "chat" | "derivacion";
export async function countEvent(id: string, event: Event) {
  if (config.NODE_ENV !== "production") return;
  try {
    await runWithContext(
      { rol: "auth", tenantId: id },
      (tx) => tx.$executeRaw`INSERT INTO site_metrics(tenant_id,event)
      SELECT id,${event} FROM tenants WHERE id=${id}::uuid AND site_published AND estado='activo' AND slug NOT LIKE 'demo-%' AND slug NOT LIKE '%-demo'
      ON CONFLICT(tenant_id,day,event) DO UPDATE SET total=site_metrics.total+1`
    );
  } catch {
    console.warn("No se pudo registrar la métrica web", event);
  }
}
