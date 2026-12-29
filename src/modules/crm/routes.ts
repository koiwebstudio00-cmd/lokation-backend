import { Router, type RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { config } from "../../config.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { LeadEtapa } from "@prisma/client";
import { actividad, opciones, pagina, pipeline, propiedadesDeConsultas } from "./pipeline.js";
import { edicionSchema, editarFicha, fichaRapida } from "./ficha.js";
import { hiloConsulta } from "./hilo.js";
import * as crm from "./service.js";

export const crmRoutes = Router();

const publicLimiter: RequestHandler =
  config.NODE_ENV === "test"
    ? (_req, _res, next) => next()
    : rateLimit({
        windowMs: 60_000,
        limit: 10,
        standardHeaders: true,
        legacyHeaders: false,
        handler: (_req, res) =>
          res.status(429).json({
            error: { code: "RATE_LIMITED", message: "Demasiadas consultas. Probá en un minuto." }
          })
      });

const idParam = () => z.string().uuid();

// ── Alta pública (formulario web del sitio del cliente) ──────────────────────
import {webInquiry} from "../public-site/inquiry.js";
const publicLeadSchema = z.object({
  contexto:webInquiry.optional(),
  property_slug: z.string().regex(/^[a-z0-9-]{1,200}$/).optional(),
  property_id: z.string().uuid().optional(),
  nombre: z.string().trim().min(1, "El nombre es obligatorio.").max(200),
  email: z.string().email().optional(),
  telefono: z.string().trim().max(50).optional(),
  mensaje: z.string().trim().min(1, "El mensaje es obligatorio.").max(5000),
  // Honeypot: campo oculto que los humanos no completan.
  website: z.string().max(0, "Solicitud inválida.").optional()
});

crmRoutes.post("/public/:tenant_slug/leads", publicLimiter, async (req, res) => {
  const slug = z.string().min(1).parse(req.params.tenant_slug);
  const body = publicLeadSchema.parse(req.body);
  const lead = await crm.createPublicLead(slug, {
    propertyId: body.property_id,
    propertySlug: body.property_slug,
    contexto: body.contexto,
    nombre: body.nombre,
    email: body.email,
    telefono: body.telefono,
    mensaje: body.mensaje
  });
  res.status(201).json({ ok: true, lead_id: lead.id });
});

// ── Gestión interna ───────────────────────────────────────────────────────────
crmRoutes.use("/leads", requireAuth, requireRole("admin", "agente"));

const filtersSchema = z.object({
  temperatura: z.enum(["fria", "tibia", "caliente", "sin_evaluar"]).optional(),
  etapa: z.nativeEnum(LeadEtapa).optional(),
  estado: z.enum(["nueva", "en_contacto", "ganada", "perdida"]).optional(),
  canal: z.enum(["web", "whatsapp", "instagram", "messenger", "tiktok", "manual"]).optional(),
  clasificacion: z.enum(["potencial", "fantasma"]).optional(),
  // Solo los que tienen una derivación de Agente IA sin tomar.
  atencion: z.enum(["true", "false"]).optional(),
  assigned_to: z.string().uuid().optional(),
  property_id: z.string().uuid().optional(),
  q: z.string().trim().min(1).optional(),
  sin_tomar: z.enum(["true", "false"]).optional(),
  // Opt-in: el panel de /consultas lo manda en true para esconder las
  // conversaciones del agente web. El probador NO lo manda (quiere los prueba-).
  excluir_agente_web: z.enum(["true", "false"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(24)
});

function filtros(f: z.infer<typeof filtersSchema>) {
  return {
    etapa: f.etapa,
    temperatura: f.temperatura,
    estado: f.estado,
    canal: f.canal,
    clasificacion: f.clasificacion,
    ...(f.atencion !== undefined ? { atencion: f.atencion === "true" } : {}),
    assignedTo: f.assigned_to,
    propertyId: f.property_id,
    q: f.q,
    sinTomar: f.sin_tomar === undefined ? undefined : f.sin_tomar === "true",
    excluirAgenteWeb: f.excluir_agente_web === "true",
    page: f.page,
    limit: f.limit
  };
}

const tablero = filtersSchema.merge(pagina).extend({
  cierres: z.enum(["todos", "recientes"]).default("recientes")
});
const operacion = {
  operacion_id: z.string().uuid().toLowerCase(),
  version: z.number().int().positive().max(2147483647)
};
const movimiento = z.object({
  ...operacion,
  etapa: z.enum(["para_contactar", "en_seguimiento", "visita", "negociacion", "dormida", "recontacto"]),
  motivo: z.string().trim().min(1).max(500).optional()
}).strict();

crmRoutes.get("/leads/opciones", async (req, res) => {
  res.json(await opciones(req.auth!));
});

crmRoutes.get("/leads/propiedades", async (req, res) => {
  res.json({ data: await propiedadesDeConsultas(req.auth!) });
});

crmRoutes.get("/leads/pipeline", async (req, res) => {
  const q = tablero.parse(req.query);
  res.json(await pipeline(req.auth!, filtros(q), q));
});

crmRoutes.get("/leads/:id/hilo", async (req, res) => {
  res.json(await hiloConsulta(req.auth!, idParam().parse(req.params.id), pagina.parse(req.query)));
});

crmRoutes.get("/leads/:id/actividad", async (req, res) => {
  res.json(await actividad(req.auth!, idParam().parse(req.params.id), pagina.parse(req.query)));
});

crmRoutes.patch("/leads/:id/etapa", async (req, res) => {
  const lead = await crm.moverEtapa(req.auth!, idParam().parse(req.params.id), movimiento.parse(req.body));
  res.json({ lead });
});

crmRoutes.get("/leads", async (req, res) => {
  const f = filtersSchema.parse(req.query);
  res.json(
    await crm.listLeads(req.auth!, filtros(f))
  );
});

crmRoutes.get("/leads/stats", requireRole("admin"), async (req, res) => {
  res.json(await crm.leadStats(req.auth!));
});

function cursorDeFicha(sufijo: z.ZodString) {
  return z.string().max(80).refine(value => {
    const [mensaje, campo, extra] = value.split(":");
    return extra === undefined && !!mensaje && /^\d{1,19}$/.test(mensaje) &&
      BigInt(mensaje) <= 9223372036854775807n && sufijo.safeParse(campo).success;
  }).optional();
}

const paginaFicha = z.object({
  busqueda_id: z.string().uuid().optional(),
  cursor_equipo: z.coerce.number().int().positive().optional(),
  cursor: cursorDeFicha(z.string().regex(/^[a-z_]{1,40}$/)),
  cursor_propiedades: cursorDeFicha(z.string().uuid()),
  cursor_reacciones: z.string().regex(/^[1-9]\d{0,18}$/).refine(v => /^\d{1,19}$/.test(v) && BigInt(v) <= 9223372036854775807n).optional()
});

crmRoutes.get("/leads/:id/ficha/rapida", requireRole("admin","agente"), async (req,res) => {
  const q = paginaFicha.parse(req.query);
  res.json(await fichaRapida(req.auth!,idParam().parse(req.params.id),q.busqueda_id));
});

crmRoutes.patch("/leads/:id/ficha", requireRole("admin","agente"), async (req,res) => {
  res.json(await editarFicha(req.auth!,idParam().parse(req.params.id),edicionSchema.parse(req.body)));
});

crmRoutes.get("/leads/:id/ficha", requireRole("admin", "agente"), async (req, res) => {
  const q = paginaFicha.parse(req.query);
  res.json(await crm.fichaDelLead(req.auth!, idParam().parse(req.params.id), q.cursor, q.cursor_propiedades, q.cursor_reacciones, q.busqueda_id, q.cursor_equipo));
});

crmRoutes.post("/leads", async (req, res) => {
  const body = z
    .object({
      nombre: z.string().trim().min(1).max(200),
      email: z.string().email().optional(),
      telefono: z.string().trim().max(50).optional(),
      mensaje: z.string().trim().min(1).max(5000),
      property_id: z.string().uuid().optional()
    })
    .parse(req.body);
  const lead = await crm.createManualLead(req.auth!, {
    nombre: body.nombre,
    email: body.email,
    telefono: body.telefono,
    mensaje: body.mensaje,
    propertyId: body.property_id
  });
  res.status(201).json({ lead });
});

crmRoutes.post("/leads/:id/take", async (req, res) => {
  const lead = await crm.takeLead(req.auth!, idParam().parse(req.params.id));
  res.json({ lead });
});

crmRoutes.get("/leads/:id", async (req, res) => {
  res.json({ lead: await crm.getLead(req.auth!, idParam().parse(req.params.id), req.query.sin_notas !== "true") });
});

crmRoutes.patch("/leads/:id", async (req, res) => {
  const id = idParam().parse(req.params.id);
  const body = z
    .object({
      estado: z.enum(["nueva", "en_contacto", "ganada", "perdida"]).optional(),
      clasificacion: z.enum(["potencial", "fantasma"]).nullable().optional(),
      assigned_to: z.string().uuid().nullable().optional(),
      nombre: z.string().trim().min(1).max(200).optional(),
      // "" desde el form = borrar el email. La API lo normaliza a null.
      email: z.union([z.string().trim().email(), z.literal("")]).nullable().optional()
    })
    .refine(
      (b) =>
        b.estado !== undefined ||
        b.clasificacion !== undefined ||
        b.assigned_to !== undefined ||
        b.nombre !== undefined ||
        b.email !== undefined,
      { message: "Nada para actualizar." }
    )
    .parse(req.body);
  const lead = await crm.updateLead(req.auth!, id, {
    estado: body.estado,
    ...(body.clasificacion !== undefined ? { clasificacion: body.clasificacion } : {}),
    ...(body.assigned_to !== undefined ? { assignedTo: body.assigned_to } : {}),
    ...(body.nombre !== undefined ? { nombre: body.nombre } : {}),
    ...(body.email !== undefined ? { email: body.email === "" ? null : body.email } : {})
  });
  res.json({ lead });
});

const opcional = z.object(operacion).partial().shape;
const closeSchema = z.discriminatedUnion("resultado", [
  z.object({
    ...opcional,
    resultado: z.literal("ganada"),
    operacion: z.enum(["venta", "alquiler"]),
    nota: z.string().trim().max(1000).optional()
  }).strict(),
  z.object({
    ...opcional,
    resultado: z.literal("perdida"),
    motivo: z.enum(["no_califica", "sin_respuesta", "sin_interes", "presupuesto", "eligio_otra", "otro"]),
    nota: z.string().trim().max(1000).optional()
  }).strict()
]).refine(c => (c.operacion_id === undefined) === (c.version === undefined),
  "Indicá juntos operacion_id y version.");

crmRoutes.post("/leads/:id/close", async (req, res) => {
  const id = idParam().parse(req.params.id);
  res.json({ lead: await crm.closeLead(req.auth!, id, closeSchema.parse(req.body)) });
});

// Borrar una consulta. Solo admin (la policy RLS `leads_delete` ya lo exige; el
// requireRole es fail-fast). El cascade del esquema limpia notas, conversación,
// mensajes y handoffs.
crmRoutes.delete("/leads/:id", requireRole("admin"), async (req, res) => {
  await crm.deleteLead(req.auth!, idParam().parse(req.params.id));
  res.status(204).end();
});

crmRoutes.post("/leads/:id/notes", async (req, res) => {
  const id = idParam().parse(req.params.id);
  const { nota } = z.object({ nota: z.string().trim().min(1).max(5000) }).parse(req.body);
  res.status(201).json({ note: await crm.addNote(req.auth!, id, nota) });
});
