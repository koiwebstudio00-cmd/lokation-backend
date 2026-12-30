// Avisos push al celular (PWA). Plan: docs/PLAN_FORM_UNICO_Y_PWA.md (repo raíz), fase 5.
import bcrypt from "bcrypt";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { armarPayload, PushDispositivoMuerto, type PushDestino, type PushMensaje } from "../src/lib/push.js";
import { runWithContext } from "../src/lib/prisma.js";
import { processPushOnce } from "../src/modules/push/worker.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

type Seed = Awaited<ReturnType<typeof seedTenantWithUsers>>;

const sub = (n: string) => ({
  endpoint: `https://push.example.com/send/${n}`,
  keys: { p256dh: `p256dh-${n}`, auth: `auth-${n}` },
  etiqueta: "Android"
});

describe("Push: payload (sin BD)", () => {
  it("usa el formato declarativo", () => {
    expect(armarPayload({ titulo: "Nueva consulta", cuerpo: "Ingresó una consulta.", url: "https://p/consultas/1" })).toEqual({
      web_push: 8030,
      notification: { title: "Nueva consulta", body: "Ingresó una consulta.", navigate: "https://p/consultas/1", lang: "es-AR", dir: "ltr" }
    });
  });
});

describe.runIf(DB_AVAILABLE)("Push al celular", () => {
  const app = buildTestApp();
  let a: Seed;
  let b: Seed;
  let communityEmail = "";

  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const csrf = body.csrf_token as string;
    return {
      get: (p: string) => agent.get("/v1/" + p),
      post: (p: string, data: object = {}) => agent.post("/v1/" + p).set("x-csrf-token", csrf).send(data),
      patch: (p: string, data: object) => agent.patch("/v1/" + p).set("x-csrf-token", csrf).send(data),
      delete: (p: string) => agent.delete("/v1/" + p).set("x-csrf-token", csrf)
    };
  }
  type Session = Awaited<ReturnType<typeof login>>;
  let adminA: Session;
  let vendedorA: Session;
  let adminB: Session;

  /** Consulta nueva asignada: el trigger de leads crea los avisos de la campana. */
  const consultaNueva = (seed: Seed, asignada: string) =>
    adminDb().lead.create({
      data: { tenantId: seed.tenant.id, assignedTo: asignada, canal: "manual", nombre: "Cliente", mensaje: "Hola" }
    });
  const colaDe = (userId: string) =>
    adminDb().pushSaliente.findMany({ where: { userId, tipo: "notificacion" }, orderBy: { createdAt: "asc" } });

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("push-a");
    b = await seedTenantWithUsers("push-b");
    communityEmail = "community@push-a.test";
    await adminDb().user.create({
      data: { tenantId: a.tenant.id, nombre: "Community", email: communityEmail, passwordHash: await bcrypt.hash(TEST_PASSWORD, 10), rol: "community" }
    });
    adminA = await login(a.admin.email);
    vendedorA = await login(a.agente.email);
    adminB = await login(b.admin.email);
  });

  beforeEach(async () => {
    const db = adminDb();
    await db.$transaction([
      db.pushSaliente.deleteMany(),
      db.pushSubscription.deleteMany(),
      db.user.updateMany({ where: { notifPush: true }, data: { notifPush: false } })
    ]);
  });

  // PostgreSQL encola con microsegundos. El reloj del worker usa milisegundos.
  // Avanzar un tick desde la última alta del lote, sin depender del reloj de pared.
  async function tickDespuesDeEncolar() {
    const [row] = await adminDb().$queryRaw<{ tick: Date }[]>`
      SELECT date_trunc('milliseconds', max(created_at)) + interval '1 millisecond' AS tick
      FROM push_salientes WHERE estado='pendiente' AND intentos=0
    `;
    return row!.tick;
  }

  it("sin dispositivo no se activa ni se encola nada", async () => {
    const estado = (await vendedorA.get("push").expect(200)).body;
    expect(estado).toMatchObject({ notif_push: false, push_activo: false, dispositivos: [] });
    expect(estado.vapid_public_key).toBeTruthy();
    await vendedorA.patch("push/preferencias", { push: true }).expect(400);
    await consultaNueva(a, a.agente.id);
    expect(await colaDe(a.agente.id)).toEqual([]);
  });

  it("registrar un dispositivo activa los avisos y cada aviso de la campana se encola", async () => {
    const res = await vendedorA.post("push/dispositivos", sub("vendedor")).expect(201);
    expect(res.body.dispositivo.etiqueta).toBe("Android");
    expect((await vendedorA.get("push")).body).toMatchObject({ notif_push: true, push_activo: true });
    const lead = await consultaNueva(a, a.agente.id);
    const cola = await colaDe(a.agente.id);
    expect(cola).toHaveLength(1);
    expect(cola[0]).toMatchObject({ tenantId: a.tenant.id, estado: "pendiente", link: `/consultas/${lead.id}` });
    // El admin (sin dispositivo) recibe el aviso en la campana, no en la cola.
    expect(await colaDe(a.admin.id)).toEqual([]);
  });

  it("apagar los avisos deja de encolar, aunque el dispositivo siga", async () => {
    await vendedorA.post("push/dispositivos", sub("vendedor")).expect(201);
    await vendedorA.patch("push/preferencias", { push: false }).expect(200);
    const antes = (await colaDe(a.agente.id)).length;
    await consultaNueva(a, a.agente.id);
    expect(await colaDe(a.agente.id)).toHaveLength(antes);
    await vendedorA.patch("push/preferencias", { push: true }).expect(200);
  });

  it("los avisos de plataforma (sin inmobiliaria) no van por push", async () => {
    await vendedorA.post("push/dispositivos", sub("vendedor")).expect(201);
    await adminDb().notification.create({ data: { userId: a.agente.id, title: "Plataforma", body: "x", href: "/" } });
    const cola = await colaDe(a.agente.id);
    expect(cola.every((p) => p.titulo !== "Plataforma")).toBe(true);
  });

  it("cada persona ve solo sus dispositivos y su cola", async () => {
    await vendedorA.post("push/dispositivos", sub("vendedor")).expect(201);
    await adminA.post("push/dispositivos", sub("admin-a")).expect(201);
    await consultaNueva(a, a.agente.id);
    const propios = (await adminA.get("push")).body.dispositivos;
    expect(propios).toHaveLength(1);
    const desdeAdmin = await runWithContext({ rol: "admin", tenantId: a.tenant.id, userId: a.admin.id }, (tx) =>
      Promise.all([tx.pushSubscription.findMany(), tx.pushSaliente.findMany()])
    );
    expect(desdeAdmin[0].every((s) => s.userId === a.admin.id)).toBe(true);
    expect(desdeAdmin[1]).toHaveLength(1);
    expect(desdeAdmin[1].every((s) => s.userId === a.admin.id)).toBe(true);
    const desdeB = await runWithContext({ rol: "admin", tenantId: b.tenant.id, userId: b.admin.id }, (tx) =>
      Promise.all([tx.pushSubscription.findMany(), tx.pushSaliente.findMany()])
    );
    expect(desdeB).toEqual([[], []]);
    // No se puede borrar el dispositivo ajeno por id.
    const ajeno = (await vendedorA.get("push")).body.dispositivos[0].id;
    expect((await adminA.delete(`push/dispositivos/${ajeno}`).expect(200)).body).toEqual({ quitado: false });
  });

  it("nadie encola avisos para otra persona desde la app", async () => {
    await expect(
      runWithContext({ rol: "admin", tenantId: a.tenant.id, userId: a.admin.id }, (tx) =>
        tx.pushSaliente.create({ data: { tenantId: a.tenant.id, userId: a.agente.id, tipo: "prueba", titulo: "x", cuerpo: "x" } })
      )
    ).rejects.toThrow();
    await expect(
      runWithContext({ rol: "admin", tenantId: a.tenant.id, userId: a.admin.id }, (tx) =>
        tx.pushSaliente.create({ data: { tenantId: a.tenant.id, userId: a.admin.id, tipo: "notificacion", titulo: "x", cuerpo: "x" } })
      )
    ).rejects.toThrow();
  });

  it("el mismo celular con otra cuenta, incluso de otra inmobiliaria, pasa a ser de quien lo registra", async () => {
    await vendedorA.post("push/dispositivos", sub("vendedor")).expect(201);
    await adminB.post("push/dispositivos", sub("vendedor")).expect(201);
    expect((await vendedorA.get("push")).body.dispositivos).toEqual([]);
    expect((await adminB.get("push")).body.dispositivos).toHaveLength(1);
    // De vuelta al vendedor de A.
    await vendedorA.post("push/dispositivos", sub("vendedor")).expect(201);
    expect((await adminB.get("push")).body.dispositivos).toEqual([]);
  });

  it("community no tiene avisos push", async () => {
    const community = await login(communityEmail);
    await community.get("push").expect(403);
    await community.post("push/dispositivos", sub("community")).expect(403);
  });

  it("el worker manda a todos los dispositivos, borra los muertos y marca el resultado", async () => {
    await vendedorA.post("push/dispositivos", sub("vendedor")).expect(201);
    await adminA.post("push/dispositivos", sub("admin-a")).expect(201);
    await vendedorA.post("push/dispositivos", sub("vendedor-2")).expect(201);
    const lead = await consultaNueva(a, a.agente.id);
    const enviados: { destino: PushDestino; mensaje: PushMensaje }[] = [];
    const enviar = async (destino: PushDestino, mensaje: PushMensaje) => {
      if (destino.endpoint.endsWith("vendedor-2")) throw new PushDispositivoMuerto("410");
      enviados.push({ destino, mensaje });
    };
    // Una consulta nueva avisa al vendedor asignado y al admin (que tiene un dispositivo).
    expect(await processPushOnce({ now: await tickDespuesDeEncolar(), enviar })).toBe(2);
    const alVendedor = enviados.filter((e) => e.destino.endpoint.includes("/vendedor"));
    expect(alVendedor.map((e) => e.destino.endpoint)).toEqual([sub("vendedor").endpoint]);
    expect(alVendedor[0]!.mensaje.url).toMatch(new RegExp(`/consultas/${lead.id}$`));
    const fila = (await colaDe(a.agente.id)).at(-1)!;
    expect(fila.estado).toBe("enviado");
    expect(await adminDb().pushSubscription.count({ where: { endpoint: sub("vendedor-2").endpoint } })).toBe(0);
  });

  it("si falla por un error transitorio reintenta; sin dispositivos queda fallido", async () => {
    await vendedorA.post("push/dispositivos", sub("vendedor")).expect(201);
    await consultaNueva(a, a.agente.id);
    const fallar = async () => {
      throw new Error("timeout");
    };
    const now = await tickDespuesDeEncolar();
    expect(await processPushOnce({ now, enviar: fallar })).toBe(0);
    const pendiente = (await colaDe(a.agente.id)).at(-1)!;
    expect(pendiente).toMatchObject({ estado: "pendiente", intentos: 1, error: "timeout" });
    expect(pendiente.proximoIntento.getTime()).toBe(now.getTime() + 60_000);
    await processPushOnce({ now: new Date(pendiente.proximoIntento.getTime() - 1), enviar: fallar });
    expect((await colaDe(a.agente.id))[0]!.intentos).toBe(1);
    await adminDb().pushSubscription.deleteMany({ where: { userId: a.agente.id } });
    await processPushOnce({ now: pendiente.proximoIntento, enviar: fallar });
    expect((await colaDe(a.agente.id)).at(-1)!.estado).toBe("fallido");
  });

  it("aviso de prueba propio y su resultado", async () => {
    await adminA.post("push/dispositivos", sub("admin-a")).expect(201);
    await adminA.post("push/prueba").expect(200);
    const { envio_id } = (await adminA.post("push/prueba").expect(200)).body;
    expect(await processPushOnce({ now: await tickDespuesDeEncolar(), enviar: async () => undefined })).toBe(2);
    expect((await adminA.get(`push/envios/${envio_id}`).expect(200)).body.envio.estado).toBe("enviado");
    await vendedorA.get(`push/envios/${envio_id}`).expect(404);
    await vendedorA.post("push/prueba").expect(400);
  });

  it("quitar por endpoint (cierre de sesión) da de baja el dispositivo", async () => {
    await adminA.post("push/dispositivos", sub("admin-a")).expect(201);
    expect((await adminA.post("push/dispositivos/baja", { endpoint: sub("admin-a").endpoint }).expect(200)).body).toEqual({ quitado: true });
    expect((await adminA.get("push")).body.push_activo).toBe(false);
  });
});
