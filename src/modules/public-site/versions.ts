import { base, assetBytes, mediaUrls } from "./assets.js";
import { catalog, catalogQuery } from "./catalog.js";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/errors.js";
import { exigirFuncion } from "../../lib/funciones.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";

const asset = z
  .union([
    z.literal(""),
    z
      .string()
      .url()
      .max(2048)
      .refine((value) => {
        if (!URL.canParse(value)) return false;
        const url = new URL(value);
        return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
      })
  ])
  .default("");
const text = (length: number) => z.string().trim().max(length).default("");

const section = { visible: z.boolean().default(true), titulo: text(100), bajada: text(240) };
const requiredText = (length: number) => z.string().trim().min(1).max(length);
const service = z
  .object({
    titulo: requiredText(64),
    descripcion: text(180),
    icono: z.enum(["casa", "llave", "mensaje", "edificio", "tasacion", "administracion"]),
    destino: z.enum(["venta", "alquiler", "consulta", "tasacion", "administracion"])
  })
  .strict();
const whatsapp = z.union([z.literal(""), z.string().regex(/^\+?[1-9]\d{7,14}$/)]).default("");
const branch = z
  .object({
    clave: z
      .string()
      .regex(/^[a-z0-9-]{1,48}$/)
      .optional(),
    zona: text(100),
    telefono: text(40),
    whatsapp,
    email: z.union([z.literal(""), z.string().email().max(254)]).default(""),
    enlace: asset,
    principal: z.boolean().default(false),
    nombre: requiredText(64),
    direccion: requiredText(200),
    horarios: text(120)
  })
  .strict();
const initialServices = [
  {
    titulo: "Comprar una propiedad",
    descripcion: "Explorá las opciones disponibles en venta.",
    icono: "casa",
    destino: "venta"
  },
  {
    titulo: "Encontrar un alquiler",
    descripcion: "Conocé las propiedades disponibles en alquiler.",
    icono: "llave",
    destino: "alquiler"
  },
  {
    titulo: "Asesoramiento",
    descripcion: "Contanos qué necesitás y te orientamos.",
    icono: "mensaje",
    destino: "consulta"
  }
] satisfies z.infer<typeof service>[];

const homeSection = z.discriminatedUnion("clave", [
  z
    .object({
      clave: z.literal("portada"),
      ...section,
      imagen_movil_url: asset,
      encuadre: z.enum(["left", "center", "right", "top", "bottom"]).default("center"),
      oscurecimiento: z.number().int().min(35).max(85).default(55)
    })
    .strict(),
  z.object({ clave: z.literal("destacadas"), ...section }).strict(),
  z
    .object({
      clave: z.literal("nosotros"),
      ...section,
      historia: text(1200),
      matricula: text(100),
      equipo: text(400),
      valores: text(400),
      imagen_url: asset,
      desde: z.number().int().min(1800).max(new Date().getFullYear()).nullable().default(null)
    })
    .strict(),
  z
    .object({
      clave: z.literal("servicios"),
      ...section,
      items: z.array(service).min(1).max(6).default(initialServices)
    })
    .strict(),
  z.object({ clave: z.literal("tasaciones"), ...section }).strict(),
  z
    .object({
      clave: z.literal("contacto"),
      ...section,
      horarios: text(120),
      sucursales: z.array(branch).max(6).default([])
    })
    .strict()
]);
const keys = ["portada", "destacadas", "nosotros", "servicios", "tasaciones", "contacto"];
const home = z
  .array(homeSection)
  .length(keys.length)
  .refine(
    (rows) => new Set(rows.map((row) => row.clave)).size === keys.length,
    "Secciones repetidas o faltantes."
  );

const rawConfig = z
  .object({
    esquema: z.literal(1).default(1),
    nombre: z.string().trim().min(2).max(120),
    descripcion: text(500),
    lema: text(100),
    direccion: text(200),
    ciudad: text(100),
    telefono: text(40),
    email: z.union([z.literal(""), z.string().email().max(254)]).default(""),
    logo_url: asset,
    logo_claro_url: asset,
    favicon_url: asset,
    imagen_portada_url: asset,
    color_primario: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .default("#1b5148"),
    tipografia: z.enum(["geometrica", "inter"]).default("geometrica"),
    contacto: z.enum(["formulario", "telefono", "email"]).default("formulario"),
    mostrar_nosotros: z.boolean().default(true),
    plantilla: z.enum(["clasica", "actual"]).default("actual"),
    whatsapp,
    ubicacion: z.enum(["exacta", "aproximada", "oculta"]).default("exacta"),
    mapas: z.boolean().default(false),
    martina: z.boolean().default(false),
    saludo: text(160),
    logo_alt: text(100),
    portada_alt: text(150),
    seo_titulo: text(70),
    seo_descripcion: text(170),
    inicio: home.optional()
  })
  .strict();

