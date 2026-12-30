import { config } from "../../config.js";
import { latido } from "../../lib/latidos.js";
import { runWithContext } from "../../lib/prisma.js";
import { sendMail, mailConfigured, type Mail } from "../../lib/mailer.js";

// Nunca se repite una llamada de resultado incierto. Si el proceso se interrumpe
// luego del reclamo, la fila queda para conciliación sin duplicar el correo.
export async function procesarCorreos(enviar: (m:Mail)=>Promise<boolean> = sendMail) {
  const ctx = {rol:"worker" as const};
  const lote = await runWithContext(ctx,tx=>tx.$queryRaw<{notificacion:string;tenant_id:string}[]>`
    SELECT notificacion,tenant_id FROM crm_correos
    WHERE estado='pendiente' ORDER BY creado,notificacion LIMIT 20`);
  for (const p of lote) {
    const local = {...ctx,tenantId:p.tenant_id};
    const destino = await runWithContext(local,async tx=>{
      const n = await tx.$executeRaw`UPDATE crm_correos SET estado='reclamado'
        WHERE notificacion=${p.notificacion}::uuid AND tenant_id=${p.tenant_id}::uuid AND estado='pendiente'`;
      if (!n) return;
      const [d] = await tx.$queryRaw<{email:string;titulo:string;enlace:string}[]>`
        SELECT * FROM crm_destino_correo(${p.notificacion}::uuid)`;
      if (!d) await tx.$executeRaw`UPDATE crm_correos SET estado='cancelado' WHERE notificacion=${p.notificacion}::uuid`;
      return d;
    });
    if (!destino) continue;
    const enviado = await enviar({to:destino.email, subject:destino.titulo,
      text:"Revisá la consulta en el panel de tu inmobiliaria.\n\n"+config.FRONT_URL.replace(/\/+$/,"")+destino.enlace
    }).catch(()=>false);
    await runWithContext(local,tx=>tx.$executeRaw`UPDATE crm_correos SET estado=${enviado?"enviado":"incierto"}
      WHERE notificacion=${p.notificacion}::uuid AND estado='reclamado'`);
  }
}

export function iniciarCorreos() {
  if (!mailConfigured()) return;
  let ocupado=false;
  setInterval(async ()=>{
    if (ocupado) return;
    ocupado=true;
    try { await latido("correos_consultas", () => procesarCorreos()); }
    catch { console.error("[crm] No se pudo procesar la cola de correos."); }
    finally { ocupado=false; }
  },5000).unref();
}
