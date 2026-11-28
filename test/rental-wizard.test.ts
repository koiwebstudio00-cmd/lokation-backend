import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

/**
 * Plan de Alquileres, Etapa 2: alta completa desde el asistente «Nuevo
 * alquiler» (§6.4) con propiedad (B-9), propietarios, inquilino y garantes
 * nuevos en una sola transacción, y datos de lectura de la ficha (§6.3).
 */
describe.runIf(DB_AVAILABLE)("Alquileres · asistente Nuevo alquiler", () => {
  const app = buildApp();
  const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  const daysFrom = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  type Session = Awaited<ReturnType<typeof login>>;
  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return {
      get: (p: string) => agent.get("/v1/" + p),
      post: (p: string, data: object = {}) => agent.post("/v1/" + p).set("x-csrf-token", body.csrf_token).send(data),
    };
  }
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let adminA: Session, sellerA: Session, adminB: Session;

  const wizard = (extra: object = {}) => ({
    nueva_propiedad: { titulo: "Depto 3 ambientes Centro", direccion: "San Martín 1250, 3.º B", tipo: "departamento", publicar: false },
    titularidad: { effective_date: daysFrom(-1), shares: [
      { nueva: { nombre: "Dueña Uno", dni: "20111222", email: "duena1@wizard.test" }, percentage: 60, contact: true },
      { nueva: { nombre: "Dueño Dos" }, percentage: 40, contact: false },
    ] },
    nuevo_inquilino: { nombre: "Inquilina Nueva", email: "inquilina@wizard.test", telefono: "3815550000" },
    nuevos_garantes: [{ nombre: "Garante Nuevo", dni: "30111222" }],
    payer: "inquilino",
    start_date: today, end_date: daysFrom(730), monthly_rent: "420000.00", currency: "ARS", due_day: 10,
    deposito: "420000.00",
    condiciones: { effective_period: today.slice(0, 7), commission_rate: "5", commission_basis: "alquiler_cobrado",
      adjustment_method: "IPC", frequency_months: 3, first_adjustment_period: daysFrom(95).slice(0, 7), fixed_percent: null,
      note: "Condiciones cargadas desde el asistente." },
    activar: { note: "Alta completa desde el asistente." },
    ...extra,
  });
  const counts = async (tenantId: string) => {
    const db = adminDb();
    return { properties: await db.property.count({ where: { tenantId } }), people: await db.rentalPerson.count({ where: { tenantId } }),
      contracts: await db.rentalContract.count({ where: { tenantId } }) };
  };

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("wizard-a");
    b = await seedTenantWithUsers("wizard-b");
    adminA = await login(a.admin.email);
    sellerA = await login(a.agente.email);
    adminB = await login(b.admin.email);
  });

  it("crea y activa un alquiler con propiedad, propietarios, inquilino y garante nuevos (Admin)", async () => {
    const created = await adminA.post("rental-contracts", wizard()).expect(201);
    const contract = created.body.contract;
    expect(contract.status).toBe("vigente");
    const db = adminDb();
    const property = await db.property.findUniqueOrThrow({ where: { id: contract.propertyId } });
    expect(property).toMatchObject({ administrationOnly: true, managed: true, estado: "alquilada", userId: a.admin.id });
    const detail = (await adminA.get(`rental-contracts/${contract.id}`).expect(200)).body.contract;
    expect(detail.owners.map((o: { nombre: string; percentage: string; contact: boolean }) => [o.nombre, Number(o.percentage), o.contact]))
      .toEqual([["Dueña Uno", 60, true], ["Dueño Dos", 40, false]]);
    expect(detail.owner.nombre).toBe("Dueña Uno");
    expect(detail.tenantPerson.nombre).toBe("Inquilina Nueva");
    expect(detail.guarantors.map((g: { nombre: string }) => g.nombre)).toEqual(["Garante Nuevo"]);
    expect(detail.payer.nombre).toBe("Inquilina Nueva");
    expect(detail.responsible.nombre).toBe(a.admin.nombre);
    expect(detail.deposit).toBe("420000");
    expect(detail.terms[0].commissionRate).toBe("5");
    const garante = await db.rentalPerson.findFirstOrThrow({ where: { tenantId: a.tenant.id, nombre: "Garante Nuevo" } });
    expect(garante.roles).toEqual(["garante"]);
    const activity = (await adminA.get(`rental-activity?contract_id=${contract.id}`).expect(200)).body.data.map((e: { action: string }) => e.action);
    expect(activity).toEqual(expect.arrayContaining(["contrato.creado", "contrato.activado", "garante.agregado", "condiciones.editadas"]));
  });

  it("lo mismo para el vendedor, publicable, y queda a su nombre", async () => {
    const created = await sellerA.post("rental-contracts", wizard({
      nueva_propiedad: { titulo: "Casa con patio", direccion: "Mitre 15", tipo: "casa", publicar: true },
      titularidad: { effective_date: daysFrom(-1), shares: [{ nueva: { nombre: "Dueño del vendedor" }, percentage: 100, contact: true }] },
      nuevo_inquilino: { nombre: "Inquilino del vendedor" }, nuevos_garantes: [], activar: undefined,
    })).expect(201);
    expect(created.body.contract.status).toBe("borrador");
    const property = await adminDb().property.findUniqueOrThrow({ where: { id: created.body.contract.propertyId } });
    expect(property).toMatchObject({ administrationOnly: false, estado: "pausado", userId: a.agente.id });
    const owner = await adminDb().rentalPerson.findFirstOrThrow({ where: { nombre: "Dueño del vendedor" } });
    expect(owner.createdById).toBe(a.agente.id);
    await sellerA.post(`rental-contracts/${created.body.contract.id}/activate`, { note: "Firmado en papel." }).expect(200);
  });

  it("no deja nada a medio crear si algo falla", async () => {
    const before = await counts(a.tenant.id);
    const wrongShares = { effective_date: daysFrom(-1), shares: [
      { nueva: { nombre: "Dueña que no suma" }, percentage: 60, contact: true },
      { nueva: { nombre: "Dueño que no suma" }, percentage: 30, contact: false },
    ] };
    expect((await adminA.post("rental-contracts", wizard({ titularidad: wrongShares }))).status).toBe(400);
    expect((await adminA.post("rental-contracts", wizard({ end_date: daysFrom(-10) }))).status).toBe(400);
    expect((await adminA.post("rental-contracts", wizard({ payer: { nueva: { nombre: "Pagador sin CUIT", cuit: "11111111111" }, relacion: "familiar" } }))).status).toBe(400);
    expect(await counts(a.tenant.id)).toEqual(before);
  });

  it("aísla personas entre vendedores e inmobiliarias", async () => {
    const adminPerson = (await adminA.post("clients", { nombre: "Cargada por el Admin", roles: ["propietario"] }).expect(201)).body.person.id;
    const before = await counts(a.tenant.id);
    const withAdminOwner = { effective_date: daysFrom(-1), shares: [{ person_id: adminPerson, percentage: 100, contact: true }] };
    expect((await sellerA.post("rental-contracts", wizard({ titularidad: withAdminOwner, activar: undefined }))).status).toBe(404);
    expect(await counts(a.tenant.id)).toEqual(before);
    const beforeB = await counts(b.tenant.id);
    expect((await adminB.post("rental-contracts", wizard({ titularidad: withAdminOwner, activar: undefined }))).status).toBe(404);
    expect(await counts(b.tenant.id)).toEqual(beforeB);
    expect(await counts(a.tenant.id)).toEqual(before);
  });

  it("da de alta una propiedad mínima sin publicar por defecto (B-9)", async () => {
    const hidden = (await sellerA.post("rental-properties", { titulo: "Local QA", direccion: "Belgrano 88", tipo: "local_comercial" }).expect(201)).body.property;
    expect(hidden).toMatchObject({ administrationOnly: true, estado: "privado", managed: true });
    const shown = (await adminA.post("rental-properties", { titulo: "Depto QA", direccion: "Belgrano 90", tipo: "departamento", publicar: true }).expect(201)).body.property;
    expect(shown).toMatchObject({ administrationOnly: false, estado: "pausado" });
  });
});
