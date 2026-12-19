import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { runWithContext } from "../src/lib/prisma.js";
import { esHorarioLaboral, sumarMinutosHabiles } from "../src/lib/horario.js";
import { registrarMensajes, registrarMensajesEnTx } from "../src/modules/agent/service.js";
import { contactoConfirmado } from "../src/modules/crm/movimientos.js";
import { procesarSeguimientos } from "../src/modules/crm/seguimiento.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";
import { buildTestApp } from "./http-app.js";

describe.runIf(DB_AVAILABLE)("Seguimiento comercial y tareas", () => {
  const db = adminDb;
  const app = buildTestApp();
  async function sesion(email: string) {
    const c = request.agent(app);
    const { body } = await c.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return {
      get: (url: string) => c.get("/v1" + url),
      patch: (url: string) => c.patch("/v1" + url).set("x-csrf-token", body.csrf_token),
      post: (url: string) => c.post("/v1" + url).set("x-csrf-token", body.csrf_token)
    };
  }
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>, b: typeof a;
  let admin: Awaited<ReturnType<typeof sesion>>, vendedor: typeof admin, otra: typeof admin;
  let tenantId: string, community: string;
  const { LABORAL_DIAS, LABORAL_DESDE, LABORAL_HASTA, TZ_OFFSET_HORAS } = config;
  afterAll(() => { Object.assign(config, { LABORAL_DIAS, LABORAL_DESDE, LABORAL_HASTA, TZ_OFFSET_HORAS }); });
  beforeAll(async () => {
    Object.assign(config, { LABORAL_DIAS:"1,2,3,4,5", LABORAL_DESDE:9, LABORAL_HASTA:19, TZ_OFFSET_HORAS:-3 });
    await truncateAll();
    a = await seedTenantWithUsers("plazos-a");
    b = await seedTenantWithUsers("plazos-b");
    tenantId = a.tenant.id;
    community = (await db().user.create({ data: { tenantId, nombre: "Equipo", rol: "community",
      email: "cm@plazos.test", passwordHash: a.agente.passwordHash } })).id;
    await db().tenant.update({ where: { id: tenantId }, data: {
      crmLectura: true, crmEscritura: true, crmAutomatizaciones: true, crmAvisos: true } });
    admin = await sesion(a.admin.email);
    vendedor = await sesion(a.agente.email);
    otra = await sesion(b.admin.email);
  });
  const alta = () => db().lead.create({ data: { tenantId, assignedTo: a.agente.id,
    nombre: "Nombre confidencial", mensaje: "Texto privado", canal: "manual" } });
  const mover = (id: string, etapa: string, version: number) => vendedor.patch("/leads/" + id + "/etapa")
    .send({ etapa, version, operacion_id: randomUUID(), motivo: "Llamada registrada" }).expect(200);
  const actual = (id: string) => db().lead.findUniqueOrThrow({ where: { id } });
  const plazos = (id: string) => db().$queryRaw<{id:string; regla:string; estado:string; vence:Date; intentos:number}[]>`
    SELECT id,regla,estado,vence,intentos FROM crm_plazos WHERE lead_id=${id}::uuid ORDER BY vence`;
  const avisos = (id: string) => db().notification.findMany({ where: { href: "/consultas/" + id, title: "Seguimiento comercial" } });
  const chat = (leadId: string) => db().conversation.create({ data: { tenantId, leadId,
    vendedorId: a.agente.id, canal: "whatsapp", canalRef: randomUUID(), estado: "humano" } });
  const turno = (fecha: Date) => esHorarioLaboral(fecha) ? fecha : sumarMinutosHabiles(fecha, 1);
  async function dormida() {
    const { id } = await alta();
    await mover(id, "en_seguimiento", 1);
    await mover(id, "dormida", 2);
    return id;
  }

  it("dos procesos, fin de semana y dos sugerencias sin mensajes ni cierre", async () => {
    const { id } = await alta();
    await mover(id, "en_seguimiento", 1);
    const [avance, silencio] = await plazos(id);
    expect(avance!.vence).toEqual(sumarMinutosHabiles((await actual(id)).etapaDesde,1440));
    expect(sumarMinutosHabiles(new Date("2026-12-18T21:00Z"),1440)).toEqual(new Date("2026-12-23T15:00Z"));
    await procesarSeguimientos(new Date("2099-12-26T15:00Z")); // sábado
    expect(await avisos(id)).toHaveLength(0);
    for (const fecha of [avance!.vence,silencio!.vence]) {
      await Promise.all([1,2].map(() => procesarSeguimientos(turno(fecha))));
    }
    const avisadas = await avisos(id);
    expect(avisadas).toHaveLength(2);
    expect(avisadas.some(n => n.body.includes("Dormida"))).toBe(true);
    expect(avisadas.every(n => n.userId === a.agente.id && !n.body.includes("privado"))).toBe(true);
    expect((await actual(id)).etapa).toBe("en_seguimiento");
    expect(await db().conversationMessage.count({where:{tenantId}})).toBe(0);
  });

  it("recontacto explícito, vencimiento único y pérdida solamente sugerida", async () => {
    const id = await dormida();
    await mover(id, "recontacto", 3);
    const l = await actual(id);
    expect(l.recontactoVenceAt).toEqual(sumarMinutosHabiles(l.etapaDesde,1440));
    await procesarSeguimientos(turno(l.recontactoVenceAt!));
    await procesarSeguimientos(turno(l.recontactoVenceAt!));
    expect((await avisos(id)).map(x => x.body)).toEqual([expect.stringContaining("Venció el recontacto")]);
    expect((await actual(id)).etapa).toBe("recontacto");
  });

  it("envío confirmado y entrada al límite cancelan el ciclo con un solo aviso de respuesta", async () => {
    const id = await dormida();
    const c = await chat(id);
    expect((await actual(id)).recontactoVenceAt).toBeNull();
    await runWithContext({ rol: "worker", tenantId }, tx => contactoConfirmado(tx,tenantId,id,"aceptado",a.agente.id));
    const limite = (await actual(id)).recontactoVenceAt!;
    expect(limite).toBeInstanceOf(Date);
    const m = { rol: "lead" as const, contenido: "En el límite", providerMessageId: randomUUID() };
    let trabajo: Promise<void> | undefined;
    await runWithContext({ rol: "agent", tenantId }, async tx => {
      await tx.$queryRaw`SELECT id FROM conversations WHERE id=${c.id}::uuid FOR UPDATE`;
      trabajo = procesarSeguimientos(turno(limite));
      await registrarMensajesEnTx(tx, tenantId, c.id, [m], limite);
    });
    await trabajo;
    await registrarMensajes(tenantId, c.id, [m, { ...m, providerMessageId: randomUUID() }]);
    await procesarSeguimientos(turno(limite));
    expect(await actual(id)).toMatchObject({ etapa:"en_seguimiento", recontactoVenceAt:null });
    expect((await avisos(id)).map(n => n.body)).toEqual([expect.stringContaining("Recibiste")]);
    expect((await plazos(id)).find(p => p.regla==="sin_respuesta")?.estado).toBe("cancelado");
  });

  it("respeta Dormida, el responsable del chat y el cierre manual ante entradas tardías", async () => {
    const id = await dormida();
    const c = await chat(id);
    const entrada = () => registrarMensajes(tenantId,c.id,[{rol:"lead", contenido:"Hola",providerMessageId:randomUUID()}]);
    await entrada();
    expect((await actual(id)).etapa).toBe("dormida");
    expect(await db().conversation.findUnique({where:{id:c.id}})).toMatchObject({estado:"humano",vendedorId:a.agente.id});
    await mover(id,"recontacto",3);
    const limite = (await actual(id)).recontactoVenceAt!;
    await vendedor.post("/leads/"+id+"/close").send({ resultado:"perdida",motivo:"sin_respuesta",
      version:4, operacion_id:randomUUID() }).expect(200);
    await entrada();
    await procesarSeguimientos(turno(limite));
    expect(await actual(id)).toMatchObject({ etapa:"perdida",recontactoVenceAt:null });
    expect(await avisos(id)).toHaveLength(0);
  });

  it("cancela al reasignar incluso si regresa al vendedor original y descarta visitas y negociaciones", async () => {
    for (const destino of ["visita","negociacion","reasignar","tarea"]) {
      const {id} = await alta();
      await mover(id,"en_seguimiento",1);
      if (destino==="reasignar") {
        for (const assigned_to of [a.admin.id,a.agente.id])
          await admin.patch("/leads/"+id).send({assigned_to}).expect(200);
      } else if (destino==="tarea") {
        await admin.post("/tasks").send({ title:"Coordinar visita",assignedToId:a.agente.id,leadId:id,dueDate:"2099-12-31" }).expect(201);
      } else await mover(id,destino,2);
      await procesarSeguimientos(turno((await plazos(id))[1]!.vence));
      expect(await avisos(id)).toHaveLength(0);
    }
  });

  it("omite los recordatorios si sigue activa una derivación o un seguimiento de Martina", async () => {
    for (const tipo of ["derivacion", "martina"]) {
      const {id} = await alta();
      const c = await chat(id);
      await mover(id,"en_seguimiento",1);
      if (tipo === "derivacion") {
        await db().handoff.create({ data: { tenantId, conversationId:c.id, vendedorId:a.agente.id,
          motivo:"visita", venceAt: new Date("2099-12-01") } });
      } else {
        await db().conversation.update({ where:{id:c.id}, data:{ estado:"bot", followupStep:1,
          followupDueAt:new Date("2099-12-01") } });
      }
      await procesarSeguimientos(turno((await plazos(id))[1]!.vence));
      expect(await avisos(id)).toHaveLength(0);
      expect((await plazos(id)).every(p=>p.estado==="cancelado")).toBe(true);
    }
  });

  it("limita los reintentos a tres y desactivar avisos invalida los pendientes", async () => {
    const id = await dormida();
    await mover(id,"recontacto",3);
    const p = (await plazos(id)).find(x => x.regla==="sin_respuesta")!;
    // Colisión intencional de la notificación para probar el rollback y el backoff.
    await db().notification.create({data:{id:p.id,tenantId,userId:a.agente.id,title:"Prueba",body:"Prueba",href:"/"}});
    const inicio = turno(p.vence);
    for (const minutos of [0,1,5,15,40]) await procesarSeguimientos(sumarMinutosHabiles(inicio,minutos));
    expect((await plazos(id)).find(x => x.id===p.id)).toMatchObject({estado:"error",intentos:3});
    expect(await avisos(id)).toHaveLength(0);
    const otro = await alta();
    await mover(otro.id,"en_seguimiento",1);
    await db().tenant.update({where:{id:tenantId},data:{crmAvisos:false}});
    const apagada = await alta();
    await mover(apagada.id,"en_seguimiento",1);
    await db().tenant.update({where:{id:tenantId},data:{crmAvisos:true}});
    expect((await plazos(otro.id)).every(p=>p.estado==="cancelado")).toBe(true);
    expect(await plazos(apagada.id)).toHaveLength(0);
  });

  it("no dispara acciones por acuses previos ni por un cambio de responsable", async () => {
    const id = await dormida();
    const emitida = (actor:string, fecha:Date) => runWithContext({rol:"worker",tenantId},
      tx=>contactoConfirmado(tx,tenantId,id,randomUUID(),actor,fecha));
    await emitida(a.agente.id,new Date("2020-12-01"));
    await emitida(a.admin.id,new Date());
    expect(await actual(id)).toMatchObject({etapa:"dormida",recontactoVenceAt:null});
    expect((await plazos(id)).filter(p=>p.estado==="pendiente")).toHaveLength(0);
  });

  it("vincula sólo usuarios autorizados, protege el filtro y permite completar sin confirmar la visita", async () => {
    const {id} = await alta();
    const data = {leadId:id, title:"Coordinar visita",assignedToId:a.agente.id,dueDate:"2027-04-02"};
    await vendedor.post("/tasks").send(data).expect(403);
    await otra.post("/tasks").send({...data,assignedToId:b.admin.id}).expect(400);
    await admin.post("/tasks").send({...data,assignedToId:community}).expect(400);
    await admin.post("/tasks").send({...data,description:"Texto privado"}).expect(400);
    const {body:{task}} = await admin.post("/tasks").send(data).expect(201);
    expect(task.dueDate.slice(0,10)).toBe(data.dueDate);
    const ruta="/tasks/"+task.id;
    await admin.patch(ruta).send({assignedToId:community}).expect(400);
    await vendedor.patch(ruta).send({leadId:null}).expect(400);
    await vendedor.patch(ruta).send({status:"completada"}).expect(200);
    expect((await actual(id)).etapa).toBe("para_contactar");
    await admin.patch("/leads/"+id).send({assigned_to:a.admin.id}).expect(200);
    expect((await vendedor.get("/tasks?leadId="+id).expect(200)).body.meta.total).toBe(0);
    expect((await vendedor.patch(ruta).send({status:"pendiente"}).expect(200)).body.task.consulta).toBeNull();
    for (const u of [a.agente,b.admin]) expect(await runWithContext({rol:u.rol,userId:u.id,tenantId:u.tenantId!},
      tx=>tx.tareaConsulta.count({where:{taskId:task.id}}))).toBe(0);
    await admin.patch(ruta).send({leadId:null,assignedToId:community}).expect(200);
  });

  it("retira el push comercial pendiente del vendedor anterior al reasignar", async () => {
    const {id} = await alta();
    await vendedor.post("/push/dispositivos").send({
      endpoint:"https://push.example.com/send/seguimiento", keys:{ p256dh:"publica", auth:"prueba" }, etiqueta:"Prueba"
    }).expect(201);
    await mover(id,"en_seguimiento",1);
    const [avance] = await plazos(id);
    await procesarSeguimientos(turno(avance!.vence));
    const aviso = () => db().pushSaliente.findFirstOrThrow({where:{tenantId,notificationId:avance!.id}});
    expect(await aviso()).toMatchObject({estado:"pendiente",userId:a.agente.id});
    await admin.patch("/leads/"+id).send({assigned_to:a.admin.id}).expect(200);
    expect(await aviso()).toMatchObject({estado:"fallido",intentos:0});
  });
});
