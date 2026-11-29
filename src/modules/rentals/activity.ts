import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { deleteRentalPdf } from "../../lib/rental-documents-storage.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithRentalContext } from "./management-context.js";

/**
 * Registro de actividad de Alquileres (plan §8).
 *
 * Cada tabla del módulo tiene el trigger rental_activity_log(), que escribe en
 * rental_activity quién, qué (antes → después) y cuándo, con DNI, CUIT y datos
 * bancarios enmascarados. El trigger arma una acción y una frase por defecto;
 * withActivity() las reemplaza para la tabla indicada dentro de la misma
 * transacción (variable de sesión `rental.activity`).
 */
export type ActivityNote = {
  /** Tabla cuya fila recibe esta acción. Las demás tablas usan su acción por defecto. */
  table: string;
  action: `${string}.${string}`;
  summary: string;
  reason?: string;
};

export async function withActivity(tx: Tx, note: ActivityNote) {
  await tx.$executeRaw`SELECT set_config('rental.activity', ${JSON.stringify(note)}, true)`;
}

/**
 * Registra una operación que no modifica una tabla del módulo (por ejemplo,
 * republicar la propiedad). Escribe por la función rental_activity_record().
 */
export async function recordActivity(tx: Tx, entry: { contractId?: string; propertyId?: string; action: `${string}.${string}`; summary: string; reason?: string }) {
  await tx.$executeRaw`SELECT rental_activity_record(${entry.contractId ?? null}::uuid, ${entry.propertyId ?? null}::uuid,
    ${entry.action}, ${entry.summary}, ${entry.reason ?? null})`;
}

/** Tipos de la vista (filtro por tipo de operación) → prefijos de acción. */
export const activityTypes = {
  contrato: ["contrato", "condiciones", "ajuste", "garante", "pagador", "titularidad", "responsable", "servicio", "propiedad"],
  pagos: ["cobro", "cargo", "pago_propietario", "honorarios", "comprobante"],
  personas: ["persona", "ficha_fiscal", "ficha_bancaria", "vinculo", "portal", "documento_persona", "nota"],
  documentos: ["documento"],
  solicitudes: ["solicitud"]
} as const;

export const rentalActivityRoutes = Router();
rentalActivityRoutes.use("/rental-activity", requireAuth, requireRole("admin", "agente"));

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const query = z.object({
  contract_id: uuid.optional(),
  person_id: uuid.optional(),
  property_id: uuid.optional(),
  actor_id: uuid.optional(),
  action: z.string().regex(/^[a-z_]+(\.[a-z_]+)?$/).optional(),
  tipo: z.enum(Object.keys(activityTypes) as [keyof typeof activityTypes, ...(keyof typeof activityTypes)[]]).optional(),
  desde: day.optional(),
  hasta: day.optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  formato: z.enum(["json", "csv"]).default("json")
});

type Row = {
  id: string; created_at: Date; actor_type: string; actor_id: string | null; actor_name: string;
  action: string; entity_type: string; entity_id: string | null; contract_id: string | null;
  property_id: string | null; person_id: string | null; summary: string; changes: unknown; reason: string | null;
  property_title: string | null;
};

function filters(q: z.infer<typeof query>) {
  const clauses = [Prisma.sql`true`];
  if (q.contract_id) clauses.push(Prisma.sql`a.contract_id = ${q.contract_id}::uuid`);
  if (q.person_id) clauses.push(Prisma.sql`a.person_id = ${q.person_id}::uuid`);
  if (q.property_id) clauses.push(Prisma.sql`a.property_id = ${q.property_id}::uuid`);
  if (q.actor_id) clauses.push(Prisma.sql`a.actor_id = ${q.actor_id}::uuid`);
  if (q.action) clauses.push(q.action.includes(".")
    ? Prisma.sql`a.action = ${q.action}`
    : Prisma.sql`split_part(a.action, '.', 1) = ${q.action}`);
  if (q.tipo) clauses.push(Prisma.sql`split_part(a.action, '.', 1) = ANY(${[...activityTypes[q.tipo]]}::text[])`);
  if (q.desde) clauses.push(Prisma.sql`a.created_at >= (${q.desde}::date)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires'`);
  if (q.hasta) clauses.push(Prisma.sql`a.created_at < (${q.hasta}::date + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires'`);
  return Prisma.join(clauses, " AND ");
}

