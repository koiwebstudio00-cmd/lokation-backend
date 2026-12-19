import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { campos, validadores } from "../agent/ficha.js";
import { criterios, ediciones, faltantes, temperatura, type Valores } from "../agent/ficha-valores.js";
import { resumenSchema } from "../agent/resumen.js";
import { compartidasDelLead } from "../agent/propiedades-compartidas.js";
import { reaccionesDelLead } from "../agent/reacciones.js";
import { bloquearConsulta } from "./movimientos.js";

const orden = [{ updatedAt: "desc" }, { id: "desc" }] as const;
type Fuente = { origen: string; fecha?: Date; mensaje_id?: string; cita?: string;
  motivo?: string; actor?: string | null; version?: number };
type Evidencia = { campo: string; valor: Prisma.JsonValue; cita: string; mensaje_id: string; fecha: Date };

export async function resumenFicha(tx: Tx, auth: AccessClaims, id: string, seleccion?: string) {
  const tenantId = auth.tenantId!;
  const lead = await tx.lead.findFirst({
    where: { tenantId, id, ...(auth.rol === "agente" && { assignedTo: auth.userId }) },
    select: { nombre: true, estado: true, etapa: true, etapaVersion: true, fichaAnterior: true, createdAt: true,
      property: { select: { id: true, titulo: true, estado: true } },
      tenant: { select: { crmFichaEditable: true, crmEscritura: true } },
      conversations: { orderBy: [...orden], take: 1, select: { id: true, temperatura: true, resumen: true, resumenAt: true,
        intencion: true, tipoPropiedad: true, zonas: true, ciudad: true, dormitoriosMin: true,
        moneda: true, presupuestoMin: true, presupuestoMax: true } } }
  });
  if (!lead) throw new ApiError("NOT_FOUND","La consulta no está disponible.");
  const chat = lead.conversations[0];
  const busquedas = chat ? await tx.martinaBusqueda.findMany({
    where: { leadId: id, tenantId, conversationId: chat.id },
    select: { id: true, nombre: true, principal: true, activa: true, creadaAt: true },
    orderBy: [{ principal: "desc" }, { creadaAt: "asc" }, { id: "asc" }]
  }) : [];
  const b = busquedas.find(item => seleccion ? item.id === seleccion : item.principal);
  if (seleccion && !b) throw new ApiError("NOT_FOUND","La búsqueda no pertenece al hilo actual.");
  const adicional = b && !b.principal ? b.id : null;
  const busqueda = b ? await tx.martinaBusqueda.findUnique({ where: { id: b.id },
    select: { criterios: true, siguientePaso: true, fechaPaso: true } }) : null;
  const cambios = await ediciones(tx, tenantId, [id]);
  const datos: Valores = {};
  const fuentes: Record<string, Fuente> = {};
  function poner(campo: string, valor: Prisma.JsonValue, fuente: Fuente) {
    if (!Object.hasOwn(validadores,campo) && campo !== "temperatura") return;
    datos[campo] = valor;
    fuentes[campo] = fuente;
  }
  poner("nombre",lead.nombre,{ origen:"Consulta",fecha:lead.createdAt });
  const resumen = resumenSchema.safeParse(chat?.resumen).data;
  const inferidos = { estado_conversacion: resumen?.estado_conversacion, proximo_paso_sugerido: resumen?.proximo_paso_sugerido,
    urgencia: resumen?.urgencia, forma_de_pago: resumen?.forma_de_pago, operacion: chat?.intencion,
    tipo_propiedad: chat?.tipoPropiedad, ciudad: chat?.ciudad, zonas: chat?.zonas, requisitos: resumen?.requisitos_busqueda,
    dormitorios_min: chat?.dormitoriosMin, presupuesto_min: chat?.presupuestoMin?.toNumber(),
    presupuesto_max: chat?.presupuestoMax?.toNumber(), moneda: chat?.moneda };
  for (const [k,v] of Object.entries(inferidos)) {
    if (v != null && (!Array.isArray(v) || v.length) && !(adicional && (criterios.includes(k) || k === "proximo_paso_sugerido")))
      poner(k,v,{ origen:"Inferencia de Martina", fecha:chat?.resumenAt ?? undefined });
  }
  if (!adicional && lead.fichaAnterior && typeof lead.fichaAnterior === "object") {
    for (const [k,v] of Object.entries(lead.fichaAnterior)) if (v !== undefined) poner(k,v,{origen:"Ficha anterior"});
  }
  if (busqueda?.criterios && typeof busqueda.criterios === "object") {
    for (const [k,v] of Object.entries(busqueda.criterios)) if (v !== undefined) poner(k,v,{origen:b!.nombre,fecha:b!.creadaAt});
  }
  const fuente = adicional ? Prisma.sql`
    SELECT campo,valor,cita,mensaje_id FROM martina_evidencias_busqueda
    WHERE tenant_id=${tenantId}::uuid AND busqueda_id=${adicional}::uuid` : Prisma.sql`
    SELECT campo,valor,cita,mensaje_id FROM lead_ficha_cambios
    WHERE tenant_id=${tenantId}::uuid AND lead_id=${id}::uuid`;
  const pruebas = await tx.$queryRaw<Evidencia[]>`
    SELECT DISTINCT ON (f.campo) f.campo,f.valor,f.cita,f.mensaje_id::text,m.created_at AS fecha
    FROM (${fuente}) f JOIN conversation_messages m ON m.id=f.mensaje_id
    WHERE m.tenant_id=${tenantId}::uuid AND m.conversation_id=${chat?.id ?? null}::uuid
    ORDER BY f.campo,f.mensaje_id DESC`;
  for (const p of pruebas) poner(p.campo,p.valor,{origen:"Interesado",fecha:p.fecha,cita:p.cita,mensaje_id:p.mensaje_id});
  if (chat) poner("temperatura",temperatura(cambios,chat),{origen:chat.temperatura ? "Inferencia de Martina" : "Sin evaluar"});
  for (const c of cambios) {
    if (c.accion !== "corregir" || (c.conversation_id && c.conversation_id !== chat?.id)) continue;
    if (criterios.includes(c.campo) ? c.busqueda_id !== adicional : c.busqueda_id !== null) continue;
    if (adicional && c.campo === "proximo_paso_sugerido") continue;
    poner(c.campo,c.valor,{origen:"Equipo",actor:c.actor,motivo:c.motivo,fecha:c.fecha,version:c.version});
  }
  const compromiso = busqueda?.siguientePaso || null;
  return {
    version: Math.max(0,...cambios.map(c => c.version)), datos, fuentes, falta: faltantes(datos),
    editable: lead.tenant.crmFichaEditable && !["ganada","perdida"].includes(lead.estado),
    puede_mover: lead.tenant.crmEscritura, etapa:lead.etapa, etapa_version:lead.etapaVersion,
    conversacion_id: chat?.id ?? null, busqueda_id: adicional, busquedas,
    origen: lead.property?.estado === "borrador" ? null : lead.property,
    compromiso, fecha: busqueda?.fechaPaso?.toISOString().slice(0,10) ?? null,
    paso: compromiso ?? (busqueda?.fechaPaso ? null : datos.proximo_paso_sugerido ?? null),
    compartidas: (await compartidasDelLead(tx,tenantId,id,3)).data,
    reacciones: (await reaccionesDelLead(tx,tenantId,id,3,{conversacionId:chat?.id})).data
  };
}

