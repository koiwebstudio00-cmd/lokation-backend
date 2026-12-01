import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod/v4";
import { ApiError, notFound } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";
import { config } from "../../config.js";
import { TIPOS_ALTA } from "../../lib/property-opciones.js";
import { defineTool, type Grant } from "./catalog.js";
import { version } from "./portfolio.js";
import { createPropertyTx, updatePropertyTx, faltantesParaEstado } from "../properties/service.js";
import { createDraftTx, editDraftTx } from "../rentals/contracts.js";
import { buildPreview, approvalInputs, approvalScopes, type ActionName } from "./previews.js";

export function fingerprint(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]]),
        )
      : v,
  );
  return createHash("sha256").update(canonical).digest("hex");
}
export const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));
const key = z
  .uuid()
  .describe("UUID estable de esta operación. Reutilizarlo únicamente para reintentar la misma solicitud.");
const base = { clave_operacion: key };
const propFields = {
  titulo: z.string().trim().min(1).max(200),
  tipo: z.enum(TIPOS_ALTA),
  operacion: z.enum(["venta", "alquiler", "ambos"]),
  precio: z.number().nonnegative(),
  moneda: z.enum(["ARS", "USD"]),
  direccion: z.string().trim().min(1).max(300).optional(),
  ciudad: z.string().trim().min(1).max(160).optional(),
  zona: z.string().trim().min(1).max(160).optional(),
  responsable_id: z.uuid().optional(),
};
const contractFields = {
  property_id: z.uuid(),
  owner_person_id: z.uuid(),
  tenant_person_id: z.uuid(),
  start_date: z.iso.date(),
  end_date: z.iso.date(),
  monthly_rent: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
  currency: z.enum(["ARS", "USD"]),
  due_day: z.number().int().min(1).max(30),
};
const partialProperty = z
  .strictObject(propFields)
  .partial()
  .refine((x) => Object.keys(x).length > 0);
const partialContract = z
  .strictObject(contractFields)
  .partial()
  .refine((x) => Object.keys(x).length > 0);

function response(row: {
  id: string;
  status: string;
  result: Prisma.JsonValue;
  preview: Prisma.JsonValue;
  expiresAt: Date;
}) {
  const status = row.status === "pending" && row.expiresAt <= new Date() ? "expired" : row.status;
  return {
    operacion_id: row.id,
    estado: status,
    resultado: row.result,
    vista_previa: row.preview,
    enlace:
      status === "pending" ? new URL("/conexiones-ia/operaciones/" + row.id, config.FRONT_URL).href : null,
  };
}

