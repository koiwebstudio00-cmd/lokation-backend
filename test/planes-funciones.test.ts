import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { runWithContext } from "../src/lib/prisma.js";
import { issueRentalCharges, rentalDay } from "../src/modules/rentals/billing.worker.js";
import { aplicarPlanes } from "../src/modules/suscripcion/service.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Planes: funciones, versiones y cambios de plan", () => {
  const app = buildTestApp();
  const db = adminDb;
  const hoy = rentalDay(), en = (dias: number) => new Date(Date.parse(hoy) + dias * 86_400_000).toISOString().slice(0, 10);
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a, inicial: string;
  let plataforma: Awaited<ReturnType<typeof sesion>>, admin: typeof plataforma, otro: typeof plataforma;
  async function sesion(email: string) {
    const s = request.agent(app);
    const { body } = await s.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const enviar = (metodo: "post" | "patch" | "put" | "delete", ruta: string, datos: object = {}) => s[metodo]("/v1" + ruta).set("x-csrf-token", body.csrf_token).send(datos);
    return { get: (ruta: string) => s.get("/v1" + ruta), enviar };
  }
  const cambiar = (datos: object, id = a.tenant.id) => plataforma.enviar("patch", "/tenants/" + id, datos);
  const vigente = (id = a.tenant.id) => db().tenant.findUniqueOrThrow({ where: { id }, include: { plan: true, planSiguiente: true } });
  const crear = async (datos: object = {}) => (await plataforma.enviar("post", "/platform/plans", { nombre: "Plan " + randomUUID().slice(0, 6), limites: {}, ...datos }).expect(201)).body.plan as { id: string; nombre: string };

  beforeEach(async () => {
    await truncateAll();
    await db().plan.deleteMany({ where: { nombre: { not: "Inicial" } } });
    ({ id: inicial } = await db().plan.findFirstOrThrow({ where: { nombre: "Inicial" } }));
    await db().plan.update({ where: { id: inicial }, data: { inicial: true, archivadoAt: null, funciones: {} } });
    a = await seedTenantWithUsers("func-a");
    b = await seedTenantWithUsers("func-b");
    plataforma = await sesion((await seedSuperAdmin()).email);
    admin = await sesion(a.admin.email);
    otro = await sesion(b.admin.email);
  });

  it("sin Alquileres el módulo queda cerrado y con una excepción vuelve con sus datos", async () => {
    const persona = (nombre: string) => db().rentalPerson.create({ data: { tenantId: a.tenant.id, createdById: a.admin.id, nombre, roles: ["propietario", "inquilino"] } });
    const propiedad = await db().property.create({ data: { tenantId: a.tenant.id, userId: a.admin.id, titulo: "Casa", slug: "casa-func", tipo: "casa", operacion: "alquiler", precio: 1000, moneda: "ARS" } });
    const contrato = await db().rentalContract.create({ data: { tenantId: a.tenant.id, createdById: a.admin.id, propertyId: propiedad.id, ownerPersonId: (await persona("Propietaria")).id, tenantPersonId: (await persona("Inquilina")).id,
      startDate: new Date(en(-40)), endDate: new Date(en(300)), monthlyRent: 1000, currency: "ARS", dueDay: 10, status: "vigente" } });
    const plan = await crear({ funciones: { alquileres: true, martina: false, web: true, plantillas: true } });
    await cambiar({ plan_id: plan.id }).expect(200);
    await cambiar({ plan_id: plan.id }, b.tenant.id).expect(200);
    await admin.get("/rental-contracts").expect(200);
    await request(app).get("/v1/portal/func-a/brand").expect(200);

    await plataforma.enviar("patch", "/platform/plans/" + plan.id, { nombre: plan.nombre, limites: {}, funciones: { alquileres: false } }).expect(200);
    expect((await admin.get("/auth/me").expect(200)).body.user.funciones).toEqual(["web", "plantillas"]);
    for (const ruta of ["/rental-contracts", "/rental-contracts/" + contrato.id, "/rental-payments", "/rental-imports", "/rental-summary", "/rental-requests"]) {
      expect((await admin.get(ruta).expect(403)).body.error.message).toContain("Tu plan no incluye Alquileres");
    }
    // Lo que se comparte con el resto del panel sigue abierto.
    await admin.get("/rental-people").expect(200);
    await request(app).get("/v1/portal/func-a/brand").expect(404);
    await issueRentalCharges();
    expect(await db().rentalCharge.count({ where: { contractId: contrato.id } })).toBe(0);

    await cambiar({ funciones: { alquileres: true } }).expect(200);
    expect((await admin.get("/rental-contracts").expect(200)).body.data.map((c: { id: string }) => c.id)).toEqual([contrato.id]);
    await request(app).get("/v1/portal/func-a/brand").expect(200);
    await otro.get("/rental-contracts").expect(403);
    await issueRentalCharges();
    expect(await db().rentalCharge.count({ where: { contractId: contrato.id } })).toBeGreaterThan(0);
  });

  it("sin Página web la web se baja y al volver se publica sola; sin Plantillas no se administran", async () => {
    await db().tenant.update({ where: { id: a.tenant.id }, data: { sitePublished: true } });
    const plan = await crear({ funciones: { web: false, plantillas: false } });
    await cambiar({ plan_id: plan.id }).expect(200);
    expect(await vigente()).toMatchObject({ sitePublished: false, webEnPausa: true, funcionesActivas: ["alquileres"] });
    await admin.get("/tenants/current/site").expect(200);
    expect((await admin.enviar("patch", "/tenants/current", { site_published: true }).expect(403)).body.error.message).toContain("Página web");
    await expect(db().tenant.update({ where: { id: a.tenant.id }, data: { sitePublished: true } })).rejects.toThrow();
    expect((await admin.get("/whatsapp-templates").expect(403)).body.error.message).toContain("Plantillas de WhatsApp");
    await cambiar({ funciones: { web: true } }).expect(200);
    expect(await vigente()).toMatchObject({ sitePublished: true, webEnPausa: false });
    // Quien no la tenía publicada no la publica sin querer.
    await cambiar({ plan_id: plan.id }, b.tenant.id).expect(200);
    await cambiar({ plan_id: inicial }, b.tenant.id).expect(200);
    expect(await vigente(b.tenant.id)).toMatchObject({ sitePublished: false, webEnPausa: false });
  });

  it("un aumento solo para clientes nuevos deja a los actuales con su precio", async () => {
    const plan = await crear({ nombre: "Pro", precioMensual: 49, funciones: { martina: false } });
    await cambiar({ plan_id: plan.id }).expect(200);
    const datos = { nombre: "Pro", limites: {}, precioMensual: 59, funciones: { martina: false } };
    const { body: { plan: nuevo } } = await plataforma.enviar("patch", "/platform/plans/" + plan.id, { ...datos, aplicar: "nuevos" }).expect(200);
    expect(nuevo.id).not.toBe(plan.id);
    expect((await vigente()).plan).toMatchObject({ id: plan.id, reemplazadoPor: nuevo.id, archivadoAt: expect.any(Date) });
    expect((await admin.get("/cuenta").expect(200)).body).toMatchObject({ plan: "Pro", precio: { importe: 49 } });
    await cambiar({ plan_id: plan.id }, b.tenant.id).expect(409);
    await plataforma.enviar("patch", "/platform/plans/" + plan.id, datos).expect(409);
    // Sin clientes, o cambiando solo la presentación, no hace falta otra versión.
    expect((await plataforma.enviar("patch", "/platform/plans/" + nuevo.id, { ...datos, precioMensual: 60, aplicar: "nuevos" }).expect(200)).body.plan.id).toBe(nuevo.id);
    await cambiar({ plan_id: nuevo.id }, b.tenant.id).expect(200);
    expect((await plataforma.enviar("patch", "/platform/plans/" + nuevo.id, { ...datos, precioMensual: 60, descripcion: "Para equipos", aplicar: "nuevos" }).expect(200)).body.plan).toMatchObject({ id: nuevo.id, descripcion: "Para equipos" });
  });

  it("un cambio para todos desde una fecha se aplica recién ese día", async () => {
    const plan = await crear({ nombre: "Base", precioMensual: 40 });
    await cambiar({ plan_id: plan.id }).expect(200);
    const { body: { plan: nuevo } } = await plataforma.enviar("patch", "/platform/plans/" + plan.id, { nombre: "Base", limites: { propiedades: 10 }, precioMensual: 45, aplicar: "todos", desde: en(30) }).expect(200);
    expect(await vigente()).toMatchObject({ planId: plan.id, planSiguienteId: nuevo.id });
    expect((await admin.get("/cuenta").expect(200)).body.plan_siguiente).toEqual({ nombre: "Base", desde: en(30) });
    expect(await aplicarPlanes(en(29))).toBe(0);
    expect(await aplicarPlanes(en(30))).toBe(1);
    expect(await vigente()).toMatchObject({ planId: nuevo.id, planSiguienteId: null, planSiguienteDesde: null });
    // En el acto, el mismo plan.
    expect((await plataforma.enviar("patch", "/platform/plans/" + nuevo.id, { nombre: "Base", limites: {}, precioMensual: 50, aplicar: "todos" }).expect(200)).body.plan.id).toBe(nuevo.id);
    await expect(runWithContext({ rol: "admin", tenantId: a.tenant.id, userId: a.admin.id }, (tx) => tx.$queryRaw`SELECT aplicar_planes(current_date)`)).rejects.toThrow();
  });

  it("el cambio de plan de un cliente se puede dejar para el fin del período y cancelar", async () => {
    const plan = await crear({ nombre: "Grande", funciones: { web: false } });
    await cambiar({ plan_id: plan.id, desde: en(10) }).expect(200);
    expect(await vigente()).toMatchObject({ planId: null, planSiguiente: { nombre: "Grande" } });
    await plataforma.enviar("delete", "/platform/plans/" + plan.id).expect(409);
    await cambiar({ plan_id: null }).expect(200);
    expect(await vigente()).toMatchObject({ planId: null, planSiguienteId: null });
    await cambiar({ plan_id: plan.id, desde: hoy }).expect(200);
    expect(await vigente()).toMatchObject({ planId: plan.id, planSiguienteId: null });
    const { body: { data } } = await plataforma.get("/platform/actividad?inmobiliaria=" + a.tenant.id).expect(200);
    expect(data[1].detalle.cambios[0]).toMatchObject({ campo: "Próximo plan", despues: "" });
    expect(data[2].detalle.cambios[0].despues).toBe(`Grande desde el ${en(10).split("-").reverse().join("/")}`);
  });

  it("se archiva, se elige el inicial y se elimina solo lo que nadie usa", async () => {
    const plan = await crear({ nombre: "Otro" }), estado = (id: string, datos: object) => plataforma.enviar("post", `/platform/plans/${id}/estado`, datos);
    await estado(inicial, { archivado: true }).expect(409);
    await estado(plan.id, { inicial: true }).expect(200);
    expect((await plataforma.enviar("post", "/tenants", { nombre: "Nueva", slug: "nueva-func", admin_email: "nueva@func.test" }).expect(201)).body.tenant.planId).toBe(plan.id);
    await plataforma.enviar("delete", "/platform/plans/" + plan.id).expect(409);
    await estado(inicial, { archivado: true }).expect(200);
    await estado(inicial, { inicial: true }).expect(409);
    await crear({ nombre: "Inicial" });
    // Con el nombre ocupado por otro activo no vuelve.
    await estado(inicial, { archivado: false }).expect(409);
    await db().plan.deleteMany({ where: { nombre: "Inicial", id: { not: inicial } } });
    await estado(inicial, { archivado: false }).expect(200);
    for (const s of [admin, otro]) await s.enviar("post", `/platform/plans/${plan.id}/estado`, { archivado: true }).expect(403);
  });

  it("la inmobiliaria pide un plan, la plataforma lo aprueba o lo rechaza", async () => {
    const plan = await crear({ nombre: "Mayor", precioMensual: 90, recomendado: true }), sinPrecio = await crear({ nombre: "A medida" });
    await cambiar({ plan_id: inicial }).expect(200);
    const { body } = await admin.get("/cuenta/planes").expect(200);
    expect(body.pedido).toBeNull();
    expect(body.planes.map((p: { nombre: string; actual: boolean }) => [p.nombre, p.actual])).toEqual([["Inicial", true], ["Mayor", false]]);
    const pedir = (plan_id: string, quien = admin) => quien.enviar("post", "/cuenta/pedido-plan", { plan_id });
    await pedir(sinPrecio.id).expect(404);
    await pedir(inicial).expect(409);
    await pedir(plan.id).expect(201);
    await pedir(plan.id).expect(409);
    const op = await db().user.findFirstOrThrow({ where: { rol: "super_admin" } });
    expect(await db().notification.findMany({ where: { userId: op.id, title: "Pedido de cambio de plan" }, select: { body: true } })).toEqual([{ body: "Inmo func-a quiere pasar a Mayor." }]);
    expect((await otro.get("/cuenta/planes").expect(200)).body.pedido).toBeNull();
    expect((await plataforma.get("/platform/tenants/" + a.tenant.id)).body.tenant.pedidosPlan).toHaveLength(1);
    await plataforma.enviar("post", `/platform/tenants/${a.tenant.id}/pedido-plan/rechazar`).expect(200);
    await plataforma.enviar("post", `/platform/tenants/${a.tenant.id}/pedido-plan/rechazar`).expect(404);
    await pedir(plan.id).expect(201);
    await cambiar({ plan_id: plan.id }).expect(200);
    expect((await admin.get("/cuenta/planes").expect(200)).body.pedido).toBeNull();
    expect((await db().notification.findMany({ where: { userId: a.admin.id }, orderBy: { createdAt: "asc" }, select: { title: true } })).map((n) => n.title)).toEqual(["Cambio de plan sin aprobar", "Cambio de plan aprobado"]);
    const vendedor = await sesion(a.agente.email);
    await vendedor.get("/cuenta/planes").expect(403);
    const ctx = { rol: "admin" as const, tenantId: b.tenant.id, userId: b.admin.id };
    await db().pedidoPlan.deleteMany();
    await expect(runWithContext(ctx, (tx) => tx.pedidoPlan.create({ data: { tenantId: a.tenant.id, planId: plan.id, userId: b.admin.id } }))).rejects.toThrow();
  });

  it("el espacio para archivos corta la subida de la inmobiliaria que se pasó", async () => {
    const carpeta = join(config.LOCAL_STORAGE_DIR, a.tenant.id);
    await mkdir(carpeta, { recursive: true });
    await writeFile(join(carpeta, "foto.jpg"), Buffer.alloc(1_400_000));
    try {
      expect((await plataforma.get("/platform/tenants/" + a.tenant.id)).body.tenant.metricas.uso.espacio_mb).toBe(2);
      expect((await admin.get("/cuenta").expect(200)).body.uso.espacio_mb).toBe(2);
      for (const t of [a, b]) await cambiar({ limites: { espacio_mb: 1 } }, t.tenant.id).expect(200);
      const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF");
      for (const [email, esperado] of [[a.admin.email, 422], [b.admin.email, 201]] as const) {
        const agente = request.agent(app); const { body } = await agente.post("/v1/auth/login").send({ email, password: TEST_PASSWORD });
        const r = await agente.post("/v1/rental-documents?title=Nota&kind=otro&originalName=nota.pdf").set("x-csrf-token", body.csrf_token).type("application/octet-stream").send(pdf);
        expect([r.status, r.body.error?.message ?? ""]).toEqual([esperado, esperado === 422 ? expect.stringContaining("espacio para archivos") : ""]);
      }
    } finally { for (const t of [a, b]) for (const c of [t.tenant.id, "private/" + t.tenant.id]) await rm(join(config.LOCAL_STORAGE_DIR, c), { recursive: true, force: true }); }
  });
});
