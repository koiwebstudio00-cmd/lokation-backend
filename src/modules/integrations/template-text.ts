// Texto de las plantillas de WhatsApp. En Cubiko las variables se escriben con su
// nombre, «Hola {cliente}», y a Meta van numeradas, «Hola {{1}}».
import { ApiError } from "../../lib/errors.js";

/** Las completa Cubiko, con el ejemplo que ve quien revisa en Meta. Cualquier otra se completa a mano al enviar. */
export const AUTOMATICAS: Record<string, string> = {
  cliente: "María", inmobiliaria: "la inmobiliaria", responsable: "Laura",
  propiedad: "Departamento de 2 dormitorios", enlace: "https://ejemplo.com/propiedades/departamento"
};
const DE_LA_CONSULTA = ["cliente", "inmobiliaria", "responsable"];

export type Componente = { type: string; text?: string; format?: string; buttons?: { type: string; text?: string; url?: string }[]; [k: string]: unknown };
const invalido = (mensaje: string) => new ApiError("VALIDATION_ERROR", mensaje);
const tipo = (v: unknown) => String(v ?? "").toLowerCase();
const FORMATOS: Record<string, string> = { image: "Imagen", video: "Video", document: "Documento", location: "Ubicación" };
const NUMERADA = /\{\{(\d+)\}\}/g;

/** Arma los componentes que pide Meta y revisa las reglas por las que rechaza una plantilla sin leerla. */
export function compilar({ texto, ejemplos = {}, botones = [], inmobiliaria }: { texto: string; ejemplos?: Record<string, string>; botones?: string[]; inmobiliaria: string }) {
  const variables: string[] = [];
  const limpio = texto.replace(/\r\n/g, "\n").trim();
  if (/\{\{|\}\}/.test(limpio)) throw invalido("Escribí las variables con una sola llave, por ejemplo {cliente}.");
  const cuerpo = limpio.replace(/\{([^{}\n]{1,40})\}/g, (_, nombre: string) => {
    variables.push(nombre.trim().toLowerCase().replace(/\s+/g, " "));
    return `{{${variables.length}}}`;
  });
  if (/[{}]/.test(cuerpo.replace(NUMERADA, "")) || variables.some((v) => !v)) throw invalido("Hay una variable sin cerrar. Se escriben entre llaves, por ejemplo {cliente}.");
  if (cuerpo.length > 1024) throw invalido("El mensaje puede tener hasta 1.024 caracteres.");
  if (/^\{\{\d+\}\}|\{\{\d+\}\}$/.test(cuerpo)) throw invalido("Meta no acepta mensajes que empiecen o terminen con una variable. Agregá texto antes o después.");
  if (/\}\}\s*\{\{/.test(cuerpo)) throw invalido("Poné texto entre una variable y la siguiente.");
  const palabras = cuerpo.replace(NUMERADA, " ").match(/[\p{L}\d]+/gu)?.length ?? 0;
  if (palabras < variables.length * 2 + 1) throw invalido("Hay muchas variables para un mensaje tan corto. Agregá más texto.");
  const muestra = variables.map((v) => {
    const ejemplo = (ejemplos[v] ?? (v === "inmobiliaria" ? inmobiliaria : AUTOMATICAS[v]) ?? "").replace(/\s+/g, " ").trim();
    if (!ejemplo) throw invalido(`Falta un ejemplo para «${v}». Meta lo pide para revisar el mensaje.`);
    return ejemplo;
  });
  if (new Set(botones).size !== botones.length) throw invalido("Hay dos botones iguales.");
  const components: Componente[] = [
    { type: "body", text: cuerpo, ...(muestra.length && { example: { body_text: [muestra] } }) },
    ...(botones.length ? [{ type: "buttons", buttons: botones.map((text) => ({ type: "quick_reply", text })) }] : [])
  ];
  return { components, variables };
}

/** Lo que se muestra y lo que Cubiko puede hacer con una plantilla, también con las creadas en Meta. */
export function leer(components: Componente[], variables: string[]) {
  const parte = (t: string) => components.find((c) => tipo(c.type) === t);
  const cuerpo = parte("body")?.text ?? "", cabecera = parte("header");
  const botones = parte("buttons")?.buttons ?? [];
  const nombradas = /\{\{\s*[a-z_]/i.test(cuerpo);
  const fijo = (v?: string) => !v?.includes("{{");
  const simples = components.every((c) => ["body", "header", "footer", "buttons"].includes(tipo(c.type)));
  const enviable = simples && !nombradas && (!cabecera || (tipo(cabecera.format) === "text" && fijo(cabecera.text))) &&
    botones.every((b) => ["quick_reply", "phone_number"].includes(tipo(b.type)) || (tipo(b.type) === "url" && fijo(b.url)));
  const muestra = (parte("body")?.example as { body_text?: unknown[][] } | undefined)?.body_text?.[0] ?? [];
  const soloDe = (permitidas: string[]) => variables.every((v) => permitidas.includes(v));
  return {
    texto: cuerpo.replace(NUMERADA, (_, n: string) => `{${variables[Number(n) - 1] ?? `dato ${n}`}}`),
    ejemplos: Object.fromEntries(variables.map((v, i) => [v, String(muestra[i] ?? "")])),
    encabezado: cabecera ? (cabecera.text ?? FORMATOS[tipo(cabecera.format)] ?? "Encabezado") : null,
    pie: parte("footer")?.text ?? null,
    botones: botones.map((b) => b.text ?? ""),
    enviable,
    editable: !nombradas && components.every((c) => ["body", "buttons"].includes(tipo(c.type))) && botones.every((b) => tipo(b.type) === "quick_reply"),
    usosPosibles: enviable ? [...(soloDe(DE_LA_CONSULTA) ? ["seguimientos"] : []),
      ...(variables.includes("enlace") && soloDe([...DE_LA_CONSULTA, "propiedad", "enlace"]) ? ["novedades"] : [])] : []
  };
}

/** Nombres de las variables de una plantilla que llega de Meta, conservando los que ya se conocían. */
export function nombrar(components: Componente[], conocidas: string[] = []) {
  const cuerpo = components.find((c) => tipo(c.type) === "body")?.text ?? "";
  const cantidad = Math.max(0, ...[...cuerpo.matchAll(NUMERADA)].map((m) => Number(m[1])));
  return conocidas.length === cantidad ? conocidas : Array.from({ length: cantidad }, (_, i) => `dato ${i + 1}`);
}

export type PlantillaLista = { id: string; texto: string; template: object };
/** El envío con sus valores, o `null` si falta alguno: Meta rechaza una variable vacía. */
export function completar(p: { id: string; name: string; language: string; components: Componente[]; variables: string[] }, valores: Record<string, string | null | undefined>): PlantillaLista | null {
  const datos = p.variables.map((v) => (valores[v] ?? "").replace(/\s+/g, " ").trim());
  if (datos.some((v) => !v)) return null;
  const cuerpo = p.components.find((c) => tipo(c.type) === "body")?.text ?? "";
  return {
    id: p.id, texto: cuerpo.replace(NUMERADA, (_, n: string) => datos[Number(n) - 1] ?? ""),
    template: { elements: [{ name: p.name, language: p.language,
      ...(datos.length && { components: [{ type: "body", parameters: datos.map((text) => ({ type: "text", text })) }] }) }] }
  };
}
