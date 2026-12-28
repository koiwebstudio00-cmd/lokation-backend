import { inflateSync } from "node:zlib";
import bcrypt from "bcrypt";
import sharp from "sharp";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { runWithContext } from "../src/lib/prisma.js";
import { isInternalAddress } from "../src/lib/remote-image.js";
import { amountInWords } from "../src/modules/rentals/receipt-pdf.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe("Recibos · textos y direcciones", () => {
  it("escribe el importe en letras", () => {
    for (const [amount, words] of [["385000.50", "trescientos ochenta y cinco mil con 50/100"], ["1", "uno con 00/100"], ["100", "cien con 00/100"],
      ["1000", "mil con 00/100"], ["21000", "veintiún mil con 00/100"], ["31001", "treinta y un mil uno con 00/100"], ["1000000", "un millón con 00/100"],
      ["121500016.05", "ciento veintiún millones quinientos mil dieciséis con 05/100"], ["2000000000", "dos mil millones con 00/100"], ["0.99", "cero con 99/100"]]) {
      expect(amountInWords(amount!)).toBe(words);
    }
  });

  it("no busca logos en la red interna", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.4", "192.168.0.10", "169.254.169.254", "0.0.0.0", "::1", "::ffff:10.0.0.1", "fd00::1", "no-es-ip"]) expect(isInternalAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) expect(isInternalAddress(ip), ip).toBe(false);
  });
});

