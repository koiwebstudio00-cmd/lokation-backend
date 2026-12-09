// Utilidades de test: cliente privilegiado (dev0) para preparar datos,
// bypassa RLS a propósito. La app bajo test usa app_rt (ver setup.ts).
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";
import request from "supertest";
import type { Server } from "node:http";

export const DB_AVAILABLE = Boolean(process.env.DATABASE_URL_TEST);

let _admin: PrismaClient | null = null;

export function adminDb(): PrismaClient {
  _admin ??= new PrismaClient({
    datasources: { db: { url: process.env.DATABASE_URL_TEST! } }
  });
  return _admin;
}

export async function truncateAll() {
  await adminDb().$executeRawUnsafe(
    `truncate platform_audit, auth_challenges, rental_portal_accounts, tenants, users, invitations, refresh_tokens, password_resets,
     properties, property_images, leads, lead_notes, webhook_endpoints,
     webhook_deliveries, api_keys, conversations, conversation_messages,
     vendedores_agente, handoffs, channel_accounts, channel_webhook_events,
     bandeja_tickets, outbound_message_attempts
     restart identity cascade`
  );
}

export const TEST_PASSWORD = "password123";

export async function seedTenantWithUsers(slug: string) {
  const db = adminDb();
  const passwordHash = await bcrypt.hash(TEST_PASSWORD, 10);
  const tenant = await db.tenant.create({
    data: { nombre: `Inmo ${slug}`, slug }
  });
  const admin = await db.user.create({
    data: {
      nombre: `Admin ${slug}`,
      email: `admin@${slug}.test`,
      passwordHash,
      rol: "admin",
      tenantId: tenant.id
    }
  });
  const agente = await db.user.create({
    data: {
      nombre: `Agente ${slug}`,
      email: `agente@${slug}.test`,
      passwordHash,
      rol: "agente",
      tenantId: tenant.id
    }
  });
  return { tenant, admin, agente };
}

export async function seedSuperAdmin() {
  const passwordHash = await bcrypt.hash(TEST_PASSWORD, 10);
  return adminDb().user.create({
    data: {
      nombre: "Super Test",
      email: "super@test.test",
      passwordHash,
      rol: "super_admin"
    }
  });
}

// WebP mínimo de 1x1 para simular la subida del navegador al disco del VPS.
const TEST_WEBP = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");

/** Hace el PUT a las URLs firmadas que devuelve presign, como haría el navegador. */
export async function uploadPresigned(app: Server, uploads: { upload_url: string }[]) {
  for (const { upload_url } of uploads) {
    const url = new URL(upload_url);
    const res = await request(app).put(url.pathname + url.search).set("Content-Type", "image/webp").send(TEST_WEBP);
    if (res.status !== 201) throw new Error(`Subida de prueba falló: ${res.status}`);
  }
}

/** Cobro de prueba con su lote (plan de Alquileres B-5): todo cobro pertenece a un lote. */
export async function createPaymentFixture(input: {
  tenantId: string; chargeId: string; createdById: string; amount: string; paidAt: Date; method: string;
  idempotencyKey?: string; reference?: string;
}) {
  const db = adminDb();
  const charge = await db.rentalCharge.findUniqueOrThrow({ where: { id: input.chargeId } });
  const key = input.idempotencyKey ?? crypto.randomUUID();
  const batch = await db.rentalPaymentBatch.create({ data: { tenantId: input.tenantId, contractId: charge.contractId,
    createdById: input.createdById, idempotencyKey: key, amount: input.amount, currency: charge.currency, paidAt: input.paidAt,
    method: input.method, reference: input.reference ?? null } });
  return db.rentalPayment.create({ data: { tenantId: input.tenantId, chargeId: input.chargeId, createdById: input.createdById,
    batchId: batch.id, idempotencyKey: key, amount: input.amount, paidAt: input.paidAt, method: input.method, reference: input.reference ?? null } });
}

/**
 * Completa el body de una propiedad con lo que pide completitud.ts para
 * publicarse (formulario único), sin pisar lo que ya trae. Los valores son
 * neutros a propósito (no matchean búsquedas por "centro", "norte", etc.).
 */
export function completa<T extends { tipo: string; operacion: string }>(body: T) {
  const vivienda = ["casa", "departamento", "duplex", "quinta"].includes(body.tipo);
  const alquiler = body.operacion === "alquiler" || body.operacion === "ambos";
  const base: Record<string, unknown> = {
    direccion: "Calle Test 100",
    ciudad: "Ciudad Test",
    zona: "Zona Test",
    banios: 1,
    sup_cubierta: 50,
    sup_total: 200,
    medidas_lote: "10x20",
    cochera: "no_tiene",
    ambientes_lista: ["Cocina"],
    servicios: ["Agua corriente"],
    disponibilidad: "inmediata",
    datos_internos: { llaves: "oficina", visitas: "Coordinar con la oficina" },
    ...(vivienda
      ? { dormitorios: 1, amoblado: "sin_amoblar", mascotas: "no_se_permiten", acepta_ninos: "si" }
      : {}),
    ...(alquiler
      ? {
          expensas: "0",
          plazo_contrato: "meses_24",
          indice_ajuste: "icl",
          ajuste: "trimestral",
          garantia: "recibo_sueldo",
          deposito: "un_mes"
        }
      : {}),
    ...(body.operacion === "ambos" ? { precio_alquiler: 1000, moneda_alquiler: "ARS" } : {})
  };
  return { ...base, ...body };
}
