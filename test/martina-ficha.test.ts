import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";
import { dispatchAgentMessage } from "../src/modules/agent/dispatch.service.js";
import { runWithContext } from "../src/lib/prisma.js";

describe.runIf(DB_AVAILABLE)("Ficha comercial de Martina", () => {
  const app = buildTestApp();
  const turno = "a".repeat(64);
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: typeof a;
  let key: string, otraKey: string, hilo: string, lead: string;
  let canal: string;

  async function sesion(email: string) {
    const browser = request.agent(app);
    const login = await browser.post("/v1/auth/login").send({ email, password: TEST_PASSWORD });
    return { browser, csrf: String(login.body.csrf_token) };
  }
  async function credencial(email: string) {
    const { browser, csrf } = await sesion(email);
    const res = await browser.post("/v1/integrations/api-keys").set("x-csrf-token", csrf)
      .send({ nombre: "Prueba Martina", scopes: ["agent:read", "agent:write"] }).expect(201);
    return String(res.body.key);
  }
  const guardar = (cambios: unknown[], clave = key) => request(app).post(`/v1/agent/conversations/${hilo}/ficha`)
    .set("x-api-key", clave).send({ turn_id: turno, cambios });
  const cambio = (campo: string, valor: unknown, cita: string, id = "entrada-1") =>
    ({ campo, valor, cita, mensaje_proveedor_id: id });
  beforeEach(async () => {
    await truncateAll();
    [a, b] = await Promise.all([seedTenantWithUsers("ficha-a"), seedTenantWithUsers("ficha-b")]);
    await adminDb().tenant.updateMany({ data: { agentEnabled: true, configSitio: { url_publica: "https://ficha.example" } } });
    [key, otraKey] = await Promise.all([credencial(a.admin.email), credencial(b.admin.email)]);
    const cuenta = await adminDb().channelAccount.create({ data: { tenantId: a.tenant.id, canal: "whatsapp",
      zernioProfileId: "perfil", zernioAccountId: "cuenta", conectadaPor: a.admin.id } });
    canal = cuenta.id;
    const abierta = await request(app).post("/v1/agent/conversations").set("x-api-key", key)
      .send({ canal: "whatsapp", canal_ref: "5493800000000", channel_account_id: canal,
        provider_conversation_id: "hilo-externo" }).expect(201);
    hilo = abierta.body.conversation.id;
    lead = abierta.body.lead.id;
    await request(app).post(`/v1/agent/conversations/${hilo}/messages`).set("x-api-key", key).send({ mensajes: [
      { rol: "lead", contenido: "Busco casa con patio hasta USD 90000", provider_message_id: "entrada-1", meta: { turn_id: turno } },
      { rol: "lead", contenido: "Puedo llegar a 95000", provider_message_id: "entrada-2", meta: { turn_id: turno } },
      { rol: "lead", contenido: "La zona ya me da igual", provider_message_id: "entrada-3", meta: { turn_id: turno } }
    ] }).expect(201);
  });

  it("conserva las correcciones y su evidencia, y entrega el resumen al vendedor una vez", async () => {
    const nuevo = cambio("presupuesto_max", 95000, "llegar a 95000", "entrada-2");
    await guardar([nuevo]).expect(200);
    const inicial = [cambio("presupuesto_max", 90000, "hasta USD 90000"), cambio("moneda", "USD", "USD"),
      cambio("requisitos", ["patio"], "con patio")];
    await Promise.all([guardar(inicial).expect(200), guardar(inicial).expect(200)]);
    await guardar([cambio("zonas", null, "La zona ya me da igual", "entrada-3")]).expect(200);
    const perfil = { presupuesto_max: 95000, moneda: "USD", requisitos: ["patio"], zonas: null };
    const ruta = `/v1/leads/${lead}/ficha`;
    const vendedor = await sesion(a.agente.email);
    await vendedor.browser.get(ruta).expect(404);
    const admin = await sesion(a.admin.email);
    const ficha = (await admin.browser.get(ruta).expect(200)).body;
    const primero = ficha.historial[0];
    const pagina = await admin.browser.get(ruta).query({ cursor: `${primero.mensaje_id}:${primero.campo}` }).expect(200);
    expect(pagina.body.historial).toEqual(ficha.historial.slice(1));
    await admin.browser.get(ruta).query({ cursor: "9223372036854775808:zonas" }).expect(400);
    expect(ficha.actual).toEqual(perfil);
    expect(ficha.historial).toHaveLength(5);
    expect(ficha.historial.find((c: { valor: unknown }) => c.valor === 90000)).toMatchObject({ cita: "hasta USD 90000", conversacion_id: hilo });
    const contexto = await request(app).get(`/v1/agent/conversations/${hilo}/context`).set("x-api-key", key).expect(200);
    expect(contexto.body.ficha).toEqual(perfil);
    const derivar = () => request(app).post(`/v1/agent/conversations/${hilo}/handoff`).set("x-api-key", key)
      .send({ motivo: "visita", operation_key: `handoff:${turno}` }).expect(200);
    await derivar();
    await derivar();
    expect((await vendedor.browser.get(ruta).expect(200)).body.actual).toEqual(perfil);
    const notas = await adminDb().leadNote.findMany({ where: { leadId: lead, origen: "agente" } });
    expect(notas).toHaveLength(1);
    expect(notas[0].nota).toContain("95000 USD");
    expect(notas[0].nota).toContain("patio");
    await guardar(inicial).expect(409);
  });

  it("valida todo el lote contra el turno y aísla la ficha por inmobiliaria y responsable", async () => {
    await guardar([cambio("moneda", "USD", "USD"), cambio("ciudad", "Salta", "Salta")]).expect(400);
    await guardar([cambio("moneda", "USD", "USD", "ajeno")]).expect(400);
    await guardar([cambio("dormitorios_min", "patio", "patio")]).expect(400);
    await guardar([cambio("moneda", "USD", "USD")], otraKey).expect(404);
    expect(await adminDb().leadFichaCambio.count()).toBe(0);
    await guardar([cambio("moneda", "USD", "USD")]).expect(200);
    const propietario = await adminDb().property.create({ data: { tenantId: a.tenant.id, userId: a.agente.id,
      titulo: "Casa del vendedor", tipo: "casa", operacion: "venta", moneda: "USD", precio: 90000 } });
    await adminDb().lead.update({ where: { id: lead }, data: { propertyId: propietario.id, assignedTo: a.admin.id } });
    const vendedor = await sesion(a.agente.email);
    await vendedor.browser.get(`/v1/leads/${lead}`).expect(404);
    await vendedor.browser.get(`/v1/leads/${lead}/ficha`).expect(404);
    const otro = await sesion(b.admin.email);
    await otro.browser.get(`/v1/leads/${lead}/ficha`).expect(404);
    expect(await runWithContext({ tenantId: b.tenant.id, rol: "admin", userId: b.admin.id },
      tx => tx.leadFichaCambio.count())).toBe(0);
  });

  it("registra enlaces propios aceptados por WhatsApp, con un historial estable ante reintentos", async () => {
    const crear = (tenant: typeof a, titulo: string) => adminDb().property.create({ data: {
      tenantId: tenant.tenant.id, userId: tenant.agente.id, titulo, tipo: "casa", operacion: "venta", moneda: "USD", precio: 90000
    } });
    const [enviada, soloBuscada, ajena] = await Promise.all([crear(a, "Casa uno"), crear(a, "Casa dos"), crear(b, "Casa tres")]);
    const link = `https://ficha.example/propiedades/${enviada.slug}`;
    const content = `Mirá ${link} y ${link}. Referencias: https://otro.example/propiedades/${soloBuscada.slug} y https://ficha.example/propiedades/${ajena.slug}`;
    const input = { tenantId: a.tenant.id, conversationId: hilo, operationKey: "aceptado-1", content };
    await expect(dispatchAgentMessage({ ...input, operationKey: "fallo-1" }, async () => { throw new Error("sin acuse"); })).rejects.toThrow();
    expect(await adminDb().leadPropiedadCompartida.count()).toBe(0);
    const enviar = () => dispatchAgentMessage(input, async () => ({ id: "salida-1" }));
    expect((await enviar()).status).toBe("sent");
    expect((await enviar()).status).toBe("replayed");
    const admin = await sesion(a.admin.email);
    const ficha = (await admin.browser.get(`/v1/leads/${lead}/ficha`).expect(200)).body;
    expect(ficha.propiedades_compartidas.data).toHaveLength(1);
    expect(ficha.propiedades_compartidas.data[0]).toMatchObject({ propiedad_id: enviada.id, slug: enviada.slug, titulo: "Casa uno", conversacion_id: hilo });
    const ctx = await request(app).get(`/v1/agent/conversations/${hilo}/context`).set("x-api-key", key).expect(200);
    expect(ctx.body.propiedades_compartidas).toEqual(ficha.propiedades_compartidas.data);
    await adminDb().property.delete({ where: { id: enviada.id } });
    expect((await admin.browser.get(`/v1/leads/${lead}/ficha`).expect(200)).body.propiedades_compartidas)
      .toEqual(ficha.propiedades_compartidas);
  });
});
