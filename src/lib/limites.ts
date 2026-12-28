// Límites del plan y consumo de IA. El límite vigente es el del plan con las
// excepciones de la inmobiliaria encima. `null` significa sin límite.
import { z } from "zod";
import { ApiError } from "./errors.js";
import { runWithContext, type Tx } from "./prisma.js";

const tope = z.number().int().min(0).max(1_000_000).nullable();
export const limitesSchema = z.object({ propiedades: tope, usuarios: tope, canales: tope, mensajes_ia: tope, seguimientos: tope, contratos_ia: tope }).partial().strict();
export type Limites = z.infer<typeof limitesSchema>;

/** Corta con 422 si ya se ocupó todo lo que incluye el plan. */
export async function exigirLugar(tx: Tx, clave: "usuarios" | "canales", ocupados: number) {
  const [{ limite }] = await tx.$queryRaw<[{ limite: number | null }]>`SELECT limite_propio(${clave}) AS limite`;
  if (limite === null || ocupados < limite) return;
  const nombre = clave === "usuarios" ? (limite === 1 ? "usuario" : "usuarios") : limite === 1 ? "canal conectado" : "canales conectados";
  throw new ApiError("LIMIT_EXCEEDED", `Tu plan incluye ${limite} ${nombre}. Para sumar otro, pedí que amplíen el límite.`);
}

/** Lo que queda este mes. Dos chats a la vez pueden pasarse por un mensaje: es un cupo, no un saldo. */
export async function cupoRestante(tenantId: string, clave: "mensajes_ia" | "seguimientos" | "contratos_ia") {
  const [{ resto }] = await runWithContext({ rol: "worker", tenantId }, (tx) =>
    tx.$queryRaw<[{ resto: number | null }]>`SELECT cupo_restante(${clave}) AS resto`);
  return resto ?? Infinity;
}

const usoSchema = z.object({ uso: z.array(z.object({ modelo: z.string().min(1).max(120), entrada: z.number().nonnegative(), salida: z.number().nonnegative() })).max(10) });

/** Suma los tokens que informa agent-ia. Un fallo acá nunca corta la atención. */
export async function registrarConsumoIA(tenantId: string, concepto: "respuesta" | "adjunto" | "prueba" | "contrato", respuesta: unknown) {
  const leido = usoSchema.safeParse(respuesta);
  if (!leido.success || !leido.data.uso.length) return;
  await runWithContext({ rol: "worker", tenantId }, async (tx) => {
    for (const { modelo, entrada, salida } of leido.data.uso) {
      await tx.$executeRaw`SELECT consumo_ia(${concepto}, ${modelo}, ${Math.round(entrada)}::bigint, ${Math.round(salida)}::bigint)`;
    }
  }).catch(() => console.error("[consumo] No se pudo registrar el consumo de IA."));
}
