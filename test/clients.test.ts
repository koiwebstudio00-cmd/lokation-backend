import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { runWithContext } from "../src/lib/prisma.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Clientes unificados", () => {
  const app = buildTestApp();
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: typeof a;
  let adminA: ReturnType<typeof request.agent>;
  let adminB: ReturnType<typeof request.agent>;
  let agentA: ReturnType<typeof request.agent>;
  let csrf: string;
  let csrfB: string;
  let personId: string;
  let leadId: string;
  let foreignLead: string;
  let contractId: string;
  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("client-a"); b = await seedTenantWithUsers("client-b");
    adminA = request.agent(app); adminB = request.agent(app); agentA = request.agent(app);
    csrf = (await adminA.post("/v1/auth/login").send({ email: a.admin.email, password: TEST_PASSWORD })).body.csrf_token;
    csrfB = (await adminB.post("/v1/auth/login").send({ email: b.admin.email, password: TEST_PASSWORD })).body.csrf_token;
    await agentA.post("/v1/auth/login").send({ email: a.agente.email, password: TEST_PASSWORD });
    const db = adminDb();
    personId = (await db.rentalPerson.create({ data: { tenantId: a.tenant.id, createdById: a.admin.id, nombre: "Cliente previo", roles: ["propietario"] } })).id;
    const renter = await db.rentalPerson.create({ data: { tenantId: a.tenant.id, createdById: a.admin.id, nombre: "Inquilino previo", roles: ["inquilino"] } });
    const property = await db.property.create({ data: { tenantId: a.tenant.id, userId: a.admin.id, slug: "client-property", titulo: "Propiedad cliente", operacion: "alquiler", tipo: "departamento", precio: 1000, moneda: "ARS" } });
    contractId = (await db.rentalContract.create({ data: { tenantId: a.tenant.id, createdById: a.admin.id, propertyId: property.id, ownerPersonId: personId, tenantPersonId: renter.id, startDate: new Date("2026-01-01"), endDate: new Date("2027-12-31"), monthlyRent: 1000, currency: "ARS", dueDay: 10 } })).id;
    leadId = (await db.lead.create({ data: { tenantId: a.tenant.id, nombre: "Operación local", mensaje: "Venta de prueba", canal: "manual", propertyId: property.id } })).id;
    foreignLead = (await db.lead.create({ data: { tenantId: b.tenant.id, nombre: "Operación ajena", mensaje: "Privada", canal: "manual" } })).id;
  });
  it("la bóveda filtra documentos sin exponer otra inmobiliaria ni claves privadas", async () => {
    const doc = await adminDb().rentalDocument.create({ data: { tenantId: a.tenant.id,
      contractId, uploadedById: a.admin.id, title: "Contrato bóveda", kind: "contrato",
      visibility: "interna", storageKey: "private-test-key", size: 100 } });
    const found = await adminA.get("/v1/rental-documents?q=previo&kind=contrato&visibility=interna");
    expect(found.status).toBe(200);
    expect(found.body.meta.total).toBe(1);
    expect(found.body.data[0].id).toBe(doc.id);
    expect(found.body.data[0].storageKey).toBeUndefined();
    expect((await adminA.get("/v1/rental-documents?kind=inventario")).body.meta.total).toBe(0);
    expect((await adminB.get("/v1/rental-documents")).body.meta.total).toBe(0);
    expect((await adminB.get(`/v1/rental-documents/${doc.id}/content`)).status).toBe(404);
    const agentVault = await agentA.get("/v1/rental-documents");
    expect(agentVault.status).toBe(200);
    expect(agentVault.body.data).toEqual([]);
    expect((await adminA.get("/v1/rental-documents?page=0")).status).toBe(400);
  });
  it("amplía roles sin cambiar identidad ni perder contratos", async () => {
    const updated = await adminA.patch(`/v1/clients/${personId}`).set("x-csrf-token", csrf).send({ roles: ["propietario", "comprador"] });
    expect(updated.status).toBe(200);
    const detail = await adminA.get(`/v1/clients/${personId}`);
    expect(detail.body.person.id).toBe(personId);
    expect(detail.body.person.ownedContracts.map((c: { id: string }) => c.id)).toContain(contractId);
    expect((await adminA.get(`/v1/rental-people/${personId}`)).body.person.id).toBe(personId);
    const list = await adminA.get("/v1/clients?role=comprador&q=previo");
    expect(list.body.data.map((p: { id: string }) => p.id)).toEqual([personId]);
    expect((await adminA.get("/v1/clients?role=otro-invalido")).status).toBe(400);
    const created = await adminA.post("/v1/clients").set("x-csrf-token", csrf).send({ nombre: "Comprador nuevo", roles: ["comprador"] });
    expect(created.status).toBe(201);
  });
  it("mantiene en Personas los contactos comerciales con sus consultas y permisos originales", async () => {
    const person = (await adminA.post("/v1/clients").set("x-csrf-token", csrf)
      .send({ nombre: "Contacto histórico", roles: ["contacto"] }).expect(201)).body.person;
    const search = "/v1/rental-people?q=histórico";
    expect((await adminA.get(search).expect(200)).body.data).toMatchObject([{ id: person.id, roles: ["contacto"] }]);
    expect((await adminA.get(search + "&role=alquiler").expect(200)).body.data).toHaveLength(0);
    expect((await adminB.get(search).expect(200)).body.data).toHaveLength(0);
    expect((await agentA.get(search).expect(200)).body.data).toHaveLength(0);
    await adminA.post(`/v1/clients/${person.id}/operations`).set("x-csrf-token", csrf).send({ lead_id: leadId }).expect(201);
    const detail = (await adminA.get(`/v1/rental-people/${person.id}`).expect(200)).body.person;
    expect(detail.commercialLinks).toMatchObject([{ lead: { id: leadId } }]);
    await adminA.delete(`/v1/clients/${person.id}/operations/${leadId}`).set("x-csrf-token", csrf).expect(200);
  });
  it("vincula de forma idempotente, permite volver desde operación y conserva el original al desvincular", async () => {
    for (let i = 0; i < 2; i++) expect((await adminA.post(`/v1/clients/${personId}/operations`).set("x-csrf-token", csrf).send({ lead_id: leadId })).status).toBe(201);
    expect((await adminA.get(`/v1/clients/${personId}`)).body.person.commercialLinks).toHaveLength(1);
    expect((await adminA.get(`/v1/clients/operations/${leadId}/people`)).body.data[0].person.id).toBe(personId);
    expect((await adminA.get(`/v1/clients/${personId}/operation-candidates`)).body.meta.total).toBe(0);
    expect((await adminA.delete(`/v1/clients/${personId}/operations/${leadId}`).set("x-csrf-token", csrf)).status).toBe(200);
    expect(await adminDb().lead.findUnique({ where: { id: leadId } })).not.toBeNull();
    expect((await adminA.get(`/v1/clients/${personId}`)).body.person.commercialLinks).toHaveLength(0);
    expect((await adminA.get(`/v1/clients/${personId}/operation-candidates?q=local`)).body.data[0].id).toBe(leadId);
  });
  it("rechaza vínculos cruzados en API, RLS y claves compuestas", async () => {
    expect((await adminA.post(`/v1/clients/${personId}/operations`).set("x-csrf-token", csrf).send({ lead_id: foreignLead })).status).toBe(404);
    expect((await adminB.get(`/v1/clients/${personId}`)).status).toBe(404);
    expect((await adminB.get(`/v1/clients/${personId}/operation-candidates`)).status).toBe(404);
    expect((await adminB.get(`/v1/clients/operations/${leadId}/people`)).status).toBe(404);
    expect((await adminB.delete(`/v1/clients/${personId}/operations/${leadId}`).set("x-csrf-token", csrfB)).status).toBe(404);
    await expect(adminDb().clientOperation.create({ data: { personId, leadId: foreignLead, tenantId: a.tenant.id } })).rejects.toThrow();
    await adminA.post(`/v1/clients/${personId}/operations`).set("x-csrf-token", csrf).send({ lead_id: leadId });
    expect(await runWithContext({ tenantId: b.tenant.id, userId: b.admin.id, rol: "admin" }, (tx) => tx.clientOperation.findMany())).toHaveLength(0);
    await expect(runWithContext({ tenantId: b.tenant.id, userId: b.admin.id, rol: "admin" }, (tx) => tx.clientOperation.create({ data: { personId, leadId, tenantId: a.tenant.id } }))).rejects.toThrow();
  });
  it("limita el directorio del vendedor a sus clientes y no da permisos de portal por un rol comercial", async () => {
    expect((await request(app).get("/v1/clients")).status).toBe(401);
    expect((await agentA.get("/v1/clients").expect(200)).body.data).toEqual([]);
    expect((await agentA.get(`/v1/clients/${personId}/operation-candidates`)).status).toBe(403);
    expect((await adminA.get(`/v1/rental-people/${personId}/portal-access`)).body.access).toBeNull();
  });
});
