import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { config } from "../../src/config.js";

export function localOwner() {
  if (config.NODE_ENV !== "development") throw new Error("El seed requiere NODE_ENV=development.");
  for (const name of ["DATABASE_URL","DATABASE_URL_MIGRATE"]) {
    const url = new URL(process.env[name] ?? "");
    if (!["postgres:", "postgresql:"].includes(url.protocol) ||
        !["localhost", "127.0.0.1"].includes(url.hostname) || url.port !== "5433" ||
        url.pathname !== "/ubikka_dev" || [...url.searchParams].some(([k,v]) => k !== "schema" || v !== "public")) {
      throw new Error(name + " debe apuntar a ubikka_dev local en el puerto 5433.");
    }
  }
  return new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_MIGRATE! });
}