async function operation(
  tx: Tx,
  grant: Grant,
  tool: string,
  requestKey: string,
  payload: object,
  execute: (id: string) => Promise<{ result?: object; preview?: object }>,
) {
  const signature = fingerprint({ tool, payload });
  const where = {
    userId_tenantId_requestKey: { userId: grant.actor.userId, tenantId: grant.actor.tenantId, requestKey },
  };
  const old = await tx.mcpOperation.findUnique({ where });
  if (old) {
    if (old.fingerprint !== signature) throw new ApiError("CONFLICT", "La clave ya se usó con otros datos.");
    if (old.connectionId !== grant.connectionId) {
      const original = await tx.mcpConnection.findUnique({
        where: { id: old.connectionId },
        select: { clientId: true, issuer: true },
      });
      const current = await tx.mcpConnection.findUnique({
        where: { id: grant.connectionId },
        select: { issuer: true },
      });
      if (
        old.status !== "completed" ||
        original?.clientId !== grant.clientId ||
        original.issuer !== current?.issuer
      )
        throw new ApiError(
          "CONFLICT",
          "La clave pertenece a una operación anterior. Revisá esa operación en Cubiko.",
        );
    }
    return response(old);
  }
  const row = await tx.mcpOperation.create({
    data: {
      connectionId: grant.connectionId,
      tenantId: grant.actor.tenantId,
      userId: grant.actor.userId,
      requestKey,
      tool,
      fingerprint: signature,
      payload: json(payload),
      expiresAt: new Date(Date.now() + 15 * 60_000),
    },
  });
  const outcome = await execute(row.id);
  return response(
    await tx.mcpOperation.update({
      where: { id: row.id },
      data: outcome.result
        ? { result: json(outcome.result), status: "completed" }
        : { preview: json(outcome.preview) },
    }),
  );
}
async function checkVersion(tx: Tx, table: "properties" | "rental_contracts", id: string, expected: string) {
  if ((await version(tx, table, id, true)) !== expected)
    throw new ApiError("CONFLICT", "El borrador cambió. Volvé a consultar su versión.");
}
async function propertyResult(tx: Tx, id: string) {
  return {
    id,
    estado: "borrador",
    version: await version(tx, "properties", id),
    faltantes: await faltantesParaEstado(tx, id, "disponible"),
  };
}
async function contractResult(tx: Tx, id: string) {
  const c = await tx.rentalContract.findUniqueOrThrow({
    where: { id },
    select: {
      id: true,
      status: true,
      property: { select: { titulo: true } },
      owner: { select: { nombre: true } },
      tenantPerson: { select: { nombre: true } },
      startDate: true,
      endDate: true,
      monthlyRent: true,
      currency: true,
      dueDay: true,
    },
  });
  return {
    id,
    estado: c.status,
    inmueble: c.property.titulo,
    propietario: c.owner.nombre,
    inquilino: c.tenantPerson.nombre,
    inicio: c.startDate.toISOString().slice(0, 10),
    fin: c.endDate.toISOString().slice(0, 10),
    importe: c.monthlyRent.toString(),
    moneda: c.currency,
    dia_pago: c.dueDay,
    propiedad_administrada: true,
    version: await version(tx, "rental_contracts", id),
  };
}
function proposalTool(name: ActionName) {
  return defineTool(
    name,
    approvalScopes[name],
    "Prepara una vista previa con enlace de aprobación en Cubiko. La operación vence en 15 minutos.",
    approvalInputs[name],
    async (tx, grant, args) =>
      operation(tx, grant, name, args.clave_operacion, args, async (id) => ({
        preview: await buildPreview(tx, name, args, id),
      })),
    "actionsEnabled",
  );
}
export const operationTools = [
  defineTool(
    "buscar_personas_contrato",
    "alquileres:borradores",
    "Identificá personas existentes por nombre y rol. Si hay varias coincidencias, pedí al administrador que elija.",
    z.strictObject({ nombre: z.string().trim().min(2).max(160), rol: z.enum(["propietario", "inquilino"]) }),
    async (tx, g, a) => ({
      personas: await tx.rentalPerson.findMany({
        where: {
          tenantId: g.actor.tenantId,
          nombre: { contains: a.nombre, mode: "insensitive" },
          roles: { has: a.rol },
        },
        select: { id: true, nombre: true },
        orderBy: [{ nombre: "asc" }, { id: "asc" }],
        take: 20,
      }),
    }),
    "draftsEnabled",
    true,
  ),
  defineTool(
    "crear_borrador_propiedad",
    "propiedades:borradores",
    "Guardá una propiedad en borrador. Devuelve ID, versión y campos pendientes.",
    z.strictObject({ ...base, ...propFields }),
    async (tx, g, { clave_operacion, responsable_id, ...fields }) =>
      operation(
        tx,
        g,
        "crear_borrador_propiedad",
        clave_operacion,
        { ...fields, responsable_id },
        async () => {
          const p = await createPropertyTx(
            tx,
            g.actor,
            { ...fields, estado: "borrador" },
            { userId: responsable_id },
          );
          return { result: await propertyResult(tx, p.id) };
        },
      ),
    "draftsEnabled",
  ),
  defineTool(
    "editar_borrador_propiedad",
    "propiedades:borradores",
    "Editá los campos de un borrador usando la versión revisada.",
    z.strictObject({ ...base, id: z.uuid(), version: z.string().min(1), cambios: partialProperty }),
    async (tx, g, { clave_operacion, ...a }) =>
      operation(tx, g, "editar_borrador_propiedad", clave_operacion, a, async () => {
        await checkVersion(tx, "properties", a.id, a.version);
        const p = await tx.property.findUnique({ where: { id: a.id }, select: { estado: true } });
        if (p?.estado !== "borrador") throw new ApiError("CONFLICT", "La propiedad debe seguir en borrador.");
        const { responsable_id, ...fields } = a.cambios;
        await updatePropertyTx(tx, g.actor, a.id, fields, { userId: responsable_id });
        return { result: await propertyResult(tx, a.id) };
      }),
    "draftsEnabled",
  ),
  defineTool(
    "crear_borrador_contrato",
    "alquileres:borradores",
    "Guardá un contrato con inmueble y personas existentes. El inmueble quedará marcado como administrado.",
    z.strictObject({ ...base, ...contractFields }),
    async (tx, g, { clave_operacion, ...fields }) =>
      operation(tx, g, "crear_borrador_contrato", clave_operacion, fields, async () => {
        const draft = await createDraftTx(tx, g.actor, fields);
        return { result: await contractResult(tx, draft.id) };
      }),
    "draftsEnabled",
  ),
  defineTool(
    "editar_borrador_contrato",
    "alquileres:borradores",
    "Editá un contrato en borrador. El inmueble elegido queda administrado.",
    z.strictObject({ ...base, id: z.uuid(), version: z.string().min(1), cambios: partialContract }),
    async (tx, g, { clave_operacion, ...a }) =>
      operation(tx, g, "editar_borrador_contrato", clave_operacion, a, async () => {
        await checkVersion(tx, "rental_contracts", a.id, a.version);
        await editDraftTx(tx, g.actor, a.id, a.cambios);
        return { result: await contractResult(tx, a.id) };
      }),
    "draftsEnabled",
  ),
  proposalTool("preparar_publicacion"),
  proposalTool("preparar_activacion"),
  proposalTool("preparar_cobro"),
];

export function operationStatusTool(scope: string, name: string, action: ActionName) {
  return defineTool(
    name,
    scope,
    "Consultá el estado de una propuesta de esta conexión.",
    z.strictObject({ operacion_id: z.uuid() }),
    async (tx, g, a) => {
      const row = await tx.mcpOperation.findFirst({
        where: { id: a.operacion_id, connectionId: g.connectionId, tool: action },
      });
      if (!row) throw notFound();
      return response(row);
    },
    "actionsEnabled",
    true,
  );
}
for (const action of Object.keys(approvalScopes) as ActionName[]) {
  operationTools.push(
    operationStatusTool(approvalScopes[action], "estado_" + action.replace("preparar_", ""), action),
  );
}
