import { ApiError } from "../../lib/errors.js";
import { config } from "../../config.js";
import { cambiosDeFunciones, exigirFuncion, type Funciones } from "../../lib/funciones.js";
import { cambiosDeLimites, type Limites } from "../../lib/limites.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { audit, cambios } from "../platform/security.js";
import { rentalDay } from "../rentals/billing.worker.js";
import { acuerdoDe, bloquearCuenta } from "../suscripcion/cuotas.js";
import { resumenDeCuentas } from "../suscripcion/service.js";
import { RESERVADOS } from "../public-site/direccion.js";
import { snapshotLegacy, legacySite } from "../public-site/versions.js";
import { createInvitation, exigirCorreoLibre } from "../auth/service.js";

const ctxOf = (a: AccessClaims) => ({
  userId: a.userId,
  tenantId: a.tenantId,
  rol: a.rol
});

export async function listTenants(auth: AccessClaims) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const [tenants, consumo, cuentaDe, ingresos] = await Promise.all([
      tx.tenant.findMany({
        orderBy: { createdAt: "desc" },
        include: { _count: { select: { users: true, properties: true } }, plan: { select: { id: true, nombre: true, limites: true, funciones: true } },
          cliente: { select: { responsable: true, telefono: true, email: true, bajaAt: true } } }
      }),
      tx.$queryRaw<{ id: string; mensajes: number }[]>`
        SELECT tenant_id AS id, sum(cantidad)::int AS mensajes FROM consumo_mensual
        WHERE mes=mes_de(now()) AND concepto='mensaje' GROUP BY 1`,
      resumenDeCuentas(tx, auth.nivel),
      tx.$queryRaw<{ id: string; ultimo: Date }[]>`SELECT u.tenant_id AS id, max(r.created_at) AS ultimo FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE u.tenant_id IS NOT NULL GROUP BY 1`
    ]);
    const usados = new Map(consumo.map((c) => [c.id, c.mensajes])), ultimos = new Map(ingresos.map((i) => [i.id, i.ultimo]));
    return tenants.map((t) => ({ ...t, ...cuentaDe(t.id), mensajes_mes: usados.get(t.id) ?? 0, ultimo_ingreso: ultimos.get(t.id) ?? null }));
  });
}

export async function createTenant(
  auth: AccessClaims,
  data: { nombre: string; slug: string; adminEmail: string; planId?: string; martina?: boolean; ciclo?: string; pruebaHasta?: string; responsable?: string; telefono?: string }
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    if (RESERVADOS.has(data.slug)) throw new ApiError("CONFLICT", `«${data.slug}» está reservado para la plataforma. Elegí otro identificador.`);
    const slugTaken = await tx.tenant.findUnique({ where: { slug: data.slug } });
    if (slugTaken) throw new ApiError("CONFLICT", "Ese slug ya está en uso.");
    await exigirCorreoLibre(tx, data.adminEmail);
    const plan = await tx.plan.findFirst({ where: data.planId ? { id: data.planId, archivadoAt: null } : { inicial: true }, select: { id: true, nombre: true } });
    if (data.planId && !plan) throw new ApiError("NOT_FOUND", "El plan no existe.");
    const tenant = await tx.tenant.create({
      data: { nombre: data.nombre, slug: data.slug, planId: plan?.id, funciones: data.martina ? { martina: true } : {}, ciclo: data.ciclo,
        pruebaHasta: data.pruebaHasta ? new Date(data.pruebaHasta) : undefined,
        cliente: { create: { responsable: data.responsable || null, telefono: data.telefono || null, email: data.adminEmail } } }
    });
    if (tenant.martinaHabilitada) exigirServicioDeMartina();
    const invitation = await createInvitation(
      tx,
      { tenantId: tenant.id, invitedBy: auth.userId, email: data.adminEmail, rol: "admin" },
      tenant.nombre
    );
    await audit(tx, auth.userId, "tenant.created", tenant.id, { inmobiliaria: tenant.nombre, plan: plan?.nombre ?? "Sin plan" });
    return { tenant, devInvitationUrl: invitation.devInvitationUrl };
  });
}

export async function currentTenant(auth: AccessClaims) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const tenant = await tx.tenant.findUnique({ where: { id: auth.tenantId! } });
    if (!tenant) throw new ApiError("NOT_FOUND", "El recurso no existe.");
    return tenant;
  });
}

/** Mensajes y seguimientos de Martina de este mes. `limite: null` es sin límite. */
export async function consumoDelMes(auth: AccessClaims) {
  const [fila] = await runWithContext(ctxOf(auth), (tx) => tx.$queryRaw<{
    mensajes: number; seguimientos: number; plantillas: number; separado: boolean;
    tope_mensajes: number | null; tope_seguimientos: number | null; tope_plantillas: number | null;
  }[]>`SELECT coalesce(sum(cantidad) FILTER (WHERE concepto='mensaje'),0)::int AS mensajes,
      coalesce(sum(cantidad) FILTER (WHERE concepto='seguimiento'),0)::int AS seguimientos,
      coalesce(sum(cantidad) FILTER (WHERE concepto='seguimiento_plantilla'),0)::int AS plantillas,
      limite_propio('mensajes_ia') AS tope_mensajes, limite_propio('seguimientos') AS tope_seguimientos,
      clave_seguimiento_plantilla()='seguimientos_plantilla' AS separado,
      limite_propio('seguimientos_plantilla') AS tope_plantillas
    FROM consumo_mensual WHERE tenant_id=ctx_tenant_id() AND mes=mes_de(now())`);
  return {
    mensajes_ia: { usado: fila!.mensajes, limite: fila!.tope_mensajes },
    seguimientos: { usado: fila!.seguimientos, limite: fila!.tope_seguimientos },
    ...(fila!.separado && { seguimientos_plantilla: { usado: fila!.plantillas, limite: fila!.tope_plantillas } })
  };
}

