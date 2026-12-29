import { ApiError } from "../../lib/errors.js";
import { config } from "../../config.js";
import type { Limites } from "../../lib/limites.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { audit } from "../platform/security.js";
import { resumenDeCuentas } from "../suscripcion/service.js";
import { RESERVADOS } from "../public-site/direccion.js";
import { snapshotLegacy, legacySite } from "../public-site/versions.js";
import { createInvitation } from "../auth/service.js";

const ctxOf = (a: AccessClaims) => ({
  userId: a.userId,
  tenantId: a.tenantId,
  rol: a.rol
});

export async function listTenants(auth: AccessClaims) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const [tenants, consumo, cuentaDe] = await Promise.all([
      tx.tenant.findMany({
        orderBy: { createdAt: "desc" },
        include: { _count: { select: { users: true } }, plan: { select: { id: true, nombre: true, limites: true } } }
      }),
      tx.$queryRaw<{ id: string; mensajes: number }[]>`
        SELECT tenant_id AS id, sum(cantidad)::int AS mensajes FROM consumo_mensual
        WHERE mes=mes_de(now()) AND concepto='mensaje' GROUP BY 1`,
      resumenDeCuentas(tx)
    ]);
    const usados = new Map(consumo.map((c) => [c.id, c.mensajes]));
    return tenants.map((t) => ({ ...t, ...cuentaDe(t), mensajes_mes: usados.get(t.id) ?? 0 }));
  });
}

export async function createTenant(
  auth: AccessClaims,
  data: { nombre: string; slug: string; adminEmail: string; planId?: string; martina?: boolean }
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    if (RESERVADOS.has(data.slug)) throw new ApiError("CONFLICT", `«${data.slug}» está reservado para la plataforma. Elegí otro identificador.`);
    const slugTaken = await tx.tenant.findUnique({ where: { slug: data.slug } });
    if (slugTaken) throw new ApiError("CONFLICT", "Ese slug ya está en uso.");
    const userTaken = await tx.user.findUnique({ where: { email: data.adminEmail } });
    if (userTaken) throw new ApiError("CONFLICT", "Ese email ya tiene una cuenta en Cubiko.");
    const pendingInvitation = await tx.invitation.findFirst({ where: {
      email: data.adminEmail, acceptedAt: null, expiresAt: { gt: new Date() }
    } });
    if (pendingInvitation) throw new ApiError("CONFLICT", "Ese email ya tiene una invitación pendiente.");

    if (data.martina) exigirServicioDeMartina();
    const plan = await tx.plan.findFirst({ where: { id: data.planId }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (data.planId && !plan) throw new ApiError("NOT_FOUND", "El plan no existe.");
    const tenant = await tx.tenant.create({
      data: { nombre: data.nombre, slug: data.slug, planId: plan?.id, martinaHabilitada: data.martina, agentEnabled: data.martina }
    });
    const invitation = await createInvitation(
      tx,
      { tenantId: tenant.id, invitedBy: auth.userId, email: data.adminEmail, rol: "admin" },
      tenant.nombre
    );
    await audit(tx, auth.userId, "tenant.created", tenant.id);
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
  const [fila] = await runWithContext(ctxOf(auth), (tx) => tx.$queryRaw<{ mensajes: number; seguimientos: number; tope_mensajes: number | null; tope_seguimientos: number | null }[]>`
    SELECT coalesce(sum(cantidad) FILTER (WHERE concepto='mensaje'),0)::int AS mensajes,
      coalesce(sum(cantidad) FILTER (WHERE concepto='seguimiento'),0)::int AS seguimientos,
      limite_propio('mensajes_ia') AS tope_mensajes, limite_propio('seguimientos') AS tope_seguimientos
    FROM consumo_mensual WHERE tenant_id=${auth.tenantId}::uuid AND mes=mes_de(now())`);
  return { mensajes_ia: { usado: fila!.mensajes, limite: fila!.tope_mensajes }, seguimientos: { usado: fila!.seguimientos, limite: fila!.tope_seguimientos } };
}

export async function resendTenantInvitation(auth: AccessClaims, tenantId: string) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId },
      include: { _count: { select: { users: true } } } });
    if (!tenant) throw new ApiError("NOT_FOUND", "La inmobiliaria no existe.");
    if (tenant.estado !== "activo" || tenant._count.users > 0) {
      throw new ApiError("CONFLICT", "La inmobiliaria ya tiene usuarios o está suspendida.");
    }
    const pending = await tx.invitation.findFirst({ where: { tenantId, acceptedAt: null },
      orderBy: { createdAt: "desc" } });
    if (!pending) throw new ApiError("NOT_FOUND", "No hay una invitación pendiente.");
    const invitation = await createInvitation(tx, { tenantId, invitedBy: auth.userId,
      email: pending.email, rol: "admin" }, tenant.nombre);
    await audit(tx, auth.userId, "tenant.invitation.renewed", tenantId);
    return { email: invitation.email, devInvitationUrl: invitation.devInvitationUrl };
  });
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
      select: { configSitio: true, estado: true, nombre: true, logoUrl: true, sitePublished: true, martinaHabilitada: true } });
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

