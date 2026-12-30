import { performance } from "node:perf_hooks";
import { ApiError } from "../../lib/errors.js";

// Medir tras el commit o el rollback. No serializar auth, input ni el error.
export async function medirOperacion<T>(tenant:string, accion:"movimiento"|"cierre",
  ejecutar:(repetida:()=>void)=>Promise<T>) {
  const inicio=performance.now();
  let resultado="confirmada";
  try {
    return await ejecutar(()=>{ resultado="repetida"; });
  } catch(error) {
    resultado=error instanceof ApiError ? (error.status===409 ? "conflicto" : "rechazada") : "error";
    throw error;
  } finally {
    console.info(JSON.stringify({evento:"crm.operacion", tenant, accion, resultado,
      duracion_ms:Math.round(performance.now()-inicio)}));
  }
}
