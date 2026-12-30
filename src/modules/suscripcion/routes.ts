import express, { Router, type Response } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import * as cuotas from "./cuotas.js";
import * as pagos from "./pagos.js";
import * as suscripcion from "./service.js";

export const suscripcionRoutes = Router();
suscripcionRoutes.use("/cuenta", requireAuth, requireRole("admin"));
const plataforma = ["/platform/tenants", "/platform/pagos", "/platform/transferencia"];
suscripcionRoutes.use(plataforma, requireAuth, requireRole("super_admin"));
suscripcionRoutes.use(["/cuenta", ...plataforma], (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });

suscripcionRoutes.get("/cuenta", async (req, res) => { res.json(await suscripcion.miCuenta(req.auth!)); });
suscripcionRoutes.get("/cuenta/planes", async (req, res) => { res.json(await suscripcion.planesDisponibles(req.auth!)); });
suscripcionRoutes.post("/cuenta/pedido-plan", async (req, res) => {
  const { plan_id } = z.object({ plan_id: z.string().uuid() }).strict().parse(req.body);
  await suscripcion.pedirPlan(req.auth!, plan_id);
  res.status(201).json({ ok: true });
});
suscripcionRoutes.post("/cuenta/datos", async (req, res) => { await suscripcion.pedirDatos(req.auth!); res.status(201).json({ ok: true }); });

const uuid = z.string().uuid(), fecha = z.string().date(), moneda = z.enum(["USD", "ARS"]), medio = z.enum(["transferencia", "efectivo", "tarjeta", "otro"]);
const importe = z.number().positive().max(9_999_999_999).multipleOf(0.01);
const calendario = z.object({ moneda, cuotas: z.array(z.object({ vencimiento: fecha, importe }).strict()).min(2).max(12) }).strict();
suscripcionRoutes.post("/platform/tenants/:id/acuerdos", async (req, res) => {
  res.status(201).json({ acuerdo: await cuotas.crearAcuerdo(req.auth!, uuid.parse(req.params.id), calendario.parse(req.body)) });
});
suscripcionRoutes.post("/platform/tenants/:id/acuerdos/:acuerdo/anular", async (req, res) => {
  const { motivo } = z.object({ motivo: z.string().trim().min(3).max(300) }).strict().parse(req.body);
  await cuotas.anularAcuerdo(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.acuerdo), motivo);
  res.json({ ok: true });
});
const abono = z.object({ acuerdo_id: uuid, operacion_id: uuid, saldo_esperado: importe,
  fecha, moneda, importe, medio, nota: z.string().trim().max(300).optional() }).strict();
const pago = z.object({
  fecha, desde: fecha, hasta: fecha, moneda, importe,
  medio, nota: z.string().trim().max(300).optional()
}).strict().refine((p) => p.hasta >= p.desde, { message: "El período termina antes de empezar.", path: ["hasta"] });

suscripcionRoutes.post("/platform/tenants/:id/pagos", async (req, res) => {
  res.status(201).json({ pago: await pagos.registrarPago(req.auth!, uuid.parse(req.params.id), z.union([pago, abono]).parse(req.body)) });
});
suscripcionRoutes.post("/platform/tenants/:id/pagos/:pago/anular", async (req, res) => {
  const { motivo } = z.object({ motivo: z.string().trim().min(3, "Contá por qué se anula.").max(300) }).strict().parse(req.body);
  await pagos.anularPago(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.pago), motivo);
  res.json({ ok: true });
});
const enviar = (res: Response, { nombre, mime, contenido }: Awaited<ReturnType<typeof pagos.comprobante>>) =>
  res.type(mime).set("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(nombre)}`).send(contenido);
suscripcionRoutes.post("/platform/tenants/:id/pagos/:pago/comprobante", express.raw({ type: "application/octet-stream", limit: "10mb" }), async (req, res) => {
  const nombre = z.string().trim().min(1).max(200).parse(req.query.nombre);
  await pagos.adjuntarComprobante(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.pago), nombre, req.body);
  res.status(201).json({ ok: true });
});
suscripcionRoutes.get("/platform/tenants/:id/pagos/:pago/comprobante", async (req, res) => {
  enviar(res, await pagos.comprobante(req.auth!, uuid.parse(req.params.id), uuid.parse(req.params.pago)));
});
suscripcionRoutes.get("/cuenta/pagos/:pago/comprobante", async (req, res) => {
  enviar(res, await pagos.comprobante(req.auth!, req.auth!.tenantId!, uuid.parse(req.params.pago)));
});
suscripcionRoutes.get("/platform/pagos", async (req, res) => {
  res.json(await pagos.listarPagos(req.auth!, z.object({ mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(), medio: medio.optional(), moneda: moneda.optional(), ver: z.enum(["sin_comprobante", "anulados"]).optional() }).parse(req.query)));
});
suscripcionRoutes.put("/platform/tenants/:id/precio", async (req, res) => {
  const precio = z.object({ importe: z.number().min(0).max(9_999_999_999).multipleOf(0.01), moneda, motivo: z.string().trim().min(3, "Contá por qué tiene otro precio.").max(200), hasta: fecha.nullable() }).strict().nullable();
  await pagos.acordarPrecio(req.auth!, uuid.parse(req.params.id), z.object({ precio }).strict().parse(req.body).precio);
  res.json({ ok: true });
});
suscripcionRoutes.post("/platform/tenants/:id/recordatorio", async (req, res) => { res.json(await pagos.recordarPago(req.auth!, uuid.parse(req.params.id))); });
suscripcionRoutes.get("/platform/transferencia", async (req, res) => { res.json(await pagos.leerTransferencia(req.auth!)); });
suscripcionRoutes.put("/platform/transferencia", async (req, res) => {
  const dato = (max: number) => z.string().trim().max(max).transform((v) => v || undefined).optional();
  await pagos.guardarTransferencia(req.auth!, z.object({ alias: dato(60), titular: dato(120), indicaciones: dato(500) }).strict().parse(req.body));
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
