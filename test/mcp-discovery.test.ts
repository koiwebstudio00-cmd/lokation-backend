import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { mcpDiscoveryRoutes } from "../src/modules/mcp/discovery.js";

const config = {
  MCP_RESOURCE_URL: "https://api.example.com/mcp",
  MCP_OAUTH_ISSUER: "https://auth.example.com/identidad"
};
const path = "/.well-known/oauth-protected-resource/mcp";
const app = express().use(mcpDiscoveryRoutes(config));

describe("descubrimiento del MCP administrativo", () => {
  it("anuncia la identidad configurada para el ambiente", async () => {
    const challenge = await request(app).post("/mcp").set("Host", "otro.example").expect(401);
    expect(challenge.headers["www-authenticate"]).toBe(`Bearer resource_metadata="https://api.example.com${path}"`);
    const metadata = await request(app).get(path).expect(200);
    expect(metadata.body).toEqual({
      resource: config.MCP_RESOURCE_URL,
      resource_name: "Cubiko",
      authorization_servers: [config.MCP_OAUTH_ISSUER]
    });
  });

  it("mantiene las herramientas fuera de servicio durante esta etapa", async () => {
    await request(app).post("/mcp").set("Authorization", "Bearer prueba").expect(503);
  });

  it("omite ambas rutas en ambientes sin MCP", async () => {
    const disabled = express().use(mcpDiscoveryRoutes({}));
    await request(disabled).get(path).expect(404);
    await request(disabled).post("/mcp").expect(404);
  });

  it.each([
    { MCP_RESOURCE_URL: config.MCP_RESOURCE_URL },
    { MCP_OAUTH_ISSUER: config.MCP_OAUTH_ISSUER },
    { ...config, MCP_RESOURCE_URL: "https://api.example.com/otra" },
    { ...config, MCP_OAUTH_ISSUER: "http://auth.example.com" },
    { ...config, MCP_OAUTH_ISSUER: "https://auth.example.com?dato=privado" }
  ])("rechaza configuración incompleta o ambigua", invalid => {
    expect(() => mcpDiscoveryRoutes(invalid)).toThrow();
  });
});
