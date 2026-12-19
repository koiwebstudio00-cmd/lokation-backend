import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { operar, pasos } from "./operacion-crm.js";

const [, , nombre, id, aplicar, ...extras]=process.argv;
const paso=pasos.parse(nombre);
const tenant=z.string().uuid().parse(id);
const escritura=paso!=="estado" && paso!=="simular";
if (extras.length || (escritura ? aplicar!=="--aplicar" : aplicar!==undefined))
  throw new Error("Uso: npm run crm:piloto -- PASO UUID [--aplicar]. Sólo los cambios requieren --aplicar.");
const url=process.env.DATABASE_URL_MIGRATE;
if (!url) throw new Error("Falta DATABASE_URL_MIGRATE");
const db=new PrismaClient({datasourceUrl:url});
try {
  console.log(JSON.stringify(await operar(db,tenant,paso),null,2));
} catch {
  console.error("No se completó la operación. Revisá el tenant, el orden de activación y la conciliación antes de reintentar.");
  process.exitCode=1;
} finally { await db.$disconnect(); }
