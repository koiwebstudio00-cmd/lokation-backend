import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";

export const slug = "cubiko-mirador-demo";
export const domain = slug + ".test";

// UUIDv5, con el namespace DNS y un nombre exclusivo de esta demo.
export function id(key: string): string {
  const namespace = Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex");
  const bytes = createHash("sha1").update(namespace).update(domain + "/" + key).digest();
  bytes[6] = (bytes[6]! & 15) | 0x50;
  bytes[8] = (bytes[8]! & 63) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join("-");
}
export const tenantId = id("tenant");
export const team = [
  ["direccion", "Clara Olmedo", "admin"],
  ["alquileres", "Tomás Ledesma", "admin"],
  ["ventas.a", "Inés Valdivia", "agente"],
  ["ventas.b", "Julián Paz", "agente"],
  ["community", "Marina Albor", "community"]
] as const;
export const staffId = (alias: string) => id("user/" + alias);
export const admin = staffId("alquileres");

const capital = "San Miguel de Tucumán";
const inventory = [
  ["P01", "Departamento de dos dormitorios en Barrio Norte", "departamento", "alquiler", 650000, capital, "Barrio Norte", "Pasaje del Lirio 124", 76, 2, "Living amplio con salida al balcón y cocina separada.", "ventas.a"],
  ["P02", "Casa con estar familiar en Yerba Buena", "casa", "alquiler", 980000, "Yerba Buena", "Las Yungas", "Senda del Cedro 245", 142, 3, "Galería con vista al jardín y escritorio junto al estar.", "ventas.b"],
  ["P03", "Dúplex con cocina integrada en El Corte", "duplex", "alquiler", 830000, "Yerba Buena", "El Corte", "Pasaje de las Moras 310", 104, 2, "Dos plantas, cocina abierta y patio de uso exclusivo.", "ventas.a"],
  ["P04", "Departamento de un dormitorio en Barrio Sur", "departamento", "alquiler", 520000, capital, "Barrio Sur", "Pasaje del Lapacho 66", 48, 1, "Estar luminoso con espacio para trabajar y dormitorio con placard.", "ventas.b"],
  ["P05", "Casa con hogar en Marcos Paz", "casa", "venta", 165000, "Yerba Buena", "Marcos Paz", "Camino del Algarrobo 532", 156, 3, "Hogar a leña, comedor independiente y fondo arbolado.", "ventas.a"],
  ["P06", "Departamento con cocina abierta en el centro", "departamento", "venta", 82000, capital, "Centro", "Pasaje del Sauce 215", 65, 2, "Cocina abierta al living y ventanales con orientación este.", "ventas.b"],
  ["P07", "Oficina con divisiones de vidrio", "oficina", "alquiler", 580000, capital, "Centro", "Galería del Mirador 84", 72, 0, "Recepción y dos despachos independientes con luz natural.", "ventas.a"],
  ["P08", "Casa con estar luminoso en San Pablo", "casa", "venta", 148000, "San Pablo", "Centro", "Senda del Nogal 418", 135, 3, "Carpintería de madera, ventanales al jardín y cochera.", "ventas.b"]
] as const;

export const listings = inventory.map(([code, titulo, tipo, operacion, precio, ciudad, zona,
  direccion, supCubierta, beds, descripcion, seller]) => ({
  code, titulo, tipo, operacion, precio, ciudad, zona, direccion, supCubierta, beds, descripcion, seller
}));

export function propertyRows(base: Date) {
  return listings.map(({code,titulo,tipo,operacion,precio,ciudad,zona,direccion,supCubierta,beds,descripcion,seller}, i) => {
    const house = tipo === "casa" || tipo === "duplex";
    const residential = tipo !== "oficina";
    const property = {
      id: id(code), slug: slug + "-" + code.toLowerCase(), tenantId, userId: staffId(seller),
      titulo, tipo, operacion, precio, moneda: operacion === "venta" ? "USD" : "ARS",
      ciudad, zona, direccion, descripcion, managed: i < 4, estado: i < 3 ? "alquilada" : "disponible",
      ambientes: residential ? beds + 1 : 3, dormitorios: residential ? beds : null,
      banios: house ? 2 : 1, supCubierta, supTotal: house ? 300 : supCubierta,
      medidasLote: house ? "10 × 30 m" : null, cochera: house ? "un_auto" : "no_tiene",
      ambientesLista: residential ? ["Living-comedor", "Cocina"] : ["Escritorio", "Kitchenette"],
      servicios: ["Agua corriente", "Energía eléctrica", "Internet"],
      comodidades: house ? ["Jardín"] : [], disponibilidad: i < 3 ? "a_convenir" : "inmediata",
      ...(residential && { amoblado: "sin_amoblar", mascotas: "se_permiten", aceptaNinos: "si" }),
      ...(operacion === "alquiler" && { destino: residential ? "vivienda" : "profesional",
        expensas: house ? "Sin expensas" : "ARS 45.000 mensuales", plazoContrato: "meses_12",
        ajuste: "trimestral", indiceAjuste: "ipc", garantia: "recibo_sueldo", deposito: "un_mes" }),
      createdAt: relative(base, -430), updatedAt: relative(base, i === 3 ? -34 : -1)
    } satisfies Prisma.PropertyCreateManyInput;
    return property;
  });
}

export function relative(base: Date, days: number, hour = 0): Date {
  return new Date(Date.parse(base.toISOString().slice(0, 10)) + (days * 24 + hour) * 3_600_000);
}

