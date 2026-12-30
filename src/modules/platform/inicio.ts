// Lo que hay que resolver al entrar. Vencimientos, pedidos de plan y pedidos de
// datos salen de `GET /tenants`; acá va lo que esa lista no trae.
import { runWithContext } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { conNombres, visibles } from "./clientes.js";

const POR_TIPO = 20;
export async function inicio(auth: AccessClaims) {
  return runWithContext(auth, async (tx) => {
    const [invitaciones, sinComprobante, feedback, cupos, puesta, actividad, incidentes] = await Promise.all([
      // Cuentas en las que todavía no entró nadie.
      tx.invitation.findMany({ where: { acceptedAt: null, tenant: { estado: "activo", users: { none: {} } } }, orderBy: { createdAt: "asc" }, take: POR_TIPO,
        select: { id: true, tenantId: true, email: true, expiresAt: true, tenant: { select: { nombre: true } } } }),
      tx.pagoSuscripcion.count({ where: { anuladoAt: null, comprobanteClave: null } }),
      // Sin respuesta, o con la última palabra de la inmobiliaria.
      tx.$queryRaw<{ id: string; tenant_id: string; nombre: string; titulo: string; desde: Date }[]>`
        SELECT f.id, f.tenant_id, t.nombre, f.titulo, coalesce(c.created_at, f.created_at) AS desde FROM feedback_items f JOIN tenants t ON t.id = f.tenant_id
        LEFT JOIN LATERAL (SELECT autor_tenant_id, created_at FROM feedback_comentarios WHERE feedback_id = f.id ORDER BY created_at DESC, id DESC LIMIT 1) c ON true
        WHERE f.estado IN ('nuevo', 'en_revision') AND (c.created_at IS NULL OR c.autor_tenant_id IS NOT NULL) ORDER BY 5 LIMIT ${POR_TIPO}`,
      tx.$queryRaw<{ tenant_id: string; clave: string; limite: number }[]>`SELECT * FROM cupos_completos()`,
      tx.$queryRaw<{ tenant_id: string; pasos: Record<string, boolean> }[]>`SELECT * FROM puesta_en_marcha()`,
      tx.platformAudit.findMany({ where: visibles(auth), orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 8 }),
      tx.incidente.findMany({ where: { resueltoAt: null }, orderBy: { desde: "asc" }, take: POR_TIPO, select: { id: true, tenantId: true, nombre: true, desde: true, tenant: { select: { nombre: true } } } })
    ]);
    return { invitaciones, sinComprobante, feedback, cupos, puesta, actividad: await conNombres(tx, actividad), incidentes };
  });
}
