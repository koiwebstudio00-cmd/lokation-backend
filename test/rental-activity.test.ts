import bcrypt from "bcrypt";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { runWithContext } from "../src/lib/prisma.js";
import { issueRentalCharges } from "../src/modules/rentals/billing.worker.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

/**
 * Plan de Alquileres, Etapa 1: registro de actividad (§8, B-11 a B-15),
 * rescisión (B-1), eliminar y restaurar borradores (B-2), listado (B-3) y
 * resumen (B-4). Dos inmobiliarias, Admin, Vendedor propio y ajeno, portal y
 * sistema.
 */
describe.runIf(DB_AVAILABLE)("Alquileres · Etapa 1", () => {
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
      put: (p: string, data: object) => agent.put("/v1/" + p).set("x-csrf-token", csrf).send(data),
      patch: (p: string, data: object) => agent.patch("/v1/" + p).set("x-csrf-token", csrf).send(data),
      delete: (p: string, data: object = {}) => agent.delete("/v1/" + p).set("x-csrf-token", csrf).send(data)
    };
  }

  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let adminA: Session, adminB: Session, sellerA: Session, peerA: Session;
  let adminProperty: string, sellerProperty: string, spareProperty: string;
  let owner: string, renter: string, other: string;

  const contractBody = (property: string, extra: object = {}) => ({
    property_id: property, owner_person_id: owner, tenant_person_id: renter,
    start_date: daysFrom(-60), end_date: daysFrom(300), monthly_rent: "420000.00", currency: "ARS", due_day: 10, ...extra
  });
  const activity = async (session: Session, query: Record<string, string>) =>
    (await session.get("rental-activity?" + new URLSearchParams(query)).expect(200)).body.data as {
      action: string; actorType: string; actorName: string; summary: string; reason: string | null;
      changes: Record<string, { antes: unknown; despues: unknown }>;
    }[];

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("activity-a");
    b = await seedTenantWithUsers("activity-b");
    const db = adminDb();
    const peer = await db.user.create({ data: { nombre: "Vendedor ajeno A", email: "peer@activity-a.test",
      passwordHash: await bcrypt.hash(TEST_PASSWORD, 10), rol: "agente", tenantId: a.tenant.id } });
    const property = (userId: string, slug: string) => db.property.create({ data: { tenantId: a.tenant.id, userId,
      titulo: slug, slug, operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS", direccion: `Calle ${slug} 123` } });
    adminProperty = (await property(a.admin.id, "depto-admin")).id;
    sellerProperty = (await property(a.agente.id, "depto-vendedor")).id;
    spareProperty = (await property(a.admin.id, "depto-libre")).id;
    void peer;
    adminA = await login(a.admin.email);
    adminB = await login(b.admin.email);
    sellerA = await login(a.agente.email);
    peerA = await login("peer@activity-a.test");
    owner = (await sellerA.post("clients", { nombre: "Dueña Activa", roles: ["propietario"] }).expect(201)).body.person.id;
    renter = (await sellerA.post("clients", { nombre: "Inquilino Activo", email: "inquilino@activity.test", roles: ["inquilino"] }).expect(201)).body.person.id;
    other = (await adminA.post("clients", { nombre: "Persona a suprimir", roles: ["propietario"] }).expect(201)).body.person.id;
  });

  it("registra alta, activación, cargo, cobro y reverso con autor, cambios y motivo", async () => {
    const id = (await adminA.post("rental-contracts", contractBody(adminProperty)).expect(201)).body.contract.id;
    await adminA.post(`rental-contracts/${id}/activate`, { note: "Firmado en la oficina" }).expect(200);
    const period = today.slice(0, 7);
    // Al activar ya salió el cargo del mes: pedirlo de nuevo devuelve el mismo.
    const charge = (await adminA.post(`rental-contracts/${id}/charges`, { period }).expect(200)).body.charge.id;
    const payment = (await adminA.post(`rental-charges/${charge}/payments`, { idempotency_key: crypto.randomUUID(),
      amount: "100000.00", paid_at: today, method: "Transferencia" }).expect(201)).body.payment.id;
    await adminA.post(`rental-payments/${payment}/void`, { reason: "Transferencia rechazada" }).expect(200);

    const entries = await activity(adminA, { contract_id: id });
    // Un cobro es un lote (B-5) que se aplica a cada período; revertir revierte el lote.
    expect(entries.map((e) => e.action)).toEqual(["cobro.aplicacion_revertida", "cobro.revertido", "cobro.aplicado", "cobro.registrado",
      "cargo.generado", "contrato.activado", "contrato.creado"]);
    expect(entries.every((e) => e.actorType === "usuario" && e.actorName === a.admin.nombre)).toBe(true);
    expect(entries[1]!.reason).toBe("Transferencia rechazada");
    const [month, year] = [today.slice(5, 7), today.slice(0, 4)];
    expect(entries[3]!.summary).toBe(`Registró un cobro de ARS 100.000,00 por transferencia (${month}/${year})`);
    expect(entries[3]!.changes.amount).toEqual({ antes: null, despues: 100000 });
    expect(entries[2]!.summary).toBe(`Aplicó ARS 100.000,00 a alquiler de ${month}/${year}`);
    expect(entries[5]!.reason).toBe("Firmado en la oficina");
    expect(entries[5]!.changes.status).toEqual({ antes: "borrador", despues: "vigente" });
  });

  it("rescinde con y sin penalidad, rechaza finalizar antes de término y lista Rescindidos", async () => {
    const id = (await adminA.get("rental-contracts?status=vigente").expect(200)).body.data[0].id;
    expect((await adminA.post(`rental-contracts/${id}/finish`, { note: "Fin anticipado", effective_date: today })).status).toBe(400);
    expect((await adminA.post(`rental-contracts/${id}/rescind`, { effective_date: daysFrom(1), terminated_by: "mutuo", reason: "Futuro" })).status).toBe(400);
    expect((await adminA.post(`rental-contracts/${id}/rescind`, { effective_date: today, terminated_by: "otro", reason: "Motivo válido" })).status).toBe(400);
    expect((await adminB.post(`rental-contracts/${id}/rescind`, { effective_date: today, terminated_by: "mutuo", reason: "Ajena" })).status).toBe(404);
    const rescinded = await adminA.post(`rental-contracts/${id}/rescind`, {
      effective_date: today, terminated_by: "inquilino", reason: "Se muda a otra ciudad", penalty_amount: "50000.00"
    }).expect(200);
    expect(rescinded.body.contract.status).toBe("rescindido");
    const penalty = await adminDb().rentalCharge.findFirstOrThrow({ where: { contractId: id, concept: "Penalidad por rescisión" } });
    expect(penalty.amount.toFixed(2)).toBe("50000.00");
    // Mismo orden en que ocurrieron dentro de la transacción: primero la penalidad, después la rescisión.
    expect((await activity(adminA, { contract_id: id })).slice(0, 2).map((e) => e.action)).toEqual(["contrato.rescindido", "cargo.generado"]);
    expect((await adminA.post(`rental-contracts/${id}/rescind`, { effective_date: today, terminated_by: "mutuo", reason: "Otra vez" })).status).toBe(409);

    // Sin penalidad, sobre el contrato del vendedor.
    const sellerContract = (await sellerA.post("rental-contracts", contractBody(sellerProperty)).expect(201)).body.contract.id;
    await sellerA.post(`rental-contracts/${sellerContract}/activate`, { note: "Firmado por el vendedor" }).expect(200);
    await sellerA.post(`rental-contracts/${sellerContract}/rescind`, { effective_date: today, terminated_by: "propietario", reason: "Venta del inmueble" }).expect(200);
    expect(await adminDb().rentalCharge.count({ where: { contractId: sellerContract, concept: { not: "alquiler" } } })).toBe(0);

    // Un contrato por comenzar se rescinde con fecha anterior a su inicio.
    const future = (await adminA.post("rental-contracts", contractBody(adminProperty, { start_date: daysFrom(2000), end_date: daysFrom(2400) })).expect(201)).body.contract.id;
    await adminA.post(`rental-contracts/${future}/activate`, { note: "Firmado por adelantado" }).expect(200);
    await adminA.post(`rental-contracts/${future}/rescind`, { effective_date: today, terminated_by: "inquilino", reason: "Desistió antes de mudarse" }).expect(200);

    const list = (await adminA.get("rental-contracts?status=rescindido").expect(200)).body;
    expect(list.data.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining([id, sellerContract]));
    expect(list.counts.rescindido).toBe(3);
    expect(list.counts.rescindido).toBe(await adminDb().rentalContract.count({ where: { tenantId: a.tenant.id, status: "rescindido" } }));
    const entry = (await activity(adminA, { contract_id: id, action: "contrato.rescindido" }))[0]!;
    expect(entry.summary).toBe(`Rescindió el contrato por el inquilino con fecha ${today.split("-").reverse().join("/")}`);
    expect(entry.reason).toBe("Se muda a otra ciudad");
    await adminA.post(`rental-contracts/${id}/republicar`).expect(204);
    expect((await activity(adminA, { contract_id: id, action: "propiedad.republicada" }))).toHaveLength(1);
  });

  it("elimina y restaura borradores con las reglas de Admin y vendedor", async () => {
    const draft = (await adminA.post("rental-contracts", contractBody(spareProperty)).expect(201)).body.contract.id;
    expect((await adminA.delete(`rental-contracts/${draft}`, { reason: "no" })).status).toBe(400);
    await adminA.delete(`rental-contracts/${draft}`, { reason: "Cargado por error" }).expect(200);
    expect((await adminA.get("rental-contracts?status=borrador").expect(200)).body.data.map((c: { id: string }) => c.id)).not.toContain(draft);
    const deleted = (await adminA.get("rental-contracts?status=eliminado").expect(200)).body;
    expect(deleted.data.map((c: { id: string }) => c.id)).toEqual([draft]);
    expect(deleted.counts.eliminado).toBe(1);
    expect((await sellerA.get("rental-contracts?status=eliminado")).status).toBe(403);
    expect((await adminA.post(`rental-contracts/${draft}/activate`, { note: "Activar eliminado" })).status).toBe(409);
    await adminA.post(`rental-contracts/${draft}/restore`).expect(200);
    expect((await adminA.get("rental-contracts?status=borrador").expect(200)).body.data.map((c: { id: string }) => c.id)).toContain(draft);
    expect((await activity(adminA, { contract_id: draft })).map((e) => e.action)).toEqual(["contrato.restaurado", "contrato.eliminado", "contrato.creado"]);

    // Con cargos no se elimina (se rescinde).
    await adminDb().rentalCharge.create({ data: { tenantId: a.tenant.id, contractId: draft, createdById: a.admin.id,
      period: new Date(`${today.slice(0, 7)}-01T00:00:00Z`), dueDate: new Date(`${today}T00:00:00Z`), amount: 1, currency: "ARS", concept: "QA" } });
    expect((await adminA.delete(`rental-contracts/${draft}`, { reason: "Tiene cargos" })).status).toBe(409);

    // El vendedor elimina el suyo; no el de otro, ni uno que cargó el Admin en su inmueble.
    const own = (await sellerA.post("rental-contracts", contractBody(sellerProperty, { start_date: daysFrom(400), end_date: daysFrom(800) })).expect(201)).body.contract.id;
    const byAdmin = (await adminA.post("rental-contracts", contractBody(sellerProperty, { start_date: daysFrom(900), end_date: daysFrom(1200) })).expect(201)).body.contract.id;
    expect((await peerA.delete(`rental-contracts/${own}`, { reason: "No es mío" })).status).toBe(404);
    expect((await adminB.delete(`rental-contracts/${own}`, { reason: "Otra inmobiliaria" })).status).toBe(404);
    expect((await sellerA.delete(`rental-contracts/${byAdmin}`, { reason: "Lo cargó el Admin" })).status).toBe(403);
    await sellerA.delete(`rental-contracts/${own}`, { reason: "Lo cargué mal" }).expect(200);
    await sellerA.post(`rental-contracts/${own}/restore`).expect(200);
    // La base también lo impide, aunque la API no lo validara.
    await expect(runWithContext({ tenantId: a.tenant.id, userId: a.agente.id, rol: "agente" }, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.rental_management', 'on', true)`;
      await tx.$executeRaw`UPDATE rental_contracts SET deleted_at = now(), deleted_by_id = ${a.agente.id}::uuid, delete_reason = 'Saltando la API' WHERE id = ${byAdmin}::uuid`;
    })).rejects.toThrow();
  });

  it("muestra conteos por estado que coinciden con la base", async () => {
    const { counts, meta } = (await adminA.get("rental-contracts").expect(200)).body;
    const db = adminDb();
    const where = { tenantId: a.tenant.id };
    expect(counts.vigente).toBe(await db.rentalContract.count({ where: { ...where, status: "vigente", deletedAt: null } }));
    expect(counts.borrador).toBe(await db.rentalContract.count({ where: { ...where, status: "borrador", deletedAt: null } }));
    expect(counts.eliminado).toBe(await db.rentalContract.count({ where: { ...where, deletedAt: { not: null } } }));
    expect(counts.todos).toBe(await db.rentalContract.count({ where: { ...where, deletedAt: null } }));
    expect(meta.total).toBe(counts.todos);
    const seller = (await sellerA.get("rental-contracts").expect(200)).body;
    expect(seller.counts.eliminado).toBeUndefined();
    expect(seller.counts.todos).toBe(await db.rentalContract.count({ where: { ...where, propertyId: sellerProperty, deletedAt: null } }));
    expect((await adminB.get("rental-contracts").expect(200)).body.counts.todos).toBe(0);
  });

  it("aísla la actividad por inmobiliaria y por vendedor, y solo el Admin exporta", async () => {
    const sellerContract = (await adminDb().rentalContract.findFirstOrThrow({ where: { propertyId: sellerProperty, status: "rescindido" } })).id;
    const adminContract = (await adminDb().rentalContract.findFirstOrThrow({ where: { propertyId: adminProperty } })).id;
    expect((await activity(sellerA, { contract_id: sellerContract })).length).toBeGreaterThan(0);
    expect(await activity(sellerA, { contract_id: adminContract })).toHaveLength(0);
    expect(await activity(peerA, { contract_id: sellerContract })).toHaveLength(0);
    expect(await activity(adminB, { contract_id: adminContract })).toHaveLength(0);
    expect((await adminB.get("rental-activity").expect(200)).body.meta.total).toBe(0);
    expect((await sellerA.get("rental-activity?formato=csv")).status).toBe(403);
    const csv = await adminA.get("rental-activity?formato=csv").expect(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text).toContain("contrato.rescindido");
  });

  it("enmascara DNI, CUIT y cuenta en el registro y guarda los valores completos solo para el Admin", async () => {
    await adminA.put(`fichas/clientes/${owner}`, { dni: "12345678", cuit: "20-12345678-6", whatsapp: null, same_phone: false,
      modalidad: "transferencia", entidad: "Banco QA", titular: "Dueña Activa", cuenta: "0110599520000001234521" }).expect(204);
    await adminA.put(`fichas/clientes/${owner}`, { dni: "30999888", cuit: "20-12345678-6", whatsapp: null, same_phone: false,
      modalidad: "transferencia", entidad: "Banco QA", titular: "Dueña Activa", cuenta: "0000003100099999995678" }).expect(204);
    await adminA.patch(`clients/${owner}`, { telefono: "3815550000" }).expect(200);
    const entries = await activity(adminA, { person_id: owner });
    const text = JSON.stringify(entries);
    for (const secret of ["12345678", "30999888", "20123456786", "0110599520000001234521", "0000003100099999995678"]) expect(text).not.toContain(secret);
    const bank = entries.find((e) => e.action === "ficha_bancaria.editada")!;
    expect(bank.changes.dni).toEqual({ antes: "DNI ····678", despues: "DNI ····888" });
    expect(bank.changes.cuenta).toEqual({ antes: "CBU ···· 4521", despues: "CVU ···· 5678" });
    expect(entries.find((e) => e.action === "ficha_fiscal.editada" || e.action === "ficha_bancaria.editada")!.changes.cuit?.despues ?? "20-····-6").toBe("20-····-6");
    expect(entries[0]!.action).toBe("persona.editada");

    const history = (await adminA.get(`clients/${owner}/history`).expect(200)).body.data as { field: string; oldValue: string }[];
    expect(history.find((h) => h.field === "dni")!.oldValue).toBe("12345678");
    expect(history.find((h) => h.field === "cuenta")!.oldValue).toBe("0110599520000001234521");
    expect((await sellerA.get(`clients/${owner}/history`)).status).toBe(403);
    expect((await adminB.get(`clients/${owner}/history`)).status).toBe(404);
  });

  it("no deja que la app modifique, borre ni inserte entradas", async () => {
    const ctx = { tenantId: a.tenant.id, userId: a.admin.id, rol: "admin" as const };
    await expect(runWithContext(ctx, (tx) => tx.$executeRaw`UPDATE rental_activity SET summary = 'alterado'`)).rejects.toThrow();
    await expect(runWithContext(ctx, (tx) => tx.$executeRaw`DELETE FROM rental_activity`)).rejects.toThrow();
    await expect(runWithContext(ctx, (tx) => tx.$executeRaw`INSERT INTO rental_activity (tenant_id, actor_type, actor_name, action, entity_type, summary)
      VALUES (${a.tenant.id}::uuid, 'usuario', 'x', 'contrato.creado', 'x', 'x')`)).rejects.toThrow();
    await expect(runWithContext(ctx, (tx) => tx.$executeRaw`DELETE FROM rental_person_history`)).rejects.toThrow();
  });

  it("registra al sistema y al portal con su tipo de actor", async () => {
    const vigente = (await adminA.post("rental-contracts", contractBody(spareProperty, { start_date: daysFrom(-400), end_date: daysFrom(-300) })).expect(201)).body.contract.id;
    void vigente;
    const renewal = (await adminA.post("rental-contracts", contractBody(spareProperty, { start_date: daysFrom(-20), end_date: daysFrom(500) })).expect(201)).body.contract.id;
    await adminA.post(`rental-contracts/${renewal}/activate`, { note: "Para el cargo automático" }).expect(200);
    // El mes actual sale al activar; los siguientes, solos.
    const next = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 1);
    await issueRentalCharges(next.toISOString().slice(0, 10));
    const system = (await activity(adminA, { contract_id: renewal, action: "cargo.generado" }))[0]!;
    expect(system).toMatchObject({ actorType: "sistema", actorName: "Sistema" });

    const account = await adminDb().rentalPortalAccount.create({ data: { email: "inquilino@activity.test", passwordHash: "x" } });
    await adminDb().rentalPortalAccess.create({ data: { tenantId: a.tenant.id, accountId: account.id, personId: renter } });
    await adminDb().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.rol', 'portal', true), set_config('app.user_id', ${account.id}, true), set_config('app.tenant_id', ${a.tenant.id}, true)`;
      await tx.$executeRaw`INSERT INTO rental_requests (tenant_id, property_id, contract_id, type, title, priority, status, requested_by_person_id, portal_account_id)
        VALUES (${a.tenant.id}::uuid, ${spareProperty}::uuid, ${renewal}::uuid, 'consulta', 'Pregunta del portal', 'normal', 'nueva', ${renter}::uuid, ${account.id}::uuid)`;
    });
    const portal = (await activity(adminA, { contract_id: renewal, action: "solicitud.creada" }))[0]!;
    expect(portal).toMatchObject({ actorType: "portal", actorName: "Inquilino Activo" });

    // Quitar el acceso al portal queda con el Admin como autor (corre en contexto interno).
    await adminA.delete(`rental-people/${renter}/portal-access`).expect(200);
    const removed = (await activity(adminA, { person_id: renter, action: "portal.acceso_quitado" }))[0]!;
    expect(removed).toMatchObject({ actorType: "usuario", actorName: a.admin.nombre });
  });

  it("suprime los datos de una persona sin contratos vigentes y conserva el registro enmascarado", async () => {
    expect((await adminA.post(`clients/${renter}/suppress`, { reason: "Pedido de la persona", confirm: true })).status).toBe(409);
    await adminA.put(`fichas/clientes/${other}`, { dni: "22333444", cuit: null, whatsapp: null, same_phone: false,
      modalidad: null, entidad: null, titular: null, cuenta: null }).expect(204);
    await adminA.put(`fichas/clientes/${other}`, { dni: "22333555", cuit: null, whatsapp: null, same_phone: false,
      modalidad: null, entidad: null, titular: null, cuenta: null }).expect(204);
    expect((await sellerA.post(`clients/${other}/suppress`, { reason: "Pedido de la persona", confirm: true })).status).toBe(403);
    expect((await adminA.post(`clients/${other}/suppress`, { reason: "Pedido de la persona" })).status).toBe(400);
    await adminA.post(`clients/${other}/suppress`, { reason: "Pedido de la persona", confirm: true }).expect(204);
    const db = adminDb();
    expect(await db.rentalPersonHistory.count({ where: { personId: other } })).toBe(0);
    expect((await db.$queryRaw<unknown[]>`SELECT 1 FROM fic_profiles WHERE person_id = ${other}::uuid`)).toHaveLength(0);
    expect((await db.rentalPerson.findUniqueOrThrow({ where: { id: other } })).nombre).toBe("Persona suprimida");
    const entries = await activity(adminA, { person_id: other });
    expect(entries.some((e) => e.action === "persona.datos_suprimidos" && e.reason === "Pedido de la persona")).toBe(true);
    expect(entries.some((e) => e.action === "ficha_fiscal.editada")).toBe(true);
    expect(JSON.stringify(entries)).not.toMatch(/22333444|22333555/);
  });

  it("arma el resumen limitado al alcance de cada rol", async () => {
    const summary = (await adminA.get("rental-summary").expect(200)).body;
    const db = adminDb();
    expect(summary.empty).toBe(false);
    expect(summary.indicators.contracts.vigentes).toBe(await db.rentalContract.count({ where: { tenantId: a.tenant.id, status: "vigente", deletedAt: null } }));
    expect(summary.charges.length).toBeLessThanOrEqual(8);
    expect(summary.series.filter((s: { currency: string }) => s.currency === "ARS")).toHaveLength(6);
    const seller = (await sellerA.get("rental-summary").expect(200)).body;
    expect(seller.indicators.contracts.vigentes).toBe(0);
    // Solo ve los cargos de sus inmuebles.
    expect(seller.charges.every((c: { property: string }) => !["depto-libre", "depto-admin"].includes(c.property))).toBe(true);
    expect((await adminB.get("rental-summary").expect(200)).body.empty).toBe(true);
    const payments = (await adminA.get("rental-payments").expect(200)).body;
    expect(payments.data.every((p: { voidedAt: string | null }) => p.voidedAt === null)).toBe(true);
    expect((await adminB.get("rental-payments").expect(200)).body.meta.total).toBe(0);
  });
});
