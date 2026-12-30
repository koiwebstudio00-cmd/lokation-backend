import { randomUUID } from "node:crypto";
import request from "supertest";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../src/config.js";
import { runWithContext } from "../src/lib/prisma.js";
import { avisarSuscripciones, cuentaDe, guardarFotos } from "../src/modules/suscripcion/service.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

const dia = (dias: number) => new Date(Date.now() - 3 * 3_600_000 + dias * 86_400_000).toISOString().slice(0, 10);

describe.runIf(DB_AVAILABLE)("Suscripción y Mi cuenta", () => {
  const app = buildTestApp(), db = adminDb;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let plataforma: Awaited<ReturnType<typeof sesion>>, admin: typeof plataforma;
  async function sesion(email: string) {
    const s = request.agent(app);
    const { body } = await s.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return { get: (ruta: string) => s.get("/v1" + ruta), enviar: (metodo: "post" | "patch" | "put", ruta: string, datos: object = {}) => s[metodo]("/v1" + ruta).set("x-csrf-token", body.csrf_token).send(datos) };
  }
  const ultimoAviso = (email: string) => db().notification.findFirst({ where: { user: { email } }, orderBy: { createdAt: "desc" } });
  const pago = (datos: object = {}) => ({ fecha: dia(0), desde: dia(0), hasta: dia(30), moneda: "USD", importe: 49, medio: "transferencia", ...datos });
  const pagos = (id = a.tenant.id) => `/platform/tenants/${id}/pagos`;

  beforeEach(async () => {
    await truncateAll();
    await db().plan.deleteMany({ where: { nombre: { not: "Inicial" } } });
    [a, b] = [await seedTenantWithUsers("cuenta-a"), await seedTenantWithUsers("cuenta-b")];
    plataforma = await sesion((await seedSuperAdmin()).email);
    admin = await sesion(a.admin.email);
  });
  afterEach(() => { vi.unstubAllGlobals(); config.RESEND_API_KEY = undefined; });

  it("el estado de la cuenta sale de la prueba, de los pagos y de la baja", async () => {
    const cuenta = async (prueba: string | null, pagado: string | null, estado: "activo" | "suspendido" = "activo") => {
      await db().tenant.update({ where: { id: a.tenant.id }, data: { estado, pruebaHasta: prueba && new Date(prueba) } });
      await db().pagoSuscripcion.deleteMany();
      if (pagado) await db().pagoSuscripcion.create({ data: { tenantId: a.tenant.id, fecha: new Date("2026-12-01"), desde: new Date("2026-12-01"), hasta: new Date(pagado), moneda: "USD", importe: 1, medio: "otro" } });
      const { estado: resultado, vence } = await runWithContext({ rol: "super_admin", userId: a.admin.id }, (tx) => cuentaDe(tx, a.tenant.id, "2027-01-10"));
      return [resultado, vence];
    };
    expect(await cuenta(null, null)).toEqual(["sin_vencimiento", null]);
    expect(await cuenta("2027-01-10", null)).toEqual(["prueba", "2027-01-10"]);
    expect(await cuenta("2027-01-09", null)).toEqual(["vencida", "2027-01-09"]);
    expect(await cuenta("2027-01-09", "2027-02-09")).toEqual(["al_dia", "2027-02-09"]);
    expect(await cuenta("2027-01-31", "2027-01-05")).toEqual(["prueba", "2027-01-31"]);
    expect(await cuenta(null, "2027-02-09", "suspendido")).toEqual(["suspendida", "2027-02-09"]);
    await db().cliente.create({ data: { tenantId: a.tenant.id, bajaAt: new Date(), bajaMotivo: "otro" } });
    expect((await cuenta(null, "2027-02-09", "suspendido"))[0]).toBe("baja");
  });

  it("una cuota parcial no cubre el año y la anulación vuelve al vencimiento anterior", async () => {
    const { body: { plan } } = await plataforma.enviar("post", "/platform/plans", { nombre: "Anual", limites: {}, moneda: "USD", precioAnual: 490 }).expect(201);
    await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { plan_id: plan.id, ciclo: "anual", prueba_hasta: null }).expect(200);
    const abonar = (desde: string, hasta: string, importe = 245) => plataforma.enviar("post", pagos(), pago({ desde, hasta, importe }));
    await abonar("2027-01-01", "2027-12-31").expect(409);
    await abonar("2027-01-01", "2027-06-30").expect(201);
    await abonar("2027-01-01", "2027-06-30").expect(409);
    expect((await admin.get("/cuenta")).body.vence).toBe("2027-06-30");
    const { body } = await abonar("2027-07-01", "2027-12-31").expect(201);
    expect((await admin.get("/cuenta")).body.vence).toBe("2027-12-31");
    await plataforma.enviar("post", pagos()+"/"+body.pago.id+"/anular", { motivo: "Reverso" }).expect(200);
    expect((await admin.get("/cuenta")).body.vence).toBe("2027-06-30");
    await abonar("2028-01-01", "2028-12-31", 490).expect(201);
  });

  it("el administrador ve su plan, el vencimiento y sus pagos; la plataforma los carga", async () => {
    const { body: { plan } } = await plataforma.enviar("post", "/platform/plans", { nombre: "Asistente", limites: { propiedades: 34, usuarios: 1 }, moneda: "USD", precioMensual: 49, precioAnual: 490 }).expect(201);
    await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { plan_id: plan.id, limites: { usuarios: 2 }, prueba_hasta: dia(3) }).expect(200);
    expect((await admin.get("/cuenta").expect(200)).body).toMatchObject({ estado: "prueba", vence: dia(3), ciclo: "mensual", plan: "Asistente", precio: { moneda: "USD", importe: 49 },
      limites: { propiedades: 34, usuarios: 2 }, uso: { propiedades: 0, usuarios: 2 }, inmobiliaria: { nombre: a.tenant.nombre }, pagos: [], solicitud: null });
    await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { ciclo: "anual" }).expect(200);
    await plataforma.enviar("post", pagos(), pago({ hasta: dia(-1) })).expect(400);
    await plataforma.enviar("post", pagos(randomUUID()), pago()).expect(404);
    const { body: { pago: creado } } = await plataforma.enviar("post", pagos(), pago({ nota: "Interna" })).expect(201);
    const cuenta = (await admin.get("/cuenta").expect(200)).body;
    expect(cuenta).toMatchObject({ estado: "al_dia", desde: dia(0), vence: dia(30), precio: { importe: 490 }, pagos: [{ id: creado.id, importe: "49", moneda: "USD", medio: "transferencia" }] });
    expect(JSON.stringify(cuenta)).not.toContain("Interna");
    const ficha = (await plataforma.get("/platform/tenants/" + a.tenant.id).expect(200)).body.tenant;
    expect(ficha.suscripcion).toMatchObject({ estado: "al_dia", ciclo: "anual", pruebaHasta: dia(3), solicitud: null, pagos: [{ nota: "Interna", anuladoAt: null }] });
    expect((await plataforma.get("/tenants")).body.data.find((t: { id: string }) => t.id === a.tenant.id)).toMatchObject({ cuenta: { estado: "al_dia" }, pideDatos: false });
    // Anular deja el registro y devuelve el vencimiento anterior.
    const anular = (ruta = pagos(), motivo = "Duplicado") => plataforma.enviar("post", `${ruta}/${creado.id}/anular`, { motivo });
    await anular(pagos(b.tenant.id)).expect(404);
    await anular(pagos(), "").expect(400);
    await anular().expect(200);
    await anular().expect(404);
    expect((await admin.get("/cuenta")).body).toMatchObject({ estado: "prueba", pagos: [] });
    expect((await plataforma.get("/platform/tenants/" + a.tenant.id)).body.tenant.suscripcion.pagos).toHaveLength(1);
    expect((await db().platformAudit.findMany({ where: { targetId: a.tenant.id }, orderBy: { createdAt: "asc" } })).map((x) => x.action))
      .toEqual(["tenant.suscripcion.updated", "tenant.plan.updated", "tenant.suscripcion.updated", "tenant.pago.registrado", "tenant.pago.anulado"]);
  });

  it("nadie ve ni cambia la suscripción de otra inmobiliaria", async () => {
    await plataforma.enviar("post", pagos(b.tenant.id), pago()).expect(201);
    expect((await admin.get("/cuenta")).body.pagos).toEqual([]);
    await admin.enviar("post", pagos(), pago()).expect(403);
    const vendedor = await sesion(a.agente.email);
    await vendedor.get("/cuenta").expect(403);
    await vendedor.enviar("post", "/cuenta/datos").expect(403);
    const ctx = { rol: "admin" as const, tenantId: a.tenant.id, userId: a.admin.id };
    expect(await runWithContext(ctx, (tx) => tx.pagoSuscripcion.count())).toBe(0);
    for (const intento of [
      (tx: Parameters<Parameters<typeof runWithContext>[1]>[0]) => tx.pagoSuscripcion.create({ data: { tenantId: a.tenant.id, fecha: new Date(), desde: new Date(), hasta: new Date(), moneda: "USD", importe: 1, medio: "otro" } }),
      (tx: Parameters<Parameters<typeof runWithContext>[1]>[0]) => tx.tenant.update({ where: { id: a.tenant.id }, data: { pruebaHasta: new Date("2030-01-01") } }),
      (tx: Parameters<Parameters<typeof runWithContext>[1]>[0]) => tx.solicitudDatos.create({ data: { tenantId: b.tenant.id, userId: a.admin.id } })
    ]) await expect(runWithContext<unknown>(ctx, intento)).rejects.toThrow();
  });

  it("el pedido de datos avisa a la plataforma y se envía por correo", async () => {
    const propiedad = (t: typeof a, titulo: string) => db().property.create({ data: { tenantId: t.tenant.id, userId: t.admin.id, titulo, slug: randomUUID(), operacion: "alquiler", tipo: "departamento", precio: 450000.5, estado: "disponible" } });
    const [propia] = [await propiedad(a, "=Depto Centro"), await propiedad(b, "Ajena")];
    const persona = (nombre: string, roles: string[]) => db().rentalPerson.create({ data: { tenantId: a.tenant.id, createdById: a.admin.id, nombre, telefono: "5493815551234", roles } });
    const [inquilino, dueno] = [await persona("Ana Paz", ["inquilino"]), await persona("Luis Sosa", ["propietario"])];
    await db().rentalContract.create({ data: { tenantId: a.tenant.id, propertyId: propia.id, ownerPersonId: dueno.id, tenantPersonId: inquilino.id, createdById: a.admin.id, startDate: new Date("2026-01-01"), endDate: new Date("2027-12-31"), monthlyRent: 450000, dueDay: 10, status: "vigente" } });
    const lead = await db().lead.create({ data: { tenantId: a.tenant.id, nombre: "Sol", mensaje: "Hola; ¿sigue?", canal: "whatsapp", propertyId: propia.id } });
    const chat = await db().conversation.create({ data: { tenantId: a.tenant.id, leadId: lead.id, canal: "whatsapp", canalRef: "1" } });
    await db().conversationMessage.create({ data: { tenantId: a.tenant.id, conversationId: chat.id, rol: "lead", contenido: "Buenas" } });
    await db().teamTask.create({ data: { tenantId: a.tenant.id, title: "Pintar", assignedToId: a.admin.id, createdById: a.admin.id } });

    const datos = `/platform/tenants/${a.tenant.id}/datos`;
    await plataforma.get(datos).expect(404);
    await admin.enviar("post", "/cuenta/datos").expect(201);
    await admin.enviar("post", "/cuenta/datos").expect(409);
    expect(await ultimoAviso("super@test.test")).toMatchObject({ title: "Pedido de datos", href: "/inmobiliarias/" + a.tenant.id });
    expect((await plataforma.get("/tenants")).body.data.find((t: { id: string }) => t.id === a.tenant.id).pideDatos).toBe(true);
    await admin.get(datos).expect(403);
    const zip = await plataforma.get(datos).buffer().parse((res, listo) => { const partes: Buffer[] = []; res.on("data", (p: Buffer) => partes.push(p)); res.on("end", () => listo(null, Buffer.concat(partes))); }).expect(200);
    const leer = (contenido: Buffer) => Object.fromEntries(Object.entries(unzipSync(contenido)).map(([k, v]) => [k, strFromU8(v)]));
    const archivos = leer(zip.body);
    expect(Object.keys(archivos).sort()).toEqual(["consultas.csv", "contratos.csv", "mensajes.csv", "personas.csv", "propiedades.csv", "tareas.csv"]);
    expect(archivos["propiedades.csv"]).toContain("'=Depto Centro;Alquiler;Departamento;Disponible;ARS;450000,50");
    expect(archivos["propiedades.csv"]).not.toContain("Ajena");
    expect(archivos["personas.csv"]).toContain("Ana Paz;Inquilino;;;549381555 1234");
    expect(archivos["contratos.csv"]).toContain("'=Depto Centro;;Ana Paz;Luis Sosa;;Vigente;01/01/2026;31/12/2027;;ARS;450000");
    expect(archivos["consultas.csv"]).toContain('"Hola; ¿sigue?"');
    expect(archivos["mensajes.csv"]).toMatch(/Sol;Whatsapp;Sol;Buenas/);
    expect(archivos["tareas.csv"]).toContain("Pintar;;Media;Pendiente");

    await plataforma.enviar("post", datos + "/enviar", { por: "correo" }).expect(409);
    config.RESEND_API_KEY = "clave";
    const correo = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("{}", { status: 500 })).mockResolvedValue(Response.json({ id: "1" }));
    vi.stubGlobal("fetch", correo);
    await plataforma.enviar("post", datos + "/enviar", { por: "correo" }).expect(409);
    expect((await admin.get("/cuenta")).body.solicitud.enviadaAt).toBeNull();
    await plataforma.enviar("post", datos + "/enviar", { por: "correo" }).expect(200);
    const mandado = JSON.parse(String(correo.mock.lastCall![1]!.body));
    expect(mandado).toMatchObject({ to: a.admin.email, attachments: [{ filename: "datos-cuenta-a.zip" }] });
    expect(leer(Buffer.from(mandado.attachments[0].content, "base64"))["tareas.csv"]).toContain("Pintar");
    expect((await admin.get("/cuenta")).body.solicitud).toMatchObject({ enviadaAt: expect.any(String), user: { email: a.admin.email } });
    expect(await ultimoAviso(a.admin.email)).toMatchObject({ title: "Enviamos tus datos" });
    await plataforma.get(datos).expect(404);
    // Se puede pedir otra, y marcarla como enviada a mano.
    await admin.enviar("post", "/cuenta/datos").expect(201);
    await plataforma.enviar("post", datos + "/enviar", { por: "manual" }).expect(200);
    expect(correo).toHaveBeenCalledTimes(2);
  });

  it("avisa antes de vencer y al vencer, una sola vez", async () => {
    const operador = await db().user.findFirstOrThrow({ where: { rol: "super_admin" } });
    const avisos = async (userId: string) => (await db().notification.findMany({ where: { userId }, orderBy: { createdAt: "asc" } })).map((n) => n.title);
    await db().tenant.update({ where: { id: a.tenant.id }, data: { pruebaHasta: new Date(dia(5)) } });
    expect(await avisarSuscripciones(dia(-1))).toBe(0);
    expect(await avisarSuscripciones(dia(0))).toBe(2);
    expect(await avisarSuscripciones(dia(1))).toBe(0);
    expect(await avisos(operador.id)).toEqual(["Plan por vencer"]);
    expect(await avisarSuscripciones(dia(6))).toBe(2);
    expect(await avisos(a.admin.id)).toEqual(["Tu plan está por vencer", "Plan vencido"]);
    expect(await avisos(operador.id)).toEqual(["Plan por vencer", "Plan vencido"]);
    expect(await avisos(a.agente.id)).toEqual([]);
    expect((await db().notification.findFirstOrThrow({ where: { userId: operador.id }, orderBy: { createdAt: "desc" } })).body).toContain(a.tenant.nombre + ": el plan venció el ");
    // Con un pago nuevo, el aviso siguiente es por la fecha nueva.
    await plataforma.enviar("post", pagos(), pago({ hasta: dia(40) })).expect(201);
    expect(await avisarSuscripciones(dia(7))).toBe(0);
    expect(await avisarSuscripciones(dia(36))).toBe(2);
  });

  it("el comprobante es privado: lo ven la plataforma y el administrador de esa inmobiliaria", async () => {
    const { body: { pago: creado } } = await plataforma.enviar("post", pagos(), pago()).expect(201), ruta = `${pagos()}/${creado.id}/comprobante`;
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF"), png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40)]);
    const subir = (s: typeof plataforma, archivo: Buffer, nombre = "transferencia.pdf", destino = ruta) => s.enviar("post", `${destino}?nombre=${encodeURIComponent(nombre)}`, archivo).type("application/octet-stream");
    const clave = async () => (await db().pagoSuscripcion.findUniqueOrThrow({ where: { id: creado.id } })).comprobanteClave!, enDisco = (c: string) => existsSync(join(config.LOCAL_STORAGE_DIR, "private", c));
    try {
      expect((await plataforma.get("/platform/pagos?ver=sin_comprobante").expect(200)).body.data).toHaveLength(1);
      await subir(plataforma, Buffer.from("<html>no es un comprobante</html>")).expect(400);
      await subir(plataforma, pdf, "x.pdf", `${pagos(b.tenant.id)}/${creado.id}/comprobante`).expect(404);
      await subir(admin, pdf).expect(403);
      await subir(plataforma, pdf).expect(201);
      const primera = await clave();
      await subir(plataforma, png, "nuevo ñ.png").expect(201);
      expect([enDisco(primera), enDisco(await clave())]).toEqual([false, true]);
      expect((await plataforma.get("/platform/pagos?ver=sin_comprobante")).body.data).toEqual([]);
      const { body: cuenta } = await admin.get("/cuenta").expect(200);
      expect(cuenta.pagos[0].comprobante).toBe("nuevo ñ.png");
      expect(JSON.stringify([cuenta, (await plataforma.get("/platform/pagos")).body])).not.toContain("/comprobantes/");
      const propio = `/cuenta/pagos/${creado.id}/comprobante`, visto = await admin.get(propio).expect(200);
      expect([visto.headers["content-type"], visto.headers["cache-control"], visto.headers["content-disposition"]]).toEqual(["image/png", "private, no-store", "inline; filename*=UTF-8''nuevo%20%C3%B1.png"]);
      await plataforma.get(ruta).expect(200);
      await (await sesion(b.admin.email)).get(propio).expect(404);
      await (await sesion(a.agente.email)).get(propio).expect(403);
      await admin.get(ruta).expect(403);
      // Anulado, la inmobiliaria no lo ve más. La plataforma sí.
      await plataforma.enviar("post", `${pagos()}/${creado.id}/anular`, { motivo: "Cargado dos veces" }).expect(200);
      await admin.get(propio).expect(404);
      await plataforma.get(ruta).expect(200);
    } finally { await rm(join(config.LOCAL_STORAGE_DIR, "private", a.tenant.id), { recursive: true, force: true }); }
  });

  it("los cobros se filtran y se suman por moneda, sin los anulados", async () => {
    const crear = async (id: string, datos: object) => (await plataforma.enviar("post", pagos(id), pago(datos)).expect(201)).body.pago.id as string;
    await crear(a.tenant.id, { fecha: "2026-11-30", importe: 49 }); await crear(b.tenant.id, { fecha: "2026-12-01", importe: 99 }); await crear(b.tenant.id, { fecha: "2026-12-31", importe: 45000.5, moneda: "ARS", medio: "efectivo" });
    const anulado = await crear(a.tenant.id, { fecha: "2026-12-10", importe: 10 });
    await plataforma.enviar("post", `${pagos()}/${anulado}/anular`, { motivo: "Error de carga" }).expect(200);
    const ver = async (filtro: string) => (await plataforma.get("/platform/pagos?" + filtro).expect(200)).body as { data: { importe: string; anuladoMotivo: string | null; tenant: { nombre: string } }[]; totales: object[] };
    const diciembre = await ver("mes=2026-12");
    expect(diciembre.data.map((p) => [p.tenant.nombre, p.importe])).toEqual([[b.tenant.nombre, "45000.5"], [b.tenant.nombre, "99"]]);
    expect(diciembre.totales).toEqual([{ moneda: "USD", importe: "99", cantidad: 1 }, { moneda: "ARS", importe: "45000.5", cantidad: 1 }]);
    expect((await ver("moneda=ARS")).data).toHaveLength(1);
    expect((await ver("mes=2026-12&medio=efectivo")).data).toHaveLength(1);
    expect((await ver("ver=anulados")).data.map((p) => p.anuladoMotivo)).toEqual(["Error de carga"]);
    await plataforma.get("/platform/pagos?mes=2026-13").expect(400);
    await admin.get("/platform/pagos").expect(403);
    expect(await ultimoAviso(a.admin.email)).toMatchObject({ title: "Pago registrado", body: expect.stringMatching(/^Recibimos tu pago de USD 10\. Cubre hasta el /) });
  });

  it("el precio acordado pisa al del plan mientras vale y para esa forma de pago", async () => {
    const { body: { plan } } = await plataforma.enviar("post", "/platform/plans", { nombre: "Asistente", limites: {}, precioMensual: 49, precioAnual: 490 }).expect(201);
    await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { plan_id: plan.id }).expect(200);
    const acordar = (precio: object | null) => plataforma.enviar("put", `/platform/tenants/${a.tenant.id}/precio`, { precio }), precio = async () => (await admin.get("/cuenta").expect(200)).body.precio;
    await acordar({ importe: 40000, moneda: "ARS", motivo: "", hasta: null }).expect(400);
    await acordar({ importe: 40000, moneda: "ARS", motivo: "Primer cliente", hasta: dia(0) }).expect(200);
    const cuenta = (await admin.get("/cuenta")).body;
    expect(cuenta.precio).toEqual({ moneda: "ARS", importe: 40000 });
    expect(JSON.stringify(cuenta)).not.toContain("Primer cliente");
    expect((await plataforma.get("/platform/plans")).body.data.find((p: { id: string }) => p.id === plan.id).tenants[0]).toMatchObject({ moneda: "ARS", precio: 40000 });
    await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { ciclo: "anual" }).expect(200);
    expect(await precio()).toEqual({ moneda: "USD", importe: 490 });
    await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { ciclo: "mensual" }).expect(200);
    await acordar({ importe: 0, moneda: "USD", motivo: "Bonificado", hasta: dia(-1) }).expect(200);
    expect(await precio()).toEqual({ moneda: "USD", importe: 49 });
    await acordar(null).expect(200);
    expect((await plataforma.get("/platform/tenants/" + a.tenant.id)).body.tenant.suscripcion).toMatchObject({ acordado: null, precio: 49, precio_propio: false });
    await admin.enviar("put", `/platform/tenants/${a.tenant.id}/precio`, { precio: null }).expect(403);
  });

  it("los datos para transferir se ven en Mi cuenta y van en el recordatorio", async () => {
    await plataforma.enviar("put", "/platform/transferencia", { alias: "cubiko.pagos", titular: "Joaquín Medina", indicaciones: "" }).expect(200);
    await admin.get("/platform/transferencia").expect(403);
    expect((await admin.get("/cuenta")).body.transferencia).toEqual({ alias: "cubiko.pagos", titular: "Joaquín Medina" });
    const recordar = () => plataforma.enviar("post", `/platform/tenants/${a.tenant.id}/recordatorio`);
    await recordar().expect(409);
    await db().tenant.update({ where: { id: a.tenant.id }, data: { pruebaHasta: new Date(dia(-2)) } });
    expect((await recordar().expect(200)).body).toEqual({ correos: 0 });
    config.RESEND_API_KEY = "clave";
    const correo = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: "1" }));
    vi.stubGlobal("fetch", correo);
    expect((await recordar().expect(200)).body).toEqual({ correos: 1 });
    const { to, text } = JSON.parse(String(correo.mock.lastCall![1]!.body));
    expect(to).toBe(a.admin.email);
    expect(text).toContain(`Tu plan venció el ${dia(-2).split("-").reverse().join("/")}.`);
    expect(text).toContain("Alias: cubiko.pagos\nTitular: Joaquín Medina");
    expect(await ultimoAviso(a.admin.email)).toMatchObject({ title: "Recordatorio de pago", href: "/cuenta" });
    expect(await db().notification.count({ where: { user: { tenantId: b.tenant.id } } })).toBe(0);
    await plataforma.enviar("put", "/platform/transferencia", {}).expect(200);
    expect((await admin.get("/cuenta")).body.transferencia).toBeNull();
    const ctx = { rol: "admin" as const, tenantId: a.tenant.id, userId: a.admin.id };
    expect(await runWithContext(ctx, (tx) => tx.$queryRaw`SELECT * FROM avisar_administradores(${b.tenant.id}::uuid, 'x', 'x', '/')`)).toEqual([]);
    expect(await runWithContext(ctx, (tx) => tx.$queryRaw`SELECT tenant_id FROM cuentas(current_date)`)).toEqual([{ tenant_id: a.tenant.id }]);
  });

  it("guarda una foto por mes de cada inmobiliaria", async () => {
    await db().tenant.update({ where: { id: a.tenant.id }, data: { pruebaHasta: new Date("2027-01-31") } });
    expect(await guardarFotos("2026-12-31")).toBe(2);
    await db().property.create({ data: { tenantId: a.tenant.id, userId: a.admin.id, titulo: "Casa", slug: "casa", operacion: "venta", tipo: "casa", precio: 1 } });
    await guardarFotos("2026-12-31"); await guardarFotos("2027-02-01");
    expect((await db().fotoMensual.findMany({ where: { tenantId: a.tenant.id }, orderBy: { mes: "asc" } })).map((f) => [f.mes.toISOString().slice(0, 10), f.cuenta, f.propiedades, f.usuarios])).toEqual([["2026-12-01", "prueba", 1, 2], ["2027-02-01", "vencida", 1, 2]]);
    expect(await runWithContext({ rol: "admin", tenantId: a.tenant.id, userId: a.admin.id }, (tx) => tx.fotoMensual.count())).toBe(0);
  });
  describe("Acuerdo anual", () => {
    const ruta = () => "/platform/tenants/" + a.tenant.id + "/acuerdos";
    const calendario = { moneda: "USD", cuotas: [
      { importe: 245, vencimiento: "2027-01-01" }, { importe: 245, vencimiento: "2027-07-01" }
    ] };
    const contratar = (datos = calendario) => plataforma.enviar("post", ruta(), datos);
    const abono = (acuerdo_id: string, saldo_esperado = 490, importe = 245) => ({
      acuerdo_id, saldo_esperado, importe, operacion_id: randomUUID(), fecha: dia(0), moneda: "USD", medio: "transferencia"
    });
    const ver = async () => (await admin.get("/cuenta").expect(200)).body;
    beforeEach(async () => {
      const { body: { plan } } = await plataforma.enviar("post","/platform/plans",
        { nombre: "Anual", limites: {}, moneda: "USD", precioAnual: 490 }).expect(201);
      await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { plan_id: plan.id, ciclo: "anual", prueba_hasta: null }).expect(200);
    });

    it("imputa una vez, liquida las dos cuotas y reabre la primera sin dar cobertura a través del hueco", async () => {
      const { body: { acuerdo: a1 } } = await contratar().expect(201);
      expect(a1).toMatchObject({ precio: "490.00", saldo: "490.00", proximo: "2027-01-01", cubierto: null, hasta: "2027-12-31" });
      await contratar().expect(409);
      await plataforma.enviar("post", pagos(), pago({ desde: "2027-01-01", hasta: "2027-06-30" })).expect(409);
      const datos = abono(a1.id);
      const respuestas = await Promise.all([datos, datos].map(d => plataforma.enviar("post", pagos(), d)));
      expect(respuestas.map(r => r.status).sort()).toEqual([201,409]);
      const primero = respuestas.find(r => r.status === 201)!.body.pago;
      const uno = await ver();
      expect(uno).toMatchObject({ vence: "2027-06-30", acuerdo: { saldo: "245.00", proximo: "2027-07-01", cubierto: "2027-06-30" } });
      const ficha = (await plataforma.get("/platform/tenants/" + a.tenant.id).expect(200)).body.tenant;
      expect(ficha.suscripcion.acuerdo).toEqual(uno.acuerdo);
      await plataforma.enviar("post", ruta()+"/"+a1.id+"/anular", { motivo: "Con pagos" }).expect(409);
      await plataforma.enviar("post", pagos(), abono(a1.id,245)).expect(201);
      expect(await ver()).toMatchObject({ vence: "2027-12-31", acuerdo: { saldo: "0.00", proximo: null } });
      await plataforma.enviar("post", pagos()+"/"+primero.id+"/anular", { motivo: "Error de registro" }).expect(200);
      expect(await ver()).toMatchObject({ vence: null, acuerdo: { saldo: "245.00", proximo: "2027-01-01", cubierto: null } });
      await plataforma.enviar("post", pagos(), { ...datos, saldo_esperado: 245 }).expect(409);
      await plataforma.enviar("post", pagos(), abono(a1.id,245)).expect(201);
      expect((await ver()).vence).toBe("2027-12-31");
      expect(await db().imputacionSuscripcion.count()).toBe(3);
    });

    it("admite centavos, anticipos y un pago que cancela varias cuotas", async () => {
      const { body: { acuerdo: ac } } = await contratar().expect(201);
      await plataforma.enviar("post", pagos(), abono(ac.id,490,100.15)).expect(201);
      expect(await ver()).toMatchObject({ vence: null, acuerdo: { saldo: "389.85", cuotas: [{ saldo: "144.85" },{ saldo: "245.00" }] } });
      await plataforma.enviar("post", pagos(), abono(ac.id,389.85,389.86)).expect(400);
      await plataforma.enviar("post", pagos(), { ...abono(ac.id,389.85), moneda: "ARS" }).expect(400);
      await plataforma.enviar("post", pagos(), abono(ac.id,389.85,389.85)).expect(201);
      expect(await db().imputacionSuscripcion.count()).toBe(3);
      expect(await ver()).toMatchObject({ vence: "2027-12-31", acuerdo: { saldo: "0.00" } });
    });

    it("valida precio, fechas y período bisiesto, mantiene el acuerdo y permite anularlo sin pagos", async () => {
      await contratar({ ...calendario, moneda: "ARS" }).expect(409);
      await contratar({ ...calendario, cuotas: calendario.cuotas.toReversed() }).expect(400);
      await contratar({ ...calendario, cuotas: calendario.cuotas.map(c => ({ ...c, importe: 244 })) }).expect(400);
      await plataforma.enviar("put",ruta().replace(/acuerdos$/,"precio"),{ precio: { importe: 400, moneda: "USD", motivo: "Descuento", hasta: null } }).expect(200);
      const { body: { acuerdo: ac } } = await contratar({ moneda:"USD", cuotas:[
        { importe:150.33, vencimiento:"2028-02-29" }, { importe:249.67, vencimiento:"2028-07-10" }
      ] }).expect(201);
      expect(ac.hasta).toBe("2029-02-28");
      await plataforma.enviar("patch", "/tenants/"+a.tenant.id, { ciclo:"mensual" }).expect(409);
      await plataforma.enviar("put",ruta().replace(/acuerdos$/,"precio"),{ precio:null }).expect(200);
      expect((await ver()).acuerdo.precio).toBe("400.00");
      await plataforma.enviar("post",ruta()+"/"+ac.id+"/anular",{ motivo:"Fechas corregidas" }).expect(200);
      expect((await ver()).acuerdo).toBeNull();
      await plataforma.enviar("patch", "/tenants/"+a.tenant.id, { ciclo:"mensual" }).expect(200);
      await contratar().expect(409);
    });

    it("aísla el acuerdo por inmobiliaria, protege a soporte y valida el total también en PostgreSQL", async () => {
      const { body: { acuerdo: ac } } = await contratar().expect(201);
      const otro = await sesion(b.admin.email);
      expect((await otro.get("/cuenta")).body.acuerdo).toBeNull();
      await plataforma.enviar("post", pagos(b.tenant.id), abono(ac.id)).expect(404);
      await admin.enviar("post",ruta(),calendario).expect(403);
      const op = await db().user.findFirstOrThrow({ where: { rol: "super_admin" } });
      const ayuda = await db().user.create({ data: { nombre:"Soporte", email:"ayuda@test.test", rol:"super_admin", nivel:"soporte", passwordHash:op.passwordHash } });
      const soporte = await sesion(ayuda.email);
      await soporte.enviar("post",ruta(),calendario).expect(403);
      expect((await soporte.get("/platform/tenants/"+a.tenant.id).expect(200)).body.tenant.suscripcion.acuerdo).toBeNull();
      for (const ctx of [{rol:"admin" as const,tenantId:b.tenant.id,userId:b.admin.id},{rol:"super_admin" as const,userId:ayuda.id}]) {
        expect(await runWithContext(ctx, tx => tx.cuotaSuscripcion.count())).toBe(0);
        expect(await runWithContext(ctx, tx => tx.$queryRaw`SELECT * FROM acuerdos_de(${a.tenant.id}::uuid)`)).toEqual([]);
      }
      await expect(db().acuerdoSuscripcion.create({data:{ tenantId:b.tenant.id, desde:new Date("2027-01-01"),hasta:new Date("2027-12-31"),precio:12,moneda:"USD" }})).rejects.toThrow();
    });

    it("avisa una vez por etapa, usa el saldo de la cuota e interrumpe los avisos al cobrar", async () => {
      const { body: { acuerdo: ac } } = await contratar().expect(201);
      await plataforma.enviar("post", pagos(), abono(ac.id,490,300)).expect(201);
      expect(await avisarSuscripciones("2027-06-25")).toBe(0);
      expect(await avisarSuscripciones("2027-06-26")).toBeGreaterThan(0);
      expect(await avisarSuscripciones("2027-07-01")).toBe(0);
      expect((await ultimoAviso(a.admin.email))?.body).toContain("USD 190");
      expect(await avisarSuscripciones("2027-07-02")).toBeGreaterThan(0);
      expect(await avisarSuscripciones("2027-07-03")).toBe(0);
      await plataforma.enviar("post",ruta().replace(/acuerdos$/,"recordatorio")).expect(200);
      expect((await ultimoAviso(a.admin.email))?.body).toMatch(/cuota 2.*01\/07\/2027.*USD 190/);
      await plataforma.enviar("post", pagos(), abono(ac.id,190,190)).expect(201);
      expect(await avisarSuscripciones("2027-07-04")).toBe(0);
      expect(await db().avisoCuota.count()).toBe(2);
    });
  });
});
