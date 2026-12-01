import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithContext } from "../../lib/prisma.js";
import { notFound } from "../../lib/errors.js";

export const mcpConnectionRoutes = Router();
const path = "/integrations/mcp/connections";
mcpConnectionRoutes.use(path, requireAuth, requireRole("admin"), (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

mcpConnectionRoutes.get(path, async (req, res) => {
  const actor = req.auth!;
  const connections = await runWithContext(actor, tx => tx.mcpConnection.findMany({
    where: { userId: actor.userId, tenantId: actor.tenantId },
    select: { id: true, clientId: true, clientName: true, scopes: true, createdAt: true, revokedAt: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }]
  }));
  res.json({ connections });
});

mcpConnectionRoutes.delete(path + "/:id", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const actor = req.auth!;
  await runWithContext(actor, async tx => {
    const where = { id, userId: actor.userId, tenantId: actor.tenantId };
    const updated = await tx.mcpConnection.updateMany({
      where: { ...where, revokedAt: null }, data: { revokedAt: new Date() }
    });
    if (!updated.count && !(await tx.mcpConnection.findFirst({ where, select: { id: true } }))) {
      throw notFound();
    }
  });
  res.sendStatus(204);
});