export async function updateCurrentTenant(
  auth: AccessClaims,
  data: {
    logoUrl?: string | null;
    nombre?: string;
    configSitio?: { descripcion: string; telefono?: string; email?: string; direccion?: string; ciudad?: string; imagen_portada_url?: string; lema?: string; color_primario?: string };
    sitePublished?: boolean;
    websiteMode?: "managed" | "custom";
    agentConfig?: Record<string, string>;
    agentEnabled?: boolean;
    followupEnabled?: boolean;
    followupFirstMessage?: string;
    followupSecondMessage?: string;
  }
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    await tx.$queryRaw`SELECT id FROM tenants WHERE id=${auth.tenantId}::uuid FOR UPDATE`;
    const current = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId! },
      select: { configSitio: true, estado: true, nombre: true, logoUrl: true, sitePublished: true, martinaHabilitada: true, funcionesActivas: true } });
    if (data.agentEnabled && !current.martinaHabilitada) {
      throw new ApiError("CONFLICT", "Martina no está habilitada para tu inmobiliaria. Pedile a Cubiko que la active.");
    }
    const previousConfig = current.configSitio && typeof current.configSitio === "object" &&
      !Array.isArray(current.configSitio) ? current.configSitio as Record<string, unknown> : {};
    // Las integraciones custom conservan los datos de la organización separados de la web gestionada.
    if ((data.sitePublished !== undefined || (data.configSitio && previousConfig.website_mode !== "custom")) &&
        await tx.siteRevision.findFirst({ where: { tenantId: auth.tenantId! }, select: { version: true } })) {
      throw new ApiError("CONFLICT", "Usá Mi sitio web para editar el sitio versionado.");
    }
    if (data.websiteMode === "custom" && current.sitePublished &&
        !await tx.sitePublication.findUnique({ where: { tenantId: auth.tenantId! } })) {
      await snapshotLegacy(tx, auth.tenantId!, auth.userId, legacySite(current));
    }
    const siteConfig = data.configSitio !== undefined || data.websiteMode !== undefined
      ? { ...previousConfig, ...data.configSitio, ...(data.websiteMode ? { website_mode: data.websiteMode } : {}) }
      : undefined;
    if (data.sitePublished === true) {
      exigirFuncion("web", current.funcionesActivas);
      const site = siteConfig ?? current.configSitio;
      if (current.estado !== "activo" || !site || typeof site !== "object" ||
          typeof (site as { descripcion?: unknown }).descripcion !== "string" ||
          (site as { descripcion: string }).descripcion.trim().length < 30) {
        throw new ApiError("CONFLICT", "Completá la descripción del sitio antes de publicarlo.");
      }
    }
    const tenant = await tx.tenant.update({
      where: { id: auth.tenantId! },
      data: {
        ...(data.logoUrl !== undefined ? { logoUrl: data.logoUrl } : {}),
        ...(data.nombre !== undefined ? { nombre: data.nombre } : {}),
        ...(siteConfig !== undefined
          ? { configSitio: siteConfig }
          : {}),
        ...(data.sitePublished !== undefined ? { sitePublished: data.sitePublished } : {}),
        ...(data.agentConfig !== undefined
          ? { agentConfig: data.agentConfig }
          : {}),
        ...(data.agentEnabled !== undefined
          ? { agentEnabled: data.agentEnabled }
          : {}),
        ...(data.followupEnabled !== undefined
          ? { followupEnabled: data.followupEnabled }
          : {}),
        ...(data.followupFirstMessage !== undefined
          ? { followupFirstMessage: data.followupFirstMessage }
          : {}),
        ...(data.followupSecondMessage !== undefined
          ? { followupSecondMessage: data.followupSecondMessage }
          : {})
      }
    });

    if (data.agentEnabled === false) await cancelarSeguimientos(tx, auth.tenantId!);
    return tenant;
  });
}

