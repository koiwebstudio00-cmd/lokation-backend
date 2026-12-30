import { z } from "zod";
export const valuation = z
  .object({
    operacion: z.enum(["venta", "alquiler"]),
    direccion: z.string().trim().min(3).max(200),
    ciudad: z.string().trim().min(2).max(120),
    superficie: z.number().positive().max(100000000),
    tipo: z.enum([
      "casa",
      "departamento",
      "duplex",
      "local_comercial",
      "oficina",
      "galpon",
      "cochera",
      "terreno",
      "otro"
    ])
  })
  .strict();
export const webInquiry = z
  .object({
    operacion_id: z.string().uuid(),
    motivo: z.enum(["compra", "alquiler", "venta", "tasacion", "administracion", "visita", "otros"]),
    origen: z.enum(["inicio", "ficha", "tasaciones", "servicios"]),
    sucursal: z
      .string()
      .regex(/^[a-z0-9-]{1,48}$/)
      .optional(),
    tasacion: valuation.optional()
  })
  .strict()
  .refine((v) => (v.motivo === "tasacion") === Boolean(v.tasacion));
export type WebInquiry = z.infer<typeof webInquiry>;
