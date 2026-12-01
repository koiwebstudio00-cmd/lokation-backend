import { randomUUID } from "node:crypto";
import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError, notFound } from "../../lib/errors.js";
import { runWithContext, type Tx, type RlsContext } from "../../lib/prisma.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { approvalScopes, buildPreview, executeApproved, type ActionName } from "./previews.js";
import { fingerprint, json } from "./operations.js";

export async function mcpTransaction<T>(actor: RlsContext, work: (tx: Tx) => Promise<T>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runWithContext(actor, work, { isolationLevel: "Serializable", timeout: 15000 });
    } catch (error) {
      if (
        attempt >= 3 ||
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        !(
          error.code === "P2034" ||
          (error.code === "P2010" && error.meta?.code === "40001") ||
          error.code === "P2002"
        )
      )
        throw error;
    }
  }
}

// Mantiene los bloqueos hasta terminar la escritura, incluso si el panel revoca en paralelo.
export async function currentGrant(tx: Tx, id: string, actor: RlsContext) {
  const [g] = await tx.$queryRaw<
    {
      client_id: string;
      client_name: string;
      scopes: string[];
      lecturas: boolean;
      borradores: boolean;
      acciones: boolean;
      issuer: string;
      resource: string;
      tenant: string;
    }[]
  >`
    SELECT c.client_id,c.client_name,c.scopes,c.issuer,c.resource,t.nombre AS tenant,t.mcp_reads_enabled AS lecturas,
      t.mcp_drafts_enabled AS borradores,t.mcp_actions_enabled AS acciones
    FROM mcp_connections c JOIN users u ON u.id=c.user_id AND u.tenant_id=c.tenant_id JOIN tenants t ON t.id=c.tenant_id
    WHERE c.id=${id}::uuid AND c.user_id=${actor.userId}::uuid AND c.tenant_id=${actor.tenantId}::uuid
    AND c.revoked_at IS NULL AND u.deleted_at IS NULL AND u.estado='activo' AND u.rol='admin' AND t.estado<>'suspendido'
    AND c.user_auth_version=u.auth_version AND c.tenant_auth_version=t.auth_version FOR SHARE OF c,u,t`;
  if (!g || !g.lecturas) throw new ApiError("FORBIDDEN", "Esta conexión ya no está habilitada.");
  return g;
}

export function approvalRoutes(issuer: string, resource: string, clients: string[]) {
  const router = Router();
  const path = "/v1/integrations/mcp/operations";
  router.use(path, requireAuth, requireRole("admin"), (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  for (const method of ["get", "post"] as const)
    router[method](path + "/:id", async (req, res) => {
      const id = z.string().uuid().parse(req.params.id);
      const actor = req.auth!;
      const decision =
        method === "post"
          ? z
              .object({ decision: z.enum(["approve", "deny"]) })
              .strict()
              .parse(req.body).decision
          : null;
      const started = performance.now();
      const attemptId = randomUUID();
      const value = await mcpTransaction(actor, async (tx) => {
        await tx.$queryRaw`SELECT id FROM mcp_operations WHERE id=${id}::uuid FOR UPDATE`;
        const op = await tx.mcpOperation.findFirst({
          where: { id, userId: actor.userId, tenantId: actor.tenantId },
        });
        if (!op || !Object.hasOwn(approvalScopes, op.tool)) throw notFound();
        const name = op.tool as ActionName;
        const grant = await currentGrant(tx, op.connectionId, actor);
        if (
          !grant.acciones ||
          !grant.scopes.includes(approvalScopes[name]) ||
          grant.issuer !== issuer ||
          grant.resource !== resource ||
          !clients.includes(grant.client_id)
        )
          throw new ApiError("FORBIDDEN", "El permiso de la operación ya no está vigente.");
        const status = op.status === "pending" && op.expiresAt <= new Date() ? "expired" : op.status;
        const view = {
          id,
          cliente: grant.client_name,
          inmobiliaria: grant.tenant,
          vista_previa: op.preview,
          vence: op.expiresAt,
          estado: status,
          resultado: op.result,
        };
        if (!decision || op.status !== "pending") return view;
        if (status === "expired")
          throw new ApiError("CONFLICT", "La propuesta venció. Pedí una nueva vista previa.");
        let result: Prisma.InputJsonValue | undefined;
        if (decision === "approve") {
          const fresh = await buildPreview(tx, name, op.payload, id);
          if (fingerprint(fresh) !== fingerprint(op.preview))
            throw new ApiError("CONFLICT", "Los datos cambiaron. Pedí una nueva propuesta para revisarlos.");
          result = json(await executeApproved(tx, actor, name, op.payload, id, fresh.pagador_id));
        }
        const updated = await tx.mcpOperation.update({
          where: { id },
          data: { status: decision === "approve" ? "completed" : "denied", result },
        });
        await tx.mcpToolCall.create({
          data: {
            id: attemptId,
            connectionId: op.connectionId,
            tenantId: op.tenantId,
            userId: op.userId,
            clientId: grant.client_id,
            tool: name + "_panel",
            outcome: decision === "approve" ? "ok" : "denied",
            durationMs: Math.round(performance.now() - started),
            operationId: id,
          },
        });
        return { ...view, estado: updated.status, resultado: updated.result };
      }).catch(async (error) => {
        if (decision)
          await runWithContext(actor, async (tx) => {
            const op = await tx.mcpOperation.findFirst({
              where: { id, userId: actor.userId, tenantId: actor.tenantId },
            });
            if (!op || !Object.hasOwn(approvalScopes, op.tool)) return;
            const connection = await tx.mcpConnection.findUnique({
              where: { id: op.connectionId },
              select: { clientId: true },
            });
            if (connection)
              await tx.mcpToolCall.create({
                data: {
                  id: attemptId,
                  operationId: id,
                  userId: op.userId,
                  tenantId: op.tenantId,
                  connectionId: op.connectionId,
                  clientId: connection.clientId,
                  tool: op.tool + "_panel",
                  outcome: "failed",
                  errorCode: error instanceof ApiError ? error.code : "INTERNAL",
                  durationMs: Math.round(performance.now() - started),
                },
              });
          }).catch(() => console.error("MCP audit unavailable", attemptId));
        throw error;
      });
      res.json(value);
    });
  return router;
}
