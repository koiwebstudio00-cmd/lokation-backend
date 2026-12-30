import nodemailer, { type Transporter } from "nodemailer";
import { config } from "../config.js";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** Contenido en base64. */
  attachments?: { filename: string; content: string }[];
}

export function mailConfigured(): boolean {
  return Boolean(config.RESEND_API_KEY || config.SMTP_HOST);
}

let _transporter: Transporter | null = null;

function transporter(): Transporter {
  _transporter ??= nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_PORT === 465,
    auth:
      config.SMTP_USER && config.SMTP_PASS
        ? { user: config.SMTP_USER, pass: config.SMTP_PASS }
        : undefined
  });
  return _transporter;
}

/** `ok`: el proveedor aceptó el envío, no que llegó a la bandeja. */
export type Entrega = { ok: true; id?: string } | { ok: false; error: string };
/** Con `clave`, repetir el mismo envío no manda dos correos. */
export async function entregar(mail: Mail, clave?: string): Promise<Entrega> {
  if (!mailConfigured()) {
    console.info("[mail-dev] envío omitido: configurar RESEND_API_KEY y EMAIL_FROM.");
    return { ok: false, error: "Falta configurar el correo en el servidor." };
  }
  try {
    if (config.RESEND_API_KEY) {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, "Content-Type": "application/json", ...(clave && { "Idempotency-Key": clave }) },
        body: JSON.stringify({ from: config.EMAIL_FROM, ...mail }),
        signal: AbortSignal.timeout(mail.attachments ? 30_000 : 4000)
      });
      const { id } = response.ok ? await response.json() as { id?: string } : {};
      if (id) return { ok: true, id };
      console.error("[mail] el proveedor no confirmó el envío");
      return { ok: false, error: `El proveedor de correo lo rechazó (código ${response.status}).` };
    }
    await transporter().sendMail({ from: config.EMAIL_FROM, ...mail, attachments: mail.attachments?.map((a) => ({ ...a, encoding: "base64" })) });
    return { ok: true };
  } catch {
    // No registrar tokens, destinatarios ni respuestas del proveedor.
    console.error("[mail] el proveedor no confirmó el envío");
    return { ok: false, error: "El proveedor de correo no respondió." };
  }
}
export const sendMail = async (mail: Mail) => (await entregar(mail)).ok;

export function invitationEmail(to: string, token: string, tenantNombre: string): Mail {
  return {
    to,
    subject: `Invitación a ${tenantNombre}`,
    text: `Te invitaron a sumarte a ${tenantNombre}.\n\nAceptá la invitación acá (vence en 7 días):\n${config.FRONT_URL}/aceptar-invitacion?token=${token}`
  };
}

export function dataCopyEmail(to: string, nombre: string, tenantNombre: string, archivo: { nombre: string; contenido: Buffer }): Mail {
  return {
    to,
    subject: `Copia de los datos de ${tenantNombre}`,
    text: `Hola ${nombre}:\n\nAdjuntamos la copia de los datos de ${tenantNombre} que pediste desde Mi cuenta. Es un archivo comprimido con una planilla por tema, que se abre con Excel.\n\nIncluye datos personales de clientes, inquilinos y propietarios: guardalo en un lugar seguro.\n\nCubiko`,
    attachments: [{ filename: archivo.nombre, content: archivo.contenido.toString("base64") }]
  };
}

export function paymentReminderEmail(to: string, nombre: string, tenantNombre: string, cuenta: string, pago: { alias?: string; titular?: string; indicaciones?: string }): Mail {
  const datos = [pago.alias && `Alias: ${pago.alias}`, pago.titular && `Titular: ${pago.titular}`, pago.indicaciones].filter(Boolean).join("\n");
  return {
    to,
    subject: `Recordatorio de pago de ${tenantNombre}`,
    text: `Hola ${nombre}:\n\n${cuenta}\n${datos ? `\nPara transferir:\n${datos}\n` : ""}\nTu plan y tus pagos están en Mi cuenta:\n${config.FRONT_URL}/cuenta\n\nSi ya pagaste, mandanos el comprobante.\n\nCubiko`
  };
}

export function resetEmail(to: string, token: string): Mail {
  return {
    to,
    subject: "Restablecer tu contraseña",
    text: `Para definir una nueva contraseña entrá acá (vence en 1 hora):\n${config.FRONT_URL}/actualizar-clave?token=${token}\n\nSi no lo pediste, ignorá este email.`
  };
}

export function adminPasswordChangedEmail(
  to: string,
  nombre: string,
  temporaryPassword: string
): Mail {
  return {
    to,
    subject: "Tu contraseña fue actualizada",
    text: `Hola ${nombre},\n\nUn administrador actualizó tu contraseña de acceso.\n\nUsuario: ${to}\nContraseña temporal: ${temporaryPassword}\n\nIngresá al panel y cambiala desde tu perfil:\n${config.FRONT_URL}\n\nSi no esperabas este cambio, avisale al administrador de tu inmobiliaria.`
  };
}
