import sharp from "sharp";
import { z } from "zod";
import { config } from "../../config.js";
import { ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";

export const base = (slug: string) =>
  new URL("/v1/public/sites/" + slug + "/media/", config.LOCAL_STORAGE_URL).href;
export async function upload(tx: Tx, tenantId: string, input: unknown) {
  const { data } = z
    .object({
      data: z
        .string()
        .max(900000)
        .regex(/^[A-Za-z0-9+/]+=*$/)
    })
    .strict()
    .parse(input);
  const bytes = await (async () => {
    try {
      const img = sharp(Buffer.from(data, "base64"), { limitInputPixels: 12_000_000 });
      const meta = await img.metadata();
      if (
        !["png", "jpeg", "webp"].includes(meta.format) ||
        meta.width < 24 ||
        meta.height < 24 ||
        (meta.pages ?? 1) > 1
      )
        throw Error();
      return await img
        .rotate()
        .resize(1920, 1440, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 85 })
        .toBuffer();
    } catch {
      throw new ApiError("VALIDATION_ERROR", "Usá una imagen PNG, JPEG o WebP de al menos 24 px y hasta 12 MP.");
    }
  })();
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true } });
  await tx.$executeRaw`DELETE FROM site_assets a WHERE a.tenant_id=${tenantId}::uuid AND created_at<now()-interval '48 hours'
    AND NOT EXISTS(SELECT FROM site_revisions r WHERE r.tenant_id=a.tenant_id AND strpos(r.config::text,a.id::text)>0)`;
  const [row] = await tx.$queryRaw<
    { id: string }[]
  >`INSERT INTO site_assets(tenant_id,bytes) VALUES(${tenantId}::uuid,${bytes}) RETURNING id`;
  return { url: base(tenant.slug) + row!.id };
}
export async function assetBytes(tx: Tx, tenantId: string, id: string) {
  const [row] = await tx.$queryRaw<
    { bytes: Uint8Array }[]
  >`SELECT bytes FROM site_assets WHERE tenant_id=${tenantId}::uuid AND id=${id}::uuid`;
  if (!row) throw new ApiError("NOT_FOUND", "No se encontró la imagen.");
  return Buffer.from(row.bytes);
}
export function mediaUrls(site: {
  logo_url: string | null;
  logo_claro_url: string | null;
  favicon_url: string | null;
  imagen_portada_url: string | null;
  inicio: { clave: string; imagen_url?: string; imagen_movil_url?: string }[];
}) {
  return [
    site.logo_url,
    site.logo_claro_url,
    site.favicon_url,
    site.imagen_portada_url,
    ...site.inicio.flatMap((s) => [s.imagen_url, s.imagen_movil_url])
  ];
}
