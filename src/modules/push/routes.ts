import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import * as push from "./service.js";

// Avisos push al celular (PWA). Solo admin, vendedores y superadministradores: son
// los que reciben avisos. Todo es de la persona de la sesión.
export const pushRoutes = Router();

pushRoutes.use("/push", requireAuth, requireRole("admin", "agente", "super_admin"));

// Clave pública VAPID, preferencia y dispositivos registrados.
pushRoutes.get("/push", async (req, res) => {
  res.json(await push.getEstado(req.auth!));
});

const suscripcionSchema = z.object({
  // Lo que devuelve PushSubscription.toJSON() en el navegador.
  endpoint: z.string().url("Endpoint inválido.").max(2000).startsWith("https://", "Endpoint inválido."),
  keys: z.object({
    p256dh: z.string().min(1).max(200),
    auth: z.string().min(1).max(100)
  }),
  etiqueta: z.string().trim().max(60).nullable().optional()
});

pushRoutes.post("/push/dispositivos", async (req, res) => {
  const b = suscripcionSchema.parse(req.body);
  const dispositivo = await push.registrarDispositivo(req.auth!, {
    endpoint: b.endpoint,
    p256dh: b.keys.p256dh,
    auth: b.keys.auth,
    etiqueta: b.etiqueta ?? null
  });
  res.status(201).json({ dispositivo });
});

// Baja por endpoint: la usa el panel al cerrar sesión (el navegador sabe su
// endpoint, no el id de la fila). Va antes de /:id.
pushRoutes.post("/push/dispositivos/baja", async (req, res) => {
  const { endpoint } = z.object({ endpoint: z.string().url().max(2000) }).parse(req.body);
  res.json(await push.quitarDispositivo(req.auth!, { endpoint }));
});

pushRoutes.delete("/push/dispositivos/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  res.json(await push.quitarDispositivo(req.auth!, { id }));
});

pushRoutes.patch("/push/preferencias", async (req, res) => {
  const { push: activo } = z.object({ push: z.boolean() }).parse(req.body);
  res.json(await push.actualizarPreferencias(req.auth!, activo));
});

pushRoutes.post("/push/prueba", async (req, res) => {
  res.json(await push.enviarPrueba(req.auth!));
});

pushRoutes.get("/push/envios/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  res.json({ envio: await push.getEnvio(req.auth!, id) });
});
