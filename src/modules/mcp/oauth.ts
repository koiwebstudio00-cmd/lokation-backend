import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { Router } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTokenError, UnsupportedGrantTypeError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { approvalRoutes } from "./approvals.js";
import { registerReadTools } from "./read-tools.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithContext } from "../../lib/prisma.js";
import { ApiError } from "../../lib/errors.js";
import { assertCurrentAccount } from "../../middleware/auth.js";

export const mcpScopes = ["resumen:leer", "propiedades:leer", "alquileres:leer", "propiedades:borradores", "alquileres:borradores", "propiedades:publicar", "alquileres:activar", "cobros:registrar"];
const callback = z.string().url().refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash && (url.protocol === "https:" ||
    (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)));
});
const registry = z.array(z.object({
  client_id: z.string().min(1), client_name: z.string().min(1),
  redirect_uris: z.array(callback).nonempty(), client_secret: z.string().min(32).optional()
})).nonempty();
const ticketSchema = z.object({
  id: z.string().uuid(), clientId: z.string(), redirectUri: z.string(), state: z.string().optional(),
  challenge: z.string(), scopes: z.array(z.string())
});
const actorSchema = z.object({ userId: z.string().uuid(), tenantId: z.string().uuid(),
  userAuthVersion: z.number().int(), authVersion: z.number().int(), rol: z.literal("admin") });
const codeSchema = ticketSchema.extend({ actor: actorSchema });
const accessSchema = z.object({ id: z.string().uuid(), actor: actorSchema, clientId: z.string(), exp: z.number() });

export interface OAuthConfig {
  MCP_OAUTH_CLIENTS?: string;
  MCP_OAUTH_SIGNING_KEY?: string;
  FRONT_URL?: string;
}