function csvCell(value: unknown) {
  const text = value == null ? "" : typeof value === "string" ? value : JSON.stringify(value);
  return /[";\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function changesText(changes: unknown) {
  if (!changes || typeof changes !== "object") return "";
  return Object.entries(changes as Record<string, { antes: unknown; despues: unknown }>)
    .map(([field, c]) => `${field}: ${JSON.stringify(c?.antes ?? null)} → ${JSON.stringify(c?.despues ?? null)}`)
    .join(" | ");
}

rentalActivityRoutes.get("/rental-activity", async (req, res) => {
  const q = query.parse(req.query);
  const auth = req.auth!;
  if (!auth.tenantId) throw new ApiError("FORBIDDEN", "Se requiere una inmobiliaria.");
  if (q.formato === "csv" && auth.rol !== "admin") throw new ApiError("FORBIDDEN", "Solo el administrador exporta la actividad.");
  const where = filters(q);
  const limit = q.formato === "csv" ? 5000 : q.limit;
  const offset = q.formato === "csv" ? 0 : (q.page - 1) * q.limit;
  const result = await runWithRentalContext({ tenantId: auth.tenantId, userId: auth.userId, rol: auth.rol }, async (tx) => {
    const [rows, [count]] = await Promise.all([
      tx.$queryRaw<Row[]>`SELECT a.id, a.created_at, a.actor_type, a.actor_id, a.actor_name, a.action, a.entity_type,
          a.entity_id, a.contract_id, a.property_id, a.person_id, a.summary, a.changes, a.reason, p.titulo AS property_title
        FROM rental_activity a LEFT JOIN properties p ON p.id = a.property_id
        WHERE ${where} ORDER BY a.created_at DESC, a.id DESC LIMIT ${limit} OFFSET ${offset}`,
      tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM rental_activity a WHERE ${where}`
    ]);
    const actors = auth.rol === "admin"
      ? await tx.$queryRaw<{ id: string; name: string }[]>`SELECT DISTINCT ON (actor_id) actor_id AS id, actor_name AS name
          FROM rental_activity WHERE actor_id IS NOT NULL AND actor_type = 'usuario' ORDER BY actor_id, created_at DESC`
      : [];
    return { rows, total: count!.n, actors };
  });
  if (q.formato === "csv") {
    const header = ["Fecha y hora", "Usuario", "Tipo de actor", "Acción", "Resumen", "Propiedad", "Cambios", "Motivo"];
    const formatter = new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit",
      year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const stamp = (date: Date) => {
      const part = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
      return `${part.day}/${part.month}/${part.year} ${part.hour}:${part.minute}`;
    };
    const lines = result.rows.map((r) => [stamp(r.created_at), r.actor_name, r.actor_type, r.action, r.summary,
      r.property_title, changesText(r.changes), r.reason].map(csvCell).join(";"));
    res.set("Content-Type", "text/csv; charset=utf-8")
      .set("Content-Disposition", `attachment; filename="actividad-alquileres.csv"`)
      .send("﻿" + [header.join(";"), ...lines].join("\r\n"));
    return;
  }
  res.json({
    data: result.rows.map((r) => ({
      id: r.id, createdAt: r.created_at, actorType: r.actor_type, actorId: r.actor_id, actorName: r.actor_name,
      action: r.action, entityType: r.entity_type, entityId: r.entity_id, contractId: r.contract_id,
      propertyId: r.property_id, personId: r.person_id, propertyTitle: r.property_title,
      summary: r.summary, changes: r.changes, reason: r.reason
    })),
    actors: result.actors,
    meta: { page: q.page, limit: q.limit, total: result.total }
  });
});

// B-15: historial completo de datos de una persona (solo Admin) y supresión.
rentalActivityRoutes.get("/clients/:id/history", requireAuth, requireRole("admin"), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const auth = req.auth!;
  const rows = await runWithContext({ tenantId: auth.tenantId!, userId: auth.userId, rol: auth.rol }, async (tx) => {
    if (!await tx.rentalPerson.findUnique({ where: { id }, select: { id: true } })) throw new ApiError("NOT_FOUND", "La persona no existe.");
    return tx.rentalPersonHistory.findMany({ where: { personId: id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 500 });
  });
  res.set("Cache-Control", "private, no-store").json({ data: rows });
});

const suppressSchema = z.object({ reason: z.string().trim().min(5).max(1000), confirm: z.literal(true) }).strict();

rentalActivityRoutes.post("/clients/:id/suppress", requireAuth, requireRole("admin"), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { reason } = suppressSchema.parse(req.body);
  const auth = req.auth!;
  let keys: string[];
  try {
    keys = await runWithContext({ tenantId: auth.tenantId!, userId: auth.userId, rol: auth.rol }, async (tx) =>
      (await tx.$queryRaw<{ key: string }[]>`SELECT rental_suppress_person(${id}::uuid, ${reason}) AS key`).map((r) => r.key));
  } catch (error) {
    const code = error instanceof Prisma.PrismaClientKnownRequestError
      ? String((error.meta as { code?: string } | undefined)?.code ?? "") : "";
    const message = error instanceof Error ? error.message : "";
    if (code === "P0002" || message.includes("Persona no disponible")) throw new ApiError("NOT_FOUND", "La persona no existe.");
    if (code === "23514" || message.includes("contratos vigentes")) throw new ApiError("CONFLICT", "La persona tiene contratos vigentes: no se pueden suprimir sus datos.");
    throw error;
  }
  for (const key of keys) await deleteRentalPdf(key).catch(() => undefined);
  res.sendStatus(204);
});
