import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { ApiError } from "../../lib/errors.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { politica, ejemplo, reglasSchema } from "./politica.js";

export const gestionRoutes = Router();
gestionRoutes.use("/crm", requireAuth, requireRole("admin","agente"));
const admin = requireRole("admin");

gestionRoutes.get("/crm/gestion", admin, async (req,res) => {
  const auth = req.auth!;
  res.json(await runWithContext(auth, async tx => {
    const actual = await politica(tx,auth.tenantId!);
    const historial = await tx.$queryRaw`SELECT a.fecha,u.nombre,a.actual->'version' AS version
      FROM crm_auditoria a JOIN users u ON u.id=a.actor
      WHERE a.tenant_id=${auth.tenantId}::uuid AND a.seccion='crm_politicas' ORDER BY a.id DESC LIMIT 5`;
    return { ...actual, ejemplo:ejemplo(actual.reglas), historial };
  }));
});

gestionRoutes.post("/crm/gestion/ejemplo", admin, (req,res) => {
  res.json(ejemplo(reglasSchema.parse(req.body)));
});

gestionRoutes.put("/crm/gestion", admin, async (req,res) => {
  const {version,reglas} = z.object({version:z.number().int().nonnegative(),reglas:reglasSchema}).strict().parse(req.body);
  const auth = req.auth!, tenantId = auth.tenantId!;
  res.json(await runWithContext(auth,async tx => {
    await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenantId}::uuid FOR UPDATE`;
    const actual = await politica(tx,tenantId);
    if (version !== actual.version) throw new ApiError("CONFLICT","Otra persona guardó cambios. Actualizá la página.");
    if (!actual.escritura && (reglas.automatizaciones || reglas.avisos))
      throw new ApiError("VALIDATION_ERROR","Primero hay que habilitar la escritura del tablero.");
    if (reglas.avisos && !reglas.automatizaciones)
      throw new ApiError("VALIDATION_ERROR","Activá el seguimiento antes de habilitar sus avisos.");
    await tx.$executeRaw`INSERT INTO crm_politicas(tenant_id,version,reglas)
      VALUES(${tenantId}::uuid,${version+1},${JSON.stringify(reglas)}::jsonb)
      ON CONFLICT(tenant_id) DO UPDATE SET version=excluded.version, reglas=excluded.reglas`;
    await tx.tenant.update({where:{id:tenantId},data:{
      crmAutomatizaciones:reglas.automatizaciones,crmAvisos:reglas.avisos
    },select:{id:true}});
    return {version:version+1};
  }));
});

const canal = z.object({push:z.boolean(),email:z.boolean()}).strict();
const canales = z.object({nueva:canal,asignacion:canal,derivacion:canal,avance:canal,
  silencio:canal,sin_respuesta:canal,respuesta:canal}).strict();
type Canales = z.infer<typeof canales>;
const tipos = canales.keyof().options;
function porDefecto(equipo: boolean) {
  return Object.fromEntries(tipos.map(tipo=>[tipo,{push:true,email:!equipo || tipo==="nueva" || tipo==="asignacion"}])) as Canales;
}

async function destinatario(tx:Tx, tenantId:string, id:string) {
  const user = await tx.user.findFirst({where:{id,tenantId,estado:"activo",deletedAt:null,
    rol:{in:["admin","agente"]}},select:{id:true}});
  if (!user) throw new ApiError("NOT_FOUND","El integrante no está disponible.");
}

gestionRoutes.get("/crm/avisos/equipo", admin, async (req,res) => {
  const auth=req.auth!;
  const filas=await runWithContext(auth, tx=>tx.$queryRaw<{id:string; preferencias:Canales | null}[]>`
    SELECT u.id,a.preferencias FROM users u LEFT JOIN crm_canales a
      ON a.usuario=u.id AND a.tenant_id=u.tenant_id AND a.equipo
    WHERE u.tenant_id=${auth.tenantId}::uuid AND u.rol IN ('admin','agente') AND u.estado='activo' AND u.deleted_at IS NULL`);
  res.json(Object.fromEntries(filas.map(u=>[u.id,u.preferencias ?? porDefecto(true)])));
});

gestionRoutes.get("/crm/avisos/mios", async (req,res) => {
  const auth=req.auth!;
  res.json(await runWithContext(auth,async tx=>{
    const filas=await tx.$queryRaw<{equipo:boolean; preferencias:Canales}[]>`
      SELECT equipo,preferencias FROM crm_canales WHERE tenant_id=${auth.tenantId}::uuid AND usuario=${auth.userId}::uuid`;
    const equipo=filas.find(f=>f.equipo)?.preferencias ?? porDefecto(true);
    const personal=filas.find(f=>!f.equipo)?.preferencias ?? porDefecto(false);
    return { equipo, personal };
  }));
});

gestionRoutes.put(["/crm/avisos/equipo/:id","/crm/avisos/mios"], async (req,res) => {
  const auth=req.auth!, tenantId=auth.tenantId!;
  const equipo=req.params.id !== undefined;
  if (equipo && auth.rol!=="admin") throw new ApiError("FORBIDDEN","Solo un administrador puede habilitar canales.");
  const id=equipo ? z.string().uuid().parse(req.params.id) : auth.userId;
  const preferencias=canales.parse(req.body);
  await runWithContext(auth,async tx=>{
    await destinatario(tx,tenantId,id);
    await tx.$executeRaw`INSERT INTO crm_canales(tenant_id,usuario,equipo,preferencias)
      VALUES(${tenantId}::uuid,${id}::uuid,${equipo},${JSON.stringify(preferencias)}::jsonb)
      ON CONFLICT(tenant_id,usuario,equipo) DO UPDATE SET preferencias=excluded.preferencias`;
  });
  res.json({ok:true});
});
