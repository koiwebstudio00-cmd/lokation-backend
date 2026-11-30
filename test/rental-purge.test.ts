import bcrypt from "bcrypt";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { runWithContext } from "../src/lib/prisma.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

/**
 * Plan 2 de Alquileres §2.2: borrado lógico y definitivo. Todos los que pueden
 * editar eliminan (lógico); solo Admin borra definitivamente, y solo un
 * borrador ya eliminado y sin movimientos. Dos inmobiliarias, Admin, Vendedor
 * propio y ajeno y Community.
 */
describe.runIf(DB_AVAILABLE)("Alquileres · borrado definitivo", () => {
  const app = buildTestApp();
  const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  const daysFrom = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  type Session = Awaited<ReturnType<typeof login>>;
  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const csrf = body.csrf_token as string;
    return {
      get: (p: string) => agent.get("/v1/" + p),
      post: (p: string, data: object = {}) => agent.post("/v1/" + p).set("x-csrf-token", csrf).send(data),
      delete: (p: string, data: object = {}) => agent.delete("/v1/" + p).set("x-csrf-token", csrf).send(data)
    };
  }

  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let adminA: Session, adminB: Session, sellerA: Session, peerA: Session, communityA: Session;
  let adminProperty: string, sellerProperty: string;
  let owner: string, renter: string, guarantor: string;
  let n = 0;

  const draft = async (session: Session, property: string) => {
    n += 1;
    return (await session.post("rental-contracts", {
      property_id: property, owner_person_id: owner, tenant_person_id: renter, monthly_rent: "420000.00",
      currency: "ARS", due_day: 10, start_date: daysFrom(400 * n), end_date: daysFrom(400 * n + 300)
    }).expect(201)).body.contract.id as string;
  };
  const activity = async (contractId: string) =>
    (await adminA.get(`rental-activity?contract_id=${contractId}`).expect(200)).body.data as
      { action: string; reason: string | null; changes: Record<string, { antes: unknown; despues: unknown }> }[];

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("purge-a");
    const b = await seedTenantWithUsers("purge-b");
    const db = adminDb();
    const hash = await bcrypt.hash(TEST_PASSWORD, 10);
    await db.user.create({ data: { nombre: "Vendedor ajeno", email: "peer@purge-a.test", passwordHash: hash, rol: "agente", tenantId: a.tenant.id } });
    await db.user.create({ data: { nombre: "Community", email: "community@purge-a.test", passwordHash: hash, rol: "community", tenantId: a.tenant.id } });
    const property = (userId: string, slug: string) => db.property.create({ data: { tenantId: a.tenant.id, userId,
      titulo: slug, slug, operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS", direccion: `Calle ${slug} 123` } });
    adminProperty = (await property(a.admin.id, "purga-admin")).id;
    sellerProperty = (await property(a.agente.id, "purga-vendedor")).id;
    adminA = await login(a.admin.email);
    adminB = await login(b.admin.email);
    sellerA = await login(a.agente.email);
    peerA = await login("peer@purge-a.test");
    communityA = await login("community@purge-a.test");
    owner = (await sellerA.post("clients", { nombre: "Dueña", roles: ["propietario"] }).expect(201)).body.person.id;
    renter = (await sellerA.post("clients", { nombre: "Inquilina", roles: ["inquilino"] }).expect(201)).body.person.id;
    guarantor = (await sellerA.post("clients", { nombre: "Garante", roles: ["garante"] }).expect(201)).body.person.id;
  });

  it("borra definitivamente un borrador eliminado y deja una entrada en la actividad", async () => {
    const id = await draft(adminA, adminProperty);
    await adminA.post(`rental-contracts/${id}/guarantors`, { personId: guarantor }).expect(201);
    const doc = await adminDb().rentalDocument.create({ data: { tenantId: a.tenant.id, contractId: id, uploadedById: a.admin.id,
      title: "Borrador firmado", kind: "contrato", visibility: "interna", storageKey: `${a.tenant.id}/rental-documents/${id}/${crypto.randomUUID()}.pdf`, size: 10 } });

    // Sin eliminar antes, no se borra.
    expect((await adminA.delete(`rental-contracts/${id}/permanent`, { reason: "Cargado dos veces" })).status).toBe(409);
    await adminA.delete(`rental-contracts/${id}`, { reason: "Cargado dos veces" }).expect(200);
    expect((await adminA.delete(`rental-contracts/${id}/permanent`, { reason: "no" })).status).toBe(400);
    expect((await adminB.delete(`rental-contracts/${id}/permanent`, { reason: "Otra inmobiliaria" })).status).toBe(404);
    await adminA.delete(`rental-contracts/${id}/permanent`, { reason: "Cargado dos veces" }).expect(204);

    const db = adminDb();
    expect(await db.rentalContract.findUnique({ where: { id } })).toBeNull();
    expect(await db.rentalDocument.findUnique({ where: { id: doc.id } })).toBeNull();
    expect(await db.rentalGuarantor.count({ where: { contractId: id } })).toBe(0);
    const entries = await activity(id);
    expect(entries.map((e) => e.action)).toEqual(["contrato.borrado_definitivo", "contrato.eliminado", "documento.subido", "garante.agregado", "contrato.creado"]);
    expect(entries[0]!.reason).toBe("Cargado dos veces");
    expect(entries[0]!.changes.monthly_rent).toEqual({ antes: 420000, despues: null });
    expect((await adminA.get(`rental-contracts/${id}`)).status).toBe(404);
  });

  it("solo Admin borra definitivamente; Vendedor y Community no", async () => {
    const own = await draft(sellerA, sellerProperty);
    await sellerA.delete(`rental-contracts/${own}`, { reason: "Lo cargué mal" }).expect(200);
    expect((await sellerA.delete(`rental-contracts/${own}/permanent`, { reason: "Lo cargué mal" })).status).toBe(403);
    expect((await peerA.delete(`rental-contracts/${own}/permanent`, { reason: "No es mío" })).status).toBe(403);
    expect((await communityA.delete(`rental-contracts/${own}/permanent`, { reason: "Community" })).status).toBe(403);
    // La base también lo impide aunque la API no lo validara.
    await expect(runWithContext({ tenantId: a.tenant.id, userId: a.agente.id, rol: "agente" }, (tx) =>
      tx.$queryRaw`SELECT rental_contract_purge(${own}::uuid, 'Saltando la API')`)).rejects.toThrow();
    await expect(runWithContext({ tenantId: a.tenant.id, userId: a.agente.id, rol: "agente" }, (tx) =>
      tx.$executeRaw`DELETE FROM rental_contracts WHERE id = ${own}::uuid`)).rejects.toThrow();
    expect(await adminDb().rentalContract.count({ where: { id: own } })).toBe(1);
    // El Admin sí puede, sobre el borrador que eliminó el vendedor.
    await adminA.delete(`rental-contracts/${own}/permanent`, { reason: "Pedido del vendedor" }).expect(204);
  });

  it("no borra definitivamente lo que tiene movimientos", async () => {
    const id = await draft(adminA, adminProperty);
    await adminA.delete(`rental-contracts/${id}`, { reason: "Para probar cargos" }).expect(200);
    await adminDb().rentalCharge.create({ data: { tenantId: a.tenant.id, contractId: id, createdById: a.admin.id,
      period: new Date(`${today.slice(0, 7)}-01T00:00:00Z`), dueDate: new Date(`${today}T00:00:00Z`), amount: 1, currency: "ARS", concept: "QA" } });
    expect((await adminA.delete(`rental-contracts/${id}/permanent`, { reason: "Tiene un cargo" })).status).toBe(409);
    expect(await adminDb().rentalContract.count({ where: { id } })).toBe(1);
  });
});
