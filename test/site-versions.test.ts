import { describe, it, expect } from "vitest";
import request from "supertest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";
import { runWithContext } from "../src/lib/prisma.js";

describe.runIf(DB_AVAILABLE)("Web gestionada por inmobiliaria", () => {
  const app = buildTestApp();
  const endpoint = "/v1/tenants/current/site";
  async function session(email: string) {
    const browser = request.agent(app);
    const login = await browser.post("/v1/auth/login").send({email,password:TEST_PASSWORD}).expect(200);
    const csrf = login.body.csrf_token;
    return { get: () => browser.get(endpoint),
      put: (payload: object) => browser.put(endpoint).set("x-csrf-token",csrf).send(payload),
      legacy: (payload: object) => browser.patch("/v1/tenants/current").set("x-csrf-token",csrf).send(payload) };
  }
  const config = { nombre:"Marca A", descripcion:"Casas y locales en el centro de la ciudad.", color_primario:"#fafafa" };
  const url = "/v1/public/sites/web-a";

  it("guarda el perfil sin cambiar la modalidad, publicar ni perder otras secciones", async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("web-a");
    const b = await seedTenantWithUsers("web-b");
    const admin = await session(a.admin.email);
    const other = await session(b.admin.email);
    const seller = await session(a.agente.email);
    const perfil = { nombre: "Perfil A", ciudad: "Tucumán", whatsapp: "+12025550108", direccion: "Centro 123",
      imagen_movil_url: "https://example.test/movil.webp", horarios: "9 a 18" };
    const save = { version: 0, accion: "perfil", perfil };
    await seller.put(save).expect(403);
    await seller.get().query({vista:"perfil"}).expect(403);
    await admin.put({...save,perfil:{...perfil,whatsapp:"abc"}}).expect(400);
    await admin.put({...save,perfil:{...perfil,mapas:true}}).expect(400);
    await admin.put(save).expect(200);
    await admin.put(save).expect(409);
    const tenant = await adminDb().tenant.findUniqueOrThrow({where:{id:a.tenant.id}});
    expect(tenant.configSitio ?? {}).not.toHaveProperty("website_mode");
    expect((await other.get()).body.version).toBe(0);
    await request(app).get(url).expect(404);
    const initial = (await admin.get().query({vista:"perfil"}).expect(200)).body;
    expect(initial.config).toMatchObject({logo_alt:"Perfil A", portada_alt:"Portada de Perfil A en Tucumán"});
    const light = "https://example.test/logo-claro.png";
    await admin.put({version:1,accion:"publicar",config:{...config,logo_claro_url:light}}).expect(200);
    await admin.put({...save,version:2,perfil:{nombre:"Edición",whatsapp:""}}).expect(200);
    const draft = (await admin.get()).body;
    expect(draft.config).toMatchObject({nombre:"Edición",whatsapp:"",color_primario:config.color_primario});
    expect(draft.config).toMatchObject({logo_alt:"Edición",portada_alt:"Portada de Edición en Tucumán",logo_claro_url:light});
    await admin.put({...save,version:3,perfil:{nombre:"Edición",logo_url:"https://example.test/unico.png"}}).expect(200);
    const updated = (await admin.get().query({vista:"perfil"}).expect(200)).body;
    expect(updated.config.logo_claro_url).toBe("");
    expect(updated.images.logo).toBe("https://example.test/unico.png");
    expect((await other.get().query({vista:"perfil"})).body.images.logo).toBe("");
    expect(draft.config.inicio).toEqual(expect.arrayContaining([
      expect.objectContaining({clave:"portada",imagen_movil_url:perfil.imagen_movil_url}),
      expect.objectContaining({clave:"contacto",horarios:"9 a 18"})
    ]));
    expect((await request(app).get(url).expect(200)).body.site).toMatchObject({nombre:config.nombre,whatsapp:perfil.whatsapp});
  });

  it("migra la publicación anterior, separa borrador, marca y exportación y serializa escrituras", async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("web-a");
    const b = await seedTenantWithUsers("web-b");
    const admin = await session(a.admin.email);
    const other = await session(b.admin.email);
    const seller = await session(a.agente.email);
    await admin.legacy({website_mode:"managed",config_sitio:{descripcion:config.descripcion},site_published:true}).expect(200);
    await seller.get().expect(403);
    const save = {version:0,accion:"guardar",config};
    await seller.put(save).expect(403);
    await admin.put({...save,config:{...config,logo_url:"javascript:alert(1)"}}).expect(400);
    await admin.put({...save,config:{...config,css:"private"}}).expect(400);
    expect((await Promise.all([admin.put(save),admin.put(save)])).map(r=>r.status).sort()).toEqual([200,409]);
    expect((await admin.get().expect(200)).body).toMatchObject({version:1,publicada:0,config});
    expect((await other.get().expect(200)).body).toMatchObject({version:0,publicada:null,history:[]});
    await other.put({version:0,accion:"restaurar",origen:1}).expect(404);
    for (const path of [url,url+"/export"]) {
      const {body}=await request(app).get(path).expect(200);
      expect(body.site.nombre).toBe(a.tenant.nombre);
      expect(JSON.stringify(body)).not.toContain("Marca A");
    }
    await admin.legacy({config_sitio:{descripcion:config.descripcion}}).expect(409);
    await admin.put({version:1,accion:"publicar",config}).expect(200);
    await other.put({version:0,accion:"publicar",config:{...config,nombre:"Marca B"}}).expect(200);
    await admin.put({version:2,accion:"guardar",config:{...config,nombre:"Privada"}}).expect(200);
    await admin.legacy({website_mode:"custom"}).expect(200);
    expect((await request(app).get(url).expect(200)).body.site).toMatchObject(config);
    expect((await request(app).get(url+"/export").expect(200)).body.site).toMatchObject(config);
    expect((await request(app).get("/v1/public/sites/web-b").expect(200)).body.site.nombre).toBe("Marca B");
    const tenant = await adminDb().tenant.findUniqueOrThrow({where:{id:a.tenant.id}});
    expect(tenant.nombre).toBe(a.tenant.nombre);
    expect(JSON.stringify(tenant)).not.toContain("Privada");
    for (const rol of ["agente","agent","export","public","auth","community"] as const)
      expect(await runWithContext({tenantId:a.tenant.id,rol},tx=>tx.siteRevision.count())).toBe(0);
    expect(await runWithContext({tenantId:b.tenant.id,rol:"admin",userId:b.admin.id},
      tx=>tx.siteRevision.count({where:{tenantId:a.tenant.id}}))).toBe(0);
    await admin.put({version:3,accion:"restaurar",origen:0}).expect(200);
    expect((await admin.get()).body.config.nombre).toBe(a.tenant.nombre);
    expect((await request(app).get(url)).body.site.nombre).toBe("Marca A");
    await admin.put({version:4,accion:"retirar"}).expect(200);
    for (const path of [url,url+"/properties",url+"/export"]) await request(app).get(path).expect(404);
    await adminDb().tenant.update({where:{id:b.tenant.id},data:{estado:"suspendido"}});
    await request(app).get("/v1/public/sites/web-b").expect(404);
    expect((await request(app).get("/v1/public/sites")).body.data).toEqual([]);
  });

  it("conserva la publicación heredada al editar los datos de una web propia", async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("web-a");
    const admin = await session(a.admin.email);
    await admin.legacy({config_sitio:{descripcion:config.descripcion},site_published:true}).expect(200);
    await admin.legacy({website_mode:"custom"}).expect(200);
    await admin.legacy({nombre:"Marca externa",config_sitio:{descripcion:"Información exclusiva para el sitio propio."}}).expect(200);
    expect((await request(app).get(url).expect(200)).body.site.nombre).toBe(a.tenant.nombre);
    expect((await admin.get()).body.config.nombre).toBe(a.tenant.nombre);
  });

  it("valida, ordena y oculta secciones sin perder el contenido del editor", async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("web-a");
    const admin = await session(a.admin.email);
    const { inicio } = (await admin.get().expect(200)).body.config;
    expect(inicio).toHaveLength(6);
    const publish = (sections:object[])=>admin.put({ version:0, accion:"publicar", config:{ ...config, inicio:sections } });
    await publish(inicio.slice(1)).expect(400);
    await publish([inicio[1],...inicio.slice(1)]).expect(400);
    for (const patch of [{imagen_movil_url:"javascript:alert(1)"},{oscurecimiento:100},{html:"script"}]) {
      await publish([{...inicio[0],...patch},...inicio.slice(1)]).expect(400);
    }
    inicio[3].items[0].icono="externo";
    await publish(inicio).expect(400);
    inicio[3].items[0].icono="llave";
    inicio[5].visible=false;
    await publish(inicio).expect(409);
    inicio[5].visible=true;
    inicio[2].visible=false;
    inicio[2].historia="Texto institucional oculto";
    inicio.reverse();
    await publish(inicio).expect(200);
    for (const path of [url,url+"/export"]) {
      const {body}=await request(app).get(path).expect(200);
      expect(body.site.inicio.map((s:{clave:string})=>s.clave)).toEqual(["contacto","tasaciones","servicios","destacadas","portada"]);
      expect(body.site.mostrar_nosotros).toBe(false);
      expect(JSON.stringify(body)).not.toContain("Texto institucional oculto");
    }
    expect((await admin.get()).body.config.inicio).toEqual(inicio);
    await admin.put({version:1,accion:"guardar",config:{...config,mostrar_nosotros:false}}).expect(200);
    expect((await admin.get()).body.config.inicio).toEqual(inicio);
  });

  it("filtra el inventario comercial en listado, ficha, exportación y RLS", async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("web-a");
    const admin = await session(a.admin.email);
    expect((await admin.get()).body.config.plantilla).toBe("actual");
    await admin.put({version:0,accion:"guardar",config}).expect(200);
    await request(app).get(url).expect(404);
    await admin.put({version:1,accion:"publicar",config:{...config,descripcion:""}}).expect(409);
    await admin.put({version:1,accion:"publicar",config}).expect(200);
    const tenantId=a.tenant.id;
    for (const estado of ["disponible","pausado","reservado","borrador","vendida","alquilada","privado","proximamente","oficina"] as const) {
      const prop=await adminDb().property.create({data:{tenantId,userId:a.admin.id,titulo:estado,slug:"web-"+estado,
        operacion:"venta",tipo:"casa",precio:100,notas:"Privado",administrationOnly:estado==="oficina",
        estado:estado==="oficina"?"disponible":estado}});
      await request(app).get(url+"/properties/"+prop.slug).expect(estado==="disponible"?200:404);
    }
    for(const path of ["/properties","/export"]) {
      const {body}=await request(app).get(url+path).expect(200);
      expect((body.data ?? body.properties).map((p:{titulo:string})=>p.titulo)).toEqual(["disponible"]);
      expect(JSON.stringify(body)).not.toMatch(/Privado|tenantId|userId/);
    }
    expect(await runWithContext({rol:"public",tenantId},async tx=>{
      await tx.$executeRaw`SELECT set_config('app.public_site','1',true)`;
      return tx.property.count();
    })).toBe(1);
  });
});
