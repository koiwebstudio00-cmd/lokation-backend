import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { sumarMinutosHabiles } from "../src/lib/horario.js";
import { procesarCorreos } from "../src/modules/crm/correos.js";
import { abrirConversacion, derivar, registrarMensajes } from "../src/modules/agent/service.js";
import { createPublicLead } from "../src/modules/crm/service.js";
import { processPushOnce } from "../src/modules/push/worker.js";
import { procesarSeguimientos } from "../src/modules/crm/seguimiento.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";
import { buildTestApp } from "./http-app.js";

describe.runIf(DB_AVAILABLE)("Gestión comercial", () => {
  const db = adminDb;
  const app = buildTestApp();
  async function sesion(email: string) {
    const c = request.agent(app);
    const { body } = await c.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    return {
      get: (url: string) => c.get("/v1" + url),
      put: (url: string) => c.put("/v1" + url).set("x-csrf-token", body.csrf_token),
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
    a = await seedTenantWithUsers("gestion-a");
    b = await seedTenantWithUsers("gestion-b");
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
  const gestion = "/crm/gestion", equipo = "/crm/avisos/equipo", perfil = "/crm/avisos/mios";
  const hoy = new Date().toISOString().slice(0,10);
  const rango = "/analytics/leads?timezone=UTC&from="+hoy+"&to="+hoy;
  const metricas = async (c=admin) => (await c.get(rango).expect(200)).body.comercial;

  it("controla permisos, versiones y calendarios independientes sin reprogramar ciclos", async () => {
    await vendedor.get(gestion).expect(403);
    await vendedor.get(rango).expect(403);
    const {body:{reglas}}=await admin.get(gestion).expect(200);
    expect(reglas).toMatchObject({diasCierres:30,asignacion:{plazo:config.HANDOFF_TIMEOUT_MIN},
      avance:{plazo:24},silencio:{plazo:7},sin_respuesta:{plazo:24}});
    const previo=(await alta()).id;
    await mover(previo,"en_seguimiento",1);
    const antes=await plazos(previo);
    const custom={...reglas,diasCierres:12,avance:{activa:true,desde:480,hasta:1080,dias:[1,2,3,4,5,6,0],plazo:2},
      silencio:{...reglas.silencio,plazo:3}};
    await admin.post(gestion+"/ejemplo").send({...custom,avance:{...custom.avance,dias:[]}}).expect(400);
    const {body:ejemplo}=await admin.post(gestion+"/ejemplo").send(custom).expect(200);
    expect(ejemplo.avance).toEqual(sumarMinutosHabiles(new Date(ejemplo.desde),120,custom.avance).toISOString());
    await admin.put(gestion).send({version:0,reglas:custom}).expect(200);
    await admin.put(gestion).send({version:0,reglas}).expect(409);
    expect((await admin.get(gestion)).body.historial).toMatchObject([{nombre:a.admin.nombre,version:1}]);
    expect((await vendedor.get("/leads/capacidades")).body.diasCierres).toBe(12);
    expect((await otra.get(gestion)).body).toMatchObject({version:0,historial:[],reglas:{diasCierres:30,avisos:false}});
    expect(await plazos(previo)).toEqual(antes);
    const {id}=await alta();
    await mover(id,"en_seguimiento",1);
    const desde=(await actual(id)).etapaDesde;
    const [av,si]=await plazos(id);
    expect(av!.vence).toEqual(sumarMinutosHabiles(desde,120,custom.avance));
    expect(si!.vence.getTime()-desde.getTime()).toBe(3*86400000);
    await admin.put(gestion).send({version:1,reglas:{...custom,avance:{...custom.avance,activa:false}}}).expect(200);
    await admin.put(gestion).send({version:2,reglas}).expect(200);
    expect((await plazos(id))[0]!.estado).toBe("cancelado");
    await procesarSeguimientos(new Date("2099-12-26T15:00Z"));
    expect(await avisos(id)).toHaveLength(0);
    expect((await metricas(otra))).toMatchObject({consultas:0,recuperacion:null,exito:null});
  });

  it("dos inmobiliarias activas generan avisos en turnos diferentes y filtran sus métricas", async () => {
    await db().tenant.update({where:{id:b.tenant.id},data:{
      crmLectura:true,crmEscritura:true,crmAutomatizaciones:true,crmAvisos:true}});
    const reglas=(await otra.get(gestion).expect(200)).body.reglas;
    reglas.avance={activa:true,desde:600,hasta:840,dias:[6],plazo:1};
    reglas.silencio.activa=false;
    await otra.put(gestion).send({version:0,reglas}).expect(200);
    const leadB=await db().lead.create({data:{tenantId:b.tenant.id,assignedTo:b.agente.id,
      nombre:"Consulta B",canal:"manual",mensaje:"Sólo B"}});
    await otra.patch("/leads/"+leadB.id+"/etapa").send({etapa:"en_seguimiento",version:1,
      operacion_id:randomUUID(),motivo:"Contacto realizado"}).expect(200);
    const leadA=await alta();
    await mover(leadA.id,"en_seguimiento",1);
    const turnos=await plazos(leadB.id);
    expect(turnos).toHaveLength(1);
    expect(turnos[0]!.vence).toEqual(sumarMinutosHabiles((await actual(leadB.id)).etapaDesde,60,reglas.avance));
    await procesarSeguimientos(new Date("2099-12-26T15:00Z"));
    expect(await avisos(leadB.id)).toMatchObject([{userId:b.agente.id}]);
    expect(await avisos(leadA.id)).toHaveLength(0);
    await procesarSeguimientos(new Date("2099-12-28T15:00Z"));
    expect(await avisos(leadA.id)).toHaveLength(2);
    expect(await metricas(otra)).toMatchObject({consultas:1,visitas:0,total:0});
    expect((await metricas()).consultas).toBeGreaterThan(1);
  });

  it("separa permisos, preferencias y campana, y revalida al entregar una sola vez", async () => {
    const {body:canales}=await admin.get(equipo).expect(200);
    expect(canales[community]).toBeUndefined();
    const base=canales[a.admin.id];
    const off={...base,nueva:{email:false,push:false}};
    await vendedor.get(equipo).expect(403);
    await vendedor.put(equipo+"/"+a.agente.id).send(base).expect(403);
    await admin.put(equipo+"/"+b.admin.id).send(base).expect(404);
    await admin.put(equipo+"/"+community).send(base).expect(404);
    await admin.put(equipo+"/"+a.agente.id).send(off).expect(200);
    expect((await vendedor.get(perfil).expect(200)).body).toMatchObject({equipo:off,personal:{nueva:{push:true,email:true}}});
    await vendedor.post("/push/dispositivos").send({endpoint:"https://push.example.com/gestion",
      keys:{p256dh:"p256dh-gestion",auth:"auth-gestion"},etiqueta:"Celular"}).expect(201);
    const altaWeb=()=>createPublicLead(a.tenant.slug,{nombre:"Cliente privado",mensaje:"Texto privado",email:"test@example.org"});
    const mails:string[]=[], pushes:string[]=[];
    const enviar=async()=>{
      await Promise.all([1,2].map(()=>procesarCorreos(async m=>{ mails.push(JSON.stringify(m)); return true; })));
      await processPushOnce({now:new Date(Date.now()+60000),enviar:async (_,m)=>{pushes.push(JSON.stringify(m));}});
    };
    await admin.put(equipo+"/"+a.agente.id).send(base).expect(200);
    await altaWeb();
    await vendedor.put(perfil).send(off).expect(200);
    await enviar();
    expect([mails.length,pushes.length]).toEqual([0,0]);
    await vendedor.put(perfil).send(base).expect(200);
    await admin.put(equipo+"/"+a.agente.id).send(off).expect(200);
    await altaWeb();
    await admin.put(equipo+"/"+a.agente.id).send(base).expect(200);
    await altaWeb();
    await enviar();
    await enviar();
    expect([mails.length,pushes.length]).toEqual([1,1]);
    expect(mails[0]).toContain(a.agente.email);
    await db().vendedorAgente.update({where:{userId:a.agente.id},data:{activo:false}});
    await altaWeb();
    await enviar();
    expect(mails).toHaveLength(2);
    expect(mails[1]).toContain(a.admin.email);
    await db().vendedorAgente.update({where:{userId:a.agente.id},data:{activo:true}});
    expect([...mails,...pushes].join()).not.toContain("privado");
    expect(await db().notification.count({where:{userId:a.admin.id,title:"Nueva consulta",
      href:{in:(await db().lead.findMany({where:{tenantId,canal:"web"}})).map(l=>"/consultas/"+l.id)}}})).toBe(4);
  });

  it("el resultado corregido reemplaza al anterior, excluye probador e importaciones",async()=>{
    const antes=await metricas();
    const {id}=await alta();
    await mover(id,"en_seguimiento",1);
    await mover(id,"visita",2);
    const ruta="/leads/"+id+"/close";
    await vendedor.post(ruta).send({resultado:"perdida",motivo:"sin_respuesta",version:3,operacion_id:randomUUID()}).expect(200);
    expect(await metricas()).toMatchObject({total:1,ganadas:0,exito:0});
    await vendedor.post(ruta).send({resultado:"ganada",operacion:"venta",version:4,operacion_id:randomUUID()}).expect(200);
    const legado=await alta();
    await db().leadMovimiento.updateMany({where:{leadId:legado.id},data:{origen:"importacion"}});
    await db().lead.create({data:{tenantId,canal:"web",canalRef:randomUUID(),nombre:"Prueba",mensaje:"Prueba"}});
    expect(await metricas()).toMatchObject({consultas:antes.consultas+1,visitas:1,total:1,ganadas:1,exito:100,
      cierres:[{canal:"manual",vendedor_id:a.agente.id,total:1,ganadas:1}]});
  });

  it("mide dos ciclos resueltos sobre una sola consulta y omite el ciclo abierto",async()=>{
    const {id}=await alta();
    const hilo=await db().conversation.create({data:{tenantId,leadId:id,canal:"whatsapp",
      canalRef:randomUUID(),vendedorId:a.agente.id,estado:"humano"}});
    await mover(id,"en_seguimiento",1);
    await mover(id,"dormida",2);
    await mover(id,"recontacto",3);
    await registrarMensajes(tenantId,hilo.id,[{rol:"lead",contenido:"Me interesa",providerMessageId:randomUUID()}]);
    await mover(id,"dormida",5);
    await mover(id,"recontacto",6);
    expect(await metricas()).toMatchObject({resueltos:1,recuperados:1,recuperacion:100});
    await vendedor.post("/leads/"+id+"/close").send({resultado:"perdida",motivo:"sin_respuesta",
      version:7,operacion_id:randomUUID()}).expect(200);
    expect(await metricas()).toMatchObject({resueltos:2,recuperados:1,recuperacion:50});
  });

  it("aplica el plazo de asignación al derivar, conserva el anterior y evita repetir su correo",async()=>{
    await db().tenant.update({where:{id:tenantId},data:{agentEnabled:true}});
    const {body:{version,reglas}}=await admin.get(gestion).expect(200);
    const asignacion={activa:true,desde:450,hasta:1140,dias:[1,3,5],plazo:37};
    await admin.put(gestion).send({version,reglas:{...reglas,asignacion}}).expect(200);
    const abrir=()=>abrirConversacion(tenantId,{canal:"whatsapp",canalRef:randomUUID()});
    const {conversation}=await abrir();
    const input={motivo:"visita",operationKey:randomUUID()};
    const {handoff}=await derivar(tenantId,conversation.id,input);
    expect(handoff!.vence_at).toEqual(sumarMinutosHabiles(handoff!.asignado_at,37,asignacion));
    await admin.put(gestion).send({version:version+1,reglas:{...reglas,asignacion:{...asignacion,activa:false}}}).expect(200);
    expect((await derivar(tenantId,conversation.id,input)).handoff).toEqual(handoff);
    const mails:string[]=[];
    await procesarCorreos(async m=>{mails.push(m.to);return true;});
    expect(mails).toEqual([a.agente.email]);
    const nuevo=await abrir();
    const segundo=await derivar(tenantId,nuevo.conversation.id,{motivo:"visita"});
    expect(segundo.handoff!.vence_at).toBeNull();
  });
});
