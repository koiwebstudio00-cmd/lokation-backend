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
const dbPrueba = process.env.DATABASE_URL_TEST && new URL(process.env.DATABASE_URL_TEST);
if (!dbPrueba || !["127.0.0.1", "localhost", "[::1]"].includes(dbPrueba.hostname) || !dbPrueba.pathname.includes("test")) {
  throw new Error("DATABASE_URL_TEST debe apuntar a una base local de prueba migrada cuyo nombre contenga test.");
}
const ejecucion = randomUUID().slice(0, 8);
process.env.FRONT_URL = "http://127.0.0.1:56381";
process.env.BANDEJA_PUBLIC_URL = "http://127.0.0.1:56380";
await import(raiz + "/test/setup.ts");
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
    return globalThis.Response.json({ id: "salida-" + salidas.length });
  }
  throw new Error("Destino fuera de la prueba");
};
const fetch = globalThis.fetch;
const api = createServer(buildApp());
const { conectarBandeja } = await import(raiz + "/src/modules/bandeja/realtime.ts");
const { despacharRespuesta } = await import(raiz + "/src/modules/agent/respuestas-vendedor.ts");
const { processChannelEventsOnce, ingresarPendientes } = await import(raiz + "/src/modules/integrations/zernioWebhook.worker.ts");
conectarBandeja(api);
api.listen(56380,"127.0.0.1");
await once(api, "listening");
const base = "http://127.0.0.1:" + api.address().port;
const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", "56381", "-H", "127.0.0.1"],
  { cwd: panel, env: { ...process.env, NODE_ENV: "production", API_URL: base, NEXT_TELEMETRY_DISABLED: "1" }, stdio: "ignore" });
const { createAgentService } = await import(motor + "/src/service.mjs");
let modelo, ultimo;
const agente = createAgentService({ secret: process.env.AGENT_SERVICE_SECRET, backendApiUrl: base,
  runTurnImpl: async opciones => {
    assert.ok(opciones.envelope.conversation_id);
    ultimo = await runTurn({ ...opciones, generatorFactory: settings => createTextGenerator({ ...settings, modelFactory: () => modelo }) });
    return ultimo;
  } });
agente.listen(34600,"127.0.0.1");
await once(agente,"listening");
let browser;
try {
  const equipo = await seedTenantWithUsers("ficha-e2e-" + ejecucion);
  const ajeno = await seedTenantWithUsers("otra-e2e-" + ejecucion);
  const tenantId = equipo.tenant.id;
  await adminDb().tenant.update({ where: { id: tenantId }, data: { agentEnabled: true,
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
  async function entrada(letra, mensaje) {
    const evento = { id: randomUUID(), event: "message.received", account: { id: cuenta.zernioAccountId, platform: "whatsapp" },
      message: { platformMessageId: letra, conversationId: "hilo-simulado", text: mensaje, sender: { id: "5493810000000", name: "Lead de prueba" } } };
    const body = JSON.stringify(evento);
    const res = await fetch(base + "/webhooks/zernio", { method: "POST", body, headers: { "content-type":"application/json",
      "x-zernio-signature": createHmac("sha256",process.env.ZERNIO_WEBHOOK_SECRET).update(body).digest("hex") } });
    assert.ok(res.ok);
  }
  async function atender(letra, mensaje, pasos) {
    await entrada(letra,mensaje);
    modelo = new MockLanguageModelV4({ doGenerate: pasos });
    ultimo = undefined;
    await processChannelEventsOnce({bufferMs:0, codeTenantIds:new Set([tenantId])});
    assert.ok(ultimo, "el motor debe procesar el turno");
    return ultimo;
  }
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
  const ui = "http://127.0.0.1:56381";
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
  const primerBorrador = primeraPagina.getByRole("textbox", { name: "Respuesta al lead" });
  await primerBorrador.fill("Borrador de la primera asignación");
  const nuevo = await adminDb().user.create({ data: { tenantId, rol: "agente", nombre: "Segundo vendedor",
    email: "segundo-" + ejecucion + "@example.test", passwordHash: equipo.agente.passwordHash } });
  await adminDb().handoff.updateMany({ where: { conversationId: turno2.conversationId, resultado: "pendiente" },
    data: { asignadoAt: new Date(Date.now() - 20 * 60000), venceAt: new Date(Date.now() - 60000) } });
  const { processHandoffsOnce } = await import(raiz + "/src/modules/agent/handoff.worker.ts");
  await processHandoffsOnce([tenantId]);
  await primerBorrador.waitFor({ state: "detached", timeout: 10000 });
  assert.equal((await adminDb().lead.findUniqueOrThrow({ where: { id: lead.id } })).assignedTo, nuevo.id);
  const sesionFinal = await iniciarSesion(nuevo.email);
  const page = await abrirEnPanel(sesionFinal);
  const caja = page.getByRole("textbox", { name: "Respuesta al lead" });
  await caja.fill("Te contacto desde Cubiko");
  await entrada("c","Prefiero el turno de la tarde");
  await ingresarPendientes(new Set([tenantId]));
  await page.getByText("Prefiero el turno de la tarde",{exact:true}).waitFor({timeout:10000});
  assert.equal(await caja.inputValue(),"Te contacto desde Cubiko");
  await page.getByRole("button",{name:"Enviar",exact:true}).click();
  await page.locator("li").getByText("Te contacto desde Cubiko",{exact:true}).waitFor({timeout:10000});
  assert.ok(await despacharRespuesta());
  await page.getByText(/Aceptado por el canal/).waitFor({timeout:10000});
  assert.equal(salidas.length,3);
  assert.equal(salidas.at(-1).message,"Te contacto desde Cubiko");
  const registrada=await adminDb().conversationMessage.findFirstOrThrow({where:{conversationId:turno2.conversationId,rol:"vendedor"}});
  assert.equal(registrada.autorPanelId,nuevo.id);
  const csrf = sesionFinal.split("; ").find(c=>c.startsWith("csrf_token=")).slice("csrf_token=".length);
  const cierre=await fetch(base+"/v1/leads/"+lead.id+"/close",{method:"POST",headers:{cookie: sesionFinal,"X-CSRF-Token":csrf,"Content-Type":"application/json"},body:JSON.stringify({resultado:"ganada",operacion:"venta"})});
  assert.equal(cierre.status,200);
  await caja.waitFor({state:"detached"});
  assert.equal((await adminDb().conversation.findUniqueOrThrow({where:{id:turno2.conversationId}})).estado,"cerrada");
  log("OK webhook firmado → ficha y catálogo → derivación → reasignación en Chromium/WebSocket → borrador intacto → envío humano único → cierre.");
} finally {
  await browser?.close();
  await agente[Symbol.asyncDispose]();
  next.kill("SIGTERM");
  await api[Symbol.asyncDispose]();
  await adminDb().$disconnect();
}
