import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, completa, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";
import { config } from "../src/config.js";
import { managedLinksValid, propiedadesEnMensaje } from "../src/modules/agent/propiedades-compartidas.js";

describe.runIf(DB_AVAILABLE)("Enlace público de una propiedad", () => {
  const app = buildTestApp();
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;

  async function sesion(email: string) {
    const agente = request.agent(app);
    const login = await agente.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const enviar = (metodo: "post" | "patch" | "delete", ruta: string, body: object = {}) =>
      agente[metodo](`/v1${ruta}`).set("x-csrf-token", login.body.csrf_token).send(body);
    return { get: (ruta: string) => agente.get(`/v1${ruta}`), enviar };
  }
  let admin: Awaited<ReturnType<typeof sesion>>;

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("enlace-a");
    admin = await sesion(a.admin.email);
  });
  beforeEach(async () => {
    await adminDb().property.deleteMany({});
    await adminDb().tenant.update({ where: { id: a.tenant.id },
      data: { sitePublished: false, webPrivacy: "exacta", configSitio: {} } });
  });

  it("el enlace abre la ficha publicada y no existe para lo que un visitante no puede ver", async () => {
    const alta = await admin.enviar("post", "/properties",
      completa({ titulo: "Casa en venta", operacion: "venta", tipo: "casa", precio: 1000 })).expect(201);
    const { id, slug, webRef } = alta.body.property;
    const link = async () => {
      const detalle = (await admin.get(`/properties/${id}`).expect(200)).body.property.linkPublico;
      for (const ruta of ["/properties", "/properties/mine"]) {
        expect((await admin.get(ruta).expect(200)).body.data[0].linkPublico).toBe(detalle);
      }
      return detalle as string | null;
    };
    const base = `${config.WEB_PUBLICA_URL}/s/${a.tenant.slug}/propiedades/`;
    const abre = (enlace: string | null) => request(app)
      .get(`/v1/public/sites/${a.tenant.slug}/properties/${enlace!.slice(base.length)}`);

    expect(await link()).toBeNull();
    await adminDb().tenant.update({ where: { id: a.tenant.id }, data: { sitePublished: true, configSitio: { website_mode: "managed" } } });
    expect(await link()).toBe(base + slug);
    await abre(await link()).expect(200);

    // Con la ubicación restringida el slug delataría la dirección.
    await adminDb().property.update({ where: { id }, data: { webLocation: "aproximada" } });
    expect(await link()).toBe(`${base}ref-${webRef}`);
    await abre(await link()).expect(200);

    await admin.enviar("patch", `/properties/${id}/estado`, { estado: "alquilada" }).expect(200);
    expect(await link()).toBeNull();
    await adminDb().property.update({ where: { id }, data: { estado: "disponible", administrationOnly: true } });
    expect(await link()).toBeNull();
  });

  describe("con un subdominio por inmobiliaria", () => {
    const { WEB_PUBLICA_URL } = config;
    beforeEach(() => { config.WEB_PUBLICA_URL = "https://*.cubiko.test/"; });
    afterEach(() => { config.WEB_PUBLICA_URL = WEB_PUBLICA_URL; });

    it("comparte y reconoce la dirección propia", async () => {
      await adminDb().tenant.update({ where: { id: a.tenant.id }, data: { sitePublished: true, configSitio: { website_mode: "managed" } } });
      const { property } = (await admin.enviar("post", "/properties",
        completa({ titulo: "Casa en venta", operacion: "venta", tipo: "casa", precio: 1000 })).expect(201)).body;
      const enlace = `https://enlace-a.cubiko.test/propiedades/${property.slug}`;
      expect((await admin.get(`/properties/${property.id}`).expect(200)).body.property.linkPublico).toBe(enlace);
      expect(await propiedadesEnMensaje(a.tenant.id, `Mirá esta: ${enlace}.`)).toMatchObject([{ id: property.id }]);
      expect(await propiedadesEnMensaje(a.tenant.id, enlace.replace("enlace-a", "enlace-b"))).toEqual([]);
    });

    it("no deja mandar la ficha de otra inmobiliaria ni una retirada", () => {
      const valida = (texto: string) => managedLinksValid(texto, [{ slug: "casa" }], "enlace-a");
      for (const texto of ["https://enlace-a.cubiko.test/propiedades/casa", "Catálogo: https://enlace-a.cubiko.test/propiedades", "https://otra.test/propiedades/casa",
        "https://cubiko.test.otra.com/propiedades/casa"]) expect(valida(texto), texto).toBe(true);
      for (const texto of ["https://enlace-b.cubiko.test/propiedades/casa", "https://enlace-a.cubiko.test/propiedades/retirada", "https://ENLACE-B.cubiko.test/propiedades/casa",
        "http://enlace-a.cubiko.test/propiedades/casa"]) expect(valida(texto), texto).toBe(false);
    });
  });

  it("con web propia usa la dirección de la inmobiliaria", async () => {
    await adminDb().tenant.update({ where: { id: a.tenant.id },
      data: { configSitio: { website_mode: "custom", url_publica: "https://inmo.test/" } } });
    const { body } = await admin.enviar("post", "/properties",
      completa({ titulo: "Casa propia", operacion: "venta", tipo: "casa", precio: 1000 })).expect(201);
    const link = async () => (await admin.get(`/properties/${body.property.id}`)).body.property.linkPublico;
    expect(await link()).toBe(`https://inmo.test/propiedades/${body.property.slug}`);
    await admin.enviar("patch", `/properties/${body.property.id}/estado`, { estado: "privado" }).expect(200);
    expect(await link()).toBeNull();
  });
});
