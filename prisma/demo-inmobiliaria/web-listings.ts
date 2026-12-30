import type { Prisma } from "@prisma/client";
import { id, propertyRows, relative, slug, tenantId } from "./fixtures.js";
import type { Assets } from "./media.js";

// Las imágenes P01–P08 ya se validan contra fotos.json. P04 es vertical.
export const webListings = [
  ["W01", "Monoambiente con balcón y espacio de trabajo frente a la plaza", "Centro", "San Miguel de Tucumán", "Los Ceibos 145", ["p04","p01","p06"]],
  ["W02", "Casa de dos plantas con galería y jardín", "Centro", "Yerba Buena", "Los Lapachos 320", ["p05","p04","p02"]],
  ["W03", "Dúplex con patio y lavadero", "El Corte", "Yerba Buena", "Piedra Azul 510", ["p03"]],
  ["W04", "Oficina amoblada cerca de la plaza", "Centro", "San Pablo", "Las Palmeras 15", ["p07"]],
  ["W05", "Departamento con dos dormitorios y vista al cerro", "Barrio Norte", "San Miguel de Tucumán", "Pasaje del Sauce 110", ["p06"]],
  ["W06", "Casa con galería y espacio para dos autos", "La Rinconada", "Yerba Buena", "Los Olivos 329", ["p08"]],
  ["W07", "Departamento con cocina integrada", "Centro", "San Pablo", "Avenida del Sol 141", ["p01"]],
  ["W08", "Casa familiar con living y comedor independiente", "Barrio Sur", "San Miguel de Tucumán", "Pasaje de las Rosas 17", ["p02"]]
] as const;

export function webRows(base: Date):Prisma.PropertyCreateManyInput[] {
  const templates=propertyRows(base);
  const variants = [
    { ...templates[3]!, operacion:"ambos", moneda:"USD", precio:51000, precioAlquiler:310000, monedaAlquiler:"ARS",
      ambientes:1,dormitorios:0,supCubierta:34,supTotal:40,amoblado:"amoblado",comodidades:["Balcón"],destacada:true },
    { ...templates[1]!, operacion:"ambos", moneda:"USD", precio:185000, precioAlquiler:850, monedaAlquiler:"USD",
      mascotas:"a_convenir",cochera:"dos_autos",destacada:true,disponibilidad:"inmediata" },
    { ...templates[2]!,precio:650000,mascotas:"no_se_permiten",disponibilidad:"mostrar_desde",disponibleDesde:relative(base,7) },
    { ...templates[6]!,precio:525000,amoblado:"amoblado",disponibilidad:"a_convenir" },
    { ...templates[5]!,precio:78400,amoblado:"semiamoblado",cochera:"un_auto" },
    { ...templates[4]!,precio:199000,cochera:"dos_autos",banios:3 },
    { ...templates[3]!,precio:390000,disponibilidad:"se_desocupa",disponibleDesde:relative(base,20) },
    { ...templates[7]!,precio:134000,banios:1 }
  ] satisfies Prisma.PropertyCreateManyInput[];
  return webListings.map(([code,titulo,zona,ciudad,direccion],i)=>({
    ...variants[i]!,id:id(code),slug:slug+"-"+code.toLowerCase(),titulo,zona,ciudad,direccion,
    ...(code==="W01"?{webRequirements:"Presentar comprobante de ingresos. Consultar alternativas de garantía.",webBranch:"centro"}:{}),
    ...(code==="W03"?{webLocation:"aproximada",webCenter:"-26.816,-65.316",webBranch:"yerba-buena"}:{}),
    ...(code==="W04"?{webLocation:"oculta"}:{}),
    ...(code==="W05"?{webLocation:"exacta",lat:-26.82,lng:-65.2}:{}),
    descripcion:titulo+" en "+zona+", "+ciudad+". Consultá para coordinar una visita.",
    estado:"disponible",managed:false, createdAt:relative(base,-i-1),updatedAt:relative(base,-i-1)
  }));
}

export function webPhotos(assets:Assets) {
  return webListings.flatMap(([code,,,,,photos])=>photos.map((source,orden)=>{
    const imageId=id("image/"+code+"/"+orden);
    const propertyId=id(code);
    const asset=assets.find(a=>a.file===source+".webp")!;
    return { ...asset, key:[tenantId,propertyId,imageId+".webp"].join("/"),propertyId,imageId,orden };
  }));
}
