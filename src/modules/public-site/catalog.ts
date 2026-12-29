import { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  AMOBLADO,
  COCHERA,
  DISPONIBILIDAD,
  MASCOTAS,
  normalizarTipoFiltro,
  TIPOS_FILTRO
} from "../../lib/property-opciones.js";
import type { Tx } from "../../lib/prisma.js";
import { config } from "../../config.js";

const amount = z
  .string()
  .regex(/^\d{1,12}(?:\.\d{1,2})?$/)
  .transform(Number)
  .optional();
const rooms = z
  .string()
  .regex(/^\d{1,3}$/)
  .transform(Number)
  .optional();
const text = z
  .string()
  .trim()
  .max(120)
  .refine((v) => !v.includes("\0"))
  .optional();

export const catalogQuery = z.preprocess(
  (raw) => Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([, v]) => v !== "")),
  z
    .object({
      q: text,
      op: z.enum(["venta", "alquiler"]).optional(),
      tipo: z.enum(TIPOS_FILTRO).optional(),
      ciudad: text,
      zona: text,
      moneda: z.enum(["ARS", "USD"]).optional(),
      min: amount,
      max: amount,
      dormitorios: rooms,
      banios: rooms,
      cochera: z.enum(COCHERA).optional(),
      sup_min: amount,
      sup_max: amount,
      cubierta_min: amount,
      cubierta_max: amount,
      mascotas: z.enum(MASCOTAS).optional(),
      amoblado: z.enum(AMOBLADO).optional(),
      disponibilidad: z.enum(DISPONIBILIDAD).optional(),
      sort: z.enum(["price-asc", "price-desc", "recent", "featured"]).default("featured"),
      pagina: z
        .string()
        .regex(/^[1-9]\d{0,7}$/)
        .transform(Number)
        .default("1"),
      vista: z.enum(["inicio", "catalogo"]).default("catalogo")
    })
    .refine(
      (q) => q.moneda || (q.min === undefined && q.max === undefined),
      "Elegí la moneda para aplicar precios."
    )
    .refine(
      (q) =>
        (q.min ?? 0) <= (q.max ?? Infinity) &&
        (q.sup_min ?? 0) <= (q.sup_max ?? Infinity) &&
        (q.cubierta_min ?? 0) <= (q.cubierta_max ?? Infinity),
      "El mínimo no puede superar al máximo."
    )
);

type Query = z.output<typeof catalogQuery>;
const sql = Prisma.sql;
// Compartir el criterio de visibilidad entre la portada y la proyección de imágenes.
const publicImage = sql`p.policy='exacta' AND i.tenant_id=p.tenant_id AND i.property_id=p.id
  AND length(i.url)<=2048 AND i.url ~ '^https?://'`;

