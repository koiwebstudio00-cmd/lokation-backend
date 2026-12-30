import { esChatDeAlquiler } from "./pedidos-alquiler.js";
import { plantillaParaChat } from "../integrations/templates.js";
import { providerMessageId, type SendResult } from "./dispatch.service.js";
import { zernioFetch } from "../../lib/zernio.js";
import { cupoRestante } from "../../lib/limites.js";
import { latido } from "../../lib/latidos.js";
import { runWithContext } from "../../lib/prisma.js";
import * as agentRepo from "./repo.js";
import { correspondeInsistir } from "./seguimiento-criterio.js";
import * as followups from "./followup.repo.js";
import * as outbound from "./outbound.repo.js";
import { finalizarSeguimientoFantasma } from "./service.js";

const WORKER_CTX = { rol: "worker" as const };
const FOLLOWUP_DELAY_MS = 2 * 60 * 60 * 1000;
const FOLLOWUP_LEASE_MS = 5 * 60 * 1000;
const FOLLOWUP_RETRY_MS = 5 * 60 * 1000;
const FOLLOWUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const DIA_MS = 24 * 60 * 60 * 1000;

type SendFollowup = (input: {
  accountId: string;
  providerConversationId: string;
  message: string;
  template?: object;
  idempotencyKey: string;
}) => Promise<SendResult>;

async function sendThroughZernio(input: Parameters<SendFollowup>[0]) {
  return zernioFetch<SendResult>(
    `/inbox/conversations/${encodeURIComponent(input.providerConversationId)}/messages`,
    {
      method: "POST",
      body: { accountId: input.accountId, ...(input.template ? { template: input.template } : { message: input.message }) },
      headers: { "Idempotency-Key": input.idempotencyKey }
    }
  );
}

export interface FollowupProcessOptions {
  /** Reloj y transporte inyectables para pruebas deterministas. */
  now?: Date;
  send?: SendFollowup;
}

