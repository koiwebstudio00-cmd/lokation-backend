import { runWithContext, type RlsContext, type Tx } from "../../lib/prisma.js";

export function runWithRentalContext<T>(context: RlsContext, operation: (tx: Tx) => Promise<T>) {
  return runWithContext(context, async (tx) => {
    if (context.rol === "agente") {
      await tx.$executeRaw`SELECT set_config('app.rental_management', 'on', true)`;
    }
    return operation(tx);
  });
}
