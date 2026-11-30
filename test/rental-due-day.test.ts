import { describe, expect, it, beforeAll } from "vitest";
import { issueRentalCharges } from "../src/modules/rentals/billing.worker.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, truncateAll } from "./helpers.js";

/** El día de vencimiento va del 1 al 30; en febrero vence el último día del mes. */
describe.runIf(DB_AVAILABLE)("Alquileres · día de vencimiento", () => {
  let contractId: string;
  beforeAll(async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("due-day-a");
    const db = adminDb();
    const property = await db.property.create({ data: { tenantId: a.tenant.id, userId: a.agente.id, titulo: "dia-30", slug: "dia-30",
      operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS" } });
    const owner = await db.rentalPerson.create({ data: { tenantId: a.tenant.id, createdById: a.admin.id, nombre: "Dueño", roles: ["propietario"] } });
    const renter = await db.rentalPerson.create({ data: { tenantId: a.tenant.id, createdById: a.admin.id, nombre: "Inquilino", roles: ["inquilino"] } });
    contractId = (await db.rentalContract.create({ data: { tenantId: a.tenant.id, propertyId: property.id,
      ownerPersonId: owner.id, tenantPersonId: renter.id, createdById: a.admin.id,
      startDate: new Date("2027-01-01"), endDate: new Date("2027-12-31"), monthlyRent: "1000", currency: "ARS", dueDay: 30, status: "vigente" } })).id;
  });

  it("vence el día 30 y, en febrero, el último día del mes", async () => {
    await issueRentalCharges("2027-02-05");
    await issueRentalCharges("2027-03-05");
    const due = (await adminDb().rentalCharge.findMany({ where: { contractId }, orderBy: { period: "asc" } }))
      .map((c) => c.dueDate.toISOString().slice(0, 10));
    expect(due).toEqual(["2027-02-28", "2027-03-30"]);
  });

  it("no acepta el día 31", async () => {
    await expect(adminDb().rentalContract.update({ where: { id: contractId }, data: { dueDay: 31 } })).rejects.toThrow();
  });
});
