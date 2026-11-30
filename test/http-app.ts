import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { afterAll, beforeAll } from "vitest";
import { buildApp } from "../src/app.js";

// Supertest envía a 127.0.0.1. Reservar el puerto en esa misma interfaz
// durante la suite evita que una petición llegue a otro servicio local.
export function serveTestApp(handler: RequestListener) {
  const server = createServer(handler);
  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });
  afterAll(() => server[Symbol.asyncDispose]());
  return server;
}

export function buildTestApp() {
  return serveTestApp(buildApp());
}
