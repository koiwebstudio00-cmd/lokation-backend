import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const url = process.env.DATABASE_URL_MIGRATE;
if (!url) throw new Error("Falta DATABASE_URL_MIGRATE");
const db = new PrismaClient({ datasourceUrl: url });
try {
  let procesadas = 0;
  for (;;) {
    const [r] = await db.$queryRaw<{ n: number }[]>`SELECT crm_importar_lote(500) AS n`;
    if (!r!.n) break;
    procesadas += r!.n;
  }
  const control = await db.$queryRaw<{ tenant_id: string; total: number; diferencias: number }[]>`
    SELECT l.tenant_id, count(*)::int AS total, count(*) FILTER (
      WHERE l.etapa IS NULL OR l.etapa IS DISTINCT FROM m.etapa OR l.estado<>crm_estado(l.etapa)
    )::int AS diferencias FROM leads l LEFT JOIN lead_movimientos m
      ON (m.tenant_id,m.lead_id,m.version)=(l.tenant_id,l.id,l.etapa_version)
    GROUP BY l.tenant_id ORDER BY l.tenant_id`;
  console.log({ procesadas, control });
  if (control.some(r => r.diferencias)) throw new Error("Hay filas bloqueadas o inconsistentes.");
} finally {
  await db.$disconnect();
}
