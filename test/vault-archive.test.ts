import request from "supertest";
import { strFromU8, unzipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("ZIP de la bóveda", () => {
  const app = buildTestApp();
  const admin = request.agent(app), reader = request.agent(app), other = request.agent(app);
  let csrf: string, root: string, child: string, empty: string, nested: string, loose: string, hidden: string;

  async function folder(name: string, parentId?: string) {
    const response = await admin.post("/v1/vault-folders").set("x-csrf-token", csrf)
      .send({ name, parentId }).expect(201);
    return response.body.folder.id as string;
  }
  async function file(title: string, content: string, folderId?: string) {
    const response = await admin.post("/v1/rental-documents").set("x-csrf-token", csrf)
      .query({ title, originalName: "original.pdf", kind: "otro", folderId })
      .set("Content-Type", "application/octet-stream").send(Buffer.from("%PDF-1.4 " + content)).expect(201);
    return response.body.document.id as string;
  }
  async function redeem(url: string) {
    const target = new URL(url);
    return request(app).get(target.pathname + target.search).responseType("arraybuffer");
  }
  const ticket = "/v1/rental-documents/archive-ticket";
  beforeAll(async () => {
    await truncateAll();
    const a = await seedTenantWithUsers("zip-a"), b = await seedTenantWithUsers("zip-b");
    csrf = (await admin.post("/v1/auth/login").send({ email: a.admin.email, password: TEST_PASSWORD }).expect(200)).body.csrf_token;
    await reader.post("/v1/auth/login").send({ email: a.agente.email, password: TEST_PASSWORD }).expect(200);
    await other.post("/v1/auth/login").send({ email: b.admin.email, password: TEST_PASSWORD }).expect(200);
    root = await folder("Contratos");
    await admin.patch("/v1/vault-folders/" + root).set("x-csrf-token", csrf).send({ access: { accessMode: "team" } }).expect(200);
    child = await folder("Sub/carpeta", root);
    empty = await folder("Vacía", root);
    nested = await file("Contrato", "primero", child);
    await file("Contrato", "segundo", child);
    loose = await file("Suelto", "suelto");
    hidden = await file("Privado", "oculto", root);
    await admin.patch("/v1/rental-documents/" + hidden).set("x-csrf-token", csrf).send({ access: { accessMode: "admin" } }).expect(200);
    const trashed = await file("Eliminado", "papelera", root);
    await admin.delete("/v1/rental-documents/" + trashed).set("x-csrf-token", csrf).expect(200);
  });
  function unpack(response: request.Response) {
    expect(response.status).toBe(200);
    expect(response.type).toBe("application/zip");
    return unzipSync(response.body);
  }
  it("incluye la selección mixta una vez y conserva ambos archivos homónimos", async () => {
    const grant = await admin.get(ticket).query({ ids: [nested, loose].join(","), folderIds: [child, root].join(",") }).expect(200);
    const zip = unpack(await redeem(grant.body.url));
    expect(Object.keys(zip).sort()).toEqual([
      "Contratos/", "Contratos/Privado.pdf", "Contratos/Sub_carpeta/", "Contratos/Sub_carpeta/Contrato.pdf",
      "Contratos/Sub_carpeta/Contrato (2).pdf", "Contratos/Vacía/", "Suelto.pdf",
    ].sort());
    expect(strFromU8(zip["Suelto.pdf"]!)).toBe("%PDF-1.4 suelto");
    expect(Object.entries(zip).filter(([path]) => path.startsWith("Contratos/Sub_carpeta/Contrato"))
      .map(([, bytes]) => strFromU8(bytes)).sort()).toEqual(["%PDF-1.4 primero", "%PDF-1.4 segundo"]);
  });
  it("descarga solo los archivos elegidos cuando no se seleccionan carpetas", async () => {
    const grant = await admin.get(ticket).query({ ids: [nested, loose].join(",") }).expect(200);
    expect(Object.keys(unpack(await redeem(grant.body.url))).sort()).toEqual(["Contrato.pdf", "Suelto.pdf"]);
  });
  it("descarga la carpeta con permiso de lectura y excluye documentos restringidos", async () => {
    const grant = await reader.get(ticket).query({ folderIds: root }).expect(200);
    const response = await redeem(grant.body.url);
    expect(response.headers["content-disposition"]).toContain("Contratos.zip");
    expect(Object.keys(unpack(response))).toHaveLength(5);
    const emptyGrant = await reader.get(ticket).query({ folderIds: empty }).expect(200);
    expect(Object.keys(unpack(await redeem(emptyGrant.body.url)))).toEqual(["Vacía/"]);
  });
  it("valida la selección y revalida acceso al usar el enlace", async () => {
    await admin.get(ticket).expect(400);
    await other.get(ticket).query({ folderIds: root }).expect(404);
    await other.get("/v1/rental-documents/archive").query({ ids: nested }).expect(404);
    await reader.get(ticket).query({ ids: hidden, folderIds: root }).expect(404);
    const grant = await reader.get(ticket).query({ folderIds: root }).expect(200);
    await admin.patch("/v1/vault-folders/" + root).set("x-csrf-token", csrf).send({ access: { accessMode: "admin" } }).expect(200);
    expect((await redeem(grant.body.url)).status).toBe(404);
  });
});
