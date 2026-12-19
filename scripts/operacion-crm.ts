import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { Tx } from "../src/lib/prisma.js";
import { ejemplo, politica } from "../src/modules/crm/politica.js";

export const pasos = z.enum(["estado","lectura","edicion","simular","activar","pausar","revertir"]);
type Paso = z.infer<typeof pasos>;

// Herramienta de operación, sin ruta HTTP. El propietario debe acotar TODAS
// las consultas explícitamente, incluso las de diagnóstico.
async function control(tx:Tx, tenant:string) {
  const [r] = await tx.$queryRaw<{
    consultas:number; diferencias:number; repetidos:number; vencidos:number; errores:number;
    demora_segundos:number; envios_fallidos:number; inciertos:number; correos_sin_confirmar:number;
  }[]>`
    WITH historial AS (
      SELECT lead_id,max(version) AS ultima,count(*) AS cantidad
      FROM lead_movimientos WHERE tenant_id=${tenant}::uuid GROUP BY lead_id
    ), plazos AS (
      SELECT * FROM crm_plazos WHERE tenant_id=${tenant}::uuid
    )
    SELECT count(*)::int AS consultas,
      (count(*) FILTER (WHERE l.etapa IS DISTINCT FROM m.etapa OR l.estado<>crm_estado(l.etapa)
        OR l.etapa_version IS DISTINCT FROM h.ultima OR h.cantidad<>h.ultima
        OR m.desde IS DISTINCT FROM l.etapa_desde))::int AS diferencias,
      (SELECT count(*)::int FROM (SELECT operacion_id FROM lead_movimientos
        WHERE tenant_id=${tenant}::uuid GROUP BY operacion_id HAVING count(*)>1) d) AS repetidos,
      (SELECT count(*)::int FROM plazos WHERE estado='pendiente' AND vence<=now()) AS vencidos,
      (SELECT coalesce(max(extract(epoch FROM now()-vence)),0)::int FROM plazos
        WHERE estado='pendiente' AND vence<=now()) AS demora_segundos,
      (SELECT count(*)::int FROM plazos WHERE estado='error') AS errores,
      (SELECT count(*)::int FROM conversation_messages WHERE tenant_id=${tenant}::uuid AND estado_envio='fallido') AS envios_fallidos,
      (SELECT count(*)::int FROM conversation_messages WHERE tenant_id=${tenant}::uuid AND estado_envio='incierto') AS inciertos,
      (SELECT count(*)::int FROM crm_correos WHERE tenant_id=${tenant}::uuid AND estado IN ('incierto','reclamado')) AS correos_sin_confirmar
    FROM leads l LEFT JOIN historial h ON h.lead_id=l.id
    LEFT JOIN lead_movimientos m ON m.tenant_id=l.tenant_id AND m.lead_id=l.id AND m.version=l.etapa_version
    WHERE l.tenant_id=${tenant}::uuid`;
  return r!;
}

async function simular(tx:Tx, tenant:string) {
  const {reglas,zona}=await politica(tx,tenant);
  // Proyección de un ciclo nuevo por responsable elegible. No escanear
  // conversaciones privadas ni crear plazos para consultas históricas.
  const canales=await tx.$queryRaw`
    SELECT u.rol,r.tipo,count(*)::int AS destinatarios,
      (count(*) FILTER (WHERE u.notif_push AND EXISTS(SELECT FROM push_subscriptions s
        WHERE s.user_id=u.id AND s.tenant_id=u.tenant_id)
        AND coalesce((a.preferencias->r.tipo->>'push')::boolean,true)
        AND coalesce((p.preferencias->r.tipo->>'push')::boolean,true)))::int AS push,
      (count(*) FILTER (WHERE coalesce((a.preferencias->r.tipo->>'email')::boolean,false)
        AND coalesce((p.preferencias->r.tipo->>'email')::boolean,true)))::int AS email
    FROM users u CROSS JOIN jsonb_each(${JSON.stringify(reglas)}::jsonb) r(tipo,regla)
    LEFT JOIN crm_canales a ON a.tenant_id=u.tenant_id AND a.usuario=u.id AND a.equipo
    LEFT JOIN crm_canales p ON p.tenant_id=u.tenant_id AND p.usuario=u.id AND NOT p.equipo
    WHERE u.tenant_id=${tenant}::uuid AND u.estado='activo' AND u.deleted_at IS NULL
      AND u.rol IN ('admin','agente') AND r.tipo IN ('avance','silencio','sin_respuesta','respuesta')
      AND (r.regla->>'activa')::boolean GROUP BY u.rol,r.tipo ORDER BY u.rol,r.tipo`;
  return {zona,ejemplo:ejemplo(reglas),canales};
}

const flags = {crmLectura:true,crmEscritura:true,crmFichaEditable:true,crmAutomatizaciones:true,crmAvisos:true} as const;
export function operar(db:PrismaClient, tenant:string, paso:Paso) {
  z.string().uuid().parse(tenant);
  pasos.parse(paso);
  const lectura=paso==="simular" || paso==="estado";
  return db.$transaction(async tx=>{
    if (lectura) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    else await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenant}::uuid FOR UPDATE`;
    const anterior=await tx.tenant.findUniqueOrThrow({where:{id:tenant},select:flags});
    const medidas=await control(tx,tenant);
    if (lectura) return {actual:anterior,medidas,...(paso==="simular" && {simulacion:await simular(tx,tenant)})};
    const apagar=paso==="pausar" || paso==="revertir";
    if (!apagar && (medidas.diferencias || medidas.repetidos)) throw new Error("Conciliación pendiente");
    if (paso==="edicion" && !anterior.crmLectura) throw new Error("Primero habilitá lectura");
    if (paso==="activar" && (!anterior.crmEscritura || !anterior.crmFichaEditable))
      throw new Error("Primero habilitá edición");
    const actual=await tx.tenant.update({where:{id:tenant},select:flags,data:{
      crmLectura:paso==="pausar" ? anterior.crmLectura : paso!=="revertir",
      crmEscritura:paso==="pausar" ? anterior.crmEscritura : paso==="edicion" || paso==="activar",
      crmFichaEditable:paso==="pausar" ? anterior.crmFichaEditable : paso==="edicion" || paso==="activar",
      crmAutomatizaciones:paso==="activar",crmAvisos:paso==="activar"
    }});
    // crm_pausar invalida plazos y push. Cancelar también su correo
    // antes de que un worker lo reclame, sin afectar altas o derivaciones.
    if (!actual.crmAvisos) await tx.$executeRaw`
      UPDATE crm_correos c SET estado='cancelado' FROM crm_plazos p
      WHERE c.tenant_id=${tenant}::uuid AND p.tenant_id=c.tenant_id AND p.id=c.notificacion
        AND c.estado='pendiente' AND p.estado='cancelado'`;
    return {anterior,actual,medidas:await control(tx,tenant)};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,timeout:30000});
}
