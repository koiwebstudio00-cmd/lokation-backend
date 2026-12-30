import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { processFollowupsOnce } from "../src/modules/agent/followup.worker.js";
import { preguntaPendiente } from "../src/modules/agent/seguimiento-criterio.js";
import { buscarPropiedades, buscarSimilares, contextoDelModelo, derivar, identificarPropiedad, registrarMensajes, verPropiedad } from "../src/modules/agent/service.js";
import { anuncioDe } from "../src/modules/integrations/adjuntos.js";
import { ingresarPendientes, processChannelEventsOnce } from "../src/modules/integrations/zernioWebhook.worker.js";
import { runWithContext } from "../src/lib/prisma.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe("Cuándo insistir con un lead que no contesta", () => {
  const m = (rol: string, contenido: string, extra = {}) => ({ conversationId: "c", rol, contenido, ...extra });
  const insiste = (...mensajes: ReturnType<typeof m>[]) => preguntaPendiente(mensajes, "c");

  it("retoma una pregunta concreta sin responder", () => {
    expect(insiste(m("lead", "¿Tienen casas en el centro?"), m("agente_ia", "Sí. ¿Hasta cuánto podés gastar?"))).toBe(true);
    expect(insiste(m("lead", "Busco casa"), m("agente_ia", "¿Qué zona?"), m("agente_ia", "¿Seguís ahí?", { meta: { automatic_followup: true } }))).toBe(true);
  });
  it("no insiste si no quedó nada pendiente, si se despidió o si pidió que no le escriban", () => {
    expect(insiste(m("lead", "¿Cuánto sale?"), m("agente_ia", "USD 90.000."))).toBe(false);
    expect(insiste(m("lead", "Lo voy a pensar"), m("agente_ia", "Dale. ¿Qué zona preferís?"))).toBe(false);
    expect(insiste(m("lead", "Hola"), m("agente_ia", "¿Qué tipo de propiedad buscás?"))).toBe(false);
    const baja = [m("lead", "No me escriban más"), m("agente_ia", "Listo."), m("lead", "¿Tienen casas?"), m("agente_ia", "¿Qué zona?")];
    expect(insiste(...baja)).toBe(false);
    expect(insiste(...baja.slice(0, 2), m("lead", "Pueden volver a escribirme, busco casa"), m("agente_ia", "¿Qué zona?"))).toBe(true);
    expect(insiste(m("lead", "¿Tienen casas?"), m("agente_ia", "¿Qué zona?"), m("vendedor", "Hola, soy Juan"))).toBe(false);
  });
});