/** Procesa una pasada de seguimientos vencidos. El claim hace seguro correr varias réplicas. */
export async function processFollowupsOnce(opts: FollowupProcessOptions = {}) {
  const now = opts.now ?? new Date();
  const send = opts.send ?? sendThroughZernio;
  const leaseExpiredAt = new Date(now.getTime() - FOLLOWUP_LEASE_MS);
  const due = await runWithContext(WORKER_CTX, (tx) =>
    followups.listDue(tx, now, leaseExpiredAt)
  );
  let processed = 0;

  for (const candidate of due) {
    const claimed = await runWithContext(WORKER_CTX, (tx) =>
      followups.claim(tx, candidate.id, candidate.followupStep, now, leaseExpiredAt)
    );
    if (!claimed?.followupClaimedAt) continue;
    processed += 1;

    const context = await runWithContext(
      { rol: "agent", tenantId: claimed.tenantId },
      async (tx) => {
        const [settings, channel] = await Promise.all([
          agentRepo.findTenantFollowupSettings(tx, claimed.tenantId),
          agentRepo.findActiveChannelAccount(tx, claimed.channelAccountId!)
        ]);
        const activo = settings?.estado === "activo" && settings.agentEnabled && settings.followupEnabled && !await esChatDeAlquiler(tx, claimed.id);
        const insistir = (paso: number) => correspondeInsistir(tx, claimed.tenantId, claimed.leadId, claimed.id, paso);
        const plantilla = activo ? await plantillaParaChat(tx, claimed.tenantId, claimed.id, settings.followupTemplateId) : null;
        const permitido = activo && await insistir(claimed.followupStep);
        // A quien ya contó qué busca se le escribe una vez en el día y, si hay plantilla, otra a los días.
        return { settings, channel, plantilla, permitido, esperar: activo && !permitido && claimed.followupStep === 2 && !!plantilla && await insistir(4) };
      }
    );
    const { settings, channel, plantilla } = context;
    const conPlantilla = new Date(Math.max(now.getTime(), (claimed.lastLeadMessageAt ?? now).getTime() + (settings?.followupTemplateDays ?? 1) * DIA_MS));
    if (settings && context.esperar) {
      await runWithContext(WORKER_CTX, (tx) => followups.moveTo(tx, claimed.id, claimed.followupClaimedAt!, 4, conPlantilla));
      continue;
    }
    if (!settings || !context.permitido) {
      await runWithContext(WORKER_CTX, (tx) =>
        followups.cancel(tx, claimed.id, claimed.followupClaimedAt!)
      );
      continue;
    }

    // La etapa final ya no necesita enviar nada a Zernio: aunque la cuenta se
    // desconecte después del segundo mensaje, la asignación debe completarse.
    if (claimed.followupStep === 3) {
      await finalizarSeguimientoFantasma(
        claimed.tenantId,
        claimed.id,
        claimed.followupClaimedAt,
        now
      );
      continue;
    }

    if (!channel) {
      await runWithContext(WORKER_CTX, (tx) =>
        followups.retryLater(
          tx,
          claimed.id,
          claimed.followupClaimedAt!,
          new Date(now.getTime() + FOLLOWUP_RETRY_MS)
        )
      );
      continue;
    }

    // Si la API estuvo caída más de la ventana admitida, no enviamos mensajes
    // viejos fuera de contexto: sigue la plantilla o la clasificación final.
    // Sin cupo del mes o sin una plantilla utilizable, también se cierra.
    const vencida = claimed.lastLeadMessageAt !== null &&
      now.getTime() - claimed.lastLeadMessageAt.getTime() >= FOLLOWUP_WINDOW_MS;
    const avanzarSinEnviar = async () => {
      const espera = claimed.followupStep !== 4 && plantilla &&
        await cupoRestante(claimed.tenantId, "seguimientos_plantilla") > 0;
      await runWithContext(WORKER_CTX, (tx) =>
        followups.moveTo(tx, claimed.id, claimed.followupClaimedAt!, espera ? 4 : 3, espera ? conPlantilla : now)
      );
    };
    if (claimed.followupStep === 4 ? !plantilla : vencida) {
      await avanzarSinEnviar();
      continue;
    }

    const enviada = claimed.followupStep === 4 ? plantilla! : null;
    const message = enviada?.texto ?? (claimed.followupStep === 1
      ? settings.followupFirstMessage
      : settings.followupSecondMessage);
    // Después de la plantilla se espera un día antes de darla por no respondida.
    const siguiente = {
      currentStep: claimed.followupStep,
      nextStep: claimed.followupStep === 1 ? 2 : claimed.followupStep === 2 && plantilla ? 4 : 3,
      nextDueAt: claimed.followupStep === 2 && plantilla ? conPlantilla : new Date(now.getTime() + (enviada ? DIA_MS : FOLLOWUP_DELAY_MS)),
      plantillaId: enviada?.id
    };
    const operationKey = `followup:${claimed.id}:${claimed.lastLeadMessageAt?.toISOString() ?? "sin-lead"}:${claimed.followupStep}`;
    let attemptId: string | null = null;
    let sentConfirmed = false;
    try {
      const currentTenant = await runWithContext({ rol: "auth" }, (tx) =>
        tx.tenant.findUnique({ where: { id: claimed.tenantId }, select: { estado: true } })
      );
      if (currentTenant?.estado !== "activo") continue;
      const stillActive = await runWithContext(WORKER_CTX, (tx) =>
        followups.isClaimActive(
          tx,
          claimed.id,
          claimed.followupStep,
          claimed.followupClaimedAt!
        )
      );
      if (!stillActive) continue;
      const prepared = await runWithContext({ ...WORKER_CTX, tenantId: claimed.tenantId }, (tx) =>
        outbound.prepareAttempt(tx, {
          tenantId: claimed.tenantId,
          conversationId: claimed.id,
          operationKey,
          content: message
        }, { clase: "seguimiento", paso: claimed.followupStep, plantillaId: enviada?.id })
      );
      attemptId = prepared.attempt.id;
      if (!prepared.created) {
        if (prepared.attempt.status === "sent") {
          await runWithContext(WORKER_CTX, (tx) =>
            followups.completeMessage(tx, {
              tenantId: claimed.tenantId,
              conversationId: claimed.id,
              claimedAt: claimed.followupClaimedAt!,
              ...siguiente, attemptId: prepared.attempt.id,
              content: prepared.attempt.content,
              providerMessageId: prepared.attempt.providerMessageId
            })
          );
        } else {
          // Una caída pudo ocurrir después de enviar y antes de guardar el 2xx.
          // Zernio no garantiza el replay de 5xx y vence la clave a las 24 h.
          await runWithContext(WORKER_CTX, async (tx) => {
            await outbound.markUncertain(tx, prepared.attempt.id);
            await followups.cancel(tx, claimed.id, claimed.followupClaimedAt!);
          });
        }
        continue;
      }
      const result = await send({
        accountId: channel.zernioAccountId,
        providerConversationId: claimed.providerConversationId!,
        message,
        template: enviada?.template,
        idempotencyKey: prepared.attempt.id
      });
      await runWithContext(WORKER_CTX, (tx) =>
        outbound.markSent(tx, prepared.attempt.id, providerMessageId(result))
      );
      sentConfirmed = true;
      await runWithContext(WORKER_CTX, (tx) =>
        followups.completeMessage(tx, {
          tenantId: claimed.tenantId,
          conversationId: claimed.id,
          claimedAt: claimed.followupClaimedAt!,
          ...siguiente, attemptId: prepared.attempt.id,
          content: message,
          providerMessageId: providerMessageId(result)
        })
      );
    } catch (error) {
      if (error instanceof outbound.SinCupo) {
        await avanzarSinEnviar();
        continue;
      }
      console.error(`[followups] error en conversación ${claimed.id}:`, error);
      await runWithContext(WORKER_CTX, async (tx) => {
        if (attemptId && !sentConfirmed) {
          await outbound.resolverFallo(tx, attemptId, error);
          await followups.cancel(tx, claimed.id, claimed.followupClaimedAt!);
        } else {
          await followups.retryLater(
            tx,
            claimed.id,
            claimed.followupClaimedAt!,
            new Date(now.getTime() + FOLLOWUP_RETRY_MS)
          );
        }
      });
    }
  }

  return processed;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startFollowupWorker() {
  if (timer) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    latido("seguimientos", () => processFollowupsOnce())
      .catch((error) => console.error("[followups] worker error:", error))
      .finally(() => {
        running = false;
      });
  }, 30_000);
  timer.unref();
}

export function stopFollowupWorker() {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
}
