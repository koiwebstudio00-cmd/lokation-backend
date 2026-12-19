import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";

// El origen del respaldo es también efímero. Nunca copiar la base del operador.
const url = new URL(process.env.DATABASE_URL_TEST ?? "");
if (!["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost","127.0.0.1","[::1]"].includes(url.hostname) ||
    !url.pathname.endsWith("_test") || [...url.searchParams].some(([k,v])=>k!=="schema" || v!=="public"))
  throw new Error("Se requiere DATABASE_URL_TEST local con sufijo _test.");
const gestor = new PrismaClient({ datasourceUrl: url.href });
const carpeta = mkdtempSync(join(tmpdir(),"crm-ensayo-"));
const creadas = new Map<string,PrismaClient>();
const schema = join(carpeta,"schema.prisma");
const corte = "20261218010000_crm_etapas";

function ejecutar(programa:string, args:string[], base:URL, input?:Buffer) {
  const env = { ...process.env, DATABASE_URL:base.href, PGHOST:base.hostname.replace("[","").replace("]",""),
    PGPORT:base.port || "5432", PGDATABASE:base.pathname.slice(1),
    PGUSER:decodeURIComponent(base.username), PGPASSWORD:decodeURIComponent(base.password) };
  const r = spawnSync(programa,args,{env,input,maxBuffer:32*1024*1024});
  if (r.error || r.status!==0) {
    // Nunca imprimir el entorno o la cadena de conexión.
    const codigo = /P\d{4}/.exec(r.stdout?.toString()+r.stderr?.toString())?.[0] ?? r.error?.name ?? r.status;
    throw new Error("Falló "+programa+" en el ensayo local ("+codigo+").");
  }
  return r.stdout;
}
async function temporal() {
  const nombre = "crm_test_"+randomUUID().replaceAll("-","");
  await gestor.$executeRawUnsafe('CREATE DATABASE "' + nombre + '" TEMPLATE template0');
  const base = new URL("/"+nombre,url);
  const db = new PrismaClient({datasourceUrl:base.href});
  creadas.set(nombre,db);
  return {base,db};
}

async function huella(db:PrismaClient) {
  return db.$queryRaw`SELECT
    (SELECT md5(string_agg(row(id,tenant_id,estado,assigned_to,tomado_at,created_at,updated_at)::text,',' ORDER BY id)) FROM leads) AS consultas,
    (SELECT md5(string_agg(id::text,',' ORDER BY id)) FROM notifications) AS avisos,
    (SELECT count(*)::int FROM push_salientes) AS push`;
}
try {
  const origen = await temporal();
  const destino = await temporal();
  cpSync("prisma/schema.prisma",schema);
  cpSync("prisma/migrations",join(carpeta,"migrations"),{recursive:true,filter:p=>!/^\d{14}_/.test(basename(p)) || basename(p)<corte});
  const prisma = join(process.cwd(),"node_modules/.bin/prisma");
  ejecutar(prisma,["migrate","deploy","--schema",schema],origen.base);
  await origen.db.$executeRaw`INSERT INTO tenants(nombre,slug) VALUES ('Prueba A','ensayo-a'),('Prueba B','ensayo-b')`;
  await origen.db.$executeRaw`INSERT INTO users(tenant_id,nombre,email,password_hash,rol)
    SELECT id,'Prueba',slug||'@example.test','inactivo','admin' FROM tenants WHERE slug IN ('ensayo-a','ensayo-b')`;
  await origen.db.$executeRaw`INSERT INTO leads(tenant_id,assigned_to,nombre,mensaje,estado,canal,created_at,updated_at)
    SELECT tenant_id,id,'Prueba','Prueba',e::lead_estado,'manual','2026-11-10','2026-11-12'
    FROM users CROSS JOIN unnest(ARRAY['nueva','en_contacto','ganada','perdida']) e WHERE email LIKE 'ensayo-%@example.test'`;
  const antes=await huella(origen.db);
  const dump=ejecutar("pg_dump",["--format=custom"],origen.base);
  ejecutar("pg_restore",["--exit-on-error","--single-transaction","--dbname",destino.base.pathname.slice(1)],destino.base,dump);
  assert.deepEqual(await huella(destino.db),antes);
  console.log("OK respaldo y restauración transaccional sobre segunda base efímera");
  ejecutar(prisma,["migrate","deploy"],destino.base);
  assert.deepEqual(await huella(destino.db),antes);
  const movimientos=await destino.db.leadMovimiento.count({where:{origen:"importacion"}});
  assert.equal(movimientos,8);
  for (let i=0;i<2;i++) assert.deepEqual(await destino.db.$queryRaw`SELECT crm_importar_lote(500) AS n`,[{n:0}]);
  assert.deepEqual(await destino.db.$queryRaw`SELECT count(*)::int AS n FROM crm_plazos`,[{n:0}]);
  assert.deepEqual(await destino.db.$queryRaw`SELECT count(*)::int AS n FROM crm_correos`,[{n:0}]);
  const tenant=await destino.db.tenant.findUniqueOrThrow({where:{slug:"ensayo-a"}});
  assert.equal(tenant.crmEscritura || tenant.crmLectura || tenant.crmFichaEditable || tenant.crmAutomatizaciones || tenant.crmAvisos,false);
  const visibles=await destino.db.$transaction(async tx=>{
    await tx.$executeRaw`SET LOCAL ROLE app_rt`;
    await tx.$executeRaw`SELECT set_config('app.tenant_id',${tenant.id},true),set_config('app.rol','admin',true)`;
    return tx.lead.count();
  });
  assert.equal(visibles,4);
  console.log("OK migración desde antes del tablero, 8 consultas, fechas y avisos intactos, 4 visibles por RLS y dos conciliaciones sin pendientes");
} finally {
  // Sólo nombres generados por esta ejecución tras un CREATE exitoso.
  for (const [nombre,db] of creadas) {
    await db.$disconnect();
    await gestor.$executeRawUnsafe('DROP DATABASE "' + nombre + '"');
  }
  await gestor.$disconnect();
  rmSync(carpeta,{recursive:true,force:true});
}