export const siteConfig = rawConfig.transform((data, ctx) => {
  const inicio =
    data.inicio ??
    keys.map((clave) =>
      homeSection.parse({
        clave,
        visible: clave !== "nosotros" || data.mostrar_nosotros
      })
    );
  const contact = inicio.find((s) => s.clave === "contacto");
  if (contact) {
    contact.sucursales.forEach((s, i) => {
      s.clave ??= "sucursal-" + (i + 1);
    });
    if (
      new Set(contact.sucursales.map((s) => s.clave)).size !== contact.sucursales.length ||
      contact.sucursales.filter((s) => s.principal).length > 1
    )
      ctx.addIssue({ code: "custom", message: "Revisá las claves y la sucursal principal." });
  }
  return { ...data, inicio, mostrar_nosotros: inicio.some((s) => s.clave === "nosotros" && s.visible) };
});
type Site = z.infer<typeof siteConfig>;
type Legacy = { nombre: string; logoUrl: string | null; configSitio: Prisma.JsonValue };

export function legacySite(tenant: Legacy): Site {
  const raw = tenant.configSitio;
  const data = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const field = (key: string) => (typeof data[key] === "string" ? data[key].trim() : "");
  return siteConfig.parse({
    nombre: tenant.nombre,
    descripcion: field("descripcion"),
    lema: field("lema"),
    ciudad: field("ciudad"),
    direccion: field("direccion"),
    telefono: field("telefono"),
    email: rawConfig.shape.email.safeParse(field("email")).data,
    color_primario: rawConfig.shape.color_primario.safeParse(field("color_primario")).data,
    logo_url: asset.safeParse(tenant.logoUrl ?? "").data,
    imagen_portada_url: asset.safeParse(field("imagen_portada_url")).data,
    plantilla: "clasica"
  });
}

export function publicBrand(
  tenant: Legacy & { slug: string; sitePublication: { config: Prisma.JsonValue } | null }
) {
  const site = tenant.sitePublication ? siteConfig.parse(tenant.sitePublication.config) : legacySite(tenant);
  return {
    mapas: site.mapas,
    martina: site.martina,
    saludo: site.saludo,
    whatsapp: site.whatsapp,
    logo_alt: site.logo_alt,
    portada_alt: site.portada_alt,
    seo_titulo: site.seo_titulo,
    seo_descripcion: site.seo_descripcion,
    slug: tenant.slug,
    nombre: site.nombre,
    logo_url: site.logo_url || null,
    descripcion: site.descripcion || null,
    telefono: site.telefono || null,
    email: site.email || null,
    direccion: site.direccion || null,
    ciudad: site.ciudad || null,
    lema: site.lema || null,
    inicio: site.inicio.filter((s) => s.visible),
    imagen_portada_url: site.inicio.some((s) => s.clave === "portada" && s.visible)
      ? site.imagen_portada_url || null
      : null,
    color_primario: site.color_primario,
    logo_claro_url: site.logo_claro_url || null,
    favicon_url: site.favicon_url || null,
    tipografia: site.tipografia,
    contacto: site.contacto,
    mostrar_nosotros: site.mostrar_nosotros,
    plantilla: site.plantilla
  };
}

const version = z.number().int().nonnegative();
// El perfil y el editor web comparten una revisión. El perfil no puede modificar
// el modo de sitio, las opciones de privacidad ni el orden de las secciones.
const agencyProfile = rawConfig.pick({
  nombre: true, descripcion: true, telefono: true, email: true, whatsapp: true,
  direccion: true, ciudad: true, logo_url: true, logo_claro_url: true,
  favicon_url: true, imagen_portada_url: true, logo_alt: true, portada_alt: true
}).partial().required({ nombre: true }).extend({
  horarios: text(120).optional(),
  imagen_movil_url: asset.optional(),
  imagen_equipo_url: asset.optional()
});

export const siteChange = z.discriminatedUnion("accion", [
  z.object({ accion: z.literal("perfil"), version, perfil: agencyProfile }).strict(),
  z
    .object({
      accion: z.enum(["guardar", "publicar"]),
      version,
      config: rawConfig.partial().required({ nombre: true })
    })
    .strict(),
  z.object({ accion: z.literal("retirar"), version }).strict(),
  z.object({ accion: z.literal("restaurar"), version, origen: version }).strict()
]);

