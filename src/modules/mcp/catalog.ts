import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import type { Tx } from "../../lib/prisma.js";

export interface Grant {
  actor: { userId: string; tenantId: string; rol: "admin" };
  connectionId: string;
  clientId: string;
  scopes: string[];
  readsEnabled: boolean;
  draftsEnabled: boolean;
  actionsEnabled: boolean;
}
export function defineTool<S extends z.ZodObject>(
  name: string,
  scope: string,
  description: string,
  schema: S,
  query: (tx: Tx, grant: Grant, args: z.output<S>) => Promise<Record<string, unknown>>,
  stage: "readsEnabled" | "draftsEnabled" | "actionsEnabled" = "readsEnabled",
  readOnly = stage === "readsEnabled",
) {
  const definition: Tool = {
    name,
    description,
    inputSchema: z.toJSONSchema(schema, { io: "input" }) as Tool["inputSchema"],
    annotations: { readOnlyHint: readOnly, openWorldHint: false },
  };
  return {
    definition,
    scope,
    stage,
    execute: (tx: Tx, grant: Grant, args: unknown) => query(tx, grant, schema.parse(args)),
  };
}
export const pagination = {
  pagina: z.number().int().min(1).max(2147483647).default(1),
  limite: z.number().int().min(1).max(100).default(25),
};
