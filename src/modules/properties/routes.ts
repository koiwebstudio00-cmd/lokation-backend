import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { config } from "../../config.js";
import { ApiError } from "../../lib/errors.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import {
  TIPOS_FILTRO,
  ESTADOS_PROPIEDAD,
  DESTINOS,
  PLAZOS,
  AJUSTES,
  INDICES,
  MASCOTAS,
  AMOBLADO,
  COCHERA,
  SI_NO_CONVENIR,
  GARANTIAS,
  DEPOSITOS,
  DISPONIBILIDAD,
  LLAVES,
  AMBIENTES_LISTA,
  COMODIDADES,
  SERVICIOS,
  normalizarTipoFiltro,
  tipoDeAlta
} from "../../lib/property-opciones.js";
import * as props from "./service.js";
import { copyDraftInput, generateCopyDraft } from "./copy-draft.js";

export const propertyRoutes = Router();

propertyRoutes.use("/properties", requireAuth, requireRole("admin", "agente", "community"));

// Altas y ediciones aceptan también `monoambiente` (pantallas viejas): se
// guarda como departamento con 0 dormitorios (ver toPropertyInput).
const tipoEnum = z.enum(TIPOS_FILTRO);
const estadoEnum = z.enum(ESTADOS_PROPIEDAD);