async function state(tx: Tx, tenantId: string) {
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: {
      slug: true,
      estado: true,
      nombre: true,
      logoUrl: true,
      configSitio: true,
      sitePublished: true,
      funcionesActivas: true,
      sitePublication: { select: { version: true } }
    }
  });
  const last = await tx.siteRevision.findFirst({ where: { tenantId }, orderBy: { version: "desc" } });
  const config = last ? siteConfig.parse(last.config) : legacySite(tenant);
  if (!last && !tenant.sitePublished && !config.descripcion) config.plantilla = "actual";
  return { tenant, version: last?.version ?? 0, config };
}

// Las imágenes nuevas siguen siendo privadas hasta publicar. Solo el administrador
// que edita el perfil necesita verlas en esta respuesta.
export function readAgencyProfile(auth: AccessClaims) {
  const tenantId = auth.tenantId!;
  return runWithContext(auth, async tx => {
    const { tenant, version, config } = await state(tx, tenantId);
    const mediaBase = base(tenant.slug);
    async function image(url: string) {
      if (!url.startsWith(mediaBase)) return url;
      const id = z.string().uuid().parse(url.slice(mediaBase.length));
      const bytes = await assetBytes(tx, tenantId, id);
      return "data:image/webp;base64," + bytes.toString("base64");
    }
    return {
      config, version, publicada: tenant.sitePublished ? (tenant.sitePublication?.version ?? 0) : null,
      images: { logo: await image(config.logo_url), cover: await image(config.imagen_portada_url) }
    };
  }, { isolationLevel: "RepeatableRead" });
}

export function readSite(auth: AccessClaims) {
  const tenantId = auth.tenantId!;
  return runWithContext(
    auth,
    async (tx) => {
      const { tenant, version, config } = await state(tx, tenantId);
      const history = await tx.siteRevision.findMany({
        where: { tenantId },
        orderBy: { version: "desc" },
        take: 20,
        select: { version: true, action: true, createdAt: true }
      });
      const activa = await tx.channelAccount.findFirst({
        where: { tenantId, canal: "web", estado: "activa" },
        select: { id: true }
      });
      const metrics = await tx.$queryRaw<
        { event: string; total: number }[]
      >`SELECT event,sum(total)::int AS total FROM site_metrics WHERE tenant_id=${tenantId}::uuid AND day>=current_date-29 GROUP BY event`;
      return {
        capabilities: { martina: Boolean(activa), mapas: true },
        metrics,
        version,
        config,
        publicada: tenant.sitePublished ? (tenant.sitePublication?.version ?? 0) : null,
        history
      };
    },
    { isolationLevel: "RepeatableRead" }
  );
}

export async function preview(tx: Tx, tenantId: string, expected: number) {
  const { tenant, config, version } = await state(tx, tenantId);
  if (expected !== version) throw new ApiError("CONFLICT", "Actualizá la revisión antes de previsualizar.");
  const site = publicBrand({ ...tenant, sitePublication: { config } });
  let json = JSON.stringify(site);
  for (const url of new Set(mediaUrls(site))) {
    if (!url?.startsWith(base(tenant.slug))) continue;
    const bytes = await assetBytes(
      tx,
      tenantId,
      z
        .string()
        .uuid()
        .parse(url.slice(base(tenant.slug).length))
    );
    json = json.replaceAll(
      JSON.stringify(url),
      JSON.stringify("data:image/webp;base64," + bytes.toString("base64"))
    );
  }
  const properties = await catalog(tx, tenantId, catalogQuery.parse({ vista: "inicio" }), config.ubicacion);
  return { site: JSON.parse(json) as typeof site, properties, version, expires: Date.now() + 300000 };
}

export async function snapshotLegacy(tx: Tx, tenantId: string, actorId: string, config: Site) {
  const previous = { tenantId, version: 0, config };
  await tx.siteRevision.create({ data: { ...previous, actorId, action: "migrar" } });
  await tx.sitePublication.create({ data: previous });
}

function agencyAlt(name: string, city: string) {
  const cover = `Portada de ${name}` + (city ? ` en ${city}` : "");
  return {
    logo_alt: name.slice(0, 100).trimEnd(),
    portada_alt: cover.slice(0, 150).trimEnd()
  };
}

