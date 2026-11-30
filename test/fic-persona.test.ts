import request from "supertest";
import { beforeAll, describe, it, expect } from "vitest";
import { buildTestApp } from "./http-app.js";
import {
  adminDb,
  DB_AVAILABLE,
  seedTenantWithUsers,
  TEST_PASSWORD,
  truncateAll,
} from "./helpers.js";

describe.runIf(DB_AVAILABLE)("FIC-01", () => {
  const app = buildTestApp();
  async function login(email: string) {
    const session = request.agent(app);
    const { body } = await session
      .post("/v1/auth/login")
      .send({ email, password: TEST_PASSWORD })
      .expect(200);
    return {
      get: (p: string) => session.get(p),
      post: (p: string) => session.post(p).set("x-csrf-token", body.csrf_token),
      put: (p: string) => session.put(p).set("x-csrf-token", body.csrf_token),
    };
  }
  let seller: Awaited<ReturnType<typeof login>>,
    foreign: typeof seller,
    colleague: typeof seller,
    admin: typeof seller;
  let id: string,
    contract: string,
    property: string,
    otherPerson: string,
    dossier: string;
  const personPath = () => "/v1/fichas/clientes/" + id;
  const payerPath = () => "/v1/fichas/contratos/" + contract + "/pagadores";
  beforeAll(async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("fic-persona-a"),
      b = await seedTenantWithUsers("fic-persona-b");
    const second = await adminDb().user.create({
      data: {
        tenantId: a.tenant.id,
        nombre: "Otro vendedor",
        email: "segundo@fic-persona-a.test",
        rol: "agente",
        passwordHash: a.agente.passwordHash,
      },
    });
    colleague = await login(second.email);
    [seller, admin, foreign] = await Promise.all([
      login(a.agente.email),
      login(a.admin.email),
      login(b.admin.email),
    ]);
    const person = async (s: typeof seller, nombre: string) =>
      (
        await s
          .post("/v1/clients")
          .send({ nombre, telefono: "1234", roles: ["contacto"] })
          .expect(201)
      ).body.person.id;
    id = await person(seller, "Pagador");
    otherPerson = await person(foreign, "Ajeno");
    property = (
      await seller
        .post("/v1/rental-properties")
        .send({
          titulo: "Propiedad FIC",
          direccion: "Calle principal",
          tipo: "casa",
        })
        .expect(201)
    ).body.property.id;
    contract = (
      await adminDb().rentalContract.create({
        data: {
          tenantId: a.tenant.id,
          createdById: a.admin.id,
          propertyId: property,
          ownerPersonId: await person(admin, "Dueño"),
          tenantPersonId: await person(admin, "Inquilino"),
          startDate: new Date("2026-01-01"),
          endDate: new Date("2027-12-31"),
          monthlyRent: 1000,
          currency: "ARS",
          dueDay: 10,
        },
      })
    ).id;
  });
  it("valida CUIT y transferencia, conserva la ficha comercial y limita datos privados", async () => {
    const p = {
      dni: "12345678",
      cuit: "20-12345678-6",
      same_phone: true,
      modalidad: "transferencia",
      entidad: "Banco Demo",
      titular: "Titular",
      cuenta: "Cuenta Demo",
    };
    await seller.post(payerPath()).send({ persona: id }).expect(400);
    await seller
      .put(personPath())
      .send({ ...p, cuenta: null })
      .expect(400);
    await seller
      .put(personPath())
      .send({ ...p, cuit: "20-12345678-0" })
      .expect(400);
    for (const cuit of [p.cuit, "20123456786"])
      await seller
        .put(personPath())
        .send({ ...p, cuit })
        .expect(204);
    expect((await admin.get(personPath()).expect(200)).body.profile.cuit).toBe(
      "20123456786",
    );
    expect(
      JSON.stringify((await admin.get("/v1/clients").expect(200)).body),
    ).not.toContain("Cuenta Demo");
    await foreign.get(personPath()).expect(404);
    await colleague.get(personPath()).expect(404);
    await seller
      .put("/v1/fichas/clientes/" + otherPerson)
      .send(p)
      .expect(404);
  });
  it("vincula sin duplicar, registra la corrección y conserva el inquilino", async () => {
    const previous = await adminDb().rentalContract.findUniqueOrThrow({
      where: { id: contract },
    });
    await foreign.post(payerPath()).send({ persona: otherPerson }).expect(404);
    await seller.post(payerPath()).send({ persona: otherPerson }).expect(404);
    for (let i = 0; i < 2; i++)
      await seller.post(payerPath()).send({ persona: id }).expect(204);
    await colleague.get(payerPath()).expect(404);
    const secondContract = await adminDb().rentalContract.create({
      data: {
        tenantId: previous.tenantId,
        propertyId: property,
        ownerPersonId: previous.ownerPersonId,
        tenantPersonId: previous.tenantPersonId,
        createdById: previous.createdById,
        startDate: new Date("2028-01-01"),
        endDate: new Date("2028-12-31"),
        monthlyRent: 1000,
        currency: "ARS",
        dueDay: 10,
      },
    });
    await seller
      .post("/v1/fichas/contratos/" + secondContract.id + "/pagadores")
      .send({ persona: id })
      .expect(204);
    expect((await seller.get(personPath())).body.contracts).toHaveLength(2);
    const rows = (await seller.get(payerPath()).expect(200)).body.data;
    expect(rows).toHaveLength(1);
    expect(
      (await seller.get(personPath()).expect(200)).body.contracts[0].pagador,
    ).toBe(true);
    await seller
      .post(payerPath() + "/" + rows[0].id + "/finalizar")
      .send({ motivo: "Corrección de ficha" })
      .expect(204);
    expect((await admin.get(payerPath())).body.data[0].motivo).toBe(
      "Corrección de ficha",
    );
    expect(
      (
        await adminDb().rentalContract.findUniqueOrThrow({
          where: { id: contract },
        })
      ).tenantPersonId,
    ).toBe(previous.tenantPersonId);
  });
  it("adjunta un respaldo privado de representación y comprueba el acceso en la descarga", async () => {
    await seller
      .post(personPath() + "/inmuebles")
      .send({ inmueble: property, caracter: "apoderado" })
      .expect(204);
    const relation = (await seller.get(personPath())).body.relations[0].id;
    const file = Buffer.from("%PDF-1.4\nDemo\n%%EOF");
    await seller
      .post(personPath() + "/documentos")
      .query({ nombre: "poder.pdf", tipo: "legitimación", relacion: relation })
      .set("Content-Type", "application/octet-stream")
      .send(file)
      .expect(201);
    const [doc] = (await seller.get(personPath())).body.documents;
    expect(doc.relation_id).toBe(relation);
    dossier = personPath() + "/documentos/" + doc.id;
    expect((await admin.get(dossier).expect(200)).body).toEqual(file);
    await foreign.get(dossier).expect(404);
    await colleague.get(dossier).expect(404);
    await request(app).get(dossier).expect(401);
  });
});
