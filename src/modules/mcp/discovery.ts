import { Router } from "express";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";

import { oauthRoutes, mcpScopes, type OAuthConfig } from "./oauth.js";

interface DiscoveryConfig extends OAuthConfig {
  MCP_RESOURCE_URL?: string;
  MCP_OAUTH_ISSUER?: string;
}

function httpsUrl(value: string, setting: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || /[?#]/.test(value)) {
    throw new Error(`${setting} requiere una URL HTTPS sin credenciales, parámetros ni fragmento.`);
  }
  return url;
}

export function mcpDiscoveryRoutes(config: DiscoveryConfig) {
  const { MCP_RESOURCE_URL, MCP_OAUTH_ISSUER } = config;
  const enabled = config.MCP_OAUTH_CLIENTS !== undefined || config.MCP_OAUTH_SIGNING_KEY !== undefined;
  const router = Router();
  if (!enabled && MCP_RESOURCE_URL === undefined && MCP_OAUTH_ISSUER === undefined) return router;
  if (!MCP_RESOURCE_URL || !MCP_OAUTH_ISSUER) {
    throw new Error("Configurar MCP_RESOURCE_URL y MCP_OAUTH_ISSUER juntos.");
  }
  const resource = httpsUrl(MCP_RESOURCE_URL, "MCP_RESOURCE_URL");
  if (resource.pathname !== "/mcp") throw new Error("MCP_RESOURCE_URL requiere la ruta /mcp.");
  httpsUrl(MCP_OAUTH_ISSUER, "MCP_OAUTH_ISSUER");
  const metadataUrl = new URL(getOAuthProtectedResourceMetadataUrl(resource));
  router.use(metadataUrl.pathname, metadataHandler({
    resource: resource.href,
    resource_name: "Cubiko",
    ...(enabled ? { scopes_supported: mcpScopes } : {}),
    authorization_servers: [MCP_OAUTH_ISSUER]
  }));

  if (enabled) {
    router.use(oauthRoutes(config, resource, MCP_OAUTH_ISSUER, metadataUrl));
    return router;
  }

  router.all("/mcp", (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!req.get("Authorization")) {
      res.set("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl.href}"`);
      res.sendStatus(401);
      return;
    }
    // Hasta verificar la identidad delegada, ninguna credencial habilita herramientas.
    res.status(503).json({ error: "MCP aún no está habilitado para ejecutar herramientas." });
  });
  return router;
}
