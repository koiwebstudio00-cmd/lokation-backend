import { Router } from "express";
import type { Prisma } from "@prisma/client";
import sharp from "sharp";
import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import { runWithContext } from "../../lib/prisma.js";
import { fetchRemoteImage } from "../../lib/remote-image.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { recordActivity } from "./activity.js";
import { normalizeCuit } from "./fic.js";
import { runWithRentalContext } from "./management-context.js";
import { methodLabels, type PaymentMethod } from "./payments.js";
import { receiptPdf, type ReceiptData, type ReceiptIssuer } from "./receipt-pdf.js";

/**
 * Recibos de los cobros. Cada cobro emite el suyo al registrarse, con el número
 * que sigue de la inmobiliaria. El PDF se arma al pedirlo: los datos del pago son
 * los de ese momento y el membrete, el actual.
 */
export const rentalReceiptRoutes = Router();
rentalReceiptRoutes.use("/rental-payment-batches/:id/receipt", requireAuth, requireRole("admin", "agente"));
rentalReceiptRoutes.use("/rental-receipt-settings", requireAuth, requireRole("admin"));

export const receiptNumber = (n: number) => String(n).padStart(6, "0");
const context = (auth: AccessClaims) => ({ tenantId: auth.tenantId!, userId: auth.userId, rol: auth.rol });

/** El logo en PNG y al tamaño del recibo. Si no se puede leer, el recibo sale con el de Cubiko. */
async function logoPng(own: Uint8Array | null, url: string | null | undefined) {
  if (!own && !url) return null;
  try {
    return await sharp(own ? Buffer.from(own) : await fetchRemoteImage(url!), { limitInputPixels: 24_000_000, density: 300 })
      .resize(680, 224, { fit: "inside" }).flatten({ background: "#ffffff" }).png().toBuffer();
  } catch (error) {
    console.warn("[recibos] No se pudo leer el logo de la inmobiliaria:", (error as Error).message);
    return null;
  }
}

rentalReceiptRoutes.get("/rental-payment-batches/:id/receipt", async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const found = await runWithRentalContext(context(req.auth!), async (tx) => {
    const batch = await tx.rentalPaymentBatch.findUnique({ where: { id } });
    if (!batch) throw new ApiError("NOT_FOUND", "El cobro no existe.");
    // Los cobros anteriores a los recibos lo emiten la primera vez que se pide.
    if (!await tx.rentalReceipt.findUnique({ where: { batchId: id }, select: { number: true } })) {
      const [issued] = await tx.$queryRaw<{ number: number | null }[]>`SELECT rental_receipt_issue(${id}::uuid) AS number`;
      if (!issued!.number) throw new ApiError("CONFLICT", "El cobro se revirtió antes de tener recibo.");
      await recordActivity(tx, { contractId: batch.contractId, action: "cobro.recibo", summary: `Emitió el recibo N.º ${receiptNumber(issued!.number)}` });
    }
    const receipt = await tx.rentalReceipt.findUniqueOrThrow({ where: { batchId: id } });
    const [issuer] = await tx.$queryRaw<{ perfil: ReceiptIssuer & { logo_url?: string | null }; logo: Uint8Array | null }[]>`SELECT * FROM rental_receipt_issuer()`;
    const user = await tx.user.findUnique({ where: { id: receipt.issuedById }, select: { nombre: true } });
    return { batch, receipt, issuer: issuer!, user };
  });
  const { batch, receipt, issuer } = found;
  const number = receiptNumber(receipt.number);
  const pdf = await receiptPdf({
    number, issuer: issuer.perfil, data: receipt.data as unknown as ReceiptData, currency: batch.currency, amount: batch.amount.toFixed(2),
    paidAt: batch.paidAt, method: methodLabels[batch.method as PaymentMethod] ?? batch.method, reference: batch.reference,
    issuedAt: receipt.issuedAt, issuedBy: found.user?.nombre ?? issuer.perfil.nombre, revisedAt: receipt.revisedAt, voidedAt: batch.voidedAt,
    logo: await logoPng(issuer.logo, issuer.perfil.logo_url),
  });
  res.set({ "Cache-Control": "private, no-store", "Content-Type": "application/pdf",
    "Content-Disposition": `${req.query.preview === "1" ? "inline" : "attachment"}; filename="recibo-${number}.pdf"` }).send(pdf);
});

/* ── Membrete: lo que no está en el perfil público ────────────────── */

const settings = { razonSocial: true, cuit: true } satisfies Prisma.TenantSelect;
const settingsSchema = z.object({
  razon_social: z.string().trim().max(160).refine((v) => v.length !== 1, "Escribí la razón social completa."),
  cuit: z.string().trim().max(16),
}).strict();
const settingsJson = (row: { razonSocial: string | null; cuit: string | null }) => ({ settings: { razon_social: row.razonSocial, cuit: row.cuit } });

rentalReceiptRoutes.get("/rental-receipt-settings", async (req, res) => {
  res.json(settingsJson(await runWithContext(context(req.auth!), (tx) => tx.tenant.findUniqueOrThrow({ where: { id: req.auth!.tenantId! }, select: settings }))));
});

rentalReceiptRoutes.put("/rental-receipt-settings", async (req, res) => {
  const body = settingsSchema.parse(req.body);
  const data = { razonSocial: body.razon_social || null, cuit: normalizeCuit(body.cuit || null) };
  res.json(settingsJson(await runWithContext(context(req.auth!), (tx) => tx.tenant.update({ where: { id: req.auth!.tenantId! }, data, select: settings }))));
});
