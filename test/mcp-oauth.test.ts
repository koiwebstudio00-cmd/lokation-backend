import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { runWithContext } from "../src/lib/prisma.js";
import { todayLocal } from "../src/modules/rentals/contract-expiry.js";
import { config } from "../src/config.js";
import { buildTestApp } from "./http-app.js";
import { completa, adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("OAuth MCP con PKCE y consentimiento individual", () => {
  const resource = "https://api.example.com/mcp";
  const callback = "https://client.example/callback";
  Object.assign(config, { MCP_RESOURCE_URL: resource, MCP_OAUTH_ISSUER: "https://api.example.com",
    MCP_OAUTH_SIGNING_KEY: randomBytes(32).toString("hex"), MCP_OAUTH_CLIENTS: JSON.stringify([
      { client_id: "client", client_name: "Cliente de prueba", redirect_uris: [callback] }
    ]) });
  const server = buildTestApp();
  const admin = request.agent(server);
  const verifier = randomBytes(32).toString("base64url");
  const params = { client_id: "client", response_type: "code", redirect_uri: callback, resource,
    scope: "alquileres:leer", state: "estado", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") };
  let csrf: string;
  let userId: string;
  let tenantId: string;
  beforeAll(async () => {
    const data = await seedTenantWithUsers("oauth-" + randomUUID());
    userId = data.admin.id;
    tenantId = data.tenant.id;
    const login = await admin.post("/v1/auth/login").send({ email: data.admin.email, password: TEST_PASSWORD }).expect(200);
    csrf = login.body.csrf_token;
  });

  async function start(scope = params.scope) {
    const auth = await request(server).get("/authorize").query({ ...params, scope }).expect(302);
    const ticket = new URL(auth.headers.location).searchParams.get("solicitud");
    const preview = await admin.post("/v1/integrations/mcp/consent").set("x-csrf-token", csrf)
      .send({ decision: "preview", ticket }).expect(200);
    expect(preview.body.client).toBe("Cliente de prueba");
    expect(preview.body.scopes).toEqual(scope.split(" "));
    return preview.body.review as string;
  }
  function token(code: string, proof = verifier) {
    return request(server).post("/token").type("form").send({ grant_type: "authorization_code",
      client_id: "client", redirect_uri: callback, resource, code, code_verifier: proof });
  }
  function call(access: string, method: string, args = {}) {
    return request(server).post("/mcp").set("Authorization", "Bearer " + access)
      .set("Accept", "application/json, text/event-stream").send({ jsonrpc: "2.0", id: 1, method, params: args });
  }
  async function approve(scope = params.scope) {
    const ticket = await start(scope);
    const consent = await admin.post("/v1/integrations/mcp/consent").set("x-csrf-token", csrf)
      .send({ decision: "allow", ticket }).expect(200);
    const dest = new URL(consent.body.redirect);
    expect(dest.searchParams.get("state")).toBe("estado");
    return dest.searchParams.get("code")!;
  }

  it("exige consentimiento, valida el retorno y permite rechazar", async () => {
    await request(server).get("/authorize").query({ ...params, redirect_uri: "https://other.example" }).expect(400);
    const ticket = await start();
    await admin.post("/v1/integrations/mcp/consent").send({ decision: "allow", ticket }).expect(403);
    const denied = await admin.post("/v1/integrations/mcp/consent").set("x-csrf-token", csrf)
      .send({ decision: "deny", ticket }).expect(200);
    expect(new URL(denied.body.redirect).searchParams.get("error")).toBe("access_denied");
  });
  it("canjea el código una vez y verifica la revocación en la siguiente llamada", async () => {
    const code = await approve();
    await token(code, "x".repeat(43)).expect(400);
    const exchanged = await token(code).expect(200);
    await token(code).expect(400);
    const access = exchanged.body.access_token;
    const init = await call(access, "initialize", { protocolVersion: "2025-11-25", capabilities: {},
      clientInfo: { name: "piloto", version: "1" } }).expect(200);
    expect(init.body.result.serverInfo.name).toBe("Cubiko");
    const list = await call(access, "tools/list").expect(200);
    expect(list.body.result.tools).toEqual([]);
    const grants = await admin.get("/v1/integrations/mcp/connections").expect(200);
    await admin.delete("/v1/integrations/mcp/connections/" + grants.body.connections[0].id).set("x-csrf-token", csrf).expect(204);
    await call(access, "tools/list").expect(401);
  });
  it("lista vencimientos con el permiso concedido y concilia las páginas con el panel", async () => {
    const db = adminDb();
    const outsider = await seedTenantWithUsers("mcp-externa-" + randomUUID());
    const access = (await token(await approve()).expect(200)).body.access_token;
    const invoke = (bearer: string, args: object) => call(bearer, "tools/call", {
      name: "contratos_por_vencer", arguments: args
    }).expect(200);
    expect((await invoke(access, {})).body.result.isError).toBe(true);
    await db.tenant.update({ where: { id: tenantId }, data: { mcpReadsEnabled: true } });
    const list = await call(access, "tools/list").expect(200);
    expect(list.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["buscar_contratos","consultar_saldo","contratos_por_vencer"]);
    expect((await invoke(access, {})).body.result.structuredContent).toMatchObject({ total: 0, contratos: [] });

    const day = todayLocal();
    function date(offset: number) {
      return new Date(Date.parse(day + "T00:00:00Z") + offset * 86_400_000);
    }
    async function fixture(tenant: string, adminId: string, end: number, status: "vigente" | "borrador" = "vigente") {
      const slug = randomUUID();
      const property = await db.property.create({ data: { tenantId: tenant, userId: adminId, slug,
        titulo: slug, operacion: "alquiler", tipo: "departamento", precio: 1, moneda: "ARS" } });
      const person = (role: "propietario" | "inquilino") => db.rentalPerson.create({ data: {
        tenantId: tenant, createdById: adminId, nombre: "Persona de prueba", roles: [role] } });
      const owner = await person("propietario"), renter = await person("inquilino");
      return db.rentalContract.create({ data: { tenantId: tenant, propertyId: property.id, createdById: adminId,
        ownerPersonId: owner.id, tenantPersonId: renter.id, monthlyRent: 1, dueDay: 10, status,
        startDate: date(-100), endDate: date(end) } });
    }
    const first = await fixture(tenantId, userId, 0);
    const last = await fixture(tenantId, userId, 60);
    await fixture(tenantId, userId, 61);
    await fixture(tenantId, userId, -1);
    await fixture(tenantId, userId, 15, "borrador");
    await fixture(outsider.tenant.id, outsider.admin.id, 30);
    const seen: string[] = [];
    for (const pagina of [1, 2, 3]) {
      const panel = await admin.get("/v1/rental-contracts").query({ vence_en_dias: 60, page: pagina, limit: 1 }).expect(200);
      const response = (await invoke(access, { dias: 60, pagina, limite: 1 })).body.result;
      expect(response.structuredContent.total).toBe(2);
      expect(response.structuredContent.total).toBe(panel.body.meta.total);
      const contracts = response.structuredContent.contratos as { id: string }[];
      expect(contracts.map(row => row.id)).toEqual(panel.body.data.map((row: { id: string }) => row.id));
      for (const contract of contracts) {
        expect(Object.keys(contract).sort()).toEqual(["id", "propiedad", "vencimiento"]);
        seen.push(contract.id);
      }
      const audit = await db.mcpToolCall.findUniqueOrThrow({ where: { id: response._meta.correlationId } });
      expect(audit).toMatchObject({ tenantId, userId, outcome: "ok", tool: "contratos_por_vencer" });
      const visible = await runWithContext({ rol: "admin", tenantId: outsider.tenant.id, userId: outsider.admin.id },
        tx => tx.mcpToolCall.findUnique({ where: { id: audit.id } }));
      expect(visible).toBeNull();
    }
    expect(seen).toEqual([first.id, last.id]);
    expect((await invoke(access, { tenantId: outsider.tenant.id })).body.result.isError).toBe(true);
    const restricted = (await token(await approve("propiedades:leer")).expect(200)).body.access_token;
    expect((await call(restricted, "tools/list")).body.result.tools.map((t: { name: string }) => t.name)).toEqual(["buscar_propiedades","ver_propiedad","propiedades_sin_consultas"]);
    expect((await invoke(restricted, {})).body.result.isError).toBe(true);
    const outcomes = await db.mcpToolCall.findMany({ where: { tenantId }, select: { outcome: true } });
    expect(outcomes.map(row => row.outcome)).toEqual(expect.arrayContaining(["ok", "invalid_input", "denied"]));
    await db.tenant.update({ where: { id: tenantId }, data: { mcpReadsEnabled: false } });
    expect((await invoke(access, {})).body.result.isError).toBe(true);
  });

  it("compara propiedades sin consultas con Analítica y respeta la medianoche local", async () => {
    const db = adminDb();
    await db.tenant.update({ where: { id: tenantId }, data: { mcpReadsEnabled: true } });
    const outsider = await seedTenantWithUsers("mcp-b-" + randomUUID());
    const property = (tenant: string, owner: string) => db.property.create({ data: {
      tenantId: tenant, userId: owner, slug: randomUUID(), titulo: "Ficha de prueba", operacion: "venta",
      tipo: "departamento", estado: "disponible", precio: 5000, moneda: "USD"
    } });
    const before = await property(tenantId, userId);
    const inside = await property(tenantId, userId);
    const external = await property(outsider.tenant.id, outsider.admin.id);
    await db.lead.createMany({ data: [
      { propertyId: before.id, createdAt: new Date("2026-11-01T02:59:59Z") },
      { propertyId: inside.id, createdAt: new Date("2026-11-01T03:00:00Z") }
    ].map(row => ({ ...row, tenantId, nombre: "Consulta privada", mensaje: "Texto privado" })) });
    const access = (await token(await approve("propiedades:leer")).expect(200)).body.access_token;
    const invoke = (args: object) => call(access, "tools/call", {
      name: "propiedades_sin_consultas", arguments: args
    }).expect(200);
    const args = { desde: "2026-11-01", hasta: "2026-11-30", zona_horaria: "America/Argentina/Tucuman" };
    const panel = await admin.get("/v1/analytics/properties").query({ from: args.desde, to: args.hasta, timezone: args.zona_horaria }).expect(200);
    const response = (await invoke(args)).body.result.structuredContent;
    const ids = response.propiedades.map((p: { id: string }) => p.id);
    expect(ids).toEqual(panel.body.idle_properties.map((p: { property_id: string }) => p.property_id));
    expect(ids).toContain(before.id);
    expect(ids).not.toContain(inside.id);
    expect(ids).not.toContain(external.id);
    expect(Object.keys(response.propiedades[0]).sort()).toEqual(["id", "titulo"]);
    const page = (await invoke({ ...args, pagina: 2, limite: 1 })).body.result.structuredContent;
    expect(page.propiedades).toEqual(response.propiedades.slice(1, 2));
    expect(page.total).toBe(response.total);
    expect((await invoke({ desde: args.desde })).body.result.isError).toBe(true);
    expect((await invoke({ ...args, zona_horaria: "Inexistente" })).body.result.isError).toBe(true);
    const current = (await invoke({})).body.result.structuredContent;
    expect(current.desde).toBe(current.hasta.slice(0, 7) + "-01");
  });

  it("un cliente del SDK descubre y consulta las dos herramientas por Streamable HTTP", async () => {
    const access = (await token(await approve("alquileres:leer propiedades:leer")).expect(200)).body.access_token;
    await adminDb().tenant.update({ where: { id: tenantId }, data: { mcpReadsEnabled: true } });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Puerto local no disponible");
    const client = new Client({ name: "cliente-generico", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + address.port + "/mcp"), {
      requestInit: { headers: { Authorization: "Bearer " + access } }
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map(tool => tool.name).sort()).toEqual(["buscar_contratos","buscar_propiedades","consultar_saldo","contratos_por_vencer","propiedades_sin_consultas","ver_propiedad"]);
      for (const tool of tools.filter(t => ["contratos_por_vencer","propiedades_sin_consultas"].includes(t.name))) {
        const result = await client.callTool({ name: tool.name, arguments: {} });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ total: expect.any(Number), pagina: 1 });
      }
    } finally {
      await client.close();
    }
  });

  it("guarda borradores con reintentos y exige aprobación vigente para publicar, activar y cobrar", async () => {
    const db = adminDb();
    await db.tenant.update({ where: { id:tenantId }, data:{ mcpReadsEnabled:true,mcpDraftsEnabled:true,mcpActionsEnabled:true } });
    const scopes="resumen:leer propiedades:leer alquileres:leer propiedades:borradores alquileres:borradores propiedades:publicar alquileres:activar cobros:registrar";
    const access=(await token(await approve(scopes)).expect(200)).body.access_token;
    async function use(name:string,args:object) {
      const response=(await call(access,"tools/call",{name,arguments:args}).expect(200)).body.result;
      expect(response.isError,response.content?.[0]?.text).not.toBe(true);
      return response.structuredContent;
    }
    const submit=(id:string,decision="approve")=>admin.post("/v1/integrations/mcp/operations/"+id).set("x-csrf-token",csrf).send({decision});
    const fields={clave_operacion:randomUUID(),titulo:"Propiedad MCP",tipo:"departamento",operacion:"alquiler",precio:50000,moneda:"ARS"};
    const [one,two]=await Promise.all([use("crear_borrador_propiedad",fields),use("crear_borrador_propiedad",fields)]);
    expect(one.resultado.id).toBe(two.resultado.id);
    const property=one.resultado.id;
    const updated=await use("editar_borrador_propiedad",{clave_operacion:randomUUID(),id:property,version:one.resultado.version,cambios:{titulo:"Borrador revisado"}});
    expect(updated.resultado.version).not.toBe(one.resultado.version);
    const incomplete=(await call(access,"tools/call",{name:"preparar_publicacion",arguments:{clave_operacion:randomUUID(),id:property}})).body.result;
    expect(incomplete.isError).toBe(true);
    await admin.patch("/v1/properties/"+property).set("x-csrf-token",csrf).send(completa({tipo:"departamento",operacion:"alquiler"})).expect(200);
    const pub=await use("preparar_publicacion",{clave_operacion:randomUUID(),id:property});
    await admin.patch("/v1/properties/"+property).set("x-csrf-token",csrf).send({precio:100000}).expect(200);
    await submit(pub.operacion_id).expect(409);
    const publish=await use("preparar_publicacion",{clave_operacion:randomUUID(),id:property});
    await submit(publish.operacion_id).expect(200);
    expect((await db.property.findUniqueOrThrow({where:{id:property}})).estado).toBe("disponible");
    const person=(roles:("propietario"|"inquilino")[])=>db.rentalPerson.create({data:{tenantId,createdById:userId,nombre:"Prueba "+roles[0],roles}});
    const [owner,renter]=await Promise.all([person(["propietario"]),person(["inquilino"])]);
    const start=todayLocal(),end=new Date(Date.parse(start)+366*86400000).toISOString().slice(0,10);
    const draft=await use("crear_borrador_contrato",{clave_operacion:randomUUID(),property_id:property,owner_person_id:owner.id,tenant_person_id:renter.id,
      start_date:start,end_date:end,monthly_rent:"50000",currency:"ARS",due_day:10});
    const id=draft.resultado.id;
    await use("editar_borrador_contrato",{clave_operacion:randomUUID(),id,version:draft.resultado.version,cambios:{due_day:12}});
    const activation=await use("preparar_activacion",{clave_operacion:randomUUID(),id,motivo:"Contrato revisado"});
    await submit(activation.operacion_id).expect(200);
    const charge=await db.rentalCharge.create({data:{tenantId,createdById:userId,contractId:id,period:new Date(start.slice(0,7)+"-01"),
      dueDate:new Date(start),amount:50000,currency:"ARS",concept:"cargo MCP"}});
    const payment=await use("preparar_cobro",{clave_operacion:randomUUID(),id,cargos:[charge.id],importe:"15000.00",moneda:"ARS",fecha:start,medio:"efectivo"});
    expect(await db.rentalPayment.count({where:{chargeId:charge.id}})).toBe(0);
    const results=await Promise.all([submit(payment.operacion_id).expect(200),submit(payment.operacion_id).expect(200)]);
    expect(results[0].body.resultado.cobro_id).toBe(results[1].body.resultado.cobro_id);
    expect(await db.rentalPayment.count({where:{chargeId:charge.id}})).toBe(1);
    expect((await use("consultar_saldo",{contrato_id:id})).saldos[0].saldo).toBe("35000.00");
    expect((await use("estado_cobro",{operacion_id:payment.operacion_id})).estado).toBe("completed");
    expect((await use("resumen_inmobiliaria",{})).alquileres.contratos_vigentes).toBeGreaterThan(0);
    const pending=await use("preparar_cobro",{clave_operacion:randomUUID(),id,cargos:[charge.id],importe:"1",moneda:"ARS",fecha:start,medio:"efectivo"});
    await db.tenant.update({where:{id:tenantId},data:{mcpActionsEnabled:false}});
    await submit(pending.operacion_id).expect(403);
    expect(await db.rentalPayment.count({where:{chargeId:charge.id}})).toBe(1);
  });

  it("rechaza una credencial vigente tras quitar el rol de administrador", async () => {
    const exchanged = await token(await approve()).expect(200);
    await adminDb().user.update({ where: { id: userId }, data: { rol: "agente" } });
    await call(exchanged.body.access_token, "tools/list").expect(401);
  });
});