export function fichaRapida(auth: AccessClaims,id: string, seleccion?: string) {
  return runWithContext(auth, tx => resumenFicha(tx,auth,id,seleccion), {isolationLevel:"RepeatableRead"});
}

export const edicionSchema = z.object({
  version:z.number().int().min(0), campo:z.enum([...campos,"temperatura"]),
  busqueda_id:z.string().uuid().nullable().optional(), accion:z.enum(["corregir","liberar"]),
  motivo:z.string().trim().min(1).max(300), valor:z.unknown().optional()
}).strict().superRefine((d,ctx) => {
  const regla = d.campo === "temperatura" ? z.enum(["fria","tibia","caliente"]).nullable() : validadores[d.campo];
  if ((d.accion === "corregir" && !regla.safeParse(d.valor).success) ||
      (d.accion === "liberar" && d.valor != null) || (d.busqueda_id && !criterios.includes(d.campo)))
    ctx.addIssue({code:"custom",message:"Valor o alcance inválido para el campo.",path:["valor"]});
});

export async function editarFicha(auth:AccessClaims,id:string,d:z.infer<typeof edicionSchema>) {
  const tenantId = auth.tenantId!;
  return runWithContext(auth,async tx => {
    // Mismo orden que la extracción y la toma. Releer responsable y versión bajo lock.
    await tx.$queryRaw`SELECT id FROM conversations WHERE tenant_id=${tenantId}::uuid AND lead_id=${id}::uuid ORDER BY id FOR UPDATE`;
    const lead = await bloquearConsulta(tx,auth,id);
    if (["ganada","perdida"].includes(lead.estado)) throw new ApiError("CONFLICT","La consulta está cerrada.");
    const t = await tx.tenant.findUniqueOrThrow({where:{id:tenantId},select:{crmFichaEditable:true}});
    if (!t.crmFichaEditable) throw new ApiError("FORBIDDEN","La edición de fichas está deshabilitada.");
    const chat = await tx.conversation.findFirst({where:{tenantId,leadId:id},orderBy:[...orden],select:{id:true}});
    const conversationId = d.campo === "temperatura" ? chat?.id ?? null : null;
    if (!chat && d.campo === "temperatura") throw new ApiError("CONFLICT","No hay conversación para evaluar.");
    const busquedaId = d.busqueda_id ?? null;
    const busqueda = chat && criterios.includes(d.campo) ? await tx.martinaBusqueda.findFirst({
      where:{tenantId,leadId:id,conversationId:chat.id,...(busquedaId ? {id:busquedaId,principal:false} : {principal:true})}
    }) : null;
    if (busquedaId && !busqueda) throw new ApiError("NOT_FOUND","La búsqueda no pertenece a esta consulta.");
    const anteriores = await ediciones(tx,tenantId,[id]);
    if (Math.max(0,...anteriores.map(a => a.version)) !== d.version)
      throw new ApiError("CONFLICT","La ficha cambió. Actualizala antes de editar.");
    if (d.accion === "liberar" && !anteriores.some(a => a.accion==="corregir" && a.campo===d.campo &&
      a.busqueda_id===busquedaId && a.conversation_id===conversationId))
      throw new ApiError("CONFLICT","El campo no tiene una corrección vigente.");
    const valor = d.accion==="liberar" || d.valor===null ? Prisma.JsonNull :
      d.campo === "temperatura" ? String(d.valor) : validadores[d.campo].parse(d.valor);
    await tx.leadFichaEdicion.create({data:{tenantId,leadId:id,version:d.version+1,busquedaId,conversationId,
      campo:d.campo,actorId:auth.userId,accion:d.accion,valor,motivo:d.motivo}});
    if (busqueda) {
      await tx.$executeRaw`UPDATE martina_busquedas SET criterios=coalesce(criterios_fuente,criterios)
        WHERE id=${busqueda.id}::uuid AND tenant_id=${tenantId}::uuid`;
    }
    if (d.accion === "corregir" && d.campo.startsWith("presupuesto_")) {
      const {datos} = await resumenFicha(tx,auth,id,busquedaId ?? undefined);
      if (typeof datos.presupuesto_min === "number" && typeof datos.presupuesto_max === "number" &&
        datos.presupuesto_min > datos.presupuesto_max) throw new ApiError("VALIDATION_ERROR","El mínimo supera el máximo.");
    }
    return {version:d.version+1};
  });
}
