import bcrypt from "bcrypt";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

/**
 * Plan de Alquileres, Etapa 3: cobro en varios períodos (B-5), comprobantes
 * (B-6), listados de pagos (B-7) y medio de pago cerrado (B-10).
 */
describe.runIf(DB_AVAILABLE)("Alquileres · cobros, comprobantes y pagos", () => {
  const app = buildTestApp();
  const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  const PDF = Buffer.from("%PDF-1.4\n% comprobante de prueba\n%%EOF\n");
  type Session = Awaited<ReturnType<typeof login>>;
  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const csrf = body.csrf_token as string;
    return {
      get: (p: string) => agent.get("/v1/" + p),
      post: (p: string, data: object = {}) => agent.post("/v1/" + p).set("x-csrf-token", csrf).send(data),
      upload: (p: string, data: Buffer) => agent.post("/v1/" + p).set("x-csrf-token", csrf).set("Content-Type", "application/octet-stream").send(data),
    };
  }
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let adminA: Session, sellerA: Session, peerA: Session, adminB: Session;
  let contract: string, sellerContract: string;
  let periods: string[];

  const monthsAgo = (n: number) => {
    const d = new Date(`${today.slice(0, 7)}-01T12:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - n);
    return d.toISOString().slice(0, 7);
  };
  async function rental(session: Session, propertyId: string, owner: string, renter: string) {
    const start = `${monthsAgo(4)}-01`;
    const id = (await session.post("rental-contracts", { property_id: propertyId, owner_person_id: owner, tenant_person_id: renter,
      start_date: start, end_date: `${Number(today.slice(0, 4)) + 2}-12-31`, monthly_rent: "400000.00", currency: "ARS", due_day: 5,
      activar: { note: "Contrato firmado." } }).expect(201)).body.contract.id as string;
    const charges: string[] = [];
    for (const n of [3, 2, 1]) charges.push((await session.post(`rental-contracts/${id}/charges`, { period: monthsAgo(n) }).expect(201)).body.charge.id);
    return { id, charges };
  }

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("payments-a");
    b = await seedTenantWithUsers("payments-b");
    const db = adminDb();
    await db.user.create({ data: { nombre: "Vendedor ajeno", email: "peer@payments-a.test", passwordHash: await bcrypt.hash(TEST_PASSWORD, 10), rol: "agente", tenantId: a.tenant.id } });
    const property = (userId: string, slug: string) => db.property.create({ data: { tenantId: a.tenant.id, userId, titulo: slug, slug,
      operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS" } });
    adminA = await login(a.admin.email);
    sellerA = await login(a.agente.email);
    peerA = await login("peer@payments-a.test");
    adminB = await login(b.admin.email);
    const owner = (await adminA.post("clients", { nombre: "Dueña Pagos", roles: ["propietario"] }).expect(201)).body.person.id;
    const renter = (await adminA.post("clients", { nombre: "Inquilino Pagos", roles: ["inquilino"] }).expect(201)).body.person.id;
    const first = await rental(adminA, (await property(a.admin.id, "pagos-admin")).id, owner, renter);
    contract = first.id;
    periods = first.charges;
    const sOwner = (await sellerA.post("clients", { nombre: "Dueño Vendedor", roles: ["propietario"] }).expect(201)).body.person.id;
    const sRenter = (await sellerA.post("clients", { nombre: "Inquilina Vendedor", roles: ["inquilino"] }).expect(201)).body.person.id;
    sellerContract = (await rental(sellerA, (await property(a.agente.id, "pagos-vendedor")).id, sOwner, sRenter)).id;
  });

  const balanceOf = async (chargeId: string) =>
    (await adminDb().$queryRaw<{ balance: string }[]>`SELECT balance::text FROM rental_charge_balances WHERE id = ${chargeId}::uuid`)[0]!.balance;

  it("cobra dos períodos vencidos en un solo cobro con comprobante y lo revierte entero", async () => {
    const key = randomUUID();
    const body = { charge_ids: [periods[1], periods[0]], amount: "800000.00", paid_at: today, method: "transferencia", reference: "OP 123", idempotency_key: key };
    const created = await adminA.post(`rental-contracts/${contract}/payments`, body).expect(201);
    const batch = created.body.batch.id;
    expect(await balanceOf(periods[0]!)).toBe("0.00");
    expect(await balanceOf(periods[1]!)).toBe("0.00");
    // Idempotencia: misma clave y datos devuelve el mismo lote; otros datos, conflicto.
    expect((await adminA.post(`rental-contracts/${contract}/payments`, body).expect(200)).body.batch.id).toBe(batch);
    expect((await adminA.post(`rental-contracts/${contract}/payments`, { ...body, amount: "1.00" })).status).toBe(409);

    const attached = await adminA.upload(`rental-payment-batches/${batch}/attachments?name=${encodeURIComponent("transferencia.pdf")}`, PDF).expect(201);
    const list = (await adminA.get("rental-payments").expect(200)).body;
    const row = list.data.find((r: { id: string }) => r.id === batch);
    expect(row.periods).toHaveLength(2);
    expect(row.attachment).toMatchObject({ id: attached.body.attachment.id, name: "transferencia.pdf", mime: "application/pdf" });
    expect(list.totals).toEqual([{ currency: "ARS", amount: "800000.00" }]);
    const file = await adminA.get(`rental-payment-attachments/${attached.body.attachment.id}`).expect(200);
    expect(Buffer.from(file.body).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await adminB.get(`rental-payment-attachments/${attached.body.attachment.id}`)).status).toBe(404);

    expect((await adminA.post(`rental-payment-batches/${batch}/void`, { reason: "no" })).status).toBe(400);
    await adminA.post(`rental-payment-batches/${batch}/void`, { reason: "Transferencia rechazada por el banco" }).expect(200);
    expect(await balanceOf(periods[0]!)).toBe("400000.00");
    expect(await balanceOf(periods[1]!)).toBe("400000.00");
    expect((await adminA.post(`rental-payment-batches/${batch}/void`, { reason: "Otra vez" })).status).toBe(409);
    expect((await adminA.get("rental-payments").expect(200)).body.data.map((r: { id: string }) => r.id)).not.toContain(batch);
    const withVoided = (await adminA.get("rental-payments?revertidos=true").expect(200)).body.data.find((r: { id: string }) => r.id === batch);
    expect(withVoided).toMatchObject({ voidReason: "Transferencia rechazada por el banco", voidedBy: a.admin.nombre });
    const activity = (await adminA.get(`rental-activity?contract_id=${contract}&tipo=pagos`).expect(200)).body.data.map((e: { action: string }) => e.action);
    expect(activity).toEqual(expect.arrayContaining(["cobro.registrado", "cobro.aplicado", "comprobante.adjuntado", "cobro.revertido"]));
  });

  it("aplica un cobro parcial a los períodos más viejos primero y no admite exceso", async () => {
    expect((await adminA.post(`rental-contracts/${contract}/payments`, { charge_ids: periods, amount: "1200000.01", paid_at: today,
      method: "efectivo", idempotency_key: randomUUID() })).status).toBe(409);
    await adminA.post(`rental-contracts/${contract}/payments`, { charge_ids: [periods[2], periods[0], periods[1]], amount: "600000.00",
      paid_at: today, method: "efectivo", idempotency_key: randomUUID() }).expect(201);
    expect([await balanceOf(periods[0]!), await balanceOf(periods[1]!), await balanceOf(periods[2]!)]).toEqual(["0.00", "200000.00", "400000.00"]);
    expect((await adminA.post(`rental-contracts/${contract}/payments`, { charge_ids: [periods[0]], amount: "1.00", paid_at: today,
      method: "efectivo", idempotency_key: randomUUID() })).status).toBe(409);
  });

  it("rechaza comprobantes de tipo o tamaño inválido", async () => {
    const batch = (await adminA.get("rental-payments").expect(200)).body.data[0].id;
    expect((await adminA.upload(`rental-payment-batches/${batch}/attachments?name=nota.txt`, Buffer.from("no es un comprobante válido"))).status).toBe(400);
    expect([400, 413]).toContain((await adminA.upload(`rental-payment-batches/${batch}/attachments?name=grande.pdf`, Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]))).status);
    // Reemplazar deja un solo comprobante.
    await adminA.upload(`rental-payment-batches/${batch}/attachments?name=uno.pdf`, PDF).expect(201);
    await adminA.upload(`rental-payment-batches/${batch}/attachments?name=dos.pdf`, PDF).expect(201);
    expect(await adminDb().rentalPaymentAttachment.count({ where: { batchId: batch } })).toBe(1);
    expect((await adminA.get(`rental-payments?comprobante=con`).expect(200)).body.data.map((r: { id: string }) => r.id)).toContain(batch);
    expect((await adminA.get(`rental-payments?comprobante=sin`).expect(200)).body.data.map((r: { id: string }) => r.id)).not.toContain(batch);
    expect((await adminA.get(`rental-payments?medio=transferencia`).expect(200)).body.data.map((r: { id: string }) => r.id)).not.toContain(batch);
  });

  it("lleva el medio en texto libre de los formularios anteriores a la lista (B-10)", async () => {
    const charges = (await adminA.get(`rental-contracts/${contract}/charges`).expect(200)).body.data as { id: string; balance: string }[];
    const open = charges.find((c) => Number(c.balance) > 0)!;
    const mp = await adminA.post(`rental-charges/${open.id}/payments`, { idempotency_key: randomUUID(), amount: "1000.00", paid_at: today, method: "Mercado Pago" }).expect(201);
    expect(mp.body.payment.method).toBe("mercado_pago");
    const other = await adminA.post(`rental-charges/${open.id}/payments`, { idempotency_key: randomUUID(), amount: "1000.00", paid_at: today, method: "Bitcoin", reference: "hash" }).expect(201);
    expect(other.body.payment).toMatchObject({ method: "otro", reference: "Bitcoin · hash" });
    expect((await adminA.post(`rental-contracts/${contract}/payments`, { charge_ids: [open.id], amount: "1.00", paid_at: today,
      method: "bitcoin", idempotency_key: randomUUID() })).status).toBe(400);
    // Revertir un cobro de un período revierte su lote.
    await adminA.post(`rental-payments/${other.body.payment.id}/void`, { reason: "Cargado por error" }).expect(200);
    expect((await adminDb().rentalPaymentBatch.findUniqueOrThrow({ where: { id: other.body.payment.batchId } })).voidedAt).not.toBeNull();
  });

  it("aísla cobros y comprobantes por vendedor e inmobiliaria", async () => {
    const charges = (await sellerA.get(`rental-contracts/${sellerContract}/charges`).expect(200)).body.data as { id: string }[];
    const created = await sellerA.post(`rental-contracts/${sellerContract}/payments`, { charge_ids: [charges[0]!.id], amount: "100.00",
      paid_at: today, method: "deposito", idempotency_key: randomUUID() }).expect(201);
    const batch = created.body.batch.id;
    await sellerA.upload(`rental-payment-batches/${batch}/attachments?name=deposito.png`, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")).expect(201);
    for (const outsider of [peerA, adminB]) {
      expect((await outsider.post(`rental-contracts/${sellerContract}/payments`, { charge_ids: [charges[0]!.id], amount: "1.00",
        paid_at: today, method: "efectivo", idempotency_key: randomUUID() })).status).toBe(404);
      expect((await outsider.post(`rental-payment-batches/${batch}/void`, { reason: "Intento ajeno" })).status).toBe(404);
      expect((await outsider.upload(`rental-payment-batches/${batch}/attachments?name=x.pdf`, PDF)).status).toBe(404);
      expect((await outsider.get(`rental-payment-batches/${batch}`)).status).toBe(404);
    }
    expect((await sellerA.get("rental-payments").expect(200)).body.data.every((r: { contractId: string }) => r.contractId === sellerContract)).toBe(true);
    expect((await adminB.get("rental-payments").expect(200)).body.meta.total).toBe(0);
    expect((await sellerA.post(`rental-contracts/${contract}/payments`, { charge_ids: [periods[2]], amount: "1.00",
      paid_at: today, method: "efectivo", idempotency_key: randomUUID() })).status).toBe(404);
  });

  it("lista pagos a propietarios y adjunta la factura emitida por fuera", async () => {
    const settlement = (await adminA.post(`rental-charges/${periods[0]}/settlements`, { commission: "20000.00", expenses: "0", note: "Comisión acordada para la prueba" }));
    expect([201, 200]).toContain(settlement.status);
    const id = settlement.body.settlement.id;
    await adminA.upload(`rental-settlements/${id}/attachments?name=factura.pdf&kind=factura`, PDF).expect(201);
    const list = (await adminA.get("rental-settlements").expect(200)).body.data;
    expect(list.find((s: { id: string }) => s.id === id).attachments).toEqual([expect.objectContaining({ name: "factura.pdf", kind: "factura" })]);
    expect((await adminB.get("rental-settlements").expect(200)).body.meta.total).toBe(0);
  });
});
