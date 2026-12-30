import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runWithContext } from "../src/lib/prisma.js";
import { cupoRestante } from "../src/lib/limites.js";
import { processFollowupsOnce } from "../src/modules/agent/followup.worker.js";
import { despacharRespuesta } from "../src/modules/agent/respuestas-vendedor.js";
import { compilar, completar, leer, nombrar } from "../src/modules/integrations/template-text.js";
import { revisarPlantillas } from "../src/modules/integrations/templates.js";
import { ingresarPendientes, processChannelEventsOnce } from "../src/modules/integrations/zernioWebhook.worker.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";
import { simularMeta } from "./meta-simulado.js";

describe("Plantillas · texto", () => {
  const armar = (texto: string, extra: object = {}) => compilar({ texto, inmobiliaria: "Inmo Norte", ...extra });
  it("pasa las variables con nombre al formato de Meta y vuelve", () => {
    const { components, variables } = armar("Hola {Cliente}, te escribimos de {inmobiliaria} por la visita del {día y hora}. ¿Venís?",
      { ejemplos: { "día y hora": "lunes 10 a las 18" }, botones: ["Sí", "No puedo"] });
    expect(variables).toEqual(["cliente", "inmobiliaria", "día y hora"]);
    expect(components).toEqual([
      { type: "body", text: "Hola {{1}}, te escribimos de {{2}} por la visita del {{3}}. ¿Venís?", example: { body_text: [["María", "Inmo Norte", "lunes 10 a las 18"]] } },
      { type: "buttons", buttons: [{ type: "quick_reply", text: "Sí" }, { type: "quick_reply", text: "No puedo" }] }]);
    expect(leer(components, variables)).toMatchObject({ texto: "Hola {cliente}, te escribimos de {inmobiliaria} por la visita del {día y hora}. ¿Venís?", botones: ["Sí", "No puedo"], editable: true, enviable: true, usosPosibles: [] });
    const p = { id: "1", name: "visita", language: "es_AR", components, variables };
    expect(completar(p, { cliente: "Ana\n  Paz", inmobiliaria: "Inmo Norte", "día y hora": "martes" })).toMatchObject({ texto: "Hola Ana Paz, te escribimos de Inmo Norte por la visita del martes. ¿Venís?",
      template: { elements: [{ name: "visita", language: "es_AR", components: [{ type: "body", parameters: [{ type: "text", text: "Ana Paz" }, { type: "text", text: "Inmo Norte" }, { type: "text", text: "martes" }] }] }] } });
    expect(completar(p, { cliente: "Ana", inmobiliaria: "Inmo Norte" })).toBeNull();
  });
  it("avisa antes lo que Meta rechaza sin leer", () => {
    for (const [texto, error] of [["Hola {{1}}, cómo va todo", /una sola llave/], ["Hola {cliente, cómo va", /sin cerrar/], ["{cliente}, te escribimos por tu consulta", /empiecen o terminen/],
      ["Te escribimos por tu consulta, {cliente}", /empiecen o terminen/], ["Hola {cliente} {inmobiliaria} te escribe hoy por acá", /entre una variable/], ["Hola {cliente} soy {responsable} chau", /tan corto/],
      ["Te esperamos el {fecha} en la oficina de siempre", /ejemplo para «fecha»/]] as const) expect(() => armar(texto), texto).toThrow(error);
    expect(() => armar("Te escribimos por tu consulta", { botones: ["Sí", "Sí"] })).toThrow(/iguales/);
  });
  it("reconoce qué puede hacer con una creada en Meta", () => {
    const cuerpo = { type: "BODY", text: "Hola {{1}}, mirá {{2}} cuando puedas" };
    expect(nombrar([cuerpo])).toEqual(["dato 1", "dato 2"]);
    expect(nombrar([cuerpo], ["cliente", "enlace"])).toEqual(["cliente", "enlace"]);
    expect(leer([{ ...cuerpo, example: { body_text: [["Eva", "https://x.com"]] } }], ["cliente", "enlace"]).ejemplos).toEqual({ cliente: "Eva", enlace: "https://x.com" });
    expect(leer([cuerpo], ["cliente", "enlace"]).usosPosibles).toEqual(["novedades"]);
    expect(leer([{ type: "HEADER", format: "IMAGE" }, cuerpo], ["cliente", "enlace"])).toMatchObject({ enviable: false, editable: false, encabezado: "Imagen" });
    expect(leer([{ type: "BODY", text: "Hola {{nombre}}" }], [])).toMatchObject({ enviable: false, editable: false });
    expect(leer([cuerpo, { type: "BUTTONS", buttons: [{ type: "URL", text: "Ver", url: "https://x.com/{{1}}" }] }], [])).toMatchObject({ enviable: false, editable: false });
  });
});

