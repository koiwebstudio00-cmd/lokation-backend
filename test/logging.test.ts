import { ApiError } from "../src/lib/errors.js";
import { medirOperacion } from "../src/modules/crm/telemetria.js";
import { describe, expect, it, vi } from "vitest";
import { shouldSkipLog } from "../src/middleware/logging.js";

describe("filtro del log de requests", () => {
  it("mide conflictos y repeticiones sin exponer la causa ni el resultado privado",async()=>{
    const salida=vi.spyOn(console,"info").mockImplementation(()=>{});
    try {
      const privado="contenido privado";
      const conflicto=new ApiError("CONFLICT",privado);
      await expect(medirOperacion("tenant","cierre",async()=>{throw conflicto;})).rejects.toBe(conflicto);
      await medirOperacion("tenant","movimiento",async repetida=>{repetida();return privado;});
      expect(JSON.stringify(salida.mock.calls)).not.toContain(privado);
      expect(salida.mock.calls.map(([linea])=>JSON.parse(linea))).toMatchObject([
        {accion:"cierre",resultado:"conflicto",duracion_ms:expect.any(Number)},
        {accion:"movimiento",resultado:"repetida",duracion_ms:expect.any(Number)}
      ]);
    } finally { salida.mockRestore(); }
  });
  it("saltea el health check, con y sin query string", () => {
    expect(shouldSkipLog("/v1/health")).toBe(true);
    expect(shouldSkipLog("/v1/health?deep=1")).toBe(true);
  });

  it("loguea el resto de las rutas", () => {
    expect(shouldSkipLog("/v1/properties")).toBe(false);
    expect(shouldSkipLog("/v1/properties?operacion=venta")).toBe(false);
    expect(shouldSkipLog("/v1/export/site")).toBe(false);
    // Prefijo parecido pero ruta distinta: no se saltea.
    expect(shouldSkipLog("/v1/healthz")).toBe(false);
  });
});
