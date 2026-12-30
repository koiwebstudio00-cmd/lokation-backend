import { ZernioApiError } from "../../lib/zernio.js";
import type { Tx } from "../../lib/prisma.js";

export class SinCupo extends Error {}

type Cargo = { clase: "mensaje" | "seguimiento" | "aviso"; paso?: number; plantillaId?: string };

async function reservar(tx: Tx, chat: string, claves: string[], textos: string[], cargo: Cargo, intento?: string) {
  const [fila] = await tx.$queryRaw<{ disponible: boolean }[]>`SELECT reservar_salidas(
    ${chat}::uuid, ${claves}::text[], ${textos}::text[], ${cargo.clase},
    ${intento ?? null}::uuid, ${cargo.paso ?? null}::integer, ${cargo.plantillaId ?? null}::uuid) AS disponible`;
  return fila?.disponible === true;
}

export async function reservarTurno(tx: Tx, chat: string, turno: string, textos: string[]) {
  const lote = (partes: string[]) => reservar(tx, chat, partes.map((_, i) => `reply:${turno}:${i}`), partes, { clase: "mensaje" });
  if (await lote(textos)) return textos;
  const unido = textos.join("\n\n");
  if (textos.length > 1 && unido.length <= 10000 && await lote([unido])) return [unido];
  return null;
}

export async function prepareAttempt(
  tx: Tx,
  input: { tenantId: string; conversationId: string; operationKey: string; content: string; handoffId?: string },
  cargo: Cargo = { clase: "mensaje" }
) {
  const { count } = await tx.outboundMessageAttempt.createMany({
    data: [{ ...input, handoffId: input.handoffId ?? null }], skipDuplicates: true
  });
  const attempt = await tx.outboundMessageAttempt.findUniqueOrThrow({
    where: { tenantId_operationKey: { tenantId: input.tenantId, operationKey: input.operationKey } }
  });
  if (attempt.conversationId !== input.conversationId) {
    throw new Error("Clave de envío reutilizada para otra conversación");
  }
  // Lanzar dentro de la transacción revierte también el intento sin cupo.
  if (count === 1 && !await reservar(tx, input.conversationId, [input.operationKey], [input.content], cargo, attempt.id))
    throw new SinCupo();
  return { attempt, created: count === 1 };
}

export function markSent(tx: Tx, id: string, providerMessageId: string | null) {
  return tx.outboundMessageAttempt.updateMany({
    where: { id, status: "attempted" },
    data: { status: "sent", providerMessageId, resolvedAt: new Date() }
  });
}

// Solo un rechazo inequívoco permite devolver el cupo automáticamente.
export function resolverFallo(tx: Tx, id: string, error: unknown) {
  return error instanceof ZernioApiError && [400, 401, 403, 404, 413, 422].includes(error.httpStatus ?? 0)
    ? markCancelled(tx, id) : markUncertain(tx, id);
}

export function markUncertain(tx: Tx, id: string) {
  return tx.outboundMessageAttempt.updateMany({
    where: { id, status: "attempted" },
    data: { status: "uncertain", resolvedAt: new Date() }
  });
}

export function markCancelled(tx: Tx, id: string) {
  return tx.outboundMessageAttempt.updateMany({
    where: { id, status: "attempted" },
    data: { status: "cancelled", resolvedAt: new Date() }
  });
}
