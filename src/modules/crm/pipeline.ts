import { createHash } from "node:crypto";
import { politica } from "./politica.js";
import { LeadEtapa, type Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { ajustes, ediciones, temperatura, type Valores } from "../agent/ficha-valores.js";
import { vencimientoDeDerivacion } from "../../lib/horario.js";
import { filtroTemperatura, leadWhere, type LeadFilters } from "./filters.js";

export function capacidades(auth: AccessClaims) {
  return runWithContext(auth, async tx => ({ diasCierres:(await politica(tx,auth.tenantId!)).reglas.diasCierres,
    ...await tx.tenant.findUniqueOrThrow({
    where: { id: auth.tenantId! },
    select: { crmLectura: true, crmEscritura: true, crmFichaEditable: true, crmAutomatizaciones: true, crmAvisos: true }
  }) }));
}

export async function exigirPipeline(tx: Tx, tenantId: string, escritura = false) {
  const tenant = await tx.tenant.findFirst({
    where: { id: tenantId, estado: "activo", crmLectura: true, ...(escritura && { crmEscritura: true }) },
    select: { id: true }
  });
  if (!tenant) throw new ApiError("FORBIDDEN", "El tablero no está habilitado para esta operación.");
}

const cursorSchema = z.object({
  id: z.string().uuid(), fecha: z.string().datetime(), grupo: z.string()
}).strict();

export const pagina = z.object({
  cursor: z.string().max(256).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(15)
});
type Pagina = z.infer<typeof pagina>;

// Una página pertenece al usuario, filtros y columna que la originaron.
// La consulta vuelve a aplicar RLS aunque el cliente modifique el cursor.
function ambito(auth: AccessClaims, ...partes: unknown[]) {
  return createHash("sha256").update(JSON.stringify([auth.tenantId, auth.userId, auth.rol, ...partes])).digest("base64url");
}

function leerCursor(p: Pagina, grupo?: string) {
  if (!p.cursor) return;
  try {
    const c = cursorSchema.parse(JSON.parse(Buffer.from(p.cursor, "base64url").toString()));
    if (c.grupo === grupo) return { id: c.id, fecha: new Date(c.fecha) };
  } catch { /* no exponer el contenido del cursor */ }
  throw new ApiError("VALIDATION_ERROR", "Cursor inválido para esta página.");
}

function siguiente(id: string, fecha: Date, grupo: string) {
  return Buffer.from(JSON.stringify({ id, fecha, grupo })).toString("base64url");
}

// Resolver las relaciones para el conjunto de IDs visibles, nunca por tarjeta.
async function tarjetas(tx: Tx, ids: string[], auth: AccessClaims) {
  const filas = await tx.lead.findMany({
    where: { tenantId: auth.tenantId, id: { in: ids } },
    select: {
      id: true, nombre: true, canal: true, estado: true, clasificacion: true, tomadoAt: true, fichaAnterior:true,
      etapa: true, etapaDesde: true, etapaEstimada: true, etapaVersion: true, recontactoVenceAt: true,
      assignedTo: true, assignee: { select: { id: true, nombre: true } },
      property: { select: { id: true, titulo: true, estado: true } },
      conversations: {
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: 1,
        select: { id: true, temperatura: true, intencion: true, zonas: true, ciudad: true, tipoPropiedad: true,
          moneda: true, presupuestoMin: true, presupuestoMax: true }
      },
      martinaBusquedas: { where: { principal: true, activa: true },
        select: { conversationId: true, criterios: true, siguientePaso: true, fechaPaso: true } },
      _count: { select: { martinaBusquedas: { where: { principal:false, activa:true } } } },

    }
  });
  const pendientes = await tx.$queryRaw<{ lead_id: string; asignadoAt: Date; venceAt: Date | null; reassignable: boolean }[]>`
    SELECT DISTINCT ON (c.lead_id) c.lead_id,h.asignado_at AS "asignadoAt",h.vence_at AS "venceAt",
      h.reasignable AS reassignable FROM conversations c
      JOIN handoffs h ON h.conversation_id=c.id AND h.tenant_id=c.tenant_id
    WHERE c.tenant_id=${auth.tenantId}::uuid AND c.lead_id=ANY(${ids}::uuid[]) AND h.resultado='pendiente'
    ORDER BY c.lead_id,h.asignado_at DESC,h.id DESC`;
  const avisos = new Map(pendientes.map(p => [p.lead_id, p]));
  const cambios = await ediciones(tx,auth.tenantId!,ids);
  const pruebas = await tx.$queryRaw<{lead_id:string;campo:string;valor:Prisma.JsonValue;conversation_id:string}[]>`
    SELECT DISTINCT ON (f.lead_id,f.campo,m.conversation_id) f.lead_id,f.campo,f.valor,m.conversation_id
    FROM lead_ficha_cambios f JOIN conversation_messages m ON m.id=f.mensaje_id
    WHERE f.tenant_id=${auth.tenantId}::uuid AND f.lead_id=ANY(${ids}::uuid[])
      AND f.campo IN ('operacion','zonas','tipo_propiedad','ciudad','moneda','presupuesto_min','presupuesto_max','proximo_paso_sugerido')
    ORDER BY f.lead_id,f.campo,m.conversation_id,f.mensaje_id DESC`;
  return new Map(filas.map(({ conversations, martinaBusquedas, _count, property, assignedTo, fichaAnterior, ...l }) => {
    const perfil = conversations[0], aviso = avisos.get(l.id);
    const principal = martinaBusquedas.find(b=>b.conversationId===perfil?.id);
    const cambiosLead = cambios.filter(c => c.lead_id === l.id);
    const datos: Valores = { operacion:perfil?.intencion ?? null, tipo_propiedad:perfil?.tipoPropiedad ?? [],
      ciudad:perfil?.ciudad ?? null, zonas:perfil?.zonas ?? [], moneda:perfil?.moneda ?? null,
      presupuesto_min:perfil?.presupuestoMin?.toNumber() ?? null, presupuesto_max:perfil?.presupuestoMax?.toNumber() ?? null,
      ...fichaAnterior as Valores, ...principal?.criterios as Valores,
      ...Object.fromEntries(pruebas.filter(p=>p.lead_id===l.id && p.conversation_id===perfil?.id).map(p=>[p.campo,p.valor])),
      ...ajustes(cambiosLead) };
    const sugerido = datos.proximo_paso_sugerido;
    return [l.id, {
      ...l, puedeMover: auth.rol === "admin" || assignedTo === auth.userId,
      property: property?.estado === "borrador" ? null : property,
      temperatura: temperatura(cambiosLead,perfil), atencion: Boolean(aviso),
      otrasBusquedas:_count.martinaBusquedas, pasoSugerido:!principal?.siguientePaso && !principal?.fechaPaso && typeof sugerido === "string",
      venceAt: aviso ? vencimientoDeDerivacion(aviso) : l.recontactoVenceAt,
      operacion: datos.operacion, tipos:datos.tipo_propiedad ?? [], zonas:datos.zonas ?? [],
      ciudad:datos.ciudad, presupuestoMin:datos.presupuesto_min, presupuestoMax:datos.presupuesto_max, moneda:datos.moneda,
      siguientePaso: principal?.siguientePaso || (!principal?.fechaPaso && typeof sugerido === "string" ? sugerido : null),
      fechaPaso: principal?.fechaPaso?.toISOString().slice(0, 10) ?? null
    }] as const;
  }));
}

export function propiedadesDeConsultas(auth: AccessClaims) {
  return runWithContext(auth, tx => tx.property.findMany({
    where: { tenantId: auth.tenantId, estado: { not: "borrador" },
      leads: { some: leadWhere({ excluirAgenteWeb: true, page: 1, limit: 1 }) } },
    select: { id: true, titulo: true }, orderBy: [{ titulo: "asc" }, { id: "asc" }]
  }));
}

export function pipeline(auth: AccessClaims, f: LeadFilters, p: Pagina & { cierres: "todos" | "recientes" }) {
  const grupo = (etapa: LeadEtapa) => ambito(auth, "pipeline", p.cierres, { ...f, etapa, limit: undefined, page: undefined });
  const cursor = leerCursor(p, f.etapa && grupo(f.etapa));
  return runWithContext(auth, async tx => {
    await exigirPipeline(tx, auth.tenantId!);
    const desde = p.cierres === "recientes" ? new Date(Date.now() - (await politica(tx,auth.tenantId!)).reglas.diasCierres * 86400000) : null;
    const where: Prisma.LeadWhereInput = {
      ...leadWhere(f), ...await filtroTemperatura(tx, f.temperatura), tenantId: auth.tenantId,
      ...(desde && { AND: [{ OR: [
        { estado: { notIn: ["ganada", "perdida"] } }, { etapaDesde: { gte: desde } }
      ] }] })
    };
    const grupos = await tx.lead.groupBy({ by: ["etapa"], where, _count: true });
    const etapas = f.etapa ? [f.etapa] : Object.values(LeadEtapa);
    const paginas = await Promise.all(etapas.map(async etapa => {
      const total = grupos.find(g => g.etapa === etapa)?._count ?? 0;
      const filas = total ? await tx.lead.findMany({
        where: { AND: [where, { etapa }, ...(cursor ? [{ OR: [
          { etapaDesde: { lt: cursor.fecha } }, { etapaDesde: cursor.fecha, id: { lt: cursor.id } }
        ] }] : [])] },
        select: { id: true, etapaDesde: true },
        orderBy: [{ etapaDesde: "desc" }, { id: "desc" }], take: p.limit + 1
      }) : [];
      const fin = filas[p.limit - 1];
      return { etapa, total, ids: filas.slice(0, p.limit).map(l => l.id),
        siguiente: filas.length > p.limit && fin ? siguiente(fin.id, fin.etapaDesde, grupo(etapa)) : null };
    }));
    const porId = await tarjetas(tx, paginas.flatMap(col => col.ids), auth);
    const columnas = paginas.map(({ ids, ...col }) => ({ ...col, tarjetas: ids.map(id => porId.get(id)!) }));
    return { columnas, cierres_desde: desde };
  }, { isolationLevel: "RepeatableRead" });
}

export function actividad(auth: AccessClaims, id: string, p: Pagina) {
  const grupo = ambito(auth, "actividad", id);
  const cursor = leerCursor(p, grupo);
  return runWithContext(auth, async tx => {
    await exigirPipeline(tx, auth.tenantId!);
    const lead = await tx.lead.findFirst({
      where: { id, tenantId: auth.tenantId, ...(auth.rol === "agente" && { assignedTo: auth.userId }) },
      select: { id: true }
    });
    if (!lead) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const rows = await tx.leadMovimiento.findMany({
      where: { tenantId: auth.tenantId, leadId: id, ...(cursor && { OR: [
        { fecha: { lt: cursor.fecha } }, { fecha: cursor.fecha, id: { lt: cursor.id } }
      ] }) },
      select: { id: true, fecha: true, version: true, anterior: true, etapa: true, motivo: true,
        actorId: true, origen: true, evento: true },
      orderBy: [{ fecha: "desc" }, { id: "desc" }], take: p.limit + 1
    });
    const fin = rows[p.limit - 1];
    return { data: rows.slice(0, p.limit),
      siguiente: rows.length > p.limit && fin ? siguiente(fin.id, fin.fecha, grupo) : null };
  });
}
