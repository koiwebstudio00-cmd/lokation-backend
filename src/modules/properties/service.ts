// Propiedades. Formulario único (docs/PLAN_FORM_UNICO_Y_PWA.md del repo raíz):
// un borrador se guarda con título, operación, tipo y precio; para publicar
// tiene que estar completa (completitud.ts). Lo valida esta capa; la base
// oculta los borradores al sitio, el export, el agente y el portal.
import { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/errors.js";
import { emitEvent, publicPropertyPayload } from "../../lib/events.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { deleteObjects } from "../../lib/storage.js";
import { parseSearchQuery, palabrasWhere } from "../../lib/search.js";
import type {
  TipoAlta,
  EstadoPropiedad,
  Destino,
  Plazo,
  Ajuste,
  Indice,
  Mascotas,
  Amoblado,
  Cochera,
  SiNoConvenir,
  Garantia,
  Deposito,
  Disponibilidad,
  Llaves
} from "../../lib/property-opciones.js";
import { ETIQUETAS, faltantes, faltantesQueBloquean } from "./completitud.js";
import { cupoPropiedades, reservarCupo } from "./cupo.js";
import { enlacePublico, sitioSelect } from "../public-site/enlace.js";
import type { AccessClaims } from "../../lib/tokens.js";

const ctxOf = (a: AccessClaims) => ({
  userId: a.userId,
  tenantId: a.tenantId,
  rol: a.rol
});

export const PAGE_SIZE = 24;

export interface PropertyFilters {
  operacion?: "venta" | "alquiler";
  tipo?: TipoAlta;
  estado?: EstadoPropiedad;
  vendedor?: string;
  dormitorios?: number;
  q?: string;
  /** Solo las que tienen zona sin completar. */
  zonaRevisar?: boolean;
  page: number;
  limit: number;
}

function whereFrom(f: PropertyFilters): Prisma.PropertyWhereInput {
  // Búsqueda natural: del texto libre `q` se extraen tipo y dormitorios; el
  // resto se busca por columnas. Los filtros explícitos (selects) mandan sobre
  // lo parseado.
  const parsed = f.q ? parseSearchQuery(f.q) : { palabras: [] as string[] };
  const tipo = f.tipo ?? parsed.tipo;
  const dormitorios = f.dormitorios ?? parsed.dormitorios;
  // Dormitorios "Monoambiente" (0) sin tipo elegido = departamento con 0
  // dormitorios. Con un tipo elegido se respeta el tipo.
  const tipoFiltro = tipo ?? (dormitorios === 0 ? ("departamento" as const) : undefined);
  return {
    // "venta" trae venta+ambos; "alquiler" trae alquiler+ambos.
    ...(f.operacion ? { operacion: { in: [f.operacion, "ambos"] } } : {}),
    ...(tipoFiltro ? { tipo: tipoFiltro } : {}),
    ...(f.estado ? { estado: f.estado } : {}),
    ...(f.vendedor ? { userId: f.vendedor } : {}),
    // dormitorios: exacto para 1..3; 4 significa "4 o más".
    ...(dormitorios !== undefined
      ? { dormitorios: dormitorios >= 4 ? { gte: dormitorios } : dormitorios }
      : {}),
    ...(f.zonaRevisar
      ? { OR: [{ zona: null }, { zona: "" }] }
      : {}),
    ...palabrasWhere(parsed.palabras)
  };
}

const LIST_INCLUDE = {
  images: {
    where: { esPortada: true },
    select: { id: true, url: true },
    take: 1
  },
  user: { select: { id: true, nombre: true } },
  // Solo para calcular `faltantes`: no sale en el listado.
  datosInternos: { select: { llaves: true, visitas: true, garantiaDetalle: true } }
} satisfies Prisma.PropertyInclude;

const DATOS_INTERNOS_INCLUDE = {
  datosInternos: { select: { llaves: true, visitas: true, garantiaDetalle: true } }
} satisfies Prisma.PropertyInclude;

// Campos que viven en property_datos_internos. Community no los puede leer
// (RLS), así que no se le informan como faltantes: no sabe si están.
const CAMPOS_INTERNOS = new Set(["llaves", "visitas", "garantia_detalle"]);

/** Lo que le falta para publicarse, según quién mira. */
function faltantesPara(auth: AccessClaims, p: Parameters<typeof faltantes>[0]) {
  const f = faltantes(p);
  return auth.rol === "community" ? f.filter((c) => !CAMPOS_INTERNOS.has(c)) : f;
}

/** Agrega `faltantes` y saca los datos internos del listado. */
function conFaltantesListado<T extends Parameters<typeof faltantes>[0] & { datosInternos: unknown }>(
  auth: AccessClaims,
  p: T
) {
  const { datosInternos: _internos, ...rest } = p;
  return { ...rest, faltantes: faltantesPara(auth, p) };
}

/** Datos de la web de la inmobiliaria, para armar el enlace de cada ficha. */
function sitioDe(tx: Tx, auth: AccessClaims) {
  return tx.tenant.findUnique({ where: { id: auth.tenantId! }, select: sitioSelect });
}

/** Propiedades cargadas y límite de la inmobiliaria. */
export async function propertyQuota(auth: AccessClaims) {
  return runWithContext(ctxOf(auth), cupoPropiedades);
}

export async function listProperties(auth: AccessClaims, f: PropertyFilters) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const where = whereFrom(f);
    const sitio = await sitioDe(tx, auth);
    const [data, total] = await Promise.all([
      tx.property.findMany({
        where,
        include: LIST_INCLUDE,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (f.page - 1) * f.limit,
        take: f.limit
      }),
      tx.property.count({ where })
    ]);
    return {
      data: data.map((p) => ({ ...conFaltantesListado(auth, p), linkPublico: enlacePublico(sitio, p) })),
      meta: { page: f.page, limit: f.limit, total }
    };
  });
}

