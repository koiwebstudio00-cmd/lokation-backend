import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { runWithContext } from "../src/lib/prisma.js";
import { issueRentalCharges, notifyAdjustments } from "../src/modules/rentals/billing.worker.js";
import { actualizarIndices, proponer, sumarMeses, type Indices } from "../src/modules/rentals/indices.js";
import { direccion, documento, mismoNombre, telefono } from "../src/modules/rentals/matches.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

const hoy = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
const actual = new Date(`${hoy.slice(0, 7)}-01T00:00:00Z`);
const mes = (n: number) => sumarMeses(actual, n);
const p = (n: number) => mes(n).toISOString().slice(0, 7);
const dia = (n: number, d: number) => `${p(n)}-${String(d).padStart(2, "0")}`;

describe("Alquileres · cálculo de ajustes", () => {
  const indices: Indices = new Map(["ICL:2026-01=20", "ICL:2026-04=23", "IPC:2025-11=100", "IPC:2025-12=103", "IPC:2026-02=110", "IPC:2026-03=121"].map((x) => {
    const [k, v] = x.split("=") as [string, string]; return [k, { value: new Prisma.Decimal(v), provisional: k === "IPC:2026-03" }];
  }));
  const abril = new Date("2026-04-01");
  it("ICL: entre el primer día de cada período", () => {
    const { proposals } = proponer(new Prisma.Decimal(100000), { method: "ICL", frequency: 3, fixedPercent: null }, abril, indices);
    expect(proposals).toMatchObject([{ id: "icl", amount: "115000.00", percent: "15.00", detail: "23,00 al 01/04/2026 sobre 20,00 al 01/01/2026" }]);
  });
  it("IPC: último publicado al empezar el mes, y la alternativa hasta el mes anterior", () => {
    const { proposals } = proponer(new Prisma.Decimal(100000), { method: "IPC", frequency: 3, fixedPercent: null }, abril, indices);
    expect(proposals).toMatchObject([
      { id: "ipc", amount: "110000.00", detail: "IPC de diciembre a febrero de 2026", provisional: false },
      { id: "ipc_mes_anterior", amount: "117475.73", detail: "IPC de enero a marzo de 2026", provisional: true },
    ]);
  });
  it("fijo y manual no dependen de índices; sin índice publicado, espera", () => {
    expect(proponer(new Prisma.Decimal(100000), { method: "fijo", frequency: 6, fixedPercent: "12.5" }, abril, new Map()).proposals).toMatchObject([{ amount: "112500.00" }]);
    expect(proponer(new Prisma.Decimal(100000), { method: "manual", frequency: 6, fixedPercent: null }, abril, new Map())).toEqual({ proposals: [], waiting: null });
    expect(proponer(new Prisma.Decimal(100000), { method: "ICL", frequency: 4, fixedPercent: null }, abril, indices)).toMatchObject({ proposals: [], waiting: expect.stringContaining("16") });
  });
});

describe("Alquileres · comparación de personas y direcciones", () => {
  it("reconoce el mismo documento, teléfono, nombre y dirección escritos distinto", () => {
    expect(documento("30.111.222")).toBe("30111222");
    expect(documento(null, "20-30111222-5")).toBe("30111222");
    expect(documento("", "30-71234567-1")).toBe("");
    expect(telefono("+54 9 381 555-0000")).toBe("3815550000");
    expect(telefono("0381 15 555 0000")).toBe("3815550000");
    expect(telefono("555-0000")).toBe("");
    expect(mismoNombre("Pérez, Juan Carlos", "juan perez")).toBe(true);
    expect(mismoNombre("Juan Pérez", "Juan Gómez")).toBe(false);
    expect(mismoNombre("Juan", "Juan Pérez")).toBe(false);
    const igual = ["San Martín 1250, 3.º B", "Calle San Martin N° 1250 piso 3 dpto B", "san martín 1250 3b"].map((d) => direccion(d).completa);
    expect(new Set(igual).size).toBe(1);
    expect(direccion("San Martín 1250, 4.º B").completa).not.toBe(igual[0]);
    expect(direccion("San Martín 1250, 4.º B").calle).toBe(direccion("San Martín 1250").calle);
    expect(direccion("Av. Aconquija 1500").completa).toBe(direccion("Avenida Aconquija 1500").completa);
    expect(direccion("9 de Julio 450").calle).toBe("9 de julio 450");
  });
});

