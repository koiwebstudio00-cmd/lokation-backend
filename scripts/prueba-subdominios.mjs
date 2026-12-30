// Usa el build real de Next. Los hosts virtuales se prueban sin consultar DNS.
import "dotenv/config";
import assert from "node:assert/strict";
import console from "node:console";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { get } from "node:http";
import { setTimeout as esperar } from "node:timers/promises";
import process from "node:process";
import { URL } from "node:url";

const destino = new URL(process.env.DATABASE_URL_TEST);
assert(["localhost", "127.0.0.1"].includes(destino.hostname) && destino.pathname.endsWith("_test"));
await import("../test/setup.ts");
const { buildApp } = await import("../src/app.ts");
const { adminDb, seedTenantWithUsers } = await import("../test/helpers.ts");
const { getPrisma } = await import("../src/lib/prisma.ts");
const db = adminDb(), api = buildApp().listen(0, "127.0.0.1");
await once(api, "listening");
const puerto = 56440;

function pedir(hostname, slug, ruta) {
  return new Promise((resolve, reject) => {
    const peticion = get({ hostname, port: puerto, path: ruta, headers: { host: slug + ".cubiko.test:" + puerto } }, res => {
      let texto = "";
      res.setEncoding("utf8");
      res.on("data", dato => { texto += dato; });
      res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location, texto }));
    });
    peticion.on("error", reject);
    peticion.setTimeout(10000, () => peticion.destroy(new Error("Tiempo de espera agotado")));
  });
}

try {
  const sufijo = Date.now().toString(36);
  const a = await seedTenantWithUsers("prueba-a-" + sufijo);
  const b = await seedTenantWithUsers("prueba-b-" + sufijo);
  await db.tenant.updateMany({ where: { id: { in: [a.tenant.id, b.tenant.id] } }, data: { sitePublished: true } });
  const slug = a.tenant.slug, origen = "http://" + slug + ".cubiko.test:" + puerto;
  for (let i = 0; i < 5; i++) await db.property.create({ data: {
    tenantId: a.tenant.id, userId: a.admin.id, titulo: "Inmueble de prueba " + i, slug: slug + "-" + i,
    operacion: "venta", tipo: "casa", precio: 95000 + i, moneda: "USD", ciudad: "Tucumán",
    ...(i === 4 && { estado: "borrador" })
  } });
  for (const host of ["127.0.0.1", "localhost"]) {
    const web = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", host, "-p", String(puerto)], {
      cwd: "../web-publica", env: { ...process.env, NODE_ENV: "production", PUBLIC_SITE_URL: "http://*.cubiko.test:" + puerto,
        API_URL: "http://127.0.0.1:" + api.address().port }, stdio: "inherit"
    });
    try {
      for (let i = 0; i < 60; i++) {
        assert.equal(web.exitCode, null);
        if (await pedir(host, slug, "/").catch(() => null)) break;
        await esperar(200);
      }
      for (const ruta of ["/", "/propiedades", "/propiedades/" + slug + "-0"]) {
        const r = await pedir(host, slug, ruta);
        assert.equal(r.status, 200, host + " " + ruta + " " + (r.location ?? r.status));
        assert(r.texto.includes('rel="canonical" href="' + origen + (ruta === "/" ? "" : ruta)), "URL canónica de " + ruta);
        if (ruta === "/propiedades") {
          for (let i = 0; i < 4; i++) assert(r.texto.includes("/propiedades/" + slug + "-" + i));
          assert(!r.texto.includes(slug + "-4"));
        }
      }
      const viejo = await pedir(host, slug, "/s/" + slug + "/propiedades?x=1");
      assert.equal(viejo.status, 308);
      assert.equal(viejo.location, origen + "/propiedades?x=1");
      assert.equal((await pedir(host, slug, "/propiedades?x=1")).status, 200);
      assert.equal((await pedir(host, b.tenant.slug, "/propiedades/" + slug + "-0")).status, 404);
      assert.equal((await pedir(host, slug, "/propiedades/" + slug + "-4")).status, 404);
      console.log("OK", host, "portada, cuatro ofertas, ficha, canónica, 308 único, aislamiento y borradores.");
    } finally {
      if (web.exitCode === null) { web.kill("SIGTERM"); await once(web, "exit"); }
    }
  }
} finally {
  api.close();
  await getPrisma().$disconnect();
  await db.$disconnect();
}
