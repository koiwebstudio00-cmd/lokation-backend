import { performance } from "node:perf_hooks";
import request from "supertest";
import { getPrisma } from "../src/lib/prisma.js";
import { buildApp } from "../src/app.js";
import { ACCESS_COOKIE } from "../src/lib/cookies.js";
import { signAccessToken } from "../src/lib/tokens.js";
import { localOwner } from "../prisma/demo-inmobiliaria/local.js";
import { id, staffId, team, tenantId } from "../prisma/demo-inmobiliaria/fixtures.js";

// Muestra fija y de solo lectura. El propietario resuelve usuarios locales,
// todas las mediciones pasan por la API y el rol runtime con RLS.
const db = localOwner();
process.env.CRM_MEDIR_SQL = "1";
let consultas = 0;
getPrisma().$on("query" as never, () => { consultas++; });
const app = buildApp();
try {
  for (const [alias, , rol] of team) {
    const user = await db.user.findUniqueOrThrow({
      where: { tenantId, id: staffId(alias) }, include: { tenant: true }
    });
    const token = await signAccessToken({ userId: user.id, tenantId, rol,
      authVersion: user.tenant!.authVersion, userAuthVersion: user.authVersion });
    const get = (path: string) => request(app).get("/v1/leads" + path).set("Cookie", ACCESS_COOKIE + "=" + token);
    const path = "?limit=100&excluir_agente_web=true";
    if (rol === "community") {
      await get(path).expect(403);
      console.log(alias, 403);
      continue;
    }
    const { body } = await get(path).expect(200);
    if (body.meta.total !== body.data.length) throw new Error("La muestra supera una página");
    const counts: Record<string, number> = {};
    for (const lead of body.data) {
      const seller = team.find(([key]) => staffId(key) === lead.assignedTo)?.[0] ?? "otro";
      for (const k of [lead.canal, lead.estado, seller, lead.tomadoAt ? "tomadas" : "sin_tomar"]) {
        counts[k] = (counts[k] ?? 0) + 1;
      }
    }
    console.log(alias, body.meta.total, JSON.stringify(counts));
    if (alias !== "direccion") continue;
    const paths = [path, "/" + id("whatsapp/nueva")];
    if (process.argv.includes("--pipeline")) paths.push("/pipeline?excluir_agente_web=true&cierres=todos");
    for (const route of paths) {
      const times: number[] = [];
      for (let i = 0; i <= 10; i++) {
        consultas = 0;
        const start = performance.now();
        const { body: result } = await get(route).expect(200);
        if (i) times.push(performance.now() - start);
        if (result.columnas && result.columnas.reduce((n: number, c: {total: number}) => n + c.total, 0) !== body.meta.total)
          throw new Error("Totales incompatibles");
      }
      times.sort((a, b) => a - b);
      console.log(route, "mediana ms", ((times[4]! + times[5]!) / 2).toFixed(1), "sentencias SQL (incluye transacciones)", consultas);
    }
  }
} finally {
  await db.$disconnect();
}
