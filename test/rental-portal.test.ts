import { sha256 } from "../src/lib/tokens.js";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll, createPaymentFixture } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Portal de alquileres por inmobiliaria", () => {
  const app = buildTestApp();
  let a: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let b: Awaited<ReturnType<typeof seedTenantWithUsers>>;
  let contractA: string;
  let contractB: string;
  let ownerA: string;
  let renterA: string;
  let ownerB: string;
  let adminA: ReturnType<typeof request.agent>;
  let adminB: ReturnType<typeof request.agent>;
  let csrfA: string;
  let csrfB: string;
  let ownerTokenA: string;
  let ownerTokenB: string;
  let renterTokenA: string;

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("portal-a");
    b = await seedTenantWithUsers("portal-b");
    const db = adminDb();
    const makeContract = async (seed: typeof a, slug: string) => {
      const property = await db.property.create({ data: { tenantId: seed.tenant.id,
        userId: seed.agente.id, titulo: `Depto ${slug}`, slug,
        operacion: "alquiler", tipo: "departamento", precio: 400000, moneda: "ARS" } });
      const owner = await db.rentalPerson.create({ data: { tenantId: seed.tenant.id,
        createdById: seed.admin.id, nombre: `Dueño ${slug}`, email: "compartido@portal.test", roles: ["propietario"] } });
      const renter = await db.rentalPerson.create({ data: { tenantId: seed.tenant.id,
        createdById: seed.admin.id, nombre: `Inquilino ${slug}`,
        email: `inquilino@${slug}.test`, roles: ["inquilino"] } });
      const contract = await db.rentalContract.create({ data: { tenantId: seed.tenant.id,
        propertyId: property.id, ownerPersonId: owner.id, tenantPersonId: renter.id,
        createdById: seed.admin.id, startDate: new Date("2026-01-01"), endDate: new Date("2027-12-31"),
        monthlyRent: "400000", currency: "ARS", dueDay: 10, status: "vigente" } });
      return { property, owner, renter, contract };
    };
    const first = await makeContract(a, "portal-a");
    const second = await makeContract(b, "portal-b");
    contractA = first.contract.id; contractB = second.contract.id;
    ownerA = first.owner.id; ownerB = second.owner.id; renterA = first.renter.id;
    const charge = await db.rentalCharge.create({ data: { tenantId: a.tenant.id, contractId: contractA,
      createdById: a.admin.id, period: new Date("2026-09-01"), dueDate: new Date("2026-09-10"),
      amount: "400000", currency: "ARS" } });
    await createPaymentFixture({ tenantId: a.tenant.id, chargeId: charge.id,
      createdById: a.admin.id, idempotencyKey: "00000000-0000-4000-8000-0000000000aa",
      amount: "400000", paidAt: new Date("2026-09-10"), method: "transferencia", reference: "PRIVADA" });
    await db.rentalSettlement.create({ data: { tenantId: a.tenant.id, contractId: contractA,
      chargeId: charge.id, createdById: a.admin.id, gross: "400000", commission: "10000",
      expenses: "0", net: "390000", currency: "ARS" } });
    await db.rentalServiceAccount.create({ data: { tenantId: a.tenant.id,
      propertyId: first.property.id, createdById: a.admin.id, type: "luz",
      provider: "Proveedor", visibility: "inquilino", accountNumber: "LUZ-PRIVADA" } });
    adminA = request.agent(app); adminB = request.agent(app);
    csrfA = (await adminA.post("/v1/auth/login").send({ email: a.admin.email, password: TEST_PASSWORD })).body.csrf_token;
    csrfB = (await adminB.post("/v1/auth/login").send({ email: b.admin.email, password: TEST_PASSWORD })).body.csrf_token;
  });

  async function invite(admin: ReturnType<typeof request.agent>, csrf: string, personId: string) {
    const invited = await admin.post(`/v1/rental-people/${personId}/portal-invite`).set("x-csrf-token", csrf).send({});
    expect(invited.status).toBe(201);
    const token = new URL(invited.body.dev_accept_url, "http://localhost").searchParams.get("token");
    const slug = new URL(invited.body.dev_accept_url, "http://localhost").pathname.split("/")[2];
    const accepted = await request(app).post("/v1/portal/invitations/accept").send({ token, slug, password: TEST_PASSWORD });
    expect(accepted.status, JSON.stringify({ slug, body: accepted.body })).toBe(201);
  }

  it("invita y autentica una identidad compartida en dos inmobiliarias, con sesiones separadas", async () => {
    await invite(adminA, csrfA, ownerA);
    await invite(adminB, csrfB, ownerB);
    await invite(adminA, csrfA, renterA);
    const login = async (slug: string, email: string) => {
      const response = await request(app).post(`/v1/portal/${slug}/login`).send({ email, password: TEST_PASSWORD });
      expect(response.status).toBe(200);
      return response.body.token as string;
    };
    ownerTokenA = await login("portal-a", "compartido@portal.test");
    ownerTokenB = await login("portal-b", "compartido@portal.test");
    renterTokenA = await login("portal-a", "inquilino@portal-a.test");
    expect((await request(app).get("/v1/portal/portal-a/contracts").set("Authorization", `Bearer ${ownerTokenA}`))
      .body.data).toHaveLength(1);
    expect((await request(app).get("/v1/portal/portal-b/contracts").set("Authorization", `Bearer ${ownerTokenA}`)).status).toBe(401);
    expect((await request(app).get("/v1/portal/portal-b/contracts").set("Authorization", `Bearer ${ownerTokenB}`))
      .body.data[0].id).toBe(contractB);
  });

  it("mantiene el hilo, las notas y los indicadores aislados por inmobiliaria", async () => {
    const path = "/v1/portal/portal-a/solicitudes";
    const auth = "Bearer " + renterTokenA;
    const upload = async(portal:boolean, name:string, data:Buffer) => {
      const grant=portal?await request(app).post(path+"/archivos/ticket").set("Authorization",auth).send({nombre:name,size:data.length}).expect(200):
        await adminA.post("/v1/rental-requests/archivos/ticket").set("x-csrf-token",csrfA).send({nombre:name,size:data.length}).expect(200);
      const file=await request(app).post(new URL(grant.body.url).pathname).set("Authorization","Bearer "+grant.body.token)
        .set("Content-Type","application/octet-stream").send(data).expect(201);
      return file.body.id as string;
    };
    const photo=await upload(false,"cocina.png",Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cj+kAAAAASUVORK5CYII=","base64"));
    const pdf=await upload(false,"presupuesto.pdf",Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n"));
    const created = await adminA.post("/v1/rental-requests").set("x-csrf-token",csrfA).send({ requested_by_person_id:renterA,
      contract_id: contractA, type: "reparacion", priority: "urgente",
      title: "Pérdida en la cocina", attachments:[photo], body: "Hay agua debajo de la pileta."
    }).expect(201);
    const id = created.body.item.id;
    const detail = "/v1/rental-requests/" + id;
    await adminA.patch(detail).set("x-csrf-token",csrfA).send({assignee_user_id:null, follow_up:"2020-01-01", next_step:"Coordinar visita"}).expect(204);
    const due = await adminA.get("/v1/rental-requests?status=abiertas&view=hoy").expect(200);
    expect(due.body.data.find((r:{id:string}) => r.id === id)?.next_step).toBe("Coordinar visita");
    const waiting = await adminA.get("/v1/rental-requests?status=abiertas&view=sin_asignar").expect(200);
    expect(waiting.body.data.map((r: {id:string}) => r.id)).toContain(id);
    await adminB.get(detail).expect(404);
    await adminA.post(detail + "/messages").set("x-csrf-token",csrfA).send({body:"Presupuesto interno",internal:true}).expect(204);
    await adminA.post(detail + "/messages").set("x-csrf-token",csrfA).send({body:"El técnico va mañana.",attachments:[pdf]}).expect(204);
    const reply = await request(app).get(path+"/"+id).set("Authorization", auth).expect(200);
    expect(reply.body.messages.map((m:{body:string})=>m.body)).toEqual(["El técnico va mañana."]);
    expect(reply.body.item.description).toBe("Hay agua debajo de la pileta.");
    await request(app).get(path+"/archivos/"+photo+"/ticket").set("Authorization",auth).expect(404);
    const ticket=await request(app).get(path+"/archivos/"+pdf+"/ticket").set("Authorization",auth).expect(200);
    const download=new URL(ticket.body.url);
    await request(app).get(download.pathname+download.search).expect(200);
    await adminB.get("/v1/rental-requests/archivos/"+pdf+"/ticket").expect(404);
    expect(reply.body.item.status).toBe("en_curso");
    await adminA.patch(detail).set("x-csrf-token",csrfA).send({status:"resuelta",reason:"Reparación comprobada"}).expect(204);
    for(const agent of [adminA,adminB]){
      for(const route of ["rental-summary","rental-charges"]){
        await agent.get("/v1/"+route).expect(200);
      }
    }
    const phone=await adminA.post("/v1/rental-requests").set("x-csrf-token",csrfA).send({contract_id:contractA,requested_by_person_id:renterA,type:"consulta",title:"Consulta telefónica",body:"Recibimos tu consulta"}).expect(201);
    await request(app).get(path+"/"+phone.body.item.id).set("Authorization",auth).expect(200);
    await request(app).get(path+"/"+phone.body.item.id).set("Authorization","Bearer "+ownerTokenA).expect(404);
    await request(app).post(path+"/"+phone.body.item.id+"/messages").set("Authorization",auth).send({body:"Gracias por el aviso"}).expect(404);
    const {issueRentalCharges}=await import("../src/modules/rentals/billing.worker.js");
    expect(await issueRentalCharges("2026-10-01")).toBe(2);
    expect(await issueRentalCharges("2026-10-01")).toBe(0);
    for (const [agent,contractId] of [[adminA,contractA],[adminB,contractB]] as const){
      const charges=await agent.get("/v1/rental-charges?periodo=2026-10").expect(200);
      expect(charges.body.data.map((row:{contract_id:string})=>row.contract_id)).toEqual([contractId]);
    }
  });

  it("muestra pagos sólo al inquilino, liquidaciones sólo al propietario y aísla contratos", async () => {
    const owner = await request(app).get(`/v1/portal/portal-a/contracts/${contractA}`)
      .set("Authorization", `Bearer ${ownerTokenA}`);
    const renter = await request(app).get(`/v1/portal/portal-a/contracts/${contractA}`)
      .set("Authorization", `Bearer ${renterTokenA}`);
    expect(owner.status).toBe(200);
    expect(owner.body.role).toBe("propietario");
    expect(owner.body.settlements).toHaveLength(1);
    expect(owner.body.charges[0].payments).toHaveLength(0);
    expect(owner.body.services).toHaveLength(0);
    expect(renter.status).toBe(200);
    expect(renter.body.role).toBe("inquilino");
    expect(renter.body.settlements).toHaveLength(0);
    expect(renter.body.charges.flatMap((c:{payments:{reference:string}[]})=>c.payments)[0].reference).toBe("PRIVADA");
    expect(renter.body.services[0].accountNumber).toBe("LUZ-PRIVADA");
    expect((await request(app).get(`/v1/portal/portal-a/contracts/${contractB}`)
      .set("Authorization", `Bearer ${ownerTokenA}`)).status).toBe(404);
  });

  it("acepta nuevas solicitudes únicamente desde el equipo", async () => {
    for (const path of ["/v1/portal/portal-a/solicitudes", `/v1/portal/portal-a/contracts/${contractA}/inquiries`]) {
      await request(app).post(path).set("Authorization","Bearer "+renterTokenA).send({}).expect(404);
    }
  });

  it("guarda un PDF privado y respeta la visibilidad por contrato y rol", async () => {
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    const upload = await adminA.post(`/v1/rental-contracts/${contractA}/documents`)
      .query({ title: "Comprobante de prueba", kind: "comprobante", visibility: "inquilino",subjectPersonId:renterA })
      .set("x-csrf-token", csrfA).set("Content-Type", "application/pdf").send(pdf);
    expect(upload.status).toBe(201);
    const documentId = upload.body.document.id;
    const list=await adminA.get(`/v1/rental-contracts/${contractA}/documents`).expect(200);
    expect(list.body.data.find((d:{id:string})=>d.id===documentId).subject).toMatch(/Inquilino/);
    const grant = await request(app).get(`/v1/portal/portal-a/documents/${documentId}/download-ticket`).set("Authorization", `Bearer ${renterTokenA}`);
    expect(grant.status).toBe(200);
    const directUrl = new URL(grant.body.url);
    expect((await request(app).get(directUrl.pathname + directUrl.search)).status).toBe(200);
    await adminDb().rentalPortalSession.update({where:{tokenHash:sha256(renterTokenA)},data:{revokedAt:new Date()}});
    expect((await request(app).get(directUrl.pathname + directUrl.search)).status).toBe(401);
    await adminDb().rentalPortalSession.update({where:{tokenHash:sha256(renterTokenA)},data:{revokedAt:null}});

    expect((await request(app).get(`/v1/portal/portal-a/documents/${documentId}/download-ticket`).set("Authorization", `Bearer ${ownerTokenA}`)).status).toBe(404);

    expect((await request(app).get(`/v1/portal/portal-a/documents/${documentId}/content`)
      .set("Authorization", `Bearer ${renterTokenA}`)).status).toBe(200);
    expect((await request(app).get(`/v1/portal/portal-a/documents/${documentId}/content`)
      .set("Authorization", `Bearer ${ownerTokenA}`)).status).toBe(404);
    expect((await adminB.get(`/v1/rental-documents/${documentId}/content`)).status).toBe(404);
    expect((await adminA.delete(`/v1/rental-documents/${documentId}`).set("x-csrf-token", csrfA)).status).toBe(200);
    expect((await request(app).get(directUrl.pathname + directUrl.search)).status).toBe(404);
    expect((await adminA.get(`/v1/rental-contracts/${contractA}/documents`)).body.data.some((d:{id:string})=>d.id===documentId)).toBe(false);
    const trashed=await adminDb().rentalDocument.findUniqueOrThrow({where:{id:documentId}});
    expect(trashed.contractId).toBe(contractA);expect(trashed.visibility).toBe("inquilino");expect(trashed.deletedAt).not.toBeNull();
    const portalAfter=await request(app).get(`/v1/portal/portal-a/contracts/${contractA}`).set("Authorization",`Bearer ${renterTokenA}`);
    expect(portalAfter.body.documents.some((d:{id:string})=>d.id===documentId)).toBe(false);
    await adminA.post('/v1/rental-documents/batch').set('x-csrf-token',csrfA).send({action:'restore',ids:[documentId]}).expect(200);
    expect((await request(app).get(`/v1/portal/portal-a/documents/${documentId}/content`).set('Authorization',`Bearer ${renterTokenA}`)).body).toEqual(pdf);
    await request(app).get(`/v1/portal/portal-a/documents/${documentId}/content`).set('Authorization',`Bearer ${ownerTokenA}`).expect(404);

  });

  it("mantiene los legajos internos fuera de ambos portales", async () => {
    const upload = await adminA.post("/v1/rental-documents").query({ title: "Identidad privada", kind: "otro", originalName: "identidad.pdf", contractId: contractA, personId: renterA, dossierKind: "identidad" })
      .set("x-csrf-token", csrfA).set("Content-Type", "application/octet-stream").send(Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n"));
    expect(upload.status).toBe(201);
    for (const token of [ownerTokenA, renterTokenA]) {
      const detail = await request(app).get(`/v1/portal/portal-a/contracts/${contractA}`).set("Authorization", `Bearer ${token}`);
      expect(detail.status).toBe(200);
      expect(detail.body.documents.some((d: {id: string}) => d.id === upload.body.document.id)).toBe(false);
      expect((await request(app).get(`/v1/portal/portal-a/documents/${upload.body.document.id}/content`).set("Authorization", `Bearer ${token}`)).status).toBe(404);
    }
  });

  it("revoca el acceso sin afectar al otro tenant", async () => {
    expect((await adminA.delete(`/v1/rental-people/${ownerA}/portal-access`)
      .set("x-csrf-token", csrfA)).status).toBe(200);
    expect((await request(app).get("/v1/portal/portal-a/contracts")
      .set("Authorization", `Bearer ${ownerTokenA}`)).status).toBe(401);
    expect((await request(app).get("/v1/portal/portal-b/contracts")
      .set("Authorization", `Bearer ${ownerTokenB}`)).status).toBe(200);
  });

  it("restablece contraseña por enlace de un solo uso y revoca sesiones anteriores", async () => {
    const forgotten = await request(app).post("/v1/portal/portal-b/forgot-password")
      .send({ email: "compartido@portal.test" });
    expect(forgotten.status).toBe(200);
    const token = new URL(forgotten.body.dev_reset_url, "http://localhost").searchParams.get("token");
    const changed = await request(app).post("/v1/portal/portal-b/reset-password")
      .send({ token, password: "contraseña-nueva-123" });
    expect(changed.status).toBe(200);
    expect((await request(app).post("/v1/portal/portal-b/reset-password")
      .send({ token, password: "otra-contraseña-123" })).status).toBe(401);
    expect((await request(app).get("/v1/portal/portal-b/contracts")
      .set("Authorization", `Bearer ${ownerTokenB}`)).status).toBe(401);
    expect((await request(app).post("/v1/portal/portal-b/login")
      .send({ email: "compartido@portal.test", password: TEST_PASSWORD })).status).toBe(401);
    expect((await request(app).post("/v1/portal/portal-b/login")
      .send({ email: "compartido@portal.test", password: "contraseña-nueva-123" })).status).toBe(200);
  });

  it("registra trabajos, selección y gastos sin exponerlos en el portal", async () => {
    const path = "/v1/portal/portal-a/solicitudes";
    const auth = "Bearer " + renterTokenA;
    const created = await adminA.post("/v1/rental-requests").set("x-csrf-token",csrfA).send({ requested_by_person_id:renterA,
      contract_id: contractA, type: "reclamo", title: "Ruido en la medianera", body: "Desde anoche se escucha un golpeteo."
    }).expect(201);
    const id = created.body.item.id as string;
    expect(created.body.item.code).toMatch(/^REC-\d{4}-\d{4}$/);
    const inbox = async () => (await adminA.get("/v1/rental-requests?status=abiertas").expect(200)).body.data as
      { id: string; code: string; requester: string; requester_id: string; unread: boolean; last_message: { body: string; fromClient: boolean } }[];
    const row = (await inbox()).find(r => r.id === id)!;
    expect(row).toMatchObject({code:created.body.item.code, requester_id:renterA, unread:false});
    const pathStaff = "/v1/rental-requests/"+id;
    const add = (section:string, body:string, extra:Record<string,unknown>={}) =>
      adminA.post(pathStaff+"/entries").set("x-csrf-token",csrfA).send({section, body, operation_id:crypto.randomUUID(), ...extra});
    const rows = async () => (await adminA.get(pathStaff).expect(200)).body.messages as {
      id:string; body:string; entry:{section:string; quote_id?:string; amount?:string; currency?:string};
    }[];
    await add("trabajo","Pintar").expect(204);
    const work_id = (await rows()).find(m => m.entry.section==="trabajo")!.id;
    const amount = {work_id, amount:"100.50", provider:"Pinturas A", payer:"propietario"};
    await add("presupuesto","Dos manos", amount).expect(204);
    await add("presupuesto","Tres manos",{...amount,provider:"Pinturas B"}).expect(204);
    const quotes = (await rows()).filter(m => m.entry.section==="presupuesto");
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.entry.currency).toBe("ARS");
    for (const quote of quotes) await add("seleccion","Elección registrada",{work_id,quote_id:quote.id}).expect(204);
    await add("gasto","Selección anterior",{...amount,quote_id:quotes[0]!.id}).expect(409);
    const expense = {...amount, amount:"120.75", quote_id:quotes[1]!.id, operation_id:crypto.randomUUID()};
    await add("gasto","Factura final",expense).expect(204);
    await add("gasto","Factura final",expense).expect(204);
    expect((await rows()).filter(m => m.entry.section==="gasto")).toHaveLength(1);
    expect((await rows()).filter(m => m.entry.section==="seleccion")).toHaveLength(2);
    await add("presupuesto","Cambiar válvula",{amount:"2500",provider:"Sanitarios",payer:"por_definir",date:"2026-11-25"}).expect(204);
    const initialQuote = (await rows()).find(m => m.body === "Cambiar válvula" && m.entry.section === "presupuesto");
    expect(initialQuote?.entry).toMatchObject({work_id:expect.any(String),date:"2026-11-25",amount:"2500",currency:"ARS"});
    await add("nota","Solo para el equipo").expect(204);
    await add("avance","Se terminó el trabajo",{shared:true,status:"resuelta"}).expect(204);
    await add("nota","Caso cerrado").expect(409);
    await adminA.patch(pathStaff).set("x-csrf-token",csrfA).send({status:"en_curso"}).expect(204);
    await adminB.post(pathStaff+"/entries").set("x-csrf-token",csrfB).send({section:"trabajo",body:"Otro",operation_id:crypto.randomUUID()}).expect(404);
    const visible = await request(app).get(path+"/"+id).set("Authorization",auth).expect(200);
    expect(visible.body.messages.map((m:{body:string})=>m.body)).toEqual(["Se terminó el trabajo","Estado: En gestión"]);
    // Búsqueda por código y filtro por persona.
    const byCode = (await adminA.get("/v1/rental-requests?q=" + encodeURIComponent(created.body.item.code)).expect(200)).body.data as { id: string }[];
    expect(byCode.map((r) => r.id)).toEqual([id]);
    const byPerson = (await adminA.get("/v1/rental-requests?person_id=" + renterA).expect(200)).body.data as { id: string }[];
    expect(byPerson.map((r) => r.id)).toContain(id);

    // Panel lateral: contactos, otras solicitudes y archivos.
    const detail = (await adminA.get(`/v1/rental-requests/${id}`).expect(200)).body;
    expect(detail.contacts.tenant.id).toBe(renterA);
    expect(detail.contacts.owner.id).toBe(ownerA);
    expect(detail.others).toBe(byPerson.length - 1);
    expect(Array.isArray(detail.files)).toBe(true);
    expect((await request(app).get(`${path}/${id}`).set("Authorization", auth).expect(200)).body.contacts).toBeUndefined();

    // Aislamiento: otra inmobiliaria no la ve ni la marca como leída.
    await adminB.get(`/v1/rental-requests/${id}`).expect(404);
    await adminB.post(`/v1/rental-requests/${id}/read`).set("x-csrf-token", csrfB).expect(404);
    expect(((await adminB.get("/v1/rental-requests?q=" + created.body.item.code).expect(200)).body.data as unknown[])).toHaveLength(0);
  });
});
