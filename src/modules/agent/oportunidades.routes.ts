import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { runWithContext } from "../../lib/prisma.js";
import { ApiError } from "../../lib/errors.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { programarContacto } from "../crm/seguimiento.js";
import { aceptarRespuesta } from "./respuestas-vendedor.js";
import { busquedaSchema, contextoPanel, hiloDelLead, panelBusquedas, textoOferta } from "./busquedas.js";

export const oportunidadesRoutes = Router();
const base = "/leads/:lead/busquedas";
const uuid = z.string().uuid();
oportunidadesRoutes.use(base, requireAuth, requireRole("admin", "agente"));
oportunidadesRoutes.get(base, async (req, res) => {
  res.json(await panelBusquedas(req.auth!, uuid.parse(req.params.lead)));
});
oportunidadesRoutes.post(base, async (req, res) => {
  const auth = req.auth!,
    lead = uuid.parse(req.params.lead),
    body = busquedaSchema.parse(req.body);
  const [busqueda] = await runWithContext(contextoPanel(auth), async (tx) => {
    const chat = await hiloDelLead(tx, lead, true);
    return tx.$queryRaw<
      { id: string }[]
    >`INSERT INTO martina_busquedas(tenant_id,lead_id,conversation_id,nombre,criterios,siguiente_paso,fecha_paso)
      VALUES(${auth.tenantId}::uuid,${lead}::uuid,${chat.id}::uuid,${body.nombre},${JSON.stringify(body.criterios)}::jsonb,
      ${body.siguiente_paso ?? null},${body.fecha_paso ?? null}::date) RETURNING id`;
  });
  res.status(201).json(busqueda);
});
oportunidadesRoutes.patch(base + "/:id", async (req, res) => {
  const auth = req.auth!,
    lead = uuid.parse(req.params.lead),
    id = uuid.parse(req.params.id);
  const body = busquedaSchema.partial().extend({ activa: z.boolean().optional() }).strict().parse(req.body);
  await runWithContext(contextoPanel(auth), async (tx) => {
    const chat = await hiloDelLead(tx, lead, true);
    const n =
      await tx.$executeRaw`UPDATE martina_busquedas SET activa=coalesce(${body.activa ?? null}::boolean,activa),
      nombre=coalesce(${body.nombre ?? null},nombre),
      ${body.criterios ? Prisma.sql`criterios=${JSON.stringify(body.criterios)}::jsonb,` : Prisma.empty}
      siguiente_paso=CASE WHEN ${"siguiente_paso" in body} THEN ${body.siguiente_paso ?? null} ELSE siguiente_paso END,
      fecha_paso=CASE WHEN ${"fecha_paso" in body} THEN ${body.fecha_paso ?? null}::date ELSE fecha_paso END
      WHERE id=${id}::uuid AND lead_id=${lead}::uuid AND conversation_id=${chat.id}::uuid AND (NOT principal OR ${!body.criterios})`;
    if (!n)
      throw new ApiError(
        "CONFLICT",
        "Verificá la búsqueda. Los criterios de la ficha se actualizan desde la conversación.",
      );
  });
  res.status(204).end();
});
oportunidadesRoutes.post(base + "/ofertas/:id/:accion", async (req, res) => {
  const auth = req.auth!,
    lead = uuid.parse(req.params.lead),
    id = uuid.parse(req.params.id);
  const accion = z.enum(["descartar", "enviar"]).parse(req.params.accion);
  const envio = await runWithContext(contextoPanel(auth), async (tx) => {
    const chat = await hiloDelLead(tx, lead, true);
    if (accion === "descartar") {
      const n =
        await tx.$executeRaw`UPDATE martina_oportunidades SET descartada_at=coalesce(descartada_at,now())
        WHERE id=${id}::uuid AND conversation_id=${chat.id}::uuid`;
      if (!n) throw new ApiError("NOT_FOUND", "La oportunidad no existe.");
      return null;
    }
    if (!chat.permisoNovedades || chat.vendedorId !== auth.userId)
      throw new ApiError("FORBIDDEN", "Se requieren la asignación vigente y el permiso del lead.");
    const [o] = await tx.$queryRaw<
      { titulo: string; slug: string }[]
    >`SELECT m.titulo,m.slug FROM martina_coincidencias m
      JOIN martina_oportunidades o USING(tenant_id,conversation_id,busqueda_id,propiedad_id)
      WHERE o.id=${id}::uuid AND m.lead_id=${lead}::uuid AND o.descartada_at IS NULL`;
    if (!o) throw new ApiError("CONFLICT", "La oferta dejó de estar disponible.");
    const h = await tx.handoff.findFirst({
      where: { conversationId: chat.id },
      orderBy: [{ asignadoAt: "desc" }, { id: "desc" }],
    });
    return {
      chat: chat.id,
      asignacion: h?.id ?? null,
      contenido: (await textoOferta(tx, auth.tenantId!, o.titulo, o.slug)).texto,
    };
  });
  if (!envio) {
    res.status(204).end();
    return;
  }
  res
    .status(202)
    .json(
      await aceptarRespuesta(
        auth,
        envio.chat,
        { contenido: envio.contenido, operacion_id: id, asignacion_id: envio.asignacion },
        id,
      ),
    );
});

