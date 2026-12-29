import { byPublicSlug, privacySelect, redact, locationPoint } from "./privacy.js";
import { assetBytes, base, mediaUrls } from "./assets.js";
import { browserEvent, countEvent } from "./metrics.js";
import rateLimit from "express-rate-limit";
import { Router } from "express";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { catalog, catalogQuery } from "./catalog.js";
import { publicBrand } from "./versions.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";

export const publicSiteRoutes = Router();

const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/);
const propertySlugSchema = z.string().regex(/^[a-z0-9-]{1,200}$/);
const CARD_SELECT = {
  ...privacySelect,
  slug: true,
  titulo: true,
  descripcion: true,
  operacion: true,
  tipo: true,
  precio: true,
  moneda: true,
  precioAlquiler: true,
  monedaAlquiler: true,
  ciudad: true,
  zona: true,
  direccion: true,
  ambientes: true,
  dormitorios: true,
  banios: true,
  supCubierta: true,
  supTotal: true,
  destacada: true,
  images: { select: { url: true, esPortada: true, orden: true }, orderBy: { orden: "asc" as const } }
} as const;

// Evitar que ampliar una ficha cambie también el listado o la descarga.
const DETAIL_SELECT = {
  ...CARD_SELECT,
  cochera: true,
  cocheraCubierta: true,
  ambientesLista: true,
  comodidades: true,
  servicios: true,
  disponibilidad: true,
  disponibleDesde: true,
  linkMaps: true,
  lat: true,
  lng: true,
  webCenter: true,
  destino: true,
  plazoContrato: true,
  ajuste: true,
  indiceAjuste: true,
  indiceFijoPct: true,
  expensas: true,
  deposito: true,
  garantia: true,
  amoblado: true,
  mascotas: true,
  aceptaNinos: true,
  webRequirements: true
} as const;
const EXPORT_SELECT = { ...CARD_SELECT };
const visible = { estado: "disponible", administrationOnly: false } as const;

function inventory<T>(tenantId: string, read: (tx: Tx) => Promise<T>) {
  return runWithContext(
    { tenantId, rol: "public" },
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.public_site','1',true)`;
      return read(tx);
    },
    { isolationLevel: "RepeatableRead" }
  );
}

export async function publishedSite(slug: string) {
  const tenant = await runWithContext({ rol: "auth" }, (tx) =>
    tx.tenant.findUnique({
      where: { slug },
      select: {
        id: true,
        nombre: true,
        slug: true,
        logoUrl: true,
        configSitio: true,
        estado: true,
        webPrivacy: true,
        sitePublished: true,
        sitePublication: { select: { config: true } }
      }
    })
  );
  if (!tenant || tenant.estado !== "activo" || !tenant.sitePublished) {
    throw new ApiError("NOT_FOUND", "El sitio no está disponible.");
  }
  return { id: tenant.id, privacy: tenant.webPrivacy, public: publicBrand(tenant) };
}

publicSiteRoutes.use("/public/sites", (_req, res, next) => {
  // La suspensión o despublicación debe ocultar el sitio en el próximo request.
  res.set("Cache-Control", "no-store");
  next();
});

publicSiteRoutes.get("/public/sites", async (_req, res) => {
  const sites = await runWithContext({ rol: "auth" }, (tx) =>
    tx.tenant.findMany({
      where: { sitePublished: true, estado: "activo" },
      select: { slug: true },
      orderBy: { slug: "asc" }
    })
  );
  res.json({ data: sites });
});

publicSiteRoutes.post(
  "/public/sites/:slug/eventos",
  rateLimit({ windowMs: 60000, limit: 300 }),
  async (req, res) => {
    const event = browserEvent.parse(req.body.evento);
    const site = await publishedSite(slugSchema.parse(req.params.slug));
    await countEvent(site.id, event);
    res.sendStatus(204);
  }
);