export async function writeSite(tx: Tx, tenantId: string, actorId: string, input: z.infer<typeof siteChange>) {
  // Mismo bloqueo que el editor anterior para serializar la primera migración.
  await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenantId}::uuid FOR UPDATE`;
  const current = await state(tx, tenantId);
  if (current.version !== input.version)
    throw new ApiError("CONFLICT", "El sitio cambió. Actualizá la página antes de guardar.");
  const { tenant } = current;
  const publish = input.accion === "publicar";
  if (publish) exigirFuncion("web", tenant.funcionesActivas);
  let config = current.config;
  if (input.accion === "perfil") {
    const { horarios, imagen_movil_url, imagen_equipo_url, ...fields } = input.perfil;
    const inicio = config.inicio.map((section) => {
      if (section.clave === "portada" && imagen_movil_url !== undefined) return { ...section, imagen_movil_url };
      if (section.clave === "nosotros" && imagen_equipo_url !== undefined) return { ...section, imagen_url: imagen_equipo_url };
      if (section.clave === "contacto" && horarios !== undefined) return { ...section, horarios };
      return section;
    });
    const name = fields.nombre;
    const city = fields.ciudad ?? config.ciudad;
    const replacedLogo = fields.logo_url !== undefined && fields.logo_url !== config.logo_url;
    config = siteConfig.parse({
      ...config, ...fields, inicio,
      ...agencyAlt(name, city),
      // SiteMark usa el logo principal sobre blanco si no hay una versión para fondos oscuros.
      logo_claro_url: replacedLogo ? "" : config.logo_claro_url
    });
  }
  if ("config" in input) {
    // Los clientes de la fase 1 solo conocen el interruptor de Nosotros.
    const inicio =
      input.config.inicio ??
      config.inicio.map((s) =>
        s.clave === "nosotros" ? { ...s, visible: input.config.mostrar_nosotros ?? s.visible } : s
      );
    const previousAlt = agencyAlt(config.nombre, config.ciudad);
    config = siteConfig.parse({ ...config, ...input.config, inicio });
    // Si se cambia la identidad desde Mi sitio web, mantener sincronizados los textos
    // generados y respetar las descripciones personalizadas del editor avanzado.
    const nextAlt = agencyAlt(config.nombre, config.ciudad);
    for (const key of ["logo_alt", "portada_alt"] as const) {
      if (!config[key] || config[key] === previousAlt[key]) config[key] = nextAlt[key];
    }
  }
  if (input.accion === "restaurar") {
    const old = await tx.siteRevision.findUnique({
      where: { tenantId_version: { tenantId, version: input.origen } }
    });
    if (!old) throw new ApiError("NOT_FOUND", "La revisión no existe.");
    config = siteConfig.parse(old.config);
  }
  if (publish && (tenant.estado !== "activo" || config.descripcion.length < 30))
    throw new ApiError("CONFLICT", "Completá la descripción antes de publicar un sitio activo.");
  if (publish && !config.inicio.some((s) => s.visible && s.clave !== "destacadas"))
    throw new ApiError("CONFLICT", "Mostrá al menos una sección que no dependa de tener propiedades.");
  if (
    publish &&
    config.contacto === "formulario" &&
    !config.inicio.some((s) => s.visible && s.clave === "contacto")
  )
    throw new ApiError("CONFLICT", "Para ocultar Contacto, elegí Llamar o Enviar email como botón de contacto.");
  if (
    publish &&
    ((config.contacto === "telefono" && !/\d{6}/.test(config.telefono.replace(/\D/g, ""))) ||
      (config.contacto === "email" && !config.email))
  )
    throw new ApiError("CONFLICT", "Completá el dato del botón de contacto antes de publicar.");

  for (const url of new Set(mediaUrls(config))) {
    if (!url?.includes("/v1/public/sites/") || !url.includes("/media/")) continue;
    if (!url.startsWith(base(tenant.slug)))
      throw new ApiError("VALIDATION_ERROR", "La imagen no pertenece a este sitio.");
    await assetBytes(
      tx,
      tenantId,
      z
        .string()
        .uuid()
        .parse(url.slice(base(tenant.slug).length))
    );
  }
  if (!tenant.sitePublication && tenant.sitePublished) await snapshotLegacy(tx, tenantId, actorId, current.config);
  const version = current.version + 1;
  const action = input.accion === "perfil" ? "guardar" : input.accion;
  await tx.siteRevision.create({ data: { tenantId, version, config, action, actorId } });
  if (publish) {
    await tx.sitePublication.upsert({
      where: { tenantId },
      create: { tenantId, version, config },
      update: { version, config }
    });
  }
  // Antes de website_mode, el panel infería el modo solo mientras el sitio estaba publicado.
  const raw = tenant.configSitio;
  const settings = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const adopt = !settings.website_mode && input.accion !== "perfil";
  if (adopt || publish || input.accion === "retirar") {
    await tx.tenant.update({
      where: { id: tenantId },
      data: {
        ...(publish ? { webPrivacy: config.ubicacion } : {}),
        ...(adopt ? { configSitio: { ...settings, website_mode: "managed" } } : {}),
        ...(publish || input.accion === "retirar" ? { sitePublished: publish } : {})
      }
    });
  }
  return { version };
}