import {publicBrand} from "../public-site/versions.js";
export async function propertyLocations(auth: AccessClaims) {
  const site=await runWithContext({rol:"auth",tenantId:auth.tenantId},tx=>tx.tenant.findFirst({
    where:{id:auth.tenantId!,sitePublished:true,estado:"activo"},include:{sitePublication:true}}));
  const branches=site?publicBrand(site).inicio.find(s=>s.clave==="contacto")?.sucursales.map(({clave,nombre})=>({clave,nombre})):undefined;
  return runWithContext(ctxOf(auth), async (tx) => {
    const [zones, cities] = await Promise.all([
      tx.property.groupBy({ by: ["zona"], where: { zona: { not: null } }, orderBy: { zona: "asc" }, take: 200 }),
      tx.property.groupBy({ by: ["ciudad"], where: { ciudad: { not: null } }, orderBy: { ciudad: "asc" }, take: 200 })
    ]);
    return { ...(branches?.length?{branches}:{}),zonas: zones.map(p => p.zona!).filter(v => v.trim()), ciudades: cities.map(p => p.ciudad!).filter(v => v.trim()) };
  });
}

export async function myProperties(auth: AccessClaims, f: PropertyFilters) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const where = { ...whereFrom(f), userId: auth.userId };
    const sitio = await sitioDe(tx, auth);
    const [data, total, porEstado] = await Promise.all([
      tx.property.findMany({
        where,
        include: LIST_INCLUDE,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (f.page - 1) * f.limit,
        take: f.limit
      }),
      tx.property.count({ where }),
      tx.property.groupBy({
        by: ["estado"],
        where: { userId: auth.userId },
        _count: { _all: true }
      })
    ]);
    const contadores = Object.fromEntries(
      porEstado.map((e: { estado: string; _count: { _all: number } }) => [
        e.estado,
        e._count._all
      ])
    );
    return {
      data: data.map((p) => ({ ...conFaltantesListado(auth, p), linkPublico: enlacePublico(sitio, p) })),
      meta: { page: f.page, limit: f.limit, total },
      contadores
    };
  });
}

export interface DatosInternosInput {
  llaves?: Llaves | null;
  visitas?: string | null;
  /** Detalle de la garantía especial (qué pide el propietario). */
  garantiaDetalle?: string | null;
}

export interface PropertyExtras {
  /** Responsable (solo el admin puede poner a otro). */
  userId?: string;
  datosInternos?: DatosInternosInput;
}

/**
 * Corta con 422 INCOMPLETE si el cambio no se puede guardar (completitud.ts):
 * publicar incompleta, sacar de borrador incompleta, o vaciar un obligatorio
 * de una publicada.
 */
