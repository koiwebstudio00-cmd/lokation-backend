import {createHash} from "node:crypto";
import {publicBrand} from "../public-site/versions.js";
import {byPublicSlug} from "../public-site/privacy.js";
import {countEvent} from "../public-site/metrics.js";
import type {WebInquiry} from "../public-site/inquiry.js";
import { medirOperacion } from "./telemetria.js";
import { programarContacto } from "./seguimiento.js";
import { filtroTemperatura, leadWhere, type LeadFilters } from "./filters.js";
import { bloquearChatsDelCanal, bloquearConsulta, preparar, resultado, validarMovimiento,
  type Cambio, type Operacion } from "./movimientos.js";
import { Prisma } from "@prisma/client";
import { emitEvent } from "../../lib/events.js";
import { ApiError } from "../../lib/errors.js";
import { deletePrivateFile } from "../../lib/rental-documents-storage.js";
import { vencimientoDeDerivacion } from "../../lib/horario.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import * as assignment from "./assignment.repo.js";
import * as repo from "./repo.js";
import { reaccionesDelLead } from "../agent/reacciones.js";
import { resumenFicha } from "./ficha.js";
import { fichaVigente } from "../agent/ficha.js";
import { compartidasDelLead } from "../agent/propiedades-compartidas.js";

const ctxOf = (a: AccessClaims) => ({
  userId: a.userId,
  tenantId: a.tenantId,
  rol: a.rol
});

// Contexto interno para la creación pública de leads (resolución de tenant por
// slug, asignación y notificación). Igual criterio que el módulo auth.
const AUTH_CTX = { rol: "auth" as const };

