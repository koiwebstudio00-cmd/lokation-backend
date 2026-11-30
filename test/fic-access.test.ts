import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll, completa } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("FIC: alcance del vendedor", () => {
  const app = buildTestApp();
  async function login(email: string) {
    const client = request.agent(app);
    const { body } = await client.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return { client, csrf: body.csrf_token as string };
  }

  let owner: Awaited<ReturnType<typeof login>>;
  let colleague: typeof owner, other: typeof owner, admin: typeof owner;
  beforeAll(async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("fic-a");
    const b = await seedTenantWithUsers("fic-b");
    const second = await adminDb().user.create({ data: {
      tenantId: a.tenant.id, nombre: "Segundo vendedor", email: "segundo@fic-a.test",
      rol: "agente", passwordHash: a.agente.passwordHash
    } });
    [owner, colleague, other, admin] = await Promise.all([
      login(a.agente.email), login(second.email), login(b.admin.email), login(a.admin.email)
    ]);
  });

  it("permite alta y edición del cliente propio y protege ambas rutas de personas", async () => {
    const { body } = await owner.client.post("/v1/clients").set("x-csrf-token", owner.csrf)
      .send({ nombre: "Cliente A", roles: ["propietario"] }).expect(201);
    const id = body.person.id;
    await owner.client.patch("/v1/clients/" + id).set("x-csrf-token", owner.csrf)
      .send({ telefono: "12345" }).expect(200);
    await admin.client.get("/v1/clients/" + id).expect(200);
    await owner.client.get("/v1/rental-people/" + id + "/portal-access").expect(403);
    for (const session of [colleague, other]) {
      expect((await session.client.get("/v1/clients").expect(200)).body.meta.total).toBe(0);
      await session.client.get("/v1/rental-people/" + id).expect(404);
      await session.client.patch("/v1/clients/" + id).set("x-csrf-token", session.csrf)
        .send({ nombre: "Cambio ajeno" }).expect(404);
    }
    await owner.client.patch("/v1/clients/" + id).set("x-csrf-token", owner.csrf)
      .send({ roles: ["vendedor"] }).expect(400);
    expect((await owner.client.get("/v1/clients/" + id)).body.person.roles).toEqual(["propietario"]);
  });

  it("limita listado, selector, edición e incorporación a propiedades propias", async () => {
    const { body } = await owner.client.post("/v1/rental-properties").set("x-csrf-token", owner.csrf)
      .send({ titulo: "Casa privada", tipo: "casa", direccion: "Calle 123" }).expect(201);
    const id = body.property.id;
    await owner.client.patch("/v1/properties/" + id).set("x-csrf-token", owner.csrf)
      .send({ titulo: "Casa actualizada" }).expect(200);
    const sale = await owner.client.post("/v1/properties").set("x-csrf-token", owner.csrf)
      .send(completa({ titulo: "Casa en venta", tipo: "casa", operacion: "venta", precio: 100, moneda: "USD" })).expect(201);
    const saleId = sale.body.property.id;
    for (const session of [colleague, other]) {
      for (const scope of ["managed", "eligible", "all"]) {
        expect((await session.client.get("/v1/rental-properties").query({ scope }).expect(200)).body.meta.total).toBe(0);
      }
      await session.client.get("/v1/properties/" + id).expect(404);
      await session.client.post("/v1/rental-properties/" + saleId + "/manage").set("x-csrf-token", session.csrf).expect(404);
    }
    await owner.client.post("/v1/rental-properties/" + saleId + "/manage").set("x-csrf-token", owner.csrf).expect(200);
    expect((await admin.client.get("/v1/rental-properties").expect(200)).body.meta.total).toBe(2);
    await owner.client.get("/v1/rental-contracts").expect(200);
  });
});