function assertCompletitud(
  antes: { estado: string; faltantes: string[] } | null,
  despues: { estado: string; faltantes: string[] }
) {
  const bloquean = faltantesQueBloquean(antes, despues);
  if (bloquean.length === 0) return;
  const nombres = bloquean.map((f) => ETIQUETAS[f] ?? f).join(", ");
  const publica = antes && antes.estado !== "borrador";
  throw new ApiError(
    "INCOMPLETE",
    publica
      ? `No se puede guardar: este cambio deja sin completar ${nombres}. Completalo o guardala como borrador.`
      : `Faltan datos para publicar: ${nombres}. Completalos o guardala como borrador.`,
    bloquean.map((field) => ({ field, message: `Falta: ${ETIQUETAS[field] ?? field}.` }))
  );
}

/**
 * Responsable: solo el admin carga o pasa una propiedad a otro usuario, y tiene
 * que ser un admin o vendedor activo de su tenant (la base lo vuelve a exigir).
 * El vendedor puede mandar su propio id, nada más.
 */
async function assertResponsable(tx: Tx, auth: AccessClaims, userId: string | undefined) {
  if (userId === undefined || userId === auth.userId) return;
  if (auth.rol !== "admin") {
    throw new ApiError("FORBIDDEN", "Solo un admin puede cargar propiedades a nombre de otra persona.");
  }
  const user = await tx.user.findFirst({
    where: { id: userId, tenantId: auth.tenantId!, rol: { in: ["admin", "agente"] }, estado: "activo", deletedAt: null },
    select: { id: true }
  });
  if (!user) {
    throw new ApiError("VALIDATION_ERROR", "El responsable tiene que ser un admin o vendedor activo.", [
      { field: "user_id", message: "El responsable tiene que ser un admin o vendedor activo." }
    ]);
  }
}

const tieneDatos = (d: DatosInternosInput | undefined): d is DatosInternosInput =>
  d !== undefined && Object.keys(d).length > 0;

type PropertyRow = Parameters<typeof publicPropertyPayload>[0];

/**
 * Eventos hacia afuera (webhooks) según el paso de estado. Un borrador no
 * existe para los suscriptores: al publicarse se anuncia como alta, y al volver
 * a borrador se informa solo el cambio de estado, sin datos.
 */
async function emitirCambio(
  tx: Tx,
  estadoAntes: string,
  property: PropertyRow,
  changedFields: string[]
) {
  const antesBorrador = estadoAntes === "borrador";
  const despuesBorrador = property.estado === "borrador";
  if (antesBorrador && despuesBorrador) return;
  if (antesBorrador) {
    await emitEvent(tx, "property.created", publicPropertyPayload(property));
    return;
  }
  if (despuesBorrador) {
    await emitEvent(tx, "property.estado_changed", {
      property_id: property.id,
      estado_anterior: estadoAntes,
      estado: property.estado
    });
    return;
  }
  await emitEvent(tx, "property.updated", {
    ...publicPropertyPayload(property),
    changed_fields: changedFields
  });
}

export async function createProperty(
  auth: AccessClaims,
  data: PropertyUpdate & {
    titulo: string;
    operacion: "venta" | "alquiler" | "ambos";
    tipo: TipoAlta;
    precio: number;
    administrationOnly?: boolean;
  },
  extras: PropertyExtras = {}
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    await assertResponsable(tx, auth, extras.userId);
    const administrativa = data.administrationOnly
      ? { estado: "privado" as const, managed: true }
      : {};
    const estado = administrativa.estado ?? data.estado ?? "disponible";
    assertCompletitud(null, {
      estado,
      faltantes: faltantes({ ...data, datosInternos: extras.datosInternos ?? null })
    });
    await reservarCupo(tx, auth.tenantId!);
    const property = await tx.property.create({
      data: {
        ...data,
        ...administrativa,
        estado,
        tenantId: auth.tenantId!,
        userId: extras.userId ?? auth.userId
      }
    });
    if (tieneDatos(extras.datosInternos)) {
      await tx.propertyDatosInternos.create({
        data: { ...extras.datosInternos, propertyId: property.id, tenantId: auth.tenantId! }
      });
    }
    if (property.estado !== "borrador") {
      await emitEvent(tx, "property.created", publicPropertyPayload(property));
    }
    return property;
  });
}

