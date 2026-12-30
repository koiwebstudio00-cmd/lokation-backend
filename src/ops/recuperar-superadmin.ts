// Se compila dentro de la imagen de producción y lo corre una persona desde el
// servidor: npm run recuperar-superadmin -- <email>
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { recuperarSuperadmin } from "../modules/platform/recuperar.cli.js";

const url = process.env.DATABASE_URL_MIGRATE, email = process.argv[2];
if (!url || !email) throw new Error("Falta DATABASE_URL_MIGRATE o el email.");
const prisma = new PrismaClient({ datasources: { db: { url } } });
recuperarSuperadmin(prisma, email)
  .then((clave) => console.log(`\nClave nueva de ${email}: ${clave}\nNo se vuelve a mostrar. Al entrar hay que activar los dos pasos.\n`))
  .catch((error: unknown) => { console.error(`\n✖ ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
