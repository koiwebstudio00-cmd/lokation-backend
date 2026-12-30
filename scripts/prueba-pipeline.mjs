import "dotenv/config";
import process from "node:process";
import { URL } from "node:url";
import { setTimeout as demorar } from "node:timers/promises";
import { log } from "node:console";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
const raiz = process.cwd();
const puertoApi = Number(process.env.MARTINA_API_PORT || 56380);
const puertoPanel = Number(process.env.MARTINA_PANEL_PORT || 56381);
const dbPrueba = process.env.DATABASE_URL_TEST && new URL(process.env.DATABASE_URL_TEST);
if (!dbPrueba || !["127.0.0.1", "localhost", "[::1]"].includes(dbPrueba.hostname) || !dbPrueba.pathname.includes("test")) {
  throw new Error("DATABASE_URL_TEST debe apuntar a una base local de prueba migrada cuyo nombre contenga test.");
}
const ejecucion = randomUUID().slice(0, 8);
process.env.FRONT_URL = "http://127.0.0.1:"+puertoPanel;
process.env.BANDEJA_PUBLIC_URL = "http://127.0.0.1:"+puertoApi;
await import(raiz + "/test/setup.ts");
process.env.BANDEJA_LISTEN_URL = process.env.DATABASE_URL;
const { buildApp } = await import(raiz + "/src/app.ts");
const { adminDb, seedTenantWithUsers, TEST_PASSWORD } = await import(raiz + "/test/helpers.ts");
const panel = raiz + "/../app-dashboard";
const api = createServer(buildApp());
const { conectarBandeja } = await import(raiz + "/src/modules/bandeja/realtime.ts");
const io = conectarBandeja(api);
api.listen(puertoApi,"127.0.0.1");
await once(api, "listening");
const base = "http://127.0.0.1:" + api.address().port;
const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(puertoPanel), "-H", "127.0.0.1"],
  { cwd: panel, env: { ...process.env, NODE_ENV: "production", API_URL: base, NEXT_TELEMETRY_DISABLED: "1" }, stdio: "ignore" });