/** Lo que solo decide la plataforma: plan, excepciones de sus límites y funciones, y suscripción. */
export async function updateTenantPlan(
  auth: AccessClaims,
  id: string,
  data: { planId?: string | null; desde?: string; limites?: Limites; funciones?: Funciones; ciclo?: string; pruebaHasta?: string | null }
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    if (data.ciclo !== undefined || data.pruebaHasta !== undefined) {
      await bloquearCuenta(tx, id);
      const acuerdo = await acuerdoDe(tx,id);
      if (acuerdo?.proximo && (data.ciclo === "mensual" || (data.pruebaHasta && data.pruebaHasta >= acuerdo.desde)))
        throw new ApiError("CONFLICT", "Resolvé el acuerdo anual antes de cambiar el ciclo o superponer una prueba.");
    }
    const incluir = { plan: { select: { nombre: true } }, planSiguiente: { select: { nombre: true } } };
    const actual = await tx.tenant.findUnique({ where: { id }, include: incluir });
    if (!actual) throw new ApiError("NOT_FOUND", "La inmobiliaria no existe.");
    const cambiaDePlan = data.planId !== undefined && data.planId !== actual.planId;
    if (cambiaDePlan && data.planId) {
      const elegido = await tx.plan.findUnique({ where: { id: data.planId }, select: { archivadoAt: true } });
      if (!elegido) throw new ApiError("NOT_FOUND", "El plan no existe.");
      if (elegido.archivadoAt) throw new ApiError("CONFLICT", "Ese plan está archivado. Elegí uno activo.");
    }
    const programado = cambiaDePlan && data.planId && data.desde && data.desde > rentalDay();
    const tenant = await tx.tenant.update({ where: { id }, include: incluir, data: {
      // Elegir el plan actual cancela el cambio programado.
      ...(data.planId !== undefined && (programado
        ? { planSiguienteId: data.planId, planSiguienteDesde: new Date(data.desde!) }
        : { planId: data.planId, planSiguienteId: null, planSiguienteDesde: null })),
      ...(data.limites && { limites: data.limites }),
      ...(data.funciones && { funciones: data.funciones }),
      ...(data.ciclo && { ciclo: data.ciclo }),
      ...(data.pruebaHasta !== undefined && { pruebaHasta: data.pruebaHasta && new Date(data.pruebaHasta) })
    } });
    if (tenant.martinaHabilitada && !actual.martinaHabilitada) exigirServicioDeMartina();
    if (data.planId) await tx.pedidoPlan.updateMany({ where: { tenantId: id, planId: data.planId, resueltoAt: null }, data: { resueltoAt: new Date(), aprobado: true } });
    const ciclo = (valor: string) => valor === "anual" ? "Por año" : "Por mes", dia = (fecha: Date | null) => fecha?.toISOString().slice(0, 10);
    const siguiente = (t: typeof tenant) => t.planSiguiente && `${t.planSiguiente.nombre} desde el ${dia(t.planSiguienteDesde)!.split("-").reverse().join("/")}`;
    const suscripcion = cambios({ Paga: [ciclo(actual.ciclo), ciclo(tenant.ciclo)], "Prueba gratis hasta": [dia(actual.pruebaHasta), dia(tenant.pruebaHasta)] });
    if (suscripcion.cambios.length) await audit(tx, auth.userId, "tenant.suscripcion.updated", id, suscripcion);
    const plan = cambios({ Plan: [actual.plan?.nombre ?? "Sin plan", tenant.plan?.nombre ?? "Sin plan"], "Próximo plan": [siguiente(actual), siguiente(tenant)],
      ...cambiosDeLimites(actual.limites as Limites, tenant.limites as Limites, "Según el plan"), ...cambiosDeFunciones(actual.funciones as Funciones, tenant.funciones as Funciones, "Según el plan") });
    if (plan.cambios.length) await audit(tx, auth.userId, "tenant.plan.updated", id, plan);
    return tenant;
  });
}

export function exigirServicioDeMartina() {
  if (!config.AGENT_SERVICE_URL || !config.AGENT_SERVICE_SECRET) {
    throw new ApiError("CONFLICT", "Falta configurar el servicio de Martina en el servidor (AGENT_SERVICE_URL y AGENT_SERVICE_SECRET).");
  }
}

const cancelarSeguimientos = (tx: Tx, tenantId: string) => tx.conversation.updateMany({
  where: { tenantId, estado: "bot" }, data: { followupStep: 0, followupDueAt: null, followupClaimedAt: null } });

/** Cierra las sesiones y corta seguimientos y envíos pendientes. */
export async function suspender(tx: Tx, id: string) {
  const tenant = await tx.tenant.update({ where: { id }, data: { estado: "suspendido", authVersion: { increment: 1 } } });
  await tx.refreshToken.updateMany({ where: { user: { tenantId: id }, revokedAt: null }, data: { revokedAt: new Date() } });
  await tx.conversation.updateMany({
    where: { tenantId: id, followupStep: { gt: 0 } },
    data: { followupStep: 0, followupDueAt: null, followupClaimedAt: null }
  });
  await tx.webhookDelivery.updateMany({
    where: { endpoint: { tenantId: id }, estado: "pendiente" },
    data: { estado: "fallida", claimId: null, claimedAt: null }
  });
  return tenant;
}
/** También deshace la baja: los datos siguen como estaban. */
export async function reactivar(tx: Tx, id: string) {
  await tx.cliente.updateMany({ where: { tenantId: id }, data: { bajaAt: null, bajaMotivo: null, bajaDetalle: null } });
  return tx.tenant.update({ where: { id }, data: { estado: "activo" } });
}