oportunidadesRoutes.post(base + "/avances", async (req, res) => {
  const auth = req.auth!,
    lead = uuid.parse(req.params.lead);
  const b = z
    .object({
      id: uuid,
      etapa: z.enum(["contacto", "visita_agendada", "visita_realizada", "reserva"]),
      oportunidad_id: uuid.nullable().optional(),
      nota: z.string().trim().max(500).optional(),
    })
    .strict()
    .parse(req.body);
  await runWithContext(contextoPanel(auth), async (tx) => {
    const inicial = await hiloDelLead(tx, lead, true);
    await tx.$queryRaw`SELECT id FROM conversations WHERE id=${inicial.id}::uuid FOR UPDATE`;
    const c = await hiloDelLead(tx,lead,true);
    if (c.id !== inicial.id || c.vendedorId !== auth.userId || c.lead.assignedTo !== auth.userId || c.estado !== "humano")
      throw new ApiError("CONFLICT", "Tomá la consulta para registrar su avance.");
    if (b.oportunidad_id) {
      const [enviada] = await tx.$queryRaw<
        { id: string }[]
      >`SELECT o.id FROM martina_oportunidades o JOIN conversation_messages m
        ON m.conversation_id=o.conversation_id AND m.meta->>'oportunidad_id'=o.id::text
        WHERE o.id=${b.oportunidad_id}::uuid AND o.conversation_id=${c.id}::uuid AND (m.rol='agente_ia' OR m.aceptado_at IS NOT NULL) LIMIT 1`;
      if (!enviada) throw new ApiError("CONFLICT", "Elegí una oferta enviada en este chat.");
    }
    const creado = await tx.$executeRaw`INSERT INTO martina_avances(id,tenant_id,conversation_id,actor_id,oportunidad_id,etapa,nota)
      VALUES(${b.id}::uuid,${auth.tenantId}::uuid,${c.id}::uuid,${auth.userId}::uuid,${b.oportunidad_id ?? null}::uuid,${b.etapa},${b.nota ?? null}) ON CONFLICT DO NOTHING`;
    const [guardado] =
      (await tx.$queryRaw`SELECT id FROM martina_avances WHERE id=${b.id}::uuid AND conversation_id=${c.id}::uuid AND actor_id=${auth.userId}::uuid
      AND etapa=${b.etapa} AND nota IS NOT DISTINCT FROM ${b.nota ?? null} AND oportunidad_id IS NOT DISTINCT FROM ${b.oportunidad_id ?? null}::uuid`) as {
        id: string;
      }[];
    if (creado && b.etapa === "contacto") {
      await tx.$queryRaw`SELECT id FROM leads WHERE id=${lead}::uuid FOR UPDATE`;
      const actual = await tx.lead.findUniqueOrThrow({ where: { id: lead } });
      if (actual.etapa === "en_seguimiento") await programarContacto(tx, actual, "avance:" + b.id, new Date());
    }
    if (!guardado) throw new ApiError("CONFLICT", "La operación pertenece a otro avance.");
  });
  res.status(201).json({ id: b.id });
});