function conditions(q: Query) {
  const where: Prisma.Sql[] = [sql`TRUE`];
  if (q.q) where.push(sql`strpos(lower(concat_ws(' ',titulo,ciudad,zona,direccion)),lower(${q.q})) > 0`);
  if (q.op) where.push(sql`operacion IN (${q.op}::operacion_enum,'ambos')`);
  const { tipo, dormitorios } = normalizarTipoFiltro(q.tipo, q.dormitorios);
  if (q.tipo === "monoambiente") where.push(sql`(tipo='monoambiente' OR (tipo='departamento' AND dormitorios=0))`);
  else {
    if (tipo === "departamento") where.push(sql`tipo IN ('departamento','monoambiente')`);
    else if (tipo) where.push(sql`tipo=${tipo}::tipo_enum`);
    if (dormitorios !== undefined) where.push(sql`dormitorios>=${dormitorios}`);
  }
  if (q.banios !== undefined) where.push(sql`banios>=${q.banios}`);
  if (q.ciudad) where.push(sql`ciudad=${q.ciudad}`);
  if (q.zona) where.push(sql`zona=${q.zona}`);
  if (q.cochera) where.push(sql`cochera::text=${q.cochera}`);
  if (q.mascotas) where.push(sql`mascotas::text=${q.mascotas}`);
  if (q.amoblado) where.push(sql`amoblado::text=${q.amoblado}`);
  if (q.disponibilidad) where.push(sql`disponibilidad::text=${q.disponibilidad}`);
  const rent = q.op === "alquiler";
  const price = rent ? sql`CASE WHEN operacion='ambos' THEN precio_alquiler ELSE precio END` : sql`precio`;
  const currency = rent
    ? sql`CASE WHEN operacion='ambos' THEN coalesce(moneda_alquiler,moneda) ELSE moneda END`
    : sql`moneda`;
  if (q.moneda) where.push(sql`${currency}::text=${q.moneda}`);
  for (const [field, min, max] of [
    [price, q.min, q.max],
    [sql`sup_total`, q.sup_min, q.sup_max],
    [sql`sup_cubierta`, q.cubierta_min, q.cubierta_max]
  ] as const) {
    if (min !== undefined) where.push(sql`${field}>=${min}::numeric`);
    if (max !== undefined) where.push(sql`${field}<=${max}::numeric`);
  }
  const order =
    q.sort === "price-asc" || q.sort === "price-desc"
      ? sql`${currency}::text ASC, ${price} ${q.sort === "price-asc" ? sql`ASC` : sql`DESC`} NULLS LAST, id`
      : q.sort === "recent"
        ? sql`created_at DESC,id`
        : q.vista === "inicio"
          ? sql`destacada DESC,
              CASE WHEN NOT destacada THEN EXISTS (SELECT 1 FROM property_images i WHERE ${publicImage}) END DESC,
              created_at DESC,id`
          : sql`destacada DESC,created_at DESC,id`;
  return { filter: Prisma.join(where, " AND "), order };
}

type Summary = {
  total: number;
  ubicaciones: [string | null, string | null][];
  combinaciones: [string, string, boolean][];
  monedas: string[];
  alquiler: string[];
  cochera: string[];
  mascotas: string[];
  amoblado: string[];
  disponibilidad: string[];
  dormitorios: number | null;
  banios: number | null;
  superficie: boolean;
  cubierta: boolean;
};

