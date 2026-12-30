import express, { type Request } from "express";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { exigirEspacio } from "../../lib/espacio.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { requirePortal } from "./portal.js";
import { runWithRentalContext } from "./management-context.js";
import { searchFilter } from "./search.js";
import type { RlsContext, Tx } from "../../lib/prisma.js";
import { sealTransfer } from "../../lib/file-transfer-tickets.js";
import { ACCESS_COOKIE } from "../../lib/cookies.js";
import {
  deleteRentalPdf,
  detectRequestFile,
  readRentalPdf,
  savePrivateFile,
} from "../../lib/rental-documents-storage.js";
import { enviarCorreo } from "../avisos/correos.js";

export const requestRoutes = express.Router();
const uuid = z.string().uuid();
const kinds = z.enum(["reparacion", "consulta", "reclamo", "otro"]);
const priorities = z.enum(["baja", "normal", "alta", "urgente"]);
const statuses = z.enum([
  "nueva",
  "en_curso",
  "esperando_cliente",
  "resuelta",
  "cancelada",
]);
const prefix = ["/rental-requests", "/portal/:slug/solicitudes"];
const paths = (suffix: string) => prefix.map((path) => path + suffix);
requestRoutes.use(prefix[0]!, requireAuth, requireRole("admin", "agente"));
requestRoutes.use(prefix[1]!, requirePortal);
function context(
  req: Request,
): RlsContext & { tenantId: string; userId: string } {
  if (req.portal)
    return {
      tenantId: req.portal.tenantId,
      userId: req.portal.accountId,
      rol: "portal",
    };
  if (!req.auth?.tenantId)
    throw new ApiError("FORBIDDEN", "Se requiere una inmobiliaria.");
  return { ...req.auth, tenantId: req.auth.tenantId };
}
const missing = () => new ApiError("NOT_FOUND", "Solicitud no disponible.");
const message = z.object({
  body: z.string().trim().max(5000).default(""),
  internal: z.boolean().default(false),
  attachments: z.array(uuid).max(10).default([]),
});
type Message = z.infer<typeof message>;
type Item = {
  id: string;
  title: string;
  number: number;
  code: string;
  status: string;
  property_id: string;
  contract_id: string | null;
  priority: string;
};
async function append(
  tx: Tx,
  ctx: ReturnType<typeof context>,
  id: string,
  input: Message,
  entry?: Record<string, unknown>,
) {
  if (!input.body && !input.attachments.length)
    throw new ApiError(
      "VALIDATION_ERROR",
      "Escribí un mensaje o adjuntá un archivo.",
    );
  if (ctx.rol === "portal" && input.internal)
    throw new ApiError("FORBIDDEN", "Operación reservada al equipo.");
  const [row] = await tx.$queryRaw<
    { id: string }[]
  >`INSERT INTO rental_request_messages(tenant_id,request_id,author_user_id,author_account_id,body,internal,event,created_at,kind)
    VALUES(${ctx.tenantId}::uuid,${id}::uuid,${ctx.rol === "portal" ? null : ctx.userId}::uuid,${ctx.rol === "portal" ? ctx.userId : null}::uuid,${input.body},${input.internal},${entry ? JSON.stringify(entry) : null}::jsonb,clock_timestamp(),${entry && entry.section !== "pedido" ? "evento" : "mensaje"}) RETURNING id`;
  for (const file of input.attachments) {
    const attached =
      await tx.$executeRaw`WITH upload AS (DELETE FROM rental_request_uploads WHERE id=${file}::uuid RETURNING *)
      INSERT INTO rental_request_attachments(id,tenant_id,message_id,storage_key,mime,size,original_name)
      SELECT id,tenant_id,${row!.id}::uuid,storage_key,mime,size,original_name FROM upload`;
    if (!attached)
      throw new ApiError(
        "VALIDATION_ERROR",
        "El archivo no está disponible para este mensaje.",
      );
  }
  if (input.internal) return null;
  const [notice] = await tx.$queryRaw<
    { email: string | null }[]
  >`SELECT request_notice_address(${id}::uuid) AS email`;
  return notice?.email;
}
async function notify(email: string | null | undefined, item: Item, tenantId?: string) {
  if (email)
    await enviarCorreo({
      to: email,
      subject: `Solicitud ${item.code} · ${item.title}`,
      text: "Se actualizó tu solicitud de alquiler.",
    }, { tipo: "portal", tenantId });
}
// Plan 2 §3.4: la conversación es con el inquilino. Si la cargó el equipo sin
// indicar quién la pidió, se muestra el inquilino del contrato.
const requester = Prisma.sql`coalesce((SELECT nombre FROM rental_people WHERE id=r.requested_by_person_id),(SELECT person.nombre FROM rental_portal_accesses a JOIN rental_people person ON person.id=a.person_id WHERE a.tenant_id=r.tenant_id AND a.account_id=r.portal_account_id ORDER BY a.active DESC,a.created_at DESC LIMIT 1),CASE WHEN r.portal_account_id IS NULL THEN 'Sin identificar' ELSE 'Cliente' END)`;
const listQuery = z.object({
  status: z.union([statuses, z.literal("abiertas")]).optional(),
  type: kinds.optional(),
  priority: priorities.optional(),
  property_id: uuid.optional(),
  contract_id: uuid.optional(),
  assignee: z.union([uuid, z.literal("mias")]).optional(),
  view: z.enum(["hoy", "sin_asignar"]).optional(),
  awaiting_team: z.enum(["true", "false"]).optional(),
  /** Plan 2 §3.4: solicitudes de una persona (quien la pidió o el inquilino del contrato). */
  person_id: uuid.optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(24),
  q: z.string().trim().max(120).optional(),
});
/** Persona que pidió la solicitud: la indicada, la del acceso al portal o el inquilino del contrato. */
const requesterId = Prisma.sql`coalesce(r.requested_by_person_id,(SELECT a.person_id FROM rental_portal_accesses a WHERE a.tenant_id=r.tenant_id AND a.account_id=r.portal_account_id ORDER BY a.active DESC,a.created_at DESC LIMIT 1),(SELECT c.tenant_person_id FROM rental_contracts c WHERE c.id=r.contract_id))`;
requestRoutes.get(prefix, async (req, res) => {
  const q = listQuery.parse(req.query),
    ctx = context(req),
    filters = [Prisma.sql`true`];
  if (q.status)
    filters.push(
      q.status === "abiertas"
        ? Prisma.sql`r.status NOT IN ('resuelta','cancelada')`
        : Prisma.sql`r.status=${q.status}`,
    );
  if (q.type) filters.push(Prisma.sql`r.type=${q.type}`);
  if (q.priority) filters.push(Prisma.sql`r.priority=${q.priority}`);
  if (q.property_id)
    filters.push(Prisma.sql`r.property_id=${q.property_id}::uuid`);
  if (q.contract_id)
    filters.push(Prisma.sql`r.contract_id=${q.contract_id}::uuid`);
  if (q.assignee)
    filters.push(
      Prisma.sql`r.assignee_user_id=${q.assignee === "mias" ? ctx.userId : q.assignee}::uuid`,
    );
  if (q.view && ctx.rol === "portal") throw missing();
  if (q.view === "hoy") filters.push(Prisma.sql`r.follow_up <= (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date`);
  if (q.view === "sin_asignar") filters.push(Prisma.sql`r.assignee_user_id IS NULL`);
  if (q.awaiting_team)
    filters.push(Prisma.sql`r.awaiting_team=${q.awaiting_team === "true"}`);
  // Nombre de quien la pidió o del inquilino, DNI o CUIT, propiedad (título o
  // dirección), y también código y título de la solicitud.
  if (q.q)
    filters.push(
      searchFilter(
        q.q,
        Prisma.sql`concat_ws(' ', r.code, r.title, p.titulo, p.direccion, ${requester},
          (SELECT t.nombre FROM rental_contracts c JOIN rental_people t ON t.id=c.tenant_person_id WHERE c.id=r.contract_id))`,
        [requesterId, Prisma.sql`(SELECT c.tenant_person_id FROM rental_contracts c WHERE c.id=r.contract_id)`],
      ),
    );
  if (q.person_id) filters.push(Prisma.sql`${requesterId}=${q.person_id}::uuid`);
  const result = await runWithRentalContext(ctx, async (tx) => {
    const from = Prisma.sql`FROM rental_requests r JOIN properties p ON p.id=r.property_id WHERE ${Prisma.join(filters, " AND ")}`;
    const [count] = await tx.$queryRaw<
      { total: number }[]
    >`SELECT count(*)::int AS total ${from}`;
    const staff = ctx.rol !== "portal";
    // Último mensaje visible (para el portal, sin notas internas) y no leídos del usuario del equipo.
    const last = Prisma.sql`(SELECT jsonb_build_object('body',left(m.body,140),'internal',m.internal,'kind',m.kind,
        'fromClient',m.author_account_id IS NOT NULL,'attachments',(SELECT count(*) FROM rental_request_attachments x WHERE x.message_id=m.id))
      FROM rental_request_messages m WHERE m.request_id=r.id ${staff ? Prisma.empty : Prisma.sql`AND NOT m.internal`}
      ORDER BY m.created_at DESC,m.id DESC LIMIT 1)`;
    const unread = staff
      ? Prisma.sql`EXISTS (SELECT FROM rental_request_messages m WHERE m.request_id=r.id AND m.author_account_id IS NOT NULL
          AND m.created_at > coalesce((SELECT rd.read_at FROM rental_request_reads rd WHERE rd.request_id=r.id AND rd.user_id=${ctx.userId}::uuid),'-infinity'))`
      : Prisma.sql`false`;
    const data =
      await tx.$queryRaw`SELECT r.id,r.number,r.code,r.title,r.type,r.priority,r.status,r.property_id,r.contract_id,p.titulo AS property,
     ${requester} AS requester,${requesterId} AS requester_id,r.last_message_at,r.awaiting_team,r.created_at,
     ${staff ? Prisma.sql`r.next_step,r.follow_up::text,` : Prisma.empty}
     ${last} AS last_message,${unread} AS unread,
     ${staff ? Prisma.sql`(SELECT u.nombre FROM users u WHERE u.id=r.assignee_user_id)` : Prisma.sql`NULL::text`} AS assignee
     ${from} ORDER BY r.last_message_at DESC,r.id LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`;
    return { data, meta: { total: count!.total, page: q.page, limit: q.limit } };
  });
  res.json(result);
});
const create = message.extend({
  body: z.string().trim().min(1).max(5000),
  requested_by_person_id: uuid.optional(),
  property_id: uuid.optional(),
  contract_id: uuid.optional(),
  title: z.string().trim().min(3).max(160),
  type: kinds,
  priority: priorities.default("normal"),
});
requestRoutes.post(prefix[0]!, async (req, res) => {
  const input = create.parse(req.body),
    ctx = context(req);
  const result = await runWithRentalContext(ctx, async (tx) => {
    const contract = input.contract_id
      ? await tx.rentalContract.findUnique({ where: { id: input.contract_id } })
      : null;
    if (input.contract_id && !contract) throw missing();
    const propertyId = contract?.propertyId ?? input.property_id;
    if (!propertyId || (input.property_id && input.property_id !== propertyId))
      throw missing();
    const property = await tx.property.findUnique({
      where: {
        id: propertyId,
        ...(ctx.rol === "agente" ? { userId: ctx.userId } : {}),
      },
      select: { id: true },
    });
    if (!property) throw missing();
    const person = input.requested_by_person_id ?? null;
    if (
      person &&
      !(await tx.rentalPerson.findFirst({
        where: {
          id: person,
          ...(ctx.rol === "agente" &&
          person !== contract?.tenantPersonId &&
          person !== contract?.ownerPersonId
            ? { createdById: ctx.userId }
            : {}),
        },
        select: { id: true },
      }))
    )
      throw missing();
    const [item] = await tx.$queryRaw<
      Item[]
    >`INSERT INTO rental_requests(tenant_id,property_id,contract_id,title,description,type,priority,created_by_user_id,requested_by_person_id)
   VALUES(${ctx.tenantId}::uuid,${propertyId}::uuid,${contract?.id ?? null}::uuid,${input.title},${input.body},${input.type},${input.priority},${ctx.userId}::uuid,${person}::uuid) RETURNING *`;
    const email = await append(tx, ctx, item!.id, { ...input, internal: true }, { section: "pedido" });
    return { item: item!, email };
  });
  await notify(result.email, result.item, ctx.tenantId);
  res
    .status(201)
    .json({ item: { id: result.item.id, number: result.item.number, code: result.item.code } });
});
requestRoutes.get(paths("/:id"), async (req, res) => {
  const id = uuid.parse(req.params.id),
    ctx = context(req);
  const result = await runWithRentalContext(ctx, async (tx) => {
    const columns =
      ctx.rol === "portal"
        ? Prisma.sql`r.id,r.title,r.description,r.number,r.code,r.type,r.priority,r.status,r.property_id,r.contract_id,r.created_at`
        : Prisma.sql`r.*,r.follow_up::text AS follow_up,(SELECT nombre FROM users WHERE id=r.created_by_user_id) AS registered_by,(SELECT u.nombre FROM users u WHERE u.id=r.assignee_user_id) AS assignee`;
    const [item] = await tx.$queryRaw<
      Item[]
    >`SELECT ${columns},${requester} AS requester,p.titulo AS property FROM rental_requests r JOIN properties p ON p.id=r.property_id WHERE r.id=${id}::uuid`;
    if (!item) throw missing();
    const messages =
      await tx.$queryRaw`SELECT m.id,m.kind,m.body,m.internal,m.created_at,
   ${ctx.rol === "portal" ? Prisma.sql`jsonb_build_object('section',m.event->>'section')` : Prisma.sql`m.event`} AS entry,
   CASE WHEN m.author_account_id IS NOT NULL THEN ${requester} WHEN m.event->>'origen'='martina' THEN 'Martina'
     ELSE coalesce((SELECT nombre FROM users WHERE id=m.author_user_id),'Equipo') END AS author,
   CASE WHEN m.author_account_id IS NOT NULL THEN (SELECT CASE WHEN a.person_id=c.tenant_person_id THEN 'Inquilino' ELSE 'Propietario' END FROM rental_portal_accesses a JOIN rental_contracts c ON c.id=r.contract_id WHERE a.tenant_id=r.tenant_id AND a.account_id=m.author_account_id AND a.person_id IN(c.tenant_person_id,c.owner_person_id) LIMIT 1) END AS role,
   coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'nombre',a.original_name,'mime',a.mime,'size',a.size) ORDER BY a.created_at)
     FROM rental_request_attachments a WHERE a.message_id=m.id),'[]') AS attachments
   FROM rental_request_messages m JOIN rental_requests r ON r.id=m.request_id WHERE m.request_id=${id}::uuid ORDER BY m.created_at,m.id`;
    if (ctx.rol === "portal") return { item, messages };
    // Panel lateral del equipo (plan 2 §3.4): contacto del inquilino y del
    // propietario, otras solicitudes de la persona y archivos que envió.
    const [people] = await tx.$queryRaw<{ requester_id: string | null; tenant: unknown; owner: unknown }[]>`
      SELECT ${requesterId} AS requester_id,
        (SELECT jsonb_build_object('id',t.id,'nombre',t.nombre,'telefono',t.telefono,'whatsapp',(SELECT CASE WHEN f.same_phone THEN t.telefono ELSE f.whatsapp END FROM fic_profiles f WHERE f.person_id=t.id AND f.tenant_id=r.tenant_id AND (${ctx.rol === "admin"} OR t.created_by_id=${ctx.userId}::uuid)),'email',t.email) FROM rental_people t JOIN rental_contracts c ON c.tenant_person_id=t.id WHERE c.id=r.contract_id) AS tenant,
        (SELECT jsonb_build_object('id',o.id,'nombre',o.nombre,'telefono',o.telefono,'whatsapp',(SELECT CASE WHEN f.same_phone THEN o.telefono ELSE f.whatsapp END FROM fic_profiles f WHERE f.person_id=o.id AND f.tenant_id=r.tenant_id AND (${ctx.rol === "admin"} OR o.created_by_id=${ctx.userId}::uuid)),'email',o.email)
          FROM rental_contracts c JOIN rental_people o ON o.id=c.owner_person_id WHERE c.id=r.contract_id) AS owner
      FROM rental_requests r WHERE r.id=${id}::uuid`;
    const [others] = people?.requester_id
      ? await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM rental_requests r WHERE ${requesterId}=${people.requester_id}::uuid AND r.id<>${id}::uuid`
      : [{ n: 0 }];
    const files = await tx.$queryRaw`SELECT a.id,a.original_name AS nombre,a.mime,a.size,a.created_at,m.author_account_id IS NOT NULL AS from_client
      FROM rental_request_attachments a JOIN rental_request_messages m ON m.id=a.message_id
      WHERE m.request_id=${id}::uuid ORDER BY a.created_at DESC`;
    return { item, messages, contacts: { tenant: people?.tenant ?? null, owner: people?.owner ?? null },
      requesterId: people?.requester_id ?? null, others: others!.n, files };
  });
  res.json(result);
});

/** El usuario del equipo leyó la solicitud (no leídos de la bandeja). */
requestRoutes.post("/rental-requests/:id/read", async (req, res) => {
  const id = uuid.parse(req.params.id),
    ctx = context(req);
  await runWithRentalContext(ctx, async (tx) => {
    const [item] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM rental_requests WHERE id=${id}::uuid`;
    if (!item) throw missing();
    await tx.$executeRaw`INSERT INTO rental_request_reads(request_id,user_id,tenant_id) VALUES(${id}::uuid,${ctx.userId}::uuid,${ctx.tenantId}::uuid)
      ON CONFLICT (request_id,user_id) DO UPDATE SET read_at=clock_timestamp()`;
  });
  res.sendStatus(204);
});
requestRoutes.post("/rental-requests/:id/messages", async (req, res) => {
  const id = uuid.parse(req.params.id),
    input = message.parse(req.body),
    ctx = context(req);
  const result = await runWithRentalContext(ctx, async (tx) => {
    const [item] = await tx.$queryRaw<
      Item[]
    >`SELECT * FROM rental_requests WHERE id=${id}::uuid`;
    if (!item) throw missing();
    if (["cancelada", "resuelta"].includes(item.status))
      throw new ApiError("CONFLICT", "La solicitud está cerrada.");
    return { item, email: await append(tx, ctx, id, input) };
  });
  await notify(result.email, result.item, ctx.tenantId);
  res.sendStatus(204);
});
const amountFields = z.object({
  work_id: uuid.optional(), date: z.string().date().optional(), amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).refine(v => Number(v) > 0),
  currency: z.enum(["ARS","USD"]).default("ARS"), provider: z.string().trim().min(1).max(160),
  payer: z.enum(["por_definir","inquilino","propietario","inmobiliaria"]),
});
const entryType = z.discriminatedUnion("section", [
  z.object({ section: z.literal("nota") }),
  z.object({ section: z.literal("informacion") }),
  z.object({ section: z.literal("avance"), shared: z.boolean().default(false), status: statuses.optional(),
    next_step: z.string().trim().min(1).max(500).optional(), follow_up: z.string().date().optional() }),
  z.object({ section: z.literal("trabajo") }),
  amountFields.extend({ section: z.literal("presupuesto") }),
  amountFields.extend({ section: z.literal("gasto"), quote_id: uuid.optional() }),
  z.object({ section: z.literal("seleccion"), work_id: uuid, quote_id: uuid }),
]);
requestRoutes.post("/rental-requests/:id/entries", async (req, res) => {
  const id = uuid.parse(req.params.id), ctx = context(req);
  const entry = entryType.parse(req.body);
  const operationId = uuid.parse(req.body.operation_id);
  const input = message.extend({body: z.string().trim().min(1).max(5000)}).parse(req.body);
  const result = await runWithRentalContext(ctx, async tx => {
    const [item] = await tx.$queryRaw<Item[]>`SELECT * FROM rental_requests WHERE id=${id}::uuid FOR UPDATE`;
    if (!item) throw missing();
    const [existing] = await tx.$queryRaw<{id:string}[]>`SELECT id FROM rental_request_messages WHERE request_id=${id}::uuid AND author_user_id=${ctx.userId}::uuid AND event->>'operation_id'=${operationId}`;
    if (existing) return {item, email:null};
    if (["resuelta","cancelada"].includes(item.status)) throw new ApiError("CONFLICT", "Reabrí la solicitud para registrar cambios.");
    if ((entry.section === "presupuesto" || entry.section === "gasto") && !entry.work_id) {
      const [work] = await tx.$queryRaw<{id:string}[]>`INSERT INTO rental_request_messages
        (tenant_id,request_id,author_user_id,kind,body,internal,event,created_at)
        VALUES (${ctx.tenantId}::uuid,${id}::uuid,${ctx.userId}::uuid,'evento',${input.body},true,
          '{"section":"trabajo"}'::jsonb,clock_timestamp()) RETURNING id`;
      entry.work_id = work!.id;
    }
    if ("work_id" in entry) {
      const [work] = await tx.$queryRaw<{id:string}[]>`SELECT id FROM rental_request_messages WHERE request_id=${id}::uuid AND id=${entry.work_id}::uuid AND event->>'section'='trabajo'`;
      if (!work) throw missing();
      if (entry.section === "seleccion" || entry.section === "gasto") {
        const [selected] = await tx.$queryRaw<{quote:string}[]>`SELECT event->>'quote_id' AS quote FROM rental_request_messages WHERE request_id=${id}::uuid AND event->>'work_id'=${entry.work_id} AND event->>'section'='seleccion' ORDER BY created_at DESC,id DESC LIMIT 1`;
        if (entry.section === "gasto" && (entry.quote_id ?? null) !== (selected?.quote ?? null))
          throw new ApiError("CONFLICT", "La selección cambió. Actualizá la ficha.");
        if (entry.quote_id) {
          const [quote] = await tx.$queryRaw<{id:string}[]>`SELECT id FROM rental_request_messages WHERE id=${entry.quote_id}::uuid AND request_id=${id}::uuid AND event->>'work_id'=${entry.work_id} AND event->>'section'='presupuesto'`;
          if (!quote) throw missing();
        }
      }
    }
    if (entry.section === "avance") {
      const sets: Prisma.Sql[] = [];
      if (entry.status && entry.status !== item.status) {
        sets.push(Prisma.sql`status=${entry.status}`, Prisma.sql`resolved_at=${["resuelta","cancelada"].includes(entry.status) ? new Date() : null}::timestamptz`);
      }
      if (entry.next_step) sets.push(Prisma.sql`next_step=${entry.next_step}`);
      if (entry.follow_up) sets.push(Prisma.sql`follow_up=${entry.follow_up}::date`);
      if (sets.length) await tx.$executeRaw`UPDATE rental_requests SET ${Prisma.join(sets)} WHERE id=${id}::uuid`;
    }
    const internal = entry.section !== "avance" || !entry.shared;
    return { item, email: await append(tx, ctx, id, {...input, internal}, {...entry, operation_id: operationId}) };
  });
  await notify(result.email, result.item, ctx.tenantId);
  res.sendStatus(204);
});
const patch = z
  .object({
    status: statuses,
    next_step: z.string().trim().max(500).nullable(),
    follow_up: z.string().date().nullable(),
    reason: z.string().trim().max(2000),
    priority: priorities,
    assignee_user_id: uuid.nullable(),
    provider_name: z.string().trim().max(160),
    provider_phone: z.string().trim().max(60),
    cost: z
      .string()
      .regex(/^\d{1,12}(\.\d{1,2})?$/)
      .nullable(),
    cost_currency: z.enum(["ARS", "USD"]),
    cost_payer: z.enum(["inquilino", "propietario", "inmobiliaria"]).nullable(),
  })
  .partial()
  .strict();
