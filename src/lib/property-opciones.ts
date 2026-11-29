// Valores canónicos de las listas de propiedad. Las etiquetas "lindas" viven en
// la UI del panel. El agente y el export comparan contra estos canónicos, nunca
// contra la etiqueta.
//
// Regla: agregar una opción nueva = sumarla acá (y su label en el panel). Ojo:
// casi todas estas listas son enums de Postgres; un valor nuevo lleva migración
// (`ALTER TYPE … ADD VALUE`, en una migración aparte).
//
// Formulario único (docs/PLAN_FORM_UNICO_Y_PWA.md del repo raíz): `TIPOS` y
// `ESTADOS` quedan como estaban porque los usa el agente de IA, que no se toca
// hasta que se retome. Propiedades, export y Alquileres usan las listas nuevas
// (`TIPOS_ALTA`, `TIPOS_FILTRO`, `ESTADOS_PROPIEDAD`).

/** Lista histórica de tipos. Solo para el agente de IA (ver arriba). */
export const TIPOS = [
  "monoambiente",
  "departamento",
  "casa",
  "duplex",
  "local_comercial",
  "oficina",
  "galpon",
  "estacionamiento",
  "terreno",
  "otro"
] as const;

// Tipos que se ofrecen al cargar una propiedad. `monoambiente` dejó de ser un
// tipo: es un departamento con `dormitorios = 0`. El valor sigue en el enum de
// la base y los filtros lo aceptan (ver TIPOS_FILTRO).
export const TIPOS_ALTA = [
  "departamento",
  "casa",
  "duplex",
  "quinta",
  "local_comercial",
  "oficina",
  "galpon",
  "estacionamiento",
  "terreno",
  "otro"
] as const;

// Lo que aceptan los filtros: los de alta más `monoambiente`, para que los links
// viejos (`?tipo=monoambiente`) sigan andando. Se traduce a departamento +
// dormitorios 0 con `normalizarTipoFiltro`.
export const TIPOS_FILTRO = [...TIPOS_ALTA, "monoambiente"] as const;

/** `monoambiente` → departamento con 0 dormitorios; el resto pasa igual. */
export function normalizarTipoFiltro(
  tipo: Tipo | undefined,
  dormitorios: number | undefined
): { tipo: TipoAlta | undefined; dormitorios: number | undefined } {
  if (tipo === "monoambiente") return { tipo: "departamento", dormitorios: 0 };
  return { tipo, dormitorios };
}

/** Un alta que todavía manda `monoambiente` (pantallas viejas) queda como departamento. */
export function tipoDeAlta(tipo: Tipo): TipoAlta {
  return tipo === "monoambiente" ? "departamento" : tipo;
}

// Estados publicables. Todos están disponibles para cualquier operación: el
// vendedor elige el que corresponda. Es también lo único que se puede pedir
// desde afuera (export) y lo que usa el agente.
export const ESTADOS = [
  "disponible",
  "reservado",
  "proximamente",
  "pausado",
  "vendida",
  "alquilada",
  // Privado: no se publica en la web, pero el agente de IA sí la puede ofrecer.
  "privado"
] as const;

// Estados de una propiedad en el panel: los publicables más `borrador`
// (incompleta). Un borrador no lo ven el sitio, el export, el agente ni el
// portal (RLS). Para salir de borrador tiene que estar completa
// (properties/completitud.ts).
export const ESTADOS_PROPIEDAD = [...ESTADOS, "borrador"] as const;

export const DESTINOS = ["vivienda", "comercial", "profesional", "otro"] as const;

// Valores sin dígito inicial: así el label del enum de Postgres coincide con el
// nombre del miembro en Prisma Client (que no admite identificadores que
// empiecen con número). La UI muestra "12 meses", etc.
export const PLAZOS = ["meses_12", "meses_18", "meses_24", "meses_36", "otro", "a_convenir"] as const;

export const AJUSTES = ["trimestral", "cuatrimestral", "semestral", "anual", "otro"] as const;

export const INDICES = ["icl", "ipc", "fijo", "casa_propia", "otro", "a_convenir"] as const;

export const MASCOTAS = ["se_permiten", "no_se_permiten", "sin_especificar", "a_convenir"] as const;

export const AMOBLADO = ["amoblado", "sin_amoblar", "semiamoblado", "sin_especificar"] as const;

// ── Formulario único ────────────────────────────────────────────────────────
export const COCHERA = ["no_tiene", "un_auto", "dos_autos", "tres_o_mas"] as const;
export const SI_NO_CONVENIR = ["si", "no", "a_convenir"] as const;
export const GARANTIAS = ["recibo_sueldo", "especial"] as const;
export const DEPOSITOS = ["sin_deposito", "un_mes", "dos_meses", "dolares", "otro"] as const;
export const DISPONIBILIDAD = ["inmediata", "mostrar_desde", "se_desocupa", "a_convenir"] as const;
// Interno (property_datos_internos): nunca sale por sitio, export, agente,
// portal ni a community.
export const LLAVES = ["oficina", "propietario", "inquilino", "encargado", "sin_llaves"] as const;

// Casillas (columnas text[]): se guarda la etiqueta tal cual, así el sitio y el
// agente la pueden mostrar sin traducir. El panel tiene la misma lista.
export const AMBIENTES_LISTA = [
  "Cocina",
  "Kitchenette",
  "Comedor",
  "Comedor diario",
  "Living",
  "Living-comedor",
  "Toilet",
  "Lavadero",
  "Escritorio",
  "Dep. de servicio",
  "Vestidor",
  "Placards",
  "Altillo",
  "Sótano",
  "Baulera"
] as const;

export const COMODIDADES = [
  "Balcón",
  "Terraza",
  "Patio",
  "Jardín",
  "Galería",
  "Quincho",
  "Parrilla",
  "Pileta",
  "Ascensor",
  "Seguridad 24 h",
  "Portero"
] as const;

export const SERVICIOS = [
  "Agua corriente",
  "Energía eléctrica",
  "Cloacas",
  "Internet",
  "Gas natural",
  "Gas envasado",
  "Todo eléctrico"
] as const;

/** Cualquier tipo que puede existir en la base (incluido el viejo monoambiente). */
export type Tipo = (typeof TIPOS_FILTRO)[number];
export type TipoAlta = (typeof TIPOS_ALTA)[number];
/** Estados publicables (sin borrador). */
export type Estado = (typeof ESTADOS)[number];
export type EstadoPropiedad = (typeof ESTADOS_PROPIEDAD)[number];
export type Destino = (typeof DESTINOS)[number];
export type Plazo = (typeof PLAZOS)[number];
export type Ajuste = (typeof AJUSTES)[number];
export type Indice = (typeof INDICES)[number];
export type Mascotas = (typeof MASCOTAS)[number];
export type Amoblado = (typeof AMOBLADO)[number];
export type Cochera = (typeof COCHERA)[number];
export type SiNoConvenir = (typeof SI_NO_CONVENIR)[number];
export type Garantia = (typeof GARANTIAS)[number];
export type Deposito = (typeof DEPOSITOS)[number];
export type Disponibilidad = (typeof DISPONIBILIDAD)[number];
export type Llaves = (typeof LLAVES)[number];
