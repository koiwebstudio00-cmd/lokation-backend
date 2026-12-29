import { isDeepStrictEqual } from "node:util";
import type { Tx } from "../../src/lib/prisma.js";
import { siteConfig, writeSite } from "../../src/modules/public-site/versions.js";
import { admin, tenantId, id } from "./fixtures.js";

export function inicioMirador(mobile: string, assets = "http://localhost:3002/demo") {
  return [
    { clave:"portada", imagen_movil_url:mobile, encuadre:"center", oscurecimiento:50,
      bajada:"Casas, departamentos y oficinas en San Miguel de Tucumán y Yerba Buena." },
    { clave:"destacadas" },
    { clave:"nosotros", titulo:"Un equipo de Tucumán", imagen_url:assets+"/equipo-mirador.svg",
      historia:"Abrimos nuestra primera oficina en el centro de San Miguel de Tucumán. Hoy también recibimos a quienes buscan mudarse a Yerba Buena.",
      equipo:"Marina Albor e Inés Valdivia coordinan las visitas y acompañan cada operación.",
      valores:"Te explicamos los gastos y las condiciones antes de que tomes una decisión.",
      desde:2012, matricula:"DEMO-041" },
    { clave:"servicios", items:[
      {titulo:"Comprar", descripcion:"Buscá tu próximo hogar o una oficina para tu negocio.", icono:"casa", destino:"venta"},
      {titulo:"Alquilar", descripcion:"Conocé las opciones y los requisitos de ingreso.", icono:"llave", destino:"alquiler"},
      {titulo:"Administrar", descripcion:"Delegá el seguimiento de cobros y el mantenimiento.", icono:"administracion", destino:"administracion"}
    ] },
    { clave:"tasaciones", bajada:"Contanos dónde está y qué características tiene para conversar con un asesor." },
    { clave:"contacto", horarios:"Lunes a viernes de 9 a 18 h", sucursales:[
      {clave:"centro",principal:true,zona:"Centro",email:"centro@mirador.test",nombre:"Centro", direccion:"Paseo del Mirador 120, San Miguel de Tucumán"},
      {clave:"yerba-buena",zona:"Oeste",email:"oeste@mirador.test",nombre:"Yerba Buena", direccion:"Camino de las Yungas 450, Yerba Buena", horarios:"Sábados de 9 a 13 h con cita"}
    ] }
  ];
}

// Solo desde el CLI local validado y dentro del bloqueo transaccional de Mirador.
export async function prepararWeb(tx: Tx, publicar: boolean) {
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  const last = await tx.siteRevision.findFirst({ where: { tenantId }, orderBy: { version: "desc" } });
  const portada = await tx.propertyImage.findUniqueOrThrow({ where: { id: id("image/P05"), tenantId } });
  const mobile = await tx.propertyImage.findUniqueOrThrow({ where: { id:id("image/P06"),tenantId } });
  const identity = {
    nombre: "Mirador Inmobiliaria", lema: "Encontrá tu lugar en Tucumán",
    descripcion: "Casas, departamentos y oficinas en San Miguel de Tucumán y Yerba Buena. Te acompañamos desde la búsqueda hasta la entrega de las llaves.",
    ciudad: "San Miguel de Tucumán", direccion: "Paseo del Mirador 120",
    email: "consultas@cubiko-mirador-demo.test", color_primario: "#185148",
    imagen_portada_url: portada.url,
    logo_url: "http://localhost:3002/demo/mirador.svg",
    favicon_url: "http://localhost:3002/demo/mirador.svg"
  };
  const config = siteConfig.parse({...identity,whatsapp:"+12025550108",logo_alt:"Mirador Inmobiliaria",portada_alt:"Casa con jardín",
    saludo:"¡Hola! Soy Martina. ¿Querés consultar por una propiedad?", inicio:inicioMirador(mobile.url)});
  // Solo actualizar el borrador generado por el perfil anterior, nunca una edición o publicación.
  const previous = siteConfig.parse(identity);
  const pristine = last?.version === 1 && last.action === "guardar" && isDeepStrictEqual(siteConfig.parse(last.config),previous);
  const first = last?.version === 2 ? await tx.siteRevision.findUnique({
    where:{tenantId_version:{tenantId,version:1}}
  }) : null;
  const upgraded = first?.action === "guardar" && isDeepStrictEqual(siteConfig.parse(first.config),previous);
  const ready = last?.action === "guardar" && (last.version === 1 || upgraded) && isDeepStrictEqual(last.config,config);
  const raw = tenant.configSitio;
  if (tenant.sitePublished || (raw && Object.keys(raw).some(key => key !== "website_mode")) ||
      (raw && typeof raw === "object" && !Array.isArray(raw) && raw.website_mode === "custom") ||
      (last && !pristine && !(publicar && ready))) {
    console.log("Web · se conserva la configuración existente.");
    return;
  }
  await writeSite(tx, tenantId, admin, { version: last?.version ?? 0, accion: publicar ? "publicar" : "guardar", config });
  console.log(publicar ? "Web · publicada localmente en el puerto 3002." : "Web · borrador preparado.");
}
