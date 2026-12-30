// Funciones que incluye cada plan. La base calcula las activas de cada
// inmobiliaria (`tenants.funciones_activas`); acá se cortan las rutas.
import { z } from "zod";
import { ApiError } from "./errors.js";

export const FUNCIONES = { martina: "Martina", alquileres: "Alquileres", web: "Página web", plantillas: "Plantillas de WhatsApp" } as const;
export type Funcion = keyof typeof FUNCIONES;
export type Funciones = Partial<Record<Funcion, boolean>>;
export const funcionesSchema = z.object({ martina: z.boolean(), alquileres: z.boolean(), web: z.boolean(), plantillas: z.boolean() }).partial().strict();

/** Antes y después de cada función, para la actividad. */
export function cambiosDeFunciones(antes: Funciones, despues: Funciones, ausente?: string) {
  const texto = (f: Funciones, clave: Funcion) => (f[clave] ?? (ausente ? null : clave !== "martina")) === null ? ausente! : (f[clave] ?? clave !== "martina") ? "Incluida" : "No incluida";
  return Object.fromEntries((Object.keys(FUNCIONES) as Funcion[]).map((k) => [FUNCIONES[k], [texto(antes, k), texto(despues, k)] as [string, string]]));
}

export const tieneFuncion = (funcion: Funcion, activas: string[]) => activas.includes(funcion);
export function exigirFuncion(funcion: Funcion, activas: string[]) {
  if (!tieneFuncion(funcion, activas)) throw new ApiError("FORBIDDEN", `Tu plan no incluye ${FUNCIONES[funcion]}. Podés pedir un cambio desde Mi cuenta.`);
}
// Personas, documentos y archivos quedan abiertos: también se usan fuera de Alquileres.
const RUTAS: [Funcion, RegExp][] = [
  ["alquileres", /^\/(?:rental-(?:contracts|charges|payments|payment-batches|payment-attachments|received|settlements|adjustments|imports|inquiries|requests|summary|matches|activity|properties)|maintenance-requests)(?:\/|$)/],
  ["plantillas", /^\/whatsapp-templates(?:\/|$)/]
];
export function exigirFuncionDeRuta(ruta: string, activas: string[]) {
  for (const [funcion, patron] of RUTAS) if (patron.test(ruta)) exigirFuncion(funcion, activas);
}
