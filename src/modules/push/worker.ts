// Worker de la cola de push (PWA). Toma los pendientes, los reclama (para que
// dos réplicas no manden el mismo) y los manda a TODOS los dispositivos de la
// persona. Un dispositivo que el servicio de push da por muerto (404/410) se
// borra. Si no salió a ninguno y el error es transitorio, reintenta con espera
// creciente; al quinto intento, o si ya no hay dispositivos, queda fallido. El
// aviso de la campana queda igual: el push es un canal extra.
import { enlaceDe } from "../avisos/enlaces.js";
import { enviarPush, PushDispositivoMuerto } from "../../lib/push.js";
import { latido } from "../../lib/latidos.js";
import { runWithContext } from "../../lib/prisma.js";

const WORKER_CTX = { rol: "worker" as const };
const BACKOFF_MIN = [1, 2, 5, 10];
const MAX_INTENTOS = BACKOFF_MIN.length + 1;
const LOTE = 20;
const RECLAMO_VENCE_MS = 5 * 60_000;
// Lo que abarca el historial de la plataforma.
export const RETENCION_DIAS = 90;

type Enviar = typeof enviarPush;

/** Procesa un lote. Exportado para tests (con `enviar` falso). */
export async function processPushOnce(opts: { now?: Date; enviar?: Enviar } = {}) {
  const now = opts.now ?? new Date();
  const enviar = opts.enviar ?? enviarPush;

  const candidatos = await runWithContext(WORKER_CTX, (tx) =>
    tx.pushSaliente.findMany({
      where: {
        OR: [
          { estado: "pendiente", proximoIntento: { lte: now } },
          { estado: "enviando", reclamadoAt: { lt: new Date(now.getTime() - RECLAMO_VENCE_MS) } }
        ]
      },
      orderBy: { createdAt: "asc" },
      take: LOTE
    })
  );

  let enviados = 0;
  for (const p of candidatos) {
    const reclamo = new Date();
    const intentos = p.intentos + 1;
    const { count } = await runWithContext(WORKER_CTX, (tx) =>
      tx.pushSaliente.updateMany({
        where: { id: p.id, estado: p.estado, intentos: p.intentos, reclamadoAt: p.reclamadoAt },
        data: { estado: "enviando", reclamadoAt: reclamo, intentos }
      })
    );
    if (count === 0) continue;
    const mio = { id: p.id, estado: "enviando", reclamadoAt: reclamo };

    // Revalidar la audiencia después del reclamo, también en cada reintento.
    const [permiso] = await runWithContext(WORKER_CTX, tx=>tx.$queryRaw<{ok:boolean}[]>`
      SELECT crm_push_vigente(${p.id}::uuid) AS ok`);
    if (!permiso?.ok) {
      await runWithContext(WORKER_CTX,tx=>tx.pushSaliente.updateMany({ where:mio,
        data:{estado:"fallido",error:"Aviso sin vigencia"} }));
      continue;
    }
    const dispositivos = await runWithContext(WORKER_CTX, (tx) =>
      tx.pushSubscription.findMany({
        where: { userId: p.userId, tenantId: p.tenantId },
        select: { id: true, endpoint: true, p256dh: true, auth: true }
      })
    );

    const ok: string[] = [];
    const muertos: string[] = [];
    const errores: string[] = [];
    for (const d of dispositivos) {
      try {
        await enviar(d, {
          titulo: p.titulo,
          cuerpo: p.cuerpo,
          url: enlaceDe(p.tenantId, p.link),
          tag: p.tipo === "prueba" ? p.tipo : `aviso-${p.notificationId ?? p.id}`
        });
        ok.push(d.id);
      } catch (err) {
        if (err instanceof PushDispositivoMuerto) muertos.push(d.id);
        else errores.push((err instanceof Error ? err.message : String(err)).slice(0, 300));
      }
    }

    // Fuera del try de los envíos: si esto falla, los push ya salieron.
    await runWithContext(WORKER_CTX, async (tx) => {
      if (muertos.length) await tx.pushSubscription.deleteMany({ where: { id: { in: muertos } } });
      if (ok.length) {
        await tx.pushSubscription.updateMany({ where: { id: { in: ok } }, data: { ultimoUso: new Date() } });
      }
    });

    if (ok.length > 0) {
      await runWithContext(WORKER_CTX, (tx) =>
        tx.pushSaliente.updateMany({
          where: mio,
          data: { estado: "enviado", enviadoAt: new Date(), error: errores[0] ?? null }
        })
      );
      enviados++;
      continue;
    }

    // No salió a ninguno. Sin dispositivos (o todos muertos) no tiene sentido
    // reintentar; con errores transitorios, sí.
    const sinDispositivos = errores.length === 0;
    const ultimo = sinDispositivos || intentos >= MAX_INTENTOS;
    const error = sinDispositivos ? "El usuario no tiene dispositivos activos." : errores[0];
    await runWithContext(WORKER_CTX, (tx) =>
      tx.pushSaliente.updateMany({
        where: mio,
        data: {
          estado: ultimo ? "fallido" : "pendiente",
          error,
          proximoIntento: new Date(now.getTime() + (BACKOFF_MIN[intentos - 1] ?? 10) * 60_000)
        }
      })
    );
    if (!sinDispositivos) console.error(`[push] falló el envío ${p.id} (intento ${intentos}): ${error}`);
  }
  return enviados;
}

/** Borra los enviados y fallidos viejos. */
export async function purgarPush(now = new Date()) {
  const corte = new Date(now.getTime() - RETENCION_DIAS * 24 * 60 * 60_000);
  return runWithContext(WORKER_CTX, (tx) =>
    tx.pushSaliente.deleteMany({
      where: { estado: { in: ["enviado", "fallido"] }, createdAt: { lt: corte } }
    })
  );
}

let timer: NodeJS.Timeout | null = null;
let ultimaPurga = 0;
let corriendo = false;

/** Loop del worker (cada 5 s: el aviso tiene que llegar rápido). Se inicia desde server.ts. */
export function startPushWorker() {
  if (timer) return;
  timer = setInterval(() => {
    if (corriendo) return;
    corriendo = true;
    latido("push", () => processPushOnce())
      .catch((err) => console.error("[push] worker error:", err))
      .finally(() => {
        corriendo = false;
      });
    if (Date.now() - ultimaPurga > 60 * 60_000) {
      ultimaPurga = Date.now();
      purgarPush().catch((err) => console.error("[push] purga error:", err));
    }
  }, 5_000);
  timer.unref();
}

export function stopPushWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}
