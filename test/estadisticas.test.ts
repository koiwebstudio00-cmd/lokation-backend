import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { runWithContext } from "../src/lib/prisma.js";
import { guardarFotos } from "../src/modules/suscripcion/service.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

type Dato = { tema: string; clave: string; valor: number; mes?: string; tenant_id?: string };
describe.runIf(DB_AVAILABLE)("Estadísticas de la plataforma", () => {
  const app = buildTestApp(), db = adminDb;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let plataforma: Awaited<ReturnType<typeof sesion>>, admin: typeof plataforma;
  async function sesion(email: string) {
    const s = request.agent(app);
    const { body } = await s.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return { get: (ruta: string) => s.get("/v1" + ruta), enviar: (metodo: "put" | "delete", ruta: string, datos: object) => s[metodo]("/v1" + ruta).set("x-csrf-token", body.csrf_token).send(datos) };
  }
  const ver = async (desde: string, hasta: string, id?: string) => (await plataforma.get(`/platform/estadisticas?desde=${desde}&hasta=${hasta}${id ? "&inmobiliaria=" + id : ""}`).expect(200)).body as
    { meses: string[]; serie: Dato[]; anterior: Dato[]; ahora: Dato[]; inmobiliarias?: Dato[]; respuesta: { actual: number | null; anterior: number | null }; respuestas?: { tenant_id: string; minutos: number }[] };
  const suma = (datos: Dato[], tema: string, clave?: string) => datos.filter((d) => d.tema === tema && (clave === undefined || d.clave === clave)).reduce((s, d) => s + d.valor, 0);
  const consulta = (t: typeof a, fecha: string, datos: object = {}) => db().lead.create({ data: { tenantId: t.tenant.id, nombre: "Privado", mensaje: "Privado", canal: "whatsapp", createdAt: new Date(fecha), ...datos } });
  const consumo = (t: typeof a, mes: string, concepto: string, cantidad: number, modelo = "", entrada = 0, salida = 0) =>
    db().$executeRaw`INSERT INTO consumo_mensual(tenant_id, mes, concepto, modelo, cantidad, tokens_entrada, tokens_salida) VALUES (${t.tenant.id}::uuid, ${mes}::date, ${concepto}, ${modelo}, ${cantidad}, ${entrada}::bigint, ${salida}::bigint)`;

  beforeEach(async () => {
    await truncateAll();
    await db().precioIA.deleteMany();
    await db().plan.deleteMany({ where: { nombre: { not: "Inicial" } } });
    [a, b] = [await seedTenantWithUsers("estad-a"), await seedTenantWithUsers("estad-b")];
    await db().tenant.updateMany({ data: { createdAt: new Date("2026-08-15T12:00:00Z") } });
    plataforma = await sesion((await seedSuperAdmin()).email);
    admin = await sesion(a.admin.email);
  });

  it("los totales son la suma de las inmobiliarias y coinciden con las analíticas de cada una", async () => {
    // El 1 de octubre a la 1 UTC todavía es septiembre en Tucumán.
    await consulta(a, "2026-10-01T01:00:00Z"); await consulta(a, "2026-10-01T04:00:00Z", { tomadoAt: new Date("2026-10-01T04:30:00Z") });
    await consulta(a, "2026-11-10T12:00:00Z", { canal: "instagram", tomadoAt: new Date("2026-11-10T12:10:00Z") }); await consulta(b, "2026-11-30T23:00:00Z", { tomadoAt: new Date("2026-11-30T23:50:00Z") });
    // Una prueba desde el panel no es una consulta.
    await consulta(a, "2026-11-12T12:00:00Z", { canal: "web", canalRef: "prueba:1" });
    const todo = await ver("2026-10", "2026-11");
    expect(todo.meses).toEqual(["2026-10", "2026-11"]);
    expect(todo.serie.filter((d) => d.tema === "consultas").map((d) => [d.mes, d.clave, d.valor]).sort()).toEqual([["2026-10", "whatsapp", 1], ["2026-11", "instagram", 1], ["2026-11", "whatsapp", 1]]);
    expect(suma(todo.anterior, "consultas")).toBe(1);
    const [deA, deB] = [await ver("2026-10", "2026-11", a.tenant.id), await ver("2026-10", "2026-11", b.tenant.id)];
    expect([suma(deA.serie, "consultas"), suma(deB.serie, "consultas"), suma(todo.inmobiliarias!, "consultas")]).toEqual([2, 1, 3]);
    expect(deA.inmobiliarias).toBeUndefined();
    const { body } = await admin.get("/analytics/overview?from=2026-10-01&to=2026-11-30&timezone=America/Argentina/Tucuman").expect(200);
    expect([body.kpis.leads_created, body.kpis.median_take_minutes]).toEqual([suma(deA.serie, "consultas"), deA.respuesta.actual]);
    expect(deA.respuesta.actual).toBe(20);
    expect(todo.respuesta).toEqual({ actual: 30, anterior: null });
    expect(JSON.stringify(todo)).not.toContain("Privado");
  });

  it("el costo de IA usa el precio que regía cada mes y avisa lo que no tiene precio", async () => {
    await consumo(a, "2026-10-01", "respuesta", 4, "gpt-x", 2_000_000, 500_000); await consumo(a, "2026-11-01", "respuesta", 4, "gpt-x", 2_000_000, 500_000);
    await consumo(b, "2026-11-01", "adjunto", 10, "voz"); await consumo(b, "2026-11-01", "prueba", 1, "sin-precio", 10, 10); await consumo(b, "2026-11-01", "mensaje", 9); await consumo(b, "2026-11-01", "seguimiento", 2);
    const precio = (datos: object) => plataforma.enviar("put", "/platform/precios-ia", { entrada: 0, salida: 0, unidad: 0, ...datos });
    await precio({ modelo: "gpt-x", desde: "2026-01", entrada: 1, salida: 4 }).expect(200); await precio({ modelo: "gpt-x", desde: "2026-11", entrada: 0.5, salida: 2 }).expect(200); await precio({ modelo: "voz", desde: "2026-01", unidad: 0.01 }).expect(200);
    await precio({ modelo: "gpt-x", desde: "2026-13", entrada: 1 }).expect(400);
    const { serie } = await ver("2026-10", "2026-11"), costo = (mes: string, clave: string) => serie.find((d) => d.tema === "ia_costo" && d.mes === mes && d.clave === clave)?.valor;
    expect([costo("2026-10", "respuesta|gpt-x"), costo("2026-11", "respuesta|gpt-x"), costo("2026-11", "adjunto|voz"), costo("2026-11", "prueba|sin-precio")]).toEqual([4, 2, 0.1, undefined]);
    expect([suma(serie, "mensajes"), suma(serie, "seguimientos"), suma(serie, "ia_cantidad")]).toEqual([9, 2, 19]);
    const { body } = await plataforma.get("/platform/precios-ia").expect(200);
    expect(body.modelos).toEqual(["gpt-x", "sin-precio", "voz"]);
    expect(body.precios[0]).toEqual({ modelo: "gpt-x", desde: "2026-11", entrada: 0.5, salida: 2, unidad: 0 });
    await plataforma.enviar("delete", "/platform/precios-ia", { modelo: "gpt-x", desde: "2026-11" }).expect(200);
    await plataforma.enviar("delete", "/platform/precios-ia", { modelo: "gpt-x", desde: "2026-11" }).expect(404);
    expect((await ver("2026-11", "2026-11", a.tenant.id)).serie.find((d) => d.tema === "ia_costo")?.valor).toBe(4);
    await admin.enviar("put", "/platform/precios-ia", { modelo: "x", desde: "2026-01", entrada: 1, salida: 1, unidad: 0 }).expect(403);
  });

  it("junta ingresos, altas, bajas, pruebas y lo que hay hoy", async () => {
    const plan = await db().plan.create({ data: { nombre: "Asistente", precioMensual: 60, precioAnual: 600 } });
    await db().tenant.updateMany({ data: { planId: plan.id } });
    await db().tenant.update({ where: { id: a.tenant.id }, data: { ciclo: "anual", pruebaHasta: new Date("2026-09-10") } });
    await db().tenant.update({ where: { id: b.tenant.id }, data: { pruebaHasta: new Date("2026-09-20") } });
    const pago = (fecha: string, hasta: string, datos: object = {}) => db().pagoSuscripcion.create({ data: { tenantId: a.tenant.id, fecha: new Date(fecha), desde: new Date(fecha), hasta: new Date(hasta), moneda: "USD", importe: 600, medio: "transferencia", ...datos } });
    await pago("2026-09-10", "2027-09-09");
    // Se cuenta por la fecha en que pagó, no por el período que cubre.
    await pago("2026-10-02", "2026-09-30", { desde: new Date("2026-09-01"), importe: 7 }); await pago("2026-08-30", "2026-09-30", { desde: new Date("2026-09-01"), importe: 9 }); await pago("2026-09-11", "2027-09-09", { anuladoAt: new Date() }); await pago("2026-09-12", "2026-09-13", { moneda: "ARS", importe: 1000 });
    await guardarFotos("2026-09-30");
    await db().cliente.create({ data: { tenantId: b.tenant.id, bajaAt: new Date("2026-09-25T12:00:00Z"), bajaMotivo: "precio" } });
    await db().property.create({ data: { tenantId: a.tenant.id, userId: a.admin.id, titulo: "Casa", slug: "casa", operacion: "venta", tipo: "casa", precio: 1, estado: "reservado", createdAt: new Date("2026-09-05T12:00:00Z") } });
    const { serie, anterior, ahora } = await ver("2026-09", "2026-09"), de = (tema: string) => Object.fromEntries(serie.filter((d) => d.tema === tema).map((d) => [d.clave, d.valor]));
    expect(de("cobrado")).toEqual({ USD: 600, ARS: 1000 });
    expect(de("cobrado_plan")).toEqual({ "USD|Asistente": 600, "ARS|Asistente": 1000 });
    // Una paga por año, 50 por mes; la otra venció la prueba y debe 60.
    expect(de("esperado")).toEqual({ USD: 110 });
    expect(de("bajas")).toEqual({ precio: 1 });
    expect(de("pruebas")).toEqual({ terminadas: 2, pagaron: 1 });
    expect(de("foto")).toEqual({ propiedades: 0, publicadas: 0, contratos: 0, usuarios: 4 });
    expect(suma(serie, "propiedades")).toBe(1);
    expect(suma(anterior, "altas")).toBe(2);
    expect(suma(anterior, "cobrado")).toBe(9);
    expect(ahora).toEqual(expect.arrayContaining([{ tema: "propiedades", clave: "reservado", valor: 1 }, { tema: "operaciones", clave: "venta", valor: 1 }]));
  });

  it("solo las ve la plataforma", async () => {
    await admin.get("/platform/estadisticas?desde=2026-09&hasta=2026-09").expect(403);
    await plataforma.get("/platform/estadisticas?desde=2026-09&hasta=2026-08").expect(400);
    await plataforma.get("/platform/estadisticas?desde=2020-01&hasta=2026-08").expect(400);
    const ctx = { rol: "admin" as const, tenantId: a.tenant.id, userId: a.admin.id };
    for (const consulta of ["estadisticas('2026-01-01', '2027-01-01')", "estado_actual('2026-12-01')", "tiempos_de_respuesta('2026-01-01', '2027-01-01')"])
      expect(await runWithContext(ctx, (tx) => tx.$queryRawUnsafe(`SELECT * FROM ${consulta}`))).toEqual([]);
    await expect(runWithContext(ctx, (tx) => tx.$queryRaw`SELECT * FROM consultas_reales`)).rejects.toThrow();
    expect(await runWithContext(ctx, (tx) => tx.precioIA.count())).toBe(0);
  });
});
