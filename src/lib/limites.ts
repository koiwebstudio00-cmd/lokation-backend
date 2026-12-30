// Límites del plan y consumo de IA. El límite vigente es el del plan con las
// excepciones de la inmobiliaria encima. `null` significa sin límite.
import { z } from "zod";
import { ApiError } from "./errors.js";
import { runWithContext, type Tx } from "./prisma.js";

const tope = z.number().int().min(0).max(1_000_000).nullable();
export const limitesSchema = z.object({ propiedades: tope, usuarios: tope, canales: tope, mensajes_ia: tope, seguimientos: tope, seguimientos_plantilla: tope, contratos_ia: tope, espacio_mb: tope }).partial().strict();
export type Limites = z.infer<typeof limitesSchema>;

export const NOMBRES_LIMITES: Record<keyof Limites, string> = { propiedades: "Propiedades", usuarios: "Usuarios", canales: "Canales", mensajes_ia: "Mensajes de Martina",
  seguimientos: "Seguimientos", seguimientos_plantilla: "Seguimientos con plantilla", contratos_ia: "Lecturas de contratos", espacio_mb: "Espacio para archivos (MB)" };
/** Antes y después de cada límite, para la actividad. */
export function cambiosDeLimites(antes: Limites, despues: Limites, ausente = "Sin límite") {
  const texto = (l: Limites, clave: keyof Limites) => l[clave] === undefined ? ausente : l[clave] === null ? "Sin límite" : String(l[clave]);
  return Object.fromEntries((Object.keys(NOMBRES_LIMITES) as (keyof Limites)[]).map((k) => [NOMBRES_LIMITES[k], [texto(antes, k), texto(despues, k)] as [string, string]]));
}

/** Corta con 422 si ya se ocupó todo lo que incluye el plan. */
export async function exigirLugar(tx: Tx, clave: "usuarios" | "canales", ocupados: number) {
  const [{ limite }] = await tx.$queryRaw<[{ limite: number | null }]>`SELECT limite_propio(${clave}) AS limite`;
  if (limite === null || ocupados < limite) return;
  const nombre = clave === "usuarios" ? (limite === 1 ? "usuario" : "usuarios") : limite === 1 ? "canal conectado" : "canales conectados";
  throw new ApiError("LIMIT_EXCEEDED", `Tu plan incluye ${limite} ${nombre}. Para sumar otro, pedí que amplíen el límite.`);
}

/** Saldo informativo. La reserva se verifica de nuevo antes del envío. */
export async function cupoRestante(tenantId: string, clave: "mensajes_ia" | "seguimientos" | "seguimientos_plantilla" | "contratos_ia") {
  const [{ resto }] = await runWithContext({ rol: "worker", tenantId }, (tx) =>
    tx.$queryRaw<[{ resto: number | null }]>`SELECT cupo_restante(
      CASE WHEN ${clave}='seguimientos_plantilla' THEN clave_seguimiento_plantilla() ELSE ${clave} END
    ) AS resto`);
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