describe.runIf(DB_AVAILABLE)("Plantillas de WhatsApp", () => {
  const app = buildTestApp(), db = adminDb;
  async function sesion(email: string) {
    const agente = request.agent(app);
    const { body } = await agente.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const pedir = (m: "post" | "put" | "patch" | "delete") => (ruta: string, datos: object = {}) => agente[m]("/v1/" + ruta).set("x-csrf-token", body.csrf_token).send(datos);
    return { get: (ruta: string) => agente.get("/v1/" + ruta), post: pedir("post"), put: pedir("put"), patch: pedir("patch"), del: pedir("delete") };
  }
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a, meta: ReturnType<typeof simularMeta>;
  let adminA: Awaited<ReturnType<typeof sesion>>, vendedorA: typeof adminA, adminB: typeof adminA, cuentaA: string;
  const alta = (nombre: string, texto = "Hola {cliente}, te escribimos de {inmobiliaria}. ¿Seguís buscando propiedad?", extra: object = {}) => ({ nombre, texto, idioma: "es_AR", categoria: "MARKETING", ...extra });
  const una = async (id: string) => (await adminA.get("whatsapp-templates/" + id).expect(200)).body as { plantilla: Record<string, unknown>; historial: { accion: string; detalle: string | null; autor: string | null }[] };
  const aprobar = async (nombre: string) => { meta.resolver("wa-a", nombre, { status: "APPROVED" }); await adminA.get("whatsapp-templates").expect(200); };

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("plantillas-a"); b = await seedTenantWithUsers("plantillas-b");
    await db().tenant.updateMany({ data: { martinaHabilitada: true, agentEnabled: true } });
    adminA = await sesion(a.admin.email); vendedorA = await sesion(a.agente.email); adminB = await sesion(b.admin.email);
    meta = simularMeta();
  });
  afterAll(() => vi.unstubAllGlobals());

  it("sin número conectado explica qué falta y no llama a Meta", async () => {
    expect((await adminA.get("whatsapp-templates").expect(200)).body).toMatchObject({ cuenta: null, data: [] });
    expect((await adminA.post("whatsapp-templates", alta("Retomar")).expect(409)).body.error.message).toContain("Conectá el WhatsApp");
    expect(meta.pedidos).toHaveLength(0);
    for (const [t, id] of [[a, "wa-a"], [b, "wa-b"]] as const) {
      const c = await db().channelAccount.create({ data: { tenantId: t.tenant.id, canal: "whatsapp", zernioProfileId: "p-" + id, zernioAccountId: id, displayPhone: "+54 381 000", conectadaPor: t.admin.id } });
      if (id === "wa-a") cuentaA = c.id;
    }
  });

  it("todo el equipo las crea, y queda quién y qué resolvió Meta", async () => {
    const { id } = (await vendedorA.post("whatsapp-templates", alta("¿Retomás tu Búsqueda?")).expect(201)).body;
    expect(meta.pedidos.at(-1)).toMatchObject({ method: "POST", cuenta: "wa-a", body: { name: "retomas_tu_busqueda", language: "es_AR", category: "MARKETING" } });
    expect((await adminA.post("whatsapp-templates", alta("Retomás tu búsqueda")).expect(409)).body.error.message).toContain("ese nombre");
    expect((await una(id)).plantilla).toMatchObject({ estado: "PENDING", editable: false, en_uso: [], texto: "Hola {cliente}, te escribimos de {inmobiliaria}. ¿Seguís buscando propiedad?" });
    expect((await adminA.patch("whatsapp-templates/" + id, { texto: "Hola, ¿seguís buscando propiedad?" }).expect(409)).body.error.message).toContain("revisando");

    // Meta avisa por webhook; el estado sale de su lista y no del aviso.
    meta.resolver("wa-a", "retomas_tu_busqueda", { status: "REJECTED", rejected_reason: "INVALID_FORMAT" });
    await db().channelWebhookEvent.create({ data: { evento: "whatsapp.template.status_updated", zernioEventId: randomUUID(), payload: { event: "whatsapp.template.status_updated", account: { id: "wa-a", platform: "whatsapp" } } } });
    await processChannelEventsOnce({ bufferMs: 0 });
    expect(await una(id)).toMatchObject({ plantilla: { estado: "REJECTED", motivo: "INVALID_FORMAT", editable: true },
      historial: [{ accion: "estado", detalle: "REJECTED", autor: null }, { accion: "creada", autor: a.agente.nombre }] });
    const avisos = await db().notification.findMany({ where: { href: "/whatsapp/plantillas/" + id } });
    expect(avisos.map((n) => n.userId).sort()).toEqual([a.admin.id, a.agente.id].sort());

    await adminA.patch("whatsapp-templates/" + id, { texto: "Hola {cliente}, ¿seguís buscando propiedad? Escribinos por acá.", botones: ["Sí, sigo", "No, gracias"] }).expect(200);
    expect((await una(id))).toMatchObject({ plantilla: { estado: "PENDING", motivo: null, botones: ["Sí, sigo", "No, gracias"] }, historial: [{ accion: "editada", autor: a.admin.nombre }, {}, {}] });
    // Si el aviso no llega, la revisión periódica la encuentra.
    meta.resolver("wa-a", "retomas_tu_busqueda", { status: "APPROVED" });
    await revisarPlantillas();
    expect((await una(id)).plantilla).toMatchObject({ estado: "APPROVED", variables: [{ nombre: "cliente", automatica: true }], usos_posibles: ["seguimientos"] });
  });

  it("cada inmobiliaria ve y toca solo las suyas", async () => {
    const [{ id }] = (await adminA.get("whatsapp-templates").expect(200)).body.data;
    expect((await adminB.get("whatsapp-templates").expect(200)).body.data).toEqual([]);
    await adminB.get("whatsapp-templates/" + id).expect(404);
    await adminB.patch("whatsapp-templates/" + id, { texto: "Hola, ¿seguís buscando propiedad?" }).expect(404);
    await adminB.del("whatsapp-templates/" + id).expect(404);
    await adminB.put("whatsapp-templates/usos", { seguimientos: { plantilla_id: id, dias: 2 }, novedades: { plantilla_id: null } }).expect(404);
    // La base tampoco lo permite, aunque la API se equivoque.
    await expect(db().tenant.update({ where: { id: b.tenant.id }, data: { followupTemplateId: id } })).rejects.toThrow();
    expect(await runWithContext({ rol: "admin", tenantId: b.tenant.id, userId: b.admin.id }, (tx) => tx.whatsappTemplate.count())).toBe(0);
    expect(await runWithContext({ rol: "admin", tenantId: b.tenant.id, userId: b.admin.id }, (tx) => tx.whatsappTemplateEvent.count())).toBe(0);
    await expect(runWithContext({ rol: "agente", tenantId: b.tenant.id, userId: b.agente.id }, (tx) => tx.whatsappTemplate.create({ data: { tenantId: a.tenant.id, channelAccountId: cuentaA, name: "x", language: "es", category: "UTILITY", status: "APPROVED", components: [], createdById: b.agente.id } }))).rejects.toThrow();
  });

  it("trae las creadas en Meta y muestra lo que respondió al rechazar un cambio", async () => {
    meta.de("wa-a").push({ id: "77", name: "aviso_de_meta", language: "es", category: "UTILITY", status: "APPROVED", components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "Tu visita es el {{1}} a la hora acordada" }] });
    const { data } = (await adminA.get("whatsapp-templates").expect(200)).body;
    const traida = data.find((p: { nombre: string }) => p.nombre === "aviso_de_meta");
    expect(traida).toMatchObject({ texto: "Tu visita es el {dato 1} a la hora acordada", editable: false, enviable: false, usos_posibles: [] });
    expect((await una(traida.id)).historial).toMatchObject([{ accion: "importada", autor: null }]);
    meta.estado.fallar = { status: 400, body: { error: "Message template language is being deleted", code: "platform_api_error" } };
    expect((await adminA.post("whatsapp-templates", alta("Otra más")).expect(409)).body.error.message).toBe("Meta no aceptó el cambio: Message template language is being deleted");
    // Sin respuesta de Meta se muestra lo último que se sabe.
    expect((await adminA.get("whatsapp-templates").expect(200)).body).toMatchObject({ actualizada: false, data: expect.arrayContaining([expect.objectContaining({ nombre: "aviso_de_meta" })]) });
    meta.estado.fallar = null;
    meta.de("wa-a").pop();
    await db().whatsappTemplate.update({ where: { id: traida.id }, data: { updatedAt: new Date(Date.now() - 600_000) } });
    await adminA.get("whatsapp-templates").expect(200);
    await adminA.get("whatsapp-templates/" + traida.id).expect(404);
  });

  it("los envíos automáticos los elige el administrador entre las que sirven", async () => {
    const [seguimiento] = (await adminA.get("whatsapp-templates").expect(200)).body.data;
    const { id: novedad } = (await adminA.post("whatsapp-templates", alta("Propiedad nueva", "Hola {cliente}, entró {propiedad}, que coincide con tu búsqueda. Mirala en {enlace} y contanos.")).expect(201)).body;
    await vendedorA.put("whatsapp-templates/usos", { seguimientos: { plantilla_id: null, dias: 2 }, novedades: { plantilla_id: null } }).expect(403);
    await adminA.put("whatsapp-templates/usos", { seguimientos: { plantilla_id: novedad, dias: 2 }, novedades: { plantilla_id: null } }).expect(409);
    await adminA.put("whatsapp-templates/usos", { seguimientos: { plantilla_id: seguimiento.id, dias: 3 }, novedades: { plantilla_id: novedad } }).expect(200);
    expect((await adminA.get("whatsapp-templates").expect(200)).body.usos).toEqual({ seguimientos: { plantilla_id: seguimiento.id, dias: 3 }, novedades: { plantilla_id: novedad } });
    expect((await adminA.get("whatsapp-templates").expect(200)).body.seguimientos_activos).toBe(true);
    expect((await una(novedad)).historial[0]).toMatchObject({ accion: "en_uso", detalle: "novedades", autor: a.admin.nombre });
    expect((await adminA.del("whatsapp-templates/" + novedad).expect(409)).body.error.message).toContain("envíos automáticos");
    await adminA.put("whatsapp-templates/usos", { seguimientos: { plantilla_id: seguimiento.id, dias: 3 }, novedades: { plantilla_id: null } }).expect(200);
    await vendedorA.del("whatsapp-templates/" + novedad).expect(200);
    expect(meta.de("wa-a").map((t) => t.name)).toEqual(["retomas_tu_busqueda"]);
  });

  async function chat(nombre: string, preguntas: [string, string][], horas: number, extra: object = {}) {
    const lead = await db().lead.create({ data: { tenantId: a.tenant.id, canal: "whatsapp", canalRef: "549381" + nombre.length, nombre, mensaje: "Hola", assignedTo: a.agente.id } });
    const c = await db().conversation.create({ data: { tenantId: a.tenant.id, leadId: lead.id, canal: "whatsapp", canalRef: lead.canalRef!, channelAccountId: cuentaA, providerConversationId: "hilo-" + nombre,
      lastLeadMessageAt: new Date(Date.now() - horas * 3_600_000), ...extra } });
    for (const [rol, contenido] of preguntas) await db().conversationMessage.create({ data: { tenantId: a.tenant.id, conversationId: c.id, rol: rol as "lead", contenido } });
    return c.id;
  }
  const paso = async (id: string) => db().conversation.findUniqueOrThrow({ where: { id }, select: { followupStep: true, followupDueAt: true, lastLeadMessageAt: true, estado: true } });

  it("después de los dos recordatorios del día manda la plantilla y recién al otro día cierra", async () => {
    const id = await chat("Ana Paz", [["lead", "¿Tienen casas en el centro?"], ["agente_ia", "Sí. ¿Hasta cuánto podés gastar?"]], 4, { followupStep: 2, followupDueAt: new Date() });
    const send = vi.fn(async (_: { template?: object; message: string }) => ({ data: { messageId: "wamid." + randomUUID() } }));
    await processFollowupsOnce({ send });
    expect(send.mock.calls[0]![0].template).toBeUndefined();
    let c = await paso(id);
    expect(c.followupStep).toBe(4);
    expect(c.followupDueAt!.getTime() - c.lastLeadMessageAt!.getTime()).toBe(3 * 86_400_000);
    const vence = new Date(c.followupDueAt!.getTime() + 1000);
    await processFollowupsOnce({ send, now: vence });
    expect(send.mock.calls[1]![0]).toMatchObject({ message: "Hola Ana Paz, ¿seguís buscando propiedad? Escribinos por acá.",
      template: { elements: [{ name: "retomas_tu_busqueda", language: "es_AR", components: [{ type: "body", parameters: [{ type: "text", text: "Ana Paz" }] }] }] } });
    expect(await db().conversationMessage.findFirst({ where: { conversationId: id }, orderBy: { id: "desc" } })).toMatchObject({ tipo: "plantilla", rol: "agente_ia", estadoEnvio: "aceptado" });
    c = await paso(id);
    expect([c.followupStep, c.followupDueAt!.getTime()]).toEqual([3, vence.getTime() + 86_400_000]);
    expect((await adminA.get("whatsapp-templates").expect(200)).body.data[0].envios).toEqual({ enviados: 1, entregados: 0, leidos: 0, fallidos: 0 });
    const consumo = await db().$queryRaw<{ cantidad: number }[]>`SELECT cantidad::int FROM consumo_mensual WHERE tenant_id=${a.tenant.id}::uuid AND concepto='seguimiento'`;
    expect(consumo[0]!.cantidad).toBe(2);
  });

  it("50 textos dejan las 50 plantillas disponibles y la 51 queda bloqueada", async () => {
    const tenantId = a.tenant.id;
    const limites = (n: number | null) => db().tenant.update({ where: { id: tenantId },
      data: { limites: { seguimientos: 50, seguimientos_plantilla: n } } });
    // Esta suite comparte la cuenta con el recorrido anterior.
    await db().consumoMensual.deleteMany({ where: { tenantId, concepto: "seguimiento" } });
    await limites(50);
    const origen = await chat("Sandra", [], 8);
    await db().conversationMessage.createMany({ data: Array.from({ length: 50 }, () => ({
      tenantId, conversationId: origen, rol: "agente_ia" as const, tipo: "texto" as const, contenido: "Hola", meta: { automatic_followup: true }
    })) });
    expect(await cupoRestante(tenantId,"seguimientos")).toBe(0);
    expect(await cupoRestante(tenantId,"seguimientos_plantilla")).toBe(50);
    const pregunta: [string,string][] = [["lead","Busco una casa"],["agente_ia","¿Hasta cuánto podés gastar?"]];
    const primero = await chat("Clara", pregunta, 4, { followupStep: 1, followupDueAt: new Date() });
    let i = 0;
    const send = vi.fn(async () => ({ id: "retoma-" + ++i }));
    await processFollowupsOnce({ send });
    expect((await paso(primero)).followupStep).toBe(4);
    for (let n = 0; n < 51; n++) await chat("Ana " + n, pregunta, 80, { followupStep: 4, followupDueAt: new Date() });
    await processFollowupsOnce({ send });
    expect(send).toHaveBeenCalledTimes(50);
    expect(await cupoRestante(tenantId, "seguimientos_plantilla")).toBe(0);
    expect((await adminA.get("cuenta").expect(200)).body.uso.seguimientos_plantilla).toBe(50);
    await limites(null);
    expect(await cupoRestante(tenantId, "seguimientos_plantilla")).toBe(Infinity);
    await limites(0);
    expect(await cupoRestante(tenantId, "seguimientos_plantilla")).toBeLessThanOrEqual(0);
    await db().tenant.update({ where: { id: tenantId }, data: { limites: {} } });
  }, 30000);

  it("sin nombre, sin plantilla aprobada o sin cupo no manda nada raro", async () => {
    const pregunta: [string, string][] = [["lead", "¿Tienen casas en el centro?"], ["agente_ia", "Sí. ¿Hasta cuánto podés gastar?"]];
    const send = vi.fn(async () => ({ id: "x" }));
    const sinNombre = await chat("Contacto de WhatsApp", pregunta, 80, { followupStep: 4, followupDueAt: new Date() });
    await processFollowupsOnce({ send });
    expect((await paso(sinNombre)).followupStep).toBe(3);
    // Una API caída más de un día no manda el recordatorio vencido: pasa a la plantilla.
    const atrasada = await chat("Eva", pregunta, 30, { followupStep: 1, followupDueAt: new Date() });
    await processFollowupsOnce({ send });
    expect((await paso(atrasada)).followupStep).toBe(4);
    await db().whatsappTemplate.updateMany({ data: { status: "PAUSED" } });
    await db().conversation.update({ where: { id: atrasada }, data: { followupDueAt: new Date() } });
    await processFollowupsOnce({ send });
    expect((await paso(atrasada)).followupStep).toBe(3);
    await db().whatsappTemplate.updateMany({ data: { status: "APPROVED" } });
    await db().tenant.update({ where: { id: a.tenant.id }, data: { limites: { seguimientos: 2 } } });
    const sinCupo = await chat("Leo", pregunta, 80, { followupStep: 4, followupDueAt: new Date() });
    await processFollowupsOnce({ send });
    expect((await paso(sinCupo)).followupStep).toBe(3);
    // Quien se despidió no recibe la plantilla.
    const despedida = await chat("Sol", [...pregunta, ["lead", "ya conseguí, gracias"]], 80, { followupStep: 4, followupDueAt: new Date() });
    await processFollowupsOnce({ send });
    expect((await paso(despedida)).followupStep).toBe(0);
    expect(send).not.toHaveBeenCalled();
    await db().tenant.update({ where: { id: a.tenant.id }, data: { limites: {} } });
  });

  it("en un chat de más de 24 horas el vendedor solo puede mandar una plantilla", async () => {
    const id = await chat("Julia", [["lead", "Quiero ver el departamento"]], 30, { estado: "humano", vendedorId: a.agente.id });
    const lead = (await db().conversation.findUniqueOrThrow({ where: { id } })).leadId;
    const { conversacion } = (await vendedorA.get(`leads/${lead}/hilo`).expect(200)).body;
    expect(conversacion).toMatchObject({ ventana_abierta: false, salida_activa: true });
    const envio = { operacion_id: randomUUID(), asignacion_id: null };
    expect((await vendedorA.post(`conversations/${id}/messages`, { ...envio, contenido: "Hola" }).expect(409)).body.error.message).toContain("24 horas");
    await adminA.post("whatsapp-templates", alta("Confirmar visita", "Hola {cliente}, soy {responsable}. Te espero el {día y hora} para la visita.", { categoria: "UTILITY", ejemplos: { "día y hora": "lunes a las 18" } })).expect(201);
    await aprobar("confirmar_visita");
    const { data } = (await vendedorA.get(`conversations/${id}/templates`).expect(200)).body;
    const p = data.find((x: { nombre: string }) => x.nombre === "confirmar_visita");
    expect(p.valores).toEqual([{ nombre: "cliente", valor: "Julia" }, { nombre: "responsable", valor: a.agente.nombre }, { nombre: "día y hora", valor: "" }]);
    await vendedorA.post(`conversations/${id}/templates`, { ...envio, plantilla_id: p.id }).expect(409);
    const cuerpo = { ...envio, plantilla_id: p.id, valores: { "día y hora": "martes a las 10" } };
    await vendedorA.post(`conversations/${id}/templates`, cuerpo).expect(202);
    await vendedorA.post(`conversations/${id}/templates`, cuerpo).expect(202);
    for (const otro of [adminB]) await otro.get(`conversations/${id}/templates`).expect(404);
    expect(await despacharRespuesta()).toBe(true);
    expect(await despacharRespuesta()).toBe(false);
    expect(meta.pedidos.at(-1)).toMatchObject({ method: "POST", path: "/inbox/conversations/hilo-Julia/messages", cuenta: "wa-a", body: { template: { elements: [{ name: "confirmar_visita" }] } } });
    expect(meta.pedidos.at(-1)!.body).not.toHaveProperty("message");
    expect(await db().conversationMessage.findFirst({ where: { conversationId: id }, orderBy: { id: "desc" } })).toMatchObject({ rol: "vendedor", tipo: "plantilla", autorPanelId: a.agente.id,
      contenido: `Hola Julia, soy ${a.agente.nombre}. Te espero el martes a las 10 para la visita.`, estadoEnvio: "aceptado" });

    // La respuesta con un botón llega sin texto y vuelve a abrir el chat.
    await db().channelWebhookEvent.create({ data: { evento: "message.received", zernioEventId: randomUUID(), payload: { event: "message.received", account: { id: "wa-a", platform: "whatsapp" },
      message: { id: "boton-1", platformMessageId: "boton-1", conversationId: "hilo-Julia", text: null, sender: { id: "5493815" } }, metadata: { buttonPayload: "Confirmo" } } } });
    await ingresarPendientes();
    expect(await db().conversationMessage.findFirst({ where: { conversationId: id }, orderBy: { id: "desc" } })).toMatchObject({ rol: "lead", contenido: "Confirmo" });
    expect((await vendedorA.get(`leads/${lead}/hilo`).expect(200)).body.conversacion.ventana_abierta).toBe(true);
  });
});
