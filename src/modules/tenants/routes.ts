import { Router } from "express";
import { z } from "zod";
import { funcionesSchema } from "../../lib/funciones.js";
import { limitesSchema } from "../../lib/limites.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithContext } from "../../lib/prisma.js";
import {upload} from "../public-site/assets.js";
import { preview, readAgencyProfile, readSite, siteChange, writeSite } from "../public-site/versions.js";
import { cambiarEstado } from "../platform/clientes.js";
import * as tenants from "./service.js";

export const tenantRoutes = Router();

tenantRoutes.use("/tenants", requireAuth);

tenantRoutes.get("/tenants/current/site", requireRole("admin"), async (req, res) => {
  const read = req.query.vista === "perfil" ? readAgencyProfile : readSite;
  res.set("Cache-Control","private, no-store").json(await read(req.auth!));
});

tenantRoutes.post("/tenants/current/site/media",requireRole("admin"),async(req,res)=>{
  const auth=req.auth!;
  res.status(201).json(await runWithContext(auth,tx=>upload(tx,auth.tenantId!,req.body)));
});
tenantRoutes.get("/tenants/current/site/preview",requireRole("admin"),async(req,res)=>{
  const auth=req.auth!;
  const version=z.coerce.number().int().nonnegative().parse(req.query.version);
  res.set("Cache-Control","private, no-store").json(await runWithContext(auth,tx=>preview(tx,auth.tenantId!,version),{isolationLevel:"RepeatableRead"}));
});

tenantRoutes.put("/tenants/current/site", requireRole("admin"), async (req, res) => {
  const auth = req.auth!;
  const input = siteChange.parse(req.body);
  res.json(await runWithContext(auth, tx => writeSite(tx, auth.tenantId!, auth.userId, input)));
});

tenantRoutes.get("/tenants", requireRole("super_admin"), async (req, res) => {
  res.json({ data: await tenants.listTenants(req.auth!) });
});

tenantRoutes.post("/tenants", requireRole("super_admin"), async (req, res) => {
  const body = z
    .object({
      nombre: z.string().min(1),
      slug: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,47}[a-z0-9]$/, "Identificador inválido: usá minúsculas, números y guiones, sin guion al final."),
      admin_email: z.string().email(),
      plan_id: z.string().uuid().optional(),
      martina: z.boolean().optional(),
      ciclo: z.enum(["mensual", "anual"]).optional(),
      prueba_hasta: z.string().date().optional(),
      responsable: z.string().trim().max(120).optional(),
      telefono: z.string().trim().max(40).optional()
    })
    .parse(req.body);
  const result = await tenants.createTenant(req.auth!, {
    nombre: body.nombre,
    slug: body.slug,
    adminEmail: body.admin_email,
    planId: body.plan_id,
    martina: body.martina,
    ciclo: body.ciclo,
    pruebaHasta: body.prueba_hasta,
    responsable: body.responsable,
    telefono: body.telefono
  });
  res.status(201).json({ tenant: result.tenant, ...(result.devInvitationUrl
    ? { dev_invitation_url: result.devInvitationUrl } : {}) });
});

tenantRoutes.get(
  "/tenants/current",
  requireRole("admin", "agente"),
  async (req, res) => {
    res.json({ tenant: await tenants.currentTenant(req.auth!) });
  }
);

tenantRoutes.get("/tenants/current/consumo", requireRole("admin"), async (req, res) => {
  res.json(await tenants.consumoDelMes(req.auth!));
});

tenantRoutes.patch("/tenants/current", requireRole("admin"), async (req, res) => {
  const body = z
    .object({
      logo_url: z.string().url().nullable().optional(),
      nombre: z.string().trim().min(2).max(120).optional(),
      config_sitio: z.object({
        descripcion: z.string().trim().min(30).max(500),
        telefono: z.string().trim().max(40).optional(),
        email: z.union([z.string().email().max(254), z.literal("")]).optional(),
        direccion: z.string().trim().max(200).optional(),
        ciudad: z.string().trim().max(100).optional(),
        imagen_portada_url: z.union([z.string().url(), z.literal("")]).optional(),
        lema: z.string().trim().max(100).optional(),
        color_primario: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Elegí un color hexadecimal válido.").optional()
      }).strict().optional(),
      website_mode: z.enum(["managed", "custom"]).optional(),
      site_published: z.boolean().optional(),
      agent_config: z.object({
        // Todo es opcional: sin configuración, Martina atiende con la guía común.
        model: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/, "Identificador de modelo OpenAI inválido.").optional(),
        nombre: z.string().trim().min(2).max(40).optional(),
        presentacion: z.string().trim().max(160).optional(),
        quien_atiende: z.string().trim().max(60).optional(),
        ciudad: z.string().trim().max(100).optional(),
        instructions: z.string().trim().max(6000).optional(),
        tono:z.string().trim().max(300).optional(), faq:z.string().trim().max(4000).optional(), reglas_catalogo:z.string().trim().max(2000).optional()
      }).strict().optional(),
      agente_activo: z.boolean().optional(),
      seguimiento_activo: z.boolean().optional(),
      seguimiento_mensaje_1: z.string().trim().min(1).max(1000).optional(),
      seguimiento_mensaje_2: z.string().trim().min(1).max(1000).optional()
    })
    .parse(req.body);
  const tenant = await tenants.updateCurrentTenant(req.auth!, {
    logoUrl: body.logo_url,
    nombre: body.nombre,
    configSitio: body.config_sitio,
    sitePublished: body.site_published,
    websiteMode: body.website_mode,
    agentConfig: body.agent_config,
    agentEnabled: body.agente_activo,
    followupEnabled: body.seguimiento_activo,
    followupFirstMessage: body.seguimiento_mensaje_1,
    followupSecondMessage: body.seguimiento_mensaje_2
  });
  res.json({ tenant });
});

tenantRoutes.patch("/tenants/:id", requireRole("super_admin"), async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const body = z.union([
    z.object({ estado: z.enum(["activo", "suspendido"]) }).strict(),
    z.object({ plan_id: z.string().uuid().nullable(), desde: z.string().date(), limites: limitesSchema, funciones: funcionesSchema, ciclo: z.enum(["mensual", "anual"]), prueba_hasta: z.string().date().nullable() }).partial().strict()
      .refine((b) => Object.keys(b).length > 0, "No hay cambios para guardar.")
  ]).parse(req.body);
  const tenant = "estado" in body
    ? await cambiarEstado(req.auth!, id, body.estado)
    : await tenants.updateTenantPlan(req.auth!, id, { planId: body.plan_id, desde: body.desde, limites: body.limites, funciones: body.funciones, ciclo: body.ciclo, pruebaHasta: body.prueba_hasta });
  res.json({ tenant });
});
