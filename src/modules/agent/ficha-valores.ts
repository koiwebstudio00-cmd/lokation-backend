import type { LeadTemperatura, Prisma } from "@prisma/client";
import type { Tx } from "../../lib/prisma.js";

export type Valores = Record<string, Prisma.JsonValue>;
export const criterios = ["operacion","tipo_propiedad","ciudad","zonas","moneda","presupuesto_min",
  "presupuesto_max","dormitorios_min","requisitos","preferencias"];
export type Edicion = {
  lead_id: string; busqueda_id: string | null; conversation_id: string | null; campo: string;
  accion: "corregir" | "liberar"; valor: Prisma.JsonValue; version: number; actor: string | null;
  actor_id: string; fecha: Date; motivo: string;
};

// Primero elegir la última operación de cada campo. Filtrar las liberaciones
// antes de ordenar resucitaría una corrección anterior.
export async function ediciones(tx: Tx, tenant: string, ids: string[]) {
  if (!ids.length) return [];
  return tx.$queryRaw<Edicion[]>`
    SELECT DISTINCT ON (e.lead_id,e.busqueda_id,e.conversation_id,e.campo)
      e.*,u.nombre AS actor FROM lead_ficha_ediciones e
    LEFT JOIN users u ON u.id=e.actor_id AND u.tenant_id=e.tenant_id
    WHERE e.tenant_id=${tenant}::uuid AND e.lead_id=ANY(${ids}::uuid[])
    ORDER BY e.lead_id,e.busqueda_id,e.conversation_id,e.campo,e.version DESC`;
}

export function ajustes(filas: Edicion[], busqueda: string | null = null): Valores {
  return Object.fromEntries(filas.filter(e => e.accion === "corregir" && e.busqueda_id === busqueda &&
    !e.conversation_id).map(e => [e.campo,e.valor]));
}

export function temperatura(filas: Edicion[], chat?: { id: string; temperatura: LeadTemperatura | null }) {
  if (!chat) return null;
  const ajuste = filas.find(e => e.campo === "temperatura" && e.conversation_id === chat.id && e.accion === "corregir");
  return ajuste ? ajuste.valor as LeadTemperatura | null : chat.temperatura;
}

export function faltantes(datos: Valores) {
  const campos = ["operacion"];
  const operacion = datos.operacion;
  if (operacion && operacion !== "consulta") {
    campos.push("tipo_propiedad");
    if (!("zonas" in datos)) campos.push("ciudad");
    if (operacion === "comprar" || operacion === "alquilar") {
      campos.push("moneda","presupuesto_max");
      if (Array.isArray(datos.tipo_propiedad) && datos.tipo_propiedad.some(t =>
        ["casa","departamento","duplex","quinta"].includes(String(t)))) campos.push("dormitorios_min");
    }
  }
  return campos.filter(c => !(c in datos));
}
