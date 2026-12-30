import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import * as suscripcion from "./service.js";

export const suscripcionRoutes = Router();
suscripcionRoutes.use("/cuenta", requireAuth, requireRole("admin"));
suscripcionRoutes.use("/platform/tenants", requireAuth, requireRole("super_admin"));
suscripcionRoutes.use(["/cuenta", "/platform/tenants"], (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });

suscripcionRoutes.get("/cuenta", async (req, res) => { res.json(await suscripcion.miCuenta(req.auth!)); });
suscripcionRoutes.get("/cuenta/planes", async (req, res) => { res.json(await suscripcion.planesDisponibles(req.auth!)); });
suscripcionRoutes.post("/cuenta/pedido-plan", async (req, res) => {
  const { plan_id } = z.object({ plan_id: z.string().uuid() }).strict().parse(req.body);
  await suscripcion.pedirPlan(req.auth!, plan_id);
  res.status(201).json({ ok: true });
});
suscripcionRoutes.post("/cuenta/datos", async (req, res) => { await suscripcion.pedirDatos(req.auth!); res.status(201).json({ ok: true }); });

const uuid = z.string().uuid(), fecha = z.string().date();
const pago = z.object({
  fecha, desde: fecha, hasta: fecha, moneda: z.enum(["USD", "ARS"]), importe: z.number().positive().max(9_999_999_999).multipleOf(0.01),
  medio: z.enum(["transferencia", "efectivo", "tarjeta", "otro"]), nota: z.string().trim().max(300).optional()
}).strict().refine((p) => p.hasta >= p.desde, { message: "El período termina antes de empezar.", path: ["hasta"] });

suscripcionRoutes.post("/platform/tenants/:id/pagos", async (req, res) => {
  res.status(201).json({ pago: await suscripcion.registrarPago(req.auth!, uuid.parse(req.params.id), pago.parse(req.body)) });
});
suscripcionRoutes.post("/platform/tenants/:id/pagos/:pago/anular", async (req, res) => {
  await suscripcion.anularPago(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.pago));
  res.json({ ok: true });
});
suscripcionRoutes.get("/platform/tenants/:id/datos", async (req, res) => {
  const { nombre, contenido } = await suscripcion.descargarDatos(req.auth!, uuid.parse(req.params.id));
  res.attachment(nombre).type("application/zip").send(contenido);
});
suscripcionRoutes.post("/platform/tenants/:id/datos/enviar", async (req, res) => {
  const { por } = z.object({ por: z.enum(["correo", "manual"]) }).strict().parse(req.body);
  await suscripcion.enviarDatos(req.auth!, uuid.parse(req.params.id), por);
  res.json({ ok: true });
});
