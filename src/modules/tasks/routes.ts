import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { ApiError } from "../../lib/errors.js";

export const taskRoutes = Router();
taskRoutes.use("/tasks", requireAuth, requireRole("admin", "agente", "community"));
const status = z.enum(["pendiente", "en_curso", "completada", "cancelada"]);
const priority = z.enum(["baja", "normal", "alta"]);
const fields = z.object({ leadId: z.string().uuid().nullable().optional(), title: z.string().trim().min(3).max(160), description: z.string().trim().max(5000).default(""),
  assignedToId: z.string().uuid(), priority: priority.default("normal"), propertyId: z.string().uuid().nullable().default(null),
  dueDate: z.string().date().nullable().default(null) }).strict();
const propiedad = { id: true, titulo: true, direccion: true, zona: true, ciudad: true } as const;
const include = {
  assignedTo: { select: { id: true, nombre: true } }, createdBy: { select: { nombre: true } }, property: { select: propiedad },
  // El vínculo solo lo ve quien puede ver la consulta.
  consulta: { select: { leadId: true, lead: { select: { assignedTo: true, nombre: true, telefono: true, property: { select: propiedad } } } } },
  // Pedido de un inquilino o propietario que anotó Martina, con su solicitud y su chat.
  martina: { select: { tipo: true, contacto: true, requestId: true, conversation: { select: { leadId: true } } } }
} as const;

// La tarea sobrevive a una reasignación. Sólo contiene etiquetas neutras.
const titulos = ["Coordinar visita", "Realizar seguimiento", "Preparar propuesta", "Revisar documentación"];
async function validarVinculo(tx: Tx, tenantId: string, leadId: string, tarea: {
  title: string; description: string; assignedToId: string;
}) {
  const [valida] = await tx.$queryRaw<{id:string}[]>`
    SELECT l.id FROM leads l JOIN users u ON u.tenant_id=l.tenant_id
    WHERE l.tenant_id=${tenantId}::uuid AND l.id=${leadId}::uuid
      AND u.id=${tarea.assignedToId}::uuid AND u.estado='activo' AND u.deleted_at IS NULL
      AND (u.rol='admin' OR (u.rol='agente' AND l.assigned_to=u.id)) FOR UPDATE OF l`;
  if (!valida) throw new ApiError("VALIDATION_ERROR", "Elegí un administrador o el vendedor actual de la consulta.");
  if (!titulos.includes(tarea.title) || tarea.description)
    throw new ApiError("VALIDATION_ERROR", "Usá un título de la lista y dejá los datos privados dentro de la consulta.");
}

const lista = z.object({ leadId: z.string().uuid().optional(), propertyId: z.string().uuid().optional(), q: z.string().trim().max(160).optional(),
  status: z.enum(["abierta", ...status.options]).optional(), priority: priority.optional(), assignedToId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1), limit: z.coerce.number().int().min(1).max(50).default(24) });
const ABIERTA = Prisma.sql`t.status IN ('pendiente', 'en_curso')`;

