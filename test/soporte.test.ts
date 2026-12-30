import * as OTPAuth from "otpauth";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { runWithContext, soloLectura } from "../src/lib/prisma.js";
import { recuperarSuperadmin } from "../src/modules/platform/recuperar.cli.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

const dia = (dias: number) => new Date(Date.now() - 3 * 3_600_000 + dias * 86_400_000).toISOString().slice(0, 10);

describe.runIf(DB_AVAILABLE)("Soporte y equipo", () => {
  const app = buildTestApp(), db = adminDb;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a, dueno: Awaited<ReturnType<typeof seedSuperAdmin>>, ayuda: typeof dueno;
  let completo: Awaited<ReturnType<typeof sesion>>, soporte: typeof completo, admin: typeof completo;
  function cliente(agente: ReturnType<typeof request.agent>, csrf: string) {
    return { get: (ruta: string) => agente.get("/v1" + ruta), enviar: (metodo: "post" | "patch" | "put" | "delete", ruta: string, datos: object = {}) => agente[metodo]("/v1" + ruta).set("x-csrf-token", csrf).send(datos) };
  }
  async function sesion(email: string, otp?: string) {
    const agente = request.agent(app), { body } = await agente.post("/v1/auth/login").send({ email, password: TEST_PASSWORD, otp }).expect(200);
    return cliente(agente, body.csrf_token);
  }
  /** Entra al panel como lo hace superadmin. */
  async function entrar(quien = completo, tenant = a) {
    const { body } = await quien.enviar("post", `/platform/tenants/${tenant.tenant.id}/soporte/entrar`).expect(200), codigo = new URL(body.url).searchParams.get("codigo")!, agente = request.agent(app);
    const res = await agente.post("/v1/auth/soporte").send({ codigo }).expect(200), csrf = /csrf_token=([^;]+)/.exec(res.get("Set-Cookie")!.filter((c) => !c.includes("csrf_token=;")).join())![1]!;
    return { ...cliente(agente, csrf), codigo };
  }

  beforeEach(async () => {
    await truncateAll();
    dueno = await seedSuperAdmin();
    ayuda = await db().user.create({ data: { nombre: "Ayuda", email: "ayuda@test.test", passwordHash: dueno.passwordHash, rol: "super_admin", nivel: "soporte" } });
    [a, b] = [await seedTenantWithUsers("soporte-a"), await seedTenantWithUsers("soporte-b")];
    [completo, soporte, admin] = [await sesion(dueno.email), await sesion(ayuda.email), await sesion(a.admin.email)];
  });
  afterEach(() => { config.EXIGIR_2FA = false; });

  it("Soporte atiende a las inmobiliarias, sin pagos, planes, bajas ni equipo", async () => {
    const plan = await db().plan.create({ data: { nombre: "Con precio " + Date.now(), precioMensual: 49, limites: {} } }), id = a.tenant.id;
    await db().tenant.update({ where: { id }, data: { planId: plan.id, pruebaHasta: new Date(dia(5)) } });
    await db().cliente.create({ data: { tenantId: id, precio: 40, precioMoneda: "USD", precioCiclo: "mensual", precioMotivo: "Primer cliente" } });
    const pago = { fecha: dia(0), desde: dia(0), hasta: dia(30), moneda: "USD", importe: 40, medio: "transferencia" };
    await completo.enviar("post", `/platform/tenants/${id}/pagos`, pago).expect(201);
    for (const [metodo, ruta, datos] of [["post", `/platform/tenants/${id}/pagos`, pago], ["put", `/platform/tenants/${id}/precio`, { precio: null }], ["patch", `/tenants/${id}`, { estado: "suspendido" }], ["patch", `/tenants/${id}`, { funciones: { martina: true } }], ["post", `/platform/tenants/${id}/baja`, { motivo: "otro" }], ["delete", `/platform/tenants/${id}`, {}],
      ["post", "/platform/plans", { nombre: "Otro" }], ["post", "/platform/operators", { nombre: "Otro", email: "x@test.test", password: "una-clave-bien-larga" }], ["patch", `/platform/operators/${ayuda.id}`, { nivel: "completo" }], ["put", "/platform/soporte/contacto", {}], ["put", "/platform/transferencia", {}], ["post", "/tenants", {}]] as const) {
      expect([metodo, ruta, (await soporte.enviar(metodo, ruta, datos)).status]).toEqual([metodo, ruta, 403]);
    }
    for (const ruta of ["/platform/pagos", "/platform/plans", "/platform/precios-ia", "/platform/transferencia", `/platform/tenants/${id}/datos`]) await soporte.get(ruta).expect(403);
    // Lo que ve no trae importes.
    const vistas = await Promise.all(["/tenants", `/platform/tenants/${id}`, "/platform/inicio", `/platform/estadisticas?desde=${dia(0).slice(0, 7)}&hasta=${dia(0).slice(0, 7)}`, "/platform/actividad"].map(async (ruta) => (await soporte.get(ruta).expect(200)).body));
    expect(vistas[0].data.find((t: { id: string }) => t.id === id).cuenta).toMatchObject({ estado: "al_dia", vence: dia(30), precio: null, moneda: null });
    expect(vistas[1].tenant).toMatchObject({ plan: { nombre: plan.nombre, precioMensual: null }, suscripcion: { pagos: [], acordado: null, precio: null } });
    expect(JSON.stringify(vistas)).not.toMatch(/cobrado|esperado|Primer cliente|"(?:precio\w*|importe)":"?\d/);
    // Y puede ayudar.
    await soporte.enviar("post", `/platform/tenants/${id}/notas`, { texto: "Llamó por WhatsApp" }).expect(201);
    await soporte.enviar("post", `/platform/tenants/${id}/usuarios/${a.agente.id}/sesiones`).expect(200);
    await soporte.enviar("patch", "/users/me", { nombre: "Ayuda bis" }).expect(200);
    // La base tiene la misma regla, aunque se saltee la API.
    const ctx = { rol: "super_admin" as const, userId: ayuda.id };
    expect(await runWithContext(ctx, (tx) => tx.pagoSuscripcion.count())).toBe(0);
    expect((await runWithContext(ctx, (tx) => tx.tenant.updateMany({ where: { id }, data: { estado: "suspendido" } }))).count).toBe(0);
    expect((await runWithContext(ctx, (tx) => tx.plan.updateMany({ data: { precioMensual: 1 } }))).count).toBe(0);
    expect((await runWithContext(ctx, (tx) => tx.user.updateMany({ where: { id: dueno.id }, data: { nombre: "x" } }))).count).toBe(0);
    await expect(runWithContext(ctx, (tx) => tx.user.updateMany({ where: { id: ayuda.id }, data: { nivel: "completo" } }))).rejects.toThrow();
    await expect(runWithContext(ctx, (tx) => tx.pagoSuscripcion.createMany({ data: { ...pago, fecha: new Date(), desde: new Date(), hasta: new Date(), tenantId: id } }))).rejects.toThrow();
  });

  it("el nivel lo cambia otro superadministrador completo, y siempre queda uno", async () => {
    await completo.enviar("patch", `/platform/operators/${dueno.id}`, { nivel: "soporte" }).expect(409);
    await completo.enviar("patch", `/platform/operators/${ayuda.id}`, { nivel: "completo" }).expect(200);
    await soporte.get("/platform/pagos").expect(401);
    const { body } = await completo.get("/platform/operators").expect(200);
    expect(body.data.find((o: { id: string }) => o.id === ayuda.id)).toMatchObject({ nivel: "completo", dosPasos: false, sesiones: 0 });
    expect((await completo.get("/platform/actividad?tipo=equipo")).body.data[0].detalle.cambios).toEqual([{ campo: "Nivel", antes: "Soporte", despues: "Completo" }]);
  });

  it("sin dos pasos no se usa la plataforma; solo se pueden activar", async () => {
    config.EXIGIR_2FA = true;
    expect((await completo.get("/auth/me").expect(200)).body.user).toMatchObject({ nivel: "completo", falta2fa: true });
    await completo.get("/tenants").expect(403); await completo.get("/platform/inicio").expect(403);
    const { body: { secret } } = await completo.enviar("post", "/platform/security/2fa/setup", { password: TEST_PASSWORD }).expect(200), totp = new OTPAuth.TOTP({ secret });
    await completo.enviar("post", "/platform/security/2fa/enable", { code: totp.generate() }).expect(200);
    const otra = await sesion(dueno.email, totp.generate({ timestamp: Date.now() + 30_000 }));
    expect((await otra.get("/auth/me")).body.user.falta2fa).toBe(false);
    await otra.get("/tenants").expect(200);
    // A las inmobiliarias no se les pide.
    await admin.get("/cuenta").expect(200);
  });

  it("cada sesión se ve y se cierra en el momento", async () => {
    const otra = await sesion(dueno.email), { body } = await otra.get("/platform/security").expect(200);
    expect(body.sesiones.map((s: { actual: boolean }) => s.actual)).toEqual([true, false]);
    // Renovar no abre otra.
    const agente = request.agent(app); await agente.post("/v1/auth/login").send({ email: dueno.email, password: TEST_PASSWORD }); await agente.post("/v1/auth/refresh").expect(200); await agente.get("/v1/tenants").expect(200);
    expect((await otra.get("/platform/security")).body.sesiones).toHaveLength(3);
    await otra.enviar("post", "/platform/security/sesiones/cerrar", { id: body.sesiones[1].id }).expect(200);
    await completo.get("/tenants").expect(401);
    await otra.enviar("post", "/platform/security/sesiones/cerrar").expect(200);
    await agente.get("/v1/tenants").expect(401);
    await otra.get("/tenants").expect(200);
    await otra.enviar("post", `/platform/operators/${ayuda.id}/sesiones`).expect(200);
    await soporte.get("/tenants").expect(401);
  });

  it("con permiso, soporte ve el panel y no puede guardar nada", async () => {
    await completo.enviar("post", `/platform/tenants/${a.tenant.id}/soporte/entrar`).expect(409);
    await admin.enviar("post", "/cuenta/soporte", { horas: 25 }).expect(400);
    await admin.enviar("post", "/cuenta/soporte", { horas: 4 }).expect(201);
    await admin.enviar("post", "/cuenta/soporte", { horas: 4 }).expect(409);
    expect(await db().notification.count({ where: { tipo: "soporte", userId: { in: [dueno.id, ayuda.id] } } })).toBe(2);
    const panel = await entrar(soporte);
    expect((await panel.get("/auth/me").expect(200)).body.user).toMatchObject({ tenantId: a.tenant.id, rol: "admin", soporte: true });
    const lead = await db().lead.create({ data: { tenantId: a.tenant.id, canal: "manual", nombre: "Ana", mensaje: "Hola" } }), ajeno = await db().lead.create({ data: { tenantId: b.tenant.id, canal: "manual", nombre: "Beto", mensaje: "Hola" } });
    await panel.get("/leads/" + lead.id).expect(200); await panel.get("/leads/" + ajeno.id).expect(404);
    for (const [metodo, ruta, datos] of [["patch", "/users/me", { nombre: "x" }], ["patch", "/leads/" + lead.id, { nombre: "x" }], ["post", "/tasks", { titulo: "x" }], ["put", "/tenants/current/site", {}], ["post", "/cuenta/soporte", { horas: 1 }], ["post", "/cuenta/datos", {}], ["patch", "/notifications/read-all", {}]] as const) {
      const res = await panel.enviar(metodo, ruta, datos);
      expect([ruta, res.status, res.body.error.message]).toEqual([ruta, 403, "Estás viendo el panel como soporte: no se puede guardar."]);
    }
    await panel.get("/rental-documents/archive-ticket?ids=" + lead.id).expect(403); await panel.get("/integrations/channels/whatsapp/connect-url").expect(403);
    // Aunque una ruta olvide el control, la base no deja escribir con ningún rol.
    await soloLectura.run(true, async () => {
      for (const ctx of [{ rol: "admin" as const, userId: a.admin.id, tenantId: a.tenant.id }, { rol: "worker" as const }, { rol: "auth" as const }]) await expect(runWithContext(ctx, (tx) => tx.lead.updateMany({ data: { nombre: "x" } }))).rejects.toThrow(/25006|read-only transaction/);
    });
    // Ni a la plataforma ni con el mismo código otra vez.
    await panel.get("/tenants").expect(403);
    await request(app).post("/v1/auth/soporte").send({ codigo: panel.codigo }).expect(401);
    // Queda a la vista de la inmobiliaria y en la actividad.
    expect((await admin.get("/cuenta/soporte").expect(200)).body.data).toMatchObject([{ administrador: { nombre: a.admin.nombre }, entradas: [{ operador: "Ayuda" }] }]);
    expect((await db().notification.findFirstOrThrow({ where: { userId: a.admin.id, tipo: "soporte" } })).title).toBe("Soporte entró a tu panel");
    expect((await completo.get("/platform/actividad?inmobiliaria=" + a.tenant.id)).body.data[0]).toMatchObject({ action: "tenant.soporte.entrada", actor: "Ayuda" });

    await admin.enviar("post", "/cuenta/soporte/cortar").expect(200);
    await panel.get("/leads/" + lead.id).expect(401);
    await admin.enviar("post", "/cuenta/soporte/cortar").expect(409);
  });

  it("el acceso termina cuando vence o si la persona deja el equipo; nadie más lo puede dar", async () => {
    const vendedor = await sesion(a.agente.email);
    await vendedor.enviar("post", "/cuenta/soporte", { horas: 1 }).expect(403);
    await admin.enviar("post", "/cuenta/soporte", { horas: 1 }).expect(201);
    expect((await vendedor.get("/soporte").expect(200)).body.acceso).toBeTruthy();
    expect((await (await sesion(b.admin.email)).get("/soporte").expect(200)).body.acceso).toBeNull();
    const panel = await entrar(soporte);
    await db().user.update({ where: { id: ayuda.id }, data: { estado: "inactivo" } });
    await panel.get("/auth/me").expect(401);
    const otro = await entrar();
    await db().accesoSoporte.updateMany({ data: { hasta: new Date(Date.now() - 1000) } });
    await otro.get("/auth/me").expect(401);
    await completo.enviar("post", `/platform/tenants/${a.tenant.id}/soporte/entrar`).expect(409);
    await completo.enviar("post", `/platform/tenants/${a.tenant.id}/soporte/pedir`).expect(200);
    expect((await db().notification.findFirstOrThrow({ where: { userId: a.admin.id, title: "Soporte pide ver tu panel" } })).href).toBe("/cuenta?seccion=soporte");
    const ctx = { rol: "admin" as const, userId: b.admin.id, tenantId: b.tenant.id };
    expect(await runWithContext(ctx, (tx) => tx.accesoSoporte.count())).toBe(0);
    await expect(runWithContext(ctx, (tx) => tx.accesoSoporte.createMany({ data: { tenantId: a.tenant.id, otorgadoPor: b.admin.id, hasta: new Date(Date.now() + 1000) } }))).rejects.toThrow();
    await expect(runWithContext({ rol: "super_admin", userId: dueno.id }, (tx) => tx.accesoSoporte.createMany({ data: { tenantId: a.tenant.id, otorgadoPor: a.admin.id, hasta: new Date(Date.now() + 1000) } }))).rejects.toThrow();
  });

  it("el contacto de soporte lo carga la plataforma y lo ve cada inmobiliaria", async () => {
    await completo.enviar("put", "/platform/soporte/contacto", { whatsapp: "381", correo: "", horario: "" }).expect(400);
    await completo.enviar("put", "/platform/soporte/contacto", { whatsapp: "+54 9 381 555 0000", correo: "soporte@cubiko.test", horario: "Lunes a viernes de 9 a 18" }).expect(200);
    expect((await admin.get("/soporte").expect(200)).body).toEqual({ contacto: { whatsapp: "+54 9 381 555 0000", correo: "soporte@cubiko.test", horario: "Lunes a viernes de 9 a 18" }, acceso: null });
    await completo.enviar("put", "/platform/soporte/contacto", {}).expect(200);
    expect((await admin.get("/soporte")).body.contacto).toEqual({});
  });

  it("desde el servidor se recupera un superadministrador que no puede entrar", async () => {
    await db().userSecurity.create({ data: { userId: ayuda.id, enabled: true, secret: "x" } });
    await db().user.update({ where: { id: ayuda.id }, data: { estado: "inactivo" } });
    const clave = await recuperarSuperadmin(db(), ` ${ayuda.email.toUpperCase()} `);
    await request(app).post("/v1/auth/login").send({ email: ayuda.email, password: TEST_PASSWORD }).expect(401);
    await request(app).post("/v1/auth/login").send({ email: ayuda.email, password: clave }).expect(200);
    expect(await db().user.findUniqueOrThrow({ where: { id: ayuda.id } })).toMatchObject({ nivel: "completo", estado: "activo" });
    expect(await db().platformAudit.count({ where: { action: "operator.recuperado", targetId: ayuda.id } })).toBe(1);
    await expect(recuperarSuperadmin(db(), a.admin.email)).rejects.toThrow("No hay un superadministrador");
  });
});
