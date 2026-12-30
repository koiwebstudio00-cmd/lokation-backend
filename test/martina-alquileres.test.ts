import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchAgentMessage } from "../src/modules/agent/dispatch.service.js";
import { registrarPedido, type Pedido } from "../src/modules/agent/pedidos-alquiler.js";
import { contextoDelModelo } from "../src/modules/agent/service.js";
import { ingresarPendientes } from "../src/modules/integrations/zernioWebhook.worker.js";
import { signAgentServiceToken } from "../src/lib/agent-service-token.js";
import { runWithContext } from "../src/lib/prisma.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Martina anota pedidos de alquileres", () => {
  const app = buildTestApp();
  const db = adminDb;
  const hoy = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  const enDias = (n: number) => new Date(Date.parse(hoy) + n * 86_400_000).toISOString().slice(0, 10);
  const turno = (letra: string) => letra.repeat(64);
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: typeof a;
  let admin: Awaited<ReturnType<typeof sesion>>;

  async function sesion(email: string) {
    const browser = request.agent(app);
    const login = await browser.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const csrf = login.body.csrf_token;
    return { get: (ruta: string) => browser.get("/v1" + ruta),
      post: (ruta: string, body: object = {}) => browser.post("/v1" + ruta).set("x-csrf-token", csrf).send(body),
      patch: (ruta: string, body: object = {}) => browser.patch("/v1" + ruta).set("x-csrf-token", csrf).send(body) };
  }
  async function contrato(quien: typeof admin, titulo: string, inquilino: string, dueno: string) {
    const { body } = await quien.post("/rental-contracts", {
      nueva_propiedad: { titulo, direccion: titulo + " 100", tipo: "departamento", ciudad: "Tucumán", zona: "Centro", publicar: false },
      titularidad: { effective_date: enDias(-1), shares: [
        { nueva: { nombre: "Dueña " + titulo, telefono: "3810000001" }, percentage: 50, contact: true },
        { nueva: { nombre: "Socio " + titulo, telefono: dueno }, percentage: 50, contact: false }] },
      nuevo_inquilino: { nombre: "Ana " + titulo, telefono: inquilino }, payer: "inquilino",
      start_date: hoy, end_date: enDias(730), monthly_rent: "420000.00", currency: "ARS", due_day: 10,
      condiciones: { effective_period: hoy.slice(0, 7), commission_rate: "5", commission_basis: "alquiler_cobrado",
        adjustment_method: "IPC", frequency_months: 3, first_adjustment_period: enDias(95).slice(0, 7), fixed_percent: null,
        note: "Condiciones de prueba." },
      activar: { note: "Alta de prueba completa." }
    }).expect(201);
    return body.contract.id as string;
  }
  /** Abre el chat como lo hace el canal: con el número que informa WhatsApp. */
  async function chat(tenantId: string, telefono: string, texto = "Hola") {
    const cuenta = "cuenta-" + tenantId, thread = randomUUID();
    if (!await db().channelAccount.findFirst({ where: { tenantId } })) await db().channelAccount.create({ data: { tenantId,
      canal: "whatsapp", zernioProfileId: "perfil", zernioAccountId: cuenta, conectadaPor: (await db().user.findFirstOrThrow({ where: { tenantId } })).id } });
    await db().channelWebhookEvent.create({ data: { evento: "message.received", zernioEventId: randomUUID(),
      payload: { event: "message.received", account: { id: cuenta, platform: "whatsapp" },
        message: { id: randomUUID(), text: texto, conversationId: thread, sender: { id: telefono } } } } });
    await ingresarPendientes();
    return db().conversation.findFirstOrThrow({ where: { providerConversationId: thread } });
  }
  const reclamo = (extra: Partial<Pedido> = {}): Pedido => ({ turn_id: turno("a"), tipo: "reclamo",
    titulo: "Pérdida de agua en la cocina", detalle: "Desde anoche gotea la pileta y moja el piso.", ...extra });
  const solicitudes = () => db().$queryRaw<{ id: string; type: string; priority: string; status: string; contract_id: string }[]>`
    SELECT id, type, priority, status, contract_id FROM rental_requests ORDER BY created_at`;

  beforeEach(async () => {
    await truncateAll();
    [a, b] = await Promise.all([seedTenantWithUsers("alquila-a"), seedTenantWithUsers("alquila-b")]);
    await db().tenant.updateMany({ data: { martinaHabilitada: true, agentEnabled: true, followupEnabled: true } });
    admin = await sesion(a.admin.email);
  });

  it("distingue trabajos del mismo tipo y conserva su identidad al reintentar", async () => {
    await contrato(admin, "Belgrano", "3815551234", "3810000002");
    const hilo = await chat(a.tenant.id, "5493815551234", "Arreglar techo y cambiar cerradura");
    const entrada = await db().conversationMessage.findFirstOrThrow({ where: { conversationId: hilo.id, rol: "lead" } });
    await db().conversationMessage.update({ where: { id: entrada.id }, data: { turnoCrm: turno("a") } });
    const anotar = (fragmento: string, titulo = fragmento) => registrarPedido(a.tenant.id, hilo.id,
      reclamo({ tipo: "reparacion", titulo, detalle: fragmento, origen: { mensaje_id: entrada.providerMessageId!, fragmento } }));
    await Promise.all([anotar("Arreglar techo"), anotar("cambiar cerradura"), anotar("Arreglar techo", "Otro título")]);
    await expect(anotar("pedido inventado")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await db().teamTask.count()).toBe(2);
    expect(await solicitudes()).toHaveLength(2);
    for (let i = 0; i < 11; i++) await registrarPedido(a.tenant.id, hilo.id, reclamo({ detalle: "Otro " + i }));
    await anotar("cambiar cerradura");
    await anotar("Arreglar techo");
    expect(await db().teamTask.count()).toBe(13);
  });

  it("compara teléfonos argentinos escritos de distintas formas", async () => {
    const formas = ["5493815551234", "+54 9 381 555-1234", "0381 15 555-1234", "381 555 1234", "00543815551234", "543815551234"];
    for (const valor of formas) {
      const [fila] = await db().$queryRaw<{ t: string }[]>`SELECT telefono_comparable(${valor}) AS t`;
      expect(fila!.t, valor).toBe("3815551234");
    }
    const otros = await db().$queryRaw<{ v: string; t: string | null }[]>`SELECT v, telefono_comparable(v) AS t
      FROM unnest(ARRAY['11 15 2345-6789','03865 15 412345','5551234','','sin dato','+1 415 555 2671']) v`;
    expect(Object.fromEntries(otros.map(o => [o.v, o.t]))).toEqual({ "11 15 2345-6789": "1123456789",
      "03865 15 412345": "3865412345", "5551234": null, "": null, "sin dato": null, "+1 415 555 2671": "14155552671" });
  });

  it("un reclamo del inquilino queda como tarea de prioridad alta y como solicitud del contrato", async () => {
    const id = await contrato(admin, "Belgrano", "0381 15 555-1234", "3810000002");
    const hilo = await chat(a.tenant.id, "5493815551234", "Se rompió la pileta");
    const contexto = await contextoDelModelo(a.tenant.id, hilo.id, 20);
    expect(contexto.alquileres).toEqual({ pedidos: [], contactos: [{ nombre: "Ana Belgrano", rol: "inquilino", contrato_id: id,
      propiedad: "Belgrano", direccion: "Belgrano 100", estado: "vigente" }] });
    expect(JSON.stringify(contexto)).not.toContain("420000");

    const respuestas = await Promise.all([1, 2].map(() => registrarPedido(a.tenant.id, hilo.id, reclamo())));
    expect(respuestas).toEqual([{ registrado: true, prioridad: "alta" }, { registrado: true, prioridad: "alta" }]);

    const [solicitud, ...mas] = await solicitudes();
    expect(mas).toEqual([]);
    expect(solicitud).toMatchObject({ type: "reclamo", priority: "alta", status: "nueva", contract_id: id });
    const { body } = await admin.get("/tasks").expect(200);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ title: "Reclamo: Pérdida de agua en la cocina", priority: "alta", status: "pendiente",
      assignedToId: a.admin.id, property: { titulo: "Belgrano" }, martina: { tipo: "reclamo", contacto: "inquilino", requestId: solicitud!.id, conversation: { leadId: hilo.leadId } } });
    expect(body.data[0].description).toContain("Ana Belgrano (inquilino)\nBelgrano · Belgrano 100\nTeléfono: 5493815551234");
    expect((await admin.get("/tasks?leadId=" + hilo.leadId)).body.meta.total).toBe(1);

    const detalle = (await admin.get("/rental-requests/" + solicitud!.id).expect(200)).body;
    expect(detalle.item).toMatchObject({ requester: "Ana Belgrano", awaiting_team: true });
    expect(detalle.messages[0]).toMatchObject({ author: "Martina", internal: true, body: reclamo().detalle });
    expect(await db().notification.findMany({ where: { title: "Nuevo reclamo" } })).toMatchObject([{ userId: a.admin.id,
      href: "/alquileres/solicitudes/" + solicitud!.id }]);
    expect((await contextoDelModelo(a.tenant.id, hilo.id, 20)).alquileres.pedidos).toMatchObject([{ tipo: "reclamo", estado: "pendiente" }]);
  });

  it("una consulta va con prioridad media, junto a un reclamo del mismo mensaje", async () => {
    await contrato(admin, "Mitre", "3815551234", "3810000002");
    const hilo = await chat(a.tenant.id, "5493815551234");
    await registrarPedido(a.tenant.id, hilo.id, reclamo());
    expect(await registrarPedido(a.tenant.id, hilo.id, reclamo({ tipo: "consulta", titulo: "Fecha del próximo ajuste" })))
      .toEqual({ registrado: true, prioridad: "media" });
    expect((await solicitudes()).map(s => [s.type, s.priority])).toEqual([["reclamo", "alta"], ["consulta", "normal"]]);
  });

  it("reconoce a un propietario y pregunta por cuál de sus propiedades", async () => {
    const primero = await contrato(admin, "Salta", "3815550001", "381 600-0000");
    const segundo = await contrato(admin, "Junín", "3815550002", "+54 9 381 600 0000");
    const hilo = await chat(a.tenant.id, "5493816000000");
    const duda = await registrarPedido(a.tenant.id, hilo.id, reclamo({ tipo: "consulta" }));
    expect(duda).toMatchObject({ registrado: false, motivo: "elegir_propiedad" });
    expect("opciones" in duda && duda.opciones.map(o => [o.contrato_id, o.rol]).sort()).toEqual(
      [[primero, "propietario"], [segundo, "propietario"]].sort());
    expect(await db().teamTask.count()).toBe(0);
    await registrarPedido(a.tenant.id, hilo.id, reclamo({ tipo: "consulta", contrato_id: segundo }));
    expect((await solicitudes()).map(s => s.contract_id)).toEqual([segundo]);
  });

  it("no pierde el pedido de un teléfono desconocido, pero lo marca sin verificar", async () => {
    await contrato(admin, "Lamadrid", "3815551234", "3810000002");
    const hilo = await chat(a.tenant.id, "5493819998877");
    expect((await contextoDelModelo(a.tenant.id, hilo.id, 20)).alquileres.contactos).toEqual([]);
    expect(await registrarPedido(a.tenant.id, hilo.id, reclamo())).toEqual({ registrado: false, motivo: "faltan_datos" });
    expect(await registrarPedido(a.tenant.id, hilo.id, reclamo({ nombre: "Ana", direccion: "Lamadrid 100" })))
      .toMatchObject({ registrado: true, prioridad: "alta" });
    expect(await solicitudes()).toEqual([]);
    const [tarea] = (await admin.get("/tasks")).body.data;
    expect(tarea).toMatchObject({ priority: "alta", martina: { contacto: "sin_verificar", requestId: null } });
    expect(tarea.description).toContain("sin verificar");

    // En el chat de la web no hay teléfono: aunque diga ser de un contrato, tampoco se verifica.
    await db().conversation.update({ where: { id: hilo.id }, data: { canal: "web", canalRef: "3815551234" } });
    expect((await contextoDelModelo(a.tenant.id, hilo.id, 20)).alquileres.contactos).toEqual([]);
    await registrarPedido(a.tenant.id, hilo.id, reclamo({ turn_id: turno("b"), tipo: "consulta", nombre: "Ana", direccion: "Lamadrid 100" }));
    const [, web] = (await admin.get("/tasks")).body.data;
    expect(web).toMatchObject({ priority: "normal", martina: { contacto: "sin_verificar" } });
    expect(web.description).not.toContain("Teléfono");
  });

  it("no usa contratos ajenos ni de otra inmobiliaria", async () => {
    const ajeno = await contrato(admin, "Rivadavia", "3815551234", "3810000002");
    const deB = await contrato(await sesion(b.admin.email), "Las Heras", "3817770000", "3810000003");
    const hilo = await chat(a.tenant.id, "5493817770000");
    for (const contrato_id of [ajeno, deB])
      await expect(registrarPedido(a.tenant.id, hilo.id, reclamo({ contrato_id }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(registrarPedido(b.tenant.id, hilo.id, reclamo())).rejects.toMatchObject({ code: "NOT_FOUND" });
    // El contexto del agente no lee las tablas: solo tiene las funciones.
    await runWithContext({ rol: "agent", tenantId: a.tenant.id }, async tx => {
      expect(await tx.rentalPerson.count()).toBe(0);
      expect(await tx.rentalContract.count()).toBe(0);
      expect(await tx.teamTask.count()).toBe(0);
      expect(await tx.martinaPedido.count()).toBe(0);
      expect(await tx.$queryRaw`SELECT * FROM martina_contactos_alquiler(${(await chat(b.tenant.id, "5493817770000")).id}::uuid)`).toEqual([]);
    });
    await expect(runWithContext({ rol: "admin", tenantId: a.tenant.id, userId: a.admin.id }, tx =>
      tx.$queryRaw`SELECT martina_registrar_pedido(${hilo.id}::uuid,'x',NULL,'otro','baja','Título','d','d')`)).rejects.toThrow();
    expect(await db().teamTask.count()).toBe(0);
  });

  it("cerrar la tarea resuelve la solicitud, y al revés", async () => {
    await contrato(admin, "Córdoba", "3815551234", "3810000002");
    const hilo = await chat(a.tenant.id, "5493815551234");
    await registrarPedido(a.tenant.id, hilo.id, reclamo());
    const tarea = async () => (await admin.get("/tasks")).body.data[0];
    const solicitud = async () => (await solicitudes())[0]!;
    const { id } = await tarea();
    await admin.patch("/tasks/" + id, { status: "en_curso" }).expect(200);
    expect((await solicitud()).status).toBe("en_curso");
    await admin.patch("/rental-requests/" + (await solicitud()).id, { status: "esperando_cliente", reason: "Espera la visita" }).expect(204);
    expect((await tarea()).status).toBe("en_curso");
    await admin.patch("/tasks/" + id, { status: "completada" }).expect(200);
    expect((await solicitud()).status).toBe("resuelta");
    const mensajes = (await admin.get("/rental-requests/" + (await solicitud()).id)).body.messages;
    expect(mensajes.at(-1)).toMatchObject({ body: "Estado: Resuelta (desde Tareas)", internal: true });
    await admin.patch("/rental-requests/" + (await solicitud()).id, { status: "en_curso" }).expect(204);
    expect((await tarea()).status).toBe("en_curso");
    // La tarea se sigue editando como cualquier otra.
    await admin.patch("/tasks/" + id, { priority: "baja", assignedToId: a.agente.id }).expect(200);
    const vendedor = await sesion(a.agente.email);
    expect((await vendedor.get("/tasks")).body.data).toMatchObject([{ id, martina: { contacto: "inquilino", conversation: null } }]);
    await vendedor.patch("/tasks/" + id, { status: "completada" }).expect(200);
    expect((await solicitud()).status).toBe("resuelta");
    for (const u of [b.admin, b.agente]) expect((await (await sesion(u.email)).get("/tasks")).body.meta.total).toBe(0);
  });

  it("no manda seguimientos de venta a un inquilino y sí a quien busca propiedad", async () => {
    await contrato(admin, "Crisóstomo", "3815551234", "3810000002");
    const enviar = vi.fn(async () => ({ id: randomUUID() }));
    for (const [telefono, paso] of [["5493815551234", 0], ["5493819998877", 1]] as const) {
      const hilo = await chat(a.tenant.id, telefono);
      await dispatchAgentMessage({ tenantId: a.tenant.id, conversationId: hilo.id, operationKey: `reply:${turno(String(paso))}:0`,
        content: "Hola, ¿en qué te ayudo?" }, enviar);
      expect((await db().conversation.findUniqueOrThrow({ where: { id: hilo.id } })).followupStep).toBe(paso);
    }
  });

  it("el servicio de Martina usa la API con su credencial y datos completos", async () => {
    await contrato(admin, "Muñecas", "3815551234", "3810000002");
    const hilo = await chat(a.tenant.id, "5493815551234");
    const enviar = (tenant: string, body: object) => request(app).post(`/v1/agent/conversations/${hilo.id}/pedido-alquiler`)
      .set("X-Agent-Service-Token", signAgentServiceToken(tenant)).send(body);
    await enviar(a.tenant.id, reclamo({ titulo: "x" })).expect(400);
    await enviar(a.tenant.id, { ...reclamo(), prioridad: "baja" }).expect(400);
    await enviar(b.tenant.id, reclamo()).expect(404);
    expect((await enviar(a.tenant.id, reclamo()).expect(200)).body).toEqual({ registrado: true, prioridad: "alta" });
    await request(app).post(`/v1/agent/conversations/${hilo.id}/pedido-alquiler`).send(reclamo()).expect(401);
    expect(await db().teamTask.count()).toBe(1);
  });

  it("no anota nada cuando una persona ya atiende el chat", async () => {
    await contrato(admin, "Laprida", "3815551234", "3810000002");
    const hilo = await chat(a.tenant.id, "5493815551234");
    await admin.post(`/conversations/${hilo.id}/take`).expect(200);
    await expect(registrarPedido(a.tenant.id, hilo.id, reclamo())).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db().teamTask.count()).toBe(0);
  });
});
