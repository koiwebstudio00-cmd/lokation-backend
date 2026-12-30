import express, { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { ApiError } from "../../lib/errors.js";
import { exigirEspacio } from "../../lib/espacio.js";
import {
  detectPrivateFile,
  newDocumentKey,
  savePrivateFile,
  deleteRentalPdf,
  readRentalPdf,
} from "../../lib/rental-documents-storage.js";

export const ficRoutes = Router();
ficRoutes.use(
  "/fichas",
  requireAuth,
  requireRole("admin", "agente"),
  (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  },
);
const uuid = z.string().uuid();
const optionalText = z
  .string()
  .trim()
  .max(160)
  .nullish()
  .transform((v) => v || null);
const notFound = () =>
  new ApiError("NOT_FOUND", "La ficha o el vínculo no están disponibles.");
const invalid = (message: string) => new ApiError("VALIDATION_ERROR", message);
const profileSchema = z
  .object({
    dni: optionalText,
    cuit: optionalText,
    whatsapp: optionalText,
    same_phone: z.boolean(),
    modalidad: z.enum(["transferencia", "efectivo"]).nullable(),
    entidad: optionalText,
    titular: optionalText,
    cuenta: optionalText,
  })
  .strict();
export function normalizeCuit(value: string | null) {
  if (!value) return null;
  const digits = value.replaceAll("-", "");
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const check =
    11 - (weights.reduce((sum, w, i) => sum + w * Number(digits[i]), 0) % 11);
  if (
    !/^(?:\d{11}|\d{2}-\d{8}-\d)$/.test(value) ||
    /^(\d)\1+$/.test(digits) ||
    (check === 11 ? 0 : check) !== Number(digits[10])
  ) {
    throw invalid(
      "CUIT/CUIL inválido. Revisá los 11 dígitos y el dígito verificador.",
    );
  }
  return digits;
}
async function requirePerson(tx: Tx, id: string) {
  const person = await tx.rentalPerson.findUnique({
    where: { id },
    select: { telefono: true },
  });
  if (!person) throw notFound();
  return person;
}
async function contractScope(tx: Tx) {
  await tx.$executeRaw`SELECT set_config('app.fic_contracts','on',true)`;
}
async function requireContract(tx: Tx, id: string) {
  await contractScope(tx);
  if (
    !(await tx.rentalContract.findUnique({
      where: { id },
      select: { id: true },
    }))
  )
    throw notFound();
}
const personPath = "/fichas/clientes/:id";
ficRoutes.get(personPath, async (req, res) => {
  const id = uuid.parse(req.params.id);
  const detail = await runWithContext(req.auth!, async (tx) => {
    await requirePerson(tx, id);
    await contractScope(tx);
    if(req.auth!.rol==='agente') await tx.$executeRaw`SELECT set_config('app.rental_management','on',true)`;
    const [profiles, relations, documents, contracts] = await Promise.all([
      tx.$queryRaw<
        unknown[]
      >`SELECT dni,cuit,whatsapp,same_phone,modalidad,entidad,titular,cuenta FROM fic_profiles WHERE person_id=${id}::uuid`,
      tx.$queryRaw`SELECT r.id,r.caracter,p.titulo FROM fic_relations r JOIN properties p ON p.id=r.property_id WHERE r.person_id=${id}::uuid ORDER BY p.titulo,r.caracter`,
      tx.$queryRaw`SELECT id,tipo,nombre,relation_id FROM fic_documents WHERE person_id=${id}::uuid ORDER BY created_at,id`,
      tx.$queryRaw`SELECT c.id,p.titulo,c.currency,c.start_date,c.end_date,c.status,
        CASE WHEN c.tenant_person_id=${id}::uuid THEN (SELECT coalesce(sum(balance),0)::text FROM rental_charge_balances b WHERE b.contract_id=c.id) END AS saldo,
        CASE WHEN c.owner_person_id=${id}::uuid THEN (SELECT coalesce(sum(net),0)::text FROM rental_settlements s WHERE s.contract_id=c.id AND s.status='pagada') END AS pagado,
        EXISTS(SELECT FROM rental_guarantors g WHERE g.contract_id=c.id AND g.person_id=${id}::uuid) AS garante,c.owner_person_id=${id}::uuid AS propietario,c.tenant_person_id=${id}::uuid AS inquilino,
        EXISTS(SELECT FROM fic_payers f WHERE f.contract_id=c.id AND f.person_id=${id}::uuid AND ended_at IS NULL) AS pagador
        FROM rental_contracts c JOIN properties p ON p.id=c.property_id WHERE ${id}::uuid IN (c.owner_person_id,c.tenant_person_id)
        OR EXISTS(SELECT FROM rental_guarantors g WHERE g.contract_id=c.id AND g.person_id=${id}::uuid)
        OR EXISTS(SELECT FROM fic_payers f WHERE f.contract_id=c.id AND f.person_id=${id}::uuid AND ended_at IS NULL) ORDER BY c.start_date DESC,c.id`,
    ]);
    return { profile: profiles[0] ?? null, relations, documents, contracts };
  });
  res.json(detail);
});
ficRoutes.put(personPath, async (req, res) => {
  const id = uuid.parse(req.params.id),
    auth = req.auth!;
  const p = profileSchema.parse(req.body),
    cuit = normalizeCuit(p.cuit);
  const transfer = p.modalidad === "transferencia";
  if (transfer && !(p.entidad && p.titular && p.cuenta))
    throw invalid(
      "Para transferencia completá entidad, titular e identificador bancario.",
    );
  await runWithContext(auth, async (tx) => {
    const person = await requirePerson(tx, id);
    if (p.same_phone && !person.telefono)
      throw invalid("Completá primero el teléfono de contacto.");
    await tx.$executeRaw`INSERT INTO fic_profiles(person_id,tenant_id,dni,cuit,whatsapp,same_phone,modalidad,entidad,titular,cuenta)
      VALUES(${id}::uuid,${auth.tenantId}::uuid,${p.dni},${cuit},${p.same_phone ? null : p.whatsapp},${p.same_phone},${p.modalidad},${transfer ? p.entidad : null},${transfer ? p.titular : null},${transfer ? p.cuenta : null})
      ON CONFLICT(person_id) DO UPDATE SET dni=excluded.dni,cuit=excluded.cuit,whatsapp=excluded.whatsapp,same_phone=excluded.same_phone,
        modalidad=excluded.modalidad,entidad=excluded.entidad,titular=excluded.titular,cuenta=excluded.cuenta`;
  });
  res.sendStatus(204);
});
ficRoutes.post(personPath + "/inmuebles", async (req, res) => {
  const id = uuid.parse(req.params.id),
    auth = req.auth!;
  const { inmueble, caracter } = z
    .object({
      inmueble: uuid,
      caracter: z.enum(["titular", "condómino", "apoderado", "heredero"]),
    })
    .parse(req.body);
  await runWithContext(auth, async (tx) => {
    await requirePerson(tx, id);
    if (
      !(await tx.property.findFirst({
        where: {
          id: inmueble,
          managed: true,
          ...(auth.rol === "agente" ? { userId: auth.userId } : {}),
        },
        select: { id: true },
      }))
    )
      throw notFound();
    await tx.$executeRaw`INSERT INTO fic_relations(tenant_id,person_id,property_id,caracter) VALUES(${auth.tenantId}::uuid,${id}::uuid,${inmueble}::uuid,${caracter}) ON CONFLICT DO NOTHING`;
  });
  res.sendStatus(204);
});
ficRoutes.post(
  personPath + "/documentos",
  express.raw({ type: "application/octet-stream", limit: "4mb" }),
  async (req, res) => {
    const id = uuid.parse(req.params.id),
      auth = req.auth!;
    const { nombre, tipo, relacion } = z
      .object({
        nombre: z.string().trim().min(1).max(160),
        tipo: z.enum(["identidad", "legitimación", "ingresos"]),
        relacion: uuid.optional(),
      })
      .parse(req.query);
    if (!Buffer.isBuffer(req.body))
      throw invalid("Seleccioná un PDF o una imagen.");
    const file = detectPrivateFile(req.body);
    const key = newDocumentKey(auth.tenantId!, id).replace(
      /\.pdf$/,
      "." + file.extension,
    );
    async function authorize(tx: Tx) {
      await requirePerson(tx, id);
      if (
        relacion &&
        !(
          await tx.$queryRaw<
            unknown[]
          >`SELECT id FROM fic_relations WHERE id=${relacion}::uuid AND person_id=${id}::uuid`
        ).length
      )
        throw notFound();
    }
    await runWithContext(auth, authorize);
    await exigirEspacio(auth.tenantId!, (req.body as Buffer).length);
    await savePrivateFile(key, req.body);
    try {
      await runWithContext(auth, async (tx) => {
        await authorize(tx);
        await tx.$executeRaw`INSERT INTO fic_documents(tenant_id,person_id,relation_id,nombre,tipo,storage_key,mime)
        VALUES(${auth.tenantId}::uuid,${id}::uuid,${relacion ?? null}::uuid,${nombre},${tipo},${key},${file.mime})`;
      });
    } catch (e) {
      await deleteRentalPdf(key);
      throw e;
    }
    res.sendStatus(201);
  },
);
ficRoutes.get(personPath + "/documentos/:documento", async (req, res) => {
  const id = uuid.parse(req.params.id),
    doc = uuid.parse(req.params.documento);
  const [row] = await runWithContext(
    req.auth!,
    (tx) =>
      tx.$queryRaw<
        { storage_key: string; mime: string; nombre: string }[]
      >`SELECT storage_key,mime,nombre FROM fic_documents WHERE person_id=${id}::uuid AND id=${doc}::uuid`,
  );
  if (!row) throw notFound();
  res
    .attachment(row.nombre)
    .type(row.mime)
    .send(await readRentalPdf(row.storage_key));
});
ficRoutes.get("/fichas/contratos", async (req, res) => {
  const q = z
    .string()
    .max(160)
    .parse(req.query.q ?? "");
  const rows = await runWithContext(req.auth!, async (tx) => {
    await contractScope(tx);
    const page = z.coerce
      .number()
      .int()
      .min(1)
      .max(100000)
      .parse(req.query.page ?? 1);
    return tx.rentalContract.findMany({
      where: { OR: [{property:{titulo:{contains:q,mode:"insensitive"}}},{tenantPerson:{nombre:{contains:q,mode:"insensitive"}}}] },
      select: {
        id: true,
        startDate: true,
        property: { select: { titulo: true } },
      },
      orderBy: [{ startDate: "desc" }, { id: "asc" }],
      skip: (page - 1) * 20,
      take: 21,
    });
  });
  res.json({ data: rows.slice(0, 20), more: rows.length > 20 });
});
const payerPath = "/fichas/contratos/:id/pagadores";
ficRoutes.get(payerPath, async (req, res) => {
  const id = uuid.parse(req.params.id);
  const data = await runWithContext(req.auth!, async (tx) => {
    await requireContract(tx, id);
    if(req.auth!.rol==="agente")await tx.$executeRaw`SELECT set_config('app.rental_management','on',true)`;
    return tx.$queryRaw`SELECT * FROM rental_contract_payers(${id}::uuid) ORDER BY created_at DESC,id`;
  });
  res.json({ data });
});
ficRoutes.post(payerPath, async (req, res) => {
  const id = uuid.parse(req.params.id),
    person = uuid.parse(req.body.persona),
    auth = req.auth!;
  await runWithContext(auth, async (tx) => {
    await requireContract(tx, id);
    await requirePerson(tx, person);
    const [profile] = await tx.$queryRaw<
      { cuit: string | null }[]
    >`SELECT cuit FROM fic_profiles WHERE person_id=${person}::uuid FOR SHARE`;
    if (!normalizeCuit(profile?.cuit ?? null))
      throw invalid("Completá el CUIT/CUIL del pagador antes de vincularlo.");
    await tx.$executeRaw`SELECT rental_change_payer(${id}::uuid,${person}::uuid,NULL)`;
  });
  res.sendStatus(204);
});
ficRoutes.post(payerPath + "/:vinculo/finalizar", async (req, res) => {
  const id = uuid.parse(req.params.id),
    link = uuid.parse(req.params.vinculo),
    auth = req.auth!;
  const reason = z.string().trim().min(1).max(500).parse(req.body.motivo);
  await runWithContext(auth, async (tx) => {
    await requireContract(tx, id);
    const updated =
      await tx.$executeRaw`UPDATE fic_payers SET ended_at=now(),ended_by=${auth.userId}::uuid,motivo=${reason} WHERE contract_id=${id}::uuid AND id=${link}::uuid AND ended_at IS NULL`;
    if (!updated) throw notFound();
  });
  res.sendStatus(204);
});
