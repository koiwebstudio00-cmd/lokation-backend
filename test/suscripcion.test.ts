import { randomUUID } from "node:crypto";
import request from "supertest";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { runWithContext } from "../src/lib/prisma.js";
import { avisarSuscripciones, estadoDeCuenta } from "../src/modules/suscripcion/service.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

const dia = (dias: number) => new Date(Date.now() - 3 * 3_600_000 + dias * 86_400_000).toISOString().slice(0, 10);

it("el estado de la cuenta sale de la prueba y de los pagos", () => {
  const cuenta = (pruebaHasta: string | null, pagadoHasta: string | null, estado = "activo") => estadoDeCuenta({ estado, pruebaHasta, pagadoHasta }, "2027-01-10");
  expect(cuenta(null, null)).toEqual({ estado: "sin_vencimiento", vence: null });
  expect(cuenta("2027-01-10", null)).toEqual({ estado: "prueba", vence: "2027-01-10" });
  expect(cuenta("2027-01-09", null)).toEqual({ estado: "vencida", vence: "2027-01-09" });
  expect(cuenta("2027-01-09", "2027-02-09")).toEqual({ estado: "al_dia", vence: "2027-02-09" });
  expect(cuenta("2027-01-31", "2027-01-05")).toEqual({ estado: "prueba", vence: "2027-01-31" });
  expect(cuenta(null, "2027-02-09", "suspendido").estado).toBe("suspendida");
});

describe.runIf(DB_AVAILABLE)("Suscripción y Mi cuenta", () => {
  const app = buildTestApp(), db = adminDb;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let plataforma: Awaited<ReturnType<typeof sesion>>, admin: typeof plataforma;
  async function sesion(email: string) {
    const s = request.agent(app);
    const { body } = await s.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return { get: (ruta: string) => s.get("/v1" + ruta), enviar: (metodo: "post" | "patch", ruta: string, datos: object = {}) => s[metodo]("/v1" + ruta).set("x-csrf-token", body.csrf_token).send(datos) };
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

  it("el administrador ve su plan, el vencimiento y sus pagos; la plataforma los carga", async () => {
    const { body: { plan } } = await plataforma.enviar("post", "/platform/plans", { nombre: "Asistente", limites: { propiedades: 34, usuarios: 1 }, moneda: "USD", precioMensual: 49, precioAnual: 490 }).expect(201);
    await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { plan_id: plan.id, limites: { usuarios: 2 }, prueba_hasta: dia(3) }).expect(200);
    expect((await admin.get("/cuenta").expect(200)).body).toMatchObject({ estado: "prueba", vence: dia(3), ciclo: "mensual", plan: { nombre: "Asistente", moneda: "USD", precio: 49 },
      limites: { propiedades: 34, usuarios: 2 }, uso: { propiedades: 0, usuarios: 2 }, inmobiliaria: { nombre: a.tenant.nombre }, pagos: [], solicitud: null });
    await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { ciclo: "anual" }).expect(200);
    await plataforma.enviar("post", pagos(), pago({ hasta: dia(-1) })).expect(400);
    await plataforma.enviar("post", pagos(randomUUID()), pago()).expect(404);
    const { body: { pago: creado } } = await plataforma.enviar("post", pagos(), pago({ nota: "Interna" })).expect(201);
    const cuenta = (await admin.get("/cuenta").expect(200)).body;
    expect(cuenta).toMatchObject({ estado: "al_dia", desde: dia(0), vence: dia(30), plan: { precio: 490 }, pagos: [{ id: creado.id, importe: "49", moneda: "USD", medio: "transferencia" }] });
    expect(JSON.stringify(cuenta)).not.toContain("Interna");
    const ficha = (await plataforma.get("/platform/tenants/" + a.tenant.id).expect(200)).body.tenant;
    expect(ficha.suscripcion).toMatchObject({ estado: "al_dia", ciclo: "anual", pruebaHasta: dia(3), solicitud: null, pagos: [{ nota: "Interna", anuladoAt: null }] });
    expect((await plataforma.get("/tenants")).body.data.find((t: { id: string }) => t.id === a.tenant.id)).toMatchObject({ cuenta: { estado: "al_dia" }, pideDatos: false });
    // Anular deja el registro y devuelve el vencimiento anterior.
    await plataforma.enviar("post", `${pagos(b.tenant.id)}/${creado.id}/anular`).expect(404);
    await plataforma.enviar("post", `${pagos()}/${creado.id}/anular`).expect(200);
    await plataforma.enviar("post", `${pagos()}/${creado.id}/anular`).expect(404);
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
    expect(await avisarSuscripciones(dia(0))).toBe(1);
    expect(await avisarSuscripciones(dia(1))).toBe(0);
    expect(await avisos(operador.id)).toEqual([]);
    expect(await avisarSuscripciones(dia(6))).toBe(2);
    expect(await avisos(a.admin.id)).toEqual(["Tu plan está por vencer", "Plan vencido"]);
    expect(await avisos(a.agente.id)).toEqual([]);
    expect((await db().notification.findFirstOrThrow({ where: { userId: operador.id } })).body).toContain(a.tenant.nombre + ": el plan venció el ");
    // Con un pago nuevo, el aviso siguiente es por la fecha nueva.
    await plataforma.enviar("post", pagos(), pago({ hasta: dia(40) })).expect(201);
    expect(await avisarSuscripciones(dia(7))).toBe(0);
    expect(await avisarSuscripciones(dia(36))).toBe(1);
  });
});
