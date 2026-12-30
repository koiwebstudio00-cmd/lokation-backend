import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { runWithContext } from "../src/lib/prisma.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Panel de tareas", () => {
  const app = buildTestApp(), db = adminDb;
  async function sesion(email: string) {
    const agente = request.agent(app);
    const { body } = await agente.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const pedir = (m: "post" | "patch") => (ruta: string, datos: object = {}) => agente[m]("/v1/" + ruta).set("x-csrf-token", body.csrf_token).send(datos);
    return { get: (ruta: string) => agente.get("/v1/" + ruta), post: pedir("post"), patch: pedir("patch") };
  }
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let admin: Awaited<ReturnType<typeof sesion>>, vendedor: typeof admin, otra: typeof admin;
  const alta = async (title: string, extra: object = {}): Promise<string> => (await admin.post("tasks", { title, assignedToId: a.admin.id, ...extra }).expect(201)).body.task.id;
  const lista = async (query = "", quien = admin) => { const { data, meta } = (await quien.get("tasks?" + query).expect(200)).body; return { titulos: data.map((t: { title: string }) => t.title) as string[], meta }; };
  const propiedad = (t: typeof a, titulo: string, userId = t.admin.id) => db().property.create({ data: { tenantId: t.tenant.id, userId, titulo, slug: titulo.toLowerCase().replace(/\W+/g, "-"), direccion: titulo + " 720",
    operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS" } });

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("tareas-a"); b = await seedTenantWithUsers("tareas-b");
    admin = await sesion(a.admin.email); vendedor = await sesion(a.agente.email); otra = await sesion(b.admin.email);
  });

  it("muestra primero lo más importante y cuenta por prioridad", async () => {
    await alta("Pintar el pasillo", { priority: "baja", dueDate: "2020-01-01" });
    await alta("Revisar el termotanque", { priority: "alta" });
    await alta("Llamar al gasista", { priority: "alta", dueDate: "2099-01-01", assignedToId: a.agente.id });
    await alta("Cambiar la cerradura");
    const hecha = await alta("Entregar llaves", { priority: "alta" });
    await admin.patch("tasks/" + hecha, { status: "completada" }).expect(200);

    const { titulos, meta } = await lista();
    expect(titulos).toEqual(["Llamar al gasista", "Revisar el termotanque", "Cambiar la cerradura", "Pintar el pasillo", "Entregar llaves"]);
    expect(meta).toMatchObject({ total: 5, prioridades: { alta: 3, normal: 1, baja: 1 }, vencidas: 1 });
    expect((await lista("status=abierta&priority=alta&limit=1"))).toEqual({ titulos: ["Llamar al gasista"], meta: { total: 2, page: 1, limit: 1, prioridades: { alta: 2, normal: 1, baja: 1 }, vencidas: 1 } });
    expect((await lista("status=abierta&limit=2&page=2")).titulos).toEqual(["Cambiar la cerradura", "Pintar el pasillo"]);
    expect((await lista("status=completada")).titulos).toEqual(["Entregar llaves"]);
    expect((await lista("q=GASISTA")).titulos).toEqual(["Llamar al gasista"]);
    // Un vendedor ve y cuenta solo las suyas, aunque pida las de otro.
    expect(await lista("assignedToId=" + a.admin.id, vendedor)).toMatchObject({ titulos: ["Llamar al gasista"], meta: { total: 1, prioridades: { alta: 1, normal: 0, baja: 0 }, vencidas: 0 } });
    expect((await lista("", otra)).meta.total).toBe(0);
  });

  it("vincula la tarea a una propiedad de la inmobiliaria", async () => {
    const propia = await propiedad(a, "Crisóstomo Álvarez"), ajena = await propiedad(b, "Los Ceibos");
    await admin.post("tasks", { title: "Arreglar la persiana", assignedToId: a.admin.id, propertyId: ajena.id }).expect(400);
    const id = await alta("Arreglar la persiana", { propertyId: propia.id });
    expect((await lista("propertyId=" + propia.id)).titulos).toEqual(["Arreglar la persiana"]);
    expect((await lista("q=crisóstomo")).titulos).toEqual(["Arreglar la persiana"]);
    expect((await admin.get("tasks/" + id).expect(200)).body.task.property).toMatchObject({ id: propia.id, titulo: "Crisóstomo Álvarez" });
    await admin.patch("tasks/" + id, { propertyId: ajena.id }).expect(400);
    // La base tampoco lo permite, aunque la API se equivoque.
    await expect(db().teamTask.update({ where: { id }, data: { propertyId: ajena.id } })).rejects.toThrow();
    // Cambiar solo el estado conserva lo demás.
    await admin.patch("tasks/" + id, { status: "en_curso" }).expect(200);
    expect(await db().teamTask.findUniqueOrThrow({ where: { id } })).toMatchObject({ propertyId: propia.id, priority: "normal", status: "en_curso" });
  });

  it("si un vendedor elimina su propiedad, la tarea queda sin propiedad", async () => {
    const suya = await propiedad(a, "San Martín", a.agente.id);
    const id = await alta("Sacar fotos", { propertyId: suya.id, assignedToId: a.agente.id });
    const ctx = { rol: "agente" as const, tenantId: a.tenant.id, userId: a.agente.id };
    await runWithContext(ctx, (tx) => tx.property.delete({ where: { id: suya.id } }));
    expect((await db().teamTask.findUniqueOrThrow({ where: { id } })).propertyId).toBeNull();
    for (const data of [{ priority: "alta" }, { propertyId: null, title: "Otra" }]) await expect(runWithContext(ctx, (tx) => tx.teamTask.update({ where: { id }, data }))).rejects.toThrow();
  });

  it("registra a quién se la pasó, quién hizo cada cambio y avisa a quien la recibe", async () => {
    const id = await alta("Reparar la bomba de agua", { assignedToId: a.agente.id });
    expect(await db().notification.findFirst({ where: { href: "/tareas/" + id } })).toMatchObject({ userId: a.agente.id, title: "Te asignaron una tarea" });
    await vendedor.post(`tasks/${id}/compartir`, { nombre: "Carlos plomero", telefono: "5493815551234" }).expect(200);
    await vendedor.post(`tasks/${id}/compartir`, { nombre: "Carlos", telefono: "381" }).expect(400);
    await admin.patch("tasks/" + id, { priority: "alta", dueDate: "2027-01-05", assignedToId: a.admin.id }).expect(200);
    await vendedor.post(`tasks/${id}/compartir`, { nombre: "Otro" }).expect(404);
    await vendedor.get("tasks/" + id).expect(404);
    await otra.get("tasks/" + id).expect(404);
    await otra.post(`tasks/${id}/compartir`, { nombre: "Otro" }).expect(404);
    const { task, historial, contactos } = (await admin.get("tasks/" + id).expect(200)).body;
    expect(task).toMatchObject({ sharedName: "Carlos plomero", sharedPhone: "5493815551234", assignedToId: a.admin.id });
    expect(historial.map((e: { accion: string; detalle: string | null; autor: string }) => [e.accion, e.detalle, e.autor])).toEqual([
      ["vencimiento", "2027-01-05", a.admin.nombre], ["responsable", a.admin.nombre, a.admin.nombre], ["prioridad", "alta", a.admin.nombre],
      ["compartida", "Carlos plomero", a.agente.nombre], ["creada", null, a.admin.nombre]]);
    expect(contactos).toEqual([{ nombre: "Carlos plomero", telefono: "5493815551234" }]);
    expect((await lista("q=plomero")).titulos).toEqual(["Reparar la bomba de agua"]);
    // Asignársela a uno mismo no avisa.
    expect(await db().notification.count({ where: { userId: a.admin.id } })).toBe(0);
    expect(await runWithContext({ rol: "admin", tenantId: b.tenant.id, userId: b.admin.id }, (tx) => tx.teamTaskEvent.count())).toBe(0);
  });
});