taskRoutes.get("/tasks", async (req, res) => {
  const query = lista.parse(req.query), auth = req.auth!;
  const responsable = auth.rol !== "admin" ? auth.userId : query.assignedToId;
  // Las políticas de la base filtran cada tabla; acá solo va lo que eligió la persona.
  const filtros = [Prisma.sql`t.tenant_id = ${auth.tenantId}::uuid`];
  if (responsable) filtros.push(Prisma.sql`t.assigned_to_id = ${responsable}::uuid`);
  if (query.propertyId) filtros.push(Prisma.sql`t.property_id = ${query.propertyId}::uuid`);
  if (query.status) filtros.push(query.status === "abierta" ? ABIERTA : Prisma.sql`t.status = ${query.status}`);
  if (query.leadId) filtros.push(Prisma.sql`(EXISTS (SELECT FROM tareas_consultas v WHERE v.task_id = t.id AND v.lead_id = ${query.leadId}::uuid)
    OR EXISTS (SELECT FROM martina_pedidos m JOIN conversations c ON c.id = m.conversation_id WHERE m.task_id = t.id AND c.lead_id = ${query.leadId}::uuid))`);
  if (query.q) filtros.push(Prisma.sql`position(lower(${query.q}) IN lower(concat_ws(' ', t.title, t.description, t.shared_name,
    (SELECT concat_ws(' ', p.titulo, p.direccion) FROM properties p WHERE p.id = t.property_id)))) > 0`);
  const where = Prisma.join(filtros, " AND ");
  const prioridad = query.priority ? Prisma.sql`t.priority = ${query.priority}` : Prisma.sql`true`;
  const result = await runWithContext(auth, async tx => {
    // Las abiertas por importancia y fecha; las cerradas, de la más reciente a la más vieja.
    const ids = (await tx.$queryRaw<{ id: string }[]>`SELECT t.id FROM team_tasks t WHERE ${where} AND ${prioridad}
      ORDER BY ${ABIERTA} DESC, CASE WHEN ${ABIERTA} THEN array_position(ARRAY['alta', 'normal', 'baja'], t.priority) END,
        CASE WHEN ${ABIERTA} THEN t.due_date END NULLS LAST, CASE WHEN NOT ${ABIERTA} THEN t.updated_at END DESC, t.created_at, t.id
      LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}`).map(({ id }) => id);
    const totales = await tx.$queryRaw<{ priority: z.infer<typeof priority>; total: number; vencidas: number }[]>`SELECT t.priority, count(*)::integer AS total,
      (count(*) FILTER (WHERE ${ABIERTA} AND t.due_date < (now() AT TIME ZONE 'America/Argentina/Tucuman')::date))::integer AS vencidas
      FROM team_tasks t WHERE ${where} GROUP BY t.priority`;
    const tareas = await tx.teamTask.findMany({ where: { id: { in: ids } }, include });
    const de = (p: z.infer<typeof priority>) => totales.find(t => t.priority === p)?.total ?? 0;
    const prioridades = { alta: de("alta"), normal: de("normal"), baja: de("baja") };
    return { data: ids.flatMap(id => tareas.filter(t => t.id === id)),
      meta: { total: query.priority ? prioridades[query.priority] : prioridades.alta + prioridades.normal + prioridades.baja, page: query.page, limit: query.limit,
        prioridades, vencidas: totales.reduce((n, t) => n + t.vencidas, 0) } };
  });
  res.json(result);
});

taskRoutes.get("/tasks/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id), auth = req.auth!;
  res.json(await runWithContext(auth, async tx => {
    const task = await tx.teamTask.findFirst({ where: { id, ...(auth.rol !== "admin" && { assignedToId: auth.userId }) }, include });
    if (!task) throw new ApiError("NOT_FOUND", "La tarea no existe.");
    const historial = await tx.$queryRaw<{ accion: string; detalle: string | null; fecha: Date; autor: string | null }[]>`
      SELECT e.action AS accion, e.detail AS detalle, e.created_at AS fecha, u.nombre AS autor FROM team_task_events e
      LEFT JOIN users u ON u.id = e.actor_id WHERE e.task_id = ${id}::uuid ORDER BY e.id DESC LIMIT 100`;
    // A quién se le pasaron otras tareas, para no escribir de nuevo el teléfono.
    const contactos = await tx.$queryRaw<{ nombre: string; telefono: string | null }[]>`SELECT nombre, telefono FROM (
      SELECT DISTINCT ON (lower(shared_name)) shared_name AS nombre, shared_phone AS telefono, shared_at FROM team_tasks
      WHERE shared_name IS NOT NULL ORDER BY lower(shared_name), shared_at DESC) c ORDER BY shared_at DESC LIMIT 20`;
    return { task, historial, contactos };
  }));
});

/** Registra a quién se le pasó por WhatsApp. El mensaje lo manda la persona desde su teléfono. */
taskRoutes.post("/tasks/:id/compartir", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id), auth = req.auth!;
  const { nombre, telefono } = z.object({ nombre: z.string().trim().min(2, "Escribí a quién se la pasás.").max(80),
    telefono: z.string().regex(/^\d{8,15}$/, "Revisá el teléfono.").nullable().default(null) }).strict().parse(req.body);
  const { count } = await runWithContext(auth, tx => tx.teamTask.updateMany({ where: { id, ...(auth.rol !== "admin" && { assignedToId: auth.userId }) },
    data: { sharedName: nombre, sharedPhone: telefono, sharedAt: new Date() } }));
  if (!count) throw new ApiError("NOT_FOUND", "La tarea no existe.");
  res.json({ ok: true });
});

