// Worker de la cola de eventos entrantes de Zernio: agrupa las ráfagas del
// lead, resuelve accountId → tenant y despierta al agente de IA. Ver
// lamelas-agent/docs/plan-implementacion-zernio.md §5.3.
//
// Toda entrada queda en Consultas, tenga o no Martina habilitada la inmobiliaria:
// sin Martina, o con su cupo del mes usado, la atiende una persona.
//
// Decisión (2026-08-23): el BUFFER DE RÁFAGAS vive acá. Zernio emite un webhook
// por mensaje: sin agrupar, un lead que escribe "hola" / "busco depto" / "en
// yerba buena" recibiría tres respuestas con contexto parcial. La cola ya es una
// tabla de Postgres, persistente e inspeccionable.
import { contactoConfirmado } from "../crm/movimientos.js";
import { createHash, randomUUID } from "node:crypto";
import { abrirConversacionEnTx, registrarMensajesEnTx, derivar } from "../agent/service.js";
import { dispatchAgentMessage } from "../agent/dispatch.service.js";
import { config } from "../../config.js";
import { signAgentServiceToken } from "../../lib/agent-service-token.js";
import { emitEvent } from "../../lib/events.js";
import { cupoRestante, registrarConsumoIA } from "../../lib/limites.js";
import { latido } from "../../lib/latidos.js";
import { runWithContext } from "../../lib/prisma.js";
import * as channels from "./channels.repo.js";
import { sincronizarPlantillas } from "./templates.js";
import * as webhookRepo from "./zernioWebhook.repo.js";
import { anuncioDe, guardarAdjuntos, leerArchivo, type Adjunto, type Archivo } from "./adjuntos.js";

const WORKER_CTX = { rol: "worker" as const };

// Suficientemente grande para que una ráfaga completa entre en una sola pasada:
// si se partiera en dos lotes, la segunda mitad saldría como un turno aparte y
// el buffer no habría servido de nada.
const BATCH = 100;
// Cubre bajar un adjunto (20 s), leerlo (45 s) y la respuesta de agent-ia (45 s).
const CLAIM_LEASE_MS = 180_000;

interface ZernioEventPayload {
  metadata?: { standby?: boolean; buttonPayload?: string; quotedMessageId?: string; quotedMessage?: { platformMessageId?: string }; referral?: unknown };
  test?:boolean;
  id?: string;
  event?: string;
  // Zernio manda los dos y son el mismo valor: `id` y `accountId` ("canonical
  // field for account filtering", según la doc). Aceptamos ambos para no
  // depender de cuál incluya cada tipo de evento.
  account?: { id?: string; accountId?: string; platform?: string; reason?: string };
  message?: {
    id?: string;
    platformMessageId?: string;
    conversationId?: string;
    source?: string;
    sentAt?: string;
    createdAt?: string;
    timestamp?:string|number;
    sender?: { id?: string; name?: string };
    text?: string | { body?: string };
    attachments?: Adjunto[];
  };
  conversation?: { id?: string; participantId?: string; participantName?: string };
}

interface PendingEvent {
  id: string;
  zernioEventId: string;
  evento: string;
  payload: unknown;
  intentos: number;
  recibidoAt: Date;
  ingresoAt: Date | null;
  hiloCrm: string | null;
  turnoCrm: string | null;
}

/** Errores que no tiene sentido reintentar (configuración faltante, no un blip de red). */
class PermanentError extends Error {}

/**
 * Reenvía la ráfaga completa de una conversación. Conserva `data: [...]`
 * para el contrato histórico y el nuevo servicio.
 * Tira si la llamada falla: el caller lo trata como transitorio y reintenta.
 */