requestRoutes.patch("/rental-requests/:id", async (req, res) => {
  const id = uuid.parse(req.params.id),
    input = patch.parse(req.body),
    ctx = context(req);
  await runWithRentalContext(ctx, async (tx) => {
    const [current] = await tx.$queryRaw<
      Item[]
    >`SELECT * FROM rental_requests WHERE id=${id}::uuid FOR UPDATE`;
    if (!current) throw missing();
    if (
      input.assignee_user_id &&
      !(await tx.user.findFirst({
        where: {
          id: input.assignee_user_id,
          tenantId: ctx.tenantId,
          estado: "activo",
          rol: { in: ["admin", "agente"] },
        },
      }))
    )
      throw new ApiError("VALIDATION_ERROR", "Responsable inválido.");
    if (input.status && input.status !== current.status && ["resuelta", "esperando_cliente"].includes(input.status) && !input.reason)
      throw new ApiError("VALIDATION_ERROR", "Indicá el resultado o qué se está esperando.");
    const statusChanged = !!input.status && input.status !== current.status;
    const { reason, ...changes } = input;
    const sets = Object.entries(changes).map(
      ([k, v]) =>
        Prisma.sql`${Prisma.raw(k)}=${v}${Prisma.raw(k === "follow_up" ? "::date" : k === "assignee_user_id" ? "::uuid" : k === "cost" ? "::numeric" : k === "cost_currency" ? "::moneda_enum" : "")}`,
    );
    if (!sets.length) return;
    if (statusChanged && input.status)
      sets.push(
        Prisma.sql`resolved_at=${["resuelta", "cancelada"].includes(input.status) ? new Date() : null}::timestamptz`,
      );
    await tx.$executeRaw`UPDATE rental_requests SET ${Prisma.join(sets)} WHERE id=${id}::uuid`;
    await tx.$executeRaw`INSERT INTO rental_request_messages(tenant_id,request_id,author_user_id,kind,body,internal,event)
    VALUES(${ctx.tenantId}::uuid,${id}::uuid,${ctx.userId}::uuid,'evento',${statusChanged ? "Estado: " + ({nueva:"Nueva",en_curso:"En gestión",esperando_cliente:"En espera",resuelta:"Resuelta",cancelada:"Cancelada"}[input.status!]) : "Se actualizó el seguimiento"},${!statusChanged},${JSON.stringify({ ...changes, section: "gestion", reason })}::jsonb)`;
  });
  res.sendStatus(204);
});
const fileMeta = z.object({
  nombre: z.string().trim().min(1).max(220),
  size: z
    .number()
    .int()
    .min(1)
    .max(50 * 1024 * 1024),
  /** "audio": grabación del micrófono (MP4 o WebM sin video). */
  tipo: z.enum(["audio"]).optional(),
});
requestRoutes.post("/rental-requests/archivos/ticket", (req, res) => {
  const info = fileMeta.parse(req.body),
    portal = !!req.portal;
  const base = portal
    ? `/portal/${req.portal!.slug}/solicitudes`
    : "/rental-requests";
  res
    .set("Cache-Control", "no-store")
    .json(
      sealTransfer({
        operation: "upload",
        portal,
        credential: portal
          ? req.get("authorization")!.slice(7)
          : req.cookies[ACCESS_COOKIE],
        size: info.size,
        path:
          base + "/archivos/cargar?nombre=" + encodeURIComponent(info.nombre) + (info.tipo ? "&tipo=" + info.tipo : ""),
      }),
    );
});
requestRoutes.post(
  "/rental-requests/archivos/cargar",
  express.raw({ type: "application/octet-stream", limit: "50mb" }),
  async (req, res) => {
    if (!req.fileTransfer) throw missing();
    const ctx = context(req),
      data = req.body as Buffer,
      type = detectRequestFile(data, typeof req.query.tipo === "string" ? req.query.tipo : undefined),
      file = randomUUID();
    const key = `${ctx.tenantId}/solicitudes/${ctx.userId}/${file}.${type.extension}`;
    // Al inquilino o propietario que escribe por el portal no se lo corta por el plan de su inmobiliaria.
    if (ctx.rol !== "portal") await exigirEspacio(ctx.tenantId, data.length);
    await savePrivateFile(key, data);
    try {
      await runWithRentalContext(
        ctx,
        (
          tx,
        ) => tx.$executeRaw`INSERT INTO rental_request_uploads(id,tenant_id,actor_id,actor_role,storage_key,mime,size,original_name)
 VALUES(${file}::uuid,${ctx.tenantId}::uuid,${ctx.userId}::uuid,${ctx.rol},${key},${type.mime},${data.length},${z.string().max(220).parse(req.query.nombre)})`,
      );
    } catch (e) {
      await deleteRentalPdf(key);
      throw e;
    }
    res.status(201).json({ id: file });
  },
);
requestRoutes.get(paths("/archivos/:id/:operation"), async (req, res) => {
  const id = uuid.parse(req.params.id),
    ctx = context(req);
  const [file] = await runWithRentalContext(
    ctx,
    (tx) =>
      tx.$queryRaw<
        { storage_key: string; mime: string; original_name: string }[]
      >`SELECT storage_key,mime,original_name FROM rental_request_attachments WHERE id=${id}::uuid`,
  );
  if (!file) throw missing();
  if (req.params.operation === "ticket") {
    const portal = !!req.portal,
      base = portal
        ? `/portal/${req.portal!.slug}/solicitudes`
        : "/rental-requests";
    res
      .set("Cache-Control", "no-store")
      .json(
        sealTransfer({
          operation: "download",
          portal,
          credential: portal
            ? req.get("authorization")!.slice(7)
            : req.cookies[ACCESS_COOKIE],
          path: base + "/archivos/" + id + "/contenido",
        }),
      );
    return;
  }
  if (req.params.operation !== "contenido") throw missing();
  res
    .set({
      "Content-Type": file.mime,
      "Cache-Control": "no-store",
      "Content-Disposition":
        (/^(image|audio|video)\//.test(file.mime) || file.mime === "application/pdf"
          ? "inline"
          : "attachment") +
        "; filename*=UTF-8''" +
        encodeURIComponent(file.original_name),
    })
    .send(await readRentalPdf(file.storage_key));
});
