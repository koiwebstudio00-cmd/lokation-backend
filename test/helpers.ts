// Utilidades de test: cliente privilegiado (dev0) para preparar datos,
// bypassa RLS a propósito. La app bajo test usa app_rt (ver setup.ts).
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";
import request from "supertest";
import type { Express } from "express";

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
     outbound_message_attempts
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
export async function uploadPresigned(app: Express, uploads: { upload_url: string }[]) {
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
