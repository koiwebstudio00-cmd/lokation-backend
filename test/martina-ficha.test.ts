import { operar } from "../scripts/operacion-crm.js";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";
import { dispatchAgentMessage } from "../src/modules/agent/dispatch.service.js";
import { runWithContext } from "../src/lib/prisma.js";

describe.runIf(DB_AVAILABLE)("Ficha comercial de Martina", () => {
  const app = buildTestApp();
  const turno = "a".repeat(64);
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: typeof a;
  let key: string, otraKey: string, hilo: string, lead: string;
  let canal: string;

  async function sesion(email: string) {
    const browser = request.agent(app);
    const login = await browser.post("/v1/auth/login").send({ email, password: TEST_PASSWORD });
    return { browser, csrf: String(login.body.csrf_token) };
  }
  async function credencial(email: string) {
    const { browser, csrf } = await sesion(email);
    const res = await browser.post("/v1/integrations/api-keys").set("x-csrf-token", csrf)
      .send({ nombre: "Prueba Martina", scopes: ["agent:read", "agent:write"] }).expect(201);
    return String(res.body.key);
  }
  const guardar = (cambios: unknown[], clave = key) => request(app).post(`/v1/agent/conversations/${hilo}/ficha`)
    .set("x-api-key", clave).send({ turn_id: turno, cambios });
  const cambio = (campo: string, valor: unknown, cita: string, id = "entrada-1") =>
    ({ campo, valor, cita, mensaje_proveedor_id: id });
  beforeEach(async () => {
    await truncateAll();
    [a, b] = await Promise.all([seedTenantWithUsers("ficha-a"), seedTenantWithUsers("ficha-b")]);
    await adminDb().tenant.updateMany({ data: { agentEnabled: true, configSitio: { url_publica: "https://ficha.example" } } });
    [key, otraKey] = await Promise.all([credencial(a.admin.email), credencial(b.admin.email)]);
    const cuenta = await adminDb().channelAccount.create({ data: { tenantId: a.tenant.id, canal: "whatsapp",
      zernioProfileId: "perfil", zernioAccountId: "cuenta", conectadaPor: a.admin.id } });
    canal = cuenta.id;
    const abierta = await request(app).post("/v1/agent/conversations").set("x-api-key", key)
      .send({ canal: "whatsapp", canal_ref: "5493800000000", channel_account_id: canal,
        provider_conversation_id: "hilo-externo" }).expect(201);
    hilo = abierta.body.conversation.id;
    lead = abierta.body.lead.id;
    await request(app).post(`/v1/agent/conversations/${hilo}/messages`).set("x-api-key", key).send({ mensajes: [
      { rol: "lead", contenido: "Busco casa con patio hasta USD 90000", provider_message_id: "entrada-1", meta: { turn_id: turno } },
      { rol: "lead", contenido: "Puedo llegar a 95000", provider_message_id: "entrada-2", meta: { turn_id: turno } },
      { rol: "lead", contenido: "La zona ya me da igual", provider_message_id: "entrada-3", meta: { turn_id: turno } }
    ] }).expect(201);
  });

  it("protege una corrección, conserva evidencia posterior y permite liberar sin inventar mensajes", async () => {
    const ruta = "/v1/leads/" + lead + "/ficha";
    const admin = await sesion(a.admin.email);
    const vendedor = await sesion(a.agente.email);
    const otro = await sesion(b.admin.email);
    const cuerpo = {campo:"presupuesto_max",accion:"corregir",valor:91000,motivo:"Llamada",version:0};
    const editar = (s: typeof admin, body:object) => s.browser.patch(ruta).set("x-csrf-token",s.csrf).send(body);
    await editar(admin,cuerpo).expect(403);
    await adminDb().tenant.update({where:{id:a.tenant.id},data:{crmFichaEditable:true,crmLectura:true}});
    await editar(otro,cuerpo).expect(404);
    await editar(vendedor,cuerpo).expect(404);
    await editar(admin,{...cuerpo,campo:"estado"}).expect(400);
    await editar(admin,{...cuerpo,busqueda_id:b.tenant.id}).expect(404);
    await guardar([cambio("presupuesto_max",90000,"90000"),cambio("moneda","USD","USD"),
      cambio("operacion","comprar","Busco casa")]).expect(200);
    const respuestas = await Promise.all([editar(admin,cuerpo),editar(admin,cuerpo)]);
    expect(respuestas.map(r=>r.status).sort()).toEqual([200,409]);
    const respuesta = await guardar([cambio("presupuesto_max",95000,"95000","entrada-2"),
      cambio("zonas",null,"La zona ya me da igual","entrada-3")]).expect(200);
    expect(respuesta.body.ficha.presupuesto_max).toBe(91000);
    const rapida = (await admin.browser.get(ruta+"/rapida").expect(200)).body;
    expect(rapida.datos.presupuesto_max).toBe(91000);
    expect(rapida.fuentes.presupuesto_max).toMatchObject({origen:"Equipo",actor:a.admin.nombre,motivo:"Llamada"});
    expect(rapida.falta).not.toContain("zonas");
    const detalle = (await admin.browser.get(ruta).expect(200)).body;
    expect(detalle.rapida).toEqual(rapida);
    expect(detalle.historial).toHaveLength(5);
    expect(detalle.ediciones).toHaveLength(1);
    await operar(adminDb(),a.tenant.id,"revertir");
    const clasica=(await admin.browser.get(ruta+"/rapida").expect(200)).body;
    expect(clasica.editable).toBe(false);
    expect(clasica.datos.presupuesto_max).toBe(91000);
    await editar(admin,{...cuerpo,version:1}).expect(403);
    await operar(adminDb(),a.tenant.id,"lectura");
    await operar(adminDb(),a.tenant.id,"edicion");
    const principal = () => adminDb().martinaBusqueda.findFirstOrThrow({where:{leadId:lead,principal:true}});
    expect((await principal()).criterios).toMatchObject({presupuesto_max:91000});
    await editar(admin,{...cuerpo,accion:"liberar",valor:null,version:1}).expect(200);
    expect((await principal()).criterios).toMatchObject({presupuesto_max:95000});
    const libre = (await admin.browser.get(ruta).expect(200)).body;
    expect(libre.actual.presupuesto_max).toBe(95000);
    expect(libre.rapida.fuentes.presupuesto_max).toMatchObject({origen:"Interesado",cita:"95000"});
    expect(libre.ediciones).toHaveLength(2);
    expect(await runWithContext({rol:"admin",tenantId:b.tenant.id,userId:b.admin.id},tx =>
      tx.leadFichaEdicion.count({where:{leadId:lead}}))).toBe(0);
    await expect(runWithContext({rol:"agent",tenantId:a.tenant.id},tx =>
      tx.leadFichaEdicion.create({data:{tenantId:a.tenant.id,leadId:lead,actorId:a.admin.id,
        campo:"urgencia",accion:"corregir",valor:"Alta",version:3,motivo:"No autorizado"}}))).rejects.toThrow();
  });

  it("separa búsquedas, temperatura, compromiso y aportes sin hilo", async () => {
    const tenantId = a.tenant.id;
    await adminDb().tenant.update({where:{id:tenantId},data:{crmFichaEditable:true,crmLectura:true}});
    await adminDb().lead.update({where:{id:lead},data:{assignedTo:a.agente.id}});
    const admin = await sesion(a.admin.email);
    const vendedor = await sesion(a.agente.email);
    const ruta = "/v1/leads/" + lead + "/ficha";
    const editor = (url:string, body:object) => vendedor.browser.patch(url).set("x-csrf-token",vendedor.csrf)
      .send({motivo:"Confirmado por teléfono",accion:"corregir",version:0,...body});
    await guardar([cambio("moneda","USD","USD"),cambio("presupuesto_max",90000,"90000"),
      cambio("operacion","comprar","Busco casa")]).expect(200);
    await adminDb().conversation.update({where:{id:hilo},data:{vendedorId:a.agente.id,estado:"humano"}});
    const extra = await adminDb().martinaBusqueda.create({data:{tenantId,leadId:lead,conversationId:hilo,nombre:"Alquiler",
      criterios:{operacion:"alquilar",moneda:"ARS",presupuesto_max:600000},siguientePaso:"Visitar",fechaPaso:new Date("2026-12-20")}});
    await editor(ruta,{busqueda_id:extra.id,campo:"presupuesto_max",valor:650000}).expect(200);
    await editor(ruta,{campo:"temperatura",valor:"caliente",version:1}).expect(200);
    const rapida = (await admin.browser.get(ruta+"/rapida").query({busqueda_id:extra.id}).expect(200)).body;
    expect(rapida).toMatchObject({datos:{moneda:"ARS",presupuesto_max:650000,temperatura:"caliente"},paso:"Visitar",fecha:"2026-12-20"});
    expect((await admin.browser.get(ruta).expect(200)).body.rapida.datos).toMatchObject({moneda:"USD",presupuesto_max:90000});
    const tablero = await admin.browser.get("/v1/leads/pipeline?temperatura=caliente").expect(200);
    expect(tablero.body.columnas.flatMap((c:{tarjetas:unknown[]})=>c.tarjetas)).toContainEqual(
      expect.objectContaining({id:lead,temperatura:"caliente",presupuestoMax:90000,otrasBusquedas:1}));
    const busquedas = "/v1/leads/"+lead+"/busquedas";
    await vendedor.browser.patch(busquedas+"/"+extra.id).set("x-csrf-token",vendedor.csrf)
      .send({siguiente_paso:"Enviar ubicación"}).expect(204);
    await editor(ruta,{campo:"temperatura",valor:null,version:2}).expect(200);
    await editor(ruta,{campo:"presupuesto_max",accion:"liberar",busqueda_id:extra.id,version:3}).expect(200);
    const recuperada = (await vendedor.browser.get(ruta+"/rapida").query({busqueda_id:extra.id}).expect(200)).body;
    expect(recuperada).toMatchObject({datos:{presupuesto_max:600000,moneda:"ARS"},paso:"Enviar ubicación"});
    expect((await admin.browser.get(ruta+"/rapida").expect(200)).body.datos.temperatura).toBeNull();
    const manual = await adminDb().lead.create({data:{tenantId,nombre:"Ana",canal:"manual",mensaje:"Consulta",assignedTo:a.agente.id}});
    const url = "/v1/leads/"+manual.id+"/ficha";
    await editor(url,{campo:"operacion",valor:"tasar"}).expect(200);
    const sinChat = (await vendedor.browser.get(url+"/rapida").expect(200)).body;
    expect(sinChat.datos).toMatchObject({nombre:"Ana",operacion:"tasar"});
    expect(sinChat.falta).not.toContain("presupuesto_max");
    expect(sinChat.conversacion_id).toBeNull();
  });

  it("conserva las correcciones y su evidencia, y entrega el resumen al vendedor una vez", async () => {
    const nuevo = cambio("presupuesto_max", 95000, "llegar a 95000", "entrada-2");
    await guardar([nuevo]).expect(200);
    const inicial = [cambio("presupuesto_max", 90000, "hasta USD 90000"), cambio("moneda", "USD", "USD"),
      cambio("requisitos", ["patio"], "con patio")];
    await Promise.all([guardar(inicial).expect(200), guardar(inicial).expect(200)]);
    await guardar([cambio("zonas", null, "La zona ya me da igual", "entrada-3")]).expect(200);
    const perfil = { presupuesto_max: 95000, moneda: "USD", requisitos: ["patio"], zonas: null };
    const ruta = `/v1/leads/${lead}/ficha`;
    const vendedor = await sesion(a.agente.email);
    await vendedor.browser.get(ruta).expect(404);
    const admin = await sesion(a.admin.email);
    const ficha = (await admin.browser.get(ruta).expect(200)).body;
    const primero = ficha.historial[0];
    const pagina = await admin.browser.get(ruta).query({ cursor: `${primero.mensaje_id}:${primero.campo}` }).expect(200);
    expect(pagina.body.historial).toEqual(ficha.historial.slice(1));
    await admin.browser.get(ruta).query({ cursor: "9223372036854775808:zonas" }).expect(400);
    expect(ficha.actual).toEqual(perfil);
    expect(ficha.historial).toHaveLength(5);
    expect(ficha.historial.find((c: { valor: unknown }) => c.valor === 90000)).toMatchObject({ cita: "hasta USD 90000", conversacion_id: hilo });
    const contexto = await request(app).get(`/v1/agent/conversations/${hilo}/context`).set("x-api-key", key).expect(200);
    expect(contexto.body.ficha).toEqual(perfil);
    const derivar = () => request(app).post(`/v1/agent/conversations/${hilo}/handoff`).set("x-api-key", key)
      .send({ motivo: "visita", operation_key: `handoff:${turno}` }).expect(200);
    await derivar();
    await derivar();
    expect((await vendedor.browser.get(ruta).expect(200)).body.actual).toEqual(perfil);
    const notas = await adminDb().leadNote.findMany({ where: { leadId: lead, origen: "agente" } });
    expect(notas).toHaveLength(1);
    expect(notas[0].nota).toContain("95000 USD");
    expect(notas[0].nota).toContain("patio");
    await guardar(inicial).expect(409);
  });

  it("valida todo el lote contra el turno y aísla la ficha por inmobiliaria y responsable", async () => {
    await guardar([cambio("moneda", "USD", "USD"), cambio("ciudad", "Salta", "Salta")]).expect(400);
    await guardar([cambio("moneda", "USD", "USD", "ajeno")]).expect(400);
    await guardar([cambio("dormitorios_min", "patio", "patio")]).expect(400);
    await guardar([cambio("moneda", "USD", "USD")], otraKey).expect(404);
    expect(await adminDb().leadFichaCambio.count()).toBe(0);
    await guardar([cambio("moneda", "USD", "USD")]).expect(200);
    const propietario = await adminDb().property.create({ data: { tenantId: a.tenant.id, userId: a.agente.id,
      titulo: "Casa del vendedor", tipo: "casa", operacion: "venta", moneda: "USD", precio: 90000 } });
    await adminDb().lead.update({ where: { id: lead }, data: { propertyId: propietario.id, assignedTo: a.admin.id } });
    const vendedor = await sesion(a.agente.email);
    await vendedor.browser.get(`/v1/leads/${lead}`).expect(404);
    await vendedor.browser.get(`/v1/leads/${lead}/ficha`).expect(404);
    const otro = await sesion(b.admin.email);
    await otro.browser.get(`/v1/leads/${lead}/ficha`).expect(404);
    expect(await runWithContext({ tenantId: b.tenant.id, rol: "admin", userId: b.admin.id },
      tx => tx.leadFichaCambio.count())).toBe(0);
  });

  it("registra enlaces propios aceptados por WhatsApp, con un historial estable ante reintentos", async () => {
    const crear = (tenant: typeof a, titulo: string) => adminDb().property.create({ data: {
      tenantId: tenant.tenant.id, userId: tenant.agente.id, titulo, tipo: "casa", operacion: "venta", moneda: "USD", precio: 90000
    } });
    const [enviada, soloBuscada, ajena] = await Promise.all([crear(a, "Casa uno"), crear(a, "Casa dos"), crear(b, "Casa tres")]);
    const link = `https://ficha.example/propiedades/${enviada.slug}`;
    const content = `Mirá ${link} y ${link}. Referencias: https://otro.example/propiedades/${soloBuscada.slug} y https://ficha.example/propiedades/${ajena.slug}`;
    const input = { tenantId: a.tenant.id, conversationId: hilo, operationKey: "aceptado-1", content };
    await expect(dispatchAgentMessage({ ...input, operationKey: "fallo-1" }, async () => { throw new Error("sin acuse"); })).rejects.toThrow();
    expect(await adminDb().leadPropiedadCompartida.count()).toBe(0);
    const enviar = () => dispatchAgentMessage(input, async () => ({ id: "salida-1" }));
    expect((await enviar()).status).toBe("sent");
    expect((await enviar()).status).toBe("replayed");
    const admin = await sesion(a.admin.email);
    const ficha = (await admin.browser.get(`/v1/leads/${lead}/ficha`).expect(200)).body;
    expect(ficha.propiedades_compartidas.data).toHaveLength(1);
    expect(ficha.propiedades_compartidas.data[0]).toMatchObject({ propiedad_id: enviada.id, slug: enviada.slug, titulo: "Casa uno", conversacion_id: hilo });
    const ctx = await request(app).get(`/v1/agent/conversations/${hilo}/context`).set("x-api-key", key).expect(200);
    expect(ctx.body.propiedades_compartidas).toEqual(ficha.propiedades_compartidas.data);
    await adminDb().property.delete({ where: { id: enviada.id } });
    expect((await admin.browser.get(`/v1/leads/${lead}/ficha`).expect(200)).body.propiedades_compartidas)
      .toEqual(ficha.propiedades_compartidas);
  });
  const propiedad = (titulo: string) => adminDb().property.create({ data: {
    tenantId: a.tenant.id, userId: a.agente.id, titulo, tipo: "casa",
    operacion: "venta", moneda: "USD", precio: 90000
  } });
  const enlace = (p: { slug: string }) => `https://ficha.example/propiedades/${p.slug}`;
  const ofrecer = (contenido: string, op: string) => dispatchAgentMessage({
    tenantId: a.tenant.id, conversationId: hilo, operationKey: op, content: contenido
  }, async () => ({ id: op }));
  const decir = (id: string, contenido: string) => request(app)
    .post(`/v1/agent/conversations/${hilo}/messages`).set("x-api-key", key)
    .send({ mensajes: [{ rol: "lead", contenido, provider_message_id: id, meta: { turn_id: turno } }] }).expect(201);
  const reaccionar = (reacciones: unknown[], clave = key) => request(app)
    .post(`/v1/agent/conversations/${hilo}/ficha`).set("x-api-key", clave).send({ turn_id: turno, cambios: [], reacciones });
  const reaccion = (tipo: string, id: string, cita: string, referencia: string | null, motivo: string | null = null) =>
    ({ tipo, mensaje_proveedor_id: id, cita, referencia, motivo });
  const buscar = (params: Record<string, string> = {}) => request(app).get("/v1/agent/properties")
    .set("x-api-key", key).query({ conversacion_id: hilo, ...params }).expect(200);

  it("conserva la posición del envío, el motivo y la decisión vigente incluso con turnos repetidos o atrasados", async () => {
    const [uno, dos] = await Promise.all([propiedad("Casa A"), propiedad("Casa B")]);
    await ofrecer(`${enlace(dos)}. Otra opción: ${enlace(uno)}`, "dos-opciones");
    const cita1 = "Descarto la primera por el ruido";
    const cita2 = "La segunda me interesa";
    await decir("opinion", cita1 + ". " + cita2);
    const lote = [reaccion("descarte", "opinion", cita1, "la primera", "por el ruido"),
      reaccion("interes", "opinion", cita2, "segunda")];
    await Promise.all([reaccionar(lote).expect(200), reaccionar(lote).expect(200)]);
    const busqueda = (await buscar({ limit: "1" })).body;
    expect(busqueda.meta.total).toBe(1);
    expect(busqueda.data[0].id).toBe(uno.id);
    const vendedor = await sesion(a.agente.email);
    const url = `/v1/leads/${lead}/ficha`;
    await vendedor.browser.get(url).expect(404);
    const admin = await sesion(a.admin.email);
    const ficha = (await admin.browser.get(url).expect(200)).body;
    expect(ficha.reacciones_propiedades.data).toHaveLength(2);
    expect(ficha.propiedades_compartidas.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ propiedad_id: dos.id, orden_en_mensaje: 1, descartada: true }),
      expect.objectContaining({ propiedad_id: uno.id, orden_en_mensaje: 2, descartada: false })
    ]));
    expect(ficha.reacciones_propiedades.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ tipo: "descarte", titulo: dos.titulo, cita: cita1, motivo: "por el ruido", propiedad_id: dos.id }),
      expect.objectContaining({ tipo: "interes", propiedad_id: uno.id })
    ]));
    const ofertaInicial = ficha.propiedades_compartidas.data[0];
    expect(ofertaInicial.propiedad_id).toBe(dos.id);
    const siguientes = await admin.browser.get(url).query({ cursor_propiedades: `${ofertaInicial.mensaje_id}:${dos.id}` }).expect(200);
    expect(siguientes.body.propiedades_compartidas.data).toEqual(ficha.propiedades_compartidas.data.slice(1));
    const primera = ficha.reacciones_propiedades.data[0];
    const pagina = await admin.browser.get(url).query({ cursor_reacciones: primera.id }).expect(200);
    expect(pagina.body.reacciones_propiedades.data).toEqual(ficha.reacciones_propiedades.data.slice(1));
    await admin.browser.get(url).query({ cursor_reacciones: "not-a-number" }).expect(400);
    const pregunta = "Casa B tiene jardín? Por ahora descarto Casa B";
    await decir("pregunta", pregunta);
    await reaccionar([reaccion("consulta", "pregunta", pregunta, "Casa B")]).expect(200);
    expect((await buscar()).body.meta.total).toBe(1);
    const retiro = "Quiero volver a considerar Casa B";
    await decir("vuelve", retiro);
    await reaccionar([reaccion("reconsideracion", "vuelve", retiro, "Casa B")]).expect(200);
    // Este descarte es viejo, pero todavía no se había extraído de su mensaje.
    await reaccionar([reaccion("descarte", "pregunta", pregunta, "Casa B")]).expect(200);
    expect((await buscar()).body.meta.total).toBe(2);
    await request(app).post(`/v1/agent/conversations/${hilo}/handoff`).set("x-api-key", key)
      .send({ motivo: "visita", operation_key: `handoff:${turno}` }).expect(200);
    expect((await vendedor.browser.get(url).expect(200)).body.reacciones_propiedades.data[0].tipo).toBe("reconsideracion");
    const nota = await adminDb().leadNote.findFirstOrThrow({ where: { leadId: lead, origen: "agente" } });
    expect(nota.nota).toContain("Volvió a considerar · Casa B");
    expect(nota.nota).toContain("por el ruido");
    await reaccionar(lote).expect(409);
    const ajeno = await sesion(b.admin.email);
    await ajeno.browser.get(url).expect(404);
    expect(await runWithContext({ tenantId: b.tenant.id, rol: "admin", userId: b.admin.id },
      tx => tx.leadPropiedadReaccion.count())).toBe(0);
  });

  it("pide aclaración ante dos opciones y valida la fuente, el hilo y la antigüedad de la oferta", async () => {
    const uno = await propiedad("Casa sin número");
    const dos = await propiedad("Casa sin número");
    const anteriores = "Busco casa con patio hasta USD 90000";
    await ofrecer(enlace(uno), "opcion-uno");
    const sinReferencia = "Me gusta";
    expect((await reaccionar([reaccion("interes", "entrada-1", anteriores, null)]).expect(200)).body.aclarar_referencias)
      .toEqual([anteriores]);
    await decir("una", sinReferencia);
    await reaccionar([reaccion("interes", "una", sinReferencia, null)]).expect(200);
    await ofrecer(enlace(dos), "opcion-dos");
    const cita = "No quiero Casa sin número";
    await decir("confusa", cita);
    for (const referencia of [null, "Casa sin número"]) {
      expect((await reaccionar([reaccion("descarte", "confusa", cita, referencia)]).expect(200)).body.aclarar_referencias)
        .toEqual([cita]);
    }
    const url = enlace(uno);
    const ajeno = url.replace("ficha.example", "otra.example");
    await decir("enlace", `Me gusta ${url}, ¿y ${ajeno}?`);
    const links = [reaccion("interes", "enlace", `Me gusta ${url}`, url), reaccion("consulta", "enlace", ajeno, ajeno)];
    expect((await reaccionar(links).expect(200)).body.aclarar_referencias).toEqual([ajeno]);
    const valida = reaccion("descarte", "confusa", cita, null);
    await reaccionar([{ ...valida, motivo: "no tiene jardín" }]).expect(400);
    await reaccionar([{ ...valida, mensaje_proveedor_id: "opcion-uno" }]).expect(400);
    await reaccionar([valida], otraKey).expect(404);
    await request(app).get("/v1/agent/properties").set("x-api-key", otraKey).query({ conversacion_id: hilo }).expect(404);
    expect(await adminDb().leadPropiedadReaccion.count()).toBe(2);
    expect((await buscar()).body.meta.total).toBe(2);
  });

});
