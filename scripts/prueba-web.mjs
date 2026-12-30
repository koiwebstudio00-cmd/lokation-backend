// Requiere web-publica compilada y la base local de prueba. No toca Mirador.
/* global fetch, performance, document, innerWidth, window */
import "dotenv/config";
import process from "node:process";
import { URL } from "node:url";
import console from "node:console";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright";

const target = new URL(process.env.DATABASE_URL_TEST);
assert(["localhost","127.0.0.1"].includes(target.hostname) && target.pathname.includes("test"));
await import("../test/setup.ts");
process.env.CRM_MEDIR_SQL = "1";
const { getPrisma } = await import("../src/lib/prisma.ts");
const { buildApp } = await import("../src/app.ts");
const { adminDb, seedTenantWithUsers, TEST_PASSWORD } = await import("../test/helpers.ts");
const db = adminDb();
const out = await mkdtemp(join(tmpdir(), "cubiko-web-"));
const server = buildApp().listen(0,"127.0.0.1");
await once(server,"listening");
const api = "http://127.0.0.1:"+server.address().port;
const origin = "http://127.0.0.1:56432";
const web = spawn(process.execPath, ["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","56432"], {
  cwd:"../web-publica", stdio:"inherit", env:{...process.env,NODE_ENV:"production",API_URL:api,PUBLIC_SITE_URL:origin,DASHBOARD_URL:"http://127.0.0.1:56433"}
});
let browser, panel;
let sql = 0;
getPrisma().$on("query", () => sql++);
try {
  const suffix = Date.now().toString(36);
  const a = await seedTenantWithUsers("sitio-a-"+suffix);
  const b = await seedTenantWithUsers("sitio-b-"+suffix);
  const config = { descripcion:"Propiedades en venta y alquiler elegidas por nuestro equipo.", ciudad:"Tucumán", color_primario:"#18463c" };
  for (const [index, {tenant, admin}] of [a,b].entries()) {
    await db.tenant.update({where:{id:tenant.id},data:{sitePublished:true,
      nombre:index ? "Estudio del Valle" : "Mirador Inmobiliaria",
      configSitio:index ? {descripcion:config.descripcion} : config}});
    if (index) continue;
    for (let i=0;i<5;i++) await db.property.create({data:{tenantId:tenant.id,userId:admin.id,
      titulo:"Casa con patio "+(i+1),slug:tenant.slug+"-"+i,operacion:"venta",tipo:"casa",precio:97000+i,moneda:"USD",ciudad:"Tucumán"}});
  }
  const { writeSite, siteConfig, siteChange } = await import("../src/modules/public-site/versions.ts");
  const { runWithContext } = await import("../src/lib/prisma.ts");
  const ctx = {rol:"admin",userId:a.admin.id,tenantId:a.tenant.id};
  const brand = siteConfig.parse({...config, nombre:"Mirador Inmobiliaria",email:"web@example.test",
    contacto:"email", mostrar_nosotros:false, favicon_url:origin+"/demo/mirador.svg"});
  const change = (version,accion,config) => runWithContext(ctx,tx=>writeSite(tx,ctx.tenantId,ctx.userId,siteChange.parse({version,accion,...(config && {config})})));
  await change(0,"publicar",brand);
  await change(1,"guardar",{...brand,nombre:"Borrador reservado"});
  const base = "/s/"+a.tenant.slug;
  const detail = base+"/propiedades/"+a.tenant.slug+"-0";
  for (let i=0;i<50;i++) {
    if(web.exitCode !== null) throw new Error("No se pudo iniciar Next");
    if(await fetch(origin).then(()=>true,()=>false)) break;
    await wait(200);
  }
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  browser = await chromium.launch({executablePath:existsSync(chrome)?chrome:undefined});
  const page = await browser.newPage({viewport:{width:1366,height:850}});
  for(const [name,path] of [["inicio",base],["catalogo",base+"/propiedades"],["ficha",detail]]) {
    await page.goto(origin+path,{waitUntil:"networkidle"});
    const measures = [];
    for (let i=0;i<3;i++) {
      sql=0;
      const response=await page.goto(origin+path,{waitUntil:"networkidle"});
      assert.equal(response.status(),200);
      assert((await response.text()).includes("Mirador Inmobiliaria"));
      measures.push(await page.evaluate(()=>{
        const nav=performance.getEntriesByType("navigation")[0];
        return {bytes:nav.encodedBodySize,ttfb:Math.round(nav.responseStart),
          fcp:Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime)};
      }));
      measures.at(-1).sql=sql;
    }
    console.log("Medición",name,JSON.stringify(measures));
    await page.screenshot({path:join(out,name+".png")});
    if(name==="ficha") await page.locator(".property-inquiry").screenshot({path:join(out,"consulta.png")});
  }
  for(const width of [360,390,768,1024,1440]) {
    await page.setViewportSize({width,height:840});
    await page.goto(origin+base);
    await page.waitForLoadState("networkidle");
    assert.equal(await page.getByText("Borrador reservado").count(),0);
    assert.equal(await page.locator('a[href$="#nosotros"]').count(),0);
    assert.equal(await page.locator('link[rel="icon"]').getAttribute("href"),brand.favicon_url);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Ancho "+width);
    if(width===360) {
      await page.screenshot({path:join(out,"movil.png")});
      await page.getByRole("button",{name:"Abrir menú"}).click();
      await page.keyboard.press("Escape");
      await page.getByRole("button",{name:"Abrir menú"}).waitFor();
    }
  }
  const pathB="/s/"+b.tenant.slug;
  assert((await (await fetch(origin+pathB)).text()).includes("Estudio del Valle"));
  const longName="Estudio Inmobiliario del Valle y la Sierra ".repeat(2).trim();
  const { inicioMirador } = await import("../prisma/demo-inmobiliaria/web.ts");
  const photos = origin+"/demo/";
  await db.tenant.update({where:{id:a.tenant.id},data:{martinaHabilitada:true,agentEnabled:true}});
  await db.channelAccount.create({data:{tenantId:a.tenant.id,canal:"web",zernioProfileId:"web:"+a.tenant.id,zernioAccountId:"web:"+a.tenant.id}});
  const full = {...brand,martina:true,mapas:true,whatsapp:"+12025550108",imagen_portada_url:photos+"p05.webp",inicio:inicioMirador(photos+"p06.webp",photos.slice(0,-1))};
  const minimum = siteConfig.parse({nombre:"Estudio del Valle",descripcion:config.descripcion,
    inicio:brand.inicio.map(s=>({...s,visible:["portada","contacto"].includes(s.clave)}))});
  await runWithContext({rol:"admin",tenantId:b.tenant.id,userId:b.admin.id},
    tx=>writeSite(tx,b.tenant.id,b.admin.id,{version:0,accion:"publicar",config:minimum}));
  await db.property.updateMany({where:{tenantId:a.tenant.id,slug:a.tenant.slug+"-1"},
    data:{destacada:true,operacion:"ambos",tipo:"departamento",dormitorios:0,ciudad:"Yerba Buena",titulo:"Estudio con balcón"}});
  await change(2,"publicar",full);
  const noJS=await browser.newPage({javaScriptEnabled:false,viewport:{width:1366,height:850}});
  noJS.setDefaultTimeout(7000);
  const requested=[];
  const serveDemo=route=>{
    const file=new URL(route.request().url()).pathname.split("/").pop();
    requested.push(file);
    return route.fulfill({path:join("prisma/demo-inmobiliaria/assets",file),contentType:"image/webp"});
  };
  await noJS.route(/\/demo\/p0[56]\.webp$/,serveDemo);
  await page.route(/\/demo\/p0[56]\.webp$/,serveDemo);
  await noJS.goto(origin+pathB);
  assert.equal(await noJS.locator("main section").count(),2);
  assert.equal(await noJS.locator(".hero-search,.featured-grid,.quick-links,a[href$='#nosotros']").count(),0);
  assert.equal(await noJS.locator("#contacto form").count(),1);
  assert(!(await noJS.locator("main").innerText()).includes("Mirador"));
  await noJS.goto(origin+base);
  assert.deepEqual(requested,["p05.webp"]);
  assert.equal(await noJS.locator("main section").count(),6);
  assert.equal(await noJS.locator(".featured-grid article").count(),4);
  assert.equal(await noJS.locator(".featured-grid h3").first().innerText(),"Estudio con balcón");
  assert.equal(await noJS.locator("#propiedades h2").innerText(),"Destacadas y recientes");
  assert((await noJS.locator("#nosotros").innerText()).includes("DEMO-041"));
  assert((await noJS.locator("#contacto").innerText()).includes("Camino de las Yungas"));
  await noJS.screenshot({path:join(out,"inicio-completo.png")});
  assert.equal(await noJS.locator(".quick-links,.hero-meta").count(),0);
  assert.equal(await noJS.locator(".hero-search").count(),1);
  assert.equal(await noJS.locator(".featured-heading a").getAttribute("href"),base+"/propiedades");
  await noJS.locator("#tasaciones a").click();
  assert.match(await noJS.locator("textarea").inputValue(),/tasación/);
  const appraisal=noJS.locator("#contacto form");
  await appraisal.locator("[name=nombre]").fill("Tasación sin JavaScript");
  await appraisal.locator("[name=email]").fill("tasacion@example.test");
  await appraisal.locator("[name=ciudad]").fill("Capital");
  await appraisal.locator("[name=direccion]").fill("Centro");
  await appraisal.locator("[name=superficie]").fill("120");
  const [sent]=await Promise.all([
    noJS.waitForResponse(r=>r.request().method()==="POST"&&r.url().startsWith(origin+base),{timeout:16000}),
    appraisal.locator("button").press("Enter",{noWaitAfter:true})
  ]);
  assert.equal(sent.status(),200);
  assert.equal(await db.lead.count({where:{tenantId:a.tenant.id,email:"tasacion@example.test"}}),1);
  await noJS.locator(".contact-success").waitFor({timeout:12000});
  console.log("OK tasación enviada sin JS y guardada una vez");
  await noJS.goto(origin+base);
  await noJS.locator("input[value=alquiler]").check({force:true});
  await noJS.selectOption("select[name=tipo]","monoambiente");
  await noJS.selectOption("select[name=ciudad]","Yerba Buena");
  await noJS.locator(".hero-search button").click();
  await noJS.waitForURL("**/propiedades?**");
  for(const [key,value] of [["tipo","monoambiente"],["ciudad","Yerba Buena"],["op","alquiler"]])
    assert.equal(await noJS.locator("select[name="+key+"]").inputValue(),value);
  assert.equal(await noJS.locator(".property-grid article").count(),1);
  assert.equal(await noJS.locator(".property-grid h3").innerText(),"Estudio con balcón");
  await noJS.setViewportSize({width:360,height:840});
  requested.length=0;
  await noJS.goto(origin+base);
  assert.deepEqual(requested,["p06.webp"]);
  assert(await noJS.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await noJS.screenshot({path:join(out,"inicio-movil.png")});
  const catalog=origin+base+"/propiedades";
  const {webRows,webPhotos}=await import("../prisma/demo-inmobiliaria/web-listings.ts");
  const {readAssets}=await import("../prisma/demo-inmobiliaria/media.ts");
  const pictures=webPhotos(await readAssets());
  for(const item of webRows(new Date("2026-12-01"))) {
    const original=item.id;
    const created=await db.property.create({data:{...item,id:undefined,tenantId:a.tenant.id,
      slug:a.tenant.slug+"-"+item.slug,userId:a.admin.id}});
    for(const image of pictures.filter(p=>p.propertyId===original)) {
      await db.propertyImage.create({data:{tenantId:a.tenant.id,propertyId:created.id,
        storageKey:a.tenant.slug+"-"+image.imageId,orden:image.orden,esPortada:!image.orden,url:photos+image.file}});
    }
  }
  const studio=await db.property.findFirstOrThrow({where:{tenantId:a.tenant.id,slug:a.tenant.slug+"-1"}});
  await db.propertyImage.create({data:{tenantId:a.tenant.id,propertyId:studio.id,storageKey:"studio-"+suffix,
    orden:0,esPortada:true,url:photos+"p01.webp"}});
  await page.route(/\/demo\/p0[1-8]\.webp$/,serveDemo);
  await noJS.route(/\/demo\/p0[1-8]\.webp$/,serveDemo);
  await noJS.goto(catalog+"?pagina=2");
  assert.equal(await noJS.locator(".property-grid article").count(),1);
  await noJS.locator(".filter-toggle-label").click();
  await noJS.selectOption("select[name=op]","alquiler");
  await noJS.selectOption("select[name=moneda]","ARS");
  await noJS.locator("input[name=max]").fill("350000");
  await noJS.locator("form button").click();
  await noJS.waitForURL(/max=350000/);
  assert.equal(await noJS.locator(".property-grid article").count(),1);
  assert.match(await noJS.locator(".card-price").innerText(),/ARS.*310.*000/);
  page.setDefaultTimeout(8000);
  await page.setViewportSize({width:1366,height:880});
  await page.goto(catalog,{waitUntil:"networkidle"});
  assert.equal(await page.locator(".property-grid article").count(),12);
  await page.screenshot({path:join(out,"catalogo-ampliado.png")});
  assert((await page.locator(".card-placeholder").count())>0);
  const gallery=page.locator('[id$="-w01"]');
  await gallery.getByRole("button",{name:"Foto siguiente"}).click();
  assert.equal(await gallery.locator(".photo-count").innerText(),"2 / 3");
  await gallery.getByRole("button",{name:"Foto anterior"}).click();
  await gallery.locator("h3 a").click();
  assert.equal(await page.locator(".detail-heading h1").count(),1);
  assert(await page.locator(".detail-highlights").isVisible());
  assert.equal(await page.locator(".inquiry-property").count(),0);
  await page.locator('.viewer [aria-label="Foto 2"]').click();
  await page.locator('.viewer [aria-label="Ampliar foto"]').click();
  await page.getByRole("button",{name:"Acercar"}).click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator('.photo-strip [aria-pressed=true]').getAttribute("aria-label"),"Foto 2");
  assert(await page.locator('.viewer [aria-label="Ampliar foto"]').evaluate(el=>el===document.activeElement));
  await page.locator(".detail-tools button[aria-pressed]").click();
  assert.match(await page.locator(".contact-alternative .wa-link").getAttribute("href"),/wa.me.*propiedades/);
  for(const width of [360,390,768,1024,1440]){
    await page.setViewportSize({width,height:840});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Ficha "+width);
    if(width===360)await page.screenshot({path:join(out,"ficha-movil.png")});
  }
  await page.setViewportSize({width:360,height:840});
  await page.emulateMedia({forcedColors:"active",reducedMotion:"reduce"});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const consult=await page.locator(".mobile-inquiry .wa-link").boundingBox();
  const chat=await page.locator(".chat-launcher").boundingBox();
  assert(consult.x+consult.width<=chat.x,"WhatsApp y Martina se superponen");
  assert.equal(await page.locator(".site-header").count(),1);
  await page.locator(".mobile-inquiry .wa-link").click({trial:true});
  await page.locator(".chat-launcher").click({trial:true});
  await page.emulateMedia({forcedColors:"none",reducedMotion:"no-preference"});
  await page.locator(".chat-launcher").click();
  const message="¿Aceptan mascotas?";
  await page.getByLabel("Mensaje para Martina").fill(message);
  // La API encola el mensaje. El sondeo puede reemplazar "Enviado" antes de la siguiente lectura.
  const accepted=page.waitForResponse(r=>r.url().endsWith("/chat/mensajes") && r.request().method()==="POST" && r.ok());
  await page.getByRole("button",{name:"Enviar mensaje",exact:true}).click();
  const outgoing=(await accepted).request().postDataJSON();
  const event=await db.channelWebhookEvent.findFirstOrThrow({
    where:{zernioEventId:{endsWith:":"+outgoing.id}},select:{payload:true}
  });
  assert.equal(event.payload.message.text,message);
  assert.equal(event.payload.account.id,"web:"+a.tenant.id);
  await page.locator(".chat-panel [role=status]").filter({hasText:/^(Enviado|En línea)$/}).waitFor();
  assert.equal(await page.getByLabel("Mensaje para Martina").inputValue(),"");
  const cookie=(await page.context().cookies()).find(c=>c.name.startsWith("cubiko_chat_"));
  assert(cookie?.httpOnly);
  await page.getByRole("button",{name:"Cerrar chat"}).click();
  const inquiry=page.locator(".property-inquiry");
  assert.equal(await inquiry.locator("select:visible").count(),0);
  assert.equal(await inquiry.locator("input:visible:not([name=website]),textarea:visible").count(),4);
  await inquiry.locator("summary").click();
  await inquiry.locator('[name="motivo"]').selectOption("visita");
  await inquiry.locator('[name="nombre"]').fill("Visitante de prueba");
  await inquiry.locator("button").click();
  await inquiry.getByText(/Dejanos tu email/).waitFor();
  assert.equal(await inquiry.locator('[name="nombre"]').inputValue(),"Visitante de prueba");
  await inquiry.locator('[name="email"]').fill("prueba@example.test");
  await inquiry.locator("button").click();
  await inquiry.getByText(/Recibimos tu pedido/).waitFor();
  assert.equal(await db.lead.count({where:{tenantId:a.tenant.id,email:"prueba@example.test"}}),1);
  await page.goto(origin+base+"/favoritos");
  await page.locator(".property-card").waitFor();
  await page.goto(origin+pathB+"/favoritos",{waitUntil:"networkidle"});
  assert.equal(await page.locator(".property-card").count(),0);
  await page.setViewportSize({width:1366,height:880});
  await page.goto(catalog,{waitUntil:"networkidle"});
  await page.getByRole("button",{name:"Mapa",exact:true}).click();
  await page.route("https://*.openstreetmap.org/**",r=>r.abort());
  await page.getByRole("button",{name:"Cargar mapa de OpenStreetMap"}).click();
  await page.locator(".property-pin").first().waitFor();
  await page.getByRole("button",{name:"Lista",exact:true}).click();
  console.log("OK visor, teclado, favoritos A/B, WhatsApp y mapa sin red");
  await page.getByRole("link",{name:"Página 2",exact:true}).click();
  await page.waitForURL(/pagina=2/);
  assert.equal(await page.locator(".property-grid article").count(),1);
  await page.locator(".property-grid h3 a").click();
  await page.locator(".back-link a").click();
  await page.waitForURL(/pagina=2#prop-/);
  assert.equal(await page.locator(".property-grid article").count(),1);
  await page.goto(catalog+"?op=venta",{waitUntil:"networkidle"});
  const specific=page.locator(".property-grid h3 a").nth(6);
  await specific.scrollIntoViewIfNeeded();
  const y=await page.evaluate(()=>window.scrollY);
  await specific.click();
  await page.locator(".back-link a").click();
  await page.waitForLoadState("networkidle");
  assert(Math.abs((await page.evaluate(()=>window.scrollY))-y)<8,"Restaurar posición de la búsqueda");
  assert.equal(await page.locator("[name=op]").inputValue(),"venta");
  await page.goto(origin+detail+"?volver=https%3A%2F%2Fexample.test");
  assert.equal(await page.locator(".back-link a").getAttribute("href"),base+"/propiedades");
  await page.goto(catalog,{waitUntil:"networkidle"});
  await page.selectOption("[name=sort]","price-asc");
  await page.waitForURL(/sort=price-asc/);
  assert.match(await page.locator(".card-price").first().innerText(),/ARS.*390.*000/);
  await page.selectOption("[name=sort]","");
  await page.waitForURL(catalog);
  const search=page.locator("[name=q]");
  await page.route("**/catalogo?**",async route=>{
    const term=new URL(route.request().url()).searchParams.get("q");
    if(term==="fallo") return route.fulfill({status:503,body:"Error"});
    if(term==="Casa") await wait(1000);
    return route.continue().catch(()=>{});
  });
  const slow=page.waitForRequest(req=>req.url().includes("catalogo?q=Casa"));
  await search.fill("Casa");
  await slow;
  await search.fill("Estudio");
  await page.waitForURL(/q=Estudio/);
  await wait(1100);
  assert.equal(await page.locator(".property-grid h3").innerText(),"Estudio con balcón");
  await page.reload({waitUntil:"networkidle"});
  assert.equal(await search.inputValue(),"Estudio");
  await page.getByRole("link",{name:"Quitar Buscar"}).click();
  await page.waitForURL(catalog);
  await search.fill("fallo");
  await page.getByRole("alert").filter({hasText:"No pudimos actualizar"}).waitFor();
  await page.unroute("**/catalogo?**");
  await page.getByRole("link",{name:"Reintentar"}).click();
  await page.getByText("No se encontraron propiedades").waitFor();
  for(const width of [360,390,768,1024,1440]) {
    await page.setViewportSize({width,height:840});
    await page.goto(catalog,{waitUntil:"networkidle"});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Catálogo "+width);
    if(width===360) {
      assert(!await page.locator(".filter-panel").isVisible());
      await page.screenshot({path:join(out,"catalogo-movil.png")});
      await page.locator(".filter-toggle-label").click();
      await page.locator("select[name=tipo]").selectOption("monoambiente");
      await page.locator("#filters button").click();
      await page.waitForURL(/tipo=monoambiente/);
      assert.equal(await page.locator(".property-grid article").count(),2);
    }
  }
  console.log("OK catálogo SSR, precios, sin JS, carrusel, retorno, demora, error y filtros móviles");
  await noJS.close();
  console.log("OK sin JS, portada responsive, destacado, ciudad, monoambiente, motivo y sitio vacío");
  await change(3,"publicar",{...full,color_primario:"#fcfdfd",nombre:longName});
  await page.setViewportSize({width:360,height:820});
  await page.goto(origin+base);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if (process.argv.includes("--panel")) {
    const ui = "http://127.0.0.1:56433";
    panel = spawn(process.execPath, ["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","56433"], {
      cwd:"../app-dashboard", stdio:"inherit", env:{...process.env,NODE_ENV:"production",API_URL:api,PUBLIC_SITE_URL:origin}
    });
    for(let i=0;i<50;i++) {
      if(panel.exitCode !== null) throw new Error("No se pudo iniciar el panel");
      if(await fetch(ui+"/ingresar").then(()=>true,()=>false)) break;
      await wait(200);
    }
    const context=await browser.newContext({serviceWorkers:"block"});
    const login=await context.request.post(api+"/v1/auth/login",{data:{email:a.admin.email,password:TEST_PASSWORD}});
    assert.equal(login.status(),200);
    const edit=await context.newPage();
    await edit.route("**/*",route=>new URL(route.request().url()).hostname==="127.0.0.1"?route.continue():route.abort());
    await edit.route(/\/demo\/p0[56]\.webp$/,serveDemo);
    edit.setDefaultTimeout(8000);
    await edit.goto(ui+"/configuracion?seccion=mi-inmobiliaria");
    await edit.getByRole("link",{name:/Datos de la inmobiliaria/}).click();
    await edit.getByLabel("WhatsApp", {exact:true}).fill("+12025550109");
    await edit.getByLabel("Dirección", {exact:true}).fill("Calle de prueba 123");
    assert.equal(await edit.locator('[name=logo_alt],[name=portada_alt],[name=logo_claro_url],[name=horarios],input[type=url]').count(),0);
    await edit.getByLabel("Ciudad",{exact:true}).fill("Yerba Buena");
    await edit.locator('input[type=file][aria-label="Subir logo"]').setInputFiles(join("prisma/demo-inmobiliaria/assets","p05.webp"));
    await edit.getByAltText("Logo actual").waitFor();
    assert.match(await edit.getByAltText("Logo actual").getAttribute("src"),/^data:image/);
    await edit.getByRole("button",{name:"Guardar datos"}).click();
    await edit.getByText("Datos guardados como borrador.",{exact:true}).waitFor();
    await edit.reload();
    assert.equal(await edit.getByLabel("WhatsApp",{exact:true}).inputValue(),"+12025550109");
    assert.match(await edit.getByAltText("Logo actual").getAttribute("src"),/^data:image/);
    assert.equal((await (await fetch(api+"/v1/public/sites/"+a.tenant.slug)).json()).site.whatsapp,full.whatsapp);
    await edit.getByAltText("Portada actual").waitFor();
    for (const width of [360,768,1366]) {
      await edit.setViewportSize({width,height:860});
      assert(await edit.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Perfil "+width);
      assert(await edit.locator("fieldset").first().evaluate(el=>el.scrollWidth<=el.clientWidth+1),"Campos "+width);
    }
    await edit.screenshot({path:join(out,"inmobiliaria.png"),fullPage:true});
    await edit.goto(ui+"/mi-sitio");
    const name=edit.locator("#site-name");
    await edit.screenshot({path:join(out,"formulario.png"),fullPage:true});
    await name.fill("Nombre de prueba");
    await edit.getByRole("button",{name:"Inicio",exact:true}).click();
    await edit.locator("summary").filter({hasText:"Portada"}).click();
    await edit.getByLabel("Título de Portada").fill("Tu casa en los cerros");
    await edit.getByRole("button",{name:"Subir Nosotros"}).click();
    await edit.getByRole("switch",{name:"Mostrar Tasaciones"}).click();
    await edit.getByRole("button",{name:"Guardar borrador"}).click();
    await edit.getByText("Borrador guardado.").waitFor();
    assert.equal((await (await fetch(api+"/v1/public/sites/"+a.tenant.slug)).json()).site.nombre,longName);
    assert.equal(await name.inputValue(),"Nombre de prueba");
    await edit.getByRole("button",{name:"Vista previa",exact:true}).click();
    const frame=edit.frameLocator("iframe[title='Vista previa del sitio']");
    await frame.locator("#portada").waitFor();
    assert.match(await frame.locator("#portada").innerText(),/Tu casa en los cerros/i);
    await edit.keyboard.press("Escape");
    await edit.getByRole("button",{name:"Publicar cambios"}).click();
    await edit.getByText("Sitio publicado.",{exact:true}).waitFor();
    assert((await (await fetch(origin+base)).text()).includes("Nombre de prueba"));
    const published=(await (await fetch(api+"/v1/public/sites/"+a.tenant.slug)).json()).site;
    assert.match(published.logo_url,/\/media\//);
    assert.equal(published.logo_claro_url,null);
    assert.equal(published.logo_alt,"Nombre de prueba");
    assert.equal(published.portada_alt,"Portada de Nombre de prueba en Yerba Buena");
    assert.equal(published.inicio.at(-1).horarios,full.inicio.at(-1).horarios);
    assert.equal(published.inicio[0].imagen_movil_url,full.inicio[0].imagen_movil_url);
    assert.equal(published.whatsapp,"+12025550109");
    assert.equal(published.direccion,"Calle de prueba 123");
    assert.equal(published.inicio[0].titulo,"Tu casa en los cerros");
    assert.deepEqual(published.inicio.map(s=>s.clave),["portada","nosotros","destacadas","servicios","contacto"]);
    assert.equal(published.inicio.at(-1).sucursales.length,2);
    await edit.getByRole("button",{name:"Retirar sitio"}).click();
    await edit.getByText("Sitio retirado de la web.").waitFor();
    await context.close();
    console.log("OK guardar, publicar y retirar desde el panel");
  } else await change(4,"retirar");
  for (const path of [base,base+"/propiedades",detail,base+"/sitemap.xml"]) {
    const res=await fetch(origin+path,{headers:{"User-Agent":"Googlebot"}});
    assert.equal(res.status,404,path);
  }
  const sitemap=await (await fetch(origin+"/sitemap.xml")).text();
  assert(!sitemap.includes(base) && sitemap.includes(pathB));
  console.log("OK A/B, SSR, retiro y sitemap",out);
} finally {
  await browser?.close();
  panel?.kill();
  web.kill();
  server.close();
  await db.$disconnect();
  await getPrisma().$disconnect();
}
