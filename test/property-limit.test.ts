import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Límite de propiedades", () => {
  const app = buildTestApp();
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: typeof a;
  let plan: string;

  async function sesion(email: string) {
    const agente = request.agent(app);
    const login = await agente.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const enviar = (metodo: "post" | "patch" | "delete", ruta: string, body: object = {}) =>
      agente[metodo](`/v1${ruta}`).set("x-csrf-token", login.body.csrf_token).send(body);
    return { get: (ruta: string) => agente.get(`/v1${ruta}`), enviar };
  }
  let admin: Awaited<ReturnType<typeof sesion>>;
  let vendedor: typeof admin;
  let otra: typeof admin;

  const borrador = (titulo: string) => ({ titulo, operacion: "venta", tipo: "casa", precio: 1000, estado: "borrador" });
  const limitar = (propiedades: number | null) =>
    adminDb().tenant.update({ where: { id: a.tenant.id }, data: { limites: { propiedades } } });
  const total = () => adminDb().property.count({ where: { tenantId: a.tenant.id } });

  beforeAll(async () => {
    await truncateAll();
    plan = (await adminDb().plan.findFirstOrThrow({ where: { nombre: "Inicial" } })).id;
    a = await seedTenantWithUsers("limite-a");
    b = await seedTenantWithUsers("limite-b");
    admin = await sesion(a.admin.email);
    vendedor = await sesion(a.agente.email);
    otra = await sesion(b.admin.email);
  });
  beforeEach(async () => {
    await adminDb().property.deleteMany({});
    await adminDb().tenant.updateMany({ data: { planId: plan, limites: {} } });
  });

  it("arranca en 80 y cuenta todo el inventario, también para el vendedor", async () => {
    await admin.enviar("post", "/properties", borrador("Del admin")).expect(201);
    await admin.enviar("post", "/rental-properties", { titulo: "Administrada", direccion: "Calle Test 1", tipo: "casa" }).expect(201);
    await vendedor.enviar("post", "/properties", borrador("Del vendedor")).expect(201);
    expect((await admin.get("/properties/quota").expect(200)).body).toEqual({ usadas: 3, limite: 80 });
    expect((await vendedor.get("/properties/quota").expect(200)).body).toEqual({ usadas: 3, limite: 80 });
    expect((await otra.get("/properties/quota").expect(200)).body).toEqual({ usadas: 0, limite: 80 });
    await request(app).get("/v1/properties/quota").expect(401);
  });

  it("la número 80 entra y la 81 no", async () => {
    await adminDb().property.createMany({ data: Array.from({ length: 79 }, (_, i) => ({ tenantId: a.tenant.id,
      userId: a.admin.id, titulo: `Casa ${i}`, slug: `limite-${i}`, tipo: "casa" as const, operacion: "venta" as const, precio: 1 })) });
    await admin.enviar("post", "/properties", borrador("Ochenta")).expect(201);
    const res = await admin.enviar("post", "/properties", borrador("Ochenta y uno")).expect(422);
    expect(res.body.error).toMatchObject({ code: "LIMIT_EXCEEDED", message: expect.stringContaining("80 propiedades") });
    expect(await total()).toBe(80);
  });

  it("corta todas las altas sin dejar datos a medias y no afecta a otra inmobiliaria", async () => {
    await limitar(1);
    const { body } = await admin.enviar("post", "/properties", borrador("Única")).expect(201);
    for (const [quien, ruta, datos] of [
      [admin, "/properties", borrador("Otra")],
      [vendedor, "/properties", borrador("Otra")],
      [admin, "/rental-properties", { titulo: "Administrada", direccion: "Calle Test 1", tipo: "casa" }]
    ] as const) {
      expect((await quien.enviar("post", ruta, datos).expect(422)).body.error.code).toBe("LIMIT_EXCEEDED");
    }
    const personas = await adminDb().rentalPerson.count();
    const contrato = await admin.enviar("post", "/rental-contracts", {
      nueva_propiedad: { titulo: "Desde alquileres", direccion: "Calle Test 2", tipo: "casa" },
      titularidad: { effective_date: "2026-01-01", shares: [{ nueva: { nombre: "Dueña" }, percentage: 100, contact: true }] },
      nuevo_inquilino: { nombre: "Inquilino" },
      start_date: "2026-01-01", end_date: "2027-12-31", monthly_rent: "1000", currency: "ARS", due_day: 10
    }).expect(422);
    expect(contrato.body.error.code).toBe("LIMIT_EXCEEDED");
    expect(await adminDb().rentalPerson.count()).toBe(personas);
    expect(await adminDb().rentalContract.count()).toBe(0);
    expect(await total()).toBe(1);

    await otra.enviar("post", "/properties", borrador("De la otra")).expect(201);
    // Con el límite lleno se sigue editando, y al eliminar se libera el lugar.
    await admin.enviar("patch", `/properties/${body.property.id}`, { titulo: "Editada" }).expect(200);
    await admin.enviar("delete", `/properties/${body.property.id}`).expect(200);
    await admin.enviar("post", "/properties", borrador("Reemplazo")).expect(201);
    await limitar(2);
    await admin.enviar("post", "/properties", borrador("Con el límite ampliado")).expect(201);
    await limitar(null);
    await admin.enviar("post", "/properties", borrador("Sin límite")).expect(201);
    expect((await admin.get("/properties/quota")).body).toEqual({ usadas: 3, limite: null });
  });

  it("crea el alquiler con propiedad nueva mientras haya lugar", async () => {
    await admin.enviar("post", "/rental-contracts", {
      nueva_propiedad: { titulo: "Desde alquileres", direccion: "Calle Test 2", tipo: "casa" },
      titularidad: { effective_date: "2026-01-01", shares: [{ nueva: { nombre: "Dueña" }, percentage: 100, contact: true }] },
      nuevo_inquilino: { nombre: "Inquilino" },
      start_date: "2026-01-01", end_date: "2027-12-31", monthly_rent: "1000", currency: "ARS", due_day: 10
    }).expect(201);
    expect((await admin.get("/properties/quota")).body.usadas).toBe(1);
    await adminDb().rentalContract.deleteMany({});
  });

  it("dos altas simultáneas no ocupan el mismo último lugar", async () => {
    await limitar(1);
    const respuestas = await Promise.all([1, 2, 3, 4].map((n) =>
      (n % 2 ? admin : vendedor).enviar("post", "/properties", borrador(`Simultánea ${n}`))));
    expect(respuestas.map((r) => r.status).sort()).toEqual([201, 422, 422, 422]);
    expect(await total()).toBe(1);
  });
});
