import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { currentPeriod } from "../src/modules/rentals/terms.js";
import { buildTestApp } from "./http-app.js";
import { runWithContext } from "../src/lib/prisma.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Cargos y cobros manuales", () => {
  const app = buildTestApp();
  const now = currentPeriod();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const future = next.toISOString().slice(0, 7);
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let contractA: string;
  let contractB: string;
  let chargeId: string;
  let paymentId: string;
  let adminA: ReturnType<typeof request.agent>;
  let adminB: ReturnType<typeof request.agent>;
  let agentA: ReturnType<typeof request.agent>;
  let csrfA: string;
  let csrfAgent: string;

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("charges-a");
    b = await seedTenantWithUsers("charges-b");
    const db = adminDb();
    const create = async (tenantId: string, adminId: string, agentId: string, slug: string) => {
      const property = await db.property.create({ data: { tenantId, userId: agentId, titulo: slug, slug,
        operacion: "alquiler", tipo: "departamento", precio: 400000, moneda: "ARS" } });
      const owner = await db.rentalPerson.create({ data: { tenantId, createdById: adminId, nombre: `Dueño ${slug}`, roles: ["propietario"] } });
      const renter = await db.rentalPerson.create({ data: { tenantId, createdById: adminId, nombre: `Inquilino ${slug}`, roles: ["inquilino"] } });
      const contract = await db.rentalContract.create({ data: { tenantId, propertyId: property.id,
        ownerPersonId: owner.id, tenantPersonId: renter.id, createdById: adminId,
        startDate: new Date("2026-01-15"), endDate: new Date(Date.UTC(Math.max(2027, next.getUTCFullYear() + 1), 11, 31)),
        monthlyRent: "400000.25", currency: "ARS", dueDay: 10, partialMonths: "completo", status: "vigente" } });
      return contract.id;
    };
    contractA = await create(a.tenant.id, a.admin.id, a.agente.id, "charges-a");
    contractB = await create(b.tenant.id, b.admin.id, b.agente.id, "charges-b");
    adminA = request.agent(app);
    adminB = request.agent(app);
    agentA = request.agent(app);
    csrfA = (await adminA.post("/v1/auth/login").send({ email: a.admin.email, password: TEST_PASSWORD })).body.csrf_token;
    await adminB.post("/v1/auth/login").send({ email: b.admin.email, password: TEST_PASSWORD });
    csrfAgent = (await agentA.post("/v1/auth/login").send({ email: a.agente.email, password: TEST_PASSWORD })).body.csrf_token;
  });

  it("genera un cargo mensual idempotente y respeta la vigencia", async () => {
    const path = `/v1/rental-contracts/${contractA}/charges`;
    const first = await adminA.post(path).set("x-csrf-token", csrfA).send({ period: "2026-01" });
    expect(first.status).toBe(201);
    chargeId = first.body.charge.id;
    expect(first.body.charge.dueDate.slice(0, 10)).toBe("2026-01-15");
    expect(first.body.charge.amount).toBe("400000.25");
    const retry = await adminA.post(path).set("x-csrf-token", csrfA).send({ period: "2026-01" });
    expect(retry.status).toBe(200);
    expect(retry.body.charge.id).toBe(chargeId);
    expect((await adminA.get(path)).body.meta.total).toBe(1);
    expect((await adminA.post(path).set("x-csrf-token", csrfA).send({ period: "2025-12" })).status).toBe(400);
  });

  it("registra parciales, evita exceso, permite reverso y conserva rastro", async () => {
    const path = `/v1/rental-charges/${chargeId}/payments`;
    const first = { idempotency_key: randomUUID(), amount: "150000.25", paid_at: "2026-01-20",
      method: "transferencia", reference: "TX-001" };
    const created = await adminA.post(path).set("x-csrf-token", csrfA).send(first);
    expect(created.status).toBe(201);
    paymentId = created.body.payment.id;
    expect((await adminA.post(path).set("x-csrf-token", csrfA).send(first)).status).toBe(200);
    expect((await adminA.post(path).set("x-csrf-token", csrfA)
      .send({ ...first, amount: "100000" })).status).toBe(409);
    const second = await adminA.post(path).set("x-csrf-token", csrfA).send({ ...first,
      idempotency_key: randomUUID(), amount: "250000", reference: "TX-002" });
    expect(second.status).toBe(201);
    const detail = await adminA.get(`/v1/rental-contracts/${contractA}/charges`);
    expect(detail.body.data[0]).toMatchObject({ paid: "400000.25", balance: "0.00" });
    expect((await adminA.post(path).set("x-csrf-token", csrfA).send({ ...first,
      idempotency_key: randomUUID(), amount: "1" })).status).toBe(409);
    const voided = await adminA.post(`/v1/rental-payments/${paymentId}/void`).set("x-csrf-token", csrfA)
      .send({ reason: "Comprobante duplicado" });
    expect(voided.status).toBe(200);
    expect(voided.body.payment.voidedAt).toBeTruthy();
    expect((await adminA.get(`/v1/rental-contracts/${contractA}/charges`)).body.data[0].balance).toBe("150000.25");
    expect((await adminA.post(`/v1/rental-payments/${paymentId}/void`).set("x-csrf-token", csrfA)
      .send({ reason: "Otra vez" })).status).toBe(409);
    const concurrent = await Promise.all([1, 2].map((n) => adminA.post(path).set("x-csrf-token", csrfA)
      .send({ idempotency_key: randomUUID(), amount: "100000", paid_at: "2026-01-22",
        method: "transferencia", reference: `CONCURRENT-${n}` })));
    expect(concurrent.map((response) => response.status).sort()).toEqual([201, 409]);
  });

  it("aísla tenants, roles y referencias cruzadas", async () => {
    expect((await adminB.get(`/v1/rental-contracts/${contractA}/charges`)).status).toBe(404);
    expect((await adminA.get(`/v1/rental-contracts/${contractB}/charges`)).status).toBe(404);
    expect((await agentA.get(`/v1/rental-contracts/${contractA}/charges`)).status).toBe(200);
    expect((await request(app).get(`/v1/rental-contracts/${contractA}/charges`)).status).toBe(401);
    expect(await runWithContext({ tenantId: b.tenant.id, userId: b.admin.id, rol: "admin" },
      (tx) => tx.rentalCharge.findMany())).toHaveLength(0);
    await expect(adminDb().rentalPayment.create({ data: {
      tenantId: b.tenant.id, chargeId, createdById: b.admin.id, idempotencyKey: randomUUID(),
      amount: "1", paidAt: new Date("2026-01-20"), method: "efectivo"
    } })).rejects.toThrow();
  });

  it("resume saldos y contratos de la inmobiliaria sin cruzar datos", async () => {
    const own = await adminA.get("/v1/rental-summary");
    const other = await adminB.get("/v1/rental-summary");
    expect(own.status).toBe(200);
    expect(own.body.indicators.contracts.vigentes).toBe(1);
    expect(own.body.indicators.receivable).toEqual([
      expect.objectContaining({ currency: "ARS", balance: "50000.25", overdue: 1 }),
    ]);
    expect(other.body.indicators.contracts.vigentes).toBe(1);
    expect(other.body.indicators.receivable).toEqual([]);
    expect((await agentA.get("/v1/rental-summary")).status).toBe(200);
  });

  it("aplica ajustes futuros y registra liquidación y pago manual al propietario", async () => {
    const chargesPath = `/v1/rental-contracts/${contractA}/charges`;
    const feb = await adminA.post(chargesPath).set("x-csrf-token", csrfA).send({ period: "2026-02" });
    expect(feb.status).toBe(201);
    expect(feb.body.charge.amount).toBe("400000.25");
    const adjustmentPath = `/v1/rental-contracts/${contractA}/adjustments`;
    const adjustment = await adminA.post(adjustmentPath).set("x-csrf-token", csrfA).send({
      effective_period: future, amount: "450000.50", reason: "Ajuste acordado en contrato"
    });
    expect(adjustment.status).toBe(201);
    expect((await adminA.post(adjustmentPath).set("x-csrf-token", csrfA).send({
      effective_period: "2026-02", amount: "430000", reason: "Retroactivo no permitido"
    })).status).toBe(409);
    expect(Number((await adminA.post(chargesPath).set("x-csrf-token", csrfA).send({ period: future }))
      .body.charge.amount)).toBe(450000.5);
    const settlementPath = `/v1/rental-charges/${feb.body.charge.id}/settlements`;
    expect((await adminA.post(settlementPath).set("x-csrf-token", csrfA)
      .send({ commission: "10000", expenses: "5000" })).status).toBe(409);
    const paid = await adminA.post(`/v1/rental-charges/${feb.body.charge.id}/payments`)
      .set("x-csrf-token", csrfA).send({ idempotency_key: randomUUID(), amount: "400000.25",
        paid_at: "2026-02-20", method: "transferencia" });
    expect(paid.status).toBe(201);
    const settlement = await adminA.post(settlementPath).set("x-csrf-token", csrfA)
      .send({ commission: "10000", expenses: "5000", note: "Liquidación de febrero" });
    expect(settlement.status).toBe(201);
    expect(settlement.body.settlement.net).toBe("385000.25");
    expect((await adminA.post(`/v1/rental-payments/${paid.body.payment.id}/void`).set("x-csrf-token", csrfA)
      .send({ reason: "Intento posterior" })).status).toBe(409);
    expect((await adminA.post(settlementPath).set("x-csrf-token", csrfA)
      .send({ commission: "0", expenses: "0" })).status).toBe(409);
    const settlementId = settlement.body.settlement.id;
    const marked = await adminA.post(`/v1/rental-settlements/${settlementId}/paid`).set("x-csrf-token", csrfA)
      .send({ paid_at: "2026-02-22", payment_method: "transferencia", payment_reference: "DUENO-001" });
    expect(marked.status).toBe(200);
    expect(marked.body.settlement.status).toBe("pagada");
    expect((await adminA.post(`/v1/rental-settlements/${settlementId}/cancel`).set("x-csrf-token", csrfA)
      .send({ reason: "No se permite" })).status).toBe(409);
    const marchCharge = (await adminA.get(chargesPath)).body.data.find((item: { period: string }) =>
      item.period.startsWith(future));
    const marchPayment = await adminA.post(`/v1/rental-charges/${marchCharge.id}/payments`)
      .set("x-csrf-token", csrfA).send({ idempotency_key: randomUUID(), amount: "450000.50",
        paid_at: future + "-20", method: "transferencia" });
    expect(marchPayment.status).toBe(201);
    const marchSettlementPath = `/v1/rental-charges/${marchCharge.id}/settlements`;
    const prepared = await adminA.post(marchSettlementPath).set("x-csrf-token", csrfA)
      .send({ commission: "0", expenses: "0" });
    expect(prepared.status).toBe(201);
    const cancelled = await adminA.post(`/v1/rental-settlements/${prepared.body.settlement.id}/cancel`)
      .set("x-csrf-token", csrfA).send({ reason: "Corrección de liquidación" });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.settlement.status).toBe("cancelada");
    expect((await adminA.post(marchSettlementPath).set("x-csrf-token", csrfA)
      .send({ commission: "5000", expenses: "0" })).status).toBe(201);
    expect((await adminB.get(`/v1/rental-contracts/${contractA}/settlements`)).status).toBe(404);
    expect((await agentA.get(adjustmentPath)).status).toBe(200);
  });

  it("valida el mes y el importe de un ajuste aun sin cargos emitidos", async () => {
    const path = `/v1/rental-contracts/${contractB}/adjustments`;
    const csrf = (await adminB.post("/v1/auth/login").send({ email: b.admin.email, password: TEST_PASSWORD })).body.csrf_token;
    const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    const adjust = (period: string, amount: string) => adminB.post(path).set("x-csrf-token", csrf)
      .send({ effective_period: period, amount, reason: "Revisión mensual" });
    expect((await adjust(previous, "500")).status).toBe(409);
    for (const amount of ["450000abc", "0", "-5", "1.999"]) expect((await adjust(future, amount)).status).toBe(400);
  });

  it("separa las expensas mensuales, reconoce cargos anteriores y protege cobros y tenants", async () => {
    const period = now.toISOString().slice(0, 7);
    const base = `/v1/rental-contracts/${contractA}`;
    const path = base + "/building-expenses";
    const save = (amount: string, expected: string | null, month = period) => adminA.post(path).set("x-csrf-token", csrfA)
      .send({ period: month, amount, expected_amount: expected });
    expect((await adminB.get(path)).status).toBe(404);
    expect((await adminA.post(`/v1/rental-contracts/${contractB}/building-expenses`).set("x-csrf-token", csrfA)
      .send({ period, amount: "20", expected_amount: null })).status).toBe(404);
    expect((await save("99", null, "2025-12")).status).toBe(400);
    expect((await save("abc", null)).status).toBe(400);
    expect((await adminA.post(base + "/charges").set("x-csrf-token", csrfA)
      .send({ period, amount: "100", concept: "Expensas" })).status).toBe(400);
    const prior = await adminDb().rentalCharge.create({ data: { contractId: contractA, tenantId: a.tenant.id, createdById: a.admin.id,
      concept: "EXPENSAS", period: now, dueDate: now, currency: "ARS", amount: "100" } });
    expect((await save("150.25", "100")).status).toBe(200);
    expect((await save("150.25", "100")).status).toBe(200);
    expect((await save("160", "100")).status).toBe(409);
    expect((await save("175", null, future)).status).toBe(201);
    expect((await agentA.post(path).set("x-csrf-token", csrfAgent)
      .send({ period: future, amount: "185", expected_amount: "175" })).status).toBe(200);
    expect((await adminA.get(path)).body.data).toHaveLength(2);
    expect((await agentA.get(path)).body.data[0]).toMatchObject({ amount: "150.25", locked: false });
    expect((await adminA.post(`/v1/rental-charges/${prior.id}/payments`).set("x-csrf-token", csrfA)
      .send({ idempotency_key: randomUUID(), amount: "150.25", paid_at: period + "-01", method: "transferencia" })).status).toBe(201);
    expect((await save("180", "150.25")).status).toBe(409);
    expect((await adminA.get(path)).body.data[0].locked).toBe(true);
    expect((await adminA.post(`/v1/rental-charges/${prior.id}/settlements`).set("x-csrf-token", csrfA)
      .send({ commission: "0", expenses: "0" })).status).toBe(409);
  });
});