export async function catalog(tx: Tx, tenantId: string, q: Query, privacy = "exacta", maps = false) {
  const { filter, order } = conditions(q);
  const visible = sql`tenant_id=${tenantId}::uuid AND estado='disponible' AND NOT administration_only`;
  // Aplicar la privacidad antes de buscar, contar y calcular las facetas.
  const rows = sql`(SELECT id,tenant_id,operacion,tipo,destacada,precio,precio_alquiler,moneda,moneda_alquiler,
      dormitorios,banios,ambientes,cochera,sup_total,sup_cubierta,mascotas,amoblado,disponibilidad,created_at,policy,
      CASE WHEN policy='exacta' THEN slug ELSE 'ref-'||web_ref END AS slug,
      CASE WHEN policy='exacta' THEN titulo ELSE upper(left(tipo::text,1))||replace(substr(tipo::text,2),'_',' ') END AS titulo,
      CASE WHEN policy='exacta' THEN direccion END AS direccion,
      CASE WHEN policy='exacta' THEN expensas END AS expensas,
      CASE WHEN policy<>'oculta' THEN ciudad END AS ciudad,CASE WHEN policy<>'oculta' THEN zona END AS zona,
      web_branch, CASE WHEN ${maps} THEN CASE WHEN policy='exacta' AND lat IS NOT NULL AND lng IS NOT NULL THEN jsonb_build_array(lat,lng)
        WHEN policy='aproximada' AND web_center IS NOT NULL
          AND string_to_array(web_center,',')::numeric[] IS DISTINCT FROM ARRAY[lat,lng] THEN to_jsonb(string_to_array(web_center,',')::numeric[]) END END AS punto
    FROM (SELECT *, coalesce(web_location,${privacy}) AS policy FROM properties WHERE ${visible}) inventory) p`;
  // Opciones del inventario completo, incluso si la búsqueda actual no tiene coincidencias.
  const [summary] = await tx.$queryRaw<Summary[]>`
    SELECT count(*) FILTER (WHERE ${filter})::int AS total,
      coalesce(jsonb_agg(DISTINCT jsonb_build_array(ciudad,zona)), '[]') AS ubicaciones,
      coalesce(jsonb_agg(DISTINCT jsonb_build_array(operacion,tipo,
        tipo='monoambiente' OR (tipo='departamento' AND coalesce(dormitorios=0,false)))), '[]') AS combinaciones,
      array_remove(array_agg(DISTINCT moneda::text),NULL) AS monedas,
      array_remove(array_agg(DISTINCT moneda_alquiler::text) FILTER (WHERE operacion='ambos'),NULL) AS alquiler,
      array_remove(array_agg(DISTINCT cochera::text),NULL) AS cochera,
      array_remove(array_agg(DISTINCT mascotas::text),NULL) AS mascotas,
      array_remove(array_agg(DISTINCT amoblado::text),NULL) AS amoblado,
      array_remove(array_agg(DISTINCT disponibilidad::text),NULL) AS disponibilidad,
      max(dormitorios) AS dormitorios,max(banios) AS banios,
      count(sup_total)>0 AS superficie,count(sup_cubierta)>0 AS cubierta
    FROM ${rows}`;
  const { total, combinaciones, monedas, alquiler, ...options } = summary!;
  const combinations = new Map<string, { op: string; tipo: string }>();
  for (const [operation, type, studio] of combinaciones) {
    for (const op of operation === "ambos" ? ["venta", "alquiler"] : [operation]) {
      for (const tipo of studio ? ["departamento", "monoambiente"] : [type])
        combinations.set(op + ":" + tipo, { op, tipo });
    }
  }
  const tamano = q.vista === "inicio" ? 4 : 12;
  const paginas = Math.max(1, Math.ceil(total / tamano));
  const pagina = Math.min(q.pagina, paginas);
  // Solo se cargan las imágenes de la página seleccionada.
  const data = total
    ? await tx.$queryRaw`
    SELECT p.punto,p.policy AS ubicacion,p.web_branch AS "webBranch",p.slug,p.titulo,p.operacion::text,p.tipo::text,p.ciudad,p.zona,p.destacada,
      p.precio::text,p.moneda::text,p.precio_alquiler::text AS "precioAlquiler",p.moneda_alquiler::text AS "monedaAlquiler",
      p.ambientes,p.dormitorios,p.banios,p.sup_cubierta::text AS "supCubierta",p.sup_total::text AS "supTotal",
      CASE WHEN p.operacion<>'venta' THEN left(p.expensas,200) END AS expensas,
      (SELECT coalesce(jsonb_agg(f ORDER BY f."esPortada" DESC, f.orden,f.url),'[]') FROM (
        SELECT CASE WHEN starts_with(i.url,${config.LOCAL_STORAGE_URL + "/"}) THEN i.url || '?vista=tarjeta' ELSE i.url END AS url,
          i.es_portada AS "esPortada", i.orden
        FROM property_images i WHERE ${publicImage}
        ORDER BY i.es_portada DESC,i.orden,i.url LIMIT 3
      ) f) AS images
    FROM ${rows} WHERE ${filter}
    ORDER BY ${order} LIMIT ${tamano} OFFSET ${(pagina - 1) * tamano}`
    : [];
  return {
    data,
    total,
    pagina,
    tamano,
    paginas,
    opciones: {
      ...options,
      monedas: [...new Set([...(monedas ?? []), ...(alquiler ?? [])])].sort(),
      combinaciones: [...combinations.values()],
      cochera: options.cochera ?? [],
      mascotas: options.mascotas ?? [],
      amoblado: options.amoblado ?? [],
      disponibilidad: options.disponibilidad ?? []
    }
  };
}
