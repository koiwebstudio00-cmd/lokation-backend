import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { config } from "../src/config.js";
import { estimarAlquiler, lecturaSchema, leerSiguiente } from "../src/modules/rentals/imports.js";
import type { Indices } from "../src/modules/rentals/indices.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

const lectura = (extra: object = {}) => ({
  es_contrato: true,
  propiedad: { direccion: "Crisóstomo Álvarez 720", unidad: "4 C", localidad: "San Miguel de Tucumán", barrio: "Centro", tipo: "departamento" },
  personas: [
    { rol: "propietario", nombre: "Marta  Ruiz", dni: "12.345.678", cuit: null, telefono: null, email: null, porcentaje: null, representa: null },
    { rol: "inquilino", nombre: "Pablo Sosa", dni: "33444555", cuit: "20-33444555-9", telefono: "381 555 7788", email: "no es un correo", porcentaje: null, representa: null },
  ],
  inicio: "2026-02-01", fin: "2028-01-31", alquiler: { importe: 300000, moneda: "ARS" }, primer_mes: null, vencimiento_dia: 31,
  deposito: { importe: 300000, moneda: "ARS" }, actualizacion: { metodo: "ICL", frecuencia_meses: 4, porcentaje: null, primer_ajuste: null },
  adendas: [{ fecha: "05/2026", cambio: "Se incorpora una cochera" }], avisos: ["El importe en letras no coincide"], ...extra,
});

describe("Importar contratos · lectura", () => {
  it("un dato mal leído queda vacío y no invalida el resto", () => {
    const l = lecturaSchema.parse(lectura({ inicio: "2026-02-31", vencimiento_dia: 400, alquiler: { importe: -5, moneda: "EUR" }, avisos: "x" }));
    expect(l).toMatchObject({ inicio: null, vencimiento_dia: null, alquiler: { importe: null, moneda: null }, avisos: [], fin: "2028-01-31" });
    expect(l.personas[0]!.nombre).toBe("Marta Ruiz");
    expect(lecturaSchema.safeParse({ es_contrato: true }).success).toBe(false);
  });
  it("estima el alquiler de hoy con los ajustes que ya pasaron", () => {
    const icl: Indices = new Map([["2026-02", 10], ["2026-06", 12], ["2026-10", 15]].map(([m, v]) => [`ICL:${m}`, { value: new Prisma.Decimal(v!), provisional: false }]));
    const l = lecturaSchema.parse(lectura());
    expect(estimarAlquiler(l, icl, "2026-12-28")).toEqual({ amount: "450000.00", adjustments: 2, since: "2026-10" });
    expect(estimarAlquiler(l, icl, "2026-05-02")).toBeNull();
    // Si falta un índice en el medio no inventa un importe.
    icl.delete("ICL:2026-06");
    expect(estimarAlquiler(l, icl, "2026-12-28")).toBeNull();
    const fijo = lecturaSchema.parse(lectura({ actualizacion: { metodo: "fijo", frecuencia_meses: 6, porcentaje: 10, primer_ajuste: "2026-08" } }));
    expect(estimarAlquiler(fijo, new Map(), "2026-12-28")).toEqual({ amount: "330000.00", adjustments: 1, since: "2026-08" });
  });
});

