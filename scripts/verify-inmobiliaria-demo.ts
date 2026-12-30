import { webListings,webPhotos } from "../prisma/demo-inmobiliaria/web-listings.js";
import sharp from "sharp";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Prisma } from "@prisma/client";
import request from "supertest";
import { once } from "node:events";
import { createServer } from "node:http";
import { buildApp } from "../src/app.js";
import { config } from "../src/config.js";
import { ACCESS_COOKIE } from "../src/lib/cookies.js";
import { getPrisma, runWithContext } from "../src/lib/prisma.js";
import { signAccessToken } from "../src/lib/tokens.js";
import { faltantes } from "../src/modules/properties/completitud.js";
import { channels, contacts, documents, id, listings, parties, relative, staffId, states,
  taskStates, team, tenantId } from "../prisma/demo-inmobiliaria/fixtures.js";
import { digest, readAssets } from "../prisma/demo-inmobiliaria/media.js";
import { casosCRM, totalesCRM } from "../prisma/demo-inmobiliaria/crm.js";
import { localOwner } from "../prisma/demo-inmobiliaria/local.js";

const db = localOwner();
// Usar un solo servidor local para todas las verificaciones de esta ejecución.
// Evita reciclar puertos entre las consultas HTTP sucesivas de Supertest.
const app = createServer(buildApp());
async function session(userId: string) {
  const user = await db.user.findUniqueOrThrow({where:{id:userId},include:{tenant:true}});
  assert(user.tenant && user.estado === "activo" && !user.deletedAt);
  const token = await signAccessToken({ userId, tenantId: user.tenant.id, rol: user.rol,
    authVersion: user.tenant.authVersion, userAuthVersion: user.authVersion });
  return (path: string) => request(app).get("/v1" + path).set("Cookie", ACCESS_COOKIE + "=" + token);
}

async function mediaFiles(root: string, dir = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root,dir), { withFileTypes:true })) {
    const path = join(dir,entry.name);
    if (entry.isDirectory()) files.push(...await mediaFiles(root,path));
    else files.push(path);
  }
  return files.sort();
}

// Huella reproducible para comparar dos ejecuciones. Incluye credenciales hasheadas,
// fechas, claves, historial de triggers y avisos a operadores (tenant_id NULL).
const web = process.argv.includes("--web");
const usada = process.argv.includes("--usada");
async function fingerprint(documentos: number, fotos:number) {
  const sums: string[] = [];
  const tables = ["tenants","users","properties","property_datos_internos","property_images","rental_people",
    "fic_profiles","rental_contracts","rental_activity","leads","lead_notes","lead_status_history","lead_movimientos","lead_reasignaciones","team_tasks","tareas_consultas","crm_plazos","crm_canales","crm_politicas","crm_auditoria","crm_correos","conversations","conversation_messages","handoffs","martina_busquedas",
    "lead_ficha_ediciones","lead_ficha_cambios","martina_evidencias_busqueda","lead_propiedades_compartidas",
    "lead_propiedad_reacciones","martina_oportunidades","martina_avances","martina_revisiones",
    "vault_folders","rental_documents","vault_activity","feedback_items","feedback_actividad","notifications","push_salientes","outbound_message_attempts","webhook_endpoints"];
  if (web) tables.push("site_revisions","site_publications");
  for (const name of tables) {
    let scope = Prisma.sql`tenant_id = ${tenantId}::uuid`;
    if (name === "tenants") scope = Prisma.sql`id = ${tenantId}::uuid`;
    if (name === "notifications") scope = Prisma.sql`(${scope} OR href IN
      (SELECT '/sugerencias/' || id::text FROM feedback_items WHERE tenant_id=${tenantId}::uuid))`;
    const [row] = await db.$queryRaw<{ hash: string }[]>`SELECT md5(coalesce(string_agg(to_jsonb(r)::text, E'\n' ORDER BY to_jsonb(r)::text), '')) AS hash
      FROM ${Prisma.raw(name)} r WHERE ${scope}`;
    sums.push(name + ":" + row!.hash);
  }
  for (const [prefix, count] of [[tenantId,fotos], [join("private",tenantId),documentos]] as const) {
    const root = join(config.LOCAL_STORAGE_DIR,prefix);
    const files = await mediaFiles(root);
    assert.equal(files.length, count, "Objetos físicos en " + prefix);
    for (const file of files) sums.push(prefix + "/" + file + ":" + digest(await readFile(join(root,file))));
  }
  return digest(Buffer.from(sums.join("\n")));
}

