import "dotenv/config";
import process from "node:process";
import { URL } from "node:url";
import { setTimeout as demorar } from "node:timers/promises";
import { log } from "node:console";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { chromium } from "playwright";
const raiz = process.cwd();
const puertoApi = Number(process.env.MARTINA_API_PORT || 56380);
const puertoPanel = Number(process.env.MARTINA_PANEL_PORT || 56381);
const puertoMotor = Number(process.env.MARTINA_MOTOR_PORT || 34600);
const dbPrueba = process.env.DATABASE_URL_TEST && new URL(process.env.DATABASE_URL_TEST);
if (!dbPrueba || !["127.0.0.1", "localhost", "[::1]"].includes(dbPrueba.hostname) || !dbPrueba.pathname.includes("test")) {
  throw new Error("DATABASE_URL_TEST debe apuntar a una base local de prueba migrada cuyo nombre contenga test.");
}
const ejecucion = randomUUID().slice(0, 8);
process.env.FRONT_URL = "http://127.0.0.1:"+puertoPanel;
process.env.BANDEJA_PUBLIC_URL = "http://127.0.0.1:"+puertoApi;
await import(raiz + "/test/setup.ts");
process.env.AGENT_SERVICE_URL="http://127.0.0.1:"+puertoMotor;
process.env.BANDEJA_LISTEN_URL = process.env.DATABASE_URL;
const { buildApp } = await import(raiz + "/src/app.ts");
const { signAgentServiceToken } = await import(raiz + "/src/lib/agent-service-token.ts");
const { adminDb, seedTenantWithUsers, TEST_PASSWORD } = await import(raiz + "/test/helpers.ts");
const motor = raiz + "/../agent-ia";
const panel = raiz + "/../app-dashboard";
const { createBackendClient, runTurn } = await import(motor + "/src/turn.mjs");
const { createTextGenerator } = await import(motor + "/src/generator.mjs");
const { MockLanguageModelV4 } = await import(motor + "/node_modules/ai/dist/test/index.js");
const original = globalThis.fetch;
const salidas = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.hostname === "127.0.0.1") return original(input, init);
  if (url.hostname === "zernio.com" && init?.method === "POST" && url.pathname.endsWith("/messages")) {
    salidas.push(JSON.parse(init.body));
    return globalThis.Response.json({ success:true, data:{messageId:"salida-" + salidas.length} });
  }
  throw new Error("Destino fuera de la prueba");
};
const fetch = globalThis.fetch;
const api = createServer(buildApp());
const { conectarBandeja } = await import(raiz + "/src/modules/bandeja/realtime.ts");
const { despacharRespuesta } = await import(raiz + "/src/modules/agent/respuestas-vendedor.ts");
const { processChannelEventsOnce, ingresarPendientes } = await import(raiz + "/src/modules/integrations/zernioWebhook.worker.ts");
conectarBandeja(api);
api.listen(puertoApi,"127.0.0.1");
await once(api, "listening");
const base = "http://127.0.0.1:" + api.address().port;
const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(puertoPanel), "-H", "127.0.0.1"],
  { cwd: panel, env: { ...process.env, NODE_ENV: "production", API_URL: base, NEXT_TELEMETRY_DISABLED: "1" }, stdio: "ignore" });
const { createAgentService } = await import(motor + "/src/service.mjs");
let modelo, ultimo;
const agente = createAgentService({ secret: process.env.AGENT_SERVICE_SECRET, backendApiUrl: base,
  previewGenerator: settings => createTextGenerator({...settings,modelFactory:()=>new MockLanguageModelV4({doGenerate:() => ({
    content:[{type:"text",text:"Respuesta de la vista previa local."}],finishReason:{unified:"stop",raw:"stop"},usage:{inputTokens:{total:10},outputTokens:{total:5}},warnings:[]})})}),
  runTurnImpl: async opciones => {
    assert.ok(opciones.envelope.conversation_id);
    ultimo = await runTurn({ ...opciones, generatorFactory: settings => createTextGenerator({ ...settings, modelFactory: () => modelo }) });
    return ultimo;
  } });