/** Lo que solo decide la plataforma: plan, excepciones de sus límites, suscripción y Martina. */
export async function updateTenantPlan(
  auth: AccessClaims,
  id: string,
  data: { planId?: string | null; limites?: Limites; martina?: boolean; ciclo?: string; pruebaHasta?: string | null }
) {
  if (data.martina) exigirServicioDeMartina();
  return runWithContext(ctxOf(auth), async (tx) => {
    const actual = await tx.tenant.findUnique({ where: { id }, select: { martinaHabilitada: true } });
    if (!actual) throw new ApiError("NOT_FOUND", "La inmobiliaria no existe.");
    if (data.planId && !await tx.plan.findUnique({ where: { id: data.planId }, select: { id: true } })) {
      throw new ApiError("NOT_FOUND", "El plan no existe.");
    }
    const cambiaMartina = data.martina !== undefined && data.martina !== actual.martinaHabilitada;
    const tenant = await tx.tenant.update({ where: { id }, data: {
      ...(data.planId !== undefined && { planId: data.planId }),
      ...(data.limites && { limites: data.limites }),
      ...(data.ciclo && { ciclo: data.ciclo }),
      ...(data.pruebaHasta !== undefined && { pruebaHasta: data.pruebaHasta && new Date(data.pruebaHasta) }),
      // Al habilitarla queda atendiendo; la inmobiliaria puede pausarla desde su panel.
      ...(cambiaMartina && { martinaHabilitada: data.martina, agentEnabled: data.martina })
    } });
    if (cambiaMartina && !data.martina) await cancelarSeguimientos(tx, id);
    if (cambiaMartina) await audit(tx, auth.userId, data.martina ? "tenant.martina.enabled" : "tenant.martina.disabled", id);
    if (data.ciclo || data.pruebaHasta !== undefined) await audit(tx, auth.userId, "tenant.suscripcion.updated", id);
    if (data.planId !== undefined || data.limites) await audit(tx, auth.userId, "tenant.plan.updated", id);
    return tenant;
  });
}

function exigirServicioDeMartina() {
  if (!config.AGENT_SERVICE_URL || !config.AGENT_SERVICE_SECRET) {
    throw new ApiError("CONFLICT", "Falta configurar el servicio de Martina en el servidor (AGENT_SERVICE_URL y AGENT_SERVICE_SECRET).");
  }
}

const cancelarSeguimientos = (tx: Tx, tenantId: string) => tx.conversation.updateMany({
  where: { tenantId, estado: "bot" }, data: { followupStep: 0, followupDueAt: null, followupClaimedAt: null } });

export async function setTenantEstado(
  auth: AccessClaims,
  id: string,
  estado: "activo" | "suspendido"
) {
  return runWithContext(ctxOf(auth), async (tx) => {
    const tenant = await tx.tenant.update({
      where: { id },
      data: { estado, ...(estado === "suspendido" ? { authVersion: { increment: 1 } } : {}) }
    });
    if (estado === "suspendido") {
      const users = await tx.user.findMany({ where: { tenantId: id }, select: { id: true } });
      await tx.refreshToken.updateMany({
        where: { userId: { in: users.map((user) => user.id) }, revokedAt: null },
        data: { revokedAt: new Date() }
      });
      await tx.conversation.updateMany({
        where: { tenantId: id, followupStep: { gt: 0 } },
        data: { followupStep: 0, followupDueAt: null, followupClaimedAt: null }
      });
      const endpoints = await tx.webhookEndpoint.findMany({
        where: { tenantId: id }, select: { id: true }
      });
      await tx.webhookDelivery.updateMany({
        where: { endpointId: { in: endpoints.map((endpoint) => endpoint.id) }, estado: "pendiente" },
        data: { estado: "fallida", claimId: null, claimedAt: null }
      });
    }
    await audit(tx, auth.userId, `tenant.${estado}`, id);
    return tenant;
  });
}