const filtersSchema = z.object({
  operacion: z.enum(["venta", "alquiler"]).optional(),
  // `monoambiente` (links viejos) = departamento + dormitorios 0.
  tipo: z.enum(TIPOS_FILTRO).optional(),
  // `estado=borrador` es el filtro "Borradores" del panel.
  estado: estadoEnum.optional(),
  vendedor: z.string().uuid().optional(),
  dormitorios: z.coerce.number().int().min(0).optional(),
  q: z.string().trim().min(1).optional(),
  // Propiedades con la zona pendiente de completar.
  zona_revisar: z.enum(["true", "false"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(props.PAGE_SIZE)
});

const idParam = () => z.string().uuid();

function parseFilters(query: unknown): props.PropertyFilters {
  const { zona_revisar, tipo, dormitorios, ...rest } = filtersSchema.parse(query);
  const t = normalizarTipoFiltro(tipo, dormitorios);
  return {
    ...rest,
    ...(t.tipo ? { tipo: t.tipo } : {}),
    ...(t.dormitorios !== undefined ? { dormitorios: t.dormitorios } : {}),
    ...(zona_revisar !== undefined ? { zonaRevisar: zona_revisar === "true" } : {})
  };
}

propertyRoutes.get("/properties", async (req, res) => {
  res.json(await props.listProperties(req.auth!, parseFilters(req.query)));
});

propertyRoutes.get("/properties/mine", async (req, res) => {
  res.json(await props.myProperties(req.auth!, parseFilters(req.query)));
});

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const textoCorto = (max: number) => z.string().trim().max(max).nullable().optional();
const casillas = <T extends readonly [string, ...string[]]>(vals: T) =>
  z
    .array(z.enum(vals))
    .max(vals.length)
    .transform((v) => [...new Set(v)]);

// Campos de alquiler (opcionales en create y update). En BD son enums; acá se
// valida contra el set canónico. Los "_otro"/pct acompañan a "otro"/"fijo".
const alquilerFields = {
  destino: z.enum(DESTINOS).nullable().optional(),
  plazo_contrato: z.enum(PLAZOS).nullable().optional(),
  plazo_otro: textoCorto(200),
  ajuste: z.enum(AJUSTES).nullable().optional(),
  ajuste_otro: textoCorto(200),
  indice_ajuste: z.enum(INDICES).nullable().optional(),
  indice_otro: textoCorto(200),
  indice_fijo_pct: z.coerce.number().min(0).max(999.99).nullable().optional(),
  expensas: textoCorto(200),
  mascotas: z.enum(MASCOTAS).nullable().optional(),
  amoblado: z.enum(AMOBLADO).nullable().optional(),
  // Precio de alquiler: solo aplica cuando operacion=ambos (o alquiler puro, que
  // usa `precio`). Nullable: se vacía si deja de ser "ambos".
  precio_alquiler: z.coerce.number().nonnegative().nullable().optional(),
  moneda_alquiler: z.enum(["ARS", "USD"]).nullable().optional(),
  lat: z.coerce.number().min(-90).max(90).nullable().optional(),
  lng: z.coerce.number().min(-180).max(180).nullable().optional()
};

// Campos del formulario único. Todos opcionales: qué hace falta para publicar
// lo decide completitud.ts.
const formularioFields = {
  cochera: z.enum(COCHERA).nullable().optional(),
  cochera_cubierta: z.boolean().nullable().optional(),
  ambientes_lista: casillas(AMBIENTES_LISTA).optional(),
  medidas_lote: textoCorto(100),
  comodidades: casillas(COMODIDADES).optional(),
  servicios: casillas(SERVICIOS).optional(),
  acepta_ninos: z.enum(SI_NO_CONVENIR).nullable().optional(),
  garantia: z.enum(GARANTIAS).nullable().optional(),
  deposito: z.enum(DEPOSITOS).nullable().optional(),
  deposito_detalle: textoCorto(200),
  disponibilidad: z.enum(DISPONIBILIDAD).nullable().optional(),
  disponible_desde: z.string().regex(DATE, "La fecha debe usar AAAA-MM-DD.").nullable().optional()
};

// Datos internos: van a `property_datos_internos`, que nunca sale por sitio,
// export, agente, portal ni a community. Solo los ven admin y vendedores.
const datosInternosSchema = z
  .object({
    llaves: z.enum(LLAVES).nullable().optional(),
    visitas: textoCorto(500),
    // Detalle de la garantía especial (qué pide el propietario).
    garantia_detalle: textoCorto(2000)
  })
  .strict();

const editableFields = {
  titulo: z.string().trim().min(1).optional(),
  descripcion: z.string().nullable().optional(),
  operacion: z.enum(["venta", "alquiler", "ambos"]).optional(),
  tipo: tipoEnum.optional(),
  precio: z.coerce.number().nonnegative().optional(),
  moneda: z.enum(["ARS", "USD"]).optional(),
  estado: estadoEnum.optional(),
  // destacada NO va acá a propósito: se cambia solo por PATCH /:id/destacada
  // (admin-only, ver properties/service.ts). Así queda un único camino para
  // tocarla y no hay que blindar cada edición general contra pisarla sin
  // querer.
  direccion: z.string().nullable().optional(),
  zona: z.string().nullable().optional(),
  // Referencia libre ("a 1 cuadra de la plaza"): NO es la zona ni la
  // dirección. Existe para que esos textos dejen de ir al campo zona.
  punto_referencia: z.string().trim().max(200).nullable().optional(),
  ciudad: z.string().nullable().optional(),
  ambientes: z.coerce.number().int().nonnegative().nullable().optional(),
  // 0 = Monoambiente.
  dormitorios: z.coerce.number().int().nonnegative().nullable().optional(),
  banios: z.coerce.number().int().nonnegative().nullable().optional(),
  sup_cubierta: z.coerce.number().nonnegative().nullable().optional(),
  sup_total: z.coerce.number().nonnegative().nullable().optional(),
  notas: z.string().nullable().optional(),
  requisitos: z.string().nullable().optional(),
  webLocation:z.enum(["exacta","aproximada","oculta"]).nullable().optional(),
  webBranch:z.string().regex(/^[a-z0-9-]{1,48}$/).nullable().optional(),
  webCenter:z.string().regex(/^-?\d{1,2}(\.\d{1,6})?,-?\d{1,3}(\.\d{1,6})?$/).refine(v=>Math.abs(Number(v.split(",")[0]))<=90 && Math.abs(Number(v.split(",")[1]))<=180).nullable().optional(),
  webRequirements:z.string().trim().max(800).nullable().optional(),
  link_maps: z.string().url("Debe ser un link válido.").nullable().optional(),
  // Responsable: solo el admin puede cargar o pasar la propiedad a otro admin o
  // vendedor activo de su tenant (lo validan el service y la base).
  user_id: z.string().uuid().optional(),
  datos_internos: datosInternosSchema.optional(),
  ...alquilerFields,
  ...formularioFields
};

// Body snake_case → columnas de Prisma.
type Body = z.infer<z.ZodObject<typeof editableFields>>;
function toPropertyInput(body: Body): {
  data: props.PropertyUpdate;
  userId?: string;
  datosInternos?: props.DatosInternosInput;
} {
  const {
    tipo,
    dormitorios,
    sup_cubierta,
    sup_total,
    link_maps,
    punto_referencia,
    plazo_contrato,
    plazo_otro,
    ajuste_otro,
    indice_ajuste,
    indice_otro,
    indice_fijo_pct,
    precio_alquiler,
    moneda_alquiler,
    cochera_cubierta,
    ambientes_lista,
    medidas_lote,
    acepta_ninos,
    deposito_detalle,
    disponible_desde,
    user_id,
    datos_internos,
    ...rest
  } = body;
  const set = <K extends string, V>(key: K, v: V) =>
    (v !== undefined ? { [key]: v } : {}) as Partial<Record<K, V>>;
  // `monoambiente` de una pantalla vieja: departamento con 0 dormitorios.
  const dormitoriosFinal = tipo === "monoambiente" && dormitorios === undefined ? 0 : dormitorios;
  return {
    data: {
      ...rest,
      ...set("tipo", tipo === undefined ? undefined : tipoDeAlta(tipo)),
      ...set("dormitorios", dormitoriosFinal),
      ...set("puntoReferencia", punto_referencia),
      ...set("supCubierta", sup_cubierta),
      ...set("supTotal", sup_total),
      ...set("linkMaps", link_maps),
      ...set("plazoContrato", plazo_contrato),
      ...set("plazoOtro", plazo_otro),
      ...set("ajusteOtro", ajuste_otro),
      ...set("indiceAjuste", indice_ajuste),
      ...set("indiceOtro", indice_otro),
      ...set("indiceFijoPct", indice_fijo_pct),
      ...set("precioAlquiler", precio_alquiler),
      ...set("monedaAlquiler", moneda_alquiler),
      ...set("cocheraCubierta", cochera_cubierta),
      ...set("ambientesLista", ambientes_lista),
      ...set("medidasLote", medidas_lote),
      ...set("aceptaNinos", acepta_ninos),
      ...set("depositoDetalle", deposito_detalle),
      ...set(
        "disponibleDesde",
        disponible_desde === undefined
          ? undefined
          : disponible_desde === null
            ? null
            : new Date(`${disponible_desde}T00:00:00Z`)
      )
    },
    ...(user_id !== undefined ? { userId: user_id } : {}),
    ...(datos_internos !== undefined
      ? {
          datosInternos: {
            ...set("llaves", datos_internos.llaves),
            ...set("visitas", datos_internos.visitas),
            ...set("garantiaDetalle", datos_internos.garantia_detalle)
          }
        }
      : {})
  };
}

// Alta: los cuatro obligatorios de siempre más, opcionalmente, todo lo demás en
// el mismo pedido (así el panel publica de una vez y no queda un borrador
// huérfano si un segundo paso falla). Si el estado no es `borrador`, la
// propiedad tiene que estar completa (422 INCOMPLETE con los campos).
// Sin .strict() a propósito: el alta nunca rechazó campos de más y /v1 no rompe.
const createSchema = z.object({
  ...editableFields,
  titulo: z.string().trim().min(1, "El título es obligatorio."),
  operacion: z.enum(["venta", "alquiler", "ambos"]),
  tipo: tipoEnum,
  precio: z.coerce.number().nonnegative("El precio es obligatorio."),
  moneda: z.enum(["ARS", "USD"]).default("ARS"),
  // Inventario solo administrativo: queda privado y no pide completitud.
  administrationOnly: z.boolean().optional(),
  // El vendedor puede fijar el estado ya en el alta (ej: cargar una privada).
  estado: estadoEnum.default("disponible")
});

propertyRoutes.post("/properties", async (req, res) => {
  const { administrationOnly, ...body } = createSchema.parse(req.body);
  const { data, userId, datosInternos } = toPropertyInput(body);
  const property = await props.createProperty(
    req.auth!,
    {
      ...data,
      titulo: body.titulo,
      operacion: body.operacion,
      tipo: tipoDeAlta(body.tipo),
      precio: body.precio,
      ...(administrationOnly !== undefined ? { administrationOnly } : {})
    },
    { userId, datosInternos }
  );
  res.status(201).json({ property });
});

propertyRoutes.get("/properties/quota", async (req, res) => {
  res.json(await props.propertyQuota(req.auth!));
});

propertyRoutes.get("/properties/locations", async (req, res) => {
  res.json(await props.propertyLocations(req.auth!));
});

const draftLimiter = config.NODE_ENV === "test"
  ? (_req: Parameters<typeof requireAuth>[0], _res: Parameters<typeof requireAuth>[1], next: Parameters<typeof requireAuth>[2]) => next()
  : rateLimit({ windowMs: 60_000, limit: 5, standardHeaders: true, legacyHeaders: false,
      keyGenerator: (req) => req.auth?.userId ?? "sin-usuario" });

propertyRoutes.post("/properties/copy-draft", draftLimiter, async (req, res) => {
  const input = copyDraftInput.parse(req.body);
  const { tenantId, userId, rol } = req.auth!;
  if (!tenantId || (rol !== "admin" && rol !== "agente")) {
    throw new ApiError("FORBIDDEN", "Esta acción requiere una inmobiliaria.");
  }
  res.set("Cache-Control", "private, no-store");
  res.json({ draft: await generateCopyDraft(input, { tenantId, userId, rol }) });
});

propertyRoutes.get("/properties/:id", async (req, res) => {
  res.json({ property: await props.getProperty(req.auth!, idParam().parse(req.params.id)) });
});

const updateSchema = z.object(editableFields).strict();

propertyRoutes.patch("/properties/:id", async (req, res) => {
  const id = idParam().parse(req.params.id);
  const { data, userId, datosInternos } = toPropertyInput(updateSchema.parse(req.body));
  const property = await props.updateProperty(req.auth!, id, data, { userId, datosInternos });
  res.json({ property });
});

propertyRoutes.delete("/properties/:id", async (req, res) => {
  await props.deleteProperty(req.auth!, idParam().parse(req.params.id));
  res.json({ ok: true });
});

propertyRoutes.patch("/properties/:id/estado", async (req, res) => {
  const id = idParam().parse(req.params.id);
  const { estado } = z.object({ estado: estadoEnum }).parse(req.body);
  res.json({ property: await props.setEstado(req.auth!, id, estado) });
});

// Toggle rápido de destacada (botón del detalle). Solo admin: el service ya
// lo valida, pero se corta acá antes de tocar la DB (misma UX que el resto de
// requireRole). El tope único del tenant se valida en el service.
propertyRoutes.patch("/properties/:id/destacada", requireRole("admin"), async (req, res) => {
  const id = idParam().parse(req.params.id);
  const { destacada } = z.object({ destacada: z.boolean() }).parse(req.body);
  res.json({ property: await props.setDestacada(req.auth!, id, destacada) });
});
