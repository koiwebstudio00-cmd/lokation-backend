import bcrypt from "bcrypt";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

/**
 * Plan de Alquileres, Etapa 4: Personas (B-8). Filtro por rol con saldo y
 * portal, ficha con contratos e inmuebles con porcentaje, pagos por persona y
 * alcance del Vendedor (propias y partes de sus contratos, nunca de otros).
 */
describe.runIf(DB_AVAILABLE)("Alquileres · personas", () => {
  const app = buildTestApp();
  const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  type Session = Awaited<ReturnType<typeof login>>;
  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const csrf = body.csrf_token as string;
    return {
      get: (p: string) => agent.get("/v1/" + p),
      post: (p: string, data: object = {}) => agent.post("/v1/" + p).set("x-csrf-token", csrf).send(data),
    };
  }
  type Person = { id: string; nombre: string; roles: string[]; vigentes: number; saldo: { currency: string; amount: string }[]; portal: string | null };
  const names = (rows: Person[]) => rows.map((p) => p.nombre).sort();
  const monthsAgo = (n: number) => {
    const d = new Date(`${today.slice(0, 7)}-01T12:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - n);
    return d.toISOString().slice(0, 7);
  };

  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let adminA: Session, sellerA: Session, peerA: Session, adminB: Session;
  let owner: string, renter: string, coOwner: string, guarantor: string, sellerRenter: string, contract: string, sellerContract: string;
  let charges: string[];

  async function rental(session: Session, propertyId: string, ownerId: string, renterId: string) {
    const id = (await session.post("rental-contracts", { property_id: propertyId, owner_person_id: ownerId, tenant_person_id: renterId,
      start_date: `${monthsAgo(3)}-01`, end_date: `${Number(today.slice(0, 4)) + 2}-12-31`, monthly_rent: "400000.00", currency: "ARS", due_day: 5,
      activar: { note: "Contrato firmado." } }).expect(201)).body.contract.id as string;
    const ids: string[] = [];
    for (const n of [2, 1]) ids.push((await session.post(`rental-contracts/${id}/charges`, { period: monthsAgo(n) }).expect(201)).body.charge.id);
    return { id, ids };
  }

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("people-a");
    b = await seedTenantWithUsers("people-b");
    const db = adminDb();
    await db.user.create({ data: { nombre: "Vendedor ajeno", email: "peer@people-a.test", passwordHash: await bcrypt.hash(TEST_PASSWORD, 10), rol: "agente", tenantId: a.tenant.id } });
    const property = (userId: string, slug: string) => db.property.create({ data: { tenantId: a.tenant.id, userId, titulo: slug, slug,
      operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS" } });
    adminA = await login(a.admin.email);
    sellerA = await login(a.agente.email);
    peerA = await login("peer@people-a.test");
    adminB = await login(b.admin.email);
    const person = async (s: Session, nombre: string, roles: string[]) => (await s.post("clients", { nombre, roles }).expect(201)).body.person.id as string;
    owner = await person(adminA, "Ana Propietaria", ["propietario"]);
    coOwner = await person(adminA, "Carlos Condómino", ["propietario"]);
    renter = await person(adminA, "Iván Inquilino", ["inquilino"]);
    guarantor = await person(adminA, "Gabriela Garante", ["garante"]);
    await person(adminA, "Pedro Sin Contrato", ["inquilino"]);
    const adminProperty = await property(a.admin.id, "personas-admin");
    ({ id: contract, ids: charges } = await rental(adminA, adminProperty.id, owner, renter));
    // Titularidad compartida 60/40.
    const [version] = await db.$queryRaw<{ id: string }[]>`INSERT INTO rental_ownership_versions (tenant_id, property_id, effective_date, created_by)
      VALUES (${a.tenant.id}::uuid, ${adminProperty.id}::uuid, ${`${monthsAgo(3)}-01`}::date, ${a.admin.id}::uuid) RETURNING id`;
    await db.$executeRaw`INSERT INTO rental_owner_shares (tenant_id, version_id, person_id, percentage, capacity, contact) VALUES
      (${a.tenant.id}::uuid, ${version!.id}::uuid, ${owner}::uuid, 60, 'titular', true),
      (${a.tenant.id}::uuid, ${version!.id}::uuid, ${coOwner}::uuid, 40, 'condómino', false)`;
    // Contrato del Vendedor con un garante que cargó el Admin.
    const sOwner = await person(sellerA, "Sofía Dueña Vendedor", ["propietario"]);
    sellerRenter = await person(sellerA, "Tomás Inquilino Vendedor", ["inquilino"]);
    sellerContract = (await rental(sellerA, (await property(a.agente.id, "personas-vendedor")).id, sOwner, sellerRenter)).id;
    await db.rentalGuarantor.create({ data: { contractId: sellerContract, personId: guarantor, tenantId: a.tenant.id } });
    await person(adminB, "Persona de otra inmobiliaria", ["inquilino"]);
  });

  it("filtra inquilinos con su saldo exigible, contratos vigentes y estado del portal", async () => {
    const { body } = await adminA.get("rental-people?role=inquilino").expect(200);
    const rows = body.data as Person[];
    expect(names(rows)).toEqual(["Iván Inquilino", "Pedro Sin Contrato", "Tomás Inquilino Vendedor"]);
    expect(rows.every((p) => p.roles.includes("inquilino"))).toBe(true);
    const ivan = rows.find((p) => p.id === renter)!;
    expect(ivan.vigentes).toBe(1);
    expect(ivan.saldo).toEqual([{ currency: "ARS", amount: "1200000.00" }]);
    expect(ivan.portal).toBe("sin_invitar");
    expect(rows.find((p) => p.nombre === "Pedro Sin Contrato")!.saldo).toEqual([]);

    // Al cobrar un período, el saldo baja.
    await adminA.post(`rental-contracts/${contract}/payments`, { charge_ids: [charges[0]], amount: "400000.00", paid_at: today,
      method: "efectivo", idempotency_key: crypto.randomUUID() }).expect(201);
    const after = (await adminA.get("rental-people?role=inquilino").expect(200)).body.data as Person[];
    expect(after.find((p) => p.id === renter)!.saldo).toEqual([{ currency: "ARS", amount: "800000.00" }]);

    const all = (await adminA.get("rental-people?role=alquiler").expect(200)).body.data as Person[];
    expect(all.map((p) => p.nombre)).toContain("Gabriela Garante");
    expect((await adminA.get("rental-people?role=garante").expect(200)).body.data.map((p: Person) => p.nombre)).toEqual(["Gabriela Garante"]);
  });

  it("muestra los inmuebles del propietario con porcentaje y sus liquidaciones", async () => {
    const { body } = await adminA.get(`rental-people/${coOwner}/rentals`).expect(200);
    expect(body.properties).toEqual([expect.objectContaining({ titulo: "personas-admin", percentage: "40.00", capacity: "condómino", contract_id: contract })]);
    expect(body.contracts).toEqual([expect.objectContaining({ id: contract, percentage: "40.00", propietario: false, inquilino: false })]);
    const ana = (await adminA.get(`rental-people/${owner}/rentals`).expect(200)).body;
    expect(ana.contracts[0]).toMatchObject({ id: contract, propietario: true, percentage: "60.00" });

    await adminA.post(`rental-charges/${charges[0]}/settlements`, { commission: "40000.00", expenses: "0.00", note: "Liquidación" }).expect(201);
    const settlements = (await adminA.get(`rental-settlements?person_id=${coOwner}`).expect(200)).body;
    expect(settlements.meta.total).toBe(1);
    expect((await adminA.get(`rental-settlements?person_id=${renter}`).expect(200)).body.meta.total).toBe(0);

    const iv = (await adminA.get(`rental-people/${renter}/rentals`).expect(200)).body;
    expect(iv.contracts[0]).toMatchObject({ inquilino: true, saldo: "800000.00" });
    const payments = (await adminA.get(`rental-payments?person_id=${renter}`).expect(200)).body;
    expect(payments.meta.total).toBe(1);
    expect((await adminA.get(`rental-payments?person_id=${owner}`).expect(200)).body.meta.total).toBe(0);
  });

  it("el Vendedor ve sus personas y las de sus contratos, nunca las de otros vendedores", async () => {
    await adminDb().$executeRaw`INSERT INTO fic_profiles (person_id, tenant_id, dni) VALUES (${guarantor}::uuid, ${a.tenant.id}::uuid, '27999888')`;
    const seller = (await sellerA.get("rental-people?role=alquiler").expect(200)).body.data as (Person & { dni: string | null })[];
    // El garante que cargó el Admin se ve sin DNI ni CUIT; el Admin sí los ve.
    expect(seller.find((p) => p.id === guarantor)!.dni).toBeNull();
    expect(((await adminA.get("rental-people?role=garante").expect(200)).body.data[0] as { dni: string }).dni).toBe("27999888");
    expect(names(seller)).toEqual(["Gabriela Garante", "Sofía Dueña Vendedor", "Tomás Inquilino Vendedor"]);
    expect(seller.every((p) => p.portal === null)).toBe(true);
    await sellerA.get(`rental-people/${guarantor}`).expect(200);
    await sellerA.get(`rental-people/${renter}`).expect(404);
    await sellerA.get(`rental-people/${renter}/rentals`).expect(404);
    expect((await sellerA.get(`rental-payments?person_id=${renter}`).expect(200)).body.meta.total).toBe(0);
    // El garante cargado por el Admin solo muestra el contrato del Vendedor.
    const g = (await sellerA.get(`rental-people/${guarantor}/rentals`).expect(200)).body;
    expect(g.contracts.map((c: { id: string }) => c.id)).toEqual([sellerContract]);

    expect((await peerA.get("rental-people?role=alquiler").expect(200)).body.data).toEqual([]);
    await peerA.get(`rental-people/${sellerRenter}`).expect(404);
    await peerA.get(`rental-people/${guarantor}/rentals`).expect(404);
    // El directorio comercial conserva su alcance: el Vendedor no ve al garante ajeno ahí.
    expect(names((await sellerA.get("clients").expect(200)).body.data)).toEqual(["Sofía Dueña Vendedor", "Tomás Inquilino Vendedor"]);
  });

  it("aísla las personas entre inmobiliarias y busca por DNI o CUIT", async () => {
    expect(names((await adminB.get("rental-people?role=alquiler").expect(200)).body.data)).toEqual(["Persona de otra inmobiliaria"]);
    await adminB.get(`rental-people/${renter}`).expect(404);
    await adminB.get(`rental-people/${renter}/rentals`).expect(404);
    expect((await adminB.get(`rental-settlements?person_id=${coOwner}`).expect(200)).body.meta.total).toBe(0);

    await adminDb().$executeRaw`INSERT INTO fic_profiles (person_id, tenant_id, dni, cuit) VALUES (${renter}::uuid, ${a.tenant.id}::uuid, '30111222', '20301112229')`;
    const byDni = (await adminA.get("rental-people?q=30.111.222").expect(200)).body.data as (Person & { dni: string })[];
    expect(byDni.map((p) => p.id)).toEqual([renter]);
    expect(byDni[0]!.dni).toBe("30111222");
    expect((await adminA.get("rental-people?q=20-30111222-9").expect(200)).body.data.map((p: Person) => p.id)).toEqual([renter]);
    expect((await adminB.get("rental-people?q=30111222").expect(200)).body.data).toEqual([]);
  });

  it("proyecta los contactos de los participantes y conserva el alcance de la ficha administrativa", async () => {
    const db = adminDb();
    await db.rentalPerson.update({ where: { id: sellerRenter }, data: { telefono: "381 555 1234" } });
    await db.fic_profiles.create({ data: { tenant_id: a.tenant.id, person_id: sellerRenter, same_phone: true } });
    await db.rentalPerson.update({ where: { id: guarantor }, data: { email: "garante@example.test" } });
    await db.fic_profiles.upsert({ where: { person_id: guarantor },
      create: { tenant_id: a.tenant.id, person_id: guarantor, whatsapp: "+5493815559999" }, update: { whatsapp: "+5493815559999" } });
    await db.fic_payers.create({ data: { person_id: coOwner, tenant_id: a.tenant.id, contract_id: sellerContract, created_by: a.admin.id } });
    const path = `rental-contracts/${sellerContract}`;
    const contacts = (await sellerA.get(path).expect(200)).body.contract.contacts;
    expect(contacts).toEqual(expect.arrayContaining([
      { id: sellerRenter, email: null, telefono: "381 555 1234", whatsapp: "381 555 1234" },
      { id: guarantor, email: "garante@example.test", telefono: null, whatsapp: null },
      expect.objectContaining({ id: coOwner })
    ]));
    expect((await adminA.get(path).expect(200)).body.contract.contacts).toContainEqual(
      { id: guarantor, email: "garante@example.test", telefono: null, whatsapp: "+5493815559999" });
    const shared = (await adminA.get(`rental-contracts/${contract}`).expect(200)).body.contract.contacts;
    expect(shared.map((p: { id: string }) => p.id).sort()).toEqual([owner, coOwner, renter].sort());
    await peerA.get(path).expect(404);
    await adminB.get(path).expect(404);
  });
});
