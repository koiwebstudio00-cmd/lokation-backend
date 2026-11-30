import bcrypt from "bcrypt";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { runWithContext } from "../src/lib/prisma.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

/**
 * Plan 2 de Alquileres §2.2 y §3.5: eliminar (lógico), restaurar y borrar
 * definitivamente personas, y notas internas. Dos inmobiliarias, Admin,
 * Vendedor propio y ajeno.
 */
describe.runIf(DB_AVAILABLE)("Alquileres · Personas: borrado y notas", () => {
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
      patch: (p: string, data: object = {}) => agent.patch("/v1/" + p).set("x-csrf-token", csrf).send(data),
      delete: (p: string, data: object = {}) => agent.delete("/v1/" + p).set("x-csrf-token", csrf).send(data),
    };
  }

  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let adminA: Session, adminB: Session, sellerA: Session, peerA: Session;
  let own: string, renter: string;
  const ids = async (s: Session, query = "") =>
    ((await s.get(`rental-people?${query}`).expect(200)).body.data as { id: string }[]).map((p) => p.id);
  const activity = async (personId: string) =>
    ((await adminA.get(`rental-activity?person_id=${personId}`).expect(200)).body.data as { action: string; reason: string | null }[]);

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("people-del-a");
    await seedTenantWithUsers("people-del-b");
    const db = adminDb();
    await db.user.create({ data: { nombre: "Vendedor ajeno", email: "peer@people-del-a.test", passwordHash: await bcrypt.hash(TEST_PASSWORD, 10), rol: "agente", tenantId: a.tenant.id } });
    adminA = await login(a.admin.email);
    adminB = await login("admin@people-del-b.test");
    sellerA = await login(a.agente.email);
    peerA = await login("peer@people-del-a.test");
    own = (await sellerA.post("clients", { nombre: "Persona del vendedor", roles: ["propietario"] }).expect(201)).body.person.id;
    renter = (await adminA.post("clients", { nombre: "Inquilina con contrato", roles: ["inquilino"] }).expect(201)).body.person.id;
    const owner = (await adminA.post("clients", { nombre: "Dueño con contrato", roles: ["propietario"] }).expect(201)).body.person.id;
    const property = await db.property.create({ data: { tenantId: a.tenant.id, userId: a.admin.id, titulo: "depto-personas", slug: "depto-personas",
      operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS", direccion: "Calle 1" } });
    const contract = (await adminA.post("rental-contracts", { property_id: property.id, owner_person_id: owner, tenant_person_id: renter,
      start_date: daysFrom(-10), end_date: daysFrom(300), monthly_rent: "100000.00", currency: "ARS", due_day: 10 }).expect(201)).body.contract.id;
    await adminA.post(`rental-contracts/${contract}/activate`, { note: "Firmado" }).expect(200);
  });

  it("el Vendedor elimina y restaura a quien cargó; sale de las listas", async () => {
    expect((await sellerA.delete(`rental-people/${own}`, { reason: "no" })).status).toBe(400);
    expect((await peerA.delete(`rental-people/${own}`, { reason: "No es mía" })).status).toBe(404);
    expect((await adminB.delete(`rental-people/${own}`, { reason: "Otra inmobiliaria" })).status).toBe(404);
    await sellerA.delete(`rental-people/${own}`, { reason: "Cargada por error" }).expect(200);
    expect(await ids(adminA)).not.toContain(own);
    expect(await ids(adminA, "estado=eliminadas")).toEqual([own]);
    expect((await sellerA.get("rental-people?estado=eliminadas")).status).toBe(403);
    expect((await adminA.get(`rental-people/${own}`).expect(200)).body.person.deleteReason).toBe("Cargada por error");
    await sellerA.post(`rental-people/${own}/restore`).expect(200);
    expect(await ids(adminA)).toContain(own);
    expect((await activity(own)).map((e) => e.action).slice(0, 2)).toEqual(["persona.restaurada", "persona.eliminada"]);
  });

  it("no elimina a quien es parte de un contrato vigente", async () => {
    expect((await adminA.delete(`rental-people/${renter}`, { reason: "Ya no alquila" })).status).toBe(409);
  });

  it("solo el Admin borra definitivamente, y solo sin historial", async () => {
    const temp = (await sellerA.post("clients", { nombre: "Persona temporal", roles: ["garante"] }).expect(201)).body.person.id;
    await adminA.post(`rental-people/${temp}/notes`, { body: "Llamó por error" }).expect(201);
    expect((await adminA.delete(`rental-people/${temp}/permanent`, { reason: "Sin uso" })).status).toBe(409);
    await sellerA.delete(`rental-people/${temp}`, { reason: "No corresponde" }).expect(200);
    expect((await sellerA.delete(`rental-people/${temp}/permanent`, { reason: "Sin uso" })).status).toBe(403);
    await expect(runWithContext({ tenantId: a.tenant.id, userId: a.agente.id, rol: "agente" }, (tx) =>
      tx.$queryRaw`SELECT rental_person_purge(${temp}::uuid, 'Saltando la API')`)).rejects.toThrow();
    await adminA.delete(`rental-people/${temp}/permanent`, { reason: "Sin uso" }).expect(204);
    expect(await adminDb().rentalPerson.findUnique({ where: { id: temp } })).toBeNull();
    expect(await adminDb().rentalPersonNote.count({ where: { personId: temp } })).toBe(0);
    const entries = await activity(temp);
    expect(entries[0]).toMatchObject({ action: "persona.borrado_definitivo", reason: "Sin uso" });

    // Con historial (una invitación al portal), no se borra: se suprimen los datos.
    const kept = (await adminA.post("clients", { nombre: "Persona con historial", roles: ["inquilino"] }).expect(201)).body.person.id;
    await adminDb().rentalPortalInvitation.create({ data: { tenantId: a.tenant.id, personId: kept, createdById: a.admin.id,
      email: "historial@people-del-a.test", tokenHash: crypto.randomUUID(), expiresAt: new Date(Date.now() - 86_400_000) } });
    await adminA.delete(`rental-people/${kept}`, { reason: "Ya no trabaja con nosotros" }).expect(200);
    expect((await adminA.delete(`rental-people/${kept}/permanent`, { reason: "Limpieza" })).status).toBe(409);
    expect(await adminDb().rentalPerson.count({ where: { id: kept } })).toBe(1);
  });

  it("guarda notas internas con autor y permisos de edición", async () => {
    const note = (await sellerA.post(`rental-people/${own}/notes`, { body: "Prefiere que lo llamen a la tarde" }).expect(201)).body.note.id;
    const adminNote = (await adminA.post(`rental-people/${own}/notes`, { body: "Pagó siempre a tiempo" }).expect(201)).body.note.id;
    const list = (await sellerA.get(`rental-people/${own}/notes`).expect(200)).body.data as { id: string; author: string }[];
    expect(list.map((n) => n.id)).toEqual([adminNote, note]);
    expect(list[1]!.author).toBe(a.agente.nombre);
    expect((await sellerA.patch(`rental-person-notes/${adminNote}`, { body: "Cambio ajeno" })).status).toBe(403);
    await sellerA.patch(`rental-person-notes/${note}`, { body: "Prefiere WhatsApp" }).expect(200);
    await adminA.delete(`rental-person-notes/${note}`).expect(204);
    expect(((await adminA.get(`rental-people/${own}/notes`).expect(200)).body.data as { id: string }[]).map((n) => n.id)).toEqual([adminNote]);
    expect((await adminB.get(`rental-people/${own}/notes`)).status).toBe(404);
    expect((await peerA.get(`rental-people/${own}/notes`)).status).toBe(404);
    const actions = (await activity(own)).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["nota.agregada", "nota.editada", "nota.eliminada"]));
  });
});
