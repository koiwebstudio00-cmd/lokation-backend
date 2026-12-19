import { z } from "zod";
import { config } from "../../config.js";
import type { Tx } from "../../lib/prisma.js";
import { sumarMinutosHabiles } from "../../lib/horario.js";

function regla(max: number) {
  return z.object({
    activa: z.boolean(),
    plazo: z.number().int().min(max ? 1 : 0).max(max),
    dias: z.array(z.number().int().min(0).max(6)).min(1).max(7)
      .refine(d => new Set(d).size === d.length, "Revisá los días laborables."),
    desde: z.number().int().min(0).max(1439),
    hasta: z.number().int().min(1).max(1440)
  }).strict().refine(r => r.desde < r.hasta, "La apertura debe ser anterior al cierre.");
}

export const reglasSchema = z.object({
  automatizaciones: z.boolean(), avisos: z.boolean(),
  diasCierres: z.number().int().min(1).max(365),
  asignacion: regla(10080), avance: regla(720), silencio: regla(365),
  sin_respuesta: regla(720), respuesta: regla(0)
}).strict();
export type Reglas = z.infer<typeof reglasSchema>;
type Regla = Reglas["avance"];

export function baseRegla(plazo: number): Regla {
  return { activa:true, dias:config.LABORAL_DIAS.split(",").map(Number),
    desde:config.LABORAL_DESDE * 60, hasta:config.LABORAL_HASTA * 60, plazo };
}

export async function politica(tx: Tx, tenantId: string) {
  const [row] = await tx.$queryRaw<{version:number; reglas:Reglas | null; escritura:boolean;
    automatizaciones:boolean; avisos:boolean}[]>`
    SELECT coalesce(p.version,0) AS version,p.reglas,t.crm_escritura AS escritura,
      t.crm_automatizaciones AS automatizaciones,t.crm_avisos AS avisos
    FROM tenants t LEFT JOIN crm_politicas p ON p.tenant_id=t.id
    WHERE t.id=${tenantId}::uuid`;
  if (!row) throw new Error("No se pudo cargar la configuración comercial.");
  const { version, escritura, automatizaciones, avisos } = row;
  const reglas: Reglas = { ...(row.reglas ?? {
    diasCierres:30, asignacion:baseRegla(config.HANDOFF_TIMEOUT_MIN), avance:baseRegla(24),
    silencio:baseRegla(7), sin_respuesta:baseRegla(24), respuesta:baseRegla(0)
  }), automatizaciones, avisos };
  return { version, escritura, reglas, zona:config.TZ_OFFSET_HORAS };
}

export function ejemplo(reglas: Reglas, desde = new Date()) {
  const fecha = (r: Regla, factor: number) => r.activa ? sumarMinutosHabiles(desde, r.plazo * factor, r) : null;
  return {
    desde,
    asignacion: fecha(reglas.asignacion,1),
    avance: fecha(reglas.avance,60),
    silencio: reglas.silencio.activa ? new Date(desde.getTime() + reglas.silencio.plazo * 86400000) : null,
    sin_respuesta: fecha(reglas.sin_respuesta,60)
  };
}