async function despertarAgente(
  cuenta: { id: string; tenantId: string; canal: string; zernioAccountId: string },
  providerConversationId: string,
  turnId: string,
  payloads: unknown[],
  hiloCrm: string
) {
  if (!config.AGENT_SERVICE_URL || !config.AGENT_SERVICE_SECRET) {
    throw new PermanentError("AGENT_SERVICE_URL y AGENT_SERVICE_SECRET no configurados");
  }
  const res = await fetch(new URL("/turn", config.AGENT_SERVICE_URL), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Service-Token": signAgentServiceToken(cuenta.tenantId) },
    body: JSON.stringify({
      tenant_id: cuenta.tenantId,
      canal: cuenta.canal,
      channel_account_id: cuenta.id,
      zernio_account_id: cuenta.zernioAccountId,
      provider_conversation_id: providerConversationId,
      turn_id: turnId,
      conversation_id: hiloCrm,
      data: payloads
    }),
    signal: AbortSignal.timeout(45_000)
  });
  // También en un error: los tokens de ese intento ya se gastaron.
  await registrarConsumoIA(cuenta.tenantId, "respuesta", await res.json().catch(() => null));
  if (!res.ok) {
    if (res.status === 422) throw new PermanentError("Turno no soportado por agent-ia (422)");
    throw new Error(`agent-ia respondió ${res.status} al turno`);
  }
}

/** Pasa el chat al equipo con un aviso fijo, sin usar el modelo. */
async function pasarAlEquipo(tenantId: string, hilo: string, turno: string, motivo: "fuera_de_alcance" | "limite_mensual", content: string) {
  const { handoff } = await derivar(tenantId, hilo, { motivo, operationKey: "handoff:" + turno });
  if (handoff) await dispatchAgentMessage({ tenantId, conversationId: hilo, handoffId: handoff.id, operationKey: "adjunto:" + turno, content, avisoLimite: motivo === "limite_mensual" });
}

type ResultadoEvento = { ok: true } | { ok: false; permanente: boolean; error: string };

function payloadDe(e: PendingEvent): ZernioEventPayload {
  const p = e.payload as ZernioEventPayload, boton = p.metadata?.buttonPayload;
  // Al tocar un botón de una plantilla, Meta manda el texto del botón como dato.
  return boton && p.message && !p.message.text ? { ...p, message: { ...p.message, text: boton } } : p;
}

function accountIdDe(p: ZernioEventPayload): string | undefined {
  return p.account?.accountId ?? p.account?.id;
}

/**
 * Clave de agrupación de la ráfaga. Se usa account + conversation para que dos
 * números nunca mezclen mensajes si el proveedor reutiliza IDs.
 */
function conversationIdDe(p: ZernioEventPayload): string | undefined {
  return p.message?.conversationId ?? p.conversation?.id;
}

function sourceDe(p: ZernioEventPayload): string | undefined {
  return p.message?.source;
}

function contenidoSalienteDe(p: ZernioEventPayload) {
  const text = p.message?.text;
  if (typeof text === "string" && text.trim()) return text.trim();
  if (typeof text === "object" && text?.body?.trim()) return text.body.trim();
  const attachment = p.message?.attachments?.[0];
  if (attachment?.type === "image") return "[Imagen enviada desde WhatsApp Business]";
  if (attachment?.type === "audio") return "[Audio enviado desde WhatsApp Business]";
  if (attachment) return "[Archivo enviado desde WhatsApp Business]";
  return "[Mensaje enviado desde WhatsApp Business]";
}

function tipoSalienteDe(p: ZernioEventPayload): "texto" | "audio" | "imagen" | "documento" {
  const type = p.message?.attachments?.[0]?.type;
  if (type === "image" || type === "sticker") return "imagen";
  if (type === "audio" || type === "voice") return "audio";
  if (type) return "documento";
  return "texto";
}

function leadEventPayload(l: NonNullable<Awaited<ReturnType<typeof webhookRepo.findLeadForEvent>>>) {
  return {
    id: l.id,
    tenant_id: l.tenantId,
    property_id: l.propertyId,
    assigned_to: l.assignedTo,
    canal: l.canal,
    nombre: l.nombre,
    email: l.email,
    telefono: l.telefono,
    mensaje: l.mensaje,
    estado: l.estado,
    tomado_at: l.tomadoAt,
    tomado_por: l.tomadoPor,
    tomado_origen: l.tomadoOrigen
  };
}

