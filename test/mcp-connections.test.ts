import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD } from "./helpers.js";
import { runWithContext } from "../src/lib/prisma.js";

const path = "/v1/integrations/mcp/connections";
describe.runIf(DB_AVAILABLE)("conexiones MCP del administrador", () => {
  const app = buildTestApp();
  const session = request.agent(app);
  let csrf: string;
  let own: string;
  let other: string;
  let sibling: string;
  let actor: { rol: "admin"; tenantId: string; userId: string };
  let sellerEmail: string;

  beforeAll(async () => {
    const a = await seedTenantWithUsers("mcp-a-" + randomUUID());
    const b = await seedTenantWithUsers("mcp-b-" + randomUUID());
    sellerEmail = a.agente.email;
    const admin2 = await adminDb().user.create({ data: {
      tenantId: a.tenant.id, rol: "admin", nombre: "Segundo admin",
      passwordHash: a.admin.passwordHash, email: randomUUID() + "@example.test"
    } });
    const grant = (userId: string, tenantId: string, clientId: string) =>
      runWithContext({ rol: "admin", tenantId, userId }, tx => tx.mcpConnection.create({
        data: { userId, tenantId, clientId, clientName: clientId, scopes: ["resumen:leer"],
          issuer: "https://auth.example.com", resource: "https://api.example.com/mcp",
          userAuthVersion: 0, tenantAuthVersion: 0 }
      }));
    actor = { rol: "admin", userId: a.admin.id, tenantId: a.tenant.id };
    own = (await grant(a.admin.id, a.tenant.id, "cliente-a")).id;
    other = (await grant(b.admin.id, b.tenant.id, "cliente-b")).id;
    sibling = (await grant(admin2.id, a.tenant.id, "cliente-c")).id;
    await grant(a.admin.id, a.tenant.id, "otro-cliente");
    const login = await session.post("/v1/auth/login").send({ email: a.admin.email, password: TEST_PASSWORD }).expect(200);
    csrf = login.body.csrf_token;
  });

  it("aplica aislamiento por persona e inmobiliaria también en PostgreSQL", async () => {
    const rows = await runWithContext(actor, tx => tx.mcpConnection.findMany());
    expect(rows.map(row => row.clientId).sort()).toEqual(["cliente-a", "otro-cliente"]);
    const result = await session.get(path).expect(200);
    expect(result.body.connections).toHaveLength(2);
    for (const id of [other, sibling]) {
      await session.delete(path + "/" + id).set("x-csrf-token", csrf).expect(404);
      expect((await adminDb().mcpConnection.findUniqueOrThrow({ where: { id } })).revokedAt).toBeNull();
    }
  });

  it("exige sesión de administrador y CSRF para revocar", async () => {
    await request(app).get(path).expect(401);
    const seller = request.agent(app);
    await seller.post("/v1/auth/login").send({ email: sellerEmail, password: TEST_PASSWORD }).expect(200);
    await seller.get(path).expect(403);
    await session.delete(path + "/" + own).expect(403);
  });

  it("reintentar conserva la fecha de revocación y la otra conexión", async () => {
    const revoke = () => session.delete(path + "/" + own).set("x-csrf-token", csrf).expect(204);
    await revoke();
    const first = await adminDb().mcpConnection.findUniqueOrThrow({ where: { id: own } });
    expect(first.revokedAt).toBeInstanceOf(Date);
    await revoke();
    const result = await session.get(path).expect(200);
    expect(result.body.connections).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: own, revokedAt: first.revokedAt!.toISOString() }),
      expect.objectContaining({ clientId: "otro-cliente", revokedAt: null })
    ]));
  });
});