describe.runIf(DB_AVAILABLE)("Alquileres · cobro automático y contratos en curso", () => {
  const app = buildTestApp();
  type Session = Awaited<ReturnType<typeof login>>;
  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return {
      get: (path: string) => agent.get("/v1/" + path),
      post: (path: string, data: object = {}) => agent.post("/v1/" + path).set("x-csrf-token", body.csrf_token).send(data),
      patch: (path: string, data: object = {}) => agent.patch("/v1/" + path).set("x-csrf-token", body.csrf_token).send(data),
    };
  }
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let adminA: Session, sellerA: Session, adminB: Session;
  let n = 0;
  const alta = (extra: object = {}) => {
    n += 1;
    return {
      nueva_propiedad: { titulo: `Depto ${n}`, direccion: `Laprida ${1000 + n}`, tipo: "departamento", publicar: false },
      titularidad: { effective_date: dia(-1, 1), shares: [{ nueva: { nombre: `Dueño ${n}` }, percentage: 100, contact: true }] },
      nuevo_inquilino: { nombre: `Inquilino ${n}`, dni: String(40_000_000 + n) },
      start_date: dia(-3, 1), end_date: dia(20, 28), monthly_rent: "100000.00", currency: "ARS", due_day: 10,
      activar: { note: "Alta de prueba." }, ...extra,
    };
  };
  const condiciones = (method: string, frequency: number | null, first: string | null, fixed: string | null = null, desde = p(-3)) => ({ effective_period: desde, commission_rate: "5",
    commission_basis: "alquiler_cobrado", adjustment_method: method, frequency_months: frequency, first_adjustment_period: first, fixed_percent: fixed, note: "Condiciones de prueba." });
  const alDia = { pagado_hasta: p(-1), pendientes: [] };
  const crear = async (s: Session, extra: object = {}) => (await s.post("rental-contracts", alta(extra)).expect(201)).body.contract.id as string;
  const cargos = async (s: Session, id: string) => ((await s.get(`rental-contracts/${id}/charges`).expect(200)).body.data as { id: string; period: string; amount: string; paid: string; balance: string; origin: string; dueDate: string }[])
    .map((c) => ({ ...c, mes: c.period.slice(0, 7) })).reverse();

  beforeAll(async () => {
    await truncateAll();
    await adminDb().rentalIndex.deleteMany();
    a = await seedTenantWithUsers("auto-a"); b = await seedTenantWithUsers("auto-b");
    adminA = await login(a.admin.email); sellerA = await login(a.agente.email); adminB = await login(b.admin.email);
  });

  it("trae los índices, completa el IPC que se demora y avisa cuál no pudo traer", async () => {
    const icl = Array.from({ length: 26 }, (_, i) => ({ fecha: dia(1 - i, 1), valor: 40 - i }));
    const ipc = Array.from({ length: 24 }, (_, i) => [dia(-4 - i, 1), 1000 - i * 10]);
    const get = async (url: string) => {
      if (url.includes("/40?")) return { status: 200, results: [{ idVariable: 40, detalle: icl }] };
      if (url.includes("/27?")) return { results: [{ detalle: [-3, -2].map((m) => ({ fecha: new Date(mes(m + 1).getTime() - 86_400_000).toISOString().slice(0, 10), valor: 2 })) }] };
      return { data: ipc };
    };
    expect(await actualizarIndices(get)).toEqual([]);
    const fila = (day: string) => adminDb().rentalIndex.findUnique({ where: { kind_day: { kind: "IPC", day: new Date(day) } } });
    expect(await fila(dia(-2, 1))).toMatchObject({ provisional: true, value: new Prisma.Decimal("1040.4") });
    // Cuando sale el exacto, reemplaza al provisorio; una caída posterior no lo pisa.
    ipc.unshift([dia(-3, 1), 1021], [dia(-2, 1), 1041]);
    await actualizarIndices(get);
    expect(await fila(dia(-2, 1))).toMatchObject({ provisional: false, value: new Prisma.Decimal("1041") });
    expect(await actualizarIndices(async () => { throw new Error("caído"); })).toEqual(["ICL (caído)", "IPC (caído)"]);
    expect(await fila(dia(-2, 1))).toMatchObject({ provisional: false });
    await expect(runWithContext({ tenantId: a.tenant.id, userId: a.admin.id, rol: "admin" }, (tx) => tx.rentalIndex.create({ data: { kind: "ICL", day: new Date("2019-01-01"), value: 1 } }))).rejects.toThrow();
  });

  it("un mes con ajuste espera la confirmación y sale con el importe nuevo", async () => {
    const id = await crear(adminA, { situacion: alDia, condiciones: condiciones("ICL", 3, p(0)) });
    expect(await cargos(adminA, id)).toEqual([]);
    await issueRentalCharges();
    expect(await cargos(adminA, id)).toEqual([]);
    // A mano tampoco sale con el importe viejo.
    expect((await adminA.post(`rental-contracts/${id}/charges`, { period: p(0) }).expect(409)).body.error.message).toContain("confirmá el ajuste");
    const [pendiente] = (await adminA.get("rental-adjustments").expect(200)).body.data;
    // ICL: 39 este mes sobre 36 hace tres.
    expect(pendiente).toMatchObject({ contractId: id, method: "ICL", rent: "100000.00", blocking: true, proposals: [{ id: "icl", amount: "108333.33" }] });
    // Otra inmobiliaria y un vendedor sin ese inmueble no lo ven ni lo confirman.
    const item = { contract_id: id, period: p(0), amount: "108333.33" };
    for (const s of [adminB, sellerA]) {
      expect((await s.get("rental-adjustments").expect(200)).body.data).toEqual([]);
      expect((await s.post("rental-adjustments/confirm", { items: [item] }).expect(200)).body.results[0].ok).toBe(false);
    }
    expect((await adminA.post("rental-adjustments/confirm", { items: [item] }).expect(200)).body.results).toEqual([{ contract_id: id, ok: true, issued: 1 }]);
    expect(await cargos(adminA, id)).toMatchObject([{ mes: p(0), amount: "108333.33", origin: "automatico" }]);
    expect((await adminA.post("rental-adjustments/confirm", { items: [item] }).expect(200)).body.results[0]).toMatchObject({ ok: false });
    const ajuste = await adminDb().rentalAdjustment.findFirstOrThrow({ where: { contractId: id } });
    expect(ajuste.reason).toContain("ICL: 39,00");
    expect(ajuste.createdById).toBe(a.admin.id);
  });

  it("avisa una sola vez por contrato y mes, a administradores y al responsable", async () => {
    const id = await crear(sellerA, { situacion: alDia, condiciones: condiciones("fijo", 6, p(1), "10") });
    const avisos = () => adminDb().notification.findMany({ where: { title: "Ajustes de alquiler", href: "/alquileres/ajustes" } });
    await notifyAdjustments();
    const primeros = await avisos();
    expect(primeros.map((x) => x.userId).sort()).toEqual([a.admin.id, a.agente.id].sort());
    expect(primeros[0]!.body).toContain("listo para confirmar");
    await notifyAdjustments();
    expect(await avisos()).toHaveLength(2);
    // El vendedor confirma el de su inmueble; el mes actual ya había salido con el importe vigente.
    expect(await cargos(sellerA, id)).toMatchObject([{ mes: p(0), amount: "100000" }]);
    expect((await sellerA.post("rental-adjustments/confirm", { items: [{ contract_id: id, period: p(1), amount: "110000" }] }).expect(200)).body.results[0]).toMatchObject({ ok: true, issued: 0 });
    await expect(runWithContext({ tenantId: a.tenant.id, userId: a.admin.id, rol: "admin" }, (tx) => tx.$queryRaw`SELECT * FROM rental_adjustments_due(${hoy}::date)`)).rejects.toThrow(/worker/);
  });

  it("emite cada mes una sola vez, en todas las inmobiliarias y sin configurar nada", async () => {
    const enA = await crear(adminA, { situacion: alDia }), enB = await crear(adminB, { situacion: alDia });
    const siguiente = dia(1, 1);
    expect(await issueRentalCharges(siguiente)).toBeGreaterThanOrEqual(2);
    expect(await issueRentalCharges(siguiente)).toBe(0);
    for (const [s, id] of [[adminA, enA], [adminB, enB]] as const) expect((await cargos(s, id)).map((c) => c.mes)).toEqual([p(0), p(1)]);
    // Si el servidor estuvo apagado un mes, se pone al día.
    await issueRentalCharges(dia(3, 5));
    expect((await cargos(adminA, enA)).map((c) => c.mes)).toEqual([p(0), p(1), p(2), p(3)]);
    await expect(runWithContext({ tenantId: b.tenant.id, userId: b.admin.id, rol: "admin" }, (tx) => tx.$queryRaw`SELECT rental_contract_charges(${enA}::uuid, ${hoy}::date)`)).rejects.toThrow(/no disponible/);
  });

  it("primer y último mes: proporcional, completo o importe pactado", async () => {
    const db = adminDb();
    const importe = async (id: string, m: string) => (await db.$queryRaw<[{ v: Prisma.Decimal | null }]>`SELECT rental_month_amount(c, ${m + "-01"}::date) AS v FROM rental_contracts c WHERE id = ${id}::uuid`)[0].v?.toString() ?? null;
    const fechas = { start_date: "2027-04-16", end_date: "2028-04-15", activar: undefined };
    const prop = await crear(adminA, fechas);
    expect([await importe(prop, "2027-04"), await importe(prop, "2027-05"), await importe(prop, "2028-04"), await importe(prop, "2028-05")]).toEqual(["50000", "100000", "50000", null]);
    const completo = await crear(adminA, { ...fechas, meses_incompletos: "completo" });
    // Del 16 al 15: doce meses de contrato, doce cobros.
    expect([await importe(completo, "2027-04"), await importe(completo, "2028-03"), await importe(completo, "2028-04")]).toEqual(["100000", "100000", null]);
    const pactado = await crear(adminA, { ...fechas, primer_importe: "30000" });
    expect([await importe(pactado, "2027-04"), await importe(pactado, "2027-05")]).toEqual(["30000", "100000"]);
  });

  it("contrato en curso: deuda anterior, saldo a favor y primer mes a cobrar", async () => {
    const id = await crear(adminA, { situacion: { pagado_hasta: p(-3), pendientes: [{ period: p(-2), amount: "40000" }, { period: p(-1), amount: "0" }], saldo_a_favor: "25000" } });
    const lista = await cargos(adminA, id);
    expect(lista).toMatchObject([{ mes: p(-2), amount: "40000", balance: "40000.00", origin: "manual" }, { mes: p(0), amount: "100000", paid: "25000.00", balance: "75000.00", origin: "automatico" }]);
    expect(lista[0]!.dueDate.slice(0, 10)).toBe(dia(-2, 10));
    const pago = await adminDb().rentalPaymentBatch.findFirstOrThrow({ where: { contractId: id } });
    expect(pago).toMatchObject({ reference: "Saldo a favor", createdById: a.admin.id });
    expect((await adminA.get(`rental-contracts/${id}`).expect(200)).body.contract.credit).toBe("0");
    const acciones = (await adminA.get(`rental-activity?contract_id=${id}&limit=100`).expect(200)).body.data.map((x: { action: string }) => x.action);
    expect(acciones).toEqual(expect.arrayContaining(["cargo.deuda_anterior", "cargo.generado", "contrato.saldo_a_favor"]));
    // Pagado por adelantado: el sistema cobra desde el mes siguiente.
    const adelantado = await crear(adminA, { situacion: { pagado_hasta: p(1), pendientes: [] } });
    await issueRentalCharges(dia(2, 1));
    expect((await cargos(adminA, adelantado)).map((c) => c.mes)).toEqual([p(2)]);
  });

  it("la situación actual no deja meses sin definir y se puede completar al activar un borrador", async () => {
    const intento = async (situacion: object, extra: object = {}) => (await adminA.post("rental-contracts", alta({ situacion, ...extra })).expect(400)).body.error.message as string;
    expect(await intento({ pagado_hasta: p(-3), pendientes: [{ period: p(-2), amount: "10" }] })).toContain(`Indicá cuánto quedó debiendo en ${p(-1).slice(5)}`);
    expect(await intento({ pagado_hasta: p(-2), pendientes: [{ period: p(-2), amount: "10" }, { period: p(-1), amount: "10" }] })).toContain("figura como pagado");
    expect(await intento({ pagado_hasta: p(-5), pendientes: [] })).toContain("dentro del contrato");
    expect(await intento(alDia, { start_date: dia(1, 1) })).toContain("ya empezaron");
    expect(await intento(alDia, { condiciones: condiciones("ICL", 3, p(-1)) })).toContain("próximo ajuste");
    const id = await crear(adminA, { activar: undefined, situacion: alDia });
    expect(await cargos(adminA, id)).toEqual([]);
    // Cambiar el inicio descarta la situación cargada.
    await adminA.patch(`rental-contracts/${id}`, { start_date: dia(-2, 1) }).expect(200);
    expect((await adminDb().rentalContract.findUniqueOrThrow({ where: { id } })).opening).toBeNull();
    await adminA.post(`rental-contracts/${id}/activate`, { note: "Activación de prueba", situacion: { pagado_hasta: null, pendientes: [{ period: p(-2), amount: "100000" }, { period: p(-1), amount: "50000" }] } }).expect(200);
    expect((await cargos(adminA, id)).map((c) => [c.mes, c.amount])).toEqual([[p(-2), "100000"], [p(-1), "50000"], [p(0), "100000"]]);
  });

  it("un ajuste corrige el mes ya emitido, salvo que esté liquidado o cobrado de más", async () => {
    const id = await crear(adminA, { situacion: alDia, condiciones: condiciones("manual", 12, p(9)) });
    const ajustar = (period: string, amount: string) => adminA.post(`rental-contracts/${id}/adjustments`, { effective_period: period, amount, reason: "Acuerdo entre las partes" });
    expect((await ajustar(p(-1), "120000").expect(409)).body.error.message).toContain("mes actual");
    expect((await ajustar(p(0), "120000").expect(201)).body).toMatchObject({ repriced: 1 });
    const [cargo] = await cargos(adminA, id);
    expect(cargo).toMatchObject({ mes: p(0), amount: "120000" });
    const otro = await crear(adminA, { situacion: alDia, condiciones: condiciones("manual", 12, p(9)) });
    const [emitido] = await cargos(adminA, otro);
    await adminA.post(`rental-charges/${emitido!.id}/payments`, { idempotency_key: randomUUID(), amount: "90000", paid_at: hoy, method: "efectivo" }).expect(201);
    const ajustarOtro = (amount: string) => adminA.post(`rental-contracts/${otro}/adjustments`, { effective_period: p(0), amount, reason: "Acuerdo entre las partes" });
    expect((await ajustarOtro("80000").expect(409)).body.error.message).toContain("ya se cobró más");
    await ajustarOtro("95000").expect(201);
    // Liquidado al propietario, ese mes no se toca.
    const liquidado = await crear(adminA, { situacion: alDia, condiciones: condiciones("manual", 12, p(9)) });
    const [mesLiquidado] = await cargos(adminA, liquidado);
    await adminA.post(`rental-charges/${mesLiquidado!.id}/payments`, { idempotency_key: randomUUID(), amount: "100000", paid_at: hoy, method: "efectivo" }).expect(201);
    await adminA.post(`rental-charges/${mesLiquidado!.id}/settlements`, { commission: "5000", expenses: "0", note: "Comisión acordada" }).expect(201);
    expect((await adminA.post(`rental-contracts/${liquidado}/adjustments`, { effective_period: p(0), amount: "130000", reason: "Acuerdo entre las partes" }).expect(409)).body.error.message).toContain("ya se liquidó");
    expect((await cargos(adminA, otro))[0]).toMatchObject({ amount: "95000", balance: "5000.00" });
  });

  it("avisa personas y propiedades repetidas y no deja duplicarlas", async () => {
    const base = { nueva_propiedad: { titulo: "Original", direccion: "Muñecas 850, piso 2 dpto A", ciudad: "San Miguel de Tucumán", tipo: "departamento", publicar: false },
      nuevo_inquilino: { nombre: "Pérez, Ana María", dni: "28.555.111", telefono: "+54 9 381 444-1234" } };
    await crear(adminA, { ...base, situacion: alDia });
    const buscar = (s: Session, extra: object = {}) => s.post("rental-matches", { personas: [{ nombre: "Ana Perez" }, { dni: "28555111" }, { telefono: "381 15 444 1234" }, { nombre: "Ana Perez", dni: "11222333" }, { nombre: "Nadie Conocido" }],
      direccion: "Calle Muñecas 850 2º A", ciudad: "San Miguel de Tucumán", ...extra }).expect(200);
    const { personas, propiedades } = (await buscar(adminA)).body;
    expect(personas.map((x: { reason: string }[]) => x[0]?.reason ?? null)).toEqual(["nombre", "documento", "telefono", null, null]);
    expect(propiedades).toMatchObject([{ titulo: "Original", exact: true, ocupada: true }]);
    expect((await buscar(adminA, { direccion: "Muñecas 850 piso 7" })).body.propiedades).toMatchObject([{ exact: false }]);
    // Ni otra inmobiliaria ni un vendedor que no las cargó se enteran.
    for (const s of [adminB, sellerA]) expect((await buscar(s)).body).toEqual({ personas: [[], [], [], [], []], propiedades: [] });
    expect((await adminA.post("rental-contracts", alta({ nuevo_inquilino: { nombre: "Ana P.", cuit: "27-28555111-6" } })).expect(409)).body.error.message).toContain("Pérez, Ana María");
    expect((await adminA.post("rental-contracts", alta({ nueva_propiedad: { ...base.nueva_propiedad, titulo: "Copia", direccion: "MUÑECAS 850 2 A" } })).expect(409)).body.error.message).toContain("«Original»");
    // Otra unidad del mismo edificio sí. Y la misma persona puede tener dos roles en el alta.
    const id = await crear(adminA, { nueva_propiedad: { ...base.nueva_propiedad, titulo: "Otra unidad", direccion: "Muñecas 850 piso 3 A" }, situacion: alDia,
      nuevos_garantes: [{ nombre: "Tía Garante", dni: "17333444", cuit: "27173334449" }], payer: { nueva: { nombre: "Tía Garante", dni: "17333444", cuit: "27173334449" }, relacion: "familiar" } });
    expect(id).toBeTruthy();
    expect(await adminDb().rentalPerson.count({ where: { nombre: "Tía Garante" } })).toBe(1);
  });
});
