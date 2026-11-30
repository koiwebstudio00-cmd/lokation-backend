import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import {
  adminDb,
  DB_AVAILABLE,
  seedTenantWithUsers,
  TEST_PASSWORD,
  truncateAll,
  completa
} from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Gestión de contratos del vendedor", () => {
  const app = buildTestApp();
  const db = adminDb;
  const today = new Date().toISOString().slice(0, 10);
  const year = Number(today.slice(0, 4));
  async function login(email: string) {
    const client = request.agent(app);
    const session = await client
      .post("/v1/auth/login")
      .send({ email, password: TEST_PASSWORD })
      .expect(200);
    const csrf = session.body.csrf_token;
    return {
      get: (path: string) => client.get("/v1/" + path),
      post: (path: string, body: object) =>
        client
          .post("/v1/" + path)
          .set("x-csrf-token", csrf)
          .send(body),
      patch: (path: string, body: object) =>
        client
          .patch("/v1/" + path)
          .set("x-csrf-token", csrf)
          .send(body),
    };
  }
  async function fixture(slug: string) {
    const { tenant, admin, agente } = await seedTenantWithUsers(slug);
    const colleague = await db().user.create({
      data: {
        tenantId: tenant.id,
        rol: "agente",
        nombre: "Colega",
        email: "colega@" + slug + ".test",
        passwordHash: agente.passwordHash,
      },
    });
    const [seller, peer, manager] = await Promise.all([
      login(agente.email),
      login(colleague.email),
      login(admin.email),
    ]);
    const propertyBody = {
      titulo: "Inmueble " + slug,
      tipo: "casa",
      direccion: "Calle 123",
    };
    const property = (
      await seller.post("rental-properties", propertyBody).expect(201)
    ).body.property;
    const peerProperty = (
      await peer.post("rental-properties", propertyBody).expect(201)
    ).body.property;
    const owner = (
      await manager
        .post("clients", { nombre: "Dueño", roles: ["propietario"] })
        .expect(201)
    ).body.person;
    const renter = (
      await manager
        .post("clients", { nombre: "Inquilino", roles: ["inquilino"] })
        .expect(201)
    ).body.person;
    const data = {
      property_id: property.id,
      owner_person_id: owner.id,
      tenant_person_id: renter.id,
      start_date: year - 1 + "-01-01",
      end_date: year + 1 + "-12-31",
      monthly_rent: "100",
      currency: "ARS",
      due_day: 10,
    };
    const contract = (await manager.post("rental-contracts", data).expect(201))
      .body.contract;
    return {
      seller,
      peer,
      manager,
      property,
      peerProperty,
      owner,
      data,
      contract,
    };
  }
  let tenants: Awaited<ReturnType<typeof fixture>>[];
  beforeAll(async () => {
    await truncateAll();
    tenants = [await fixture("gestion-a"), await fixture("gestion-b")];
  });
  it.each([0, 1])(
    "recorre el circuito propio y comprueba los límites en la inmobiliaria %i",
    async (index) => {
      const { seller, peer, manager, owner, data, contract, peerProperty } =
        tenants[index];
      const other = tenants[1 - index].seller;
      const path = "rental-contracts/" + contract.id;
      expect(
        (await peer.get("rental-summary").expect(200)).body.indicators.contracts,
      ).toMatchObject({ vigentes: 0, borradores: 0 });
      expect(
        (await seller.get("rental-summary").expect(200)).body.indicators.contracts,
      ).toMatchObject({ vigentes: 0, borradores: 1 });
      const dates = {
        start_date: year + 2 + "-01-01",
        end_date: year + 3 + "-12-31",
      };
      expect(
        (await seller.get("rental-contracts").expect(200)).body.data.map(
          (c: { id: string }) => c.id,
        ),
      ).toEqual([contract.id]);
      await seller.get("clients/" + owner.id).expect(404);
      await seller.patch(path, { property_id: peerProperty.id }).expect(404);
      for (const outsider of [peer, other]) {
        await outsider.get(path).expect(404);
        await outsider
          .post(path + "/activate", { note: "Activación indebida" })
          .expect(404);
        await outsider.post(path + "/renovar", dates).expect(404);
        await outsider.post("rental-contracts", data).expect(404);
      }
      const ownOwner = (
        await seller
          .post("clients", {
            nombre: "Propietaria de la cartera",
            roles: ["propietario"],
          })
          .expect(201)
      ).body.person;
      const ownRenter = (
        await seller
          .post("clients", {
            nombre: "Inquilino de la cartera",
            roles: ["inquilino"],
          })
          .expect(201)
      ).body.person;
      const created = (
        await seller
          .post("rental-contracts", {
            ...data,
            owner_person_id: ownOwner.id,
            tenant_person_id: ownRenter.id,
          })
          .expect(201)
      ).body.contract;
      expect(
        (await seller.get("rental-contracts/" + created.id).expect(200)).body
          .contract.owner.canOpenProfile,
      ).toBe(true);
      expect(
        (await seller.get(path).expect(200)).body.contract.owner.canOpenProfile,
      ).toBe(false);
      await seller.post("rental-contracts", data).expect(404);
      await seller.patch(path, { monthly_rent: "100" }).expect(200);
      await seller
        .post(path + "/activate", { note: "Contrato formalizado" })
        .expect(200);
      const charge = (
        await seller
          .post(path + "/charges", { period: today.slice(0, 7) })
          .expect(201)
      ).body.charge;
      const payments = "rental-charges/" + charge.id + "/payments";
      const payment = {
        paid_at: today,
        amount: "40",
        method: "Efectivo",
        idempotency_key: randomUUID(),
      };
      for (const outsider of [peer, other])
        await outsider.post(payments, payment).expect(404);
      await seller.post(payments, payment).expect(201);
      await seller
        .post(payments, {
          ...payment,
          amount: "60",
          idempotency_key: randomUUID(),
        })
        .expect(201);
      const settlement = (
        await seller
          .post("rental-charges/" + charge.id + "/settlements", {
            commission: "10",
            expenses: "0",
          })
          .expect(201)
      ).body.settlement;
      const payOwner = "rental-settlements/" + settlement.id + "/paid";
      const payout = { paid_at: today, payment_method: "Transferencia" };
      for (const outsider of [peer, other])
        await outsider.post(payOwner, payout).expect(404);
      await seller.post(payOwner, payout).expect(200);
      const renewed = (await seller.post(path + "/renovar", dates).expect(201))
        .body.contract;
      expect(
        (await seller.post(path + "/renovar", dates).expect(200)).body.contract
          .id,
      ).toBe(renewed.id);
      // Termina antes de su fecha de fin: se rescinde (B-1); finalizar se rechaza.
      await seller
        .post(path + "/finish", { note: "Fin anticipado", effective_date: today })
        .expect(400);
      const rescission = { effective_date: today, terminated_by: "mutuo", reason: "Fin del contrato anterior" };
      for (const outsider of [peer, other])
        await outsider.post(path + "/rescind", rescission).expect(404);
      expect(
        (await seller.post(path + "/rescind", rescission).expect(200)).body
          .contract.status,
      ).toBe("rescindido");
      const draft = (
        await manager.get("rental-contracts/" + renewed.id).expect(200)
      ).body.contract;
      expect(draft).toMatchObject({
        status: "borrador",
        propertyId: contract.propertyId,
        ownerPersonId: owner.id,
        renewedFromId: contract.id,
      });
      await seller.get("rental-contracts/" + renewed.id).expect(200);
      for (const outsider of [peer, other])
        await outsider.get("rental-contracts/" + renewed.id).expect(404);
    },
  );
  it.each([0, 1])(
    "crea una ficha completa, emite el cargo y concilia el panel en la inmobiliaria %i",
    async (index) => {
      const { seller, manager, peer, data } = tenants[index];
      const other = tenants[1 - index].manager;
      const property = (
        await seller
          .post("properties", completa({
            titulo: "Alquiler de prueba",
            tipo: "casa",
            operacion: "alquiler",
            precio: 100,
            moneda: "ARS",
          }))
          .expect(201)
      ).body.property;
      const owner = (
        await seller
          .post("clients", { nombre: "Titular", roles: ["propietario"] })
          .expect(201)
      ).body.person;
      const start = today.slice(0, 7) + "-01";
      const payload = {
        ...data,
        property_id: property.id,
        owner_person_id: owner.id,
        start_date: start,
        nuevo_inquilino: { nombre: "Inquilina nueva" },
        titularidad: {
          effective_date: start,
          shares: [
            {
              person_id: owner.id,
              percentage: 100,
              contact: true,
              capacity: "titular",
            },
          ],
        },
        payer: {
          nueva: { nombre: "Pagador", cuit: "20-12345678-6" },
          relacion: "familiar",
        },
        guarantor_ids: [owner.id],
        deposito: "100",
        condiciones: {
          effective_period: today.slice(0, 7),
          commission_rate: "5",
          commission_basis: "alquiler_cobrado",
          adjustment_method: "sin_actualizacion",
          frequency_months: null,
          first_adjustment_period: null,
          fixed_percent: null,
          note: "Condiciones iniciales pactadas",
        },
      };
      await seller
        .post("rental-contracts", {
          ...payload,
          payer: {
            ...payload.payer,
            nueva: { nombre: "Inválido", cuit: "11111111111" },
          },
        })
        .expect(400);
      const operator = index === 0 ? seller : manager;
      const contract = (
        await operator.post("rental-contracts", payload).expect(201)
      ).body.contract;
      const path = "rental-contracts/" + contract.id;
      await operator
        .post(path + "/activate", { note: "Contrato firmado" })
        .expect(200);
      const { issueRentalCharges } = await import(
        "../src/modules/rentals/billing.worker.js"
      );
      await issueRentalCharges(today);
      expect(await issueRentalCharges(today)).toBe(0);
      const charge = (await seller.get(path + "/charges").expect(200)).body
        .data[0];
      expect(charge.origin).toBe("automatico");
      const payment = (
        await operator
          .post("rental-charges/" + charge.id + "/payments", {
            amount: "20",
            paid_at: today,
            method: "Efectivo",
            idempotency_key: randomUUID(),
          })
          .expect(201)
      ).body.payment;
      expect(payment.payerPersonId).toBeTruthy();
      expect(payment.payerPersonId).not.toBe(contract.tenantPersonId);
      const ficha = (await seller.get(path).expect(200)).body.contract;
      expect(ficha.owners[0].person_id).toBe(owner.id);
      expect(ficha.guarantors.map((g: { id: string }) => g.id)).toContain(
        owner.id,
      );
      expect(ficha.payer.nombre).toBe("Pagador");
      const overview = (await operator.get("rental-summary").expect(200)).body.indicators;
      const balances = (
        await operator
          .get("rental-charges?periodo=" + today.slice(0, 7))
          .expect(200)
      ).body.data;
      expect(Number(overview.collected[0].paid)).toBe(
        balances.reduce(
          (n: number, c: { paid: string }) => n + Number(c.paid),
          0,
        ),
      );
      expect(Number(overview.collected[0].expected)).toBe(
        balances.reduce(
          (n: number, c: { amount: string }) => n + Number(c.amount),
          0,
        ),
      );
      expect(overview.contracts.rented).toBe(1);
      await other.get(path).expect(404);
      await peer.get(path).expect(404);
      const closed = await operator
        .post(path + "/rescind", {
          effective_date: today,
          terminated_by: "inquilino",
          reason: "Fin anticipado con saldo",
        })
        .expect(200);
      expect(Number(closed.body.balance)).toBe(80);
      await operator.post(path + "/republicar", {}).expect(204);
      const renewed = (
        await operator
          .post(path + "/renovar", {
            start_date: year + 2 + "-01-01",
            end_date: year + 3 + "-12-31",
          })
          .expect(201)
      ).body.contract;
      await operator
        .post("rental-contracts/" + renewed.id + "/activate", {
          note: "Firma anticipada",
        })
        .expect(200);
      const payers=await operator.get("fichas/contratos/"+renewed.id+"/pagadores").expect(200);
      expect(payers.body.data.find((p:{ended_at:string|null})=>!p.ended_at)?.nombre).toBe("Pagador");
      const future = (
        await operator.get("rental-contracts?status=por_comenzar").expect(200)
      ).body.data;
      expect(future.map((c: { id: string }) => c.id)).toContain(renewed.id);
    },
  );
});
