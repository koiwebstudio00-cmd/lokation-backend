// Las tareas automáticas anotan cada vuelta en `salud`, para ver desde
// superadmin cuándo corrió cada una y si falló.
import { runWithContext } from "./prisma.js";

const MIN = 60_000, HORA = 60 * MIN;
/** Nombre y cada cuánto corre. */
export const PROCESOS = {
  ingreso: ["Entrada de mensajes a Consultas", 5_000], turnos: ["Respuestas de Martina", 5_000], respuestas: ["Envío de respuestas del equipo", 5_000], reparto: ["Reparto de consultas", 30_000],
  seguimientos: ["Seguimientos de Martina", 30_000], plazos: ["Plazos de seguimiento comercial", 30_000], novedades: ["Novedades de propiedades", 5_000], correos_consultas: ["Correos de consultas", 5_000],
  cargos: ["Cargos y ajustes de alquiler", HORA], indices: ["Índices de alquiler", 6 * HORA], contratos: ["Lectura de contratos en PDF", 20_000], papelera: ["Papelera de documentos", MIN], plantillas: ["Revisión de plantillas de WhatsApp", 10 * MIN],
  suscripciones: ["Vencimientos y cambios de plan", HORA], avisos: ["Avisos programados", 30_000], correos: ["Correos de Cubiko", 5_000], push: ["Avisos push", 5_000], uso: ["Inmobiliarias sin uso y limpieza", HORA],
  webhooks: ["Webhooks a otros sistemas", 15_000]
} as const satisfies Record<string, readonly [string, number]>;
export type Proceso = keyof typeof PROCESOS;

export async function anotarSalud(clave: string, ok: boolean, detalle: string | null = null, al = new Date()) {
  const datos = { ok, detalle, al, ...(ok && { okAl: al }) };
  await runWithContext({ rol: "worker" }, (tx) => tx.salud.upsert({ where: { clave }, create: { clave, ...datos }, update: datos }));
}
const anotados = new Map<Proceso, { al: number; ok: boolean }>();
/** Corre una vuelta. Si va bien, anota a lo sumo una vez por minuto. */
export async function latido<T>(proceso: Proceso, tarea: () => Promise<T>): Promise<T> {
  const anotar = async (error?: unknown) => {
    const previo = anotados.get(proceso), ok = error === undefined;
    if (previo?.ok === ok && Date.now() - previo.al < MIN) return;
    anotados.set(proceso, { al: Date.now(), ok });
    // Si la base no responde, la tarea ya lo informó.
    await anotarSalud(proceso, ok, ok ? null : (error instanceof Error ? error.message : String(error)).slice(0, 300)).catch(() => anotados.delete(proceso));
  };
  try { const resultado = await tarea(); await anotar(); return resultado; }
  catch (error) { await anotar(error ?? "Error"); throw error; }
}
