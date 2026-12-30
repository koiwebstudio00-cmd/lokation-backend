import { Router } from "express";
import { z } from "zod";
import { setSupportCookies } from "../../lib/cookies.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import * as soporte from "./service.js";

const uuid = z.string().uuid();
export const soporteRoutes = Router();

soporteRoutes.post("/auth/soporte", async (req, res) => {
  const { codigo } = z.object({ codigo: z.string().length(64) }).parse(req.body), sesion = await soporte.abrirSesion(codigo);
  setSupportCookies(res, sesion, sesion.segundos);
  res.set("Cache-Control", "no-store").json({ ok: true });
});

soporteRoutes.get("/soporte", requireAuth, requireRole("admin", "agente"), async (req, res) => {
  const [contacto, acceso] = await Promise.all([soporte.contacto(req.auth!), soporte.accesoVigente(req.auth!)]);
  res.json({ contacto, acceso });
});
soporteRoutes.use("/cuenta/soporte", requireAuth, requireRole("admin"));
soporteRoutes.get("/cuenta/soporte", async (req, res) => res.json({ data: await soporte.accesos(req.auth!, req.auth!.tenantId!) }));
soporteRoutes.post("/cuenta/soporte", async (req, res) => {
  await soporte.darAcceso(req.auth!, z.object({ horas: z.number().int().min(1).max(24) }).strict().parse(req.body).horas);
  res.status(201).json({ ok: true });
});
soporteRoutes.post("/cuenta/soporte/cortar", async (req, res) => { await soporte.cortarAcceso(req.auth!); res.json({ ok: true }); });

soporteRoutes.use(["/platform/tenants/:id/soporte", "/platform/soporte"], requireAuth, requireRole("super_admin"));
soporteRoutes.get("/platform/tenants/:id/soporte", async (req, res) => res.json({ data: await soporte.accesos(req.auth!, uuid.parse(req.params.id)) }));
soporteRoutes.post("/platform/tenants/:id/soporte/pedir", async (req, res) => { await soporte.pedirAcceso(req.auth!, uuid.parse(req.params.id)); res.json({ ok: true }); });
soporteRoutes.post("/platform/tenants/:id/soporte/entrar", async (req, res) => res.json(await soporte.entrar(req.auth!, uuid.parse(req.params.id))));
soporteRoutes.get("/platform/soporte/contacto", async (req, res) => res.json(await soporte.contacto(req.auth!)));
soporteRoutes.put("/platform/soporte/contacto", async (req, res) => {
  const opcional = z.literal("").transform(() => undefined);
  await soporte.guardarContacto(req.auth!, z.object({ whatsapp: z.union([opcional, z.string().trim().regex(/^\+?[\d\s()-]{8,25}$/, "Escribí el WhatsApp con código de área.")]).optional(), correo: z.union([opcional, z.string().trim().email("Escribí un correo válido.").max(254)]).optional(),
    horario: z.string().trim().max(120).transform((v) => v || undefined).optional() }).strict().parse(req.body));
  res.json({ ok: true });
});
