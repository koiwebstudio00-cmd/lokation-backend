import type { PrismaClient } from "@prisma/client";

/** Una consulta abierta para el recorrido del portal, incluso si el equipo ya atendió la anterior. */
export async function ensureOpenDemoInquiry(
  db: PrismaClient,
  tenantId: string,
  contractId: string,
  accountId: string,
  suffix: string
) {
  const title = `Consulta de alquiler demo ${suffix.toUpperCase()}`;
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${contractId}), hashtext(${title}))`;
    const where = { tenantId, contractId, accountId, category: "consulta" };
    const existing = await tx.rentalInquiry.findMany({
      where: { ...where, OR: [{ title }, { title: { startsWith: title + " (" } }] },
      select: { title: true, status: true }
    });
    if (existing.some(inquiry => inquiry.status === "abierta")) return;

    const titles = new Set(existing.map(inquiry => inquiry.title));
    let nextTitle = title;
    for (let n = 2; titles.has(nextTitle); n++) nextTitle = `${title} (${n})`;
    await tx.rentalInquiry.create({ data: {
      ...where, title: nextTitle, status: "abierta",
      description: "Quisiera saber cuándo se acredita el pago informado en el portal."
    } });
  });
}
