// Avisos de Resend sobre cada correo: si llegó, si lo abrieron o si rebotó.
// Se monta antes del express.json() global: la firma es sobre los bytes tal como llegan.
import { createHmac, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { config } from "../../config.js";
import { seguirCorreo } from "./correos.js";

const TOLERANCIA_S = 300;
/** Esquema de firma de Svix, el que usa Resend. */
export function firmaValida(secreto: string, cuerpo: Buffer, id = "", fecha = "", firmas = "", ahora = Date.now()) {
  if (!id || !(Math.abs(ahora / 1000 - Number(fecha)) <= TOLERANCIA_S)) return false;
  const esperada = createHmac("sha256", Buffer.from(secreto.replace(/^whsec_/, ""), "base64")).update(`${id}.${fecha}.`).update(cuerpo).digest();
  return firmas.split(" ").some((f) => {
    const [version, valor = ""] = f.split(","), recibida = Buffer.from(valor, "base64");
    return version === "v1" && recibida.length === esperada.length && timingSafeEqual(recibida, esperada);
  });
}
const evento = z.object({ type: z.string(), created_at: z.string().pipe(z.coerce.date()), data: z.object({ email_id: z.string() }) });

export const resendWebhookRoutes = Router();
resendWebhookRoutes.post("/", async (req, res) => {
  // Sin secreto no hay forma de saber quién llama: se rechaza.
  if (!config.RESEND_WEBHOOK_SECRET || !Buffer.isBuffer(req.body) || !firmaValida(config.RESEND_WEBHOOK_SECRET, req.body, req.get("svix-id"), req.get("svix-timestamp"), req.get("svix-signature"))) {
    res.sendStatus(401); return;
  }
  const { data } = evento.safeParse(JSON.parse(req.body.toString("utf8")));
  if (data) await seguirCorreo(data.data.email_id, data.type, data.created_at);
  res.sendStatus(200);
});