describe.runIf(DB_AVAILABLE)("Martina atiende leads", () => {
  const db = adminDb;
  const hora = 3_600_000;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;

  const propiedad = (t: typeof a, slug: string, datos: object = {}) => db().property.create({ data: { tenantId: t.tenant.id, userId: t.admin.id,
    titulo: `Casa ${slug}`, direccion: `Los Ceibos ${slug.replace(/\D/g, "") || 1}`, ciudad: "Villa Real", zona: "Centro", tipo: "casa",
    operacion: "venta", precio: 100000, moneda: "USD", dormitorios: 3, slug, ...datos } });
  /** Entra por la cola del canal, como un mensaje real de WhatsApp. */
  async function entra(t: typeof a, texto: string | undefined, extra: { hilo?: string; metadata?: object; attachments?: object[] } = {}) {
    const cuenta = "cuenta-" + t.tenant.id, hilo = extra.hilo ?? randomUUID(), id = "wamid." + randomUUID();
    if (!await db().channelAccount.count({ where: { tenantId: t.tenant.id } })) await db().channelAccount.create({ data: { tenantId: t.tenant.id,
      canal: "whatsapp", zernioProfileId: "perfil", zernioAccountId: cuenta, conectadaPor: t.admin.id } });
    await db().channelWebhookEvent.create({ data: { evento: "message.received", zernioEventId: randomUUID(), payload: { event: "message.received",
      account: { id: cuenta, platform: "whatsapp" }, metadata: extra.metadata, message: { platformMessageId: id, text: texto, conversationId: hilo,
        sender: { id: "5493815551234" }, attachments: extra.attachments ?? [] } } } });
    await ingresarPendientes();
    return { id, hilo, chat: await db().conversation.findFirstOrThrow({ where: { providerConversationId: hilo } }) };
  }
  const leadDe = (id: string) => db().lead.findUniqueOrThrow({ where: { id } });
  const chatDe = (id: string) => db().conversation.findUniqueOrThrow({ where: { id } });

  beforeEach(async () => {
    await truncateAll();
    [a, b] = await Promise.all([seedTenantWithUsers("ventas-a"), seedTenantWithUsers("ventas-b")]);
    await db().tenant.updateMany({ data: { martinaHabilitada: true, agentEnabled: true, followupEnabled: true, configSitio: { url_publica: "https://demo.test" } } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("busca parecidas dentro de la inmobiliaria, del tope y de lo compatible, y cuenta en qué cambian", async () => {
    const vista = await propiedad(a, "casa-1");
    await propiedad(a, "casa-2", { precio: 110000 });
    await propiedad(a, "duplex-3", { tipo: "duplex", zona: "Norte", dormitorios: 2, precio: 90000 });
    await propiedad(a, "casa-4", { precio: 200000 });
    await propiedad(a, "casa-5", { moneda: "ARS" });
    await propiedad(a, "casa-6", { estado: "vendida" });
    await propiedad(a, "local-7", { tipo: "local_comercial" });
    await propiedad(b, "casa-ajena");

    const todas = await buscarSimilares(a.tenant.id, "casa-1", { limit: 5 });
    expect(todas.data.map(p => p.slug)).toEqual(["casa-2", "duplex-3"]);
    expect(todas.data[0]!.diferencias).toEqual(["USD 10.000 más cara"]);
    expect(todas.data[1]!.diferencias).toEqual(["es duplex", "1 dormitorio menos", "queda en Norte", "USD 10.000 más barata"]);
    expect((await buscarSimilares(a.tenant.id, vista.id, { precioMax: 95000, limit: 5 })).data.map(p => p.slug)).toEqual(["duplex-3"]);
    expect((await buscarSimilares(a.tenant.id, "casa-1", { excluirSlugs: ["casa-2"], limit: 5 })).data.map(p => p.slug)).toEqual(["duplex-3"]);
    await expect(buscarSimilares(a.tenant.id, "casa-ajena", { limit: 5 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("de una que ya no se ofrece cuenta solo el estado, y desde ahí ofrece parecidas", async () => {
    const vendida = await propiedad(a, "casa-1", { estado: "vendida", precio: 123456 });
    await propiedad(a, "casa-2");
    await propiedad(a, "casa-3", { estado: "pausado" });
    const estado = { id: vendida.id, titulo: "Casa casa-1", estado: "vendida", disponible: false };
    expect((await verPropiedad(a.tenant.id, "casa-1")).property).toEqual(estado);
    expect(await identificarPropiedad(a.tenant.id, "Los Ceibos 1", true)).toMatchObject({ resultado: "identificada", propiedad: estado });
    const parecidas = await buscarSimilares(a.tenant.id, "casa-1", { limit: 5 });
    expect(parecidas.data.map(p => p.slug)).toEqual(["casa-2"]);
    expect(parecidas.meta.referencia).toEqual(estado);
    expect(JSON.stringify(parecidas)).not.toMatch(/123456|23\.456/);
    await expect(verPropiedad(a.tenant.id, "casa-3")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(verPropiedad(b.tenant.id, "casa-1")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("una dirección con altura no se reemplaza por un título ni por otra altura", async () => {
    await propiedad(a, "casa-1", { titulo: "Casa a metros de El Tala 865", direccion: "Los Ceibos 1324" });
    expect((await identificarPropiedad(a.tenant.id, "El Tala 865", true)).resultado).toBe("no_identificada");
    expect((await identificarPropiedad(a.tenant.id, "Los Ceibos 1326", true)).resultado).toBe("no_identificada");
    expect((await identificarPropiedad(a.tenant.id, "Los Ceibos 1324", true)).resultado).toBe("identificada");
  });

  it("ordena por lo que más encaja, encuentra monoambientes y propone más dormitorios cerca del tope", async () => {
    await propiedad(a, "depto-1", { tipo: "departamento", dormitorios: 2, precio: 40000, destacada: false });
    await propiedad(a, "depto-2", { tipo: "departamento", dormitorios: 2, precio: 85000 });
    await propiedad(a, "depto-3", { tipo: "departamento", dormitorios: 3, precio: 105000 });
    await propiedad(a, "depto-4", { tipo: "departamento", dormitorios: 3, precio: 120000 });
    await propiedad(a, "depto-5", { tipo: "departamento", dormitorios: 0, precio: 30000 });
    const r = await buscarPropiedades(a.tenant.id, { operacion: "venta", tipo: "departamento", dormitorios: 2, dormitoriosMax: 2, precioMax: 100000, moneda: "USD", page: 1, limit: 5 });
    expect(r.data.map(p => p.slug)).toEqual(["depto-2", "depto-1"]);
    expect(r.alternativas_mas_dormitorios.map(p => [p.slug, p.diferencias])).toEqual([["depto-3", ["1 dormitorio más", "USD 5.000 arriba del presupuesto"]]]);
    const mono = await buscarPropiedades(a.tenant.id, { operacion: "venta", tipo: "monoambiente", page: 1, limit: 5 });
    expect(mono.data.map(p => p.slug)).toEqual(["depto-5"]);
    expect(mono.alternativas_mas_dormitorios).toEqual([]);
  });

  it("el contexto trae el aviso, el mensaje citado, lo que corrigió el equipo y el nombre de la inmobiliaria", async () => {
    const referral = { headline: "Casa en venta", body: "Los Ceibos 1324", ctwa_clid: "atribucion-de-meta" };
    const { chat, hilo } = await entra(a, "Me interesa", { metadata: { referral } });
    await db().conversationMessage.create({ data: { tenantId: a.tenant.id, conversationId: chat.id, rol: "agente_ia", contenido: "Tengo dos opciones", providerMessageId: "wamid.oferta" } });
    await entra(a, "Esa", { hilo, metadata: { quotedMessageId: "wamid.oferta" } });
    await entra(a, "¿Y esta?", { hilo, metadata: { quotedMessageId: "wamid.desconocido" } });
    const contexto = await contextoDelModelo(a.tenant.id, chat.id, 20);
    expect(contexto.inmobiliaria.nombre).toBe(a.tenant.nombre);
    expect(contexto.campos_corregidos).toEqual([]);
    expect(contexto.mensajes).toMatchObject([{ anuncio: { headline: "Casa en venta", body: "Los Ceibos 1324" } }, { rol: "agente_ia" },
      { cita: { rol: "agente_ia", extracto: "Tengo dos opciones" } }, { cita: { desconocida: true } }]);
    expect(JSON.stringify(await db().conversationMessage.findMany({ select: { meta: true } }))).not.toContain("atribucion-de-meta");
    expect(anuncioDe({ source_url: "https://fb.me/x" })).toBeNull();
  });

  /** Lead, pregunta de Martina y los dos recordatorios sin respuesta. */
  async function silencio(pedido = "¿Tienen casas en el centro?") {
    const { chat, hilo } = await entra(a, pedido);
    await registrarMensajes(a.tenant.id, chat.id, [{ rol: "agente_ia", contenido: "Sí. ¿Hasta cuánto podés gastar?" }]);
    const enviados: string[] = [];
    const send = async (m: { message: string }) => { enviados.push(m.message); return { id: "seg-" + enviados.length }; };
    for (const h of [2.1, 4.2, 6.3]) await processFollowupsOnce({ now: new Date(Date.now() + h * hora), send });
    return { chat, hilo, enviados };
  }

  it("quien no contesta queda en Dormida y, si vuelve a escribir, lo retoma Martina", async () => {
    const { chat, hilo, enviados } = await silencio();
    expect(enviados).toHaveLength(2);
    expect(await leadDe(chat.leadId)).toMatchObject({ etapa: "dormida", estado: "en_contacto", clasificacion: "fantasma", assignedTo: a.agente.id });
    expect(await chatDe(chat.id)).toMatchObject({ estado: "esperando_humano", vendedorId: a.agente.id });

    await entra(a, "Perdón, recién veo el mensaje", { hilo });
    expect(await leadDe(chat.leadId)).toMatchObject({ etapa: "con_agente", estado: "nueva", clasificacion: null, assignedTo: a.agente.id });
    expect(await chatDe(chat.id)).toMatchObject({ estado: "bot", vendedorId: null, followupStep: 0 });
    expect((await db().handoff.findMany()).map(h => h.resultado)).toEqual(["rechazado"]);

    // Al derivarlo de nuevo, lo recibe quien ya lo tenía aunque le toque a otro.
    await db().user.create({ data: { tenantId: a.tenant.id, nombre: "Otro", email: "otro-ventas@test.com", passwordHash: "x", rol: "agente", estado: "activo" } });
    const pase = await derivar(a.tenant.id, chat.id, { motivo: "visita" });
    expect(pase.vendedor?.id).toBe(a.agente.id);
    expect((await leadDe(chat.leadId)).etapa).toBe("para_contactar");
  });

  it("si una persona ya tomó el chat, Martina no se mete aunque estuviera dormido", async () => {
    const { chat, hilo } = await silencio();
    await db().conversation.update({ where: { id: chat.id }, data: { estado: "humano" } });
    await db().handoff.updateMany({ data: { resultado: "tomado", tomadoAt: new Date() } });
    await entra(a, "Hola de nuevo", { hilo });
    expect(await chatDe(chat.id)).toMatchObject({ estado: "humano", vendedorId: a.agente.id });
  });

  it("a quien ya contó qué busca le manda un solo recordatorio y no lo marca como fantasma", async () => {
    const { chat } = await entra(a, "¿Tienen casas en el centro para comprar?");
    const mensaje = await db().conversationMessage.findFirstOrThrow({ where: { conversationId: chat.id } });
    for (const [campo, valor] of [["operacion", "comprar"], ["tipo_propiedad", ["casa"]], ["zonas", ["Centro"]]] as const)
      await db().leadFichaCambio.create({ data: { tenantId: a.tenant.id, leadId: chat.leadId, mensajeId: mensaje.id, campo, cita: "casas", valor: valor as string } });
    await registrarMensajes(a.tenant.id, chat.id, [{ rol: "agente_ia", contenido: "Sí. ¿Hasta cuánto podés gastar?" }]);
    const send = vi.fn(async () => ({ id: "seg" }));
    for (const h of [2.1, 4.2, 6.3]) await processFollowupsOnce({ now: new Date(Date.now() + h * hora), send });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await leadDe(chat.leadId)).clasificacion).not.toBe("fantasma");
    expect((await chatDe(chat.id)).estado).toBe("bot");
  });

  it("Martina ve los requisitos de cada propiedad y nunca el detalle interno de la garantía", async () => {
    const p = await propiedad(a, "casa-1", { operacion: "alquiler", moneda: "ARS", precio: 500000, garantia: "especial", deposito: "otro", depositoDetalle: "Dos meses en cuotas",
      puntoReferencia: "Barrio Los Tilos", comodidades: ["Balcón"], disponibilidad: "inmediata" });
    await db().$executeRaw`INSERT INTO property_datos_internos(property_id, tenant_id, garantia_detalle) VALUES (${p.id}::uuid, ${a.tenant.id}::uuid, 'Título en la capital')`;
    const { property } = await verPropiedad(a.tenant.id, "casa-1");
    expect(property).toMatchObject({ garantia: "especial", deposito: "otro", deposito_detalle: "Dos meses en cuotas", comodidades: ["Balcón"], disponibilidad: "inmediata" });
    expect(JSON.stringify(property)).not.toContain("Título en la capital");
    const porBarrio = () => buscarPropiedades(a.tenant.id, { operacion: "alquiler", zonas: ["Los Tilos"], page: 1, limit: 5 });
    expect((await porBarrio()).data.map(x => x.slug)).toEqual(["casa-1"]);
    await db().property.update({ where: { id: p.id }, data: { webLocation: "aproximada" } });
    expect((await porBarrio()).data).toEqual([]);
  });

  describe("audios, imágenes y archivos", () => {
    const zip = (archivos: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(archivos).map(([n, t]) => [n, strToU8(t)]))));
    const OGG = Buffer.from("OggS-contenido"), JPG = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.alloc(20)]), PDF = Buffer.from("%PDF-1.7 contenido");
    const DOCX = zip({ "word/document.xml": "<w:p><w:t>¿Aceptan mascotas?</w:t></w:p><w:p><w:t>Busco casa &amp; patio</w:t></w:p>" });
    const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom"), Buffer.alloc(20)]);
    const adjunto = (type: string, extra = {}) => ({ type, url: "https://media.zernio.com/" + type, ...extra });
    const pasada = () => processChannelEventsOnce({ ahora: new Date(Date.now() + 60_000) });
    let bajadas: { datos: Buffer; mime: string } | null;
    let leer: (mime: string, cuerpo: Buffer) => string | null;
    let pedidos: { url: string; clave: string | null; mime: string | null; cuerpo: unknown }[];
    let clave: string | undefined, carpeta = "";

    beforeEach(async () => {
      clave = config.ZERNIO_API_KEY;
      carpeta = config.LOCAL_STORAGE_DIR;
      Object.assign(config, { ZERNIO_API_KEY: "clave-de-prueba", LOCAL_STORAGE_DIR: await mkdtemp(path.join(tmpdir(), "chat-")) });
      pedidos = [];
      bajadas = { datos: OGG, mime: "audio/ogg" };
      leer = (mime) => mime.startsWith("audio/") ? "[Audio] Busco una casa con patio" : "[Archivo, sin verificar] Documento.";
      vi.stubGlobal("fetch", async (url: URL | string, o: RequestInit = {}) => {
        const h = new Headers(o.headers);
        pedidos.push({ url: String(url), clave: h.get("authorization"), mime: h.get("content-type"), cuerpo: o.body });
        if (String(url).startsWith("https://media.")) return bajadas ? new Response(new Uint8Array(bajadas.datos), { headers: { "content-type": bajadas.mime } }) : new Response(null, { status: 404 });
        if (String(url).endsWith("/adjunto")) return Response.json({ texto: leer(h.get("content-type")!, Buffer.from(o.body as Uint8Array)) });
        return Response.json({ id: "enviado-" + randomUUID(), status: "sent" });
      });
    });
    afterEach(async () => {
      await rm(config.LOCAL_STORAGE_DIR, { recursive: true, force: true });
      Object.assign(config, { ZERNIO_API_KEY: clave, LOCAL_STORAGE_DIR: carpeta });
    });
    const mensajeDe = (chat: string) => db().conversationMessage.findFirstOrThrow({ where: { conversationId: chat, rol: "lead" } });
    const archivos = () => db().$queryRaw<{ id: string; kind: string; mime: string; name: string; size: number; storage_key: string }[]>`
      SELECT * FROM conversation_files ORDER BY created_at, orden`;
    const enDisco = async (key: string) => readFile(path.join(config.LOCAL_STORAGE_DIR, "private", key));
    const turnoEnviado = () => { const t = pedidos.find(p => p.url.endsWith("/turn")); return t && JSON.parse(String(t.cuerpo)).data[0].message; };

    it("guarda el audio y su transcripción, y Martina lo contesta como texto", async () => {
      const { chat, id } = await entra(a, undefined, { attachments: [adjunto("audio")] });
      await pasada();
      expect(pedidos.map(p => [new URL(p.url).pathname, p.clave])).toEqual([["/audio", "Bearer clave-de-prueba"], ["/adjunto", null], ["/turn", null]]);
      expect(turnoEnviado()).toMatchObject({ platformMessageId: id, text: "[Audio] Busco una casa con patio", attachments: [] });
      expect(await mensajeDe(chat.id)).toMatchObject({ contenido: "[Audio] Busco una casa con patio", tipo: "audio" });
      const [archivo] = await archivos();
      expect(archivo).toMatchObject({ kind: "audio", mime: "audio/ogg", name: "Audio.ogg", size: OGG.length });
      expect(await enDisco(archivo!.storage_key)).toEqual(OGG);
      expect(await chatDe(chat.id)).toMatchObject({ estado: "bot" });
    });

    it("lee fotos, PDF y Word, y conserva el texto que los acompaña", async () => {
      const vistos: [string, string][] = [];
      leer = (mime, cuerpo) => { vistos.push([mime, mime === "text/plain" ? cuerpo.toString() : ""]); return "[Leído] " + mime; };
      for (const [archivo, tipo, nombre] of [[{ datos: JPG, mime: "image/jpeg" }, "image", undefined], [{ datos: PDF, mime: "application/pdf" }, "document", "recibo.pdf"],
        [{ datos: DOCX, mime: "application/octet-stream" }, "document", "consulta.docx"]] as const) {
        bajadas = archivo;
        const { chat } = await entra(a, "Te paso esto", { attachments: [adjunto(tipo, { filename: nombre })] });
        await pasada();
        expect((await mensajeDe(chat.id)).contenido).toMatch(/^Te paso esto\n\[Leído\]/);
      }
      expect(vistos).toEqual([["image/jpeg", ""], ["application/pdf", ""], ["text/plain", "¿Aceptan mascotas?\nBusco casa & patio"]]);
      expect((await archivos()).map(f => [f.kind, f.name])).toEqual([["imagen", "Imagen.jpg"], ["documento", "recibo.pdf"], ["documento", "consulta.docx"]]);
    });

    it("lo que no se puede leer queda guardado y Martina sigue la charla", async () => {
      leer = () => null;
      for (const [datos, tipo, esperado] of [[MP4, "video", "[Video, sin leer]"], [OGG, "audio", "[Audio, sin leer]"], [PDF, "document", "[Archivo «plano.pdf», sin leer]"]] as const) {
        bajadas = { datos, mime: "" };
        pedidos = [];
        const { chat } = await entra(a, undefined, { attachments: [adjunto(tipo, tipo === "document" ? { filename: "plano.pdf" } : {})] });
        await pasada();
        expect(turnoEnviado()?.text).toBe(esperado);
        expect((await chatDe(chat.id)).estado).toBe("bot");
      }
      expect(await archivos()).toHaveLength(3);
    });

    it("si no se puede bajar o el formato no se admite, lo atiende una persona", async () => {
      for (const [bajada, archivo] of [[null, adjunto("image")], [{ datos: JPG, mime: "image/jpeg" }, { type: "image", url: "https://media.otro-sitio.com/x" }],
        [{ datos: Buffer.from("MZ programa ejecutable"), mime: "application/pdf" }, adjunto("document")], [{ datos: zip({ "virus.js": "x" }), mime: "application/zip" }, adjunto("document")]] as const) {
        bajadas = bajada as typeof bajadas;
        pedidos = [];
        const { chat } = await entra(a, undefined, { attachments: [archivo] });
        await pasada();
        expect((await chatDe(chat.id)).estado).toBe("esperando_humano");
        expect(turnoEnviado()).toBeUndefined();
        expect(pedidos.filter(p => p.clave && !new URL(p.url).hostname.endsWith("zernio.com"))).toEqual([]);
      }
      expect(await archivos()).toEqual([]);
    });

    it("con el chat a cargo de una persona guarda el archivo, sin leerlo ni contestar", async () => {
      const { chat, hilo } = await entra(a, "Hola");
      await db().conversation.update({ where: { id: chat.id }, data: { estado: "humano", vendedorId: a.agente.id } });
      await entra(a, undefined, { hilo, attachments: [adjunto("audio")] });
      await pasada(); await pasada();
      expect(await archivos()).toHaveLength(1);
      expect(pedidos.map(p => new URL(p.url).pathname)).toEqual(["/audio"]);
    });

    it("el archivo lo abre quien ve el chat, y se borra con la consulta", async () => {
      const app = buildTestApp();
      const sesion = async (email: string) => { const s = request.agent(app); const { body } = await s.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200); return { s, csrf: body.csrf_token as string }; };
      const { chat } = await entra(a, undefined, { attachments: [adjunto("audio")] });
      await pasada();
      const [archivo] = await archivos();
      const ruta = `/v1/conversations/archivos/${archivo!.id}`;
      const admin = await sesion(a.admin.email);
      const { body } = await admin.s.get(ruta + "/ticket").expect(200);
      const ticket = new URL(body.url);
      // Sin sesión: la dirección ya está autorizada. Admite saltos dentro del audio.
      const bajada = await request(app).get(ticket.pathname + ticket.search).set("Range", "bytes=0-3").expect(206);
      expect(bajada.headers).toMatchObject({ "content-type": "audio/ogg", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "cross-origin" });
      expect(bajada.headers["content-disposition"]).toMatch(/^inline/);
      const { body: hilo } = await admin.s.get(`/v1/leads/${chat.leadId}/hilo`).expect(200);
      expect(hilo.data.find((e: { datos: { archivos?: unknown } }) => e.datos.archivos).datos.archivos).toEqual([{ id: archivo!.id, nombre: "Audio.ogg", mime: "audio/ogg", size: OGG.length }]);

      await request(app).get(ruta + "/ticket").expect(401);
      for (const email of [b.admin.email, a.agente.email]) await (await sesion(email)).s.get(ruta + "/ticket").expect(404);

      await admin.s.delete(`/v1/leads/${chat.leadId}`).set("x-csrf-token", admin.csrf).expect(204);
      expect(await archivos()).toEqual([]);
      await expect(enDisco(archivo!.storage_key)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("solo la cola del canal completa un adjunto, una única vez y en su inmobiliaria", async () => {
      const { chat } = await entra(a, undefined, { attachments: [adjunto("audio")] });
      const { id } = await mensajeDe(chat.id);
      const guardar = async (rol: "worker" | "agent" | "admin", tenantId: string, texto: string) =>
        (await runWithContext({ rol, tenantId, userId: a.admin.id }, tx => tx.$queryRaw<{ ok: boolean }[]>`SELECT martina_guardar_lectura(${id}, ${texto}) AS ok`))[0]!.ok;
      expect(await guardar("agent", a.tenant.id, "x")).toBe(false);
      expect(await guardar("admin", a.tenant.id, "x")).toBe(false);
      expect(await guardar("worker", b.tenant.id, "x")).toBe(false);
      expect(await guardar("worker", a.tenant.id, "[Audio] Hola")).toBe(true);
      expect(await guardar("worker", a.tenant.id, "[Audio] Otra cosa")).toBe(false);
      expect((await mensajeDe(chat.id)).contenido).toBe("[Audio] Hola");
      const insertar = (rol: "admin" | "worker", tenantId: string) => runWithContext({ rol, tenantId, userId: a.admin.id }, tx => tx.$executeRaw`
        INSERT INTO conversation_files(id,tenant_id,conversation_id,message_id,orden,kind,mime,size,name,storage_key)
        VALUES (gen_random_uuid(),${tenantId}::uuid,${chat.id}::uuid,${id},0,'audio','audio/ogg',1,'x',${randomUUID()})`);
      await expect(insertar("admin", a.tenant.id)).rejects.toThrow();
      await expect(insertar("worker", b.tenant.id)).rejects.toThrow();
    });
  });
});
