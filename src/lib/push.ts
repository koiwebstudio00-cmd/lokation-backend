// Envío Web Push (PWA). Lo usa solo el worker de la cola (modules/push/worker.ts):
// nunca se llama dentro de un request ni de una transacción de negocio.
//
// El payload va en formato Declarative Web Push (`web_push: 8030`): Safari en
// iPhone lo muestra sin despertar al service worker, que es lo más confiable
// en iOS. Chrome, Firefox y Edge lo reciben en el `push` del service worker
// del panel (app-dashboard/public/sw.js), que lee el mismo JSON.
// web-push es CommonJS: los valores se toman del default.
import webpush from "web-push";
import { config } from "../config.js";

export interface PushDestino {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushMensaje {
  titulo: string;
  cuerpo: string;
  /** URL absoluta del panel que abre el aviso al tocarlo. */
  url: string;
  /** Avisos con el mismo tag se reemplazan en vez de apilarse. */
  tag?: string;
}

/** El servicio de push dice que el dispositivo ya no existe: hay que borrarlo. */
export class PushDispositivoMuerto extends Error {}

const { WebPushError } = webpush;

let configurado = false;

export function pushConfigurado(): boolean {
  return Boolean(config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY);
}

function asegurarVapid() {
  if (configurado) return;
  webpush.setVapidDetails(config.VAPID_SUBJECT, config.VAPID_PUBLIC_KEY!, config.VAPID_PRIVATE_KEY!);
  configurado = true;
}

/** Cuerpo del push. Exportado para tests. */
export function armarPayload(m: PushMensaje) {
  return {
    web_push: 8030,
    notification: {
      title: m.titulo,
      body: m.cuerpo,
      navigate: m.url,
      lang: "es-AR",
      dir: "ltr",
      ...(m.tag ? { tag: m.tag } : {})
    }
  };
}

/**
 * Manda un push a un dispositivo. Lanza `PushDispositivoMuerto` si el servicio
 * responde 404/410 (desinstalaron la app o revocaron el permiso) y un Error
 * común para lo que vale reintentar. Sin claves VAPID: en producción falla
 * (queda a la vista en la cola); en desarrollo y test loggea y cuenta como enviado.
 */
export async function enviarPush(d: PushDestino, m: PushMensaje): Promise<void> {
  if (!pushConfigurado()) {
    if (config.NODE_ENV === "production") {
      throw new Error("Push no configurado (faltan VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY).");
    }
    console.log(`[push-dev] "${m.titulo}" → ${m.url}`);
    return;
  }
  asegurarVapid();
  try {
    await webpush.sendNotification(
      { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
      JSON.stringify(armarPayload(m)),
      // Un aviso de hace un día ya no sirve; urgente para que Android no lo
      // demore por ahorro de batería.
      { TTL: 24 * 60 * 60, urgency: "high", timeout: 15_000, contentEncoding: "aes128gcm" }
    );
  } catch (err) {
    if (err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410)) {
      throw new PushDispositivoMuerto(`Dispositivo dado de baja (${err.statusCode}).`);
    }
    if (err instanceof WebPushError) {
      // El body puede traer detalle útil del servicio, nunca datos del usuario.
      throw new Error(`Servicio de push respondió ${err.statusCode}: ${String(err.body).slice(0, 200)}`);
    }
    throw err;
  }
}
