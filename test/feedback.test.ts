import request from "supertest";
import { runWithContext } from "../src/lib/prisma.js";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import {
  adminDb,
  DB_AVAILABLE,
  seedSuperAdmin,
  seedTenantWithUsers,
  TEST_PASSWORD,
  truncateAll,
  uploadPresigned
} from "./helpers.js";

type Agent = ReturnType<typeof request.agent>;

async function login(app: ReturnType<typeof buildTestApp>, email: string) {
  const agent = request.agent(app);
  const res = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD });
  expect(res.status).toBe(200);
  return { agent, csrf: res.body.csrf_token as string };
}

const avisos = (userId: string) =>
  adminDb().notification.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });

// Canal de soporte: cada inmobiliaria ve lo suyo; Koi (super_admin) atiende todo.
describe.runIf(DB_AVAILABLE)("Sugerencias y reportes (soporte de Koi)", () => {
  const app = buildTestApp();
  let A: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let B: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let koiUser: Awaited<ReturnType<typeof seedSuperAdmin>>;
  let adminA: { agent: Agent; csrf: string };
  let agenteA: { agent: Agent; csrf: string };
  let otroAgenteA: { agent: Agent; csrf: string };
  let adminB: { agent: Agent; csrf: string };
  let koi: { agent: Agent; csrf: string };

  let sugerenciaId = "";
  let reporteId = "";
  let problemaId = "";

  beforeAll(async () => {
    await truncateAll();
    await adminDb().$executeRawUnsafe("truncate feedback_actividad, notifications cascade");
    A = await seedTenantWithUsers("fdbk-a");
    B = await seedTenantWithUsers("fdbk-b");
    koiUser = await seedSuperAdmin();

    // Un segundo agente en A, para probar la lectura entre compañeros.
    await adminDb().user.create({
      data: {
        nombre: "Otro agente A",
        email: "otro@fdbk-a.test",
        passwordHash: A.agente.passwordHash,
        rol: "agente",
        tenantId: A.tenant.id
      }
    });

    adminA = await login(app, A.admin.email);
    agenteA = await login(app, A.agente.email);
    otroAgenteA = await login(app, "otro@fdbk-a.test");
    adminB = await login(app, B.admin.email);
    koi = await login(app, "super@test.test");
  });

  it("un agente publica una sugerencia, un error y un problema, y Koi recibe un aviso por cada uno", async () => {
    const sug = await agenteA.agent
      .post("/v1/feedback")
      .set("x-csrf-token", agenteA.csrf)
      .send({ tipo: "sugerencia", titulo: "Agregar filtro por zona", descripcion: "Estaría bueno filtrar." });
    expect(sug.status).toBe(201);
    expect(sug.body.item.estado).toBe("nuevo");
    sugerenciaId = sug.body.item.id;

    const rep = await agenteA.agent
      .post("/v1/feedback")
      .set("x-csrf-token", agenteA.csrf)
      .send({
        tipo: "error",
        titulo: "El botón no responde",
        descripcion: "Al guardar no pasa nada.",
        url_contexto: "/propiedades/nueva"
      });
    expect(rep.status).toBe(201);
    reporteId = rep.body.item.id;

    const prob = await agenteA.agent
      .post("/v1/feedback")
      .set("x-csrf-token", agenteA.csrf)
      .send({ tipo: "problema", titulo: "No encuentro cómo exportar", descripcion: "¿Dónde está?" });
    expect(prob.status).toBe(201);
    problemaId = prob.body.item.id;

    const lista = await agenteA.agent.get("/v1/feedback");
    expect(lista.body.meta.total).toBe(3);

    const aKoi = await avisos(koiUser.id);
    expect(aKoi).toHaveLength(3);
    expect(aKoi.every((n) => n.tenantId === null && n.href.startsWith("/sugerencias/"))).toBe(true);
    expect(aKoi[0].body).toContain(A.tenant.nombre);
    // Nadie de la inmobiliaria recibe avisos de sus propias publicaciones.
    expect(await adminDb().notification.count({ where: { tenantId: A.tenant.id } })).toBe(0);
  });

  it("Koi no publica", async () => {
    await koi.agent
      .post("/v1/feedback")
      .set("x-csrf-token", koi.csrf)
      .send({ tipo: "sugerencia", titulo: "No", descripcion: "No corresponde" })
      .expect(403);
  });

  it("filtra por tipo", async () => {
    const soloProblemas = await agenteA.agent.get("/v1/feedback?tipo=problema");
    expect(soloProblemas.body.meta.total).toBe(1);
    expect(soloProblemas.body.data[0].id).toBe(problemaId);
  });

  it("los compañeros de la inmobiliaria ven todo lo suyo, incluidos los datos técnicos", async () => {
    expect((await otroAgenteA.agent.get("/v1/feedback")).body.meta.total).toBe(3);
    expect((await adminA.agent.get("/v1/feedback")).body.meta.total).toBe(3);
    const detalle = await otroAgenteA.agent.get(`/v1/feedback/${reporteId}`).expect(200);
    expect(detalle.body.item.autor.nombre).toBe(A.agente.nombre);
    expect(detalle.body.item.urlContexto).toBe("/propiedades/nueva");
  });

  it("otra inmobiliaria no lista, no abre, no responde ni ve capturas, ni por API ni por SQL", async () => {
    expect((await adminB.agent.get("/v1/feedback")).body.meta.total).toBe(0);
    await adminB.agent.get(`/v1/feedback/${reporteId}`).expect(404);
    await adminB.agent
      .post(`/v1/feedback/${reporteId}/comentarios`)
      .set("x-csrf-token", adminB.csrf)
      .send({ cuerpo: "Intruso" })
      .expect(404);

    const ctxB = { rol: "admin" as const, tenantId: B.tenant.id, userId: B.admin.id };
    expect(await runWithContext(ctxB, (tx) => tx.feedbackItem.count())).toBe(0);
    expect(await runWithContext(ctxB, (tx) => tx.feedbackAdjunto.count())).toBe(0);
    await expect(
      runWithContext(ctxB, (tx) =>
        tx.feedbackComentario.create({
          data: {
            tenantId: A.tenant.id,
            feedbackId: reporteId,
            autorId: B.admin.id,
            autorTenantId: B.tenant.id,
            cuerpo: "Por SQL"
          }
        })
      )
    ).rejects.toThrow();
  });

  it("Koi ve todo, con el nombre de la inmobiliaria, y filtra por inmobiliaria", async () => {
    const lista = await koi.agent.get("/v1/feedback").expect(200);
    expect(lista.body.meta.total).toBe(3);
    expect(lista.body.data[0].inmobiliaria.nombre).toBe(A.tenant.nombre);
    expect((await koi.agent.get(`/v1/feedback?tenant_id=${B.tenant.id}`)).body.meta.total).toBe(0);
    // Los usuarios de una inmobiliaria no pueden usar el filtro para ver otra.
    expect((await adminB.agent.get(`/v1/feedback?tenant_id=${A.tenant.id}`)).body.meta.total).toBe(0);
  });

  it("Koi responde como Soporte; la inmobiliaria ve 'Soporte' y el autor recibe aviso", async () => {
    await koi.agent
      .post(`/v1/feedback/${reporteId}/comentarios`)
      .set("x-csrf-token", koi.csrf)
      .send({ cuerpo: "Lo miramos desde Koi." })
      .expect(201);

    const paraA = (await adminA.agent.get(`/v1/feedback/${reporteId}`)).body.item;
    expect(paraA.comentarios[0].autor).toEqual({ id: "soporte", nombre: "Soporte" });
    expect(paraA.comentarios[0].soporte).toBe(true);
    expect(paraA.ultimaRespuestaAt).not.toBeNull();

    const paraKoi = (await koi.agent.get(`/v1/feedback/${reporteId}`)).body.item;
    expect(paraKoi.comentarios[0].autor.nombre).toBe(koiUser.nombre);

    const delAutor = await avisos(A.agente.id);
    expect(delAutor).toHaveLength(1);
    expect(delAutor[0].href).toBe(`/sugerencias-y-reportes/${reporteId}`);
    expect(delAutor[0].tenantId).toBe(A.tenant.id);
  });

  it("una respuesta de la inmobiliaria avisa a Koi y filtra 'sin responder'", async () => {
    const antes = (await avisos(koiUser.id)).length;
    await agenteA.agent
      .post(`/v1/feedback/${reporteId}/comentarios`)
      .set("x-csrf-token", agenteA.csrf)
      .send({ cuerpo: "Me pasa en Chrome." })
      .expect(201);
    expect(await avisos(koiUser.id)).toHaveLength(antes + 1);

    const sinResponder = await koi.agent.get("/v1/feedback?sin_responder=1");
    expect(sinResponder.body.meta.total).toBe(2);
    expect(sinResponder.body.data.map((i: { id: string }) => i.id)).not.toContain(reporteId);
  });

  it("cada uno borra solo sus respuestas; Koi, cualquiera", async () => {
    const item = (await adminA.agent.get(`/v1/feedback/${reporteId}`)).body.item;
    const deKoi = item.comentarios.find((c: { soporte: boolean }) => c.soporte).id;
    const delAgente = item.comentarios.find((c: { soporte: boolean }) => !c.soporte).id;

    await adminA.agent.delete(`/v1/feedback/comentarios/${deKoi}`).set("x-csrf-token", adminA.csrf).expect(403);
    await otroAgenteA.agent
      .delete(`/v1/feedback/comentarios/${delAgente}`)
      .set("x-csrf-token", otroAgenteA.csrf)
      .expect(403);
    await adminB.agent.delete(`/v1/feedback/comentarios/${delAgente}`).set("x-csrf-token", adminB.csrf).expect(404);
    await agenteA.agent.delete(`/v1/feedback/comentarios/${delAgente}`).set("x-csrf-token", agenteA.csrf).expect(200);

    // Por SQL tampoco: un compañero no borra respuestas ajenas.
    const ctx = { rol: "admin" as const, tenantId: A.tenant.id, userId: A.admin.id };
    expect(await runWithContext(ctx, (tx) => tx.feedbackComentario.deleteMany({ where: { id: deKoi } }))).toEqual({
      count: 0
    });
    await koi.agent.delete(`/v1/feedback/comentarios/${deKoi}`).set("x-csrf-token", koi.csrf).expect(200);
    expect((await adminA.agent.get(`/v1/feedback/${reporteId}`)).body.item.comentarios).toHaveLength(0);
  });

  it("estado: el autor solo lo da por resuelto; Koi cambia cualquiera y avisa al autor", async () => {
    await agenteA.agent
      .patch(`/v1/feedback/${sugerenciaId}`)
      .set("x-csrf-token", agenteA.csrf)
      .send({ estado: "en_revision" })
      .expect(403);
    await adminA.agent
      .patch(`/v1/feedback/${sugerenciaId}`)
      .set("x-csrf-token", adminA.csrf)
      .send({ estado: "resuelta" })
      .expect(403);

    const antes = (await avisos(A.agente.id)).length;
    const ok = await koi.agent
      .patch(`/v1/feedback/${sugerenciaId}`)
      .set("x-csrf-token", koi.csrf)
      .send({ estado: "planificada" });
    expect(ok.status).toBe(200);
    expect(ok.body.item.estado).toBe("planificada");
    expect(await avisos(A.agente.id)).toHaveLength(antes + 1);

    const resuelta = await agenteA.agent
      .patch(`/v1/feedback/${sugerenciaId}`)
      .set("x-csrf-token", agenteA.csrf)
      .send({ estado: "resuelta" });
    expect(resuelta.status).toBe(200);
    expect(resuelta.body.item.estado).toBe("resuelta");
    // Cerrar lo propio no se avisa a sí mismo.
    expect(await avisos(A.agente.id)).toHaveLength(antes + 1);
  });

  it("por SQL, el autor no puede tocar otra cosa que el estado ni moderar lo ajeno", async () => {
    const ctx = { rol: "agente" as const, tenantId: A.tenant.id, userId: A.agente.id };
    await expect(
      runWithContext(ctx, (tx) =>
        tx.feedbackItem.updateMany({ where: { id: problemaId }, data: { estado: "resuelta", titulo: "Cambiado" } })
      )
    ).rejects.toThrow();
    const otro = { rol: "agente" as const, tenantId: A.tenant.id, userId: (await adminDb().user.findFirstOrThrow({ where: { email: "otro@fdbk-a.test" } })).id };
    expect(
      await runWithContext(otro, (tx) => tx.feedbackItem.updateMany({ where: { id: problemaId }, data: { estado: "resuelta" } }))
    ).toEqual({ count: 0 });
    expect(await runWithContext(ctx, (tx) => tx.feedbackItem.deleteMany({ where: { id: problemaId } }))).toEqual({
      count: 0
    });
  });

  it("adjuntos: errores y problemas aceptan capturas del autor; el prefijo se valida", async () => {
    for (const id of [reporteId, problemaId]) {
      const presign = await agenteA.agent
        .post(`/v1/feedback/${id}/adjuntos/presign`)
        .set("x-csrf-token", agenteA.csrf)
        .send({ count: 1 });
      expect(presign.status).toBe(200);
      await uploadPresigned(app, presign.body.uploads);
      await agenteA.agent
        .post(`/v1/feedback/${id}/adjuntos/confirm`)
        .set("x-csrf-token", agenteA.csrf)
        .send({ keys: presign.body.uploads.map((u: { storage_key: string }) => u.storage_key) })
        .expect(201);
    }
    await agenteA.agent
      .post(`/v1/feedback/${reporteId}/adjuntos/confirm`)
      .set("x-csrf-token", agenteA.csrf)
      .send({ keys: ["otro-tenant/feedback/x/y.webp"] })
      .expect(400);
    await agenteA.agent
      .post(`/v1/feedback/${sugerenciaId}/adjuntos/presign`)
      .set("x-csrf-token", agenteA.csrf)
      .send({ count: 1 })
      .expect(400);
    // Un compañero no adjunta en lo ajeno.
    await otroAgenteA.agent
      .post(`/v1/feedback/${reporteId}/adjuntos/presign`)
      .set("x-csrf-token", otroAgenteA.csrf)
      .send({ count: 1 })
      .expect(403);
    await request(app).get("/v1/feedback").expect(401);
  });

  it("las respuestas que otra inmobiliaria dejó cuando el canal era compartido quedan ocultas, no borradas", async () => {
    // Simula una respuesta vieja de B en una publicación de A.
    await adminDb().feedbackComentario.create({
      data: { tenantId: A.tenant.id, feedbackId: problemaId, autorId: B.admin.id, autorTenantId: B.tenant.id, cuerpo: "Vieja de B" }
    });
    expect((await adminA.agent.get(`/v1/feedback/${problemaId}`)).body.item.comentarios).toHaveLength(0);
    expect((await koi.agent.get(`/v1/feedback/${problemaId}`)).body.item.comentarios).toHaveLength(1);
  });

  it("Koi borra; todo queda en el registro de actividad, que solo Koi ve", async () => {
    await adminA.agent.delete(`/v1/feedback/${reporteId}`).set("x-csrf-token", adminA.csrf).expect(403);
    const detalle = (await koi.agent.get(`/v1/feedback/${reporteId}`)).body.item;
    const acciones = detalle.actividad.map((a: { accion: string }) => a.accion);
    expect(acciones).toEqual(
      expect.arrayContaining(["creada", "comentario", "comentario_borrado", "adjunto"])
    );
    expect((await adminA.agent.get(`/v1/feedback/${reporteId}`)).body.item.actividad).toBeUndefined();

    await koi.agent.delete(`/v1/feedback/${reporteId}`).set("x-csrf-token", koi.csrf).expect(204);
    expect(await adminDb().feedbackAdjunto.count({ where: { feedbackId: reporteId } })).toBe(0);
    expect(await adminDb().feedbackComentario.count({ where: { feedbackId: reporteId } })).toBe(0);

    const log = await adminDb().feedbackActividad.findMany({ where: { feedbackId: reporteId } });
    const borrada = log.filter((a) => a.accion === "borrada");
    expect(borrada).toHaveLength(1);
    expect(borrada[0].actorId).toBe(koiUser.id);
    // La cascada no repite un registro por cada respuesta o captura.
    expect(log.filter((a) => a.accion.endsWith("_borrado") && a.createdAt >= borrada[0].createdAt)).toHaveLength(0);

    const ctxA = { rol: "admin" as const, tenantId: A.tenant.id, userId: A.admin.id };
    expect(await runWithContext(ctxA, (tx) => tx.feedbackActividad.count())).toBe(0);
    expect((await adminA.agent.get("/v1/feedback")).body.meta.total).toBe(2);
  });
});