export function oauthRoutes(config: OAuthConfig, resource: URL, issuer: string, metadataUrl: URL) {
  const router = Router();
  const key = config.MCP_OAUTH_SIGNING_KEY;
  if (!key || !/^[a-fA-F0-9]{64}$/.test(key) || !config.MCP_OAUTH_CLIENTS || !config.FRONT_URL)
    throw new Error("OAuth MCP requiere clientes registrados, FRONT_URL y una clave hexadecimal de 32 bytes.");
  if (new URL(issuer).origin !== resource.origin || new URL(issuer).pathname !== "/")
    throw new Error("El emisor OAuth integrado requiere el origen público del recurso.");
  const clients = registry.parse(JSON.parse(config.MCP_OAUTH_CLIENTS));
  if (new Set(clients.map(c => c.client_id)).size !== clients.length) throw new Error("Cliente MCP duplicado.");
  const signingKey = Buffer.from(key, "hex");
  const sign = (kind: string, payload: object, seconds: number) => jwt.sign({ ...payload, kind }, signingKey,
    { issuer, audience: resource.href, expiresIn: seconds, algorithm: "HS256" });
  function decode(kind: string, token: string) {
    try {
      const claims = jwt.verify(token, signingKey, { algorithms: ["HS256"], issuer, audience: resource.href });
      if (typeof claims === "object" && claims.kind === kind) return claims;
    } catch { /* Credencial inválida o vencida. */ }
    return null;
  }
  function readCode(token: string, client: string) {
    const parsed = codeSchema.safeParse(decode("code", token));
    if (!parsed.success || parsed.data.clientId !== client) throw new InvalidGrantError("Código inválido o vencido.");
    return parsed.data;
  }
  const provider = {
    clientsStore: { getClient: id => {
      const client = clients.find(c => c.client_id === id);
      return client && { ...client, token_endpoint_auth_method: client.client_secret ? "client_secret_post" : "none" };
    } },
    async authorize(client, params, res) {
      const scopes = params.scopes?.length ? [...new Set(params.scopes)] : ["alquileres:leer", "propiedades:leer", "resumen:leer"];
      if (scopes.some(s => !mcpScopes.includes(s))) throw new InvalidScopeError("Permiso no disponible.");
      if (params.resource?.href !== resource.href || !client.redirect_uris.includes(params.redirectUri) ||
          !/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge) || (params.state?.length ?? 0) > 512)
        throw new InvalidRequestError("Revisá el recurso, el retorno y el desafío PKCE.");
      const ticket = sign("consent", { id: randomUUID(), clientId: client.client_id, scopes,
        redirectUri: params.redirectUri, challenge: params.codeChallenge, state: params.state }, 600);
      const url = new URL("/conexiones-ia/autorizar", config.FRONT_URL);
      url.searchParams.set("solicitud", ticket);
      res.set("Cache-Control", "no-store").redirect(url.href);
    },
    async challengeForAuthorizationCode(client, code) { return readCode(code, client.client_id).challenge; },
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri, requestedResource) {
      const grant = readCode(code, client.client_id);
      if (grant.redirectUri !== redirectUri || (requestedResource && requestedResource.href !== resource.href))
        throw new InvalidGrantError("El retorno o el recurso no coinciden.");
      try {
        await assertCurrentAccount(grant.actor);
        await runWithContext(grant.actor, tx => tx.mcpConnection.create({ data: {
          id: grant.id, userId: grant.actor.userId, tenantId: grant.actor.tenantId, issuer, resource: resource.href,
          clientId: grant.clientId, clientName: client.client_name!, scopes: grant.scopes,
          userAuthVersion: grant.actor.userAuthVersion, tenantAuthVersion: grant.actor.authVersion
        } }));
      } catch (error) {
        if (error instanceof ApiError || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"))
          throw new InvalidGrantError("El código ya se usó o la cuenta perdió acceso.");
        throw error;
      }
      return { access_token: sign("access", { id: grant.id, actor: grant.actor, clientId: grant.clientId }, 3600),
        expires_in: 3600, token_type: "Bearer", scope: grant.scopes.join(" ") };
    },
    async exchangeRefreshToken() { throw new UnsupportedGrantTypeError("Volvé a autorizar la conexión."); },
    async verifyAccessToken(token) {
      const parsed = accessSchema.safeParse(decode("access", token));
      if (!parsed.success) throw new InvalidTokenError("Credencial inválida o vencida.");
      const { id, actor, clientId, exp } = parsed.data;
      try { await assertCurrentAccount(actor); }
      catch (err) { if (err instanceof ApiError) throw new InvalidTokenError("Acceso retirado."); throw err; }
      const grant = await runWithContext(actor, tx => tx.mcpConnection.findFirst({
        where: { id, tenantId: actor.tenantId, userId: actor.userId, issuer, resource: resource.href,
          clientId, revokedAt: null, userAuthVersion: actor.userAuthVersion, tenantAuthVersion: actor.authVersion },
        select: { scopes: true, user: { select: { tenant: { select: { mcpReadsEnabled: true, mcpDraftsEnabled: true, mcpActionsEnabled: true } } } } }
      }));
      if (!grant || !clients.some(c => c.client_id === clientId)) throw new InvalidTokenError("Conexión inactiva.");
      return { token, clientId, scopes: grant.scopes, expiresAt: exp, connectionId: id, actor,
        draftsEnabled: grant.user.tenant?.mcpDraftsEnabled === true, actionsEnabled: grant.user.tenant?.mcpActionsEnabled === true,
        readsEnabled: grant.user.tenant?.mcpReadsEnabled === true };
    }
  } satisfies OAuthServerProvider;
  router.use("/.well-known/oauth-authorization-server", metadataHandler({
    issuer, authorization_endpoint: new URL("/authorize", issuer).href, token_endpoint: new URL("/token", issuer).href,
    scopes_supported: mcpScopes, response_types_supported: ["code"], grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none", "client_secret_post"]
  }));
  router.use("/authorize", authorizationHandler({ provider }));
  router.use("/token", tokenHandler({ provider }));
  router.use(approvalRoutes(issuer,resource.href,clients.map(c => c.client_id)));
  const consent = "/v1/integrations/mcp/consent";
  router.post(consent, requireAuth, requireRole("admin"), async (req, res) => {
    const { ticket, decision } = z.object({ ticket: z.string().max(8192), decision: z.enum(["preview", "allow", "deny"]) }).parse(req.body);
    const actor = actorSchema.parse(req.auth);
    const decoded = decode(decision === "preview" ? "consent" : "review", ticket);
    if (decision !== "preview" && (!decoded || decoded.sub !== actor.userId || decoded.tenant !== actor.tenantId ||
        decoded.userVersion !== actor.userAuthVersion || decoded.tenantVersion !== actor.authVersion))
      throw new ApiError("FORBIDDEN", "La sesión cambió. Revisá la solicitud otra vez.");
    const parsed = ticketSchema.safeParse(decoded);
    const client = clients.find(c => c.client_id === parsed.data?.clientId);
    if (!parsed.success || !client || !client.redirect_uris.includes(parsed.data.redirectUri))
      throw new ApiError("VALIDATION_ERROR", "La solicitud venció o cambió. Iniciá la conexión de nuevo.");
    const grant = parsed.data;
    res.set("Cache-Control", "no-store");
    if (decision === "preview") {
      const tenant = await runWithContext(actor, tx => tx.tenant.findUniqueOrThrow({ where: { id: actor.tenantId }, select: { nombre: true } }));
      const review = sign("review", { ...grant, sub: actor.userId, tenant: actor.tenantId,
        userVersion: actor.userAuthVersion, tenantVersion: actor.authVersion }, Math.min(300, decoded!.exp! - Math.floor(Date.now() / 1000)));
      res.json({ client: client.client_name, tenant: tenant.nombre, scopes: grant.scopes, review });
      return;
    }
    const url = new URL(grant.redirectUri);
    if (grant.state !== undefined) url.searchParams.set("state", grant.state);
    if (decision === "allow") url.searchParams.set("code", sign("code", { ...grant, actor }, 90));
    else url.searchParams.set("error", "access_denied");
    res.json({ redirect: url.href });
  });
  router.all("/mcp", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const origin = req.get("origin");
    if (origin && origin !== resource.origin && origin !== new URL(config.FRONT_URL!).origin) { res.sendStatus(403); return; }
    const token = /^Bearer ([^\s]+)$/i.exec(req.get("authorization") ?? "")?.[1];
    let grant;
    try {
      if (!token) throw new InvalidTokenError("Se necesita una credencial MCP.");
      grant = await provider.verifyAccessToken(token);
    } catch (err) {
      if (!(err instanceof InvalidTokenError)) throw err;
      res.set("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl.href}"${token ? ', error="invalid_token"' : ""}`).sendStatus(401);
      return;
    }
    if (req.method !== "POST") { res.set("Allow", "POST").sendStatus(405); return; }
    const server = new Server({ name: "Cubiko", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerReadTools(server, grant);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void server.close(); });
    await server.connect(transport);
    const message: IncomingMessage = req;
    await transport.handleRequest(message, res, req.body);
  });
  return router;
}