describe.runIf(DB_AVAILABLE)("Recibos de los cobros", () => {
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
      put: (p: string, data: object = {}) => agent.put("/v1/" + p).set("x-csrf-token", csrf).send(data),
    };
  }
  /** Texto del PDF, sin espacios: el orden es el de la hoja. */
  async function read(s: Session, batch: string) {
    const res = await s.get(`rental-payment-batches/${batch}/receipt`).buffer().parse((r, done) => {
      const parts: Buffer[] = [];
      r.on("data", (p: Buffer) => parts.push(p)).on("end", () => done(null, Buffer.concat(parts)));
    }).expect(200);
    const pdf = res.body as Buffer;
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    let text = "";
    for (let at = pdf.indexOf("stream\n"); at >= 0; at = pdf.indexOf("stream\n", at + 7)) {
      if (pdf.subarray(at - 3, at).toString() === "end") continue;
      try {
        const content = inflateSync(pdf.subarray(at + 7, pdf.indexOf("endstream", at))).toString("latin1");
        if (content.includes("BT")) for (const [, hex] of content.matchAll(/<([0-9a-f]+)>/g)) text += Buffer.from(hex!, "hex").toString("latin1");
      } catch { /* Imágenes y fuentes. */ }
    }
    return { text: text.replace(/\s/g, ""), image: pdf.includes("/Subtype /Image"), headers: res.headers as Record<string, string> };
  }
  const seen = (text: string) => text.replace(/\s/g, "");

  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let adminA: Session, adminB: Session, sellerA: Session, peerA: Session, community: Session;
  let contractA: string, contractB: string, renter: string, payer: string;
  const number = async (s: Session, batch: string) => (await s.get(`rental-payment-batches/${batch}`).expect(200)).body.batch.receipt as number | null;
  async function charge(s: Session, contract: string, concept: string, amount = "100000.00") {
    return (await s.post(`rental-contracts/${contract}/charges`, { period: today.slice(0, 7), concept, amount }).expect(201)).body.charge.id as string;
  }
  async function pay(s: Session, contract: string, charges: string[], amount: string, extra: object = {}) {
    return (await s.post(`rental-contracts/${contract}/payments`, { charge_ids: charges, amount, paid_at: today, method: "transferencia",
      idempotency_key: crypto.randomUUID(), ...extra }).expect(201)).body.batch.id as string;
  }

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("recibos-a");
    b = await seedTenantWithUsers("recibos-b");
    const db = adminDb();
    const hash = await bcrypt.hash(TEST_PASSWORD, 10);
    await db.user.create({ data: { nombre: "Vendedor ajeno", email: "peer@recibos-a.test", passwordHash: hash, rol: "agente", tenantId: a.tenant.id } });
    await db.user.create({ data: { nombre: "Community", email: "community@recibos-a.test", passwordHash: hash, rol: "community", tenantId: a.tenant.id } });
    adminA = await login(a.admin.email);
    adminB = await login(b.admin.email);
    sellerA = await login(a.agente.email);
    peerA = await login("peer@recibos-a.test");
    community = await login("community@recibos-a.test");
    const contract = async (s: Session, tenantId: string, userId: string) => {
      const property = (await db.property.create({ data: { tenantId, userId, titulo: "Depto Barrio Norte", slug: `recibo-${userId}`, operacion: "alquiler",
        tipo: "departamento", precio: 1, moneda: "ARS", direccion: "Laprida 1240", ciudad: "San Miguel de Tucumán" } })).id;
      const owner = (await s.post("clients", { nombre: "Dueña Lucía", roles: ["propietario"] }).expect(201)).body.person.id;
      const tenant = (await s.post("clients", { nombre: "Tomás Ibáñez", roles: ["inquilino"] }).expect(201)).body.person.id;
      await db.$executeRaw`INSERT INTO fic_profiles (person_id, tenant_id, dni) VALUES (${tenant}::uuid, ${tenantId}::uuid, '30123456')`;
      const id = (await s.post("rental-contracts", { property_id: property, owner_person_id: owner, tenant_person_id: tenant, start_date: `${today.slice(0, 7)}-01`,
        end_date: daysFrom(600), monthly_rent: "250000.00", currency: "ARS", due_day: 10 }).expect(201)).body.contract.id as string;
      await s.post(`rental-contracts/${id}/activate`, { note: "Firmado" }).expect(200);
      return { id, tenant };
    };
    // El contrato de A lo administra el vendedor.
    ({ id: contractA, tenant: renter } = await contract(sellerA, a.tenant.id, a.agente.id));
    ({ id: contractB } = await contract(adminB, b.tenant.id, b.admin.id));
    payer = (await sellerA.post("clients", { nombre: "Constructora del Norte", roles: ["inquilino"] }).expect(201)).body.person.id;
  });

  it("cada cobro emite su recibo con los datos del pago", async () => {
    const [rent] = (await sellerA.get(`rental-contracts/${contractA}/charges`).expect(200)).body.data as { id: string }[];
    const first = await pay(sellerA, contractA, [rent!.id], "100000.50", { reference: "Op. 48812093", note: "Nota interna" });
    expect(await number(sellerA, first)).toBe(1);
    const { text, image, headers } = await read(sellerA, first);
    for (const part of ["N.º 000001", "Inmo recibos-a", "Tomás Ibáñez · DNI 30.123.456", "Pesos cien mil con 50/100", "Transferencia · Op. 48812093", "$ 100.000,50",
      "$ 149.999,50", "Laprida 1240, San Miguel de Tucumán", "Dueña Lucía (propietario)", "por Agente recibos-a", "no válido como factura"]) expect(text).toContain(seen(part));
    expect(text).not.toContain(seen("Nota interna"));
    expect(text).not.toContain("ANULADO");
    // Sin logo propio va el de Cubiko, que es un dibujo y no una imagen.
    expect(image).toBe(false);
    expect(headers["content-type"]).toBe("application/pdf");
    expect(headers["content-disposition"]).toBe('attachment; filename="recibo-000001.pdf"');
    expect((await adminA.get(`rental-payment-batches/${first}/receipt?preview=1`).expect(200)).headers["content-disposition"]).toContain("inline");

    // Lo que pasa después no cambia el recibo entregado.
    await pay(sellerA, contractA, [rent!.id], "149999.50");
    await adminDb().rentalPerson.update({ where: { id: renter }, data: { nombre: "Otro Nombre" } });
    const again = await read(adminA, first);
    expect(again.text).toBe(text);
    await adminDb().rentalPerson.update({ where: { id: renter }, data: { nombre: "Tomás Ibáñez" } });
  });

  it("numera por inmobiliaria, sin saltos ni repetidos aunque se cobre a la vez", async () => {
    const other = await charge(adminB, contractB, "Cochera");
    expect(await number(adminB, await pay(adminB, contractB, [other], "100000.00"))).toBe(1);
    const charges: string[] = [];
    for (const n of [1, 2, 3, 4, 5]) charges.push(await charge(adminA, contractA, `Concepto ${n}`));
    const batches = await Promise.all(charges.map((id) => pay(adminA, contractA, [id], "100000.00")));
    const numbers = await Promise.all(batches.map((id) => number(adminA, id)));
    expect(numbers.sort()).toEqual([3, 4, 5, 6, 7]);
  });

  it("al editar el cobro corrige el mismo recibo y al revertirlo sale anulado", async () => {
    const id = await pay(sellerA, contractA, [await charge(sellerA, contractA, "Reparación"), await charge(sellerA, contractA, "Cochera")], "150000.00");
    const before = await number(sellerA, id);
    await sellerA.patch(`rental-payment-batches/${id}`, { note: "Solo la nota" }).expect(200);
    expect((await read(sellerA, id)).text).not.toContain("Corregido");
    await sellerA.patch(`rental-payment-batches/${id}`, { method: "efectivo", payer_person_id: payer }).expect(200);
    expect(await number(sellerA, id)).toBe(before);
    const edited = (await read(sellerA, id)).text;
    for (const part of ["Constructora del Norte", "Efectivo", "Inquilino", "Tomás Ibáñez · DNI 30.123.456", "Corregido el", "Reparación", "$ 50.000,00"]) expect(edited).toContain(seen(part));
    await sellerA.post(`rental-payment-batches/${id}/void`, { reason: "Cheque rechazado" }).expect(200);
    expect(await number(sellerA, id)).toBe(before);
    expect((await read(sellerA, id)).text).toContain("ANULADOel");
  });

  it("un cobro anterior a los recibos lo emite al pedirlo, y uno revertido no", async () => {
    const old = await pay(adminA, contractA, [await charge(adminA, contractA, "Viejo")], "100000.00");
    const voided = await pay(adminA, contractA, [await charge(adminA, contractA, "Viejo revertido")], "100000.00");
    await adminA.post(`rental-payment-batches/${voided}/void`, { reason: "Cargado por error" }).expect(200);
    await adminDb().rentalReceipt.deleteMany({ where: { batchId: { in: [old, voided] } } });
    expect(await number(adminA, old)).toBeNull();
    await read(adminA, old);
    const issued = await number(adminA, old);
    expect(issued).toBeGreaterThan(0);
    await read(adminA, old);
    expect(await number(adminA, old)).toBe(issued);
    const activity = (await adminA.get(`rental-activity?contract_id=${contractA}&action=cobro.recibo`).expect(200)).body.data as { summary: string }[];
    expect(activity.map((x) => x.summary)).toEqual([`Emitió el recibo N.º ${String(issued).padStart(6, "0")}`]);
    await adminA.get(`rental-payment-batches/${voided}/receipt`).expect(409);
  });

  it("cada uno ve solo los suyos", async () => {
    const id = await pay(sellerA, contractA, [await charge(sellerA, contractA, "Privado")], "100000.00");
    await adminA.get(`rental-payment-batches/${id}/receipt`).expect(200);
    await adminB.get(`rental-payment-batches/${id}/receipt`).expect(404);
    await peerA.get(`rental-payment-batches/${id}/receipt`).expect(404);
    await community.get(`rental-payment-batches/${id}/receipt`).expect(403);
    await request(app).get(`/v1/rental-payment-batches/${id}/receipt`).expect(401);
    const asB = { tenantId: b.tenant.id, userId: b.admin.id, rol: "admin" as const };
    expect(await runWithContext(asB, (tx) => tx.rentalReceipt.count({ where: { tenantId: a.tenant.id } }))).toBe(0);
    await expect(runWithContext(asB, (tx) => tx.$queryRaw`SELECT rental_receipt_issue(${id}::uuid)`)).rejects.toThrow();
    // El número y los datos no se escriben a mano, ni siquiera en la propia inmobiliaria.
    await expect(runWithContext({ tenantId: a.tenant.id, userId: a.admin.id, rol: "admin" }, (tx) => tx.$executeRaw`UPDATE rental_receipts SET number = 999`)).rejects.toThrow();
  });

  it("el membrete lleva la razón social, el CUIT y el logo de la inmobiliaria", async () => {
    const id = await pay(sellerA, contractA, [await charge(sellerA, contractA, "Con membrete")], "100000.00");
    await sellerA.put("rental-receipt-settings", { razon_social: "Otra", cuit: "" }).expect(403);
    await adminA.put("rental-receipt-settings", { razon_social: "Núcleo S.R.L.", cuit: "30-71234567-9" }).expect(400);
    await adminA.put("rental-receipt-settings", { razon_social: "Núcleo S.R.L.", cuit: "30-71234567-1" }).expect(200);
    expect((await adminA.get("rental-receipt-settings").expect(200)).body.settings).toEqual({ razon_social: "Núcleo S.R.L.", cuit: "30712345671" });
    expect((await adminB.get("rental-receipt-settings").expect(200)).body.settings).toEqual({ razon_social: null, cuit: null });
    await adminDb().tenant.update({ where: { id: a.tenant.id }, data: { configSitio: { direccion: "San Martín 850", ciudad: "Tucumán", telefono: "381 555-0101" },
      logoUrl: "http://127.0.0.1:1/logo.png" } });
    const plain = await read(sellerA, id);
    for (const part of ["Núcleo S.R.L. · CUIT 30-71234567-1", "San Martín 850 · Tucumán", "381 555-0101"]) expect(plain.text).toContain(seen(part));
    // Un logo que no se puede leer no frena el recibo.
    expect(plain.image).toBe(false);

    // El logo propio se guarda con el editor de la web.
    const [editor] = await adminDb().$queryRaw<{ ok: boolean }[]>`SELECT to_regclass('public.site_assets') IS NOT NULL AS ok`;
    if (!editor!.ok) return;
    const image = await sharp({ create: { width: 300, height: 90, channels: 3, background: "#14532d" } }).webp().toBuffer();
    const [asset] = await adminDb().$queryRaw<{ id: string }[]>`INSERT INTO site_assets (tenant_id, bytes) VALUES (${a.tenant.id}::uuid, ${image}) RETURNING id`;
    const save = (tenant: string, actor: string) => adminDb().$executeRaw`INSERT INTO site_revisions (tenant_id, version, actor_id, action, config) VALUES (${tenant}::uuid, 1, ${actor}::uuid, 'guardar',
      ${JSON.stringify({ nombre: "Núcleo Centro", logo_url: `http://localhost:3001/v1/public/sites/recibos-a/media/${asset!.id}` })}::jsonb)`;
    await save(a.tenant.id, a.admin.id);
    const own = await read(sellerA, id);
    expect(own.image).toBe(true);
    expect(own.text).toContain(seen("Núcleo Centro"));
    // La imagen de una inmobiliaria no sale en los recibos de otra.
    await save(b.tenant.id, b.admin.id);
    const theirs = await pay(adminB, contractB, [await charge(adminB, contractB, "Otro")], "100000.00");
    expect((await read(adminB, theirs)).image).toBe(false);
  });
});
