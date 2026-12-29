import type { Prisma } from "@prisma/client";

export const privacySelect = { webLocation: true, webRef: true, webBranch: true } as const;
export function byPublicSlug(slug: string, fallback: string): Prisma.PropertyWhereInput {
  const restricted = /^ref-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(slug);
  const policies = restricted ? ["oculta", "aproximada"] : ["exacta"];
  return {
    ...(restricted ? { webRef: slug.slice(4) } : { slug }),
    OR: [{ webLocation: { in: policies } }, ...(policies.includes(fallback) ? [{ webLocation: null }] : [])]
  };
}

// En modo restringido no reutilizar textos, enlaces, imágenes ni slug derivados de la dirección.
export function redact<T extends { webLocation: string | null; webRef: string; tipo: string; slug: string }>(
  p: T,
  fallback: string
) {
  const { webLocation, webRef, ...fields } = p;
  const policy = webLocation ?? fallback;
  if (policy !== "exacta") {
    const name = p.tipo.replaceAll("_", " ");
    Object.assign(fields, {
      slug: "ref-" + webRef,
      titulo: name.charAt(0).toUpperCase() + name.slice(1),
      ...(policy === "oculta" ? { zona: null, ciudad: null } : {})
    });
    for (const key of [
      "direccion",
      "lat",
      "lng",
      "linkMaps",
      "puntoReferencia",
      "descripcion",
      "expensas",
      "requisitos",
      "webRequirements",
      "plazoOtro",
      "ajusteOtro",
      "indiceOtro",
      "medidasLote",
      "depositoDetalle",
      "images",
      "comodidades",
      "servicios",
      "ambientesLista"
    ]) {
      if (key in fields) Reflect.set(fields, key, Array.isArray(Reflect.get(fields, key)) ? [] : null);
    }
  }
  return { ...fields, ubicacion: policy };
}

export function locationPoint(policy: string, center: string | null, lat: unknown, lng: unknown) {
  if (policy === "oculta") return null;
  const [x, y] = policy === "aproximada" ? (center ?? "").split(",") : [lat, lng];
  if (x == null || y == null || !(Math.abs(Number(x)) <= 90 && Math.abs(Number(y)) <= 180)) return null;
  if (
    policy === "aproximada" &&
    lat != null &&
    lng != null &&
    Number(x) === Number(lat) &&
    Number(y) === Number(lng)
  )
    return null;
  return [Number(x), Number(y)];
}