export const parties = [
  ["Vera Alderete", "Agustín Lagos", -180, 185],
  ["Lorenzo Mata", "Abril Ocampo", -120, 245],
  ["Ana Beltrán", "Nicolás Soria", -60, 305],
  ["Hugo Solís", "Celia Burgos", -400, -35]
] as const;

export const channels = ["whatsapp","instagram","web","manual"] as const;
export const states = ["nueva","en_contacto","ganada","perdida"] as const;
export const contacts = [
  [
    ["Julia Lucero","P04",1,"¿Podemos ver el departamento el sábado por la mañana?","Pidió horario de mañana y detalle de expensas."],
    ["Pedro Sáenz","P07",8,"¿Puedo visitar los despachos con mi socia?","Coordinó una visita con recepción para evaluar la distribución."],
    ["Eva Pardo","P06",28,"Me interesa presentar una oferta por el departamento del centro.","Avanzó con la propuesta de compra y acordó la reserva."],
    ["Lucas Ferrer","P05",45,"¿Qué gastos tengo que sumar al precio de la casa?","El importe total excedió su presupuesto."]
  ], [
    ["Mara Cano","P07",2,"Vi la oficina en Instagram. ¿Tiene recepción para pacientes?","Busca un espacio con dos consultorios y recepción."],
    ["Simón Leal","P08",11,"¿Me comparten una vista del jardín desde el estar?","Recibió el material y pidió conocer la casa."],
    ["Lara Frías","P04",31,"Me interesó la publicación de Barrio Sur. ¿Cómo se reserva?","Aceptó la propuesta de alquiler después de la visita."],
    ["Iván Vega","P06",50,"¿La cocina que aparece en la foto está integrada al comedor?","Eligió otra unidad con cocina independiente."]
  ], [
    ["Alicia Robles","P05",3,"Busco una casa con tres dormitorios y patio. ¿Podemos coordinar una visita?","Prefiere visitas por la tarde."],
    ["Bruno Valle","P06",14,"¿Podrían enviarme las medidas del estar y el plano de la unidad?","Se compartió el plano y se acordó revisar una propuesta."],
    ["Cecilia Arce","P08",34,"Quisiera evaluar la compra de la casa de San Pablo.","Se aceptó su oferta y pasó a documentación comercial."],
    ["Elías Molina","P07",55,"Necesito una oficina para mi estudio. ¿Cuánto cuesta ingresar?","El costo inicial superó el monto previsto."]
  ], [
    ["Malena Vidal","P08",4,"Pasé por la oficina para consultar por la casa de San Pablo.","Volverá con su pareja para coordinar una visita."],
    ["Pablo Nieva","P04",17,"Llamo por el departamento de Barrio Sur. ¿Aceptan garantía salarial?","Se explicaron los requisitos y quedó pendiente la documentación."],
    ["Rosa Heredia","P05",38,"Quiero acercar una propuesta por la casa con hogar.","Firmó la propuesta de compra con el vendedor."],
    ["Daniel Ramos","P06",60,"Quisiera saber si el edificio tiene cochera propia.","Descartó la unidad porque necesita cochera."]
  ]
] as const;

export const taskStates = ["pendiente","en_curso","completada","cancelada"] as const;
export const taskTitles = [
  ["Revisar valores de venta","Preparar reunión de cartera","Aprobar ficha P05","Reunión comercial duplicada"],
  ["Revisar depósito P01","Conciliar documentación P02","Archivar cierre P04","Reprogramación de entrega P04"],
  ["Confirmar visita P07","Responder sobre gastos P05","Entregar inventario P03","Segunda visita P05 desistida"],
  ["Coordinar visita P04","Preparar propuesta P06","Actualizar fotos P08","Visita P06 reprogramada"],
  ["Redactar publicación P04","Editar carrusel P08","Preparar portada P06","Publicación duplicada P05"]
] as const;
export const taskDescriptions = [
  ["Contrastar los tres precios de venta con la última revisión.", "Reunir el estado de las consultas para la reunión del viernes.", "Se aprobaron título, fotos y precio de la casa.", "El equipo unificó la reunión con la revisión semanal."],
  ["Verificar que el depósito coincida con el primer mes.", "Comparar la ficha de las partes con el contrato vigente.", "El acta quedó en la carpeta Administración.", "La entrega ya se completó en la fecha original."],
  ["Acordar una franja de visita con recepción.", "Detallar los gastos de ingreso a la persona interesada.", "Se entregó la copia del inventario del dúplex.", "La persona desistió de la segunda visita."],
  ["Confirmar llaves y horario con la interesada.", "Adjuntar el detalle de gastos a la propuesta.", "Se revisó la portada de la casa en San Pablo.", "El interesado pidió otra fecha y se cerró la cita original."],
  ["Preparar el texto de la ficha republicada de Barrio Sur.", "Seleccionar tres tomas del estar y el jardín.", "Se entregó la portada al vendedor responsable.", "El contenido ya estaba incluido en la campaña semanal."]
] as const;
export const documents = [
  ["Administración","admin","Acta de entrega","acta-entrega.pdf"],
  ["Material comercial","team","Guía de publicaciones","guia-publicaciones.pdf"],
  ["Campaña de diciembre","inherit","Calendario editorial","calendario-editorial.pdf"],
  ["Seguimiento comercial","selected","Agenda de visitas","agenda-visitas.pdf"]
] as const;
