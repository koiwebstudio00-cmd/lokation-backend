import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { config } from "../../config.js";
import { ApiError } from "../../lib/errors.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import * as salud from "./service.js";

export const saludRoutes = Router();
saludRoutes.use("/platform/salud", requireAuth, requireRole("super_admin"));
saludRoutes.get("/platform/salud", async (req, res) => res.json(await salud.verSalud(req.auth!)));
saludRoutes.post("/platform/salud/revisar", async (_req, res) => { await salud.revisarSalud({ todo: true }); res.json({ ok: true }); });
saludRoutes.get("/platform/salud/canales", async (req, res) => {
  const { inmobiliaria } = z.object({ inmobiliaria: z.string().uuid().optional() }).parse(req.query);
  res.json({ data: await salud.canales(req.auth!, inmobiliaria) });
});
saludRoutes.get("/platform/salud/fallas", async (req, res) => res.json({ data: await salud.fallas(req.auth!) }));
saludRoutes.post("/platform/salud/fallas/reintentar", async (req, res) => {
  const { tipo, id } = z.object({ tipo: z.enum(["entrante", "plazo", "webhook", "correo", "push"]), id: z.string().uuid().optional() }).strict().parse(req.body);
  const total = await salud.reintentar(req.auth!, tipo, id);
  if (!total) throw new ApiError("CONFLICT", "Ya no se puede reintentar.");
  res.json({ total });
});

/** Dokploy manda `status` al terminar cada respaldo. Con otros avisos no se hace nada. */
const aviso = z.object({ type: z.string().default(""), status: z.enum(["success", "error"]), databaseName: z.string().optional(), errorMessage: z.string().optional() });
const huella = (texto: string) => createHash("sha256").update(texto).digest();
export const respaldoRoutes = Router();
respaldoRoutes.post("/", async (req, res) => {
  if (!config.BACKUP_WEBHOOK_SECRET || !timingSafeEqual(huella(req.get("authorization") ?? ""), huella(`Bearer ${config.BACKUP_WEBHOOK_SECRET}`))) { res.sendStatus(401); return; }
  const { data } = aviso.safeParse(req.body);
  if (data && (data.databaseName || /backup/i.test(data.type))) await salud.anotarRespaldo(data.status === "success", data.errorMessage?.slice(0, 300) ?? null);
  res.sendStatus(200);
});