agente.listen(puertoMotor,"127.0.0.1");
await once(agente,"listening");
let browser;
try {
  const equipo = await seedTenantWithUsers("ficha-e2e-" + ejecucion);
  const ajeno = await seedTenantWithUsers("otra-e2e-" + ejecucion);
  const tenantId = equipo.tenant.id;
  await adminDb().tenant.update({ where: { id: tenantId }, data: { martinaHabilitada: true, agentEnabled: true, crmAutomatizaciones: false, crmAvisos: false,
    configSitio: { url_publica: "https://inmo.example" }, agentConfig: { model: "prueba", instructions: "Atendé la consulta." } } });
  const cuenta = await adminDb().channelAccount.create({ data: { tenantId, conectadaPor: equipo.admin.id,
    canal: "whatsapp", zernioProfileId: "test", zernioAccountId: "cuenta-simulada-" + ejecucion } });
  const casa = await adminDb().property.create({ data: { tenantId, userId: equipo.agente.id, titulo: "Casa del Paseo", tipo: "casa", operacion: "venta", moneda: "USD", precio: 89000 } });
  const otraCasa = await adminDb().property.create({ data: { tenantId, userId: equipo.agente.id, titulo: "Casa del Lago", tipo: "casa", operacion: "venta", moneda: "USD", precio: 89000 } });
  const backend = createBackendClient({ apiBaseUrl: base, serviceToken: signAgentServiceToken(tenantId) });
  const respuesta = (content, motivo) => ({ content, finishReason: { unified: motivo, raw: motivo },
    usage: { inputTokens: { total: 20 }, outputTokens: { total: 10 } }, warnings: [] });
  const tool = (toolName, args, id) => respuesta([{ type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(args) }], "tool-calls");
  const texto = text => respuesta([{ type: "text", text }], "stop");
  async function entrada(letra, mensaje, canal = cuenta, hilo = "hilo-simulado") {
    const evento = { id: randomUUID(), event: "message.received", account: { id: canal.zernioAccountId, platform: canal.canal },
      message: { platformMessageId: letra, conversationId: hilo, text: mensaje, sender: { id: "5493810000000", name: "Lead de prueba" } } };
    const body = JSON.stringify(evento);
    const res = await fetch(base + "/webhooks/zernio", { method: "POST", body, headers: { "content-type":"application/json",
      "x-zernio-signature": createHmac("sha256",process.env.ZERNIO_WEBHOOK_SECRET).update(body).digest("hex") } });
    assert.ok(res.ok);
  }
  async function atender(letra, mensaje, pasos) {
    await entrada(letra,mensaje);
    modelo = new MockLanguageModelV4({ doGenerate: pasos });
    ultimo = undefined;
    await processChannelEventsOnce({bufferMs:0});
    assert.ok(ultimo, "el motor debe procesar el turno");
    return ultimo;
  }
  if (process.argv.includes("--manual")) {
    const { simuladorLocal } = await import("./simulador-martina.mjs");
    await simuladorLocal({ db: adminDb(), equipo, ajeno, password: TEST_PASSWORD, tenantId, cuenta,
      modelo: pasos => { modelo = new MockLanguageModelV4({ doGenerate: pasos }); },
      entrada, tool, texto, salidas, procesar: () => processChannelEventsOnce({bufferMs:0}),
      despacharRespuesta });
  } else {
  await atender("a", "Busco casa hasta 90000 USD", [
    tool("registrar_ficha", { reacciones: [], cambios: [{ campo: "presupuesto_max", valor: 90000, cita: "hasta 90000 USD", mensaje_proveedor_id: "a" }] }, "ficha1"),
    tool("buscar_propiedades", { tipo: "casa", moneda: "USD", precio_max: 90000 }, "buscar"),
    texto("Mirá https://inmo.example/propiedades/" + casa.slug + " y https://inmo.example/propiedades/" + otraCasa.slug)
  ]);
  const turno2 = await atender("b", "Puedo llegar a 95000 USD. Descarto la primera por el ruido. Quiero visitar la segunda.", [
    tool("registrar_ficha", { reacciones: [
      { tipo: "descarte", mensaje_proveedor_id: "b", cita: "Descarto la primera por el ruido", motivo: "por el ruido", referencia: "la primera" },
      { tipo: "solicitud_visita", mensaje_proveedor_id: "b", cita: "Quiero visitar la segunda", motivo: null, referencia: "la segunda" }
    ], cambios: [{ campo: "presupuesto_max", valor: 95000, cita: "llegar a 95000 USD", mensaje_proveedor_id: "b" }] }, "ficha2"),
    tool("derivar_a_vendedor", { motivo: "visita" }, "derivar"), texto("Confirmado")
  ]);
  assert.equal(salidas.length, 2);
  const lead = await adminDb().lead.findFirstOrThrow({ where: { tenantId } });
  assert.equal(lead.assignedTo, equipo.agente.id);
  const nota = await adminDb().leadNote.findFirstOrThrow({ where: { leadId: lead.id, origen:"agente" } });
  assert.ok(nota.nota.includes("Pidió visitar · Casa del Lago"));
  assert.ok(nota.nota.includes("Descartó · Casa del Paseo"));
  assert.equal((await adminDb().conversation.findUniqueOrThrow({ where: { id: turno2.conversationId } })).leadId, lead.id);
  const iniciarSesion = async email => {
    const resp = await fetch(base + "/v1/auth/login",{ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: TEST_PASSWORD }) });
    assert.equal(resp.status,200);
    return resp.headers.getSetCookie().map(x => x.split(";")[0]).join("; ");
  };
  const cookie = await iniciarSesion(equipo.agente.email);
  const otraCookie = await iniciarSesion(ajeno.agente.email);
  const ruta = "/consultas/" + lead.id + "/ficha";
  const datos = await (await fetch(base + "/v1/leads/" + lead.id + "/ficha", {headers:{cookie}})).json();
  assert.equal(datos.actual.presupuesto_max,95000);
  assert.equal(datos.historial.length,2);
  assert.equal(datos.propiedades_compartidas.data.length,2);
  assert.ok(datos.reacciones_propiedades.data.some(r=>r.propiedad_id===casa.id && r.tipo==="descarte" && r.motivo==="por el ruido"));
  assert.ok(datos.reacciones_propiedades.data.some(r=>r.propiedad_id===otraCasa.id && r.tipo==="solicitud_visita"));
  const resultado = await backend.searchProperties({conversacion_id: turno2.conversationId, limit: "1"});
  assert.deepEqual(resultado.data.map(p=>p.id),[otraCasa.id]);
  assert.equal(resultado.meta.total,1);
  const ui = "http://127.0.0.1:"+puertoPanel;
  for (let intento = 0; intento < 60; intento++) {
    try {
      if ((await fetch(ui + "/ingresar")).ok) break;
    } catch { /* Next todavía está iniciando. */ }
    await demorar(250);
  }
  const ficha = await fetch(ui + ruta, {headers:{cookie}, redirect:"manual"});
  assert.equal(ficha.status,200);
  const html = await ficha.text();
  for (const fragmento of ["Qué busca","Casa del Paseo","Historial de la ficha","Qué dijo sobre cada propiedad","Descartó","Pidió una visita","Casa del Lago","por el ruido","llegar a 95000 USD","hasta 90000 USD"]) assert.ok(html.includes(fragmento),fragmento);
  const privada = await fetch(ui + ruta, {headers:{cookie: otraCookie}});
  assert.ok(!(await privada.text()).includes("Casa del Paseo"));
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  async function abrirEnPanel(sesion) {
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.addCookies(sesion.split("; ").map(pair => {
      const igual = pair.indexOf("=");
      return { name: pair.slice(0, igual), value: pair.slice(igual + 1), url: ui };
    }));
    const page = await context.newPage();
    await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
    const websocket = page.waitForEvent("websocket", { predicate: ws => ws.url().includes("/bandeja/socket.io"), timeout: 15000 });
    await page.goto(ui + "/consultas/" + lead.id);
    await websocket;
    return page;
  }

  const primeraPagina = await abrirEnPanel(cookie);
  await primeraPagina.setViewportSize({width:1440,height:900});
  const editar = primeraPagina.getByRole("button",{name:"Editar ficha",exact:true});
  const dialogo = primeraPagina.getByRole("dialog",{name:"Editar ficha"});
  await editar.click({timeout:10000});
  await dialogo.getByLabel("Campo").selectOption("presupuesto_max");
  await dialogo.getByLabel("Valor").fill("93000");
  await dialogo.getByLabel("Motivo de la edición").fill("Confirmación por teléfono");
  await dialogo.getByRole("button",{name:"Guardar corrección"}).click();
  await dialogo.waitFor({state:"hidden",timeout:10000});
  await primeraPagina.getByText("93.000",{exact:true}).filter({visible:true}).waitFor({timeout:10000});
  const modificada = await (await fetch(base + "/v1/leads/" + lead.id + "/ficha",{headers:{cookie}})).json();
  assert.equal(modificada.rapida.datos.presupuesto_max,93000);
  assert.equal(modificada.ediciones[0].actorId,equipo.agente.id);
  await editar.click();
  await dialogo.getByLabel("Campo").selectOption("presupuesto_max");
  await dialogo.getByLabel("Motivo de la edición").fill("Recuperar el último mensaje");
  await dialogo.getByRole("button",{name:"Liberar corrección"}).click();
  await dialogo.waitFor({state:"hidden",timeout:10000});
  await primeraPagina.getByText("95.000",{exact:true}).filter({visible:true}).waitFor({timeout:10000});
  log("OK edición y liberación desde la ficha rápida con recuperación de evidencia.");
  const primerBorrador = primeraPagina.getByRole("textbox", { name: "Respuesta al lead" });
  await primerBorrador.fill("Borrador de la primera asignación");
  const fichaCompleta = primeraPagina.getByRole("link", { name: "Ver ficha de Martina" });
  const actividadInicial = primeraPagina.getByRole("region", { name: "Actividad de la consulta" });
  await fichaCompleta.waitFor({ timeout: 10000 });
  assert.equal(await fichaCompleta.getAttribute("href"), ruta);
  const chatEscritorio = await actividadInicial.boundingBox();
  const fichaEscritorio = await fichaCompleta.boundingBox();
  assert.ok(chatEscritorio && fichaEscritorio && fichaEscritorio.x >= chatEscritorio.x + chatEscritorio.width,
    "La ficha debe quedar a la derecha de la conversación en escritorio");

  await primeraPagina.setViewportSize({ width: 768, height: 1024 });
  const resumen = primeraPagina.getByRole("button", { name: "Ficha y gestión" });
  await resumen.waitFor({ timeout: 10000 });
  assert.equal(await resumen.getAttribute("aria-expanded"), "false");
  assert.equal(await fichaCompleta.isVisible(), false);
  await resumen.click();
  await fichaCompleta.waitFor({ timeout: 10000 });
  assert.equal(await resumen.getAttribute("aria-expanded"), "true");
  await resumen.click();
  await fichaCompleta.waitFor({ state: "hidden", timeout: 10000 });
  assert.equal(await primerBorrador.inputValue(), "Borrador de la primera asignación");
  assert.ok(await primerBorrador.isEditable());
  log("OK ficha lateral en escritorio y resumen plegable en tablet con borrador intacto.");
  assert.equal((await adminDb().lead.findUniqueOrThrow({ where: { id: lead.id } })).tomadoAt, null);
  assert.equal(await actividadInicial.getByText("Busco casa hasta 90000 USD", { exact: true }).count(), 1);
  await primeraPagina.getByRole("button", { name: "Nota interna", exact: true }).click();
  await primeraPagina.getByLabel("Nueva nota interna").fill("Solo para ventas");
  await primeraPagina.getByRole("button", { name: "Agregar nota" }).click();
  await resumen.click();
  await primeraPagina.getByText("Historial de acciones y notas", { exact: true }).click();
  await primeraPagina.getByRole("region", {name:"Historial de acciones"}).getByText("Solo para ventas", { exact: true }).waitFor();
  assert.equal(await actividadInicial.getByText("Solo para ventas", { exact: true }).count(),0);
  await resumen.click();
  await actividadInicial.waitFor();
  assert.equal(await primerBorrador.inputValue(), "Borrador de la primera asignación");
  assert.equal(salidas.length, 2);
  assert.equal((await adminDb().lead.findUniqueOrThrow({ where: { id: lead.id } })).tomadoAt, null);
  const nuevo = await adminDb().user.create({ data: { tenantId, rol: "agente", nombre: "Segundo vendedor",
    email: "segundo-" + ejecucion + "@example.test", passwordHash: equipo.agente.passwordHash } });
  await adminDb().handoff.updateMany({ where: { conversationId: turno2.conversationId, resultado: "pendiente" },
    data: { asignadoAt: new Date(Date.now() - 20 * 60000), venceAt: new Date(Date.now() - 60000) } });
  const { processHandoffsOnce } = await import(raiz + "/src/modules/agent/handoff.worker.ts");
  await processHandoffsOnce([tenantId]);
  await primerBorrador.waitFor({ state: "detached", timeout: 10000 });
  await primeraPagina.getByText("Busco casa hasta 90000 USD", {exact:true}).waitFor({state:"detached"});
  assert.equal((await adminDb().lead.findUniqueOrThrow({ where: { id: lead.id } })).assignedTo, nuevo.id);
  for(const sesion of [cookie,otraCookie]) {
    for(const path of ["/leads/"+lead.id+"/hilo","/conversations/"+turno2.conversationId+"/messages"]) {
      const respuesta=await fetch(base+"/v1"+path,{headers:{cookie:sesion}});
      assert.equal(respuesta.status,404);
      assert.ok(!(await respuesta.text()).includes("Solo para ventas"));
    }
  }
  const sesionFinal = await iniciarSesion(nuevo.email);
  const page = await abrirEnPanel(sesionFinal);
  const caja = page.getByRole("textbox", { name: "Respuesta al lead" });
  await page.setViewportSize({ width: 360, height: 780 });
  await caja.fill("Te contacto desde Cubiko");
  const limite = await page.locator("[data-mobile-nav]").evaluate(el => el.getBoundingClientRect().top);
  const pie = await caja.evaluate(el => el.closest("form").getBoundingClientRect().bottom);
  assert.ok(pie <= limite, "El compositor debe quedar sobre la navegación inferior");
  await entrada("c","Prefiero el turno de la tarde");
  await ingresarPendientes();
  await page.getByText("Prefiero el turno de la tarde",{exact:true}).waitFor({timeout:10000});
  assert.equal(await caja.inputValue(),"Te contacto desde Cubiko");
  // El servidor registra la respuesta pero el navegador pierde la confirmación.
  // Interceptar sólo este envío, sin interrumpir las actualizaciones del hilo.
  let confirmacionPerdida = false;
  await page.route(ui + "/consultas/" + lead.id, async route => {
    const req = route.request();
    if (confirmacionPerdida || req.method() !== "POST" || !req.postData()?.includes("Te contacto desde Cubiko")) {
      return route.fallback();
    }
    const resultado = await route.fetch();
    confirmacionPerdida = resultado.ok();
    await route.abort("connectionreset");
  });
  await page.getByRole("button", { name: "Enviar", exact: true }).click();
  const reintentar = page.getByRole("button", { name: "Reintentar", exact: true });
  await reintentar.waitFor({ timeout: 10000 });
  assert.ok(confirmacionPerdida);
  assert.equal(await caja.inputValue(), "Te contacto desde Cubiko");
  const enviados = { conversationId: turno2.conversationId, rol: "vendedor" };
  assert.equal(await adminDb().conversationMessage.count({ where: enviados }), 1);
  await reintentar.click();
  await caja.and(page.locator(":placeholder-shown:enabled")).waitFor({ timeout: 10000 });
  assert.equal(await caja.inputValue(), "");
  assert.equal(await adminDb().conversationMessage.count({ where: enviados }), 1);
  const actividad = page.getByRole("region", { name: "Actividad de la consulta" });
  await actividad.getByText("Te contacto desde Cubiko", { exact: true }).waitFor({ timeout: 10000 });
  assert.ok(await despacharRespuesta());
  await actividad.locator("li").filter({hasText:"Te contacto desde Cubiko"}).getByText(/Aceptado por el canal/).waitFor({timeout:10000});
  assert.equal(salidas.length,3);
  assert.equal(salidas.at(-1).message,"Te contacto desde Cubiko");
  const registrada=await adminDb().conversationMessage.findFirstOrThrow({where:{conversationId:turno2.conversationId,rol:"vendedor"}});
  assert.equal(registrada.autorPanelId,nuevo.id);
  const csrf = sesionFinal.split("; ").find(c=>c.startsWith("csrf_token=")).slice("csrf_token=".length);
  log("OK confirmación perdida en Chromium, borrador recuperado y reintento sin duplicar el mensaje.");
  // Repetir también por API después del acuse del proveedor.
  const reintento = await fetch(base + "/v1/conversations/" + turno2.conversationId + "/messages", {
    method: "POST", headers: { cookie: sesionFinal, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
    body: JSON.stringify({ operacion_id: registrada.operacionPanelId, asignacion_id: registrada.asignacionEnvioId,
      contenido: registrada.contenido })
  });
  assert.equal(reintento.status, 202);
  assert.equal((await reintento.json()).id, String(registrada.id));
  assert.equal(await despacharRespuesta(), false);
  assert.equal(salidas.length, 3);
  // El vendedor elige mover la consulta después de registrar una visita.
  const adicional = await adminDb().martinaBusqueda.create({data:{
    tenantId,leadId:lead.id,conversationId:turno2.conversationId,nombre:"Alquiler temporal",
    criterios:{operacion:"alquilar",moneda:"ARS",presupuesto_max:470000},siguientePaso:"Pedir reglamento"
  }});
  const completa = await page.context().newPage();
  completa.setDefaultTimeout(10000);
  await completa.route("**/*", route => new URL(route.request().url()).hostname==="127.0.0.1" ? route.continue() : route.abort());
  await completa.goto(ui+ruta);
  await completa.getByLabel(/Principal y 1 búsqueda/).selectOption(adicional.id);
  await completa.getByText("470.000",{exact:true}).filter({visible:true}).waitFor();
  assert.equal(await completa.getByText("95.000",{exact:true}).filter({visible:true}).count(),0);
  const consultaActual = () => adminDb().lead.findUniqueOrThrow({where:{id:lead.id}});
  const antes = await consultaActual();
  await completa.getByLabel("Avance comercial").selectOption("visita_agendada");
  await completa.getByRole("button",{name:"Registrar avance",exact:true}).click();
  const mover = completa.getByRole("button",{name:"Mover consulta",exact:true});
  await mover.waitFor();
  assert.equal((await consultaActual()).etapa,antes.etapa);
  await mover.click();
  await completa.getByText("Etapa actualizada.",{exact:true}).waitFor();
  assert.equal((await consultaActual()).etapa,"visita");
  assert.equal((await adminDb().martinaBusqueda.findUniqueOrThrow({where:{id:adicional.id}})).siguientePaso,"Pedir reglamento");
  await completa.close();
  log("OK búsqueda adicional y visita con cambio de etapa solo al confirmar.");
  // El contacto aceptado anterior permite registrar una pausa y un
  // recontacto explícito. Se simula la respuesta con el navegador sin red.
  const recordatorios = activos => adminDb().tenant.update({where:{id:tenantId},data:{crmAutomatizaciones:activos,crmAvisos:activos}});
  await recordatorios(true);
  for(const etapa of ["en_seguimiento","dormida","recontacto"]) {
    const actual=await consultaActual();
    const cambio=await fetch(base+"/v1/leads/"+lead.id+"/etapa",{
      method:"PATCH",headers:{cookie:sesionFinal,"X-CSRF-Token":csrf,"Content-Type":"application/json"},
      body:JSON.stringify({etapa,version:actual.etapaVersion,operacion_id:randomUUID(),motivo:"Llamada registrada"})
    });
    assert.equal(cambio.status,200);
  }
  assert.ok((await consultaActual()).recontactoVenceAt);
  await page.getByText("Recontacto",{exact:true}).first().waitFor({timeout:10000});
  await caja.fill("Borrador al reconectar");
  await page.context().setOffline(true);
  await demorar(800);
  await entrada("recuperada","Retomemos el viernes");
  await ingresarPendientes();
  const regreso=await consultaActual();
  assert.equal(regreso.etapa,"en_seguimiento");
  assert.equal(regreso.recontactoVenceAt,null);
  await page.context().setOffline(false);
  await actividad.getByText("Retomemos el viernes",{exact:true}).waitFor({timeout:20000});
  assert.equal(await caja.inputValue(),"Borrador al reconectar");
  assert.equal(salidas.length,3);
  await caja.fill("");
  await recordatorios(false);
  log("OK recuperación de recontacto, reconexión y borrador, sin otro envío.");
  const cierre=await fetch(base+"/v1/leads/"+lead.id+"/close",{method:"POST",headers:{cookie: sesionFinal,"X-CSRF-Token":csrf,"Content-Type":"application/json"},body:JSON.stringify({resultado:"ganada",operacion:"venta"})});
  assert.equal(cierre.status,200);
  await caja.waitFor({state:"detached"});
  assert.equal((await adminDb().conversation.findUniqueOrThrow({where:{id:turno2.conversationId}})).estado,"cerrada");
  // Cada canal entra por su propio transporte. El hilo web se resuelve con la sesión del visitante.
  const admin=await iniciarSesion(equipo.admin.email);
  const adminCsrf=admin.split("; ").find(x=>x.startsWith("csrf_token=")).slice(11);
  const configWeb=await fetch(base+"/v1/integrations/chat-web",{method:"POST",headers:{cookie:admin,"Content-Type":"application/json","X-CSRF-Token":adminCsrf},body:JSON.stringify({activo:true})});
  assert.equal(configWeb.status,200);
  const webUrl=base+(await configWeb.json()).ruta;
  const visitante=await browser.newPage();
  await visitante.goto(webUrl);
  await visitante.getByLabel("Tu mensaje").fill("Busco un departamento para alquilar");
  await visitante.getByRole("button",{name:"Enviar"}).click();
  await visitante.getByText("Mensaje recibido.").waitFor();
  modelo=new MockLanguageModelV4({doGenerate:[tool("registrar_ficha",{cambios:[],reacciones:[]},"ficha-inicial"),texto("¿En qué zona buscás alquilar?")]});
  const salidasAntes=salidas.length;
  await processChannelEventsOnce({bufferMs:0});
  await visitante.getByText("Martina: ¿En qué zona buscás alquilar?").waitFor({timeout:12000});
  await visitante.reload();
  await visitante.getByText("Martina: ¿En qué zona buscás alquilar?").waitFor();
  const otroVisitante=await (await fetch(webUrl+"/sesion",{method:"POST"})).json();
  const aislado=await (await fetch(webUrl+"/mensajes",{headers:{Authorization:"Bearer "+otroVisitante.token}})).json();
  assert.deepEqual(aislado.mensajes,[]);
  // La ruta por slug no debe aceptar sesiones independientes ni sitios sin widget.
  const managed=base+"/v1/public/sites/"+equipo.tenant.slug+"/chat";
  const denied=await fetch(managed+"/mensajes",{headers:{Authorization:"Bearer "+otroVisitante.token}});
  assert.equal(denied.status,404);
  assert.equal(salidas.length,salidasAntes);
  const ig=await adminDb().channelAccount.create({data:{tenantId,conectadaPor:equipo.admin.id,canal:"instagram",zernioProfileId:"test",zernioAccountId:"ig-"+ejecucion}});
  await entrada("ig-1","Además quiero comprar para inversión",ig,"hilo-ig");
  modelo=new MockLanguageModelV4({doGenerate:[tool("registrar_ficha",{cambios:[],reacciones:[]},"ficha-inicial"),tool("registrar_otra_busqueda",{nombre:"Inversión",cambios:[{campo:"operacion",valor:"comprar",cita:"comprar",mensaje_proveedor_id:"ig-1"}]},"inversion"),texto("¿Qué propiedad te interesa?")]});
  await processChannelEventsOnce({bufferMs:0});
  const extras=await adminDb().$queryRaw`SELECT criterios FROM martina_busquedas WHERE tenant_id=${tenantId}::uuid AND nombre='Inversión'`;
  assert.equal(extras[0]?.criterios.operacion,"comprar");
  assert.equal(salidas.at(-1).accountId,ig.zernioAccountId);
  assert.equal(salidas.at(-1).message,"¿Qué propiedad te interesa?");
  assert.ok(await adminDb().conversation.findFirst({where:{tenantId,canal:"instagram",providerConversationId:"hilo-ig"}}));
  // Mensaje posterior al cierre desde la misma cuenta y contacto.
  await entrada("otra-operacion","Sigo buscando");
  await ingresarPendientes();
  const siguiente=await adminDb().conversation.findFirstOrThrow({where:{tenantId,channelAccountId:cuenta.id,estado:"bot"},include:{lead:true}});
  assert.notEqual(siguiente.leadId,lead.id);
  assert.equal(siguiente.lead.fichaAnterior.presupuesto_max,95000);
  assert.equal(siguiente.permisoNovedades,false);
  const simulacion=base+"/v1/martina/simulaciones/prueba-"+randomUUID();
  const totalAntes=await adminDb().lead.count(), salidasSim=salidas.length;
  const mensajePrueba={texto:"Quiero conocer el catálogo",operacion:randomUUID()};
  for(let i=0;i<2;i++){
    const sim=await fetch(simulacion,{method:"POST",headers:{cookie:admin,"Content-Type":"application/json","X-CSRF-Token":adminCsrf},body:JSON.stringify(mensajePrueba)});
    assert.equal(sim.status,200);
    assert.deepEqual((await sim.json()).mensajes,["Respuesta de la vista previa local."]);
  }
  const guardada=await (await fetch(simulacion,{headers:{cookie:admin}})).json();
  assert.equal(guardada.turnos.length,2);
  assert.equal((await fetch(simulacion,{headers:{cookie:sesionFinal}})).status,403);
  assert.equal(await adminDb().lead.count(),totalAntes);
  assert.equal(salidas.length,salidasSim);
  // Tiempos controlados del caso de negocio. La conversación empezó veinte minutos antes de la asignación.
  const instante=Date.now();
  await adminDb().conversation.update({where:{id:turno2.conversationId},data:{createdAt:new Date(instante-21*60000)}});
  await adminDb().handoff.update({where:{id:registrada.asignacionEnvioId},data:{asignadoAt:new Date(instante-60000)}});
  await adminDb().conversationMessage.update({where:{id:registrada.id},data:{aceptadoAt:new Date(instante)}});
  const informe=await fetch(base+"/v1/analytics/sofia?from=2020-01-01&to=2020-01-01",{headers:{cookie:admin}});
  assert.equal(informe.status,200);
  const desde=new Date(instante-48*3600000).toISOString().slice(0,10), hasta=new Date(instante+24*3600000).toISOString().slice(0,10);
  const informeDia=await (await fetch(base+"/v1/analytics/sofia?from="+desde+"&to="+hasta+"&seller_id="+nuevo.id,{headers:{cookie:admin}})).json();
  assert.equal(informeDia.por_vendedor[0].minutos_respuesta,1);
  assert.equal(informeDia.por_vendedor[0].ganadas,1);
  log("OK Instagram de texto, chat web con reconexión y aislamiento, memoria tras cierre y primera respuesta humana de un minuto.");
  log("OK webhook firmado → ficha y catálogo → derivación → reasignación en Chromium/WebSocket → borrador intacto → envío humano único → cierre.");
  }
} finally {
  await browser?.close();
  await agente[Symbol.asyncDispose]();
  next.kill("SIGTERM");
  await api[Symbol.asyncDispose]();
  await adminDb().$disconnect();
}