publicSiteRoutes.get("/public/sites/:slug/media/:id", async (req, res) => {
  const site = await publishedSite(slugSchema.parse(req.params.slug));
  const id = z.string().uuid().parse(req.params.id);
  if (!mediaUrls(site.public).includes(base(site.public.slug) + id))
    throw new ApiError("NOT_FOUND", "Imagen no publicada.");
  const bytes = await runWithContext({ rol: "auth", tenantId: site.id }, (tx) => assetBytes(tx, site.id, id));
  res.set("Cross-Origin-Resource-Policy", "cross-origin").type("image/webp").send(bytes);
});

publicSiteRoutes.get("/public/sites/:slug", async (req, res) => {
  const site = await publishedSite(slugSchema.parse(req.params.slug));
  res.json({ site: site.public });
});

publicSiteRoutes.get("/public/sites/:slug/catalogo", async (req, res) => {
  const site = await publishedSite(slugSchema.parse(req.params.slug));
  const query = catalogQuery.parse(req.query);
  res.json(await inventory(site.id, (tx) => catalog(tx, site.id, query, site.privacy, site.public.mapas)));
});

publicSiteRoutes.get("/public/sites/:slug/properties", async (req, res) => {
  const site = await publishedSite(slugSchema.parse(req.params.slug));
  const properties = await inventory(site.id, (tx) =>
    tx.property.findMany({
      where: { tenantId: site.id, ...visible },
      select: CARD_SELECT,
      orderBy: [{ destacada: "desc" }, { createdAt: "desc" }, { id: "asc" }]
    })
  );
  res.json({ data: properties.map((p) => redact(p, site.privacy)) });
});

publicSiteRoutes.get("/public/sites/:slug/export", async (req, res) => {
  const site = await publishedSite(slugSchema.parse(req.params.slug));
  const properties = await inventory(site.id, (tx) =>
    tx.property.findMany({
      where: { tenantId: site.id, ...visible },
      select: EXPORT_SELECT,
      orderBy: [{ destacada: "desc" }, { createdAt: "desc" }]
    })
  );
  res.set("Content-Disposition", `attachment; filename="${site.public.slug}-catalogo.json"`);
  res.json({
    exported_at: new Date().toISOString(),
    site: site.public,
    properties: properties.map((p) => redact(p, site.privacy))
  });
});

publicSiteRoutes.get("/public/sites/:slug/properties/:propertySlug", async (req, res) => {
  const site = await publishedSite(slugSchema.parse(req.params.slug));
  const propertySlug = propertySlugSchema.parse(req.params.propertySlug);
  const property = await inventory(site.id, (tx) =>
    tx.property.findFirst({
      where: { ...byPublicSlug(propertySlug, site.privacy), tenantId: site.id, ...visible },
      select: DETAIL_SELECT
    })
  );
  if (!property) throw new ApiError("NOT_FOUND", "El recurso no existe.");
  const { lat, lng, webCenter, ...listing } = property;
  const {
    linkMaps,
    destino,
    plazoContrato,
    ajuste,
    indiceAjuste,
    indiceFijoPct,
    expensas,
    deposito,
    garantia,
    amoblado,
    mascotas,
    aceptaNinos,
    webRequirements,
    ...base
  } = redact(listing, site.privacy);
  const punto = site.public.mapas ? locationPoint(base.ubicacion, webCenter, lat, lng) : null;
  const maps =
    site.public.mapas &&
    linkMaps &&
    /^https:\/\/(?:(?:www\.)?google\.com(?:\.ar)?\/maps\/|maps\.app\.goo\.gl\/|maps\.google\.com\/)/i.test(
      linkMaps
    )
      ? linkMaps
      : null;
  res.json({
    property: {
      ...base,
      punto,
      linkMaps: maps,
      ...(property.operacion === "venta"
        ? {}
        : {
            destino,
            plazoContrato,
            ajuste,
            indiceAjuste,
            indiceFijoPct,
            expensas,
            deposito,
            garantia,
            amoblado,
            mascotas,
            aceptaNinos,
            webRequirements
          })
    }
  });
});