function leadPayload(l: {
  id: string;
  tenantId: string;
  propertyId: string | null;
  assignedTo: string | null;
  canal: string;
  nombre: string;
  email: string | null;
  telefono: string | null;
  mensaje: string;
  estado: string;
  tomadoAt: Date | null;
  tomadoPor: string | null;
  tomadoOrigen: string | null;
}) {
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

/** Alta pública desde formulario web (por slug del tenant). */
export async function createPublicLead(
  tenantSlug: string,
  data: {
    propertyId?: string;
    propertySlug?: string;
    contexto?:WebInquiry;
    nombre: string;
    email?: string;
    telefono?: string;
    mensaje: string;
  }
) {
  const tenant: { id: string; estado: string; sitePublished: boolean } | null = await runWithContext(
    AUTH_CTX,
    (tx) => tx.tenant.findUnique({ where: { slug: tenantSlug } })
  );
  if (!tenant || tenant.estado !== "activo" || (data.propertySlug && !tenant.sitePublished)) {
    throw new ApiError("NOT_FOUND", "El recurso no existe.");
  }

  const info=data.contexto;
  if(info && (!data.email && (!/^\+?[0-9 ()-]{6,50}$/.test(data.telefono??"") || (data.telefono??"").replace(/\D/g,"").length<6) ||
     data.propertyId || Boolean(data.propertySlug)!==(info.origen==="ficha") || (info.motivo==="visita"&&!data.propertySlug)))
    throw new ApiError("VALIDATION_ERROR","Revisá la propiedad y los datos de contacto.");
  const fingerprint=info?createHash("sha256").update(JSON.stringify(data)).digest("hex"):null;
  const result = await runWithContext(
    { rol: "auth", tenantId: tenant.id },
    async (tx) => {
      const current=await tx.tenant.findUniqueOrThrow({where:{id:tenant.id},include:{sitePublication:true}});
      if(current.estado!=="activo"||((info||data.propertySlug)&&!current.sitePublished))throw new ApiError("NOT_FOUND","El sitio no está disponible.");
      let branchName:string|undefined;
      if(info){
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${tenant.id+info.operacion_id},0))`;
        const previous=await tx.lead.findUnique({where:{tenantId_webOperation:{tenantId:tenant.id,webOperation:info.operacion_id}}});
        if(previous){
          if(previous.webFingerprint!==fingerprint)throw new ApiError("CONFLICT","La consulta ya fue enviada con otros datos.");
          return {id:previous.id,created:false};
        }
        const contact=publicBrand(current).inicio.find(s=>s.clave==="contacto");
        if(!contact && info.origen!=="ficha")throw new ApiError("NOT_FOUND","El formulario ya no está disponible.");
        branchName=contact?.sucursales.find(s=>s.clave===info.sucursal)?.nombre;
        if(info.sucursal&&!branchName)throw new ApiError("VALIDATION_ERROR","La sucursal no está disponible.");
      }
      // Si viene con propiedad, debe ser del tenant; se asigna al agente creador.
      let assignedTo: string | null = null;
      let propertyId: string | null = null;
      if (data.propertyId || data.propertySlug) {
        const property = await tx.property.findFirst({
          where: { tenantId: tenant.id, ...(data.propertySlug
            ? { ...byPublicSlug(data.propertySlug,current.webPrivacy), estado: "disponible" as const, administrationOnly: false, ...(data.propertyId ? { id: data.propertyId } : {}) }
            : { id: data.propertyId }) }
        });
        if (!property) throw new ApiError("NOT_FOUND", "El recurso no existe.");
        propertyId = property.id;
        assignedTo = property.userId;
      } else {
        // Las consultas generales comparten el mismo turno que los handoffs del
        // agente. Si no hay vendedores disponibles, el lead se crea igual y el
        // aviso cae en los administradores.
        await assignment.syncActiveSellers(tx, tenant.id);
        assignedTo = await assignment.chooseSeller(tx, tenant.id);
        if (assignedTo) await assignment.markAssigned(tx, assignedTo);
      }

      const lead = await tx.lead.create({
        data: {
          tenantId: tenant.id,
          propertyId,
          assignedTo,
          canal: "web",
          ...(info?{webOperation:info.operacion_id,webFingerprint:fingerprint,
            webContext:{motivo:info.motivo,origen:info.origen,sucursal:branchName??null,propiedad:data.propertySlug??null,tasacion:info.tasacion??null}}:{}),
          nombre: data.nombre,
          email: data.email ?? null,
          telefono: data.telefono ?? null,
          mensaje: data.mensaje
        }
      });

      await emitEvent(tx, "lead.created", leadPayload(lead));
      return {id:lead.id,created:true};
    }
  );
  if(result.created && info)await countEvent(tenant.id,"formulario");
  return { id: result.id };
}

const derivacionSelect = {
  id: true, motivo: true, resultado: true, asignadoAt: true, venceAt: true, reassignable: true
} satisfies Prisma.HandoffSelect;

export async function listLeads(auth: AccessClaims, f: LeadFilters) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const where = { ...leadWhere(f), ...await filtroTemperatura(tx, f.temperatura) };
    const [data, total] = await Promise.all([
      tx.lead.findMany({
        where,
        include: {
          property: { select: { id: true, titulo: true } },
          assignee: { select: { id: true, nombre: true } },
          takenBy: { select: { id: true, nombre: true } },
          // La derivación pendiente más reciente de una conversación abierta.
          // Coincide con el criterio del filtro de atención.
          conversations: {
            where: { handoffs: { some: { resultado: "pendiente" } } },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: {
              handoffs: {
                where: { resultado: "pendiente" },
                orderBy: { asignadoAt: "desc" },
                take: 1,
                select: derivacionSelect
              }
            }
          }
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (f.page - 1) * f.limit,
        take: f.limit
      }),
      tx.lead.count({ where })
    ]);
    return {
      data: data.map(({ conversations, ...lead }) => ({
        ...lead,
        derivacion: derivacionDe(conversations)
      })),
      meta: { page: f.page, limit: f.limit, total }
    };
  });
}

/**
 * Aplana la derivación pendiente del lead para el panel. `pendiente` es lo que
 * marca "necesita atención": el handoff existe y nadie lo tomó todavía.
 */
function derivacionDe(
  conversations: { handoffs: Prisma.HandoffGetPayload<{ select: typeof derivacionSelect }>[] }[]
) {
  const handoff = conversations[0]?.handoffs[0];
  if (!handoff) return null;
  return {
    id: handoff.id,
    motivo: handoff.motivo,
    pendiente: handoff.resultado === "pendiente",
    asignado_at: handoff.asignadoAt,
    vence_at: vencimientoDeDerivacion(handoff)
  };
}

/** Alta manual (consulta telefónica, visita, etc.). */
export async function createManualLead(
  auth: AccessClaims,
  data: { nombre: string; email?: string; telefono?: string; mensaje: string; propertyId?: string }
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const lead = await tx.lead.create({
      data: {
        tenantId: auth.tenantId!,
        propertyId: data.propertyId ?? null,
        assignedTo: auth.userId,
        canal: "manual",
        nombre: data.nombre,
        email: data.email ?? null,
        telefono: data.telefono ?? null,
        mensaje: data.mensaje
      }
    });
    await emitEvent(tx, "lead.created", leadPayload(lead));
    return lead;
  });
}

export async function getLead(auth: AccessClaims, id: string, incluirNotas = true) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const lead = await tx.lead.findUnique({
      where: { id },
      include: {
        property: { select: { id: true, titulo: true, operacion: true, precio: true } },
        assignee: { select: { id: true, nombre: true } },
        takenBy: { select: { id: true, nombre: true } },
        notes: incluirNotas && {
          orderBy: { createdAt: "desc" },
          include: { user: { select: { id: true, nombre: true } } }
        },
        statusHistory: {
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 20,
          include: { actor: { select: { id: true, nombre: true } } }
        },
        // Igual que en listLeads: una derivación pendiente, aplanada para el panel.
        conversations: {
          where: { handoffs: { some: { resultado: "pendiente" } } },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: {
            handoffs: {
              where: { resultado: "pendiente" },
              orderBy: { asignadoAt: "desc" },
              take: 1,
              select: derivacionSelect
            }
          }
        }
      }
    });
    if (!lead) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const { conversations, ...rest } = lead;
    return { ...rest, derivacion: derivacionDe(conversations) };
  });
}

export async function fichaDelLead(auth: AccessClaims, id: string, cursor?: string, cursorPropiedades?: string, cursorReacciones?: string, seleccion?: string, equipo?: number) {
  const tenantId = auth.tenantId!;
  return runWithContext(ctxOf(auth), async tx => {
    const rapida = await resumenFicha(tx,auth,id,seleccion);
    const ediciones = await tx.leadFichaEdicion.findMany({
      where:{tenantId,leadId:id,...(equipo && {version:{lt:equipo}})},
      orderBy:{version:"desc"},take:51,
      include:{actor:{select:{nombre:true}},busqueda:{select:{nombre:true}}}
    });
    const [mensaje, campo] = cursor?.split(":") ?? [];
    const [actual, propiedades, reacciones, filas] = await Promise.all([
      fichaVigente(tx, tenantId, id),
      compartidasDelLead(tx, tenantId, id, 50, cursorPropiedades),
      reaccionesDelLead(tx, tenantId, id, 50, { cursor: cursorReacciones }),
      tx.leadFichaCambio.findMany({
        where: { tenantId, leadId: id, ...(mensaje ? { OR: [
          { mensajeId: { lt: BigInt(mensaje) } }, { mensajeId: BigInt(mensaje), campo: { gt: campo } }
        ] } : {}) },
        select: { mensajeId: true, campo: true, valor: true, cita: true,
          mensaje: { select: { conversationId: true, createdAt: true } } },
        orderBy: [{ mensajeId: "desc" }, { campo: "asc" }], take: 51
      })
    ]);
    const historial = filas.slice(0, 50).map(fila => ({ mensaje_id: String(fila.mensajeId),
      conversacion_id: fila.mensaje.conversationId, fecha: fila.mensaje.createdAt,
      campo: fila.campo, valor: fila.valor, cita: fila.cita }));
    const ultima = historial.at(-1);
    return { actual: seleccion ? rapida.datos : actual, rapida, ediciones:ediciones.slice(0,50),
      siguiente_equipo: ediciones.length > 50 ? ediciones[49]!.version : null, propiedades_compartidas: propiedades, reacciones_propiedades: reacciones, historial,
      siguiente: filas.length > 50 && ultima ? `${ultima.mensaje_id}:${ultima.campo}` : null };
  },{isolationLevel:"RepeatableRead"});
}

/** Otra persona del equipo ya respondió o tomó este chat. */
export function atiendeOtro(chat: { estado: string; vendedorId: string | null }, userId: string) {
  return chat.estado === "humano" && chat.vendedorId !== null && chat.vendedorId !== userId;
}

/**
 * Registra la primera atención de un lead y transfiere su responsabilidad a
 * quien lo toma. No cambia la etapa comercial. El lock hace que dos tomas
 * simultáneas no puedan sobrescribir quién llegó primero.
 */
export async function takeLeadInTx(tx: Tx, auth: AccessClaims, id: string) {
  await bloquearChatsDelCanal(tx, id);
  const lead = await repo.lockLeadForTake(tx, id);
  if (!lead) throw new ApiError("NOT_FOUND", "El recurso no existe.");

  if (auth.rol === "agente" && lead.assignedTo && lead.assignedTo !== auth.userId) {
    throw new ApiError("FORBIDDEN", "La consulta está asignada a otro usuario.");
  }

  // En un chat conectado sólo entra el asignado. El administrador también puede,
  // mientras otra persona del equipo no lo esté atendiendo.
  const chats = lead.assignedTo === auth.userId ? [] : await tx.conversation.findMany({
    where: { leadId: id, channelAccountId: { not: null }, estado: { not: "cerrada" } },
    select: { estado: true, vendedorId: true }
  });
  const relevo = chats.length > 0;
  if (relevo && auth.rol !== "admin")
    throw new ApiError("FORBIDDEN", "Solo el vendedor asignado puede tomar este chat.");
  if (chats.some(c => atiendeOtro(c, auth.userId)))
    throw new ApiError("CONFLICT", "Otra persona del equipo ya está atendiendo este chat.");
  if (["ganada", "perdida"].includes(lead.estado)) throw new ApiError("CONFLICT", "La consulta ya está cerrada.");

  // Idempotencia: la primera toma es auditable y nunca se sobrescribe. El
  // permiso se valida antes para que una toma previa no habilite a un vendedor
  // ajeno a operar la conversación asociada.
  if (lead.tomadoAt && !relevo) return lead;

  const assignedTo = auth.userId;
  const tomadoAt = new Date();
  // Si ya se había respondido desde el celular, la toma original se conserva.
  const { count } = lead.tomadoAt ? await tx.lead.updateMany({ where: { id }, data: { assignedTo } })
    : await repo.markLeadTaken(tx, id, {
      tomadoAt,
      tomadoPor: auth.userId,
      tomadoOrigen: "panel",
      assignedTo
    });
  if (count === 0) throw new ApiError("CONFLICT", "La consulta ya fue tomada.");
  if (relevo) await tx.lead.updateMany({ where: { id, etapa: "con_agente" }, data: { etapa: "para_contactar" } });

  const conversation = await repo.findActiveConversation(tx, id);
  if (conversation) {
    const pending = await repo.findPendingHandoff(tx, conversation.id);
    if (pending) {
      const closed = pending.vendedorId === assignedTo ? await repo.closeHandoffAsTaken(tx, pending.id, tomadoAt)
        : await repo.rejectHandoff(tx, pending.id);
      if (closed.count === 0) {
        throw new ApiError("CONFLICT", "No se pudo cerrar la derivación pendiente.");
      }
    }
    const human = await repo.markConversationHuman(tx, conversation.id, assignedTo);
    if (human.count === 0) {
      throw new ApiError("CONFLICT", "No se pudo actualizar la conversación asociada.");
    }
  }

  const updated = await repo.findLeadAfterTake(tx, id);
  if (!updated) throw new ApiError("NOT_FOUND", "El recurso no existe.");
  await emitEvent(tx, "lead.updated", leadPayload(updated));
  return updated;
}

export async function takeLead(auth: AccessClaims, id: string) {
  return runWithContext(ctxOf(auth), (tx) => takeLeadInTx(tx, auth, id));
}

export async function updateLead(
  auth: AccessClaims,
  id: string,
  data: {
    estado?: "nueva" | "en_contacto" | "ganada" | "perdida";
    clasificacion?: "potencial" | "fantasma" | null;
    assignedTo?: string | null;
    nombre?: string;
    email?: string | null;
  }
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    if (data.assignedTo !== undefined && auth.rol !== "admin") {
      throw new ApiError("FORBIDDEN", "Solo un admin puede reasignar consultas.");
    }
    const current = await bloquearConsulta(tx, auth, id);
    if (data.estado === "ganada" || data.estado === "perdida") {
      throw new ApiError("VALIDATION_ERROR", "Para cerrar la consulta, indicá el resultado y sus detalles.");
    }
    if (data.assignedTo !== undefined && data.assignedTo !== current.assignedTo &&
        await tx.conversation.count({ where: { leadId: id, channelAccountId: { not: null }, estado: { not: "cerrada" } } }))
      throw new ApiError("CONFLICT", "La asignación de este chat se gestiona en la derivación.");
    const saleDelBot = data.clasificacion === "fantasma" && current.etapa === "con_agente" &&
      (!data.estado || data.estado === "nueva");
    const { count } = await tx.lead.updateMany({ where: { id, estado: current.estado },
      data: { ...data, ...(saleDelBot && { etapa: "para_contactar" }) } });
    if (count === 0) throw new ApiError("CONFLICT", "La consulta cambió mientras la editabas. Actualizá la página.");
    if (data.estado && data.estado !== current.estado) {
      await tx.leadStatusHistory.create({ data: {
        tenantId: auth.tenantId!, leadId: id, actorId: auth.userId,
        fromState: current.estado, toState: data.estado
      } });
    }
    // Una clasificación manual como fantasma significa que una persona ya
    // intentó contactarlo. Se silencia a Agente IA y se cancelan los vencimientos,
    // pero no se crea una asignación automática ni se cambia el vendedor.
    if (data.clasificacion === "fantasma") {
      await repo.silenceConversationForManualGhost(tx, id);
    }
    const lead = (await tx.lead.findUnique({ where: { id } }))!;
    await emitEvent(tx, "lead.updated", leadPayload(lead));
    return lead;
  });
}

export type CloseLeadInput =
  | { resultado: "ganada"; operacion: "venta" | "alquiler"; nota?: string }
  | { resultado: "perdida"; motivo: "no_califica" | "sin_respuesta" | "sin_interes" | "presupuesto" | "eligio_otra" | "otro"; nota?: string };

// Una clave reutilizada por otro vendedor puede quedar oculta por RLS.
// La restricción única sigue siendo la última garantía en ese caso.
function conflictoOperacion(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" &&
      String(error.meta?.target).includes("operacion_id")) {
    throw new ApiError("CONFLICT", "La operación corresponde a otros datos.");
  }
  throw error;
}

export async function moverEtapa(auth: AccessClaims, id: string, cambio: Cambio) {
  return medirOperacion(auth.tenantId!, "movimiento", repetida => runWithContext(ctxOf(auth), async tx => {
    const actual = await bloquearConsulta(tx, auth, id);
    const repetido = await preparar(tx, auth, actual, cambio, cambio.etapa, cambio.motivo);
    if (repetido) { repetida(); return repetido; }
    const estado = validarMovimiento(actual.etapa, cambio);
    if (cambio.etapa === "recontacto" && !actual.assignedTo)
      throw new ApiError("VALIDATION_ERROR", "Asigná un responsable antes de registrar el recontacto.");
    const lead = await tx.lead.update({
      where: { id, tenantId: actual.tenantId, etapaVersion: cambio.version },
      data: { etapa: cambio.etapa, estado }
    });
    if (lead.etapa === "recontacto" || (lead.etapa === "en_seguimiento" && actual.etapa === "para_contactar")) {
      await programarContacto(tx, lead, "manual:" + cambio.operacion_id, lead.etapaDesde);
    }
    if (estado !== actual.estado) {
      await tx.leadStatusHistory.create({ data: {
        tenantId: actual.tenantId, leadId: id, actorId: auth.userId, fromState: actual.estado, toState: estado
      } });
    }
    await emitEvent(tx, "lead.updated", leadPayload(lead));
    return resultado(lead);
  }).catch(conflictoOperacion));
}

export async function closeLead(auth: AccessClaims, id: string, input: CloseLeadInput & Partial<Operacion>) {
  return medirOperacion(auth.tenantId!, "cierre", repetida => runWithContext(ctxOf(auth), async (tx) => {
    const current = await bloquearConsulta(tx, auth, id);
    const repetido = await preparar(tx, auth, current, input, input.resultado,
      input.resultado === "ganada" ? input.operacion : input.motivo);
    if (repetido) { repetida(); return repetido; }
    const { count } = await tx.lead.updateMany({
      where: { id, estado: current.estado }, data: { estado: input.resultado }
    });
    if (count === 0) throw new ApiError("CONFLICT", "La consulta cambió mientras la cerrabas. Actualizá la página.");
    const chats = await tx.conversation.findMany({ where: { leadId: id, channelAccountId: { not: null }, estado: { not: "cerrada" } }, select: { id: true } });
    if (chats.length) {
      const ids = chats.map(c => c.id);
      await tx.conversation.updateMany({ where: { id: { in: ids } }, data: { estado: "cerrada", followupDueAt: null, followupClaimedAt: null } });
      await tx.handoff.updateMany({ where: { conversationId: { in: ids }, resultado: "pendiente" }, data: { resultado: "rechazado" } });
    }
    await tx.leadStatusHistory.create({ data: {
      tenantId: auth.tenantId!, leadId: id, actorId: auth.userId,
      fromState: current.estado, toState: input.resultado,
      operation: input.resultado === "ganada" ? input.operacion : null,
      reason: input.resultado === "perdida" ? input.motivo : null,
      note: input.nota || null
    } });
    const lead = (await tx.lead.findUnique({ where: { id } }))!;
    await emitEvent(tx, "lead.updated", leadPayload(lead));
    return input.operacion_id ? resultado(lead) : lead;
  }).catch(conflictoOperacion));
}

/** Borra la consulta (solo admin, ver policy `leads_delete`). Cascade limpia hijos. */
export async function deleteLead(auth: AccessClaims, id: string) {
  const archivos = await runWithContext(ctxOf(auth), async (tx) => {
    const claves = await tx.$queryRaw<{ storage_key: string }[]>`SELECT f.storage_key FROM conversation_files f
      JOIN conversations c ON c.id = f.conversation_id WHERE c.lead_id = ${id}::uuid`;
    const { count } = await tx.lead.deleteMany({ where: { id } });
    if (count === 0) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    return claves;
  });
  // Los archivos del chat se van con la consulta, una vez confirmado el borrado.
  for (const { storage_key } of archivos) await deletePrivateFile(storage_key).catch(() => undefined);
}

export async function addNote(auth: AccessClaims, leadId: string, nota: string) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const lead = await tx.lead.findUnique({ where: { id: leadId } });
    if (!lead) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    return tx.leadNote.create({
      data: { tenantId: auth.tenantId!, leadId, userId: auth.userId, nota },
      include: { user: { select: { id: true, nombre: true } } }
    });
  });
}

export async function leadStats(auth: AccessClaims) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const [porEstado, porCanal, porClasificacion] = await Promise.all([
      tx.lead.groupBy({ by: ["estado"], _count: { _all: true } }),
      tx.lead.groupBy({ by: ["canal"], _count: { _all: true } }),
      tx.lead.groupBy({ by: ["clasificacion"], _count: { _all: true } })
    ]);
    return {
      por_estado: Object.fromEntries(
        porEstado.map((e: { estado: string; _count: { _all: number } }) => [e.estado, e._count._all])
      ),
      por_canal: Object.fromEntries(
        porCanal.map((c: { canal: string; _count: { _all: number } }) => [c.canal, c._count._all])
      ),
      // clasificacion es nullable: los sin clasificar caen en la clave "null".
      por_clasificacion: Object.fromEntries(
        porClasificacion.map((c: { clasificacion: string | null; _count: { _all: number } }) => [
          c.clasificacion ?? "sin_clasificar",
          c._count._all
        ])
      )
    };
  });
}
