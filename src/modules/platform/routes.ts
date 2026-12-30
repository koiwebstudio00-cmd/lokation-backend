import { Router, type RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { config } from "../../config.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { setAuthCookies } from "../../lib/cookies.js";
import { funcionesSchema } from "../../lib/funciones.js";
import { limitesSchema } from "../../lib/limites.js";
import * as clientes from "./clientes.js";
import * as estadisticas from "./estadisticas.js";
import { inicio } from "./inicio.js";
import * as planes from "./planes.js";
import * as platform from "./service.js";
import * as security from "./security.js";
import { rentalDay } from "../rentals/billing.worker.js";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
export const platformRoutes = Router();
platformRoutes.use(["/platform", "/auth/passkey"], (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
const limiter: RequestHandler = config.NODE_ENV === "test" ? (_req, _res, next) => next() : rateLimit({ windowMs: 60000, limit: 10, standardHeaders: true, legacyHeaders: false });
const uuid = z.string().uuid();
const password = z.string().min(12).max(72);
const proof = z.object({ password: z.string().min(1).max(72), otp: z.string().max(100).optional() });
const credential = z.object({ id: z.string().min(1), rawId: z.string(), type: z.literal("public-key"), response: z.record(z.unknown()), clientExtensionResults: z.record(z.unknown()) }).passthrough();
platformRoutes.post("/auth/passkey/options", limiter, async (_req, res) => res.json(await security.authenticationOptions()));
platformRoutes.post("/auth/passkey/verify", limiter, async (req, res) => {
  const body = z.object({ challengeId: z.string().length(64), response: credential }).parse(req.body);
  const session = await security.authenticatePasskey(body.challengeId, body.response as unknown as AuthenticationResponseJSON, req.get("user-agent"));
  setAuthCookies(res, session); res.json({ user: session.user, csrf_token: session.csrf });
});
platformRoutes.use("/platform", requireAuth, requireRole("super_admin"));
const mes = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, "Elegí un mes válido.");
platformRoutes.get("/platform/estadisticas", async (req, res) => {
  const { desde, hasta, inmobiliaria } = z.object({ desde: mes, hasta: mes, inmobiliaria: uuid.optional() }).refine((p) => p.desde <= p.hasta && +p.hasta.slice(0, 4) - +p.desde.slice(0, 4) <= 2, "Elegí un período de hasta dos años.").parse(req.query);
  res.json(await estadisticas.estadisticas(req.auth!, desde, hasta, inmobiliaria));
});
platformRoutes.get("/platform/precios-ia", async (req, res) => res.json(await estadisticas.preciosIA(req.auth!)));
platformRoutes.put("/platform/precios-ia", async (req, res) => {
  const usd = z.number().min(0).max(100_000);
  await estadisticas.guardarPrecioIA(req.auth!, z.object({ modelo: z.string().trim().min(1).max(120), desde: mes, entrada: usd, salida: usd, unidad: usd }).strict().parse(req.body));
  res.json({ ok: true });
});
platformRoutes.delete("/platform/precios-ia", async (req, res) => {
  const { modelo, desde } = z.object({ modelo: z.string().min(1).max(120), desde: mes }).strict().parse(req.body);
  await estadisticas.borrarPrecioIA(req.auth!, modelo, desde);
  res.json({ ok: true });
});
platformRoutes.get("/platform/tenants/:id", async (req, res) => res.json({ tenant: await platform.tenantDetail(req.auth!, uuid.parse(req.params.id)) }));

const texto = (max: number) => z.string().trim().max(max).transform((v) => v || null);
const datosCliente = z.object({ nombre: z.string().trim().min(2).max(120), razonSocial: texto(160),
  cuit: texto(13).refine((v) => !v || /^\d{2}-?\d{8}-?\d$/.test(v), "El CUIT tiene 11 números.").transform((v) => v?.replaceAll("-", "") ?? null),
  responsable: texto(120), telefono: texto(40), email: z.union([z.literal("").transform(() => null), z.string().trim().email().max(254)]), origen: texto(120) }).strict();
const rol = z.enum(["admin", "agente", "community"]), correo = z.string().trim().email().max(254);
const invitacion = (r: { email: string; devInvitationUrl?: string }) => ({ email: r.email, dev_url: r.devInvitationUrl });
platformRoutes.put("/platform/tenants/:id/cliente", async (req, res) => {
  res.json({ cliente: await clientes.guardarDatos(req.auth!, uuid.parse(req.params.id), datosCliente.parse(req.body)) });
});
platformRoutes.post("/platform/tenants/:id/notas", async (req, res) => {
  const { texto } = z.object({ texto: z.string().trim().min(1).max(2000) }).strict().parse(req.body);
  res.status(201).json({ nota: await clientes.agregarNota(req.auth!, uuid.parse(req.params.id), texto) });
});
platformRoutes.delete("/platform/tenants/:id/notas/:nota", async (req, res) => {
  await clientes.borrarNota(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.nota));
  res.json({ ok: true });
});
platformRoutes.post("/platform/tenants/:id/invitaciones", limiter, async (req, res) => {
  const body = z.object({ email: correo, rol }).strict().parse(req.body);
  res.status(201).json(invitacion(await clientes.invitar(req.auth!, uuid.parse(req.params.id), body)));
});
platformRoutes.patch("/platform/tenants/:id/invitaciones/:invitacion", limiter, async (req, res) => {
  const { email } = z.object({ email: correo.optional() }).strict().parse(req.body);
  res.json(invitacion(await clientes.reenviarInvitacion(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.invitacion), email)));
});
platformRoutes.delete("/platform/tenants/:id/invitaciones/:invitacion", async (req, res) => {
  await clientes.anularInvitacion(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.invitacion));
  res.json({ ok: true });
});
platformRoutes.patch("/platform/tenants/:id/usuarios/:usuario", async (req, res) => {
  const body = z.object({ rol, estado: z.enum(["activo", "inactivo"]) }).partial().strict().refine((b) => b.rol || b.estado, "No hay cambios para guardar.").parse(req.body);
  res.json({ user: await clientes.cambiarUsuario(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.usuario), body) });
});
platformRoutes.post("/platform/tenants/:id/usuarios/:usuario/clave", limiter, async (req, res) => {
  const { email, devUrl } = await clientes.enviarEnlaceDeClave(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.usuario));
  res.json({ email, dev_url: devUrl });
});
platformRoutes.post("/platform/tenants/:id/usuarios/:usuario/sesiones", async (req, res) => {
  await clientes.cerrarSesiones(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.usuario));
  res.json({ ok: true });
});
platformRoutes.post("/platform/tenants/:id/baja", async (req, res) => {
  const body = z.object({ motivo: z.enum(clientes.MOTIVOS_BAJA), detalle: z.string().trim().max(500).optional() }).strict().parse(req.body);
  await clientes.darDeBaja(req.auth!, uuid.parse(req.params.id), body);
  res.json({ ok: true });
});
platformRoutes.delete("/platform/tenants/:id", async (req, res) => {
  const { confirmacion } = z.object({ confirmacion: z.string().max(60) }).strict().parse(req.body);
  await clientes.borrar(req.auth!, uuid.parse(req.params.id), confirmacion);
  res.json({ ok: true });
});
platformRoutes.get("/platform/inicio", async (req, res) => res.json(await inicio(req.auth!)));
platformRoutes.get("/platform/actividad", async (req, res) => {
  const filtro = z.object({ inmobiliaria: uuid.optional(), persona: uuid.optional(), tipo: z.enum(["clientes", "pagos", "planes", "avisos", "equipo", "soporte"]).optional(),
    pagina: z.coerce.number().int().min(1).max(10_000).default(1) }).parse(req.query);
  res.json(await clientes.actividad(req.auth!, filtro));
});

