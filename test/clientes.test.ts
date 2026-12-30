import { mkdir, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { runWithContext } from "../src/lib/prisma.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedSuperAdmin, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Plataforma: gestión de clientes", () => {
  const app = buildTestApp(), db = adminDb;
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let plataforma: Awaited<ReturnType<typeof sesion>>, admin: typeof plataforma;
  async function sesion(email: string, password = TEST_PASSWORD) {
    const s = request.agent(app);
    const { body } = await s.post("/v1/auth/login").send({ email, password }).expect(200);
    return { get: (ruta: string) => s.get("/v1" + ruta), enviar: (metodo: "post" | "put" | "patch" | "delete", ruta: string, datos: object = {}) => s[metodo]("/v1" + ruta).set("x-csrf-token", body.csrf_token).send(datos) };
  }
  const ruta = (resto = "", id = a.tenant.id) => `/platform/tenants/${id}${resto}`;
  const ficha = async (id = a.tenant.id) => (await plataforma.get(ruta("", id)).expect(200)).body.tenant;
  const actividad = async (query = "") => (await plataforma.get("/platform/actividad" + query).expect(200)).body.data;
  const token = (url: string) => new URL(url).searchParams.get("token");

  beforeEach(async () => {
    await truncateAll();
    [a, b] = [await seedTenantWithUsers("cliente-a"), await seedTenantWithUsers("cliente-b")];
    plataforma = await sesion((await seedSuperAdmin()).email);
    admin = await sesion(a.admin.email);
  });

  it("corrige el correo de un alta, sirve el enlace nuevo y borra la que nadie aceptó", async () => {
    const alta = { nombre: "Núcleo", slug: "nucleo", admin_email: "mal@nucleo.test", ciclo: "anual", prueba_hasta: "2027-01-31", responsable: "José", telefono: "381 555-1234" };
    const { body } = await plataforma.enviar("post", "/tenants", alta).expect(201), id = body.tenant.id;
    const t = await ficha(id);
    expect(t).toMatchObject({ cliente: { responsable: "José", telefono: "381 555-1234", email: "mal@nucleo.test" }, suscripcion: { ciclo: "anual", estado: expect.any(String), pruebaHasta: "2027-01-31" }, invitations: [{ email: "mal@nucleo.test", rol: "admin" }] });

    const invitacion = ruta("/invitaciones/" + t.invitations[0].id, id);
    await plataforma.enviar("patch", invitacion, { email: b.admin.email }).expect(409);
    const corregida = await plataforma.enviar("patch", invitacion, { email: "bien@nucleo.test" }).expect(200);
    expect(corregida.body.email).toBe("bien@nucleo.test");
    expect((await ficha(id)).cliente.email).toBe("bien@nucleo.test");
    const aceptar = (url: string) => request(app).post("/v1/auth/accept-invitation").send({ token: token(url), nombre: "José", password: "clave-segura-1" });
    expect((await aceptar(body.dev_invitation_url)).status).toBeGreaterThanOrEqual(400);
    expect((await actividad("?inmobiliaria=" + id))[0]).toMatchObject({ actor: "Super Test", destino: "Núcleo", detalle: { cambios: [{ campo: "Correo", antes: "mal@nucleo.test", despues: "bien@nucleo.test" }] } });

    await plataforma.enviar("delete", ruta("", id), { confirmacion: "otra" }).expect(400);
    await plataforma.enviar("delete", ruta("", id), { confirmacion: "nucleo" }).expect(200);
    await plataforma.get(ruta("", id)).expect(404);
    expect((await aceptar(corregida.body.dev_url)).status).toBeGreaterThanOrEqual(400);
    expect((await actividad())[0]).toMatchObject({ action: "tenant.borrada", detalle: { inmobiliaria: "Núcleo" } });
    // El identificador vuelve a quedar libre.
    await plataforma.enviar("post", "/tenants", { ...alta, admin_email: "bien@nucleo.test" }).expect(201);
  });

  it("gestiona a las personas sin dejar a la inmobiliaria sin administrador", async () => {
    const usuario = (id: string, resto = "") => ruta(`/usuarios/${id}${resto}`);
    for (const cambio of [{ rol: "community" }, { rol: "agente" }, { estado: "inactivo" }]) {
      await plataforma.enviar("patch", usuario(a.admin.id), cambio).expect(409);
      await admin.enviar("patch", "/users/" + a.admin.id, cambio).expect(409);
    }
    await plataforma.enviar("patch", usuario(b.agente.id), { rol: "admin" }).expect(404);
    await plataforma.enviar("patch", usuario(a.agente.id), { rol: "admin" }).expect(200);
    await plataforma.enviar("patch", usuario(a.admin.id), { estado: "inactivo" }).expect(200);
    await admin.get("/users").expect(401);
    await plataforma.enviar("post", usuario(a.admin.id, "/clave")).expect(409);

    const agente = await sesion(a.agente.email);
    expect((await ficha()).users.find((u: { id: string }) => u.id === a.agente.id)).toMatchObject({ rol: "admin", sesiones: 1, ultimo_ingreso: expect.any(String) });
    await plataforma.enviar("post", usuario(a.agente.id, "/sesiones")).expect(200);
    await agente.get("/users").expect(401);
    const { body } = await plataforma.enviar("post", usuario(a.agente.id, "/clave")).expect(200);
    await request(app).post("/v1/auth/reset-password").send({ token: token(body.dev_url), password: "clave-nueva-1" }).expect(200);
    await sesion(a.agente.email, "clave-nueva-1");
    expect((await actividad("?tipo=clientes")).map((f: { action: string }) => f.action)).toEqual(["tenant.usuario.clave", "tenant.usuario.sesiones", "tenant.usuario.actualizado", "tenant.usuario.actualizado"]);

    const invitada = await plataforma.enviar("post", ruta("/invitaciones"), { email: "nueva@a.test", rol: "agente" }).expect(201);
    expect(token(invitada.body.dev_url)).toBeTruthy();
    const [{ id }] = (await ficha()).invitations;
    await plataforma.enviar("delete", ruta("/invitaciones/" + id, b.tenant.id)).expect(404);
    await plataforma.enviar("delete", ruta("/invitaciones/" + id)).expect(200);
    expect((await ficha()).invitations).toEqual([]);
  });

  it("los datos comerciales y las notas no salen de la plataforma", async () => {
    const datos = { nombre: "Cliente A", razonSocial: "A SRL", cuit: "30-12345678-9", responsable: "Ana", telefono: "381 555-0000", email: "", origen: "Recomendación" };
    await plataforma.enviar("put", ruta("/cliente"), { ...datos, cuit: "123" }).expect(400);
    await plataforma.enviar("put", ruta("/cliente"), datos).expect(200);
    await plataforma.enviar("post", ruta("/notas"), { texto: "Pide factura A." }).expect(201);
    expect(await ficha()).toMatchObject({ nombre: "Cliente A", razonSocial: "A SRL", cuit: "30123456789", cliente: { responsable: "Ana", email: null, origen: "Recomendación" }, notasCliente: [{ texto: "Pide factura A.", autor: { nombre: "Super Test" } }] });
    expect((await plataforma.get("/tenants").expect(200)).body.data.find((t: { id: string }) => t.id === a.tenant.id)).toMatchObject({ cliente: { responsable: "Ana" }, ultimo_ingreso: expect.any(String) });

    const propio = await admin.get("/tenants/current").expect(200);
    expect(JSON.stringify(propio.body)).not.toMatch(/Recomendación|Pide factura/);
    for (const { tenant, admin: { id } } of [a, b]) {
      const visto = await runWithContext({ rol: "admin", tenantId: tenant.id, userId: id }, async (tx) => [await tx.cliente.count(), await tx.clienteNota.count()]);
      expect(visto).toEqual([0, 0]);
    }
    for (const [metodo, resto] of [["put", "/cliente"], ["post", "/notas"], ["post", "/baja"], ["post", "/invitaciones"], ["patch", `/usuarios/${a.agente.id}`], ["delete", ""]] as const) await admin.enviar(metodo, ruta(resto)).expect(403);
    await admin.get("/platform/actividad").expect(403);
    const nota = (await ficha()).notasCliente[0].id;
    await plataforma.enviar("delete", ruta("/notas/" + nota, b.tenant.id)).expect(404);
    await plataforma.enviar("delete", ruta("/notas/" + nota)).expect(200);
  });

  it("la baja corta el acceso, se deshace y a los 90 días permite borrar todo", async () => {
    await db().property.create({ data: { tenantId: a.tenant.id, userId: a.admin.id, titulo: "Depto", slug: "depto", operacion: "alquiler", tipo: "departamento", precio: 1 } });
    await db().lead.create({ data: { tenantId: a.tenant.id, canal: "web", nombre: "Interesada", mensaje: "Hola", assignedTo: a.agente.id } });
    await plataforma.enviar("post", ruta("/baja"), { motivo: "aburrimiento" }).expect(400);
    await plataforma.enviar("post", ruta("/baja"), { motivo: "precio", detalle: "Vuelve en marzo" }).expect(200);
    await plataforma.enviar("post", ruta("/baja"), { motivo: "precio" }).expect(409);
    await admin.get("/users").expect(403);
    expect(await ficha()).toMatchObject({ estado: "suspendido", cliente: { bajaMotivo: "precio", bajaDetalle: "Vuelve en marzo" }, suscripcion: { estado: "baja" } });
    await plataforma.get(ruta("/datos")).expect(200);
    await plataforma.enviar("patch", "/tenants/" + a.tenant.id, { estado: "activo" }).expect(200);
    expect(await ficha()).toMatchObject({ estado: "activo", cliente: { bajaAt: null, bajaMotivo: null } });
    await plataforma.get(ruta("/datos")).expect(404);
    await sesion(a.admin.email);

    await plataforma.enviar("post", ruta("/baja"), { motivo: "cierre" }).expect(200);
    await plataforma.enviar("delete", ruta(), { confirmacion: "cliente-a" }).expect(409);
    await expect(runWithContext({ rol: "super_admin", userId: a.admin.id }, (tx) => tx.$executeRaw`SELECT borrar_inmobiliaria(${a.tenant.id}::uuid)`)).rejects.toThrow("todavía no se puede borrar");
    await db().cliente.update({ where: { tenantId: a.tenant.id }, data: { bajaAt: new Date(Date.now() - 91 * 86_400_000) } });
    await expect(runWithContext({ rol: "admin", tenantId: b.tenant.id, userId: b.admin.id }, (tx) => tx.$executeRaw`SELECT borrar_inmobiliaria(${a.tenant.id}::uuid)`)).rejects.toThrow("no permitida");
    const archivo = (id: string) => resolve(config.LOCAL_STORAGE_DIR, "private", id, "prueba.txt");
    for (const { tenant } of [a, b]) { await mkdir(resolve(archivo(tenant.id), ".."), { recursive: true }); await writeFile(archivo(tenant.id), "x"); }
    await plataforma.enviar("delete", ruta(), { confirmacion: "cliente-a" }).expect(200);
    expect(await db().tenant.findMany({ select: { slug: true } })).toEqual([{ slug: "cliente-b" }]);
    expect([await db().user.count({ where: { tenantId: a.tenant.id } }), await db().property.count(), await db().lead.count(), await db().user.count({ where: { tenantId: b.tenant.id } })]).toEqual([0, 0, 0, 2]);
    await expect(stat(archivo(a.tenant.id))).rejects.toThrow();
    await stat(archivo(b.tenant.id));
  });
});
