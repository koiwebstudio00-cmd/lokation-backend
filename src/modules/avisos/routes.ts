import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import * as avisos from "./service.js";

const uuid = z.string().uuid(), canales = { campana: z.boolean(), correo: z.boolean(), push: z.boolean() };
const titulo = z.string().trim().min(3, "Escribí un título.").max(120), dia = z.string().date("Elegí una fecha válida.");
const destino = z.discriminatedUnion("a", [
  z.object({ a: z.literal("todas") }).strict(),
  z.object({ a: z.literal("plan"), valores: z.array(uuid).min(1, "Elegí al menos un plan.").max(100) }).strict(),
  z.object({ a: z.literal("cuenta"), valores: z.array(z.enum(["prueba", "al_dia", "vencida", "sin_vencimiento"])).min(1, "Elegí al menos un estado.") }).strict(),
  z.object({ a: z.literal("elegidas"), valores: z.array(uuid).min(1, "Elegí al menos una inmobiliaria.").max(1000) }).strict()
]);
const envio = z.object({ ...canales, clase: z.enum(["novedad", "mantenimiento", "importante"]), titulo, texto: z.string().trim().min(3, "Escribí el mensaje.").max(2000), destino, equipo: z.boolean(),
  fijoHasta: dia.nullable(), programadoPara: z.string().datetime({ offset: true }).nullable() }).strict()
  .refine((e) => e.campana || e.correo || e.push || e.fijoHasta, "Elegí al menos una forma de mandarlo.");

export const avisosRoutes = Router();
avisosRoutes.use("/platform/avisos", requireAuth, requireRole("super_admin"));
avisosRoutes.get("/platform/avisos/preferencias", async (req, res) => res.json(await avisos.misAvisos(req.auth!)));
avisosRoutes.put("/platform/avisos/preferencias/:tipo", async (req, res) => {
  await avisos.elegirAvisos(req.auth!, req.params.tipo!, z.object(canales).strict().parse(req.body));
  res.json({ ok: true });
});
avisosRoutes.post("/platform/avisos/alcance", async (req, res) => {
  const { destino: a, equipo } = z.object({ destino, equipo: z.boolean() }).strict().parse(req.body);
  res.json(await avisos.alcance(req.auth!, a, equipo));
});
avisosRoutes.get("/platform/avisos/envios", async (req, res) => res.json({ data: await avisos.envios(req.auth!) }));
avisosRoutes.post("/platform/avisos/envios", async (req, res) => res.status(201).json(await avisos.crearEnvio(req.auth!, envio.parse(req.body))));
avisosRoutes.post("/platform/avisos/envios/:id/cancelar", async (req, res) => { await avisos.cancelarEnvio(req.auth!, uuid.parse(req.params.id)); res.json({ ok: true }); });
avisosRoutes.get("/platform/avisos/automaticos", async (req, res) => res.json({ data: await avisos.automaticos(req.auth!) }));
avisosRoutes.put("/platform/avisos/automaticos/:tipo", async (req, res) => {
  await avisos.guardarAutomatico(req.auth!, req.params.tipo!, z.object({ ...canales, titulo, texto: z.string().trim().min(3, "Escribí el mensaje.").max(1000) }).strict().parse(req.body));
  res.json({ ok: true });
});
avisosRoutes.get("/platform/avisos/historial", async (req, res) => {
  const filtro = z.object({ canal: z.enum(["campana", "correo", "push"]).optional(), estado: z.enum(["pendiente", "enviado", "entregado", "abierto", "fallido"]).optional(),
    inmobiliaria: uuid.optional(), envio: uuid.optional(), pagina: z.coerce.number().int().min(1).max(10_000).default(1) }).parse(req.query);
  res.json(await avisos.historial(req.auth!, filtro));
});
avisosRoutes.post("/platform/avisos/historial/:canal/:id/reintentar", async (req, res) => {
  await avisos.reintentar(req.auth!, z.enum(["correo", "push"]).parse(req.params.canal), uuid.parse(req.params.id));
  res.json({ ok: true });
});

// El cartel en el panel de la inmobiliaria.
avisosRoutes.use("/avisos-fijos", requireAuth, requireRole("admin", "agente"));
avisosRoutes.get("/avisos-fijos", async (req, res) => res.json({ data: await avisos.fijos(req.auth!) }));
avisosRoutes.post("/avisos-fijos/:id/cerrar", async (req, res) => { await avisos.cerrarFijo(req.auth!, uuid.parse(req.params.id)); res.json({ ok: true }); });
