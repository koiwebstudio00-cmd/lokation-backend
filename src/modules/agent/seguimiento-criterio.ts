// Cuándo corresponde insistir. Un recordatorio retoma una pregunta concreta de
// Martina que quedó sin responder; nunca persigue a quien se despidió, está
// pensándolo o pidió que no le escriban.
import type { Tx } from "../../lib/prisma.js";
import { fichaVigente } from "./ficha.js";

export type MensajeDelLead = { conversationId: string; rol: string; contenido: string; meta?: unknown };
const plano = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, " ").trim();
const esRecordatorio = (meta: unknown) => (meta as { automatic_followup?: unknown } | null)?.automatic_followup === true;

const BAJA = /\b(?:no (?:me |nos )?(?:vuelvan a |vuelvas a )?(?:escrib\w*|contact\w*|mand\w*|llam\w*|envie\w*)|no (?:quiero|deseo) (?:que me |recibir |mas )|dame de baja|darme de baja|borren mi (?:numero|contacto)|dejen de (?:escrib\w*|mand\w*)|basta de mensajes)\b|^baja$/;
const VUELVE_A_ACEPTAR = /\b(?:autorizo (?:que me (?:escrib|contact)|el (?:contacto|envio de mensajes))|pueden volver a escribirme|quiero volver a recibir mensajes)/;
const PAUSA = /\b(?:ya (?:consegui|encontre|alquile|compre|resolvi)|no me interesa|no estoy interesad[ao]|no (?:busco|necesito) mas|me comunico yo|no por ahora|no estoy buscando|ahora no|ya esta|no me sirve|ya lo resolvi|ya no (?:busco|necesito|quiero)|por ahora no|no (?:muchas )?gracias|mas adelante|otro momento|en pausa|yo te aviso|te aviso|lo (?:pienso|voy a pensar)|despues te (?:aviso|escribo)|dejalo|hasta luego|eso es todo)\b/;
const RETOMA = /\b(?:retomo|vuelvo a buscar|estoy buscando|busco|quiero alquilar|quiero comprar)\b/;
const PREGUNTA = /\b(?:presupuesto|tope|hasta cuanto|cuanto (?:podes|queres)|que (?:tipo|zona|barrio|localidad|ciudad)|por donde|cuantos? (?:dormitorios|ambientes)|para cuando|comprar o alquilar|alquilar o comprar|cual (?:de|te)|que (?:propiedad|opcion)|(?:necesitas|es indispensable|te sirven?|te servirian?) (?:que|con|sin|cochera|patio|opciones)|coordinar (?:una |la )?visita)\b/;
const SIN_CONTENIDO = /^(?:(?:hola|buenas|buen dia|gracias|muchas gracias|saludos|ok|dale|perfecto|bien|listo|genial|me interesa|quiero alquilar|quiero comprar|mas info|informacion|si|no|por favor)(?: |$))+$/;

/** ¿Quedó una pregunta de Martina sin responder, y la persona no pausó ni pidió la baja? */
export function preguntaPendiente(mensajes: MensajeDelLead[], conversationId: string) {
  let baja = false, pausa = false, pedido = "", respuesta = "";
  for (const m of mensajes) {
    if (m.rol === "agente_ia" && esRecordatorio(m.meta)) continue;
    const propio = m.conversationId === conversationId;
    if (m.rol === "lead") {
      const texto = plano(m.contenido);
      if (BAJA.test(texto)) baja = true;
      else if (VUELVE_A_ACEPTAR.test(texto)) baja = false;
      if (PAUSA.test(texto)) pausa = true;
      else if (RETOMA.test(texto)) pausa = false;
      pedido = propio ? texto : "";
      respuesta = "";
    } else if (propio && m.rol === "vendedor") pedido = respuesta = "";
    else if (propio && m.rol === "agente_ia") respuesta = m.contenido;
  }
  if (baja || pausa || !pedido || SIN_CONTENIDO.test(pedido) || !respuesta.includes("?")) return false;
  const ultima = respuesta.slice(0, respuesta.lastIndexOf("?")).split(/[¿?\n]/).at(-1) ?? "";
  return PREGUNTA.test(plano(ultima)) && !/\b(?:gracias|hasta luego|quedo a disposicion)\b/.test(plano(respuesta));
}

/** Ya contó qué busca: que no conteste un mensaje no lo convierte en un curioso. */
function calificado(ficha: Awaited<ReturnType<typeof fichaVigente>>) {
  if (!["comprar", "alquilar"].includes(String(ficha.operacion))) return ["vender", "tasar"].includes(String(ficha.operacion));
  const datos = [ficha.tipo_propiedad, ficha.zonas ?? ficha.ciudad, ficha.dormitorios_min, ficha.presupuesto_max];
  return datos.filter((d) => d !== null && d !== undefined && !(Array.isArray(d) && !d.length)).length >= 2;
}

/** `paso`: 1 y 2 son recordatorios; 4, el que sale con plantilla días después; 3 cierra el seguimiento y lo marca como sin respuesta. */
export async function correspondeInsistir(tx: Tx, tenantId: string, leadId: string, conversationId: string, paso: number) {
  const lead = await tx.lead.findFirst({ where: { id: leadId, tenantId }, select: { estado: true, clasificacion: true } });
  if (!lead || ["ganada", "perdida"].includes(lead.estado) || lead.clasificacion === "fantasma") return false;
  if ([2, 3].includes(paso) && calificado(await fichaVigente(tx, tenantId, leadId))) return false;
  const mensajes = await tx.conversationMessage.findMany({
    where: { tenantId, conversation: { leadId } }, orderBy: { id: "desc" }, take: 200,
    select: { conversationId: true, rol: true, contenido: true, meta: true }
  });
  return preguntaPendiente(mensajes.reverse(), conversationId);
}
