// Completitud de una propiedad (formulario único). Una sola fuente de verdad:
// qué le falta a una propiedad para poder publicarse. Es una función pura; el
// panel tiene una copia solo para guiar al vendedor, pero la que manda es esta.
// Plan: docs/PLAN_FORM_UNICO_Y_PWA.md (repo raíz).
//
// - Los tipos son los de la propiedad (`tipo_enum`). Quinta / Country es
//   vivienda con terreno; `otro` no tiene campos condicionales obligatorios;
//   `monoambiente` (valor viejo, ya no se ofrece) se trata como departamento.
// - Amoblado, mascotas y acepta niños se piden en toda vivienda, también en
//   venta. Las condiciones de alquiler (expensas, plazo, índice, ajuste,
//   garantía y depósito) solo en alquiler y en ambas; en "ambas" además el
//   precio de alquiler.
// - Disponibilidad, llaves y visitas se piden siempre. Llaves, visitas y el
//   detalle de la garantía viven en `property_datos_internos`.
// - El inventario solo administrativo (`administration_only`, lo cargan
//   Alquileres) nunca se publica: no le falta nada.
//
// Devuelve los nombres de campo de la API (snake_case), en el orden del
// formulario, para que el panel pueda llevar al primero.

export interface CompletitudInput {
  operacion: string;
  administrationOnly?: boolean | null;
  tipo: string;
  precioAlquiler?: unknown;
  direccion?: string | null;
  ciudad?: string | null;
  zona?: string | null;
  dormitorios?: number | null;
  banios?: number | null;
  supCubierta?: unknown;
  supTotal?: unknown;
  medidasLote?: string | null;
  cochera?: string | null;
  ambientesLista?: string[] | null;
  servicios?: string[] | null;
  amoblado?: string | null;
  mascotas?: string | null;
  aceptaNinos?: string | null;
  expensas?: string | null;
  plazoContrato?: string | null;
  plazoOtro?: string | null;
  ajuste?: string | null;
  ajusteOtro?: string | null;
  indiceAjuste?: string | null;
  indiceOtro?: string | null;
  garantia?: string | null;
  deposito?: string | null;
  depositoDetalle?: string | null;
  disponibilidad?: string | null;
  disponibleDesde?: Date | string | null;
  datosInternos?: {
    llaves?: string | null;
    visitas?: string | null;
    garantiaDetalle?: string | null;
  } | null;
}

/** Etiqueta de cada campo, para el mensaje de error y el panel. */
export const ETIQUETAS: Record<string, string> = {
  direccion: "Calle y altura",
  ciudad: "Localidad",
  zona: "Barrio",
  dormitorios: "Dormitorios",
  banios: "Baños",
  sup_cubierta: "m² cubiertos",
  sup_total: "m² de terreno",
  medidas_lote: "Medidas del lote",
  cochera: "Cochera",
  ambientes_lista: "Ambientes",
  servicios: "Servicios",
  amoblado: "Amoblado",
  mascotas: "Mascotas",
  acepta_ninos: "Acepta niños",
  precio_alquiler: "Precio de alquiler",
  expensas: "Expensas",
  plazo_contrato: "Plazo del contrato",
  plazo_otro: "Cantidad de meses del contrato",
  indice_ajuste: "Índice de actualización",
  indice_otro: "Detalle del índice",
  ajuste: "Cada cuánto se actualiza",
  ajuste_otro: "Cada cuántos meses se actualiza",
  garantia: "Garantías que pide el propietario",
  garantia_detalle: "Qué pide el propietario",
  deposito: "Depósito",
  deposito_detalle: "Detalle del depósito",
  disponibilidad: "Disponibilidad",
  disponible_desde: "Fecha de disponibilidad",
  llaves: "Llaves",
  visitas: "Cómo se coordinan las visitas"
};

const VIVIENDA = ["casa", "departamento", "monoambiente", "duplex", "quinta"];
const CON_TERRENO = ["casa", "duplex", "quinta", "galpon", "terreno"];

/** Qué campos condicionales se exigen según el tipo. */
export function reglasPorTipo(tipo: string) {
  if (tipo === "otro") {
    return {
      dormitorios: false,
      banios: false,
      supCubierta: false,
      terreno: false,
      cochera: false,
      ambientes: false,
      servicios: false,
      vivienda: false
    };
  }
  const vivienda = VIVIENDA.includes(tipo);
  const sinConstruccion = tipo === "terreno";
  const esCochera = tipo === "estacionamiento";
  return {
    dormitorios: vivienda,
    banios: !sinConstruccion && !esCochera,
    supCubierta: !sinConstruccion,
    terreno: CON_TERRENO.includes(tipo),
    cochera: !sinConstruccion && !esCochera,
    ambientes: vivienda || tipo === "oficina" || tipo === "local_comercial",
    servicios: !esCochera,
    vivienda
  };
}

