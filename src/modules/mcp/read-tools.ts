import { ApiError } from "../../lib/errors.js";
import { currentGrant, mcpTransaction } from "./approvals.js";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ZodError } from "zod";
import { z } from "zod/v4";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { expiringContracts } from "../rentals/contract-expiry.js";
import { parseFilters } from "../analytics/filters.js";
import { idleProperties, idlePropertiesCount } from "../analytics/repo.js";

import { defineTool as readTool, pagination, type Grant } from "./catalog.js";
import { extraReads } from "./portfolio.js";
import { operationTools } from "./operations.js";

const catalog = [
  ...extraReads,
  ...operationTools,
  readTool(
    "contratos_por_vencer",
    "alquileres:leer",
    "Contratos vigentes que vencen entre hoy y el último día del plazo, inclusive. Devuelve total y página ordenada por vencimiento.",
    z.strictObject({ dias: z.number().int().min(0).max(365).default(60), ...pagination }),
    (tx, grant, { dias, pagina, limite }) =>
      expiringContracts(tx, grant.actor.tenantId, dias, pagina, limite),
  ),
  readTool(
    "propiedades_sin_consultas",
    "propiedades:leer",
    "Propiedades disponibles sin consultas en el período. Omití ambas fechas para consultar el mes en curso hasta hoy. Ordena las más antiguas primero.",
    z
      .strictObject({
        desde: z.iso.date().optional(),
        hasta: z.iso.date().optional(),
        zona_horaria: z.string().min(1).max(100).default("America/Argentina/Tucuman"),
        ...pagination,
      })
      .refine((args) => Boolean(args.desde) === Boolean(args.hasta), "Indicá ambas fechas o ninguna."),
    async (tx, _tenantId, { desde, hasta, zona_horaria, pagina, limite }) => {
      const filters = parseFilters({ from: desde, to: hasta, timezone: zona_horaria }, "month-to-date");
      const total = await idlePropertiesCount(tx, filters);
      const rows = await idleProperties(tx, filters, limite, (pagina - 1) * limite);
      return {
        desde: filters.from,
        hasta: filters.to,
        zona_horaria,
        pagina,
        limite,
        total,
        propiedades: rows.map((row) => ({ id: row.propertyId, titulo: row.titulo })),
      };
    },
  ),
];

export function registerReadTools(server: Server, grant: Grant) {
  const available = catalog.filter(
    (tool) => grant.readsEnabled && grant[tool.stage] && grant.scopes.includes(tool.scope),
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: available.map((tool) => tool.definition),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const started = performance.now();
    const id = randomUUID();
    const tool = catalog.find((entry) => entry.definition.name === params.name);
    const audit = {
      id,
      connectionId: grant.connectionId,
      userId: grant.actor.userId,
      tenantId: grant.actor.tenantId,
      clientId: grant.clientId,
      tool: tool?.definition.name ?? "desconocida",
    };
    const failure = (message: string) => ({
      isError: true,
      content: [{ type: "text" as const, text: message + " Referencia: " + id }],
      _meta: { correlationId: id },
    });
    const record = (tx: Tx, outcome: string, operationId?: string, errorCode?: string) =>
      tx.mcpToolCall.create({
        data: {
          ...audit,
          outcome,
          operationId,
          errorCode,
          durationMs: Math.round(performance.now() - started),
        },
      });
    try {
      return await mcpTransaction(grant.actor, async (tx) => {
        if (!tool || !available.includes(tool)) {
          await record(tx, "denied");
          return failure("Herramienta no disponible para esta conexión.");
        }
        if (tool.stage !== "readsEnabled") {
          const current = await currentGrant(tx, grant.connectionId, grant.actor);
          if (
            !current.scopes.includes(tool.scope) ||
            !(tool.stage === "draftsEnabled" ? current.borradores : current.acciones)
          )
            throw new ApiError("FORBIDDEN", "El permiso ya no está habilitado.");
        }
        const result = await tool.execute(tx, grant, params.arguments ?? {});
        await record(tx, "ok", typeof result.operacion_id === "string" ? result.operacion_id : undefined);
        return {
          structuredContent: result,
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          _meta: { correlationId: id },
        };
      });
    } catch (err) {
      const invalid = err instanceof ZodError || err instanceof z.ZodError;
      const business = err instanceof ApiError;
      const conflict =
        err instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(err.code);
      // La transacción fallida se revierte. Registrar su resultado por separado.
      await runWithContext(grant.actor, (tx) =>
        record(
          tx,
          invalid ? "invalid_input" : business && err.code === "FORBIDDEN" ? "denied" : "failed",
          undefined,
          invalid ? "VALIDATION_ERROR" : business ? err.code : conflict ? "CONFLICT" : "INTERNAL",
        ),
      ).catch(() => console.error("MCP audit unavailable", id));
      return failure(
        invalid
          ? "Revisá los campos y el período solicitados."
          : business
            ? err.message
            : conflict
              ? "La operación cambió. Revisá los datos y reintentá con la misma clave."
              : "No se pudo completar la operación en Cubiko.",
      );
    }
  });
}