async function validarPropiedad(tx: Tx, id: string | null | undefined) {
  if (id && !(await tx.property.findFirst({ where: { id }, select: { id: true } }))) throw new ApiError("VALIDATION_ERROR", "La propiedad no existe.");
}

taskRoutes.post("/tasks", requireRole("admin"), async (req, res) => {
  const { leadId, ...body } = fields.parse(req.body);
  const auth = req.auth!;
  const task = await runWithContext(auth, async tx => {
    const user = await tx.user.findFirst({ where: { id: body.assignedToId, tenantId: auth.tenantId!, estado: "activo", deletedAt: null, rol: { in: ["admin", "agente", "community"] } } });
    if (!user) throw new ApiError("VALIDATION_ERROR", "Elegí un integrante activo de tu inmobiliaria.");
    const tenantId = auth.tenantId!;
    await validarPropiedad(tx, body.propertyId);
    if (leadId) await validarVinculo(tx, tenantId, leadId, body);
    const nueva = await tx.teamTask.create({ data: { ...body, dueDate: body.dueDate ? new Date(body.dueDate) : null,
      tenantId, createdById: auth.userId }, include });
    if (!leadId) return nueva;
    const consulta = await tx.tareaConsulta.create({ data: { tenantId, taskId: nueva.id, leadId },
      select: include.consulta.select });
    return { ...nueva, consulta };
  });
  res.status(201).json({ task });
});

taskRoutes.patch("/tasks/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const auth = req.auth!;
  const body = (auth.rol === "admin" ? fields.partial().extend({ status: status.optional() }).strict() : z.object({ status }).strict()).parse(req.body);
  const task = await runWithContext(auth, async tx => {
    const tenantId = auth.tenantId!;
    await tx.$queryRaw`SELECT id FROM team_tasks WHERE id=${id}::uuid AND tenant_id=${tenantId}::uuid FOR UPDATE`;
    const found = await tx.teamTask.findFirst({ include, where: { id, tenantId: auth.tenantId!, ...(auth.rol !== "admin" ? { assignedToId: auth.userId } : {}) } });
    if (!found) throw new ApiError("NOT_FOUND", "La tarea no existe.");
    if ("assignedToId" in body && body.assignedToId) {
      const user = await tx.user.findFirst({ where: { id: body.assignedToId, tenantId: auth.tenantId!, estado: "activo", deletedAt: null, rol: { in: ["admin", "agente", "community"] } } });
      if (!user) throw new ApiError("VALIDATION_ERROR", "Elegí un integrante activo de tu inmobiliaria.");
    }
    if ("propertyId" in body) await validarPropiedad(tx, body.propertyId);
    const { leadId, ...datos } = body as Partial<z.infer<typeof fields>> & { status?: z.infer<typeof status> };
    if (auth.rol === "admin") {
      const previo = found.consulta?.leadId;
      const actual = leadId === undefined ? previo : leadId;
      if (actual && Object.keys(body).some(k => k !== "status"))
        await validarVinculo(tx, tenantId, actual, { ...found, ...datos });
      if (actual !== previo) {
        await tx.tareaConsulta.deleteMany({ where: { tenantId, taskId: id } });
      }
    }
    const tarea = await tx.teamTask.update({ where: { id }, data: { ...datos,
      ...("dueDate" in body ? { dueDate: body.dueDate ? new Date(body.dueDate) : null } : {}) }, include });
    if (auth.rol === "admin" && leadId && leadId !== found.consulta?.leadId) {
      tarea.consulta = await tx.tareaConsulta.create({ data: { tenantId, taskId:id, leadId },
        select: include.consulta.select });
    }
    return tarea;
  });
  res.json({ task });
});