const vacio = (v: unknown) =>
  v === null || v === undefined || (typeof v === "string" && v.trim() === "");
const listaVacia = (v: string[] | null | undefined) => !v || v.length === 0;

export function faltantes(p: CompletitudInput): string[] {
  if (p.administrationOnly) return [];
  const r = reglasPorTipo(p.tipo);
  const out: string[] = [];
  const pedir = (campo: string, falta: boolean) => {
    if (falta) out.push(campo);
  };

  // Ubicación
  pedir("direccion", vacio(p.direccion));
  pedir("ciudad", vacio(p.ciudad));
  pedir("zona", vacio(p.zona));

  // Características (dormitorios = 0 es Monoambiente: cuenta como cargado)
  pedir("dormitorios", r.dormitorios && vacio(p.dormitorios));
  pedir("banios", r.banios && vacio(p.banios));
  pedir("sup_cubierta", r.supCubierta && vacio(p.supCubierta));
  pedir("sup_total", r.terreno && vacio(p.supTotal));
  pedir("medidas_lote", r.terreno && vacio(p.medidasLote));
  pedir("cochera", r.cochera && vacio(p.cochera));
  pedir("ambientes_lista", r.ambientes && listaVacia(p.ambientesLista));
  pedir("servicios", r.servicios && listaVacia(p.servicios));
  if (r.vivienda) {
    pedir("amoblado", vacio(p.amoblado));
    pedir("mascotas", vacio(p.mascotas));
    pedir("acepta_ninos", vacio(p.aceptaNinos));
  }

  // Condiciones de alquiler: no aplican a venta.
  if (p.operacion === "alquiler" || p.operacion === "ambos") {
    pedir("precio_alquiler", p.operacion === "ambos" && vacio(p.precioAlquiler));
    pedir("expensas", vacio(p.expensas));
    pedir("plazo_contrato", vacio(p.plazoContrato));
    pedir("plazo_otro", p.plazoContrato === "otro" && vacio(p.plazoOtro));
    pedir("indice_ajuste", vacio(p.indiceAjuste));
    pedir("indice_otro", p.indiceAjuste === "otro" && vacio(p.indiceOtro));
    pedir("ajuste", vacio(p.ajuste));
    pedir("ajuste_otro", p.ajuste === "otro" && vacio(p.ajusteOtro));
    pedir("garantia", vacio(p.garantia));
    pedir("garantia_detalle", p.garantia === "especial" && vacio(p.datosInternos?.garantiaDetalle));
    pedir("deposito", vacio(p.deposito));
    pedir(
      "deposito_detalle",
      (p.deposito === "dolares" || p.deposito === "otro") && vacio(p.depositoDetalle)
    );
  }

  // Disponibilidad, llaves y visitas: siempre.
  pedir("disponibilidad", vacio(p.disponibilidad));
  pedir(
    "disponible_desde",
    (p.disponibilidad === "mostrar_desde" || p.disponibilidad === "se_desocupa") &&
      vacio(p.disponibleDesde)
  );
  pedir("llaves", vacio(p.datosInternos?.llaves));
  pedir("visitas", vacio(p.datosInternos?.visitas));

  return out;
}

/**
 * Qué faltantes impiden guardar un cambio. Devuelve [] si se puede guardar.
 * - Queda (o se crea) en borrador: nada (los cuatro mínimos son NOT NULL).
 * - Se crea publicada, o sale de borrador: tiene que estar completa.
 * - Era publicada y sigue publicada: solo bloquea un faltante NUEVO (vaciar un
 *   obligatorio que tenía valor, o cambiar el tipo o la operación a uno que pida
 *   más). Lo que ya faltaba (propiedades viejas) no impide guardar.
 */
export function faltantesQueBloquean(
  antes: { estado: string; faltantes: string[] } | null,
  despues: { estado: string; faltantes: string[] }
): string[] {
  if (despues.estado === "borrador") return [];
  if (!antes || antes.estado === "borrador") return despues.faltantes;
  return despues.faltantes.filter((f) => !antes.faltantes.includes(f));
}
