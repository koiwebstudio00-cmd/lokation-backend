import express, { type Request } from "express";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { requirePortal } from "./portal.js";
import { runWithRentalContext } from "./management-context.js";
import type { RlsContext, Tx } from "../../lib/prisma.js";
import { sealTransfer } from "../../lib/file-transfer-tickets.js";
import { ACCESS_COOKIE } from "../../lib/cookies.js";
import {
  deleteRentalPdf,
  detectRequestFile,
  readRentalPdf,
  savePrivateFile,
} from "../../lib/rental-documents-storage.js";
import { sendMail } from "../../lib/mailer.js";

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
  >`INSERT INTO rental_request_messages(tenant_id,request_id,author_user_id,author_account_id,body,internal)
    VALUES(${ctx.tenantId}::uuid,${id}::uuid,${ctx.rol === "portal" ? null : ctx.userId}::uuid,${ctx.rol === "portal" ? ctx.userId : null}::uuid,${input.body},${input.internal}) RETURNING id`;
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
async function notify(email: string | null | undefined, item: Item) {
  if (email)
    await sendMail({
      to: email,
      subject: `Solicitud #${item.number} · ${item.title}`,
      text: "Tenés un mensaje nuevo en tu solicitud de alquiler.",
    });
}
const requester = Prisma.sql`coalesce((SELECT nombre FROM rental_people WHERE id=r.requested_by_person_id),(SELECT person.nombre FROM rental_portal_accesses a JOIN rental_people person ON person.id=a.person_id WHERE a.tenant_id=r.tenant_id AND a.account_id=r.portal_account_id ORDER BY a.active DESC,a.created_at DESC LIMIT 1),(SELECT u.nombre FROM users u WHERE u.id=r.created_by_user_id),CASE WHEN r.portal_account_id IS NULL THEN 'Equipo' ELSE 'Cliente' END)`;
const listQuery = z.object({
  status: z.union([statuses, z.literal("abiertas")]).optional(),
  type: kinds.optional(),
  priority: priorities.optional(),
  property_id: uuid.optional(),
  contract_id: uuid.optional(),
  assignee: z.union([uuid, z.literal("mias")]).optional(),
  awaiting_team: z.enum(["true", "false"]).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  q: z.string().trim().max(120).optional(),
});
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
  if (q.awaiting_team)
    filters.push(Prisma.sql`r.awaiting_team=${q.awaiting_team === "true"}`);
  if (q.q)
    filters.push(
      Prisma.sql`(r.title ILIKE ${"%" + q.q + "%"} OR p.titulo ILIKE ${"%" + q.q + "%"})`,
    );
  const result = await runWithRentalContext(ctx, async (tx) => {
    const from = Prisma.sql`FROM rental_requests r JOIN properties p ON p.id=r.property_id WHERE ${Prisma.join(filters, " AND ")}`;
    const [count] = await tx.$queryRaw<
      { total: number }[]
    >`SELECT count(*)::int AS total ${from}`;
    const data =
      await tx.$queryRaw`SELECT r.id,r.number,r.title,r.type,r.priority,r.status,r.property_id,r.contract_id,p.titulo AS property,
     ${requester} AS requester,r.last_message_at,r.awaiting_team ${from} ORDER BY r.awaiting_team DESC,r.last_message_at DESC,r.id LIMIT 24 OFFSET ${(q.page - 1) * 24}`;
    return { data, meta: { total: count!.total, page: q.page, limit: 24 } };
  });
  res.json(result);
});
const create = message.extend({
  requested_by_person_id: uuid.optional(),
  property_id: uuid.optional(),
  contract_id: uuid.optional(),
  title: z.string().trim().min(3).max(160),
  type: kinds,
  priority: priorities.default("normal"),
});
requestRoutes.post(prefix, async (req, res) => {
  const input = create.parse(req.body),
    ctx = context(req),
    portal = ctx.rol === "portal";
  const result = await runWithRentalContext(ctx, async (tx) => {
    const contract = input.contract_id
      ? await tx.rentalContract.findUnique({ where: { id: input.contract_id } })
      : null;
    if ((portal || input.contract_id) && !contract) throw missing();
    if (portal && contract?.status !== "vigente")
      throw new ApiError("CONFLICT", "El contrato debe estar vigente.");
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
    const person = portal
      ? null
      : (input.requested_by_person_id ?? contract?.tenantPersonId ?? null);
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
    >`INSERT INTO rental_requests(tenant_id,property_id,contract_id,title,type,priority,created_by_user_id,portal_account_id,requested_by_person_id)
   VALUES(${ctx.tenantId}::uuid,${propertyId}::uuid,${contract?.id ?? null}::uuid,${input.title},${input.type},${input.priority},${portal ? null : ctx.userId}::uuid,${portal ? ctx.userId : null}::uuid,${person}::uuid) RETURNING *`;
    const email = await append(tx, ctx, item!.id, input);
    return { item: item!, email };
  });
  await notify(result.email, result.item);
  res
    .status(201)
    .json({ item: { id: result.item.id, number: result.item.number } });
});
requestRoutes.get(paths("/:id"), async (req, res) => {
  const id = uuid.parse(req.params.id),
    ctx = context(req);
  const result = await runWithRentalContext(ctx, async (tx) => {
    const columns =
      ctx.rol === "portal"
        ? Prisma.sql`r.id,r.title,r.number,r.type,r.priority,r.status,r.property_id,r.contract_id`
        : Prisma.sql`r.*`;
    const [item] = await tx.$queryRaw<
      Item[]
    >`SELECT ${columns},${requester} AS requester,p.titulo AS property FROM rental_requests r JOIN properties p ON p.id=r.property_id WHERE r.id=${id}::uuid`;
    if (!item) throw missing();
    const messages =
      await tx.$queryRaw`SELECT m.id,m.kind,m.body,m.internal,m.created_at,
   CASE WHEN m.author_account_id IS NOT NULL THEN ${requester} ELSE coalesce((SELECT nombre FROM users WHERE id=m.author_user_id),'Equipo') END AS author,
   CASE WHEN m.author_account_id IS NOT NULL THEN (SELECT CASE WHEN a.person_id=c.tenant_person_id THEN 'Inquilino' ELSE 'Propietario' END FROM rental_portal_accesses a JOIN rental_contracts c ON c.id=r.contract_id WHERE a.tenant_id=r.tenant_id AND a.account_id=m.author_account_id AND a.person_id IN(c.tenant_person_id,c.owner_person_id) LIMIT 1) END AS role,
   coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'nombre',a.original_name,'mime',a.mime,'size',a.size) ORDER BY a.created_at)
     FROM rental_request_attachments a WHERE a.message_id=m.id),'[]') AS attachments
   FROM rental_request_messages m JOIN rental_requests r ON r.id=m.request_id WHERE m.request_id=${id}::uuid ORDER BY m.created_at,m.id`;
    return { item, messages };
  });
  res.json(result);
});
requestRoutes.post(paths("/:id/messages"), async (req, res) => {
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
  await notify(result.email, result.item);
  res.sendStatus(204);
});
const patch = z
  .object({
    status: statuses,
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
    const sets = Object.entries(input).map(
      ([k, v]) =>
        Prisma.sql`${Prisma.raw(k)}=${v}${Prisma.raw(k === "assignee_user_id" ? "::uuid" : k === "cost" ? "::numeric" : k === "cost_currency" ? "::moneda_enum" : "")}`,
    );
    if (!sets.length) return;
    if (input.status)
      sets.push(
        Prisma.sql`resolved_at=${["resuelta", "cancelada"].includes(input.status) ? new Date() : null}::timestamptz`,
      );
    await tx.$executeRaw`UPDATE rental_requests SET ${Prisma.join(sets)} WHERE id=${id}::uuid`;
    await tx.$executeRaw`INSERT INTO rental_request_messages(tenant_id,request_id,author_user_id,kind,body,internal,event)
    VALUES(${ctx.tenantId}::uuid,${id}::uuid,${ctx.userId}::uuid,'evento',${input.status ? "Estado: " + input.status.replaceAll("_", " ") : "Se actualizaron los detalles"},${!input.status},${JSON.stringify(input)}::jsonb)`;
  });
  res.sendStatus(204);
});
const fileMeta = z.object({
  nombre: z.string().trim().min(1).max(220),
  size: z
    .number()
    .int()
    .min(1)
    .max(10 * 1024 * 1024),
});
requestRoutes.post(paths("/archivos/ticket"), (req, res) => {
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
          base + "/archivos/cargar?nombre=" + encodeURIComponent(info.nombre),
      }),
    );
});
requestRoutes.post(
  paths("/archivos/cargar"),
  express.raw({ type: "application/octet-stream", limit: "10mb" }),
  async (req, res) => {
    if (!req.fileTransfer) throw missing();
    const ctx = context(req),
      data = req.body as Buffer,
      type = detectRequestFile(data),
      file = randomUUID();
    const key = `${ctx.tenantId}/solicitudes/${ctx.userId}/${file}.${type.extension}`;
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
        (file.mime.startsWith("image/") || file.mime === "video/mp4"
          ? "inline"
          : "attachment") +
        "; filename*=UTF-8''" +
        encodeURIComponent(file.original_name),
    })
    .send(await readRentalPdf(file.storage_key));
});