async function registrarIntervencionHumana(
  cuenta: { id: string; tenantId: string; zernioAccountId: string },
  event: PendingEvent
) {
  const payload = payloadDe(event);
  const providerConversationId = conversationIdDe(payload);
  if (!providerConversationId) throw new PermanentError("message.sent sin conversationId");

  await runWithContext({ rol: "worker", tenantId: cuenta.tenantId }, async (tx) => {
    let conversation = await webhookRepo.findProviderConversation(
      tx,
      cuenta.id,
      providerConversationId
    );

    const contactRef = payload.conversation?.participantId;
    if (!conversation && contactRef) {
      const legacy = await webhookRepo.findLegacyWhatsappConversation(
        tx,
        cuenta.tenantId,
        contactRef
      );
      if (legacy) {
        conversation = await webhookRepo.attachProviderIdentity(
          tx,
          legacy.id,
          cuenta.id,
          providerConversationId
        );
      }
    }

    // Una conversación iniciada enteramente desde la app todavía no tiene un
    // lead fiable. El evento queda auditado, pero no se inventa identidad.
    if (!conversation) return;

    const providerMessageId =
      payload.message?.platformMessageId ?? payload.message?.id ?? payload.id ?? event.zernioEventId;
    const attachment = payload.message?.attachments?.[0];
    const externo = await webhookRepo.insertExternalMessage(tx, {
      tenantId: cuenta.tenantId,
      conversationId: conversation.id,
      contenido: contenidoSalienteDe(payload),
      tipo: tipoSalienteDe(payload),
      mediaUrl: attachment?.url ?? null,
      providerMessageId,
      meta: {
        source: "whatsapp_business_app",
        zernio_account_id: cuenta.zernioAccountId,
        provider_conversation_id: providerConversationId
      }
    });

    const tomadoAt = new Date();
    await webhookRepo.markConversationHuman(tx, conversation.id);
    await webhookRepo.closePendingHandoff(tx, conversation.id, tomadoAt);
    const toma = await webhookRepo.markLeadTakenFromBusinessApp(tx, conversation.leadId, tomadoAt);
    if (externo.count) await contactoConfirmado(tx, cuenta.tenantId, conversation.leadId, event.id, undefined, event.recibidoAt);
    if (toma.count > 0) {
      const lead = await webhookRepo.findLeadForEvent(tx, conversation.leadId);
      if (lead) await emitEvent(tx, "lead.updated", leadEventPayload(lead));
    }
  });
}

