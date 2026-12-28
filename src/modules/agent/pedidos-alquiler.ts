// Pedidos de inquilinos y propietarios que llegan por el chat de Martina.
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import * as followups from "./followup.repo.js";

const TIPOS = ["consulta", "reclamo", "reparacion", "otro"] as const;
type Tipo = (typeof TIPOS)[number];

export const pedidoSchema = z.object({
  turn_id: z.string().regex(/^[0-9a-f]{64}$/),
  tipo: z.enum(TIPOS),
  titulo: z.string().trim().min(3).max(100),
  detalle: z.string().trim().min(3).max(2000),
  contrato_id: z.string().uuid().optional(),
  // Lo que dice quien escribe desde un teléfono que no está en Personas.
  nombre: z.string().trim().min(2).max(120).optional(),
  direccion: z.string().trim().min(3).max(200).optional()
}).strict();
export type Pedido = z.infer<typeof pedidoSchema>;

/** Consultas en media; reclamos y reparaciones, en la prioridad más alta de Tareas. */
export const PRIORIDAD: Record<Tipo, "normal" | "alta"> = {
  consulta: "normal", otro: "normal", reclamo: "alta", reparacion: "alta"
};
const ETIQUETA: Record<Tipo, string> = {
  consulta: "Consulta", reclamo: "Reclamo", reparacion: "Reparación", otro: "Pedido"
};

interface Contacto {
  nombre: string;
  rol: "inquilino" | "propietario";
  contrato_id: string;
  propiedad: string;
  direccion: string | null;
  estado: string;
}

function contactosDelChat(tx: Tx, chat: string) {
  return tx.$queryRaw<Contacto[]>`SELECT nombre, rol, contrato_id, propiedad, direccion, estado
    FROM martina_contactos_alquiler(${chat}::uuid)`;
}
function pedidosDelChat(tx: Tx, chat: string) {
  return tx.$queryRaw<{ operacion: string; tipo: Tipo; titulo: string; estado: string; fecha: Date }[]>`
    SELECT * FROM martina_pedidos_del_chat(${chat}::uuid)`;
}

/** Qué sabe Martina de quien escribe. Nunca incluye importes, deudas ni datos de la otra parte. */
export async function contextoAlquileres(tx: Tx, chat: string) {
  const [contactos, pedidos] = await Promise.all([contactosDelChat(tx, chat), pedidosDelChat(tx, chat)]);
  return { contactos, pedidos: pedidos.map(({ tipo, titulo, estado, fecha }) => ({ tipo, titulo, estado, fecha })) };
}

export async function esChatDeAlquiler(tx: Tx, chat: string) {
  const [fila] = await tx.$queryRaw<{ alquiler: boolean }[]>`SELECT martina_chat_de_alquiler(${chat}::uuid) AS alquiler`;
  return fila!.alquiler;
}

/**
 * Anota el pedido como tarea y, si se reconoce el contrato, también como
 * solicitud de Alquileres. Un reintento del turno no lo duplica: hay a lo sumo
 * uno por tipo en cada turno.
 */
export async function registrarPedido(tenantId: string, chat: string, p: Pedido) {
  return runWithContext({ rol: "agent", tenantId }, async tx => {
    if (!(await followups.lock(tx, chat))) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const conv = await tx.conversation.findUniqueOrThrow({ where: { id: chat },
      select: { canal: true, canalRef: true, estado: true, tenant: { select: { agentEnabled: true } } } });
    const clave = `pedido:${p.turn_id}:${p.tipo}`;
    const registrado = { registrado: true as const, prioridad: PRIORIDAD[p.tipo] === "alta" ? "alta" : "media" };
    if ((await pedidosDelChat(tx, chat)).some(previo => previo.operacion === clave)) return registrado;
    if (conv.estado !== "bot" || !conv.tenant.agentEnabled)
      throw new ApiError("CONFLICT", "El agente ya no controla esta conversación.");

    const contactos = await contactosDelChat(tx, chat);
    const vigentes = contactos.filter(c => c.estado === "vigente");
    const contacto = p.contrato_id ? contactos.find(c => c.contrato_id === p.contrato_id)
      : vigentes.length === 1 ? vigentes[0] : contactos.length === 1 ? contactos[0] : undefined;
    if (p.contrato_id && !contacto) throw new ApiError("VALIDATION_ERROR", "El contrato no corresponde a quien escribe.");
    if (!contacto && contactos.length)
      return { registrado: false as const, motivo: "elegir_propiedad" as const, opciones: contactos };
    if (!contacto && (!p.nombre || !p.direccion))
      return { registrado: false as const, motivo: "faltan_datos" as const };

    const telefono = conv.canal === "whatsapp" ? conv.canalRef : null;
    const texto = [
      contacto ? `${contacto.nombre} (${contacto.rol})` : `${p.nombre} (sin verificar: el contacto no coincide con ningún contrato)`,
      contacto ? [contacto.propiedad, contacto.direccion].filter(Boolean).join(" · ") : p.direccion,
      telefono && `Teléfono: ${telefono}`, "", p.detalle
    ].filter(linea => linea !== null).join("\n");
    const titulo = `${ETIQUETA[p.tipo]}: ${p.titulo}`;
    await tx.$queryRaw`SELECT martina_registrar_pedido(${chat}::uuid, ${clave}, ${contacto?.contrato_id ?? null}::uuid,
      ${p.tipo}, ${PRIORIDAD[p.tipo]}, ${titulo}, ${p.detalle}, ${texto}) AS nuevo`;
    return registrado;
  });
}
