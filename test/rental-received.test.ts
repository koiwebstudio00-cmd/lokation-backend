import bcrypt from "bcrypt";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

/**
 * Plan 2 de Alquileres §3.3: Pagos → Recibidos unificado (cobros y cargos con
 * saldo), filtros (búsqueda con DNI, rango de fechas, medio y estado),
 * Realizados con filtros y edición de cobros con registro. Dos inmobiliarias,
 * Admin, Vendedor propio y ajeno.
 */
describe.runIf(DB_AVAILABLE)("Alquileres · Pagos recibidos y edición de cobros", () => {
  const app = buildTestApp();
  const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  const daysFrom = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const monthOf = (days: number) => daysFrom(days).slice(0, 7);
  type Session = Awaited<ReturnType<typeof login>>;
  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const csrf = body.csrf_token as string;
    return {
      get: (p: string) => agent.get("/v1/" + p),
      post: (p: string, data: object = {}) => agent.post("/v1/" + p).set("x-csrf-token", csrf).send(data),
      patch: (p: string, data: object = {}) => agent.patch("/v1/" + p).set("x-csrf-token", csrf).send(data),
    };
  }
  type Row = { kind: string; id: string; contractId: string; date: string; amount: string; method: string | null; status: string;
    tenant: string | null; owner: string | null; payer: string | null };

  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let adminA: Session, adminB: Session, sellerA: Session, peerA: Session;
  let contract: string, sellerContract: string;
  let full: string, partial: string, reverted: string, cash: string;
  let renter: string;
  const list = async (s: Session, query: Record<string, string> = {}) =>
    (await s.get("rental-received?" + new URLSearchParams(query)).expect(200)).body as { data: Row[]; totals: { currency: string; collected: string; pending: string; overdue: number }[]; meta: { total: number } };

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("received-a");
    await seedTenantWithUsers("received-b");
    const db = adminDb();
    await db.user.create({ data: { nombre: "Vendedor ajeno", email: "peer@received-a.test", passwordHash: await bcrypt.hash(TEST_PASSWORD, 10), rol: "agente", tenantId: a.tenant.id } });
    const property = (userId: string, slug: string) => db.property.create({ data: { tenantId: a.tenant.id, userId,
      titulo: slug, slug, operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS", direccion: `Calle ${slug} 123` } });
    const adminProperty = (await property(a.admin.id, "recibidos-admin")).id;
    const sellerProperty = (await property(a.agente.id, "recibidos-vendedor")).id;
    adminA = await login(a.admin.email);
    adminB = await login("admin@received-b.test");
    sellerA = await login(a.agente.email);
    peerA = await login("peer@received-a.test");
    const owner = (await sellerA.post("clients", { nombre: "Dueña Lucía Recibos", roles: ["propietario"] }).expect(201)).body.person.id;
    renter = (await sellerA.post("clients", { nombre: "Inquilino Tomás Recibos", roles: ["inquilino"] }).expect(201)).body.person.id;
    await db.$executeRaw`INSERT INTO fic_profiles (person_id, tenant_id, dni) VALUES (${renter}::uuid, ${a.tenant.id}::uuid, '30.123.456')`;
    const body = (propertyId: string) => ({ property_id: propertyId, owner_person_id: owner, tenant_person_id: renter,
      start_date: daysFrom(-120), end_date: daysFrom(600), monthly_rent: "100000.00", currency: "ARS", due_day: 10 });

    contract = (await adminA.post("rental-contracts", body(adminProperty)).expect(201)).body.contract.id;
    await adminA.post(`rental-contracts/${contract}/activate`, { note: "Firmado" }).expect(200);
    // El mes actual ya salió al activar: en ese caso devuelve el existente (200).
    const charge = async (days: number) => (await adminA.post(`rental-contracts/${contract}/charges`, { period: monthOf(days) })).body.charge.id as string;
    const [c1, c2, c3, c4] = [await charge(-100), await charge(-70), await charge(-40), await charge(-10)];
    const pay = async (s: Session, id: string, chargeIds: string[], amount: string, paidAt: string, method: string) =>
      (await s.post(`rental-contracts/${id}/payments`, { charge_ids: chargeIds, amount, paid_at: paidAt, method,
        idempotency_key: crypto.randomUUID() }).expect(201)).body.batch.id as string;
    full = await pay(adminA, contract, [c1], "100000.00", daysFrom(-90), "transferencia");
    partial = await pay(adminA, contract, [c2], "40000.00", daysFrom(-60), "transferencia");
    cash = await pay(adminA, contract, [c3], "100000.00", daysFrom(-30), "efectivo");
    reverted = await pay(adminA, contract, [c4], "100000.00", daysFrom(-5), "transferencia");
    await adminA.post(`rental-payment-batches/${reverted}/void`, { reason: "Transferencia rechazada" }).expect(200);

    sellerContract = (await sellerA.post("rental-contracts", { ...body(sellerProperty), start_date: daysFrom(700), end_date: daysFrom(1000) }).expect(201)).body.contract.id;
  });

  it("une cobros y cargos con saldo, sin revertidos por defecto", async () => {
    const { data, totals } = await list(adminA);
    const byId = new Map(data.map((r) => [r.id, r]));
    expect(byId.get(full)).toMatchObject({ kind: "cobro", status: "cobrado", method: "transferencia", owner: "Dueña Lucía Recibos" });
    expect(byId.has(reverted)).toBe(false);
    expect(data.filter((r) => r.kind === "cargo").map((r) => r.status).sort()).toEqual(["vencido", "vencido"]);
    expect(data.map((r) => r.date)).toEqual([...data.map((r) => r.date)].sort().reverse());
    expect(totals[0]).toMatchObject({ currency: "ARS", collected: "240000.00", pending: "160000.00", overdue: 2 });
    expect((await list(adminA, { estado: "revertido" })).data.map((r) => r.id)).toEqual([reverted]);
    const owing = await list(adminA, { estado: "por_cobrar" });
    expect(owing.data.map((r) => r.kind)).toEqual(["cargo", "cargo"]);
  });

  it("filtra por medio, rango de fechas y busca por nombre o DNI", async () => {
    expect((await list(adminA, { medio: "efectivo" })).data.map((r) => r.id)).toEqual([cash]);
    const range = await list(adminA, { desde: daysFrom(-95), hasta: daysFrom(-50) });
    expect(range.data.filter((r) => r.kind === "cobro").map((r) => r.id).sort()).toEqual([full, partial].sort());
    expect((await list(adminA, { q: "Tomás" })).meta.total).toBeGreaterThan(0);
    expect((await list(adminA, { q: "Lucía" })).meta.total).toBeGreaterThan(0);
    expect((await list(adminA, { q: "30.123.456" })).meta.total).toBe((await list(adminA)).meta.total);
    expect((await list(adminA, { q: "30123457" })).meta.total).toBe(0);
  });

  it("limita la lista al alcance de cada rol y de cada inmobiliaria", async () => {
    expect((await list(sellerA)).meta.total).toBe(0);
    expect((await list(peerA)).meta.total).toBe(0);
    expect((await list(adminB)).meta.total).toBe(0);
    void sellerContract;
  });

  it("edita fecha, medio y referencia con una sola entrada en la actividad", async () => {
    const before = await adminDb().rentalPaymentBatch.findUniqueOrThrow({ where: { id: full } });
    const { batch } = (await adminA.patch(`rental-payment-batches/${full}`, { paid_at: daysFrom(-89), method: "deposito", reference: "DEP-1" }).expect(200)).body;
    expect(batch).toMatchObject({ method: "deposito", reference: "DEP-1" });
    expect(Number(batch.amount)).toBe(before.amount.toNumber());
    const payments = await adminDb().rentalPayment.findMany({ where: { batchId: full } });
    expect(payments.every((p) => p.method === "deposito" && p.reference === "DEP-1" && p.paidAt.toISOString().slice(0, 10) === daysFrom(-89))).toBe(true);
    const activity = (await adminA.get(`rental-activity?contract_id=${contract}&action=cobro.editado`).expect(200)).body.data;
    expect(activity).toHaveLength(1);
    expect(activity[0].changes.method).toEqual({ antes: "transferencia", despues: "deposito" });
    expect(Object.keys(activity[0].changes)).not.toContain("amount");
    expect((await adminA.patch(`rental-payment-batches/${full}`, { amount: "1.00" })).status).toBe(400);
    expect((await adminA.patch(`rental-payment-batches/${full}`, {})).status).toBe(400);
  });

  it("no edita revertidos, pagados al propietario ni cobros ajenos", async () => {
    expect((await adminA.patch(`rental-payment-batches/${reverted}`, { method: "efectivo" })).status).toBe(409);
    expect((await adminB.patch(`rental-payment-batches/${cash}`, { method: "cheque" })).status).toBe(404);
    expect((await peerA.patch(`rental-payment-batches/${cash}`, { method: "cheque" })).status).toBe(404);
    const charge = (await adminDb().rentalPayment.findFirstOrThrow({ where: { batchId: cash } })).chargeId;
    await adminDb().rentalSettlement.create({ data: { tenantId: a.tenant.id, contractId: contract, chargeId: charge, createdById: a.admin.id,
      gross: 100000, commission: 5000, expenses: 0, net: 95000, currency: "ARS", status: "pagada", paidAt: new Date(`${today}T00:00:00Z`),
      paymentMethod: "transferencia", paidById: a.admin.id } });
    expect((await adminA.patch(`rental-payment-batches/${cash}`, { note: "Tarde" })).status).toBe(409);
    // Quién pagó: una persona que el Admin ve, o el inquilino si se borra.
    const other = (await adminA.post("clients", { nombre: "Empresa pagadora", roles: ["inquilino"] }).expect(201)).body.person.id;
    expect((await adminA.patch(`rental-payment-batches/${partial}`, { payer_person_id: other }).expect(200)).body.batch.payerPersonId).toBe(other);
    expect((await adminA.patch(`rental-payment-batches/${partial}`, { payer_person_id: null }).expect(200)).body.batch.payerPersonId).toBe(renter);
  });

  it("filtra los pagos a propietarios por búsqueda, medio y fecha", async () => {
    const settlements = async (query: Record<string, string>) =>
      (await adminA.get("rental-settlements?" + new URLSearchParams(query)).expect(200)).body.meta.total as number;
    expect(await settlements({ q: "Lucía" })).toBe(1);
    expect(await settlements({ q: "30123456" })).toBe(1);
    expect(await settlements({ medio: "efectivo" })).toBe(0);
    expect(await settlements({ medio: "transferencia", estado: "pagada" })).toBe(1);
    expect(await settlements({ desde: daysFrom(1) })).toBe(0);
    // Detalle del panel: quién lo preparó y quién lo pagó, sin pedir nada más.
    const [row] = (await adminA.get("rental-settlements?estado=pagada").expect(200)).body.data;
    expect(row).toMatchObject({ created_by: a.admin.nombre, paid_by: a.admin.nombre, cancelled_by: null, note: null });
  });

  it("busca solicitudes por nombre, DNI o propiedad", async () => {
    const id = (await adminA.post("rental-requests", { contract_id: contract, type: "consulta", title: "Pérdida de agua", body: "Revisar" })
      .expect(201)).body.item.id as string;
    const found = async (s: Session, q: string) =>
      ((await s.get("rental-requests?" + new URLSearchParams({ q })).expect(200)).body.data as { id: string }[]).some((r) => r.id === id);
    for (const q of ["Tomás", "30.123.456", "30123456", "recibidos-admin", "Calle recibidos-admin"]) expect(await found(adminA, q), q).toBe(true);
    expect(await found(adminA, "99887766")).toBe(false);
    // Otra inmobiliaria no la encuentra, ni por DNI.
    expect(await found(adminB, "30123456")).toBe(false);
  });
});
