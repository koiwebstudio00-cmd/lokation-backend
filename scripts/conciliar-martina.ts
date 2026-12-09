import { parseArgs } from "node:util";
import { z } from "zod";
import { conciliarEnvio } from "../src/modules/agent/conciliacion.js";
const { values } = parseArgs({
  options: {
    tenant: { type: "string" },
    chat: { type: "string" },
    intento: { type: "string" },
    confirmar: { type: "string" },
  },
});
const opciones = z
  .object({
    tenant: z.string().uuid(),
    chat: z.string().uuid(),
    intento: z.union([z.string().uuid(), z.string().regex(/^\d{1,19}$/)]),
    confirmar: z.string().min(1).max(512).optional(),
  })
  .parse(values);
console.log(JSON.stringify(await conciliarEnvio(opciones), null, 2));
