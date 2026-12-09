import { z } from "zod";
import type { Tx } from "../../lib/prisma.js";
import { baseSitio, slugDelEnlace } from "./propiedades-compartidas.js";
import { findTenantSitio } from "./repo.js";
import { ApiError } from "../../lib/errors.js";

export const reaccionSchema = z.object({
  tipo: z.enum(["consulta", "interes", "descarte", "solicitud_visita", "reconsideracion"]),
  mensaje_proveedor_id: z.string().trim().min(1).max(512),
  cita: z.string().trim().min(1).max(500),
  referencia: z.string().trim().min(1).max(500).nullable(),
  motivo: z.string().trim().min(1).max(300).nullable()
}).strict().superRefine((r, ctx) => {
  for (const campo of ["referencia", "motivo"] as const) {
    const texto = r[campo];
    if (texto && !r.cita.includes(texto)) ctx.addIssue({ code: "custom", path: [campo],
      message: "Copiá un fragmento literal de la cita." });
  }
});

const etiquetas: Record<string, string> = {
  consulta: "Consultó", interes: "Mostró interés", descarte: "Descartó",
  solicitud_visita: "Pidió visitar", reconsideracion: "Volvió a considerar"
};

export function resumenDeReacciones(reacciones: { tipo: string; titulo: string; cita: string }[]) {
  if (!reacciones.length) return null;
  const lineas = reacciones.map(r => `• ${etiquetas[r.tipo]} · ${r.titulo} · “${r.cita}”`);
  return ["Últimas reacciones del lead (más recientes primero)", ...lineas].join("\n");
}

const ordinales: Record<string, number> = {
  primer: 1, primero: 1, primera: 1, segundo: 2, segunda: 2, tercer: 3, tercero: 3,
  tercera: 3, cuarto: 4, cuarta: 4, quinto: 5, quinta: 5
};

type Hilo = { tenantId: string; leadId: string; conversacionId: string };
type Mensaje = { id: bigint; contenido: string; meta?:unknown };

async function identificarOferta(tx: Tx, hilo: Hilo, entrada: bigint, referencia: string | null, citaProveedor?:string) {
  const where = { tenantId: hilo.tenantId, leadId: hilo.leadId, mensajeId: { lt: entrada },
    mensaje: { conversationId: hilo.conversacionId, ...(citaProveedor && {providerMessageId:citaProveedor}) } };
  const select = { mensajeId: true, propiedadId: true };
  const termino = referencia?.toLocaleLowerCase("es").trim() ?? "";
  const ordinal = /^(?:(?:el|la|opción|opcion) )?(primer[oa]?|segund[oa]|tercer[oa]?|cuart[oa]|quint[oa]|[1-5])(?: opción| opcion)?$/.exec(termino);
  if (ordinal) {
    const ultimo = await tx.leadPropiedadCompartida.findFirst({ where, orderBy: { mensajeId: "desc" }, select });
    if (!ultimo) return null;
    const opciones = await tx.leadPropiedadCompartida.findMany({ where: { ...where, mensajeId: ultimo.mensajeId },
      select: { ...select, orden: true } });
    const indice = ordinales[ordinal[1]!] ?? Number(ordinal[1]);
    // Una lista en varios mensajes o un envío histórico sin orden requieren aclaración.
    return opciones.length > 1 ? opciones.find(o => o.orden === indice) ?? null : null;
  }
  let slug = termino;
  if (referencia && /^https?:\/\//i.test(referencia)) {
    const base = baseSitio(await findTenantSitio(tx, hilo.tenantId));
    const propio = URL.canParse(base) && slugDelEnlace(referencia, new URL(base));
    if (!propio) return null;
    slug = propio;
  }
  // Sin referencia explícita, sólo una propiedad distinta en toda la conversación es inequívoca.
  const opciones = await tx.leadPropiedadCompartida.findMany({
    where: { ...where, ...(referencia && { OR: [
      { titulo: { equals: referencia, mode: "insensitive" as const } }, { slug }
    ] }) },
    distinct: ["propiedadId"], orderBy: { mensajeId: "desc" }, take: 2, select
  });
  return opciones.length === 1 ? opciones[0]! : null;
}

export async function registrarReacciones(tx: Tx, hilo: Hilo, reacciones: z.infer<typeof reaccionSchema>[],
  evidencias: Map<string | null, Mensaje>) {
  const aclarar: string[] = [];
  const filas = [];
  const decisiones = new Map<string, string>();
  for (const reaccion of reacciones) {
    const entrada = evidencias.get(reaccion.mensaje_proveedor_id);
    if (!entrada || !entrada.contenido.includes(reaccion.cita)) {
      throw new ApiError("VALIDATION_ERROR", "La reacción requiere una cita del lead en este turno.");
    }
    const citado=(entrada.meta as {cita_proveedor_id?:string}|null)?.cita_proveedor_id;
    const oferta = await identificarOferta(tx, hilo, entrada.id, reaccion.referencia, citado);
    if (!oferta) {
      aclarar.push(reaccion.cita);
      continue;
    }
    if (reaccion.tipo === "descarte" || reaccion.tipo === "reconsideracion") {
      const clave = `${entrada.id}:${oferta.propiedadId}`;
      if (decisiones.has(clave) && decisiones.get(clave) !== reaccion.tipo)
        throw new ApiError("VALIDATION_ERROR", "Indicá la decisión final de ese mensaje sobre la propiedad.");
      decisiones.set(clave, reaccion.tipo);
    }
    filas.push({ ...hilo, mensajeId: entrada.id, envioId: oferta.mensajeId, propiedadId: oferta.propiedadId,
      tipo: reaccion.tipo, cita: reaccion.cita, motivo: reaccion.motivo });
  }
  if (filas.length) await tx.leadPropiedadReaccion.createMany({ data: filas, skipDuplicates: true });
  return [...new Set(aclarar)];
}

export async function reaccionesDelLead(tx: Tx, tenantId: string, leadId: string, limite: number,
  { cursor, conversacionId }: { cursor?: string; conversacionId?: string } = {}) {
  const filas = await tx.leadPropiedadReaccion.findMany({
    where: { tenantId, leadId, conversacionId }, orderBy: [{ mensajeId: "desc" }, { id: "desc" }],
    ...(cursor && { cursor: { id: BigInt(cursor) }, skip: 1 }), take: limite + 1,
    select: { id: true, mensajeId: true, envioId: true, propiedadId: true, conversacionId: true,
      tipo: true, cita: true, motivo: true, mensaje: { select: { createdAt: true } },
      oferta: { select: { titulo: true } } }
  });
  const data = filas.slice(0, limite).map(r => ({ id: String(r.id), propiedad_id: r.propiedadId,
    titulo: r.oferta.titulo, conversacion_id: r.conversacionId, mensaje_id: String(r.mensajeId),
    envio_id: String(r.envioId), tipo: r.tipo, cita: r.cita, motivo: r.motivo, fecha: r.mensaje.createdAt }));
  return { data, siguiente: filas.length > limite ? data.at(-1)!.id : null };
}