let browser;
try {
  const equipo = await seedTenantWithUsers("pipeline-" + ejecucion);
  const tenantId = equipo.tenant.id;
  const db = adminDb();
  await db.tenant.update({ where: { id: tenantId }, data: { crmAutomatizaciones: false, crmAvisos: false } });
  await db.lead.createMany({ data: Array.from({ length: 14 }, (_, i) => ({
    tenantId, canal: "manual", assignedTo: equipo.agente.id, nombre: "Demo " + i, mensaje: "Consulta",
    createdAt: new Date(Date.now() - 60000 * (i + 1))
  })) });
  const ui = process.env.FRONT_URL;
  for (let i = 0; i < 60; i++) {
    try { if ((await globalThis.fetch(ui + "/ingresar")).ok) break; } catch { /* Next iniciando */ }
    await demorar(250);
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const ruta = ui + "/consultas?vista=pipeline&canal=manual&cierres=todos";
  const errores = [];
  async function abrir(email) {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
    const login = await context.request.post(base + "/v1/auth/login", { data: { email, password: TEST_PASSWORD } });
    assert.equal(login.status(), 200);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", e => errores.push(e.message));
    await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
    const socket = page.waitForEvent("websocket", { predicate: ws => ws.url().includes("/bandeja/socket.io") });
    await page.goto(ruta);
    await socket;
    await page.locator("article[data-consulta]").first().waitFor();
    return page;
  }
  const admin = await abrir(equipo.admin.email);
  const vendedor = await abrir(equipo.agente.email);
  const lista = p => p.locator('[data-etapa="para_contactar"] article');
  const boton = (p, name) => p.getByRole("button", { name, exact: true }).first();
  // Abrir cada vista por URL para incluir la restauración del filtro por SSR.
  for(const [valor,titulo] of [["tabla","Tabla"],["cards","Tarjetas"],["pipeline","Pipeline"]]) {
    await admin.evaluate(tema=>globalThis.localStorage.setItem("cubiko-dashboard-theme",tema),
      valor==="cards" ? "light" : "dark");
    const destino=ruta.replace("vista=pipeline","vista="+valor);
    await admin.goto(destino);
    await admin.getByRole("button",{name:titulo,pressed:true,exact:true}).waitFor();
    if (valor!=="cards") await admin.locator("html.dark").waitFor();
    for(const width of [360,768,1024,1440]) {
      await admin.setViewportSize({width,height:900});
      await admin.getByText("Demo 0",{exact:true}).filter({visible:true}).first().waitFor();
      assert.ok(await admin.evaluate(()=>globalThis.document.documentElement.scrollWidth<=globalThis.innerWidth),
        valor+" desborda a "+width);
      assert.equal(new URL(admin.url()).searchParams.get("canal"),"manual");
      if (valor==="cards") {
        const tarjeta=admin.locator("li").filter({has:admin.getByText("Demo 0",{exact:true})}).first();
        assert.ok(await tarjeta.evaluate(el => el.scrollWidth <= el.clientWidth + 1),
          "Las etiquetas deben caber en la tarjeta a "+width);
      }
      if(process.env.CRM_CAPTURAS) await admin.evaluate(async()=>{
        await globalThis.document.fonts.ready;
        await new Promise(resolve=>globalThis.requestAnimationFrame(()=>globalThis.requestAnimationFrame(()=>resolve(true))));
      });
      if(process.env.CRM_CAPTURAS) await admin.screenshot({
        path:process.env.CRM_CAPTURAS+"/"+valor+"-"+width+".png",animations:"disabled"
      });
    }
    await admin.getByLabel("Buscar consultas").filter({visible:true}).fill("ausente-"+ejecucion);
    await admin.waitForURL(url=>url.searchParams.get("q")==="ausente-"+ejecucion);
    await admin.getByText(valor==="pipeline" ? "Sin consultas" : "No hay consultas para mostrar",
      {exact:true}).filter({visible:true}).first().waitFor();
  }
  await admin.evaluate(()=>globalThis.localStorage.setItem("cubiko-dashboard-theme","light"));
  await admin.goto(ruta);
  await lista(admin).first().waitFor();
  log("OK tabla, tarjetas y tablero en cuatro anchos, modo oscuro, búsqueda y vacíos.");
  for (const width of [360, 768, 1024, 1440]) {
    await admin.setViewportSize({ width, height: 900 });
    if (width === 360) {
      await admin.getByLabel("Etapa visible").selectOption("visita");
      await admin.locator('[data-etapa="visita"]').getByText("Sin consultas").waitFor();
      await admin.getByLabel("Etapa visible").selectOption("para_contactar");
      await boton(admin, "Menú").click();
      await admin.getByRole("dialog").waitFor();
      assert.ok(await admin.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
      // Esperar que finalice la animación de entrada del cajón.
      await admin.getByRole("dialog").evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
      await admin.locator('[data-slot="sheet-overlay"]').click({ position: { x: width - 5, y: 100 } });
      await admin.getByRole("dialog").waitFor({ state: "hidden" });
    }
    for (let n = 0; n < (width >= 768 ? 2 : 1); n++) {
      if (width >= 768) await boton(admin, "Alternar menú lateral").click();
      await demorar(320);
      assert.ok(await admin.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), "desborde " + width);
      if (width <= 768) assert.equal(await admin.locator("[data-etapa]:visible").count(), 1);
    }
  }
  await boton(admin, "Plegar Visita").click();
  await boton(admin, "Expandir Visita").click();
  assert.equal(await lista(admin).count(), 12);
  await boton(admin, "Ver más").click();
  await lista(admin).nth(13).waitFor();
  const target = await lista(vendedor).first().getAttribute("data-consulta");
  const card = '[data-consulta="' + target + '"]';
  const foco = lista(admin).last().getByRole("link").first();
  await foco.scrollIntoViewIfNeeded();
  await foco.focus();
  const posicion = await foco.evaluate(e => e.closest("article").parentElement.scrollTop);
  await vendedor.locator(card).dragTo(vendedor.locator('[data-etapa="en_seguimiento"]'));
  await admin.locator('[data-etapa="en_seguimiento"] ' + card).waitFor();
  await lista(admin).nth(12).waitFor();
  await admin.locator('[data-etapa="para_contactar"] ' + card).waitFor({ state: "detached" });
  assert.equal(await admin.locator("article[data-consulta]").count(), 14);
  assert.ok(await foco.evaluate(e => e === e.ownerDocument.activeElement));
  assert.ok(posicion > 0 && await foco.evaluate(e => e.closest("article").parentElement.scrollTop > 0));
  log("OK anchos, plegado, arrastre, dos sesiones y paginación.");
  const mover = async (page, destino) => {
    await page.locator(card + " button").press("Enter");
    await page.getByRole("menuitem", { name: destino, exact: true }).press("Enter");
  };
  await mover(admin, "Ganada");
  await boton(admin, "Cancelar").click();
  await admin.locator('[data-etapa="en_seguimiento"] ' + card).waitFor();
  await mover(admin, "Ganada");
  await mover(vendedor, "Visita");
  await admin.locator('[data-etapa="visita"] ' + card).waitFor();
  await admin.locator("#cierre-operacion").selectOption("venta");
  await boton(admin, "Guardar cierre").click();
  await admin.getByText(/La consulta cambió/).first().waitFor();
  await admin.locator('[data-etapa="visita"] ' + card).waitFor();
  await mover(admin, "Ganada");
  await admin.locator("#cierre-operacion").selectOption("venta");
  await boton(admin, "Guardar cierre").click();
  await vendedor.locator('[data-etapa="ganada"] ' + card).waitFor();
  log("OK teclado, cancelación, conflicto de versión y cierre.");
  const otro = await lista(vendedor).first().getAttribute("data-consulta");
  const visible = vendedor.locator('[data-consulta="' + otro + '"]');
  await db.lead.update({ where: { id: otro }, data: { assignedTo: equipo.admin.id } });
  await visible.waitFor({ state: "detached" });
  await vendedor.context().setOffline(true);
  await demorar(800);
  await db.lead.update({ where: { id: otro }, data: { assignedTo: equipo.agente.id } });
  await vendedor.context().setOffline(false);
  await visible.waitFor({ timeout: 20000 });
  await visible.getByRole("link").first().click();
  await vendedor.getByRole("link", { name: "Volver", exact: true }).click();
  await vendedor.waitForURL(ruta);
  for (const vista of ["Tabla", "Tarjetas", "Pipeline"]) {
    await boton(vendedor, vista).click();
    await vendedor.getByRole("button", { name: vista, exact: true, pressed: true }).waitFor();
    assert.equal(new URL(vendedor.url()).searchParams.get("canal"), "manual");
  }
  for (const canal of ["manual", "web"]) {
    const origen = "Consulta desde " + canal;
    const prueba = await db.lead.create({ data: { tenantId, canal, assignedTo: equipo.agente.id,
      nombre: "Prueba de contacto", mensaje: origen, telefono: "+543810001234", email: "prueba@example.test" } });
    await vendedor.setViewportSize({ width: 360, height: 780 });
    await vendedor.goto(ui + "/consultas/" + prueba.id);
    const hilo = vendedor.getByRole("region", { name: "Actividad de la consulta" });
    await hilo.getByText(origen, { exact: true }).waitFor();
    await vendedor.getByRole("link", { name: "WhatsApp", exact: true }).waitFor();
    assert.equal(await vendedor.getByLabel("Respuesta al lead").count(), 0);
    await boton(vendedor, "Ficha y gestión").click();
    await vendedor.getByText("Historial de estado", { exact: true }).filter({ visible: true }).waitFor();
    await boton(vendedor, "Ficha y gestión").click();
    assert.equal((await db.lead.findUniqueOrThrow({ where: { id: prueba.id } })).tomadoAt, null);

    if (canal === "web") {
      const vinculado = await db.conversation.create({ data: { tenantId, leadId: prueba.id, canal: "whatsapp",
        canalRef: randomUUID(), estado: "bot", vendedorId: equipo.agente.id } });
      await db.conversationMessage.create({ data: { tenantId, conversationId: vinculado.id, rol: "lead", contenido: origen } });
      await vendedor.reload();
      await hilo.locator('[data-evento^="mensaje:"]').getByText(origen, { exact: true }).waitFor();
      assert.equal(await hilo.getByText(origen, { exact: true }).count(), 1);
    }
  }

  const chat = await db.conversation.create({ data: { tenantId, leadId: otro, canal: "whatsapp", canalRef: ejecucion,
    estado: "bot", vendedorId: equipo.agente.id } });
  await db.conversationMessage.createMany({ data: Array.from({ length: 55 }, (_, i) => ({
    tenantId, conversationId: chat.id, rol: "lead", contenido: "Texto " + i,
    createdAt: new Date(Date.now() + i)
  })) });
  await vendedor.goto(ui + "/consultas/" + otro);
  const actividad = vendedor.getByRole("region", { name: "Actividad de la consulta" });
  await actividad.waitFor();
  assert.equal(await actividad.locator('[data-evento^="mensaje:"]').count(), 30);
  await actividad.getByText("Texto 54", { exact: true }).waitFor();
  assert.equal(await actividad.getByText("Texto 0", { exact: true }).count(), 0);
  const cargar = boton(actividad, "Ver actividad anterior");
  await cargar.scrollIntoViewIfNeeded();
  const top = () => actividad.getByText("Texto 25", { exact: true }).evaluate(e => e.getBoundingClientRect().top);
  const antes = await top();
  await cargar.click();
  await actividad.getByText("Texto 0", { exact: true }).waitFor();
  assert.ok(Math.abs(await top() - antes) < 2, "la carga debe conservar la posición");
  assert.equal(await actividad.locator('[data-evento^="mensaje:"]').count(), 55);
  assert.equal(await actividad.getByText("Consulta", { exact: true }).count(), 1);
  log("OK consulta manual y web, hilo paginado sin saltos ni duplicados.");

  await admin.goto(ui + "/consultas/" + otro);
  await admin.getByRole("button", { name:"Nueva tarea", exact:true }).filter({visible:true}).click();
  const form = admin.getByRole("dialog", { name:"Nueva tarea" });
  await form.getByLabel("Qué hay que hacer").selectOption("Coordinar visita");
  await form.getByLabel("Responsable").selectOption(equipo.agente.id);
  await form.getByLabel("Para cuándo (opcional)").fill("2027-04-02");
  if (process.env.CRM_CAPTURAS) await form.screenshot({
    path: process.env.CRM_CAPTURAS + "/nueva-tarea.png", animations:"disabled"
  });
  await form.getByRole("button",{name:"Guardar tarea"}).click();
  await form.waitFor({state:"hidden"});
  const enlace = admin.getByRole("link", { name: /Coordinar visita/ }).filter({ visible: true });
  await enlace.waitFor();
  if (process.env.CRM_CAPTURAS) await admin.screenshot({
    path: process.env.CRM_CAPTURAS + "/tareas-de-consulta.png", animations:"disabled"
  });
  await enlace.click();
  await admin.waitForURL(url => /^\/tareas\/[^/]+$/.test(url.pathname));
  const idTarea = new URL(admin.url()).pathname.split("/").at(-1);
  const tarea = () => db.teamTask.findUniqueOrThrow({ where: { id: idTarea } });
  assert.equal((await tarea()).assignedToId, equipo.agente.id);
  await admin.getByRole("button", { name: "Editar", exact: true }).click();
  const edicion = admin.getByRole("dialog", { name: "Editar tarea" });
  await edicion.getByLabel("Responsable").selectOption(equipo.admin.id);
  await edicion.getByRole("button", { name: "Guardar tarea" }).click();
  await edicion.waitFor({ state: "hidden" });
  assert.equal((await tarea()).assignedToId, equipo.admin.id);
  await admin.getByRole("button", { name: "Completar", exact: true }).click();
  await admin.getByRole("button", { name: "Reabrir", exact: true }).waitFor();
  assert.equal((await tarea()).status, "completada");
  await admin.locator(`a[href="/consultas/${otro}"]`).filter({ visible: true }).first().click();
  await admin.waitForURL(ui+"/consultas/"+otro);
  assert.equal((await db.lead.findUniqueOrThrow({where:{id:otro}})).etapa,"para_contactar");
  log("OK alta, navegación y finalización de tarea sin cambiar la etapa.");

  await admin.goto(ui+"/configuracion?seccion=mi-inmobiliaria");
  await admin.getByRole("link",{name:/Gestión comercial/}).click();
  await admin.getByRole("spinbutton",{name:/Mostrar cierres/}).fill("14");
  await admin.getByRole("button",{name:"Calcular vencimientos"}).click();
  const guardar = admin.getByRole("button",{name:"Guardar cambios",exact:true});
  await guardar.waitFor();
  for (const width of [360,768,1440]) {
    await admin.setViewportSize({ width, height:900 });
    assert.ok(await admin.evaluate(()=>globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
    if (width===360 && process.env.CRM_CAPTURAS) await admin.screenshot({
      path:process.env.CRM_CAPTURAS+"/gestion-movil.png",fullPage:true,animations:"disabled"
    });
  }
  if (process.env.CRM_CAPTURAS) await admin.screenshot({
    path:process.env.CRM_CAPTURAS+"/gestion-comercial.png",fullPage:true,animations:"disabled"
  });
  await guardar.click();
  await admin.getByText(/Versión 1$/).waitFor();
  await admin.goto(ui+"/equipo");
  await admin.getByRole("button",{name:"Avisos",exact:true}).first().click();
  const canales=admin.getByRole("dialog",{name:/Avisos de/});
  await canales.getByRole("switch",{name:"Recordatorio de avance por email"}).click();
  await canales.getByRole("button",{name:"Guardar canales"}).click();
  await canales.waitFor({state:"hidden"});
  await admin.goto(ui+"/analiticas?tab=consultas");
  await admin.getByRole("heading",{name:"Gestión comercial"}).waitFor();
  if (process.env.CRM_CAPTURAS) await admin.screenshot({
    path:process.env.CRM_CAPTURAS+"/metricas.png",fullPage:true,animations:"disabled"
  });
  log("OK vista previa, auditoría, canales de equipo y analíticas.");

  await admin.goto(ruta+"&etapa=visita");
  await admin.getByRole("button",{name:"Pipeline",exact:true,pressed:true}).waitFor();
  await admin.getByRole("button",{name:"Tabla",exact:true}).click();
  await admin.waitForURL(url => url.searchParams.get("vista") === "tabla");
  await admin.getByRole("button",{name:"Tabla",exact:true,pressed:true}).waitFor();
  assert.equal(new URL(admin.url()).searchParams.get("etapa"), "visita");
  await admin.goto(ui+"/consultas/"+otro);
  await admin.getByRole("link",{name:/Coordinar visita/}).filter({visible:true}).waitFor();
  log("OK cambio de tablero a tabla con filtros y regreso al detalle de la consulta.");

  const solo = await seedTenantWithUsers("solo-" + ejecucion);
  await db.user.update({ where: { id: solo.agente.id }, data: { deletedAt: new Date() } });
  const unica = await db.lead.create({ data: { tenantId: solo.tenant.id, canal: "manual",
    nombre: "Consulta individual", mensaje: "Consulta", assignedTo: solo.admin.id } });
  const persona = await abrir(solo.admin.email);
  await persona.goto(ui+"/consultas/"+unica.id);
  await persona.getByRole("button",{ name: "Nueva tarea", exact: true }).filter({visible:true}).click();
  const unicaTarea = persona.getByRole("dialog",{ name: "Nueva tarea" });
  assert.equal(await unicaTarea.getByLabel("Responsable").count(), 0);
  await unicaTarea.getByRole("button",{ name:"Guardar tarea" }).click();
  await unicaTarea.waitFor({ state:"hidden" });
  assert.equal((await db.teamTask.findFirstOrThrow({where:{tenantId:solo.tenant.id}})).assignedToId,solo.admin.id);
  log("OK tarea con un único administrador activo.");
  await vendedor.goto(ui+"/perfil");
  await vendedor.getByText("Avisos de consultas",{exact:true}).waitFor();
  await vendedor.getByRole("switch",{name:"Nueva consulta por email"}).click();
  await vendedor.getByRole("button",{name:"Guardar canales"}).click();
  await vendedor.getByText("Canales guardados").waitFor();
  assert.equal(await vendedor.evaluate(()=>globalThis.document.documentElement.scrollWidth>globalThis.innerWidth),false);
  log("OK preferencias personales en pantalla móvil.");
  assert.deepEqual(errores, []);
  log("OK reasignación, reconexión, detalle y filtros entre vistas.");
} finally {
  await browser?.close();
  next.kill("SIGTERM");
  await io.close();
  await adminDb().$disconnect();
}