try {
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const assets = await readAssets();
  const tenant = await db.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  const base = tenant.createdAt;
  const expanded = web || !!(await db.property.count({where:{tenantId,id:{in:webListings.map(([code])=>id(code))}}}));
  const extras = expanded ? webPhotos(assets) : [];
  const allPhotos = [...assets.filter(a=>!a.private),...extras];
  const where = { tenantId };
  assert.equal(tenant.agentEnabled || tenant.followupEnabled,false);
  const [runtime] = await getPrisma().$queryRaw<{safe:boolean}[]>`SELECT NOT rolsuper AND NOT rolbypassrls AS safe FROM pg_roles WHERE rolname=current_user`;
  assert(runtime?.safe, "La verificación requiere el rol runtime con RLS.");
  const adminGet = await session(staffId("direccion"));
  if (web) {
    const { body: editor } = await adminGet("/tenants/current/site").expect(200);
    assert(editor.version > 0 && editor.config.esquema === 1);
    if (!usada) {
      const { inicio } = editor.config;
      assert.deepEqual(inicio.map((s:{clave:string})=>s.clave),["portada","destacadas","nosotros","servicios","tasaciones","contacto"]);
      assert(inicio.every((s:{visible:boolean})=>s.visible));
      for (const [src,code] of [[editor.config.imagen_portada_url,"p05"],[inicio[0].imagen_movil_url,"p06"]]) {
        const photo = assets.find(a=>a.file===code+".webp");
        assert(photo && src === config.LOCAL_STORAGE_URL+"/"+photo.key);
      }
      assert(inicio[2].imagen_url.endsWith("/demo/equipo-mirador.svg") && inicio[2].equipo && inicio[2].matricula);
      assert.equal(inicio[3].items.length,3);
      assert(inicio[5].horarios && inicio[5].sucursales.length===2);
    }
    const path = "/v1/public/sites/" + tenant.slug;
    const status = tenant.sitePublished ? 200 : 404;
    const published = await request(app).get(path).expect(status);
    if (tenant.sitePublished && !usada) assert.deepEqual(published.body.site.inicio,editor.config.inicio);
    const result = await request(app).get(path + "/properties").expect(status);
    if (tenant.sitePublished) {
      const visible = listings.slice(3).map(p=>tenant.slug+"-"+p.code.toLowerCase());
      const extra=await db.property.findMany({where:{tenantId,id:{in:webListings.map(([code])=>id(code))}}});
      visible.push(...extra.map(p=>p.webLocation && p.webLocation!=="exacta"?"ref-"+p.webRef:p.slug));
      for(const item of extra.filter(p=>p.webLocation==="oculta"||p.webLocation==="aproximada")){
        await request(app).get(path+"/properties/"+item.slug).expect(404);
        const detail=await request(app).get(path+"/properties/ref-"+item.webRef).expect(200);
        assert.equal(detail.body.property.direccion,null);
        assert.equal(detail.body.property.images.length,0);
        if(item.webLocation==="oculta")assert.equal(detail.body.property.zona,null);
      }
      const first=(await request(app).get(path+"/catalogo").expect(200)).body;
      const second=(await request(app).get(path+"/catalogo?pagina=2").expect(200)).body;
      assert.equal(first.total,13);
      assert.equal(first.data.length,12);
      assert.equal(second.data.length,1);
      assert.deepEqual([...first.data,...second.data].map(p=>p.slug).sort(),visible.sort());
      const gallery=first.data.find((p:{slug:string})=>p.slug.endsWith("-w01")).images;
      assert.deepEqual(gallery.map((i:{orden:number})=>i.orden),[0,1,2]);
      const mini=new URL(gallery[0].url);
      const image=await request(app).get(mini.pathname+mini.search).expect(200).expect("Content-Type",/image\/webp/);
      const info=await sharp(image.body).metadata();
      assert(info.height!<=540 && info.width!<=720 && info.height!>info.width!);
      assert.deepEqual(result.body.data.map((p:{slug:string})=>p.slug).sort(),visible.sort());
      await request(app).get(path+"/properties/"+tenant.slug+"-p01").expect(404);
      await request(app).get(path+"/properties/"+tenant.slug+"-p04").expect(200);
    }
  }
  const publicProperties = await db.property.findMany({where,include:{datosInternos:true,images:true}});
  const codes=[...listings.map(p=>p.code),...(expanded?webListings.map(([code])=>code):[])];
  assert.deepEqual(publicProperties.map(p=>p.id).sort(),codes.map(id).sort());
  for (const p of publicProperties) {
    assert.deepEqual(faltantes(p),[],p.slug);
    const expected = allPhotos.filter(a=>a.key.startsWith(tenantId+"/"+p.id+"/"));
    assert(expected.length>0);
    assert.equal(p.images.length,expected.length);
    for(const [index,asset] of expected.entries()) {
      const photo=p.images.find(i=>i.orden===index);
      assert(photo && photo.esPortada===(index===0) && photo.storageKey===asset.key);
      assert.equal(photo.url,config.LOCAL_STORAGE_URL+"/"+asset.key);
      const response=await request(app).get(new URL(photo.url).pathname).expect(200).expect("Content-Type",/image\/webp/);
      assert.deepEqual(response.body,asset.bytes,photo.storageKey);
    }
  }

  const {body: contracts} = await adminGet("/rental-contracts?status=todos").expect(200);
  assert.equal(contracts.meta.total,4);
  assert.equal(contracts.counts.vigente,3);
  assert.equal(contracts.counts.finalizado,1);
  for (const [i,[owner,renter,start,end]] of parties.entries()) {
    const {code, precio: rent} = listings[i]!;
    const cid = id("contract/" + code);
    const row = contracts.data.find((c: {id:string}) => c.id === cid);
    assert(row && row.property.id === id(code) && row.owner.nombre === owner && row.tenantPerson.nombre === renter);
    assert.equal(row.status,end < 0 ? "finalizado" : "vigente");
    assert.equal(row.monthlyRent,String(rent));
    assert.equal(Number(row.deposit),rent);
    assert.equal(new Date(row.startDate).getTime(),relative(base,start).getTime());
    assert.equal(new Date(row.endDate).getTime(),relative(base,end).getTime());
    assert.equal(row.closedAt ? new Date(row.closedAt).getTime() : null,end < 0 ? relative(base,end).getTime() : null);
    assert.equal(publicProperties.find(p => p.id === id(code))?.estado, end < 0 ? "disponible" : "alquilada");
    const events = await db.rentalActivity.findMany({where:{tenantId,contractId:cid},orderBy:{createdAt:"asc"}});
    const extras = events.filter(e=>e.action==="cargo.generado");
    if (usada && extras.length) console.warn("Actividad adicional de facturación en "+code+" · "+extras.length+" cargos. Se incluyen en la huella.");
    assert.deepEqual(events.filter(e=>!usada || e.action!=="cargo.generado").map(e=>e.action),end < 0 ? ["contrato.creado","contrato.activado","contrato.finalizado","propiedad.republicada"] : ["contrato.creado","contrato.activado"]);
  }
  assert.equal(await db.rentalPerson.count({where}),8);
  assert.equal(await db.fic_profiles.count({where:{tenant_id:tenantId}}),8);

  for (const [c,canal] of channels.entries()) {
    const {body} = await adminGet("/leads?excluir_agente_web=true&canal=" + canal).expect(200);
    assert.equal(body.meta.total,4 + casosCRM.filter(c => c[1] === canal).length,canal);
    for (const [s,estado] of states.entries()) {
      const key = id(canal + "/" + estado);
      assert(body.data.some((l:{id:string})=>l.id === key));
      const {body:{lead}} = await adminGet("/leads/" + key).expect(200);
      const [name,code,age,message] = contacts[c]![s]!;
      assert(lead.estado === estado && lead.canal === canal && lead.nombre === name && lead.property.id === id(code));
      assert(lead.mensaje === message && lead.email && lead.telefono && lead.clasificacion && lead.assignee.id);
      assert.equal(new Date(lead.createdAt).getTime(),relative(base,-age,13).getTime());
      if (canal === "web") assert.equal(lead.canalRef,null);
      assert.equal(lead.notes.length,1);
      assert(lead.notes[0].nota && lead.notes[0].user.id === lead.assignee.id);
      assert(lead.createdAt <= lead.notes[0].createdAt && lead.notes[0].createdAt <= lead.updatedAt);
      assert.equal(Boolean(lead.tomadoAt),s > 0);
      const history = lead.statusHistory.toReversed();
      assert.deepEqual(history.map((e:{toState:string})=>e.toState), s === 0 ? [] : s === 1 ? ["en_contacto"] : ["en_contacto",estado]);
      if (s > 0) assert(lead.tomadoPor === lead.assignee.id && lead.tomadoOrigen === "panel" && history[0].fromState === "nueva");
      if (s > 1) assert(history[1].fromState === "en_contacto" && history[1].createdAt >= history[0].createdAt && history[1].createdAt <= lead.updatedAt);
      if (estado === "ganada") assert.equal(history[1].operation,lead.property.operacion);
      if (estado === "perdida") assert(history[1].reason);
    }
  }

  for (const [clave, canal, etapa] of casosCRM) {
    const {body:{lead}} = await adminGet("/leads/" + id("crm/" + clave)).expect(200);
    assert.equal(lead.canal, canal);
    assert.equal(lead.etapa, etapa);
    assert.equal(lead.recontactoVenceAt, null);
    assert.equal(lead.etapaVersion, clave === "CRM-08" ? 4 : 1);
    const hilo = (await adminGet("/leads/" + lead.id + "/hilo").expect(200)).body;
    const tipos = hilo.data.map((e: { datos: { tipo: string } }) => e.datos.tipo);
    if (canal === "web" || canal === "manual") {
      assert.equal(hilo.conversacion, null);
      assert(tipos.includes("nota"));
    } else {
      assert.equal(hilo.conversacion.id, id("chat/" + clave));
      assert.equal(hilo.conversacion.salida_activa, false);
      assert(tipos.filter((t: string) => t === "mensaje").length >= 6);
      if (clave === "CRM-02") assert.equal(tipos.filter((t: string) => t === "pase").length, 2);
      if (clave === "CRM-03") assert(tipos.includes("nota") && tipos.includes("toma"));
    }

    assert(lead.createdAt <= lead.etapaDesde && lead.etapaDesde <= lead.updatedAt);
  }
  for (const [canal,total] of [["whatsapp",7],["instagram",7],["tiktok",2]] as const) {
    const {body} = await adminGet("/leads?canal=" + canal).expect(200);
    assert.equal(body.meta.total, total);
    for (const lead of body.data) {
      const {body:hilo} = await adminGet("/leads/" + lead.id + "/hilo?limit=50").expect(200);
      assert.equal(hilo.conversacion.canal,canal);
      assert.equal(hilo.conversacion.salida_activa,false);
      assert(hilo.conversacion.resumen.estado.length > 30);
      const mensajes = hilo.data.filter((e:{datos:{tipo:string}})=>e.datos.tipo==="mensaje");
      assert(mensajes.length >= 6);
      assert.equal(mensajes[0].datos.contenido,lead.mensaje);
      assert(mensajes.some((e:{datos:{rol:string}})=>e.datos.rol==="agente_ia"));
      assert.equal((await adminGet("/leads/"+lead.id+"/ficha/rapida").expect(200)).body.conversacion_id,hilo.conversacion.id);
    }
  }
  assert.equal(await db.conversation.count({ where: { ...where, channelAccountId: null, followupDueAt: null } }), 16);
  assert.equal(await db.conversationMessage.count({ where }), 136);
  const salidas = await Promise.all([
    db.outboundMessageAttempt.count({where}),
    db.webhookDelivery.count({where:{endpoint:{tenantId}}}),
    db.pushSaliente.count({where}),
    db.conversationMessage.count({where:{tenantId,operacionPanelId:{not:null}}})
  ]);
  assert.deepEqual(salidas,[0,0,0,0],"No debe haber intentos de canal, webhooks, push ni operaciones de envío");
  console.log("Sin salidas · canal, webhook, push y operaciones de envío en cero.");
  const rutaFicha = "/leads/"+id("crm/CRM-03")+"/ficha";
  const ficha = (await adminGet(rutaFicha).expect(200)).body;
  assert.equal(ficha.rapida.datos.presupuesto_max,85000);
  assert.equal(ficha.rapida.fuentes.presupuesto_max.origen,"Equipo");
  assert.equal(ficha.rapida.busquedas.length,2);
  assert.equal(ficha.historial.length,3);
  assert.equal(ficha.ediciones.length,1);
  assert.equal(ficha.reacciones_propiedades.data.length,2);
  assert.equal(ficha.propiedades_compartidas.data[0].propiedad_id,id("P06"));
  const seguimiento = (await adminGet("/leads/"+id("crm/CRM-03")+"/busquedas").expect(200)).body;
  assert.equal(seguimiento.avances.length,1);
  assert.equal(seguimiento.abierta,false);
  const extra = (await adminGet(rutaFicha+"/rapida?busqueda_id="+id("CRM-03/alquiler")).expect(200)).body;
  assert.equal(extra.datos.moneda,"ARS");
  assert.equal(extra.datos.presupuesto_max,520000);
  assert(extra.fuentes.presupuesto_max.cita.includes("ARS 520000"));
  assert.equal(await db.martinaAvance.count({where:{...where,id:id("CRM-03/avance"),
    martinaOportunidades:{propiedadId:id("P06"),busquedaId:id("CRM-03/principal"),conversationId:id("chat/CRM-03")}}}),1);
  assert.equal(await db.conversationMessage.count({ where: { ...where, estadoEnvio: { not: null } } }), 0);
  assert.equal(await db.handoff.count({ where: { ...where, resultado: "pendiente", reassignable: false } }), 1);
  const grupos = await db.lead.groupBy({ by: ["etapa"], where, _count: true });
  assert.deepEqual(Object.fromEntries(grupos.map(g => [g.etapa, g._count])), totalesCRM);
  console.log("Etapas verificadas",JSON.stringify(totalesCRM));
  assert.equal(await db.leadMovimiento.count({ where }), 29);
  const fecha = (dias:number) => relative(base,dias).toISOString().slice(0,10);
  const {body:{comercial}} = await adminGet("/analytics/leads?timezone=UTC&from="+fecha(-90)+"&to="+fecha(1)).expect(200);
  const importadas = await db.leadMovimiento.findMany({where:{tenantId,origen:"importacion"},select:{leadId:true}});
  const migrada = usada && importadas.length > 0;
  if (migrada) {
    assert.deepEqual(importadas.map(i=>i.leadId).sort(),channels.flatMap(c=>states.map(s=>id(c+"/"+s))).sort());
    console.warn("16 consultas originales importadas. Se verifican en el tablero y se excluyen de las métricas comerciales.");
  }
  assert.deepEqual([comercial.consultas,comercial.pendientes,comercial.visitas,comercial.resueltos,
    comercial.recuperados,comercial.recuperacion,comercial.total,comercial.ganadas,comercial.exito],
    migrada ? [10,1,1,1,1,100,0,0,null] : [26,5,1,1,1,100,8,4,50]);
  assert.equal(comercial.etapas.find((e:{etapa:string})=>e.etapa==="recontacto")?.minutos,1680);
  assert.equal(await db.conversationMessage.count({where:{...where,aceptadoAt:{not:null},
    conversationId:{in:[id("chat/CRM-07"),id("chat/CRM-08")]}}}),2);
  {
    const {body} = await adminGet("/leads/pipeline?cierres=todos").expect(200);
    assert.deepEqual(Object.fromEntries(body.columnas.map((c: {etapa:string;total:number}) =>
      [c.etapa, c.total])), totalesCRM);
    for (const [filtro, total] of [["temperatura=caliente",3],["temperatura=fria",1],["temperatura=tibia",4],
      ["temperatura=sin_evaluar",18],["atencion=true",1],["sin_tomar=true",6]] as const) {
      const lista = await adminGet("/leads?" + filtro).expect(200);
      const tablero = await adminGet("/leads/pipeline?cierres=todos&" + filtro).expect(200);
      assert.equal(lista.body.meta.total, total, filtro);
      const cards = tablero.body.columnas.flatMap((c: { tarjetas: unknown[] }) => c.tarjetas);
      assert.equal(cards.length, total, filtro);
      if (filtro === "atencion=true") {
        assert.equal(cards[0].id, id("crm/CRM-02"));
        assert.equal(cards[0].atencion, true);
        assert.equal(cards[0].presupuestoMax, 170000);
        assert.equal(cards[0].moneda, "USD");
        assert.equal(cards[0].siguientePaso, "Llamar por la tarde");
      }
    }
  }
  assert.equal(await db.user.count({where}),5);
  assert.equal(await db.tareaConsulta.count({where}),1);
  assert.deepEqual(await db.$queryRaw`SELECT id,estado FROM crm_plazos WHERE tenant_id=${tenantId}::uuid`,
    [{id:id("CRM-08/plazo"),estado:"cancelado"}]);
  assert.deepEqual(await db.$queryRaw`SELECT notificacion FROM crm_correos WHERE tenant_id=${tenantId}::uuid`, []);
  for (const [alias,,rol] of team) {
    const userId = staffId(alias);
    const get = await session(userId);
    assert.equal((await db.user.findUniqueOrThrow({where:{id:userId}})).rol,rol);
    const tasks = (await get("/tasks").expect(200)).body;
    assert.equal(tasks.meta.total,rol === "admin" ? 20 : 4);
    const vinculadas = (await get("/tasks?leadId=" + id("crm/CRM-04")).expect(200)).body;
    assert.equal(vinculadas.meta.total, rol === "admin" || alias === "ventas.b" ? 1 : 0);
    if (vinculadas.meta.total) {
      assert.equal(vinculadas.data[0].consulta.leadId, id("crm/CRM-04"));
      assert.equal(vinculadas.data[0].title, "Coordinar visita");
      assert.equal(vinculadas.data[0].description, "");
    }
    assert.deepEqual(tasks.data.filter((t:{assignedToId:string})=>t.assignedToId === userId)
      .map((t:{status:string})=>t.status).sort(),[...taskStates].sort());
    const folders = (await get("/vault-folders").expect(200)).body.data;
    for (const [,mode,,file] of documents) {
      const visible = rol === "admin" || mode === "team" || mode === "inherit" || (mode === "selected" && rol === "agente");
      const folder = folders.find((f:{id:string})=>f.id === id("folder/" + file));
      assert.equal(Boolean(folder),visible,[alias,file].join("/"));
      if (visible) assert.equal(folder.canEdit,rol === "admin" || (mode === "selected" && alias === "ventas.a"));
      const pdf = await get("/rental-documents/" + id(file) + "/content").expect(visible ? 200 : 404);
      if (visible) {
        assert.match(pdf.headers["content-type"] ?? "",/application\/pdf/);
        assert.deepEqual(pdf.body,assets.find(a => a.file === file)!.bytes);
      }
    }
    if (rol === "agente") assert((await get("/leads?canal=whatsapp").expect(200)).body.data.some((l:{assignedTo:string})=>l.assignedTo === userId));
    if (rol === "community") {
      await get("/leads").expect(403);
      const property = (await get("/properties/" + id("P05")).expect(200)).body.property;
      assert(!property.datosInternos);
    }
  }
  assert.equal(await db.vaultFolder.count({where}),4);
  const docs = await db.rentalDocument.findMany({where});
  const propios = docs.filter(doc => documents.some(([, , , file])=>id(file)===doc.id));
  assert.equal(propios.length,4);
  if (!usada) assert.equal(docs.length,4);
  else if (docs.length>4) console.warn("Documentos adicionales en la demo · "+(docs.length-4)+". Se incluyen en la huella.");
  for (const doc of propios) {
    const asset = assets.find(a => a.private && a.key === doc.storageKey);
    assert(asset && doc.originalName === asset.file && doc.size === asset.bytes.length && doc.visibility === "interna");
  }
  const feedback = (await adminGet("/feedback").expect(200)).body;
  assert.equal(feedback.meta.total,3);
  assert.deepEqual(feedback.data.map((f:{tipo:string;estado:string;autorNombre:string})=>[f.tipo,f.estado,f.autorNombre]).sort(),
    [["sugerencia","nuevo",team[4][1]],["error","resuelta",team[2][1]],["problema","nuevo",team[1][1]]].sort());

  const other = await db.user.findFirst({where:{tenant:{slug:{in:["demo-a","demo-b"]},estado:"activo"},rol:"admin",estado:"activo",deletedAt:null}});
  assert(other, "La prueba cruzada requiere un admin activo de las fixtures locales demo-a o demo-b.");
  const foreign = await session(other.id);
  for (const path of [rutaFicha,rutaFicha+"/rapida","/leads/" + id("web/nueva"),"/rental-documents/" + id(documents[0][3]) + "/content",
    "/rental-contracts/" + id("contract/P01"),"/feedback/" + id("problema")]) await foreign(path).expect(404);
  await runWithContext({tenantId:other.tenantId!,userId:other.id,rol:"admin"},async tx=>{
    assert.equal(await tx.teamTask.findUnique({where:{id:id("ventas.a/pendiente")}}),null);
  });
  console.log("OK · portadas, contratos, CRM, tareas, PDF, feedback y aislamiento por rol e inmobiliaria.");
  console.log("Huella de filas y archivos: " + await fingerprint(docs.length,allPhotos.length));
} finally {
  await app[Symbol.asyncDispose]();
  await getPrisma().$disconnect();
  await db.$disconnect();
}
