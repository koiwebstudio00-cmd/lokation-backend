import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { TIPOS_FILTRO } from "../../lib/property-opciones.js";
import { lock } from "./followup.repo.js";
import { resumenSchema, type Resumen } from "./resumen.js";

import { reaccionSchema, registrarReacciones } from "./reacciones.js";

const campos = ["nombre", "operacion", "tipo_propiedad", "ciudad", "zonas", "dormitorios_min",
  "presupuesto_min", "presupuesto_max", "moneda", "forma_de_pago", "urgencia",
  "requisitos", "propiedades_interes", "estado_conversacion", "proximo_paso_sugerido"] as const;
const texto = z.string().trim().min(1).max(300);
const lista = z.array(texto).min(1).max(10);
const validadores = {
  nombre: texto.max(200), operacion: z.enum(["comprar", "alquilar", "vender", "tasar", "consulta"]),
  tipo_propiedad: z.array(z.enum(TIPOS_FILTRO)).min(1).max(5), ciudad: texto.max(120),
  zonas: z.array(texto.max(120)).min(1).max(10), dormitorios_min: z.number().int().min(0).max(20),
  presupuesto_min: z.number().nonnegative().max(999999999999.99),
  presupuesto_max: z.number().nonnegative().max(999999999999.99), moneda: z.enum(["ARS", "USD"]),
  forma_de_pago: texto, urgencia: texto, requisitos: lista, propiedades_interes: lista,
  estado_conversacion: texto, proximo_paso_sugerido: texto
};
const cambio = z.object({
  mensaje_proveedor_id: z.string().trim().min(1).max(512),
  cita: z.string().trim().min(1).max(500), campo: z.enum(campos),
  valor: z.union([texto, z.number(), lista, z.null()])
}).strict().superRefine((v, ctx) => {
  if (v.valor !== null && !validadores[v.campo].safeParse(v.valor).success) {
    ctx.addIssue({ code: "custom", path: ["valor"], message: "Valor inválido para este campo." });
  }
});
export const fichaSchema = z.object({
  turn_id: z.string().regex(/^[a-f0-9]{64}$/),
  cambios: z.array(cambio).max(40),
  reacciones: z.array(reaccionSchema).max(12).optional()
}).strict();

export async function fichaVigente(tx: Tx, tenantId: string, leadId: string) {
  // El orden es el del mensaje de origen, aun si dos turnos terminan al revés.
  const filas = await tx.$queryRaw<{ campo: string; valor: Prisma.JsonValue }[]>`
    SELECT DISTINCT ON (campo) campo, valor FROM lead_ficha_cambios
    WHERE tenant_id = ${tenantId}::uuid AND lead_id = ${leadId}::uuid
    ORDER BY campo, mensaje_id DESC
  `;
  return Object.fromEntries(filas.map(fila => [fila.campo, fila.valor]));
}

/** Completa el resumen anterior con los datos confirmados y sus retiros explícitos. */
export function resumenConFicha(anterior: unknown, ficha: Record<string, Prisma.JsonValue>): Resumen {
  const resultado = resumenSchema.safeParse(anterior);
  const previo = resultado.success ? resultado.data : {};
  const perfil = { ...previo.perfil };
  const resumen = { ...previo, perfil };
  for (const [campo, valor] of Object.entries(ficha)) {
    if (["tipo_propiedad", "ciudad", "zonas", "dormitorios_min", "presupuesto_min", "presupuesto_max", "moneda"].includes(campo)) {
      Object.assign(perfil, { [campo]: valor });
    } else if (campo === "requisitos") {
      Object.assign(resumen, { requisitos_busqueda: valor });
    } else {
      Object.assign(resumen, { [campo]: valor });
    }
  }
  if ("presupuesto_min" in ficha || "presupuesto_max" in ficha || "moneda" in ficha) {
    const limites = [perfil.presupuesto_min != null && `desde ${perfil.presupuesto_min}`,
      perfil.presupuesto_max != null && `hasta ${perfil.presupuesto_max}`].filter(Boolean);
    resumen.presupuesto = limites.length ? [...limites, perfil.moneda].filter(Boolean).join(" ") : undefined;
  }
  return resumenSchema.parse(resumen);
}

export async function registrarFicha(tenantId: string, conversationId: string, input: z.infer<typeof fichaSchema>) {
  return runWithContext({ rol: "agent", tenantId }, async tx => {
    if (!await lock(tx, conversationId)) throw new ApiError("NOT_FOUND", "La conversación no existe.");
    const conv = await tx.conversation.findFirstOrThrow({ where: { id: conversationId, tenantId },
      select: { leadId: true, estado: true, tenant: { select: { agentEnabled: true, estado: true } } } });
    if (conv.estado !== "bot" || !conv.tenant.agentEnabled || conv.tenant.estado !== "activo") {
      throw new ApiError("CONFLICT", "Martina ya no atiende esta conversación.");
    }
    const reacciones = input.reacciones ?? [];
    const fuentes = [...input.cambios, ...reacciones].map(c => c.mensaje_proveedor_id);
    const mensajes = await tx.conversationMessage.findMany({
      where: { tenantId, conversationId, rol: "lead",
        providerMessageId: { in: fuentes },
        OR: [{ turnoCrm: input.turn_id }, { meta: { path: ["turn_id"], equals: input.turn_id } }] },
      select: { id: true, providerMessageId: true, contenido: true }
    });
    const evidencias = new Map(mensajes.map(m => [m.providerMessageId, m]));
    const claves = new Set<string>();
    const filas = input.cambios.map(c => {
      const mensaje = evidencias.get(c.mensaje_proveedor_id);
      if (!mensaje || !mensaje.contenido.includes(c.cita)) {
        throw new ApiError("VALIDATION_ERROR", "La cita debe pertenecer a un mensaje del lead en este turno.");
      }
      const clave = `${mensaje.id}:${c.campo}`;
      if (claves.has(clave)) throw new ApiError("VALIDATION_ERROR", "El campo está repetido para el mismo mensaje.");
      claves.add(clave);
      return { tenantId, leadId: conv.leadId, mensajeId: mensaje.id, campo: c.campo,
        cita: c.cita, valor: c.valor ?? Prisma.JsonNull };
    });
    if (filas.length) await tx.leadFichaCambio.createMany({ data: filas, skipDuplicates: true });
    const aclarar = await registrarReacciones(tx, { tenantId, leadId: conv.leadId, conversacionId: conversationId }, reacciones, evidencias);
    return { ficha: await fichaVigente(tx, tenantId, conv.leadId), aclarar_referencias: aclarar };
  });
}
