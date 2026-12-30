// Plantillas de WhatsApp de cada inmobiliaria. Meta las revisa y es quien dice en qué
// estado están; se administran por Zernio con la cuenta que conectó la inmobiliaria.
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { exigirFuncion, tieneFuncion } from "../../lib/funciones.js";
import { latido } from "../../lib/latidos.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { ZernioApiError, zernioFetch } from "../../lib/zernio.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { AUTOMATICAS, compilar, completar, leer, nombrar, type Componente } from "./template-text.js";

type Cuenta = { id: string; zernioAccountId: string; displayPhone: string | null; displayName: string | null };
type Plantilla = Prisma.WhatsappTemplateGetPayload<object>;
const worker = (tenantId: string) => ({ rol: "worker" as const, tenantId });
const json = (v: unknown) => v as Prisma.InputJsonValue;
const componentes = (p: { components: Prisma.JsonValue }) => p.components as unknown as Componente[];
const variables = (p: { variables: Prisma.JsonValue }) => p.variables as string[];

// La conexión la administra el administrador; el equipo solo necesita saber cuál es.
const cuentaDe = (tenantId: string): Promise<Cuenta | null> => runWithContext(worker(tenantId), (tx) => tx.channelAccount.findFirst({
  where: { tenantId, canal: "whatsapp", estado: "activa" }, select: { id: true, zernioAccountId: true, displayPhone: true, displayName: true } }));

/* ── Meta ───────────────────────────────────────────────────────────── */

/** Traduce los rechazos de Meta: el texto original dice qué corregir. */
async function conMeta<T>(pedido: Promise<T>): Promise<T> {
  try { return await pedido; } catch (error) {
    if (!(error instanceof ZernioApiError)) {
      if (error instanceof ApiError) throw error;
      throw new ApiError("INTERNAL", "Meta no respondió a tiempo. Actualizá la lista antes de repetir.");
    }
    if (error.zernioCode === "template_not_found") throw new ApiError("NOT_FOUND", "La plantilla ya no existe en Meta. Actualizá la lista.");
    if ([401, 402, 403].includes(error.httpStatus ?? 0)) throw new ApiError("CONFLICT", "No pudimos administrar las plantillas de este número. Reconectá WhatsApp o escribinos.");
    if (error.httpStatus === 429) throw new ApiError("RATE_LIMITED", "Meta pidió esperar. Probá de nuevo en unos minutos.");
    throw new ApiError("CONFLICT", `Meta no aceptó el cambio${error.detalle ? `: ${error.detalle.slice(0, 300)}` : "."}`);
  }
}

const remotaSchema = z.object({ id: z.string(), name: z.string(), language: z.string(), category: z.string(), status: z.string(),
  rejected_reason: z.string().nullish(), components: z.array(z.object({ type: z.string() }).passthrough()).default([]) });
type Remota = z.infer<typeof remotaSchema>;
const motivoDe = (r: Remota) => r.rejected_reason && r.rejected_reason !== "NONE" ? r.rejected_reason : null;

