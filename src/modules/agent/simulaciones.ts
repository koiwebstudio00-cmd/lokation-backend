import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { config } from "../../config.js";
import { signAgentServiceToken } from "../../lib/agent-service-token.js";
import { registrarConsumoIA } from "../../lib/limites.js";
import { runWithContext } from "../../lib/prisma.js";
import { ApiError } from "../../lib/errors.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { contextoPanel } from "./busquedas.js";

export const simulacionesRoutes = Router();
const base = "/martina/simulaciones";
const idPrueba = z.string().regex(/^prueba-[\w-]{1,100}$/);
const limitador = rateLimit({ windowMs: 60000, limit: 20, standardHeaders: true, legacyHeaders: false });
type Turno = { rol: "lead" | "agente" | "sistema"; texto: string; operacion?: string; version?: number };
type Simulacion = { turnos: Turno[]; revision: number };
simulacionesRoutes.use(base, requireAuth, requireRole("admin"));
simulacionesRoutes.get(base, async (req, res) => {
  const data = await runWithContext(
    contextoPanel(req.auth!),
    (tx) => tx.$queryRaw`SELECT id AS lead_id,id AS session_id,'nueva' AS estado,creada_at AS created_at
    FROM martina_simulaciones ORDER BY creada_at DESC,id LIMIT 100`,
  );
  res.json({ data });
});
simulacionesRoutes.get(base + "/:id", async (req, res) => {
  const id = idPrueba.parse(req.params.id);
  const [sim] = await runWithContext(
    contextoPanel(req.auth!),
    (tx) => tx.$queryRaw<Simulacion[]>`SELECT turnos FROM martina_simulaciones WHERE id=${id}`,
  );
  if (!sim) throw new ApiError("NOT_FOUND", "La simulación no existe.");
  res.json({ turnos: sim.turnos });
});
simulacionesRoutes.delete(base + "/:id", async (req, res) => {
  const id = idPrueba.parse(req.params.id);
  await runWithContext(
    contextoPanel(req.auth!),
    (tx) => tx.$executeRaw`DELETE FROM martina_simulaciones WHERE id=${id}`,
  );
  res.status(204).end();
});
simulacionesRoutes.post(base + "/:id", limitador, async (req, res) => {
  const auth = req.auth!,
    tenant = auth.tenantId!,
    id = idPrueba.parse(req.params.id);
  const b = z
    .object({ texto: z.string().trim().min(1).max(2000), operacion: z.string().uuid() })
    .strict()
    .parse(req.body);
  if (!config.AGENT_SERVICE_URL || !config.AGENT_SERVICE_SECRET)
    throw new ApiError("CONFLICT", "El servicio de Martina está sin configurar.");
  const ctx = contextoPanel(auth);
  const { martinaHabilitada } = await runWithContext(ctx, (tx) =>
    tx.tenant.findUniqueOrThrow({ where: { id: tenant }, select: { martinaHabilitada: true } }));
  if (!martinaHabilitada) throw new ApiError("CONFLICT", "Martina no está habilitada para tu inmobiliaria.");
  const [antes] = await runWithContext(ctx, async (tx) => {
    await tx.$executeRaw`INSERT INTO martina_simulaciones(tenant_id,id) VALUES(${tenant}::uuid,${id}) ON CONFLICT DO NOTHING`;
    return tx.$queryRaw<Simulacion[]>`SELECT turnos,revision FROM martina_simulaciones WHERE id=${id}`;
  });
  const previa = antes!.turnos.find((t) => t.operacion === b.operacion && t.rol === "agente");
  if (previa) {
    res.json({ mensajes: [previa.texto] });
    return;
  }
  if (antes!.turnos.length >= 200)
    throw new ApiError("LIMIT_EXCEEDED", "Iniciá otra simulación para continuar.");
  const historial = [
    ...antes!.turnos.slice(-39),
    { rol: "lead" as const, texto: b.texto, operacion: b.operacion },
  ];
  const respuesta = await fetch(new URL("/simular", config.AGENT_SERVICE_URL), {
    method: "POST",
    headers: { "content-type": "application/json", "X-Agent-Service-Token": signAgentServiceToken(tenant) },
    body: JSON.stringify({ tenant_id: tenant, mensajes: historial }),
    signal: AbortSignal.timeout(45000),
  });
  const cuerpo: unknown = await respuesta.json().catch(() => null);
  await registrarConsumoIA(tenant, "prueba", cuerpo);
  if (!respuesta.ok)
    throw new ApiError("CONFLICT", "El modelo de prueba no respondió. Verificá su configuración.");
  const r = z
    .object({ texto: z.string().min(1).max(10000), version: z.number().int().optional() })
    .parse(cuerpo);
  const nuevos = [
    historial.at(-1),
    { rol: "agente", texto: r.texto, operacion: b.operacion, version: r.version },
  ];
  const count = await runWithContext(
    ctx,
    (
      tx,
    ) => tx.$executeRaw`UPDATE martina_simulaciones SET turnos=turnos||${JSON.stringify(nuevos)}::jsonb,revision=revision+1
    WHERE id=${id} AND revision=${antes!.revision}`,
  );
  if (!count) throw new ApiError("CONFLICT", "Otra pestaña actualizó la simulación. Volvé a abrirla.");
  res.json({ mensajes: [r.texto] });
});
