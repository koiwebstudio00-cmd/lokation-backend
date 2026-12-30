import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { io } from "socket.io-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { revisarInventario } from "../src/modules/agent/busquedas.js";
import { enviarNovedades } from "../src/modules/agent/oportunidades.worker.js";
import { conciliarEnvio } from "../src/modules/agent/conciliacion.js";
import { derivar, setDisponibilidad } from "../src/modules/agent/service.js";
import { dispatchAgentMessage } from "../src/modules/agent/dispatch.service.js";
import { config } from "../src/config.js";
import { processHandoffsOnce } from "../src/modules/agent/handoff.worker.js";
import { conectarBandeja } from "../src/modules/bandeja/realtime.js";
import { despacharRespuesta } from "../src/modules/agent/respuestas-vendedor.js";
import { ingresarPendientes, processChannelEventsOnce } from "../src/modules/integrations/zernioWebhook.worker.js";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Bandeja privada de vendedores", () => {
  const app = buildTestApp();
  conectarBandeja(app);
  const db = adminDb;
  let equipo: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let otro: typeof equipo;
  let par: { id: string; email: string };
  let cuenta: string, hilo: string, lead: string, asignacion: string;
  const thread = "hilo-prueba", account = "cuenta-prueba";
  const ruta = () => `/v1/conversations/${hilo}/messages`;

  async function sesion(email: string) {
    const browser = request.agent(app);
    const login = await browser.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return { browser, post: (path: string) => browser.post(path).set("x-csrf-token", login.body.csrf_token) };
  }
  async function evento(event: string, id: string, texto?: string) {
    return db().channelWebhookEvent.create({ data: { evento: event, zernioEventId: randomUUID(),
      payload: { event, account: { id: account, platform: "whatsapp" }, message: { id, text: texto ?? "",
        conversationId: thread, sender: { id: "5493800000000" } } } } });
  }
  beforeEach(async () => {
    await truncateAll();
    [equipo, otro] = await Promise.all([seedTenantWithUsers("bandeja"), seedTenantWithUsers("otra")]);
    par = await db().user.create({ data: { tenantId: equipo.tenant.id, rol: "agente", email: "par@example.test",
      nombre: "Par", passwordHash: equipo.agente.passwordHash } });
    cuenta = (await db().channelAccount.create({ data: { tenantId: equipo.tenant.id,
      canal: "whatsapp", zernioProfileId: "perfil", zernioAccountId: account, conectadaPor: equipo.admin.id } })).id;
    await evento("message.received", "entrada-1", "Quiero información");
    await ingresarPendientes();
    const c = await db().conversation.findFirstOrThrow({ where: { channelAccountId: cuenta } });
    hilo = c.id; lead = c.leadId;
    await db().lead.update({ where: { id: lead }, data: { assignedTo: equipo.agente.id } });
    await db().conversation.update({ where: { id: hilo }, data: { estado: "esperando_humano", vendedorId: equipo.agente.id } });
    asignacion = (await db().handoff.create({ data: { tenantId: equipo.tenant.id, conversationId: hilo,
      vendedorId: equipo.agente.id, motivo: "visita", venceAt: new Date(Date.now() + 900000) } })).id;
  });

  it("muestra solo el resumen comercial de TikTok y bloquea la salida aun con una cuenta asociada", async () => {
    await db().lead.update({ where: { id: lead }, data: { canal: "tiktok" } });
    await db().conversation.update({ where: { id: hilo }, data: { canal: "tiktok",
      resumen: { estado_conversacion: "Pidió el plano", detalles_importantes: ["Patio"], privado: "No exponer" }
    } });
    const usuario = await sesion(equipo.agente.email);
    const url = "/v1/leads/" + lead + "/hilo";
    const { body } = await usuario.browser.get(url).expect(200);
    expect(body.conversacion).toMatchObject({ canal: "tiktok", canal_conectado: false, salida_activa: false,
      resumen: { estado: "Pidió el plano", detalles: ["Patio"] } });
    expect(JSON.stringify(body)).not.toContain("No exponer");
    await usuario.post(ruta()).send({ asignacion_id: asignacion, operacion_id: randomUUID(), contenido: "Respuesta" }).expect(409);
    for (const u of [par, otro.admin]) await (await sesion(u.email)).browser.get(url).expect(404);
  });

  it("pagina actividad sin mezclar chats, sin tomar ni enviar notas y sin IA", async () => {
    const usuario = await sesion(equipo.agente.email);
    const url = "/v1/leads/" + lead + "/hilo";
    const tenantId = equipo.tenant.id;
    const oculto = await db().conversation.create({ data: { tenantId, leadId: lead, canal: "instagram",
      canalRef: "otro-chat", vendedorId: par.id, updatedAt: new Date(0) } });
    await db().conversationMessage.create({ data: { tenantId, conversationId: oculto.id, rol: "lead", contenido: "Otro chat" } });
    const fecha = new Date();
    await db().conversationMessage.createMany({ data: Array.from({ length: 5 }, (_, i) => ({
      tenantId, conversationId: hilo, rol: "lead" as const, contenido: "M" + i, createdAt: fecha
    })) });
    await db().martinaAvance.create({ data: { tenantId, conversationId: hilo, actorId: equipo.agente.id,
      id: randomUUID(), etapa: "visita_agendada", nota: "Sábado" } });
    await usuario.post("/v1/leads/" + lead + "/notes").send({ nota: "Privada" }).expect(201);
    const filas: { id: string; fecha: string; datos: { tipo: string; contenido: string } }[] = [];
    let cursor: string | null = null;
    do {
      const { body: pagina } = await usuario.browser.get(url).query({ limit: 2, ...(cursor && { cursor }) }).expect(200);
      expect(pagina.conversacion).toMatchObject({ id: hilo, asignacion_id: asignacion, salida_activa: true });
      filas.unshift(...pagina.data);
      cursor = pagina.siguiente;
      expect(filas.length).toBeLessThan(15);
    } while (cursor);
    expect(filas.map(f => f.fecha)).toEqual(filas.map(f => f.fecha).sort());
    expect(filas.filter(f => f.datos.tipo === "mensaje").map(f => f.datos.contenido))
      .toEqual(["Quiero información", "M0", "M1", "M2", "M3", "M4"]);
    expect(filas.map(f => f.datos.tipo)).toEqual(expect.arrayContaining(["nota", "avance", "pase"]));
    expect(new Set(filas.map(f => f.id)).size).toEqual(filas.length);
    expect((await db().lead.findUniqueOrThrow({ where: { id: lead } })).tomadoAt).toBeNull();
    expect(await db().conversationMessage.count({ where: { contenido: "Privada" } })).toBe(0);
    await usuario.browser.get(url + "?cursor=mal").expect(400);
    for (const u of [par, otro.admin]) await (await sesion(u.email)).browser.get(url).expect(404);
    await db().channelAccount.update({ where: { id: cuenta }, data: { estado: "desconectada" } });
    expect((await usuario.browser.get(url).expect(200)).body.conversacion.salida_activa).toBe(false);
    await usuario.post(ruta()).send({ asignacion_id: asignacion, contenido: "Prueba", operacion_id: randomUUID() }).expect(409);
  });

  it("no inicia recontacto al encolar, lo inicia al aceptar y lo cancela al responder por el canal", async () => {
    const tenantId = equipo.tenant.id;
    const usuario = await sesion(equipo.agente.email);
    const actual = () => db().lead.findUniqueOrThrow({where:{id:lead}});
    const enviar = () => usuario.post(ruta()).send({contenido:"¿Coordinamos?",operacion_id:randomUUID(),
      asignacion_id:asignacion}).expect(202);
    const salida = vi.fn(async () => ({id:randomUUID()}));
    await enviar();
    await despacharRespuesta(salida);
    expect((await actual()).etapa).toBe("en_seguimiento");
    await db().lead.update({where:{id:lead},data:{etapa:"dormida"}});
    await enviar();
    expect(await actual()).toMatchObject({etapa:"dormida",recontactoVenceAt:null});
    await despacharRespuesta(salida);
    expect(await actual()).toMatchObject({etapa:"recontacto",recontactoVenceAt:expect.any(Date)});
    await evento("message.received","vuelve","Sí, el lunes");
    await ingresarPendientes();
    expect(await actual()).toMatchObject({etapa:"en_seguimiento",recontactoVenceAt:null});
    const pendientes = () => db().$queryRaw`SELECT regla FROM crm_plazos WHERE lead_id=${lead}::uuid AND estado='pendiente'`;
    expect(await pendientes()).toEqual([{regla:"respuesta"}]);
    await enviar();
    await despacharRespuesta(salida);
    await evento("message.received","vuelve-otra-vez","Gracias");
    await ingresarPendientes();
    expect(await pendientes()).toEqual([{regla:"respuesta"}]);
    const historial=await db().leadMovimiento.count({where:{leadId:lead}});
    await db().tenant.update({where:{id:tenantId},data:{crmAutomatizaciones:false,crmAvisos:false}});
    expect(await pendientes()).toEqual([]);
    expect(await db().leadMovimiento.count({where:{leadId:lead}})).toBe(historial);
    expect(await db().conversationMessage.count({where:{conversationId:hilo,estadoEnvio:"aceptado"}})).toBe(3);
    expect(salida).toHaveBeenCalledTimes(3);
  });

  it("registra con Martina pausada, toma al responder y conserva la autoría y los acuses", async () => {
    const usuarios = await Promise.all([equipo.agente, par, otro.agente, equipo.admin].map(u => sesion(u.email)));
    const [titular, vecino, externo, admin] = usuarios;
    const operacion = { contenido: "Coordinamos por acá", operacion_id: randomUUID(), asignacion_id: asignacion };
    for (const ajeno of [vecino!, externo!]) {
      await ajeno.browser.get(ruta()).expect(404);
      await ajeno.post(ruta()).send(operacion).expect(404);
    }
    await admin!.post(ruta()).send(operacion).expect(404);
    await titular!.post(ruta()).send({ ...operacion, asignacion_id: randomUUID() }).expect(409);
    await evento("message.received", "entrada-2", "Prefiero una casa");
    await evento("message.received", "entrada-2", "Prefiero una casa");
    await ingresarPendientes();
    expect((await titular!.browser.get(ruta()).expect(200)).body.data.map((m: { contenido: string }) => m.contenido))
      .toEqual(["Quiero información", "Prefiero una casa"]);
    const inmueble = await db().property.create({ data: { tenantId: equipo.tenant.id, userId: par.id, titulo: "Casa de prueba",
      tipo: "casa", operacion: "venta", moneda: "USD", precio: 80000 } });
    await db().lead.update({ where: { id: lead }, data: { propertyId: inmueble.id } });
    await vecino!.browser.get(`/v1/leads/${lead}`).expect(404);
    await vecino!.browser.get(ruta()).expect(404);
    const respuestas = await Promise.all([0,1].map(() => titular!.post(ruta()).send(operacion).expect(202)));
    expect(respuestas[0]!.body.id).toBe(respuestas[1]!.body.id);
    expect(await db().handoff.findUniqueOrThrow({ where: { id: asignacion } })).toMatchObject({ resultado: "tomado" });
    expect(await db().lead.findUniqueOrThrow({ where: { id: lead } })).toMatchObject({ tomadoPor: equipo.agente.id, etapa: "para_contactar" });
    await admin!.post(`/v1/conversations/${hilo}/release`).expect(409);
    const send = vi.fn(async () => ({ id: "salida-1" }));
    expect(await despacharRespuesta(send)).toBe(true);
    expect(await despacharRespuesta(send)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await db().lead.findUniqueOrThrow({ where: { id: lead } })).toMatchObject({ etapa: "en_seguimiento" });
    expect(await db().leadStatusHistory.count({ where: { leadId: lead, toState: "en_contacto" } })).toBe(1);
    expect(send).toHaveBeenCalledWith({ accountId: account, providerConversationId: thread,
      content: operacion.contenido, idempotencyKey: operacion.operacion_id });
    for (const tipo of ["message.read","message.delivered"]) {
      await evento(tipo, "salida-1");
      await processChannelEventsOnce({ bufferMs: 0 });
    }
    expect((await titular!.browser.get(ruta()).expect(200)).body.data.at(-1)).toMatchObject({
      estado_envio: "leido", autor_panel_id: equipo.agente.id, contenido: operacion.contenido });
    await titular!.post(ruta()).send({ ...operacion, operacion_id: randomUUID() }).expect(202);
    await titular!.post(`/v1/leads/${lead}/close`).send({ resultado: "ganada", operacion: "venta" }).expect(200);
    await titular!.post(ruta()).send({ ...operacion, operacion_id: randomUUID() }).expect(409);
    const ambiguo = vi.fn(async () => { throw new Error("timeout"); });
    await despacharRespuesta(ambiguo);
    expect(ambiguo).toHaveBeenCalledTimes(1);
    expect(await despacharRespuesta(ambiguo)).toBe(false);
    expect((await titular!.browser.get(ruta()).expect(200)).body.data.at(-1).estado_envio).toBe("incierto");
  });

  it("avisa a ambos vendedores al cambiar de dueño y reconcilia al reconectar con otro ticket", async () => {
    const base = "http://127.0.0.1:" + (app.address() as AddressInfo).port;
    const [primero, segundo] = await Promise.all([sesion(equipo.agente.email), sesion(par.email)]);
    const ticket = async (usuario: typeof primero) => (await usuario.post("/v1/conversations/realtime-ticket").expect(200)).body.ticket;
    const abrir = (valor: string) => io(base, { path: "/bandeja/socket.io", transports: ["websocket"], extraHeaders: {
      Origin: new URL(config.FRONT_URL).origin }, auth: { ticket: valor }, reconnection: false, forceNew: true });
    const anterior = await ticket(primero);
    const a = abrir(anterior), b = abrir(await ticket(segundo));
    const verA = vi.fn(), verB = vi.fn();
    a.on("bandeja.actualizada", verA); b.on("bandeja.actualizada", verB);
    try {
      await vi.waitFor(() => { expect(verA).toHaveBeenCalled(); expect(verB).toHaveBeenCalled(); }, { timeout: 3500 });
      const replay = abrir(anterior);
      try { await new Promise<void>(resolve => replay.once("connect_error", () => resolve())); }
      finally { replay.close(); }
      verA.mockClear(); verB.mockClear();
      await db().conversationMessage.create({ data: { tenantId: equipo.tenant.id, conversationId: hilo, contenido: "Nueva consulta", rol: "lead" } });
      await vi.waitFor(() => expect(verA).toHaveBeenCalled(), { timeout: 3000 });
      expect(verB).not.toHaveBeenCalled();
      expect(Object.keys(verA.mock.calls[0]![0])).toEqual(["version"]);
      verA.mockClear();
      await db().handoff.update({ where: { id: asignacion }, data: {
        asignadoAt: new Date(Date.now() - 20 * 60000), venceAt: new Date(Date.now() - 60000)
      } });
      await processHandoffsOnce([equipo.tenant.id]);
      expect((await db().handoff.findUniqueOrThrow({ where: { id: asignacion } })).resultado).toBe("timeout_reasignado");
      await vi.waitFor(() => { expect(verA).toHaveBeenCalled(); expect(verB).toHaveBeenCalled(); }, { timeout: 3000 });
      await primero.browser.get(ruta()).expect(404);
      await primero.post(ruta()).send({ contenido: "Borrador viejo", operacion_id: randomUUID(), asignacion_id: asignacion }).expect(404);
      b.close();
      await evento("message.received", "entrada-3", "Sigo interesado");
      await ingresarPendientes();
      const reconectado = abrir(await ticket(segundo));
      try {
        await new Promise(resolve => reconectado.once("bandeja.actualizada", resolve));
        expect((await segundo.browser.get(ruta()).expect(200)).body.data.at(-1).contenido).toBe("Sigo interesado");
      } finally { reconectado.close(); }
    } finally { a.close(); b.close(); }
  }, 15000);
  it("cruza inventario con búsquedas privadas y respeta baja, disponibilidad y envíos anteriores", async () => {
    const ruta = `/v1/leads/${lead}/busquedas`;
    const titular = await sesion(equipo.agente.email);
    const externo = await sesion(otro.admin.email);
    await db().tenant.update({where:{id:equipo.tenant.id},data:{configSitio:{url_publica:"https://demo.example"}}});
    const buscar = {nombre:"Familia", criterios:{operacion:"comprar",moneda:"USD",presupuesto_max:95000,requisitos:["patio"]}};
    await titular.post(ruta).send(buscar).expect(201);
    await externo.browser.get(ruta).expect(404);
    await externo.post(ruta).send(buscar).expect(404);
    const casa = {tenantId:equipo.tenant.id,userId:equipo.agente.id,operacion:"venta" as const,tipo:"casa" as const,
      precio:94000,moneda:"USD" as const,titulo:"Casa con patio",comodidades:["Patio"]};
    const si=await db().property.create({data:casa});
    await db().property.create({data:{...casa,titulo:"Sin patio",comodidades:[]}});
    await db().property.create({data:{...casa,titulo:"Privada",estado:"privado"}});
    await db().property.create({data:{...casa,titulo:"Otra inmobiliaria",tenantId:otro.tenant.id,userId:otro.agente.id}});
    await Promise.all([revisarInventario(),revisarInventario()]);
    const leer=async()=>(await titular.browser.get(ruta).expect(200)).body;
    const [oferta]=(await leer()).oportunidades;
    expect((await leer()).oportunidades).toHaveLength(1);
    expect(oferta.titulo).toBe(si.titulo);
    const enviar=()=>titular.post(ruta+"/ofertas/"+oferta.id+"/enviar").send({});
    await enviar().expect(403);
    const permiso=async(texto:string)=>{await evento("message.received",randomUUID(),texto);await ingresarPendientes();};
    await permiso("AVISARME");
    await enviar().expect(202);
    await permiso("BAJA");
    const transporte=vi.fn(async()=>({id:"w-a"}));
    await despacharRespuesta(transporte);
    expect(transporte).not.toHaveBeenCalled();
    await db().property.update({where:{id:si.id},data:{estado:"vendida"}});
    expect((await leer()).oportunidades).toHaveLength(0);
    await permiso("AVISARME");
    await db().property.create({data:{...casa,titulo:"Nueva casa"}});
    await revisarInventario();
    const nueva=(await leer()).oportunidades[0];
    await titular.post(ruta+"/ofertas/"+nueva.id+"/enviar").expect(202);
    await despacharRespuesta(transporte);
    expect(transporte).toHaveBeenCalledTimes(1);
    expect(await db().leadPropiedadCompartida.count({where:{leadId:lead}})).toBe(1);
    expect((await leer()).oportunidades).toHaveLength(0);
    const hito={id:randomUUID(),oportunidad_id:nueva.id,etapa:"visita_realizada",nota:"Visita de prueba"};
    await titular.post(ruta+"/avances").send(hito).expect(201);
    await titular.post(ruta+"/avances").send(hito).expect(201);
    await titular.post(ruta+"/avances").send({...hito,etapa:"reserva"}).expect(409);
    expect((await leer()).avances).toHaveLength(1);
    await permiso("Me gustó la casa");
    const dia=new Date().toISOString().slice(0,10);
    const desde=new Date(Date.now()-48*3600000).toISOString().slice(0,10);
    const admin=await sesion(equipo.admin.email);
    const embudo=await admin.browser.get("/v1/analytics/sofia?from="+desde+"&to="+dia).expect(200);
    expect(embudo.body.reactivacion).toEqual(expect.arrayContaining([expect.objectContaining({titulo:"Nueva casa",enviadas:1,visitas:1,respondidas:1})]));
  });

  it("concilia el envío humano incierto solo con evidencia única en el mismo hilo",async()=>{
    const titular=await sesion(equipo.agente.email);
    const contenido="Verifico la visita del jueves";
    const r=await titular.post(ruta()).send({contenido,operacion_id:randomUUID(),asignacion_id:asignacion}).expect(202);
    await despacharRespuesta(async()=>{throw new Error("Se cortó la confirmación");});
    const m=await db().conversationMessage.findUniqueOrThrow({where:{id:BigInt(r.body.id)}});
    const remoto={id:"wa-verificado",accountId:account,conversationId:thread,direction:"outgoing",message:contenido,createdAt:m.envioIniciadoAt!.toISOString()};
    const o={tenant:equipo.tenant.id,chat:hilo,intento:r.body.id,confirmar:remoto.id};
    await expect(conciliarEnvio(o,async()=>[{...remoto,accountId:"otra-cuenta"}])).rejects.toThrow("inequívoca");
    await expect(conciliarEnvio(o,async()=>[remoto,{...remoto,id:"ambiguo"}])).rejects.toThrow("inequívoca");
    expect(await conciliarEnvio(o,async()=>[remoto])).toMatchObject({confirmado:true});
    expect(await db().conversationMessage.findUnique({where:{id:m.id}})).toMatchObject({estadoEnvio:"aceptado",autorPanelId:equipo.agente.id,providerMessageId:remoto.id});
  });

  it("recupera una derivación nacida sin vendedor y la asigna una sola vez",async()=>{
    const tenant=equipo.tenant.id;
    await db().tenant.update({where:{id:tenant},data:{martinaHabilitada:true,agentEnabled:true}});
    await db().handoff.deleteMany({where:{conversationId:hilo}});
    await db().lead.update({where:{id:lead},data:{assignedTo:null}});
    await db().conversation.update({where:{id:hilo},data:{estado:"bot",vendedorId:null}});
    for(const id of [equipo.agente.id,par.id]) await setDisponibilidad(tenant,id,false);
    const orden={motivo:"visita",operationKey:"handoff:"+"a".repeat(64)};
    for(let i=0;i<2;i++) expect(await derivar(tenant,hilo,orden)).toMatchObject({handoff:null,en_espera:true});
    const vecino=await sesion(par.email);
    await vecino.browser.get(ruta()).expect(404);
    await setDisponibilidad(tenant,equipo.agente.id,true);
    await Promise.all([processHandoffsOnce([tenant]),processHandoffsOnce([tenant])]);
    expect(await db().handoff.count({where:{conversationId:hilo}})).toBe(1);
    expect((await db().lead.findUniqueOrThrow({where:{id:lead}})).assignedTo).toBe(equipo.agente.id);
  });

  it("Martina envía una novedad autorizada una sola vez y usa plantilla fuera de ventana", async()=>{
    const titular=await sesion(equipo.agente.email), tenantId=equipo.tenant.id;
    await titular.post(`/v1/leads/${lead}/busquedas`).send({nombre:"Vivienda",criterios:{operacion:"comprar",tipo_propiedad:["casa"]}}).expect(201);
    await db().tenant.update({where:{id:tenantId},data:{martinaHabilitada:true,agentEnabled:true,configSitio:{url_publica:"https://demo.example"}}});
    const cuenta=(await db().conversation.findUniqueOrThrow({where:{id:hilo}})).channelAccountId!;
    const plantilla=await db().whatsappTemplate.create({data:{tenantId,channelAccountId:cuenta,name:"propiedad_nueva",language:"es_AR",category:"MARKETING",status:"APPROVED",
      components:[{type:"BODY",text:"Entró {{1}}, que coincide con tu búsqueda. Mirala en {{2}} y contanos."}],variables:["propiedad","enlace"]}});
    await db().tenant.update({where:{id:tenantId},data:{noveltyTemplateId:plantilla.id, limites:{seguimientos:1, seguimientos_plantilla:0}}});
    await db().conversation.update({where:{id:hilo},data:{estado:"bot",vendedorId:null}});
    await evento("message.received","alta","AVISARME"); await ingresarPendientes();
    await db().conversation.update({where:{id:hilo},data:{lastLeadMessageAt:new Date(Date.now()-25*3600000)}});
    await db().property.create({data:{tenantId,userId:equipo.agente.id,operacion:"venta",tipo:"casa",precio:93000,titulo:"Nueva casa"}});
    await revisarInventario();
    const send=vi.fn(async()=>({id:"template-1"}));
    const emitir=(input:Parameters<typeof dispatchAgentMessage>[0])=>dispatchAgentMessage(input,send);
    await enviarNovedades(tenantId,emitir);
    await enviarNovedades(tenantId,emitir);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({template:{elements:[expect.objectContaining({name:"propiedad_nueva"})]}}));
    await db().channelWebhookEvent.updateMany({where:{evento:"message.received"},data:{estado:"procesado"}});
    const intento = await db().outboundMessageAttempt.findFirstOrThrow({ where: { tenantId, providerMessageId: "template-1" } });
    expect(intento.content).toMatch(/^Entró Nueva casa,/);
    expect(await db().martinaReserva.findUnique({ where: { intentoId: intento.id } }))
      .toMatchObject({ estado: "consumida", concepto: "seguimiento", plantillaId: plantilla.id, paso: null });
    await evento("message.read","template-1");
    await processChannelEventsOnce({bufferMs:0});
    expect(await db().conversationMessage.findFirst({where:{conversationId:hilo,rol:"agente_ia",providerMessageId:"template-1"}})).toMatchObject({estadoEnvio:"leido",tipo:"plantilla",contenido:expect.stringMatching(/^Entró Nueva casa, .*https:\/\/demo\.example\/propiedades\/.* y contanos\.$/)});
  });

});
