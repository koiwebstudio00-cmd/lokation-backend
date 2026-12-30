import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { runWithContext } from "../src/lib/prisma.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Inicio de la plataforma", () => {
  const app = buildTestApp(), db = adminDb;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let plataforma: Awaited<ReturnType<typeof sesion>>;
  async function sesion(email: string) {
    const s = request.agent(app);
    await s.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return (ruta: string) => s.get("/v1" + ruta);
  }
  const ver = async () => (await plataforma("/platform/inicio").expect(200)).body;

  beforeEach(async () => {
    await truncateAll();
    [a, b] = [await seedTenantWithUsers("inicio-a"), await seedTenantWithUsers("inicio-b")];
    plataforma = await sesion((await seedSuperAdmin()).email);
  });

  it("junta lo que hay para resolver y nadie más lo ve", async () => {
    const vacia = await db().tenant.create({ data: { nombre: "Sin estrenar", slug: "sin-estrenar" } });
    for (const tenantId of [vacia.id, a.tenant.id]) await db().invitation.create({ data: { tenantId, email: randomUUID().slice(0, 8) + "@x.test", rol: "admin", tokenHash: randomUUID(), expiresAt: new Date(), invitedBy: a.admin.id } });
    await db().pagoSuscripcion.createMany({ data: [null, new Date()].map((anuladoAt) => ({ tenantId: a.tenant.id, fecha: new Date(), desde: new Date(), hasta: new Date(), moneda: "USD", importe: 1, medio: "otro", anuladoAt })) });
    const reporte = (titulo: string, estado: "nuevo" | "resuelta" = "nuevo") => db().feedbackItem.create({ data: { tenantId: a.tenant.id, autorId: a.admin.id, tipo: "problema", titulo, descripcion: "Detalle del problema", estado } });
    // Uno por segundo: el orden no depende de que entren en el mismo milisegundo.
    let segundo = 0; const comentar = (feedbackId: string, autorTenantId: string | null) => db().feedbackComentario.create({ data: { tenantId: a.tenant.id, feedbackId, autorId: a.admin.id, autorTenantId, cuerpo: "Respuesta", createdAt: new Date(Date.now() + 1000 * segundo++) } });
    await reporte("Sin respuesta"); await reporte("Resuelto", "resuelta");
    await comentar((await reporte("Respondido")).id, null);
    const vuelve = await reporte("Volvió a escribir"); await comentar(vuelve.id, null); await comentar(vuelve.id, a.tenant.id);
    const inicio = await ver();
    expect(inicio.invitaciones.map((i: { tenant: { nombre: string } }) => i.tenant.nombre)).toEqual(["Sin estrenar"]);
    expect(inicio.sinComprobante).toBe(1);
    expect(inicio.feedback.map((f: { titulo: string }) => f.titulo)).toEqual(["Sin respuesta", "Volvió a escribir"]);
    expect(JSON.stringify(inicio)).not.toMatch(/Detalle del problema|tokenHash/);
    await (await sesion(a.admin.email))("/platform/inicio").expect(403);
    const ctx = { rol: "admin" as const, tenantId: a.tenant.id, userId: a.admin.id };
    expect(await runWithContext(ctx, (tx) => tx.$queryRaw`SELECT * FROM puesta_en_marcha()`)).toEqual([]);
    expect(await runWithContext(ctx, (tx) => tx.$queryRaw`SELECT * FROM cupos_completos()`)).toEqual([]);
  });

  it("dice qué le falta a cada cliente según su plan, y quién se quedó sin cupo", async () => {
    const pasos = async (id: string) => (await ver()).puesta.find((p: { tenant_id: string }) => p.tenant_id === id)?.pasos;
    expect(await pasos(a.tenant.id)).toEqual({ ingreso: false, datos: false, propiedades: false, whatsapp: false, plantilla: false, web: false });
    await sesion(a.admin.email);
    await db().tenant.update({ where: { id: a.tenant.id }, data: { funciones: { martina: true, plantillas: false }, logoUrl: "https://x.test/logo.png", configSitio: { telefono: "3815551234" }, limites: { mensajes_ia: 5, seguimientos: 0, usuarios: 1 } } });
    await db().property.create({ data: { tenantId: a.tenant.id, userId: a.admin.id, titulo: "Casa", slug: "casa", operacion: "venta", tipo: "casa", precio: 1 } });
    await db().channelAccount.create({ data: { tenantId: a.tenant.id, conectadaPor: a.admin.id, canal: "whatsapp", zernioProfileId: "p", zernioAccountId: "c" } });
    expect(await pasos(a.tenant.id)).toEqual({ ingreso: true, datos: true, propiedades: true, whatsapp: true, web: false, martina: true });
    expect((await pasos(b.tenant.id)).propiedades).toBe(false);
    expect((await ver()).cupos).toEqual([]);
    await db().$executeRaw`INSERT INTO consumo_mensual(tenant_id, mes, concepto, cantidad) VALUES (${a.tenant.id}::uuid, mes_de(now()), 'mensaje', 5)`;
    expect((await ver()).cupos).toEqual([{ tenant_id: a.tenant.id, clave: "mensajes_ia", limite: 5 }]);
    await db().tenant.update({ where: { id: a.tenant.id }, data: { estado: "suspendido" } });
    expect(await pasos(a.tenant.id)).toBeUndefined();
  });
});