const precio = z.number().min(0).max(9_999_999_999).multipleOf(0.01).nullable().default(null);
const plan = z.object({ nombre: z.string().trim().min(2).max(60), descripcion: z.string().trim().max(300).nullable().default(null).transform((v) => v || null), limites: limitesSchema, funciones: funcionesSchema.default({}),
  moneda: z.enum(["USD", "ARS"]).default("USD"), precioMensual: precio, precioAnual: precio, orden: z.number().int().min(0).max(999).default(0), recomendado: z.boolean().default(false) }).strict();
const alcance = z.object({ aplicar: z.enum(["nuevos", "todos"]).default("todos"), desde: z.string().date().default(() => rentalDay()) });
platformRoutes.get("/platform/plans", async (req, res) => res.json({ data: await planes.listPlans(req.auth!) }));
platformRoutes.post("/platform/plans", async (req, res) => res.status(201).json({ plan: await planes.createPlan(req.auth!, plan.parse(req.body)) }));
platformRoutes.patch("/platform/plans/:id", async (req, res) => {
  const { aplicar, desde, ...datos } = req.body as Record<string, unknown>;
  res.json({ plan: await planes.updatePlan(req.auth!, uuid.parse(req.params.id), plan.parse(datos), alcance.parse({ aplicar, desde })) });
});
platformRoutes.post("/platform/plans/:id/estado", async (req, res) => {
  const body = z.union([z.object({ archivado: z.boolean() }).strict(), z.object({ inicial: z.literal(true) }).strict()]).parse(req.body);
  res.json({ plan: await planes.estadoDelPlan(req.auth!, uuid.parse(req.params.id), body) });
});
platformRoutes.delete("/platform/plans/:id", async (req, res) => { await planes.deletePlan(req.auth!, uuid.parse(req.params.id)); res.status(204).end(); });
platformRoutes.post("/platform/tenants/:id/pedido-plan/rechazar", async (req, res) => { await planes.rechazarPedido(req.auth!, uuid.parse(req.params.id)); res.json({ ok: true }); });
const nivel = z.enum(["completo", "soporte"]);
platformRoutes.get("/platform/operators", async (req, res) => res.json({ data: await platform.listOperators(req.auth!) }));
platformRoutes.post("/platform/operators", limiter, async (req, res) => {
  const body = z.object({ nombre: z.string().trim().min(2).max(120), email: z.string().email().max(254), password, nivel: nivel.default("completo") }).parse(req.body);
  res.status(201).json({ user: await platform.createOperator(req.auth!, body) });
});
platformRoutes.patch("/platform/operators/:id", async (req, res) => {
  const body = z.object({ nombre: z.string().trim().min(2).max(120).optional(), email: z.string().email().max(254).optional(), estado: z.enum(["activo", "inactivo"]).optional(), nivel: nivel.optional() }).strict().parse(req.body);
  res.json({ user: await platform.updateOperator(req.auth!, uuid.parse(req.params.id), body) });
});
platformRoutes.delete("/platform/operators/:id", async (req, res) => res.json({ user: await platform.updateOperator(req.auth!, uuid.parse(req.params.id), {}, true) }));
platformRoutes.post("/platform/operators/:id/sesiones", async (req, res) => { await platform.cerrarSesionesDe(req.auth!, uuid.parse(req.params.id)); res.json({ ok: true }); });
platformRoutes.get("/platform/security", async (req, res) => res.json(await security.securityStatus(req.auth!)));
platformRoutes.use("/platform/security", limiter);
platformRoutes.post("/platform/security/password", async (req, res) => {
  const body = z.object({ newPassword: password, otp: z.string().max(100).optional() }).parse(req.body);
  res.json(await security.changeOwnPassword(req.auth!.userId, body.newPassword, body.otp));
});
platformRoutes.post("/platform/security/sesiones/cerrar", async (req, res) => { await security.cerrarSesiones(req.auth!, z.object({ id: uuid.optional() }).strict().parse(req.body).id); res.json({ ok: true }); });
platformRoutes.post("/platform/security/2fa/setup", async (req, res) => { const { password, otp } = proof.parse(req.body); res.json(await security.setupTotp(req.auth!.userId, password, otp)); });
platformRoutes.post("/platform/security/2fa/enable", async (req, res) => res.json(await security.enableTotp(req.auth!.userId, z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body).code)));
platformRoutes.post("/platform/security/passkeys/options", async (req, res) => {
  const body = proof.parse(req.body); res.json(await security.registrationOptions(req.auth!.userId, body.password, body.otp));
});
platformRoutes.post("/platform/security/passkeys/verify", async (req, res) => {
  const body = z.object({ challengeId: z.string().length(64), response: credential, nombre: z.string().trim().min(1).max(100) }).parse(req.body);
  res.json(await security.registerPasskey(req.auth!.userId, body.challengeId, body.response as unknown as RegistrationResponseJSON, body.nombre));
});
platformRoutes.post("/platform/security/passkeys/remove", async (req, res) => {
  const body = proof.extend({ id: z.string().min(1).max(1024) }).parse(req.body);
  res.json(await security.removePasskey(req.auth!.userId, body.id, body.password, body.otp));
});
