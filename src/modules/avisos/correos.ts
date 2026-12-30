// Correos de Cubiko. Los avisos salen de la cola `correos_salientes`, con
// reintentos. Los que llevan un enlace privado o un adjunto se mandan en el
// momento y acá solo queda el resultado.
import { entregar, mailConfigured, type Mail } from "../../lib/mailer.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { RETENCION_DIAS } from "../push/worker.js";
import { enlaceDe } from "./enlaces.js";

const WORKER = { rol: "worker" as const };
const ESPERA_MIN = [1, 5, 30], LOTE = 20, RECLAMO_VENCE_MS = 5 * 60_000;

type Registro = { tipo: "invitacion" | "clave" | "recordatorio" | "datos" | "portal"; tenantId?: string | null; userId?: string };
/** Manda y anota. Del portal no se guarda la dirección: es de un cliente de la inmobiliaria. */
export async function enviarCorreo(mail: Mail, { tipo, tenantId, userId }: Registro, enCurso?: Tx) {
  const r = await entregar(mail);
  const anotar = (tx: Tx) => tx.correoSaliente.createMany({ data: { tipo, tenantId, userId, para: tipo === "portal" ? null : mail.to,
    asunto: tipo === "portal" ? "Correo del portal de clientes" : mail.subject, intentos: 1, ...(r.ok ? { estado: "enviado", enviadoAt: new Date(), proveedorId: r.id } : { estado: "fallido", error: r.error }) } });
  if (r.ok && enCurso) await anotar(enCurso);
  // El correo ya salió o ya falló: que no se pueda anotar no cambia eso.
  else await runWithContext(WORKER, anotar).catch(() => console.error("[correos] No se pudo guardar el resultado de un envío."));
  return r.ok;
}

export async function procesarCorreos({ now = new Date(), enviar = entregar } = {}) {
  const pendientes = await runWithContext(WORKER, (tx) => tx.correoSaliente.findMany({
    where: { OR: [{ estado: "pendiente", proximoIntento: { lte: now } }, { estado: "enviando", reclamadoAt: { lt: new Date(now.getTime() - RECLAMO_VENCE_MS) } }] },
    orderBy: { createdAt: "asc" }, take: LOTE }));
  let enviados = 0;
  for (const c of pendientes) {
    const intentos = c.intentos + 1;
    // Reclama la fila para que dos procesos no manden el mismo.
    const { count } = await runWithContext(WORKER, (tx) => tx.correoSaliente.updateMany({ where: { id: c.id, estado: c.estado, intentos: c.intentos }, data: { estado: "enviando", reclamadoAt: now, intentos } }));
    if (!count) continue;
    // Si ya había salido y rebotó, el reintento es otro envío: por eso lleva también el del proveedor.
    const r = await enviar({ to: c.para!, subject: c.asunto, text: `${c.texto}\n\n${enlaceDe(c.tenantId, c.enlace)}\n\nCubiko` }, `aviso-${c.id}${c.proveedorId ?? ""}`);
    const espera = mailConfigured() ? ESPERA_MIN[intentos - 1] : undefined;
    await runWithContext(WORKER, (tx) => tx.correoSaliente.updateMany({ where: { id: c.id, estado: "enviando" }, data: r.ok ? { estado: "enviado", enviadoAt: now, proveedorId: r.id, error: null }
      : { estado: espera ? "pendiente" : "fallido", error: r.error, proximoIntento: new Date(now.getTime() + (espera ?? 0) * 60_000) } }));
    if (r.ok) enviados++;
  }
  return enviados;
}
export const purgarCorreos = (now = new Date()) => runWithContext(WORKER, (tx) =>
  tx.correoSaliente.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - RETENCION_DIAS * 86_400_000) } } }));

/** Lo que cuenta el proveedor después de enviado. */
export async function seguirCorreo(proveedorId: string, evento: string, fecha: Date) {
  const data = { "email.delivered": { entregadoAt: fecha }, "email.opened": { abiertoAt: fecha }, "email.bounced": { estado: "fallido", error: "La casilla lo rechazó." }, "email.complained": { error: "Lo marcaron como correo no deseado." } }[evento];
  if (data) await runWithContext(WORKER, (tx) => tx.correoSaliente.updateMany({ where: { proveedorId, ...("abiertoAt" in data && { abiertoAt: null }) }, data }));
}
