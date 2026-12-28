import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { ApiError } from "../../lib/errors.js";

export const taskRoutes = Router();
taskRoutes.use("/tasks", requireAuth, requireRole("admin", "agente", "community"));
const status = z.enum(["pendiente", "en_curso", "completada", "cancelada"]);
const fields = z.object({ leadId: z.string().uuid().nullable().optional(), title: z.string().trim().min(3).max(160), description: z.string().trim().max(5000).default(""),
  assignedToId: z.string().uuid(), priority: z.enum(["baja", "normal", "alta"]).default("normal"),
  dueDate: z.string().date().nullable().default(null) }).strict();
const include = { consulta: { select: { leadId: true, lead: { select: { assignedTo: true } } } }, assignedTo: { select: { id: true, nombre: true } }, createdBy: { select: { nombre: true } },
  // Pedido de un inquilino o propietario que anotó Martina, con su solicitud y su chat.
  martina: { select: { tipo: true, contacto: true, requestId: true, conversation: { select: { leadId: true } } } } } as const;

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

taskRoutes.get("/tasks", async (req, res) => {
  const query = z.object({ leadId: z.string().uuid().optional(), q: z.string().trim().max(160).optional(), status: status.optional(),
    assignedToId: z.string().uuid().optional(), sort:z.enum(["recent","due"]).default("recent"), page: z.coerce.number().int().min(1).max(100000).default(1) }).parse(req.query);
  const auth = req.auth!;
  const result = await runWithContext(auth, async tx => {
    const where = { tenantId: auth.tenantId!, status: query.status,
      ...(query.leadId && { OR: [{ consulta: { is: { leadId: query.leadId } } },
        { martina: { is: { conversation: { is: { leadId: query.leadId } } } } }] }),
      assignedToId: auth.rol !== "admin" ? auth.userId : query.assignedToId,
      ...(query.q ? { title: { contains: query.q, mode: "insensitive" as const } } : {}) };
    const [data, total] = await Promise.all([
      tx.teamTask.findMany({ where, include, orderBy: query.sort === "due" ? [{dueDate:{sort:"asc",nulls:"last"}}, {createdAt:"desc"}, {id:"desc"}] : [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * 24, take: 24 }),
      tx.teamTask.count({ where })
    ]);
    return { data, meta: { total, page: query.page, limit: 24 } };
  });
  res.json(result);
});

taskRoutes.post("/tasks", requireRole("admin"), async (req, res) => {
  const { leadId, ...body } = fields.parse(req.body);
  const auth = req.auth!;
  const task = await runWithContext(auth, async tx => {
    const user = await tx.user.findFirst({ where: { id: body.assignedToId, tenantId: auth.tenantId!, estado: "activo", deletedAt: null, rol: { in: ["admin", "agente", "community"] } } });
    if (!user) throw new ApiError("VALIDATION_ERROR", "Elegí un integrante activo de tu inmobiliaria.");
    const tenantId = auth.tenantId!;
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