/** Trae las plantillas del número y registra lo que cambió en Meta. */
export async function sincronizarPlantillas(tenantId: string, cuenta: Pick<Cuenta, "id" | "zernioAccountId">) {
  const query = { accountId: cuenta.zernioAccountId };
  const respuesta = await zernioFetch<{ templates?: unknown[] }>("/whatsapp/templates", { query });
  const remotas = (respuesta.templates ?? []).flatMap((t) => { const r = remotaSchema.safeParse(t); return r.success && r.data.status !== "PENDING_DELETION" ? [r.data] : []; });
  const previas = await runWithContext(worker(tenantId), (tx) => tx.whatsappTemplate.findMany({ where: { tenantId, channelAccountId: cuenta.id }, select: { metaId: true, status: true, reason: true } }));
  // El motivo del rechazo solo viene al pedir la plantilla por su id.
  for (const r of remotas) {
    if (r.status !== "REJECTED" || motivoDe(r)) continue;
    const previa = previas.find((p) => p.metaId === r.id && p.status === "REJECTED");
    r.rejected_reason = previa ? previa.reason : (await zernioFetch<{ template?: Remota }>(`/whatsapp/templates/id/${encodeURIComponent(r.id)}`, { query }).catch(() => null))?.template?.rejected_reason;
  }
  await runWithContext(worker(tenantId), async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`plantillas:${cuenta.id}`}, 0))`;
    const ahora = new Date();
    const locales = await tx.whatsappTemplate.findMany({ where: { tenantId, channelAccountId: cuenta.id } });
    for (const r of remotas) {
      const local = locales.find((l) => l.name === r.name && l.language === r.language);
      const datos = { metaId: r.id, category: r.category, status: r.status, reason: r.status === "REJECTED" ? motivoDe(r) : null };
      if (!local) {
        await tx.whatsappTemplate.create({ data: { ...datos, tenantId, channelAccountId: cuenta.id, name: r.name, language: r.language, components: json(r.components), variables: nombrar(r.components) } });
        continue;
      }
      const cambio = local.deletedAt || !isDeepStrictEqual(local.components, r.components) || Object.entries(datos).some(([k, v]) => local[k as keyof typeof datos] !== v);
      await tx.whatsappTemplate.update({ where: { id: local.id }, data: { syncedAt: ahora, ...(cambio && { ...datos, components: json(r.components), variables: nombrar(r.components, variables(local)), deletedAt: null, updatedAt: ahora }) } });
    }
    // Una recién enviada puede tardar en aparecer en la lista de Meta.
    const faltan = locales.filter((l) => !l.deletedAt && ahora.getTime() - l.updatedAt.getTime() > 120_000 && !remotas.some((r) => r.name === l.name && r.language === l.language));
    if (faltan.length) await tx.whatsappTemplate.updateMany({ where: { id: { in: faltan.map((l) => l.id) } }, data: { deletedAt: ahora, updatedAt: ahora } });
  });
}

/* ── Panel ──────────────────────────────────────────────────────────── */

type Envios = { template_id: string; enviados: number; entregados: number; leidos: number; fallidos: number };
type Usos = { followupTemplateId: string | null; followupTemplateDays: number; noveltyTemplateId: string | null; agentEnabled: boolean; followupEnabled: boolean };
const usosDe = (tx: Tx, tenantId: string): Promise<Usos> => tx.tenant.findUniqueOrThrow({ where: { id: tenantId },
  select: { followupTemplateId: true, followupTemplateDays: true, noveltyTemplateId: true, agentEnabled: true, followupEnabled: true } });
const enUso = (usos: Usos, id: string) => [...(usos.followupTemplateId === id ? ["seguimientos"] : []), ...(usos.noveltyTemplateId === id ? ["novedades"] : [])];

function detalle(p: Plantilla, usos: Usos, envios: Envios[]) {
  const { enviable, editable, usosPosibles, ...contenido } = leer(componentes(p), variables(p));
  const { template_id: _, ...cuenta } = envios.find((e) => e.template_id === p.id) ?? { template_id: "", enviados: 0, entregados: 0, leidos: 0, fallidos: 0 };
  return { id: p.id, nombre: p.name, idioma: p.language, categoria: p.category, estado: p.status, motivo: p.reason, ...contenido,
    variables: variables(p).map((nombre) => ({ nombre, automatica: nombre in AUTOMATICAS })),
    editable: editable && ["APPROVED", "REJECTED", "PAUSED"].includes(p.status), enviable, usos_posibles: usosPosibles, en_uso: enUso(usos, p.id),
    envios: cuenta, creada_at: p.createdAt, actualizada_at: p.updatedAt };
}

export const templateRoutes = Router();
templateRoutes.use("/whatsapp-templates", requireAuth, requireRole("admin", "agente"));

templateRoutes.get("/whatsapp-templates", async (req, res) => {
  const auth = req.auth!, tenantId = auth.tenantId!;
  const cuenta = await cuentaDe(tenantId);
  let actualizada = Boolean(cuenta);
  if (cuenta) await sincronizarPlantillas(tenantId, cuenta).catch((error: Error) => { actualizada = false; console.error("[plantillas] No se pudo consultar a Meta:", error.message); });
  const { plantillas, usos, envios } = await runWithContext(auth, async (tx) => ({
    plantillas: cuenta ? await tx.whatsappTemplate.findMany({ where: { channelAccountId: cuenta.id, deletedAt: null }, orderBy: [{ createdAt: "desc" }, { name: "asc" }] }) : [],
    usos: await usosDe(tx, tenantId), envios: await tx.$queryRaw<Envios[]>`SELECT * FROM whatsapp_template_envios()`
  }));
  res.json({ cuenta: cuenta && { telefono: cuenta.displayPhone, nombre: cuenta.displayName }, actualizada,
    usos: { seguimientos: { plantilla_id: usos.followupTemplateId, dias: usos.followupTemplateDays }, novedades: { plantilla_id: usos.noveltyTemplateId } },
    // Prendidos en los ajustes de Martina: sin eso, el recordatorio no sale.
    seguimientos_activos: usos.agentEnabled && usos.followupEnabled,
    data: plantillas.map((p) => detalle(p, usos, envios)) });
});

const uuid = z.string().uuid();
const contenidoSchema = z.object({
  texto: z.string().trim().min(1, "Escribí el mensaje.").max(1500),
  ejemplos: z.record(z.string().max(40), z.string().trim().max(150)).default({}),
  botones: z.array(z.string().trim().min(1, "Hay un botón sin texto.").max(25, "Cada botón puede tener hasta 25 caracteres.").regex(/^[^{}\n]+$/, "Los botones no llevan variables.")).max(3, "Se pueden poner hasta tres botones.").default([])
});
const altaSchema = contenidoSchema.extend({
  nombre: z.string().trim().max(150).transform((v) => v.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[_\d]+|_+$/g, ""))
    .pipe(z.string().min(3, "Poné un nombre de al menos tres letras.")),
  idioma: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/, "Elegí un idioma."),
  categoria: z.enum(["MARKETING", "UTILITY"])
}).strict();

async function exigirCuenta(tenantId: string) {
  const cuenta = await cuentaDe(tenantId);
  if (!cuenta) throw new ApiError("CONFLICT", "Conectá el WhatsApp de la inmobiliaria para administrar sus plantillas.");
  return cuenta;
}
const armar = async (auth: AccessClaims, input: z.infer<typeof contenidoSchema>) => compilar({ ...input,
  inmobiliaria: (await runWithContext(auth, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId! }, select: { nombre: true } }))).nombre });
async function buscar(auth: AccessClaims, id: string, cuenta: Cuenta) {
  const p = await runWithContext(auth, (tx) => tx.whatsappTemplate.findFirst({ where: { id, channelAccountId: cuenta.id, deletedAt: null } }));
  if (!p) throw new ApiError("NOT_FOUND", "La plantilla no existe.");
  return p;
}

templateRoutes.post("/whatsapp-templates", async (req, res) => {
  const auth = req.auth!, tenantId = auth.tenantId!;
  const { nombre: name, idioma: language, categoria: category, ...contenido } = altaSchema.parse(req.body);
  const cuenta = await exigirCuenta(tenantId), { components, variables: nombres } = await armar(auth, contenido);
  const clave = { channelAccountId_name_language: { channelAccountId: cuenta.id, name, language } };
  if (await runWithContext(auth, (tx) => tx.whatsappTemplate.findFirst({ where: { channelAccountId: cuenta.id, name, language, deletedAt: null }, select: { id: true } })))
    throw new ApiError("CONFLICT", "Ya hay una plantilla con ese nombre. Usá otro.");
  const { template } = await conMeta(zernioFetch<{ template: { id: string; status: string; category?: string } }>("/whatsapp/templates", { method: "POST",
    body: { accountId: cuenta.zernioAccountId, name, language, category, components } }));
  const datos = { metaId: template.id, category: template.category ?? category, status: template.status, reason: null, components: json(components), variables: nombres, createdById: auth.userId };
  // La actualización pudo traerla de Meta un instante antes: queda a nombre de quien la creó.
  const { id } = await runWithContext(auth, (tx) => tx.whatsappTemplate.upsert({ where: clave, select: { id: true },
    create: { ...datos, tenantId, channelAccountId: cuenta.id, name, language }, update: { ...datos, deletedAt: null, createdAt: new Date(), updatedAt: new Date() } }));
  res.status(201).json({ id });
});

templateRoutes.put("/whatsapp-templates/usos", requireRole("admin"), async (req, res) => {
  const auth = req.auth!, tenantId = auth.tenantId!;
  const { seguimientos, novedades } = z.object({ seguimientos: z.object({ plantilla_id: uuid.nullable(), dias: z.number().int().min(1).max(15) }).strict(),
    novedades: z.object({ plantilla_id: uuid.nullable() }).strict() }).strict().parse(req.body);
  await runWithContext(auth, async (tx) => {
    for (const [uso, id] of [["seguimientos", seguimientos.plantilla_id], ["novedades", novedades.plantilla_id]] as const) {
      if (!id) continue;
      const p = await tx.whatsappTemplate.findFirst({ where: { id, tenantId, deletedAt: null } });
      if (!p) throw new ApiError("NOT_FOUND", "La plantilla no existe.");
      if (!leer(componentes(p), variables(p)).usosPosibles.includes(uso)) throw new ApiError("CONFLICT", uso === "seguimientos"
        ? "En los seguimientos solo se pueden usar las variables {cliente}, {inmobiliaria} y {responsable}."
        : "El aviso de una propiedad nueva necesita la variable {enlace}, y solo puede sumar {propiedad}, {cliente}, {inmobiliaria} y {responsable}.");
    }
    await tx.tenant.update({ where: { id: tenantId }, data: { followupTemplateId: seguimientos.plantilla_id, followupTemplateDays: seguimientos.dias, noveltyTemplateId: novedades.plantilla_id } });
  });
  res.json({ ok: true });
});

templateRoutes.get("/whatsapp-templates/:id", async (req, res) => {
  const auth = req.auth!, id = uuid.parse(req.params.id);
  res.json(await runWithContext(auth, async (tx) => {
    const p = await tx.whatsappTemplate.findFirst({ where: { id, deletedAt: null } });
    if (!p) throw new ApiError("NOT_FOUND", "La plantilla no existe.");
    const historial = await tx.$queryRaw<{ accion: string; detalle: string | null; fecha: Date; autor: string | null }[]>`
      SELECT e.action AS accion, e.detail AS detalle, e.created_at AS fecha, u.nombre AS autor FROM whatsapp_template_events e
      LEFT JOIN users u ON u.id = e.actor_id WHERE e.template_id = ${id}::uuid ORDER BY e.id DESC LIMIT 50`;
    return { plantilla: detalle(p, await usosDe(tx, auth.tenantId!), await tx.$queryRaw<Envios[]>`SELECT * FROM whatsapp_template_envios()`), historial };
  }));
});

templateRoutes.patch("/whatsapp-templates/:id", async (req, res) => {
  const auth = req.auth!, cuenta = await exigirCuenta(auth.tenantId!);
  const p = await buscar(auth, uuid.parse(req.params.id), cuenta);
  const { components, variables: nombres } = await armar(auth, contenidoSchema.strict().parse(req.body));
  if (!leer(componentes(p), variables(p)).editable) throw new ApiError("CONFLICT", "Esta plantilla tiene partes que solo se editan desde Meta.");
  if (!["APPROVED", "REJECTED", "PAUSED"].includes(p.status)) throw new ApiError("CONFLICT", "Meta todavía la está revisando. Se puede editar cuando termine.");
  const { template } = await conMeta(zernioFetch<{ template: { status: string } }>(`/whatsapp/templates/${encodeURIComponent(p.name)}`, { method: "PATCH",
    body: { accountId: cuenta.zernioAccountId, language: p.language, components } }));
  await runWithContext(auth, (tx) => tx.whatsappTemplate.update({ where: { id: p.id }, data: { components: json(components), variables: nombres, status: template.status, reason: null, updatedAt: new Date() } }));
  res.json({ ok: true });
});

templateRoutes.delete("/whatsapp-templates/:id", async (req, res) => {
  const auth = req.auth!, cuenta = await exigirCuenta(auth.tenantId!);
  const p = await buscar(auth, uuid.parse(req.params.id), cuenta);
  if (enUso(await runWithContext(auth, (tx) => usosDe(tx, auth.tenantId!)), p.id).length)
    throw new ApiError("CONFLICT", "Se usa en envíos automáticos. Elegí otra o quitala de ahí antes de eliminarla.");
  await conMeta(zernioFetch(`/whatsapp/templates/${encodeURIComponent(p.name)}`, { method: "DELETE", query: { accountId: cuenta.zernioAccountId, language: p.language } }))
    .catch((error: ApiError) => { if (error.code !== "NOT_FOUND") throw error; });
  await runWithContext(auth, (tx) => tx.whatsappTemplate.update({ where: { id: p.id }, data: { deletedAt: new Date(), updatedAt: new Date() } }));
  res.json({ ok: true });
});

/* ── Envío ──────────────────────────────────────────────────────────── */

/** Datos del chat para completar una plantilla. Sin un nombre real, `cliente` queda vacío. */
async function datosDelChat(tx: Tx, tenantId: string, conversationId: string) {
  const chat = await tx.conversation.findFirst({ where: { id: conversationId, tenantId, canal: "whatsapp" },
    select: { channelAccountId: true, lead: { select: { nombre: true } }, tenant: { select: { nombre: true, agentConfig: true } } } });
  if (!chat?.channelAccountId) return null;
  const { nombre } = chat.lead, atiende = (chat.tenant.agentConfig as { quien_atiende?: string } | null)?.quien_atiende;
  return { cuentaId: chat.channelAccountId, valores: { cliente: SIN_NOMBRE.test(nombre) ? "" : nombre, inmobiliaria: chat.tenant.nombre, responsable: atiende || chat.tenant.nombre } as Record<string, string> };
}
const SIN_NOMBRE = /^(?:[\d\s()+.-]*|Contacto de \S+|Visitante del sitio)$/;
const paraEnviar = (p: Plantilla) => ({ id: p.id, name: p.name, language: p.language, components: componentes(p), variables: variables(p) });

/** Plantilla aprobada con los datos del chat, o `null` si hoy no se puede enviar. */
const funcionesDe = async (tx: Tx, tenantId: string) =>
  (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { funcionesActivas: true } })).funcionesActivas;
export async function plantillaParaChat(tx: Tx, tenantId: string, conversationId: string, plantillaId: string | null | undefined, extra: Record<string, string> = {}) {
  const chat = plantillaId && tieneFuncion("plantillas", await funcionesDe(tx, tenantId)) ? await datosDelChat(tx, tenantId, conversationId) : null;
  const p = chat && await tx.whatsappTemplate.findFirst({ where: { id: plantillaId!, tenantId, channelAccountId: chat.cuentaId, status: "APPROVED", deletedAt: null } });
  if (!p || !leer(componentes(p), variables(p)).enviable) return null;
  return completar(paraEnviar(p), { ...chat.valores, ...extra });
}

/** Las que se pueden mandar a mano en un chat, con lo que Cubiko ya sabe. */
export async function plantillasDelChat(auth: AccessClaims, conversationId: string) {
  const tenantId = auth.tenantId!;
  return runWithContext(auth, async (tx) => {
    const chat = await datosDelChat(tx, tenantId, conversationId);
    if (!chat) throw new ApiError("NOT_FOUND", "La conversación no existe.");
    exigirFuncion("plantillas", await funcionesDe(tx, tenantId));
    const { nombre } = await tx.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { nombre: true } });
    const conocidos: Record<string, string> = { ...chat.valores, responsable: nombre };
    const filas = await tx.whatsappTemplate.findMany({ where: { tenantId, channelAccountId: chat.cuentaId, status: "APPROVED", deletedAt: null }, orderBy: { name: "asc" } });
    return filas.flatMap((p) => {
      const { texto, botones, enviable } = leer(componentes(p), variables(p));
      return enviable ? [{ id: p.id, nombre: p.name, texto, botones, valores: variables(p).filter((v, i, a) => a.indexOf(v) === i).map((v) => ({ nombre: v, valor: conocidos[v] ?? "" })) }] : [];
    });
  });
}

/* ── Revisión periódica ─────────────────────────────────────────────── */

/** Por si no llega el aviso de Meta: las que están en revisión y, cada hora, las que se usan solas. */
export async function revisarPlantillas() {
  const tenants = await runWithContext({ rol: "auth" }, (tx) => tx.tenant.findMany({ where: { estado: "activo" }, select: { id: true, followupTemplateId: true, noveltyTemplateId: true } }));
  const usadas = tenants.flatMap((t) => [t.followupTemplateId, t.noveltyTemplateId]).filter((id) => id !== null);
  const pendientes = await runWithContext({ rol: "worker" }, (tx) => tx.whatsappTemplate.findMany({ distinct: ["tenantId"], select: { tenantId: true },
    where: { deletedAt: null, tenantId: { in: tenants.map((t) => t.id) }, OR: [{ status: { in: ["PENDING", "IN_APPEAL"] } }, { id: { in: usadas }, syncedAt: { lt: new Date(Date.now() - 3_600_000) } }] } }));
  for (const { tenantId } of pendientes) {
    const cuenta = await cuentaDe(tenantId);
    if (cuenta) await sincronizarPlantillas(tenantId, cuenta).catch((error: Error) => console.error("[plantillas] No se pudo revisar una cuenta:", error.message));
  }
}
export function startTemplateWorker() {
  setInterval(() => void latido("plantillas", revisarPlantillas).catch(() => console.error("[plantillas] Falló la revisión.")), 10 * 60_000).unref();
}
