import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

/**
 * Plan 2 de Alquileres §3.1: composición de la cartera y lista «Para hacer»
 * del Resumen. Dos inmobiliarias; Admin ve todo y el Vendedor solo lo suyo.
 */
describe.runIf(DB_AVAILABLE)("Alquileres · Resumen (Para hacer y cartera)", () => {
  const app = buildTestApp();
  const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  const daysFrom = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const monthStart = (date: string) => new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  type Session = Awaited<ReturnType<typeof login>>;
  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const csrf = body.csrf_token as string;
    return {
      get: (p: string) => agent.get("/v1/" + p),
      post: (p: string, data: object = {}) => agent.post("/v1/" + p).set("x-csrf-token", csrf).send(data)
    };
  }
  type Todo = { kind: string; id: string; contractId: string | null; title: string; date: string; amount: string | null };

  let adminA: Session, adminB: Session, sellerA: Session;
  let ending: string, sellerContract: string;

  beforeAll(async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("summary-a");
    await seedTenantWithUsers("summary-b");
    const db = adminDb();
    const property = (userId: string, slug: string) => db.property.create({ data: { tenantId: a.tenant.id, userId,
      titulo: slug, slug, operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS", direccion: `Calle ${slug} 123` } });
    const adminProperty = (await property(a.admin.id, "resumen-admin")).id;
    const sellerProperty = (await property(a.agente.id, "resumen-vendedor")).id;
    adminA = await login(a.admin.email);
    adminB = await login("admin@summary-b.test");
    sellerA = await login(a.agente.email);
    const owner = (await sellerA.post("clients", { nombre: "Dueña Resumen", roles: ["propietario"] }).expect(201)).body.person.id;
    const renter = (await sellerA.post("clients", { nombre: "Inquilino Resumen", roles: ["inquilino"] }).expect(201)).body.person.id;
    const body = (propertyId: string, start: string, end: string) => ({ property_id: propertyId, owner_person_id: owner,
      tenant_person_id: renter, start_date: start, end_date: end, monthly_rent: "420000.00", currency: "ARS", due_day: 10 });

    // Vence en 45 días, con un cargo vencido, un ajuste pendiente, un pago al propietario y una solicitud sin respuesta.
    ending = (await adminA.post("rental-contracts", body(adminProperty, daysFrom(-300), daysFrom(45))).expect(201)).body.contract.id;
    await adminA.post(`rental-contracts/${ending}/activate`, { note: "Firmado" }).expect(200);
    const charge = (await adminA.post(`rental-contracts/${ending}/charges`, { period: daysFrom(-40).slice(0, 7) }).expect(201)).body.charge.id;
    await db.rentalTerms.create({ data: { tenantId: a.tenant.id, contractId: ending, createdById: a.admin.id,
      effectivePeriod: monthStart(daysFrom(-300)), commissionRate: 5, commissionBasis: "alquiler_cobrado", adjustmentMethod: "IPC",
      frequencyMonths: 3, firstAdjustmentPeriod: monthStart(today), note: "Condiciones de prueba" } });
    await db.rentalSettlement.create({ data: { tenantId: a.tenant.id, contractId: ending, chargeId: charge, createdById: a.admin.id,
      gross: 420000, commission: 21000, expenses: 0, net: 399000, currency: "ARS", status: "preparada" } });
    await db.$executeRaw`INSERT INTO rental_requests (tenant_id, property_id, contract_id, type, title, priority, status, created_by_user_id, follow_up, last_message_at)
      VALUES (${a.tenant.id}::uuid, ${adminProperty}::uuid, ${ending}::uuid, 'reclamo', 'Pérdida en el baño', 'normal', 'nueva', ${a.admin.id}::uuid, ${daysFrom(-1)}::date, now() - interval '2 days')`;

    // El vendedor tiene un contrato largo en su inmueble.
    sellerContract = (await sellerA.post("rental-contracts", body(sellerProperty, daysFrom(-10), daysFrom(400))).expect(201)).body.contract.id;
    await sellerA.post(`rental-contracts/${sellerContract}/activate`, { note: "Firmado" }).expect(200);
  });

  it("lista una acción por cada pendiente, ordenada por fecha", async () => {
    const summary = (await adminA.get("rental-summary").expect(200)).body;
    const items = summary.todo.items as Todo[];
    expect(new Set(items.map((t) => t.kind))).toEqual(new Set(["cobro", "ajuste", "vencimiento", "pago_propietario", "solicitud"]));
    expect(items.every((t) => t.contractId === ending)).toBe(true);
    expect(items.map((t) => t.date)).toEqual([...items.map((t) => t.date)].sort());
    expect(items.find((t) => t.kind === "pago_propietario")).toMatchObject({ title: "Dueña Resumen", amount: "399000.00" });
    expect(items.find((t) => t.kind === "solicitud")!.title).toBe("Pérdida en el baño");
    expect(summary.todo.total).toBe(items.length);
    expect(summary.portfolio).toMatchObject({ vigentes: 1, porVencer: 1, borradores: 0, rescindidos: 0 });
  });

  it("limita el Resumen del Vendedor a sus inmuebles y aísla otra inmobiliaria", async () => {
    const seller = (await sellerA.get("rental-summary").expect(200)).body;
    expect((seller.todo.items as Todo[]).some((t) => t.contractId === ending)).toBe(false);
    expect(seller.portfolio).toMatchObject({ vigentes: 1, porVencer: 0 });
    const other = (await adminB.get("rental-summary").expect(200)).body;
    expect(other.todo.total).toBe(0);
    expect(other.portfolio).toMatchObject({ vigentes: 0, porVencer: 0, borradores: 0 });
    void sellerContract;
  });
});
