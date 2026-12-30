// Pedidos de inquilinos y propietarios que llegan por el chat de Martina.
import { createHash } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import * as followups from "./followup.repo.js";

const TIPOS = ["consulta", "reclamo", "reparacion", "otro"] as const;
type Tipo = (typeof TIPOS)[number];

export const pedidoSchema = z.object({
  turn_id: z.string().regex(/^[0-9a-f]{64}$/),
  origen: z.object({
    mensaje_id: z.string().min(1).max(512),
    fragmento: z.string().trim().min(1).max(10000)
  }).strict().optional(),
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

/** Solo el identificador del turno, nunca el historial completo, habilita un replay de confirmación. */
export async function pedidoDelTurno(tx: Tx, chat: string, turno: string) {
  return (await pedidosDelChat(tx, chat)).some(p => p.operacion.startsWith("pedido:v2:" + turno + ":"));
}

export async function esChatDeAlquiler(tx: Tx, chat: string) {
  const [fila] = await tx.$queryRaw<{ alquiler: boolean }[]>`SELECT martina_chat_de_alquiler(${chat}::uuid) AS alquiler`;
  return fila!.alquiler;
}

/**
 * Anota el pedido como tarea y, si se reconoce el contrato, también como
 * solicitud de Alquileres. La identidad es el tramo del mensaje original,
 * independiente del título que genere el modelo o del orden de llamadas.
 */
export async function registrarPedido(tenantId: string, chat: string, p: Pedido) {
  return runWithContext({ rol: "agent", tenantId }, async tx => {
    if (!(await followups.lock(tx, chat))) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const conv = await tx.conversation.findUniqueOrThrow({ where: { id: chat },
      select: { canal: true, canalRef: true, estado: true, tenant: { select: { agentEnabled: true } } } });
    const anterior = ["pedido", p.turn_id, p.tipo].join(":");
    // Compatibilidad con el contrato anterior, que no indicaba el origen.
    let identidad = ["detalle", p.tipo, p.detalle.normalize("NFC").toLowerCase().replace(/\s+/g, " ")];
    if (p.origen) {
      const entrada = await tx.conversationMessage.findFirst({
        where: { tenantId, conversationId: chat, rol: "lead", providerMessageId: p.origen.mensaje_id,
          OR: [{ turnoCrm: p.turn_id }, { meta: { path: ["turn_id"], equals: p.turn_id } }] },
        select: { contenido: true }
      });
      const texto = entrada?.contenido ?? "";
      const inicio = texto.indexOf(p.origen.fragmento);
      if (inicio < 0 || inicio !== texto.lastIndexOf(p.origen.fragmento))
        throw new ApiError("VALIDATION_ERROR", "Identificá el pedido en un único fragmento del turno.");
      identidad = ["origen", p.origen.mensaje_id, String(inicio), String(p.origen.fragmento.length)];
    }
    const clave = "pedido:v2:" + p.turn_id + ":" + createHash("sha256")
      .update(JSON.stringify([chat, p.turn_id, ...identidad])).digest("hex");
    const registrado = { registrado: true as const, prioridad: PRIORIDAD[p.tipo] === "alta" ? "alta" : "media" };
    if ((await pedidosDelChat(tx, chat)).some(previo => previo.operacion === anterior))
      throw new ApiError("CONFLICT", "Este turno anterior necesita revisión del equipo.");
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
    const [alta] = await tx.$queryRaw<{ nuevo: boolean }[]>`SELECT martina_registrar_pedido(${chat}::uuid, ${clave}, ${contacto?.contrato_id ?? null}::uuid,
      ${p.tipo}, ${PRIORIDAD[p.tipo]}, ${titulo}, ${p.detalle}, ${texto}) AS nuevo`;
    // La función devuelve false exclusivamente ante la misma clave única, incluso
    // si ya salió de la lista de diez. No aceptar una respuesta indeterminada.
    if (typeof alta?.nuevo !== "boolean") throw new ApiError("CONFLICT", "No se confirmó el pedido.");
    return registrado;
  });
}