/** Persiste una entrada independientemente de la ventana de ráfagas y del servicio de IA. */
async function ingresarEvento(event: PendingEvent): Promise<{hiloCrm?:string;duplicado?:boolean;sinRespuesta?:boolean}> {
  const p = payloadDe(event);
  if(p.test===true) return {sinRespuesta:true};
  const account = accountIdDe(p);
  const thread = conversationIdDe(p);
  const providerId = p.message?.platformMessageId ?? p.message?.id;

  if (![account, thread, providerId].every(v => typeof v === "string") || !account || !thread || !providerId) return {};
  const cuenta = await runWithContext(WORKER_CTX, async tx => {
    // Si escriben a una cuenta que figuraba caída, es que volvió.
    if (await channels.canalRevisado(tx, account, true)) console.info("[zernio-events] Volvió una cuenta que figuraba desconectada.");
    return channels.findTenantByZernioAccountId(tx, account);
  });
  if (!cuenta || (p.account?.platform && cuenta.canal !== p.account.platform)) return {};
  const canal = cuenta.canal;
  if (canal !== "whatsapp" && canal !== "instagram" && canal !== "web") return {};
  const tenantId = cuenta.tenantId;
  const activo = await runWithContext({ rol: "auth" }, tx => tx.tenant.findUnique({ where: { id: tenantId }, select: { estado: true } }));
  if (activo?.estado !== "activo") return {};
  return runWithContext({ rol: "agent", tenantId }, async tx => {
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${cuenta.id + ":" + thread},0))`;
    const anterior = await tx.conversationMessage.findFirst({ where: { providerMessageId: providerId, tenantId, rol: "lead",
      conversation: { channelAccountId: cuenta.id, providerConversationId: thread } }, select: { conversationId: true, meta: true } });
    if (anterior) return { hiloCrm: anterior.conversationId,
      duplicado: (anterior.meta as { ingreso_evento?: string } | null)?.ingreso_evento !== event.id };
    const existente = await webhookRepo.findProviderConversation(tx, cuenta.id, thread);
    const contact = p.message?.sender?.id ?? p.conversation?.participantId;
    if ((typeof contact !== "string" || !contact.trim()) && !existente) throw new PermanentError("Falta la identidad del contacto.");
    const body = typeof p.message?.text === "string" ? p.message.text : p.message?.text?.body;
    const texto = typeof body === "string" ? body.trim() : "";
    const tipo = tipoSalienteDe(p);
    const contenido = texto || (tipo === "texto" ? `[Mensaje de ${canal}]` : `[Adjunto de ${canal} · ${tipo}]`);
    const nombre = p.message?.sender?.name ?? p.conversation?.participantName;
    const id = existente?.id ?? (await abrirConversacionEnTx(tx, tenantId, {
      canal, canalRef: contact!, nombre: typeof nombre === "string" ? nombre : undefined,
      channelAccountId: cuenta.id, providerConversationId: thread, mensaje: contenido
    })).conversation.id;
    const origen=p.message?.sentAt ?? p.message?.createdAt ?? p.message?.timestamp;
    const proveedor=typeof origen==="number" ? (origen<1e12?origen*1000:origen) : typeof origen==="string"?Date.parse(origen):NaN;
    const recibidoAt=new Date(Math.min(event.recibidoAt.getTime(),Number.isFinite(proveedor)?proveedor:event.recibidoAt.getTime()));
    const citado = p.metadata?.quotedMessageId ?? p.metadata?.quotedMessage?.platformMessageId;
    const anuncio = anuncioDe(p.metadata?.referral);
    await registrarMensajesEnTx(tx, tenantId, id, [{ rol: "lead", contenido, tipo,
      providerMessageId: providerId, mediaUrl: typeof p.message?.attachments?.[0]?.url === "string" ? p.message.attachments[0].url : undefined,
      meta: { ingreso_evento: event.id, ...(typeof citado === "string" && { cita_proveedor_id: citado }), ...(anuncio && { anuncio }), adjuntos: p.message?.attachments ?? [] } }],recibidoAt);
    return { hiloCrm: id, sinRespuesta:p.metadata?.standby===true };
  });
}

export async function ingresarPendientes() {
  const eventos = await runWithContext(WORKER_CTX, tx => tx.channelWebhookEvent.findMany({
    where: { evento: "message.received", estado: "pendiente", ingresoAt: null },
    orderBy: [{ recibidoAt: "asc" }, { id: "asc" }], take: BATCH
  }));
  for (const evento of eventos) {
    try {
      const ingreso = await ingresarEvento(evento);
      await runWithContext(WORKER_CTX, tx => tx.channelWebhookEvent.updateMany({ where: { id: evento.id, ingresoAt: null },
        data: { ingresoAt: new Date(), hiloCrm: ingreso.hiloCrm,
          ...((ingreso.duplicado || ingreso.sinRespuesta) && { estado: "procesado", procesadoAt: new Date() }) } }));
    } catch (err) {
      if (!(err instanceof PermanentError)) throw err;
      await runWithContext(WORKER_CTX, tx => tx.channelWebhookEvent.updateMany({ where: { id: evento.id, ingresoAt: null },
        data: { ingresoAt: new Date(), estado: "error", errorDetalle: err.message } }));
    }
  }
}

type MensajeConArchivos = { id: bigint; contenido: string; leido: boolean; archivos: (Archivo | null)[] };

/** Copia privada de cada adjunto de la ráfaga, por evento. */
async function guardarAdjuntosDelGrupo(tenantId: string, hilo: string, grupo: PendingEvent[]) {
  const porEvento = new Map<string, MensajeConArchivos>();
  await Promise.all(grupo.map(async evento => {
    const mensaje = payloadDe(evento).message;
    if (!mensaje?.attachments?.length) return;
    const guardado = await runWithContext({ rol: "worker", tenantId }, tx => tx.conversationMessage.findFirst({
      where: { tenantId, conversationId: hilo, rol: "lead", providerMessageId: mensaje.platformMessageId ?? mensaje.id },
      select: { id: true, contenido: true, meta: true } }));
    if (guardado) porEvento.set(evento.id, { id: guardado.id, contenido: guardado.contenido,
      leido: (guardado.meta as { adjunto_leido?: boolean } | null)?.adjunto_leido === true,
      archivos: await guardarAdjuntos(tenantId, hilo, guardado.id, mensaje.attachments) });
  }));
  return porEvento;
}

/**
 * Pasa los adjuntos a texto y lo guarda en el mensaje: la ficha cita ese texto y
 * el equipo lo lee en el chat. `null` si alguno ni siquiera se pudo bajar. Un
 * reintento reutiliza lo ya leído.
 */
async function leerAdjuntosDelTurno(tenantId: string, grupo: PendingEvent[], archivos: Map<string, MensajeConArchivos>) {
  const leidos = await Promise.all(grupo.map(async evento => {
    const payload = payloadDe(evento);
    if (!payload.message?.attachments?.length) return payload;
    const mensaje = archivos.get(evento.id);
    if (!mensaje || mensaje.archivos.some(a => !a)) return null;
    let texto = mensaje.contenido;
    if (!mensaje.leido) {
      const cuerpo = payload.message.text;
      const epigrafe = (typeof cuerpo === "string" ? cuerpo : cuerpo?.body)?.trim();
      const partes = await Promise.all(mensaje.archivos.map(a => leerArchivo(tenantId, a!)));
      texto = [epigrafe, ...partes].filter(Boolean).join("\n").slice(0, 10_000);
      await runWithContext({ rol: "worker", tenantId }, tx => tx.$queryRaw`SELECT martina_guardar_lectura(${mensaje.id}, ${texto}) AS guardado`);
    }
    return { ...payload, message: { ...payload.message, text: texto, attachments: [] } };
  }));
  return leidos.some(leido => !leido) ? null : leidos;
}

async function registrarAcuse(cuenta: { id: string; tenantId: string }, event: PendingEvent) {
  const p = payloadDe(event);
  const ids = [p.message?.platformMessageId, p.message?.id].filter((v): v is string => !!v);
  const thread = conversationIdDe(p);
  if (!ids.length || !thread) return;
  const estado = event.evento === "message.read" ? "leido" : event.evento === "message.delivered" ? "entregado" : "fallido";
  await runWithContext({ rol: "worker", tenantId: cuenta.tenantId }, async tx => {
    await tx.$queryRaw`SELECT id FROM conversations WHERE tenant_id=${cuenta.tenantId}::uuid AND channel_account_id=${cuenta.id}::uuid
      AND provider_conversation_id=${thread} ORDER BY id FOR UPDATE`;
    await tx.conversationMessage.updateMany({ where: { tenantId: cuenta.tenantId, OR:[{operacionPanelId:{not:null}},{rol:"agente_ia"}],
      conversation: { channelAccountId: cuenta.id, providerConversationId: thread }, providerMessageId: { in: ids },
      estadoEnvio: { in: estado === "leido" ? ["aceptado","fallido","entregado"] : estado === "entregado" ? ["aceptado","fallido"] : ["aceptado"] } },
      data: { estadoEnvio: estado } });
  });
}

/**
 * Nunca tira para casos de negocio esperados (cuenta desconocida): esos son
 * `permanente: true`, no tiene sentido reintentarlos. Si `despertarAgente` tira
 * por un `PermanentError`, tampoco — cualquier otro throw se trata como
 * transitorio (servicio caído momentáneamente, timeout de red).
 */
async function procesarGrupo(grupo: PendingEvent[]): Promise<ResultadoEvento> {
  const primero = grupo[0]!;
  const accountId = accountIdDe(payloadDe(primero));
  if (!accountId) return { ok: false, permanente: true, error: "evento sin account.id" };
  if (primero.evento === "account.connected" || primero.evento === "account.disconnected") {
    // Si la desconectaron desde el panel ya figura así, y no cambia nada.
    const motivo = payloadDe(primero).account?.reason;
    await runWithContext(WORKER_CTX, (tx) => channels.canalRevisado(tx, accountId, primero.evento === "account.connected", typeof motivo === "string" ? motivo.slice(0, 300) : null));
    return { ok: true };
  }

  const cuenta = await runWithContext(WORKER_CTX, (tx) =>
    channels.findTenantByZernioAccountId(tx, accountId)
  );
  if (!cuenta) {
    // Cuenta desconocida o desconectada: no hay tenant al que atribuirle el
    // evento. No es transitorio — reintentar no lo va a resolver.
    return { ok: false, permanente: true, error: "cuenta no encontrada o inactiva" };
  }
  const tenant = await runWithContext({ rol: "auth" }, (tx) =>
    tx.tenant.findUnique({ where: { id: cuenta.tenantId }, select: { estado: true } })
  );
  if (tenant?.estado !== "activo") {
    return { ok: false, permanente: true, error: "inmobiliaria suspendida" };
  }

  if(payloadDe(primero).test===true || payloadDe(primero).metadata?.standby===true) return {ok:true};
  const plataforma = payloadDe(primero).account?.platform;
  if (plataforma && plataforma !== cuenta.canal) return { ok:false, permanente:true, error:"Plataforma distinta de la cuenta" };
  if (primero.evento.startsWith("whatsapp.template.")) {
    // El aviso dice qué cambió; el estado se toma siempre de la lista de Meta.
    await sincronizarPlantillas(cuenta.tenantId, cuenta);
    return { ok: true };
  }
  if (primero.evento === "message.received") {
    const providerConversationId = conversationIdDe(payloadDe(primero));
    if (!providerConversationId) {
      return { ok: false, permanente: true, error: "message.received sin conversationId" };
    }
    try {
      // El primer evento permanece estable en un reintento, aunque lleguen
      // mensajes nuevos a la misma ráfaga. El motor usa este ID por fragmento.
      const turnId = createHash("sha256")
        .update(`${cuenta.id}:${providerConversationId}:${primero.zernioEventId}`)
        .digest("hex");
      const hilo = primero.hiloCrm;
      if (!hilo) throw new PermanentError("No se pudo identificar la entrada.");
      // Se guardan siempre, también cuando el chat lo atiende una persona.
      const archivos = grupo.some(e => payloadDe(e).message?.attachments?.length)
        ? await guardarAdjuntosDelGrupo(cuenta.tenantId, hilo, grupo) : null;
      const chat = await runWithContext({ rol: "agent", tenantId: cuenta.tenantId }, tx =>
        tx.conversation.findUnique({ where: { id: hilo }, select: { estado: true, tenant: { select: { agentEnabled: true } } } }));
      if (!chat || !chat.tenant.agentEnabled || (chat.estado !== "bot" && !(primero.turnoCrm && chat.estado === "esperando_humano"))) return { ok: true };
      const turno = primero.turnoCrm ?? turnId;
      const ids = grupo.map(e => payloadDe(e).message?.platformMessageId ?? payloadDe(e).message?.id).filter((v): v is string => !!v);
      await runWithContext({ rol: "worker", tenantId: cuenta.tenantId }, async tx => {
        await tx.channelWebhookEvent.updateMany({ where: { id: { in: grupo.map(e => e.id) } }, data: { turnoCrm: turno } });
        await tx.conversationMessage.updateMany({ where: { conversationId: hilo, rol: "lead", providerMessageId: { in: ids }, turnoCrm: null }, data: { turnoCrm: turno } });
      });
      if (chat.estado === "bot" && !primero.turnoCrm && await cupoRestante(cuenta.tenantId, "mensajes_ia") <= 0) {
        await pasarAlEquipo(cuenta.tenantId, hilo, turno, "limite_mensual", "¡Gracias por escribirnos! Una persona del equipo te va a responder por acá.");
        return { ok: true };
      }
      let payloads: unknown[] = grupo.map(payloadDe);
      if (archivos) {
        const leidos = await leerAdjuntosDelTurno(cuenta.tenantId, grupo, archivos);
        if (!leidos) {
          await pasarAlEquipo(cuenta.tenantId, hilo, turno, "fuera_de_alcance", "Recibimos tu adjunto. Una persona del equipo te va a responder por acá.");
          return { ok: true };
        }
        payloads = leidos;
      }
      await despertarAgente(cuenta, providerConversationId, turno, payloads, hilo);
    } catch (err) {
      if (err instanceof PermanentError) {
        return { ok: false, permanente: true, error: err.message };
      }
      throw err;
    }
  } else if (
    primero.evento === "message.sent" &&
    cuenta.canal === "whatsapp" && sourceDe(payloadDe(primero)) === "whatsapp_business_app"
  ) {
    try {
      await registrarIntervencionHumana(cuenta, primero);
    } catch (err) {
      if (err instanceof PermanentError) {
        return { ok: false, permanente: true, error: err.message };
      }
      throw err;
    }
  }
  if (["message.delivered","message.read","message.failed"].includes(primero.evento)) await registrarAcuse(cuenta, primero);
  // Otros eventos (message.sent de cloud_api, delivered/read/failed,
  // conversation.started) se auditan sin despertar a Martina.

  return { ok: true };
}

// Zernio ya nos entregó el evento y lo confirmamos con 200 al recibirlo: si
// después el PROCESAMIENTO falla, Zernio no lo va a reintentar por nosotros.
// Un puñado de reintentos propios cubre lo transitorio (DB momentáneamente
// caída) sin convertir un error permanente en un loop.
const MAX_INTENTOS = 5;

/**
 * Arma los grupos a despachar en esta pasada.
 *
 * Los `message.received` se agrupan por conversación y solo salen cuando la
 * ráfaga se enfrió: si el mensaje más nuevo del grupo tiene menos de
 * `bufferMs`, se deja para la próxima vuelta por si el lead sigue escribiendo.
 * Todo lo demás sale de a uno y sin esperar — no hay ráfaga que juntar.
 */
function armarGrupos(pendientes: PendingEvent[], ahora: Date, bufferMs: number): PendingEvent[][] {
  const rafagas: PendingEvent[][] = [];
  const ultimas = new Map<string,{firma:string;grupo:PendingEvent[]}>();
  const sueltos: PendingEvent[][] = [];

  for (const e of pendientes) {
    const payload = payloadDe(e);
    const conversationId = e.evento === "message.received" ? conversationIdDe(payload) : undefined;
    const accountId = e.evento === "message.received" ? accountIdDe(payload) : undefined;
    if (!conversationId || !accountId) {
      // Sin conversación (o evento de otro tipo) no hay nada que agrupar. Un
      // message.received sin conversationId cae acá y va a fallar como
      // permanente más adelante, que es lo correcto.
      sueltos.push([e]);
      continue;
    }
    const hilo = JSON.stringify([accountId, conversationId, e.hiloCrm]);
    const firma = JSON.stringify([e.turnoCrm, Boolean(payload.message?.attachments?.length)]);
    const ultima = ultimas.get(hilo);
    if (ultima?.firma === firma) ultima.grupo.push(e);
    else {
      const grupo = [e];
      ultimas.set(hilo,{firma,grupo});
      rafagas.push(grupo);
    }
  }

  const corte = ahora.getTime() - bufferMs;
  const maduras = rafagas.filter((grupo) =>
    grupo.every((e) => e.recibidoAt.getTime() <= corte)
  );

  return [...sueltos, ...maduras.flatMap(g => Array.from({ length: Math.ceil(g.length / 20) }, (_, i) => g.slice(i * 20, i * 20 + 20)))];
}

export interface ProcessOptions {
  /** Inyectable para los tests: evita depender del reloj real para el buffer. */
  ahora?: Date;
  bufferMs?: number;
}

/**
 * Procesa una pasada de la cola. Devuelve cuántos EVENTOS se despacharon (no
 * cuántos grupos), así un `while (await processChannelEventsOnce() > 0)` sigue
 * sirviendo para drenar.
 */
export async function processChannelEventsOnce(opts: ProcessOptions = {}): Promise<number> {
  const ahora = opts.ahora ?? new Date();
  const bufferMs = opts.bufferMs ?? config.ZERNIO_BUFFER_MS;

  await ingresarPendientes();
  const pendientes: PendingEvent[] = await runWithContext(WORKER_CTX, (tx) =>
    tx.channelWebhookEvent.findMany({
      where: { estado: "pendiente", OR: [{ evento: { not: "message.received" } }, { ingresoAt: { not: null } }] },
      orderBy: [{ recibidoAt: "asc" }, { id: "asc" }],
      take: BATCH
    })
  );

  const grupos = armarGrupos(pendientes, ahora, bufferMs);
  let despachados = 0;

  for (const grupo of grupos) {
    const ids = grupo.map((e) => e.id);
    const claimId = randomUUID();
    const claimedAt = new Date();
    const leaseExpiredAt = new Date(claimedAt.getTime() - CLAIM_LEASE_MS);
    const claimed = await runWithContext(WORKER_CTX, async (tx) => {
      // Dos réplicas pueden ver ráfagas distintas del mismo hilo. Sólo la que contiene la cabecera puede avanzar.
      const hilo=grupo[0]?.hiloCrm;
      if(hilo && grupo[0]?.evento==="message.received"){
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${hilo},1))`;
        const primero=await tx.channelWebhookEvent.findFirst({where:{hiloCrm:hilo,estado:"pendiente",evento:"message.received"},
          orderBy:[{recibidoAt:"asc"},{id:"asc"}],select:{id:true}});
        if(primero?.id!==ids[0]) return {count:0};
      }
      return tx.channelWebhookEvent.updateMany({
        where: {
          id: { in: ids },
          estado: "pendiente",
          OR: [{ claimId: null }, { claimedAt: { lte: leaseExpiredAt } }]
        },
        data: { claimId, claimedAt }
      });
    });
    if (claimed.count !== ids.length) {
      // Si se reclamó solo parte de la ráfaga, liberarla. Nadie debe enviarla
      // incompleta mientras otra réplica procesa el resto.
      if (claimed.count > 0) {
        await runWithContext(WORKER_CTX, (tx) =>
          tx.channelWebhookEvent.updateMany({
            where: { id: { in: ids }, estado: "pendiente", claimId },
            data: { claimId: null, claimedAt: null }
          })
        );
      }
      continue;
    }

    let resultado: ResultadoEvento;
    try {
      resultado = await procesarGrupo(grupo);
    } catch (err) {
      resultado = { ok: false, permanente: false, error: (err as Error).message };
    }

    // Los intentos se cuentan por grupo: si la ráfaga entera falló, todos sus
    // eventos avanzan el contador juntos y se agotan juntos.
    const intentos = Math.max(...grupo.map((e) => e.intentos)) + 1;
    await runWithContext(WORKER_CTX, (tx) =>
      tx.channelWebhookEvent.updateMany({
        where: { id: { in: ids }, estado: "pendiente", claimId },
        data: resultado.ok
          ? { estado: "procesado", procesadoAt: ahora, errorDetalle: null, claimId: null, claimedAt: null }
          : resultado.permanente || intentos >= MAX_INTENTOS
            ? { estado: "error", errorDetalle: resultado.error, intentos, claimId: null, claimedAt: null }
            : { errorDetalle: resultado.error, intentos, claimId: null, claimedAt: null }
      })
    );
    despachados += grupo.length;
  }

  return despachados;
}

let timer: NodeJS.Timeout | null = null;
let ingesta: NodeJS.Timeout | null = null;

/** Loop del worker (cada 5 s — acá la latencia se nota del lado del vendedor). */
export function startZernioEventsWorker() {
  if (timer) return;
  let ingresando = false;
  ingesta = setInterval(async () => {
    if (ingresando) return;
    ingresando = true;
    try { await latido("ingreso", ingresarPendientes); } catch { console.error("[bandeja] Falló la ingesta."); }
    finally { ingresando = false; }
  }, 500);
  ingesta.unref();
  timer = setInterval(() => {
    latido("turnos", () => processChannelEventsOnce()).catch((err) => console.error("[zernio-events] worker error:", err));
  }, 5_000);
  timer.unref();
}

export function stopZernioEventsWorker() {
  if (timer) clearInterval(timer);
  if (ingesta) clearInterval(ingesta);
  timer = null;
  ingesta = null;
}