export async function getProperty(auth: AccessClaims, id: string) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const property = await tx.property.findUnique({
      where: { id },
      include: {
        images: { orderBy: [{ esPortada: "desc" }, { orden: "asc" }] },
        user: { select: { id: true, nombre: true } },
        // Interno: solo admin y vendedores del tenant (RLS). A community no se
        // le pide: la base se lo negaría igual.
        ...(auth.rol === "community"
          ? {}
          : {
              datosInternos: {
                select: { llaves: true, visitas: true, garantiaDetalle: true, updatedAt: true }
              }
            })
      }
    });
    if (!property) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const datosInternos = "datosInternos" in property ? property.datosInternos : null;
    return {
      ...property,
      faltantes: faltantesPara(auth, { ...property, datosInternos }),
      linkPublico: enlacePublico(await sitioDe(tx, auth), property)
    };
  });
}

export interface PropertyUpdate {
  titulo?: string;
  descripcion?: string | null;
  operacion?: "venta" | "alquiler" | "ambos";
  tipo?: TipoAlta;
  precio?: number;
  moneda?: "ARS" | "USD";
  precioAlquiler?: number | null;
  monedaAlquiler?: "ARS" | "USD" | null;
  estado?: EstadoPropiedad;
  // destacada NO está acá: se cambia solo vía setDestacada (PATCH
  // /:id/destacada, admin-only). updateProperty nunca la toca.
  direccion?: string | null;
  zona?: string | null;
  puntoReferencia?: string | null;
  ciudad?: string | null;
  ambientes?: number | null;
  dormitorios?: number | null;
  banios?: number | null;
  supCubierta?: number | null;
  supTotal?: number | null;
  notas?: string | null;
  requisitos?: string | null;
  webLocation?:string|null;
  webCenter?:string|null;
  webBranch?:string|null;
  webRequirements?:string|null;
  linkMaps?: string | null;
  // Campos de alquiler (todos nullable).
  destino?: Destino | null;
  plazoContrato?: Plazo | null;
  plazoOtro?: string | null;
  ajuste?: Ajuste | null;
  ajusteOtro?: string | null;
  indiceAjuste?: Indice | null;
  indiceFijoPct?: number | null;
  expensas?: string | null;
  mascotas?: Mascotas | null;
  amoblado?: Amoblado | null;
  lat?: number | null;
  lng?: number | null;
  // Formulario único (todos nullable; las listas, vacías).
  indiceOtro?: string | null;
  cochera?: Cochera | null;
  cocheraCubierta?: boolean | null;
  ambientesLista?: string[];
  medidasLote?: string | null;
  comodidades?: string[];
  servicios?: string[];
  aceptaNinos?: SiNoConvenir | null;
  garantia?: Garantia | null;
  deposito?: Deposito | null;
  depositoDetalle?: string | null;
  disponibilidad?: Disponibilidad | null;
  disponibleDesde?: Date | null;
}

// Destacar es SOLO admin, y el tope es único para todo el tenant (no por
// vendedor) — la idea es que el admin cure a mano una vitrina chica según qué
// propiedades reciben consultas, no que cada vendedor arme la suya. Ver
// prop_update en migration.sql: la RLS deja pasar la fila a cualquier dueño,
// el corte de admin es responsabilidad de esta capa.
export const MAX_DESTACADAS_POR_TENANT = 12;

function assertPuedeDestacar(auth: AccessClaims) {
  if (auth.rol !== "admin") {
    throw new ApiError("FORBIDDEN", "Solo un admin puede destacar propiedades.");
  }
}

// Valida el tope antes de destacar. `exceptoId` no se cuenta (por si la que se
// está guardando ya estaba destacada). RLS ya scopea el count al tenant actual.
async function assertTopeDestacadas(tx: Tx, exceptoId: string) {
  const enUso = await tx.property.count({
    where: { destacada: true, id: { not: exceptoId } }
  });
  if (enUso >= MAX_DESTACADAS_POR_TENANT) {
    throw new ApiError(
      "LIMIT_EXCEEDED",
      `Llegaste al máximo de ${MAX_DESTACADAS_POR_TENANT} propiedades destacadas. Quitá el destacado de otra para destacar esta.`
    );
  }
}

