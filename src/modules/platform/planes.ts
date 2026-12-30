// Planes de Cubiko: qué incluyen, cuánto cuestan y a quién se aplica cada cambio.
import type { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/errors.js";
import { cambiosDeFunciones, type Funciones } from "../../lib/funciones.js";
import { cambiosDeLimites, type Limites } from "../../lib/limites.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { rentalDay } from "../rentals/billing.worker.js";
import { cuentasDe } from "../suscripcion/service.js";
import { exigirServicioDeMartina } from "../tenants/service.js";
import { audit, cambios } from "./security.js";

export type DatosPlan = { nombre: string; descripcion: string | null; limites: Limites; funciones: Funciones; moneda: string; precioMensual: number | null; precioAnual: number | null; orden: number; recomendado: boolean };
/** `nuevos`: los clientes actuales siguen como estaban. `todos`: también ellos, desde `desde`. */
export type Alcance = { aplicar: "nuevos" | "todos"; desde: string };

export async function listPlans(auth: AccessClaims) {
  return runWithContext(auth, async (tx) => {
    const cuentas = await cuentasDe(tx), planes = await tx.plan.findMany({
      orderBy: [{ archivadoAt: { sort: "asc", nulls: "first" } }, { orden: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      include: { tenants: { select: { id: true, nombre: true, ciclo: true }, orderBy: { nombre: "asc" } }, _count: { select: { tenants: true } } }
    });
    return planes.map((p) => ({ ...p, tenants: p.tenants.map((t) => ({ ...t, ...cuentas.get(t.id)! })) }));
  });
}
async function plan(tx: Tx, id: string) {
  const encontrado = await tx.plan.findUnique({ where: { id }, include: { _count: { select: { tenants: true } } } });
  if (!encontrado) throw new ApiError("NOT_FOUND", "El plan no existe.");
  return encontrado;
}
/** El índice único es la garantía; esto solo da un mensaje claro. */
async function nombreLibre(tx: Tx, nombre: string, id?: string) {
  if (await tx.plan.findFirst({ where: { nombre: { equals: nombre, mode: "insensitive" }, archivadoAt: null, id: { not: id } }, select: { id: true } })) {
    throw new ApiError("CONFLICT", "Ya hay un plan con ese nombre.");
  }
}
const guardable = ({ limites, funciones, ...datos }: DatosPlan) => ({ ...datos, limites: limites as Prisma.InputJsonObject, funciones: funciones as Prisma.InputJsonObject });

export async function createPlan(auth: AccessClaims, data: DatosPlan) {
  return runWithContext(auth, async (tx) => {
    await nombreLibre(tx, data.nombre);
    const creado = await tx.plan.create({ data: { ...guardable(data), inicial: !await tx.plan.count({ where: { inicial: true } }) } });
    await audit(tx, auth.userId, "plan.created", creado.id, { plan: creado.nombre });
    return creado;
  });
}

type Fila = Awaited<ReturnType<typeof plan>>;
const precio = (p: { moneda: string }, valor: unknown) => valor === null || valor === undefined ? "Sin precio" : `${p.moneda} ${Number(valor)}`;
function diferencias(antes: Fila, despues: DatosPlan) {
  // Lo que cambia las condiciones de quien ya lo tiene. El resto es presentación.
  const condiciones = cambios({ "Por mes": [precio(antes, antes.precioMensual), precio(despues, despues.precioMensual)], "Por año": [precio(antes, antes.precioAnual), precio(despues, despues.precioAnual)],
    ...cambiosDeLimites(antes.limites as Limites, despues.limites), ...cambiosDeFunciones(antes.funciones as Funciones, despues.funciones) }).cambios;
  return { condiciones, todas: [...cambios({ Nombre: [antes.nombre, despues.nombre], Descripción: [antes.descripcion, despues.descripcion] }).cambios, ...condiciones] };
}
export async function updatePlan(auth: AccessClaims, id: string, data: DatosPlan, { aplicar, desde }: Alcance) {
  return runWithContext(auth, async (tx) => {
    const antes = await plan(tx, id), { condiciones, todas } = diferencias(antes, data);
    if (antes.archivadoAt) throw new ApiError("CONFLICT", "El plan está archivado. Volvé a activarlo para editarlo.");
    await nombreLibre(tx, data.nombre, id);
    if (data.funciones.martina && antes._count.tenants) exigirServicioDeMartina();
    const enElActo = !condiciones.length || !antes._count.tenants || (aplicar === "todos" && desde <= rentalDay());
    if (enElActo) {
      const guardado = await tx.plan.update({ where: { id }, data: guardable(data) });
      if (todas.length) await audit(tx, auth.userId, "plan.updated", id, { plan: guardado.nombre, cambios: todas });
      return guardado;
    }
    // El anterior queda archivado para sus clientes y el nuevo toma su lugar.
    await tx.plan.update({ where: { id }, data: { archivadoAt: new Date(), inicial: false, recomendado: false } });
    const nuevo = await tx.plan.create({ data: { ...guardable(data), inicial: antes.inicial } });
    await tx.plan.update({ where: { id }, data: { reemplazadoPor: nuevo.id } });
    await tx.tenant.updateMany({ where: { planSiguienteId: id }, data: { planSiguienteId: nuevo.id } });
    if (aplicar === "todos") await tx.tenant.updateMany({ where: { planId: id, planSiguienteId: null }, data: { planSiguienteId: nuevo.id, planSiguienteDesde: new Date(desde) } });
    await audit(tx, auth.userId, "plan.updated", nuevo.id, { plan: nuevo.nombre, alcance: aplicar === "todos" ? `Todos los clientes desde el ${desde.split("-").reverse().join("/")}` : "Solo clientes nuevos", cambios: todas });
    return nuevo;
  });
}
export async function estadoDelPlan(auth: AccessClaims, id: string, data: { archivado?: boolean; inicial?: true }) {
  return runWithContext(auth, async (tx) => {
    const antes = await plan(tx, id);
    if (data.inicial) {
      if (antes.archivadoAt) throw new ApiError("CONFLICT", "Un plan archivado no puede ser el inicial.");
      await tx.plan.updateMany({ where: { inicial: true }, data: { inicial: false } });
      await audit(tx, auth.userId, "plan.inicial", id, { plan: antes.nombre });
      return tx.plan.update({ where: { id }, data: { inicial: true } });
    }
    if (data.archivado && antes.inicial) throw new ApiError("CONFLICT", "Es el plan que se asigna en las altas. Elegí otro antes de archivarlo.");
    if (!data.archivado) await nombreLibre(tx, antes.nombre, id);
    await audit(tx, auth.userId, data.archivado ? "plan.archivado" : "plan.activado", id, { plan: antes.nombre });
    return tx.plan.update({ where: { id }, data: { archivadoAt: data.archivado ? new Date() : null, ...(data.archivado ? { recomendado: false } : { reemplazadoPor: null }) } });
  });
}
export async function deletePlan(auth: AccessClaims, id: string) {
  await runWithContext(auth, async (tx) => {
    const { nombre, inicial, _count } = await plan(tx, id);
    if (_count.tenants || await tx.tenant.count({ where: { planSiguienteId: id } })) throw new ApiError("CONFLICT", "Hay inmobiliarias con este plan. Archivalo, o cambialas de plan antes de eliminarlo.");
    if (inicial) throw new ApiError("CONFLICT", "Es el plan que se asigna en las altas. Elegí otro antes de eliminarlo.");
    await tx.plan.delete({ where: { id } });
    await audit(tx, auth.userId, "plan.deleted", id, { plan: nombre });
  });
}
/** Aprobarlo es cambiar el plan: el pedido se cierra solo. */
export async function rechazarPedido(auth: AccessClaims, tenantId: string) {
  await runWithContext(auth, async (tx) => {
    const pedido = await tx.pedidoPlan.findFirst({ where: { tenantId, resueltoAt: null }, select: { id: true, plan: { select: { nombre: true } } } });
    if (!pedido) throw new ApiError("NOT_FOUND", "No hay un pedido de cambio de plan pendiente.");
    await tx.pedidoPlan.update({ where: { id: pedido.id }, data: { resueltoAt: new Date(), aprobado: false } });
    await audit(tx, auth.userId, "tenant.pedido_plan.rechazado", tenantId, { plan: pedido.plan.nombre });
  });
}