describe.runIf(DB_AVAILABLE)("Importar contratos · recorrido", () => {
  const app = buildTestApp();
  type Session = Awaited<ReturnType<typeof login>>;
  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const csrf = (r: request.Test) => r.set("x-csrf-token", body.csrf_token);
    return {
      get: (p: string) => agent.get("/v1/" + p), del: (p: string) => csrf(agent.delete("/v1/" + p)),
      post: (p: string, data: object = {}) => csrf(agent.post("/v1/" + p)).send(data),
      subir: (name: string, texto: string) => csrf(agent.post(`/v1/rental-imports?name=${encodeURIComponent(name)}`)).set("Content-Type", "application/pdf").send(Buffer.from(texto)),
    };
  }
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let adminA: Session, sellerA: Session, adminB: Session;
  let servicio: Server;
  let responder: () => [number, unknown];
  const pedidos: { tenant: string | null; tipo: string; texto: string }[] = [];
  const previo = { url: config.AGENT_SERVICE_URL, secret: config.AGENT_SERVICE_SECRET };
  const uso = [{ modelo: "gpt-contrato", entrada: 9000, salida: 700 }];
  const pdf = (n: number | string) => `%PDF-1.7 contrato ${n}`;
  const estado = async (id: string) => adminDb().rentalImport.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("import-a"); b = await seedTenantWithUsers("import-b");
    // El servicio de lectura no exige tener a Martina habilitada: es otra función.
    adminA = await login(a.admin.email); sellerA = await login(a.agente.email); adminB = await login(b.admin.email);
    servicio = createServer(async (req, res) => {
      const partes: Buffer[] = [];
      for await (const p of req) partes.push(p as Buffer);
      const token = String(req.headers["x-agent-service-token"]);
      pedidos.push({ tenant: JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString()).sub, tipo: String(req.headers["content-type"]), texto: Buffer.concat(partes).toString() });
      const [status, cuerpo] = responder();
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(cuerpo));
    });
    await new Promise<void>((r) => servicio.listen(0, "127.0.0.1", r));
    config.AGENT_SERVICE_URL = `http://127.0.0.1:${(servicio.address() as AddressInfo).port}`;
    config.AGENT_SERVICE_SECRET = "s".repeat(40);
  });
  afterAll(async () => {
    config.AGENT_SERVICE_URL = previo.url; config.AGENT_SERVICE_SECRET = previo.secret;
    await new Promise((r) => servicio.close(r));
  });

  it("guarda el PDF, lo lee en segundo plano y arma la revisión", async () => {
    responder = () => [200, { lectura: lectura(), uso }];
    expect((await adminA.subir("nota.pdf", "esto no es un PDF").expect(400)).body.error.message).toContain("Formato no admitido");
    const id = (await adminA.subir("Contrato Sosa.pdf", pdf(1)).expect(201)).body.import.id;
    // Subir de nuevo un archivo sin confirmar lo retoma, sin gastar otra lectura.
    expect((await adminA.subir("copia.pdf", pdf(1)).expect(200)).body.import).toEqual({ id, status: "pendiente" });
    expect((await adminA.get("rental-imports").expect(200)).body.data).toMatchObject([{ id, name: "Contrato Sosa.pdf", status: "pendiente" }]);
    expect(await leerSiguiente()).toBe(true);
    expect(await leerSiguiente()).toBe(false);
    expect(pedidos).toEqual([{ tenant: a.tenant.id, tipo: "application/pdf", texto: pdf(1) }]);
    expect((await adminA.get("rental-imports").expect(200)).body).toMatchObject({ data: [{ status: "listo", address: "Crisóstomo Álvarez 720, 4 C", tenant: "Pablo Sosa" }], usage: { limit: null, left: null } });
    const { body } = await adminA.get(`rental-imports/${id}`).expect(200);
    expect(body.reading).toMatchObject({ vencimiento_dia: 30, personas: [{ nombre: "Marta Ruiz", dni: "12345678" }, { cuit: null, email: null, telefono: "381 555 7788" }] });
    expect(body.matches).toEqual({ people: [[], []], properties: [] });
    const archivo = await adminA.get(`rental-imports/${id}/file`).expect(200);
    expect(archivo.headers["content-type"]).toContain("application/pdf");
    expect(archivo.headers["content-disposition"]).toContain("inline");
    const consumo = await adminDb().$queryRaw<{ cantidad: number; tokens_entrada: bigint }[]>`SELECT cantidad, tokens_entrada FROM consumo_mensual WHERE tenant_id = ${a.tenant.id}::uuid AND concepto = 'contrato'`;
    expect(consumo).toEqual([{ cantidad: 1, tokens_entrada: 9000n }]);
    // Ni otra inmobiliaria ni un vendedor que no lo subió lo ven, lo abren o lo quitan.
    for (const s of [adminB, sellerA]) {
      expect((await s.get("rental-imports").expect(200)).body.data).toEqual([]);
      await s.get(`rental-imports/${id}`).expect(404);
      await s.get(`rental-imports/${id}/file`).expect(404);
      await s.del(`rental-imports/${id}`).expect(404);
      await s.post(`rental-imports/${id}/retry`).expect(409);
    }
    // El mismo archivo en otra inmobiliaria es otro contrato.
    await adminB.subir("Contrato Sosa.pdf", pdf(1)).expect(201);
    expect((await sellerA.subir("Contrato Sosa.pdf", pdf(1)).expect(409)).body.error.message).toContain("Otra persona del equipo");
    await leerSiguiente();
  });

  const alta = (id: string, extra: object = {}) => ({
    nueva_propiedad: { titulo: "Depto Crisóstomo", direccion: "Crisóstomo Álvarez 720, 4 C", ciudad: "San Miguel de Tucumán", tipo: "departamento", publicar: false },
    titularidad: { effective_date: "2026-01-01", shares: [{ nueva: { nombre: "Marta Ruiz", dni: "12345678" }, percentage: 100, contact: true }] },
    nuevo_inquilino: { nombre: "Pablo Sosa", dni: "33444555" },
    start_date: "2027-03-01", end_date: "2029-02-28", monthly_rent: "300000", currency: "ARS", due_day: 10, importacion: id, ...extra,
  });

  it("al crear el contrato guarda el PDF en sus documentos y cierra la importación", async () => {
    const [item] = (await adminA.get("rental-imports").expect(200)).body.data;
    // Si el alta falla, la importación sigue disponible.
    await adminA.post("rental-contracts", alta(item.id, { end_date: "2027-01-01" })).expect(400);
    expect((await estado(item.id)).status).toBe("listo");
    expect((await adminB.post("rental-contracts", alta(item.id)).expect(409)).body.error.message).toContain("ya se cargó");
    const contract = (await adminA.post("rental-contracts", alta(item.id)).expect(201)).body.contract.id;
    const cerrado = await estado(item.id);
    expect(cerrado).toMatchObject({ status: "cargado", contractId: contract, reading: null, closedById: a.admin.id });
    const { data } = (await adminA.get(`rental-contracts/${contract}/documents`).expect(200)).body;
    expect(data).toMatchObject([{ title: "Contrato de alquiler", kind: "contrato", visibility: "interna", originalName: "Contrato Sosa.pdf" }]);
    expect((await adminA.get(`rental-documents/${data[0].id}/content`).expect(200)).body.toString()).toBe(pdf(1));
    await adminA.post("rental-contracts", alta(item.id, { nueva_propiedad: { titulo: "Otra", direccion: "Lavalle 10", tipo: "casa", publicar: false }, titularidad: { effective_date: "2026-01-01", shares: [{ nueva: { nombre: "Otro" }, percentage: 100, contact: true }] }, nuevo_inquilino: { nombre: "Alguien" } })).expect(409);
    await adminA.del(`rental-imports/${item.id}`).expect(409);
    expect((await adminA.subir("otra vez.pdf", pdf(1)).expect(409)).body.error.message).toContain("ya está cargado");
    // Con el contrato eliminado, el mismo PDF se puede volver a importar.
    await adminA.del(`rental-contracts/${contract}`).send({ reason: "Cargado por error" }).expect(200);
    await adminA.subir("otra vez.pdf", pdf(1)).expect(201);
  });

  it("la siguiente revisión reconoce a las personas y la propiedad ya cargadas", async () => {
    await leerSiguiente();
    const item = (await adminA.get("rental-imports").expect(200)).body.data.find((i: { status: string }) => i.status === "listo");
    const { matches } = (await adminA.get(`rental-imports/${item.id}`).expect(200)).body;
    expect(matches.people).toMatchObject([[{ nombre: "Marta Ruiz", dni: "12345678", reason: "documento" }], [{ nombre: "Pablo Sosa", telefono: null, reason: "documento" }]]);
    expect(matches.properties).toMatchObject([{ titulo: "Depto Crisóstomo", exact: true, ocupada: false, contrato: null }]);
    await adminA.del(`rental-imports/${item.id}`).expect(200);
    expect(await estado(item.id)).toMatchObject({ status: "descartado", storageKey: null, reading: null, closedById: a.admin.id });
  });

  it("agrega el PDF a un contrato ya registrado y completa lo que le faltaba a las fichas", async () => {
    responder = () => [200, { lectura: lectura(), uso }];
    const primero = (await adminA.subir("viejo.pdf", pdf("viejo")).expect(201)).body.import.id;
    await leerSiguiente();
    const [[{ id: marta }], [{ id: pablo }]] = (await adminA.get(`rental-imports/${primero}`).expect(200)).body.matches.people;
    const [{ id: property }] = (await adminA.get(`rental-imports/${primero}`)).body.matches.properties;
    const contacto = (await adminA.post("clients", { nombre: "Sin Documento", telefono: "381 444 0000", roles: ["garante"] }).expect(201)).body.person.id;
    const { nueva_propiedad: _, nuevo_inquilino: __, titularidad: ___, ...base } = alta(primero, { property_id: property, owner_person_id: marta, tenant_person_id: pablo, guarantor_ids: [contacto],
      completar: [{ person_id: pablo, telefono: "381 555 7788" }, { person_id: contacto, dni: "20999888", telefono: "381 111 1111" }], activar: { note: "Alta desde el PDF." } });
    // El DNI de otra ficha no se puede repetir, y si algo falla no se completa nada.
    await adminA.post("rental-contracts", { ...base, completar: [{ person_id: pablo, telefono: "381 555 7788" }, { person_id: contacto, dni: "12345678" }] }).expect(409);
    expect((await adminDb().rentalPerson.findUniqueOrThrow({ where: { id: pablo } })).telefono).toBeNull();
    await adminB.post("rental-contracts", { ...base, importacion: undefined }).expect(404);
    const contract = (await adminA.post("rental-contracts", base).expect(201)).body.contract;
    expect(contract.status).toBe("vigente");
    expect((await adminDb().rentalPerson.findUniqueOrThrow({ where: { id: pablo } })).telefono).toBe("381 555 7788");
    // Lo que la ficha ya tenía no se pisa.
    expect((await adminDb().rentalPerson.findUniqueOrThrow({ where: { id: contacto } })).telefono).toBe("381 444 0000");
    expect(await adminDb().$queryRaw`SELECT dni FROM fic_profiles WHERE person_id = ${contacto}::uuid`).toEqual([{ dni: "20999888" }]);

    const segundo = (await adminA.subir("adenda.pdf", pdf("adenda")).expect(201)).body.import.id;
    await leerSiguiente();
    expect((await adminA.get(`rental-imports/${segundo}`).expect(200)).body.matches.properties).toMatchObject([{ ocupada: true, contrato: { id: contract.id, inicio: "2027-03-01", fin: "2029-02-28", inquilino: "Pablo Sosa" } }]);
    for (const s of [adminB, sellerA]) await s.post(`rental-imports/${segundo}/attach`, { contract_id: contract.id }).expect(404);
    await adminA.post(`rental-imports/${segundo}/attach`, { contract_id: contract.id }).expect(200);
    await adminA.post(`rental-imports/${segundo}/attach`, { contract_id: contract.id }).expect(409);
    expect(await estado(segundo)).toMatchObject({ status: "cargado", contractId: contract.id });
    expect((await adminA.get(`rental-contracts/${contract.id}/documents`).expect(200)).body.data).toHaveLength(2);
    expect((await adminA.get("rental-imports").expect(200)).body.data).toEqual([]);
  });

  it("si no se puede leer, permite volver a leerlo o cargarlo a mano", async () => {
    responder = () => [503, { uso }];
    const id = (await sellerA.subir("borroso.pdf", pdf(2)).expect(201)).body.import.id;
    await leerSiguiente();
    expect(await estado(id)).toMatchObject({ status: "sin_leer", problem: "No pudimos leer este archivo." });
    expect(await leerSiguiente()).toBe(false);
    responder = () => [200, { lectura: lectura({ es_contrato: false }), uso }];
    await sellerA.post(`rental-imports/${id}/retry`).expect(200);
    await leerSiguiente();
    expect((await sellerA.get(`rental-imports/${id}`).expect(200)).body).toMatchObject({ import: { status: "sin_leer", problem: expect.stringContaining("no parece un contrato") }, reading: null });
    // El vendedor lo carga a mano y el PDF queda igual en el contrato, visible para el administrador.
    const contract = (await sellerA.post("rental-contracts", alta(id, { nueva_propiedad: { titulo: "Casa del vendedor", direccion: "Jujuy 55", tipo: "casa", publicar: false } })).expect(201)).body.contract.id;
    expect((await adminA.get(`rental-contracts/${contract}/documents`).expect(200)).body.data).toHaveLength(1);
  });

  it("respeta el cupo del plan y sigue sin servicio de lectura", async () => {
    responder = () => [200, { lectura: lectura(), uso }];
    await adminDb().tenant.update({ where: { id: b.tenant.id }, data: { limites: { contratos_ia: 1 } } });
    expect((await adminB.get("rental-imports").expect(200)).body.usage).toEqual({ limit: 1, left: 0 });
    const antes = pedidos.length;
    const id = (await adminB.subir("otro.pdf", pdf(3)).expect(201)).body.import.id;
    await leerSiguiente();
    expect(await estado(id)).toMatchObject({ status: "sin_leer", problem: expect.stringContaining("Ya usaste las lecturas") });
    expect(pedidos).toHaveLength(antes);
    config.AGENT_SERVICE_URL = undefined;
    await adminB.post(`rental-imports/${id}/retry`).expect(200);
    await leerSiguiente();
    expect((await estado(id)).problem).toContain("no está disponible");
    config.AGENT_SERVICE_URL = `http://127.0.0.1:${(servicio.address() as AddressInfo).port}`;
  });

  it("sin servicio de lectura avisa el motivo, no consume y se puede volver a leer", async () => {
    await adminDb().tenant.update({ where: { id: b.tenant.id }, data: { limites: { contratos_ia: 10 } } });
    const { left } = (await adminB.get("rental-imports").expect(200)).body.usage;
    const id = (await adminB.subir("espera.pdf", pdf("espera")).expect(201)).body.import.id;
    const url = config.AGENT_SERVICE_URL;
    config.AGENT_SERVICE_URL = "http://127.0.0.1:59123";
    await leerSiguiente();
    expect(await estado(id)).toMatchObject({ status: "sin_leer", problem: expect.stringContaining("(código AGENTE-APAGADO)") });
    config.AGENT_SERVICE_URL = url;
    // Una versión vieja del servicio, o una sin acceso al proveedor de IA, tampoco es culpa del archivo.
    for (const [status, cuerpo, codigo] of [[404, null, "AGENTE-404"], [401, null, "AGENTE-401"], [502, null, "IA-502"], [502, { motivo: "model_not_found" }, "IA-model_not_found"], [502, { motivo: "<b>" }, "IA-502"]] as const) {
      responder = () => [status, cuerpo];
      await adminB.post(`rental-imports/${id}/retry`).expect(200);
      expect(await estado(id)).toMatchObject({ status: "pendiente", problem: null });
      await adminB.post(`rental-imports/${id}/retry`).expect(409);
      await leerSiguiente();
      expect(await estado(id)).toMatchObject({ status: "sin_leer", problem: expect.stringContaining(`(código ${codigo})`) });
    }
    expect((await adminB.get("rental-imports").expect(200)).body.usage.left).toBe(left);
    responder = () => [200, { lectura: lectura(), uso }];
    await adminB.post(`rental-imports/${id}/retry`).expect(200);
    await leerSiguiente();
    expect(await estado(id)).toMatchObject({ status: "listo", problem: null });
  });

  it("la subida directa usa una autorización de un solo uso", async () => {
    const texto = pdf("directo");
    const { url, token } = (await adminA.post("rental-imports/upload-ticket", { name: "Directo & más.pdf", size: texto.length }).expect(200)).body;
    const subir = () => request(app).post(new URL(url).pathname).set("Authorization", `Bearer ${token}`).set("Content-Type", "application/pdf").send(Buffer.from(texto));
    await subir().expect(201);
    await subir().expect(409);
    expect((await adminA.get("rental-imports").expect(200)).body.data.map((i: { name: string }) => i.name)).toContain("Directo & más.pdf");
    await adminA.post("rental-imports/upload-ticket", { name: "enorme.pdf", size: 11 * 1024 * 1024 }).expect(400);
  });
});