export async function updateProperty(
  auth: AccessClaims,
  id: string,
  data: PropertyUpdate,
  extras: PropertyExtras = {}
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    await assertResponsable(tx, auth, extras.userId);
    const before = await tx.property.findUnique({ where: { id }, include: DATOS_INTERNOS_INCLUDE });
    if (!before) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const internosDespues = { ...before.datosInternos, ...extras.datosInternos };
    assertCompletitud(
      { estado: before.estado, faltantes: faltantes(before) },
      {
        estado: data.estado ?? before.estado,
        faltantes: faltantes({ ...before, ...data, datosInternos: internosDespues })
      }
    );
    const cambios = { ...data, ...(extras.userId !== undefined ? { userId: extras.userId } : {}) };
    // RLS: un vendedor que no es dueño actualiza 0 filas (→ 404, como antes).
    const { count } = await tx.property.updateMany({ where: { id }, data: cambios });
    if (count === 0) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    if (tieneDatos(extras.datosInternos)) {
      await tx.propertyDatosInternos.upsert({
        where: { propertyId: id },
        create: { ...extras.datosInternos, propertyId: id, tenantId: before.tenantId },
        update: extras.datosInternos
      });
    }
    const property = (await tx.property.findUnique({ where: { id } }))!;
    // Ni los datos internos ni el responsable se nombran hacia afuera.
    await emitirCambio(tx, before.estado, property, Object.keys(data));
    return property;
  });
}

export async function deleteProperty(auth: AccessClaims, id: string) {
  const keys = await runWithContext(ctxOf(auth), async (tx) => {
    const images = await tx.propertyImage.findMany({
      where: { propertyId: id },
      select: { storageKey: true }
    });
    const before = await tx.property.findUnique({ where: { id }, select: { estado: true } });
    const { count } = await tx.property.deleteMany({ where: { id } });
    if (count === 0) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    // Un borrador nunca se anunció: no hay nada que dar de baja afuera.
    if (before?.estado !== "borrador") {
      await emitEvent(tx, "property.deleted", { property_id: id });
    }
    return images.map((i: { storageKey: string }) => i.storageKey);
  });
  // Fuera de la transacción: si el borrado de archivos falla, la BD ya quedó consistente.
  await deleteObjects(keys);
}

/**
 * ¿Qué impide pasar esta propiedad a `estado`? Mismas reglas que la edición:
 * salir de borrador exige completitud; entre publicados no cambia nada. Lo usa
 * también Alquileres antes de republicar. `null` si no existe o no se ve.
 */
export async function faltantesParaEstado(tx: Tx, id: string, estado: EstadoPropiedad) {
  const p = await tx.property.findUnique({ where: { id }, include: DATOS_INTERNOS_INCLUDE });
  if (!p) return null;
  const f = faltantes(p);
  return faltantesQueBloquean({ estado: p.estado, faltantes: f }, { estado, faltantes: f });
}

export async function setEstado(auth: AccessClaims, id: string, estado: EstadoPropiedad) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const before = await tx.property.findUnique({ where: { id }, include: DATOS_INTERNOS_INCLUDE });
    if (!before) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const f = faltantes(before);
    assertCompletitud({ estado: before.estado, faltantes: f }, { estado, faltantes: f });
    const { count } = await tx.property.updateMany({ where: { id }, data: { estado } });
    if (count === 0) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const property = (await tx.property.findUnique({ where: { id } }))!;
    if (before.estado === "borrador" && estado !== "borrador") {
      // Para los suscriptores es un alta: antes no existía.
      await emitEvent(tx, "property.created", publicPropertyPayload(property));
    } else if (before.estado !== "borrador") {
      await emitEvent(tx, "property.estado_changed", {
        property_id: id,
        estado_anterior: before.estado,
        estado
      });
    }
    return property;
  });
}

export async function setDestacada(auth: AccessClaims, id: string, destacada: boolean) {
  assertPuedeDestacar(auth);
  return runWithContext(ctxOf(auth), async (tx) => {
    const before = await tx.property.findUnique({
      where: { id },
      select: { destacada: true }
    });
    if (!before) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    // Solo se valida el tope al prender (apagar siempre se puede).
    if (destacada && !before.destacada) await assertTopeDestacadas(tx, id);
    const { count } = await tx.property.updateMany({ where: { id }, data: { destacada } });
    if (count === 0) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    const property = (await tx.property.findUnique({ where: { id } }))!;
    if (property.estado !== "borrador") {
      await emitEvent(tx, "property.updated", {
        ...publicPropertyPayload(property),
        changed_fields: ["destacada"]
      });
    }
    return property;
  });
}
