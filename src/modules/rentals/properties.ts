import { Prisma } from "@prisma/client";
import { displayStatus, owners, propertySummary } from "./portfolio.js";
import { rentalDay } from "./billing.worker.js";
import {runWithRentalContext} from "./management-context.js";
import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithContext } from "../../lib/prisma.js";
import { TIPOS_FILTRO, tipoDeAlta } from "../../lib/property-opciones.js";
import { ApiError } from "../../lib/errors.js";
import { reservarCupo } from "../properties/cupo.js";

export const managedPropertyRoutes = Router();
managedPropertyRoutes.use("/rental-properties", requireAuth, requireRole("admin", "agente"));
const select = { id: true, titulo: true, direccion: true, tipo: true, estado: true, operacion: true, managed: true, administrationOnly: true } as const;
// El listado del asistente muestra la foto de portada y dónde queda.
const listSelect = { ...select, zona: true, ciudad: true,
  images: { select: { url: true }, orderBy: [{ esPortada: "desc" }, { orden: "asc" }], take: 1 } } satisfies Prisma.PropertySelect;
managedPropertyRoutes.get("/rental-properties", async (req, res) => {
  const query = z.object({ q: z.string().trim().max(160).default(""), page: z.coerce.number().int().min(1).max(100000).default(1),
    scope: z.enum(["managed", "eligible", "all"]).default("managed") }).parse(req.query);
  const result = await runWithRentalContext(req.auth!, async tx => {
    const where = { tenantId: req.auth!.tenantId!, ...(req.auth!.rol === "agente" ? { userId: req.auth!.userId } : {}), AND: [
      query.scope === "managed" ? { managed: true } : query.scope === "eligible" ? { OR: [{ managed: true }, { operacion: { in: ["alquiler", "ambos"] as ("alquiler" | "ambos")[] } }] } : {},
      query.q ? { OR: [{ titulo: { contains: query.q, mode: "insensitive" as const } }, { direccion: { contains: query.q, mode: "insensitive" as const } }] } : {}
    ] };
    const [data, total] = await Promise.all([tx.property.findMany({ where, select: listSelect, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * 20, take: 20 }), tx.property.count({ where })]);
    const summary=query.scope==="managed"&&data.length?await tx.$queryRaw<({id:string}&Record<string,unknown>)[]>`SELECT * FROM (${propertySummary(req.auth!,rentalDay())}) s WHERE id=ANY(${data.map(p=>p.id)}::uuid[])`:[];
    return { data:data.map(({ images, ...p })=>({...p,portada:images[0]?.url ?? null,...summary.find(s=>s.id===p.id)})), meta: { total, page: query.page, limit: 20 } };
  });
  res.json(result);
});
managedPropertyRoutes.post("/rental-properties", async (req, res) => {
  // B-9: alta mínima (título, dirección y tipo). Por defecto no se publica en el sitio.
  const { publicar, ...body } = z.object({ titulo: z.string().trim().min(3).max(160), direccion: z.string().trim().min(3).max(300),
    // `monoambiente` (pantallas viejas) se guarda como departamento.
    tipo: z.enum(TIPOS_FILTRO).transform(tipoDeAlta), publicar: z.boolean().default(false) }).strict().parse(req.body);
  const auth = req.auth!;
  const property = await runWithContext(auth, async tx => {
    await reservarCupo(tx, auth.tenantId!);
    return tx.property.create({ data: { ...body,
      tenantId: auth.tenantId!, userId: auth.userId, slug: `administracion-${randomUUID()}`,
      managed: true, administrationOnly: !publicar, estado: publicar ? "pausado" : "privado", operacion: "alquiler", precio: 0, moneda: "ARS"
    }, select });
  });
  res.status(201).json({ property });
});
// Lo que necesita el asistente de nuevo alquiler al elegir una propiedad existente:
// titularidad vigente, comisión de su categoría y estado de sus contratos.
managedPropertyRoutes.get("/rental-properties/:id/rental", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const auth = req.auth!, day = rentalDay();
  res.json(await runWithRentalContext(auth, async tx => {
    const found = await tx.property.findUnique({ where: { id, tenantId: auth.tenantId!, ...(auth.rol === "agente" ? { userId: auth.userId } : {}) }, select: { id: true } });
    if (!found) throw new ApiError("NOT_FOUND", "La propiedad no existe.");
    const [fee] = await tx.$queryRaw<{ percentage: string | null }[]>`SELECT rental_property_fee(${id}::uuid)::text AS percentage`;
    const contracts = await tx.$queryRaw<{ id: string; status: string }[]>(Prisma.sql`SELECT c.id,${displayStatus(day)} AS status
      FROM rental_contracts c WHERE c.property_id=${id}::uuid AND c.deleted_at IS NULL ORDER BY c.start_date DESC`);
    return { owners: await owners(tx, id, day), fee: fee?.percentage ?? null, contracts };
  }));
});
managedPropertyRoutes.post("/rental-properties/:id/manage", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const property = await runWithContext(req.auth!, async tx => {
    const where = { id, tenantId: req.auth!.tenantId!, ...(req.auth!.rol === "agente" ? { userId: req.auth!.userId } : {}) };
    const found = await tx.property.findUnique({ where, select: { id: true } });
    if (!found) throw new ApiError("NOT_FOUND", "La propiedad no existe.");
    return tx.property.update({ where, data: { managed: true }, select });
  });
  res.json({ property });
});
