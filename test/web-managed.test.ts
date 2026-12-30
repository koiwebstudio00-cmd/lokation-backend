import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import sharp from "sharp";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";
import { config } from "../src/config.js";
import { dispatchAgentMessage } from "../src/modules/agent/dispatch.service.js";
import { countEvent } from "../src/modules/public-site/metrics.js";
import { processChannelEventsOnce } from "../src/modules/integrations/zernioWebhook.worker.js";
import {
  buscarPropiedades,
  identificarPropiedad,
  contextoDelModelo,
  derivar
} from "../src/modules/agent/service.js";
import { siteConfig } from "../src/modules/public-site/versions.js";

describe.runIf(DB_AVAILABLE)("Sitios publicados · ciclo comercial", () => {
  const app = buildTestApp(),
    site = "/v1/public/sites/web-a",
    editor = "/v1/tenants/current/site",
    leads = "/v1/public/web-a/leads";
  type Fixture = Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let a: Fixture, b: Fixture, admin: Awaited<ReturnType<typeof login>>;
  const brand = siteConfig.parse({
    nombre: "Mirador",
    descripcion: "Alternativas de vivienda en Tucumán para familias.",
    mapas: true,
    martina: true
  });
  const contact = brand.inicio.find((s) => s.clave === "contacto")!;
  contact.sucursales.push({
    clave: "centro",
    nombre: "Centro",
    direccion: "Plaza principal",
    horarios: "",
    principal: true,
    zona: "",
    whatsapp: "",
    telefono: "",
    email: "",
    enlace: ""
  });
  async function login(email: string) {
    const client = request.agent(app);
    const { body } = await client.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return {
      get: (path: string) => client.get(path),
      post: (path: string, data: object) => client.post(path).set("x-csrf-token", body.csrf_token).send(data),
      put: (data: object) => client.put(editor).set("x-csrf-token", body.csrf_token).send(data)
    };
  }
  const property = () => ({
    tenantId: a.tenant.id,
    userId: a.agente.id,
    slug: "p04",
    titulo: "Casa secreta 459",
    ciudad: "Ciudad privada",
    zona: "Barrio privado",
    tipo: "casa" as const,
    operacion: "alquiler" as const,
    precio: 340000,
    estado: "disponible" as const,
    mascotas: "se_permiten" as const,
    expensas: "$32000",
    direccion: "Calle secreta 459",
    descripcion: "Calle secreta 459",
    lat: -26.785,
    lng: -65.112,
    notas: "Nota interna",
    requisitos: "Dato interno",
    webRequirements: "Constancia de ingresos"
  });
  beforeEach(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("web-a");
    b = await seedTenantWithUsers("web-b");
    admin = await login(a.admin.email);
    await admin.put({ accion: "publicar", config: brand, version: 0 }).expect(200);
    await adminDb().property.create({ data: property() });
  });
  it("valida sucursal y responsable, deduplica visita y convierte tasación revisada", async () => {
    const body = {
      nombre: "Visita",
      email: "visita@example.test",
      mensaje: "¿Se puede visitar?",
      property_slug: "p04",
      contexto: { origen: "ficha", motivo: "visita", operacion_id: randomUUID(), sucursal: "centro" }
    };
    const post = (data: object) => request(app).post(leads).send(data);
    await post({ ...body, contexto: { ...body.contexto, sucursal: "otra" } }).expect(400);
    await post({ ...body, email: undefined }).expect(400);
    await request(app).post("/v1/public/web-b/leads").send(body).expect(404);
    const [one, two] = await Promise.all([post(body).expect(201), post(body).expect(201)]);
    expect(one.body.lead_id).toBe(two.body.lead_id);
    expect(await adminDb().lead.count()).toBe(1);
    await post({ ...body, mensaje: "Cambio" }).expect(409);
    const lead = await adminDb().lead.findFirstOrThrow();
    expect(lead).toMatchObject({
      assignedTo: a.agente.id,
      webContext: { sucursal: "Centro", motivo: "visita", propiedad: "p04" }
    });
    await post({
      ...body,
      property_slug: undefined,
      contexto: { motivo: "otros", origen: "inicio", operacion_id: randomUUID() }
    }).expect(201);
    const valuation = await post({
      ...body,
      property_slug: undefined,
      contexto: {
        motivo: "tasacion",
        origen: "tasaciones",
        operacion_id: randomUUID(),
        tasacion: { operacion: "venta", tipo: "casa", superficie: 215, ciudad: "Capital", direccion: "Zona Norte" }
      }
    }).expect(201);
    expect(await adminDb().captation.count()).toBe(0);
    const path = "/v1/captations/from-lead/" + valuation.body.lead_id;
    await (await login(b.admin.email)).post(path, { revisada: true }).expect(404);
    await admin.post(path, {}).expect(400);
    for (let i = 0; i < 2; i++) await admin.post(path, { revisada: true }).expect(200);
    expect(await adminDb().captation.count()).toBe(1);
    expect(await adminDb().captation.findFirst()).toMatchObject({
      webLeadId: valuation.body.lead_id,
      status: "en_revision",
      propertyId: null,
      ownerPersonId: null
    });
  });
  it("protege imágenes, vista previa y retiro sin borrar versiones", async () => {
    const data = (
      await sharp({ create: { width: 64, height: 64, channels: 3, background: "red" } })
        .png()
        .toBuffer()
    ).toString("base64");
    const upload = await admin.post(editor + "/media", { data }).expect(201);
    const path = new URL(upload.body.url).pathname;
    const draft = { ...brand, logo_url: upload.body.url };
    await admin.put({ accion: "guardar", version: 1, config: draft }).expect(200);
    await request(app).get(path).expect(404);
    const preview = editor + "/preview?version=2";
    await request(app).get(preview).expect(401);
    await (await login(a.agente.email)).get(preview).expect(403);
    await (await login(b.admin.email)).get(preview).expect(409);
    const view = await admin.get(preview).expect(200);
    expect(view.body.site.logo_url).toMatch(/^data:image\/webp/);
    expect(view.headers["cache-control"]).toContain("no-store");
    await admin.put({ accion: "publicar", version: 2, config: draft }).expect(200);
    await request(app).get(path).expect(200);
    await admin.put({ accion: "restaurar", version: 3, origen: 1 }).expect(200);
    await request(app).get(path).expect(200);
    await admin.put({ accion: "publicar", version: 4, config: brand }).expect(200);
    await request(app).get(path).expect(404);
    await admin.put({ accion: "restaurar", version: 5, origen: 2 }).expect(200);
    expect((await admin.get(editor + "/preview?version=6")).body.site.logo_url).toMatch(/^data:image/);
  });
  it("recorta el detalle, el índice de búsqueda, exportación, catálogo y Martina", async () => {
    const url = site + "/properties/";
    const detail = (
      await request(app)
        .get(url + "p04")
        .expect(200)
    ).body.property;
    expect(detail).toMatchObject({
      expensas: "$32000",
      mascotas: "se_permiten",
      webRequirements: "Constancia de ingresos"
    });
    expect(JSON.stringify(detail)).not.toMatch(/Dato interno|Nota interna/);
    await admin.put({ accion: "publicar", version: 1, config: { ...brand, ubicacion: "oculta" } }).expect(200);
    await request(app)
      .get(url + "p04")
      .expect(404);
    const catalog = (
      await request(app)
        .get(site + "/catalogo")
        .expect(200)
    ).body;
    const alias = catalog.data[0].slug;
    expect(alias).toMatch(/^ref-/);
    for (const path of [url + alias, site + "/properties", site + "/export", site + "/catalogo"]) {
      const { body } = await request(app).get(path).expect(200);
      expect(JSON.stringify(body)).not.toMatch(
        /secreta|privad[ao]|26\.785|65\.112|p04|Dato interno|Nota interna/i
      );
    }
    expect((await request(app).get(site + "/catalogo?q=459")).body.total).toBe(0);
    const agent = await buscarPropiedades(a.tenant.id, { limit: 10, page: 1 });
    expect(JSON.stringify(agent.data)).not.toMatch(/459|privada|privado|26\.785|65\.112|p04/i);
    expect(agent.data[0]?.link_publico).toContain("/s/web-a/propiedades/" + alias);
    expect((await identificarPropiedad(a.tenant.id, agent.data[0]!.link_publico!)).resultado).toBe("identificada");
    expect(
      (await identificarPropiedad(a.tenant.id, agent.data[0]!.link_publico!.replace("web-a", "web-b"))).resultado
    ).toBe("no_identificada");
    await adminDb().property.update({
      where: { slug: "p04" },
      data: { webLocation: "aproximada", webCenter: "-26.8,-65.2" }
    });
    expect((await request(app).get(url + alias)).body.property.punto).toEqual([-26.8, -65.2]);
    await adminDb().property.update({ where: { slug: "p04" }, data: { estado: "reservado" } });
    await request(app)
      .get(url + alias)
      .expect(404);
    expect((await buscarPropiedades(a.tenant.id, { limit: 10, page: 1 })).data).toHaveLength(0);
  });
  it("mantiene dos visitantes aislados, reintento, contexto y atención humana al pausar", async () => {
    const transport = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", transport);
    const db = adminDb(),
      tenantId = a.tenant.id;
    const path = site + "/chat",
      messages = path + "/mensajes";
    try {
      for (const tenant of [a.tenant, b.tenant]) {
        await db.tenant.update({ where: { id: tenant.id }, data: { martinaHabilitada: true, agentEnabled: true } });
        await db.channelAccount.create({
          data: {
            tenantId: tenant.id,
            canal: "web",
            zernioProfileId: "web:" + tenant.id,
            zernioAccountId: "web:" + tenant.id
          }
        });
      }
      await (await login(b.admin.email)).put({ accion: "publicar", version: 0, config: brand }).expect(200);
      await db.tenant.update({ where: { id: tenantId }, data: { agentEnabled: false } });
      await request(app)
        .post(path + "/sesion")
        .expect(409);
      await db.tenant.update({ where: { id: tenantId }, data: { agentEnabled: true } });
      const open = async () =>
        "Bearer " +
        (
          await request(app)
            .post(path + "/sesion")
            .expect(201)
        ).body.token;
      const token = await open(),
        other = await open();
      expect(await db.lead.count()).toBe(0);
      await request(app).get(messages.replace("web-a", "web-b")).set("Authorization", token).expect(401);
      const msg = {
        texto: "¿Acepta mascotas? ¿Cuánto son las expensas?",
        id: randomUUID(),
        contexto: { propiedad: "p04", op: "alquiler", max: "400000", moneda: "ARS" }
      };
      const post = (data: object) => request(app).post(messages).set("Authorization", token).send(data);
      await post({ ...msg, contexto: { propiedad: "ajena" } }).expect(404);
      for (let i = 0; i < 2; i++) await post(msg).expect(202);
      expect(await db.channelWebhookEvent.count()).toBe(1);
      await processChannelEventsOnce({ ahora: new Date(Date.now() + 60000) });
      const conv = await db.conversation.findFirstOrThrow({ where: { tenantId } });
      expect((await contextoDelModelo(tenantId, conv.id, 10)).contexto_web).toMatchObject(msg.contexto);
      expect(transport).toHaveBeenCalledTimes(1);
      expect((await request(app).get(messages).set("Authorization", other)).body.mensajes).toEqual([]);
      const history = (await request(app).get(messages).set("Authorization", token)).body.mensajes;
      expect(history).toHaveLength(1);
      expect(
        (
          await request(app)
            .get(messages + "?desde=" + history[0].id)
            .set("Authorization", token)
        ).body.mensajes
      ).toEqual([]);
      await db.property.update({ where: { slug: "p04" }, data: { estado: "reservado" } });
      expect((await contextoDelModelo(tenantId, conv.id, 10)).contexto_web).toMatchObject({
        retirada: true,
        propiedad: null
      });
      const cancelled = await dispatchAgentMessage({
        tenantId,
        conversationId: conv.id,
        operationKey: randomUUID(),
        content: "Ficha " + config.WEB_PUBLICA_URL + "/s/web-a/propiedades/p04"
      });
      expect(cancelled.status).toBe("cancelled");
      await derivar(tenantId, conv.id, { motivo: "Solicita un asesor" });
      await db.tenant.update({ where: { id: tenantId }, data: { agentEnabled: false } });
      await post({ id: randomUUID(), texto: "Gracias" }).expect(202);
      await processChannelEventsOnce({ ahora: new Date(Date.now() + 60000) });
      expect(transport).toHaveBeenCalledTimes(1);
      await admin.put({ accion: "retirar", version: 1 }).expect(200);
      await request(app).get(messages).set("Authorization", token).expect(404);
      expect(await db.conversation.count({ where: { tenantId } })).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("agrega métricas por inmobiliaria sin texto, borradores ni pruebas", async () => {
    await countEvent(a.tenant.id, "whatsapp");
    expect((await admin.get(editor)).body.metrics).toEqual([]);
    const previous = config.NODE_ENV;
    try {
      config.NODE_ENV = "production";
      await countEvent(a.tenant.id, "whatsapp");
      await countEvent(a.tenant.id, "whatsapp");
      await countEvent(b.tenant.id, "ficha");
    } finally {
      config.NODE_ENV = previous;
    }
    expect((await admin.get(editor)).body.metrics).toEqual([{ event: "whatsapp", total: 2 }]);
    expect((await (await login(b.admin.email)).get(editor)).body.metrics).toEqual([]);
  });
  it("mantiene acotada la página con 2.001 inmuebles", async () => {
    const row = property();
    const insert = (n: number, base: number) =>
      adminDb().property.createMany({
        data: Array.from({ length: n }, (_, i) => ({ ...row, slug: "casa-" + (i + base) }))
      });
    await insert(20, 0);
    const small = await request(app)
      .get(site + "/catalogo")
      .expect(200);
    for (let i = 20; i < 2000; i += 180) await insert(Math.min(180, 2000 - i), i);
    const large = await request(app)
      .get(site + "/catalogo")
      .expect(200);
    expect(large.body.total).toBe(2001);
    expect(large.body.data).toHaveLength(12);
    expect(large.text.length).toBeLessThan(small.text.length * 1.1);
    console.info("Catálogo 21 y 2001", Buffer.byteLength(small.text), Buffer.byteLength(large.text));
  }, 30000);
});
