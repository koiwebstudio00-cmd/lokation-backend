import { z } from "zod";
import { ApiError } from "../../lib/errors.js";
import type { Tx } from "../../lib/prisma.js";
import type { AccessClaims } from "../../lib/tokens.js";
import { normalizeCuit } from "./fic.js";

export const newPerson = z.object({
  nombre: z.string().trim().min(1).max(200),
  dni: z.string().trim().max(30).optional(),
  cuit: z.string().trim().max(16).optional(),
  email: z.string().email().or(z.literal("")).optional(),
  telefono: z.string().trim().max(50).optional(),
});
export const payerSchema = z.union([
  z.literal("inquilino"),
  z.object({ person_id: z.string().uuid() }),
  z.object({
    nueva: newPerson.extend({ cuit: z.string().min(11) }),
    relacion: z.enum(["familiar", "empresa", "garante", "otra"]),
  }),
]);
export async function createPerson(
  tx: Tx,
  auth: AccessClaims,
  input: z.infer<typeof newPerson>,
  role: "inquilino" | "contacto" | "propietario" | "garante",
) {
  const cuit = normalizeCuit(input.cuit || null);
  const person = await tx.rentalPerson.create({
    data: {
      tenantId: auth.tenantId!,
      createdById: auth.userId,
      nombre: input.nombre,
      email: input.email || null,
      telefono: input.telefono || null,
      roles: [role],
    },
  });
  await tx.$executeRaw`INSERT INTO fic_profiles(person_id,tenant_id,dni,cuit) VALUES(${person.id}::uuid,${auth.tenantId}::uuid,${input.dni ?? null},${cuit})`;
  return person.id;
}
export async function setPayer(
  tx: Tx,
  auth: AccessClaims,
  id: string,
  input: z.infer<typeof payerSchema>,
) {
  let person: string | null = null,
    relation: string | null = null;
  if (input !== "inquilino") {
    if ("nueva" in input) {
      person = await createPerson(tx, auth, input.nueva, "contacto");
      relation = input.relacion;
    } else person = input.person_id;
    const [row] = await tx.$queryRaw<
      { cuit: string | null }[]
    >`SELECT f.cuit FROM fic_profiles f JOIN rental_people p ON p.id=f.person_id WHERE p.id=${person}::uuid AND (${auth.rol}='admin' OR p.created_by_id=${auth.userId}::uuid)`;
    if (!normalizeCuit(row?.cuit ?? null))
      throw new ApiError(
        "VALIDATION_ERROR",
        "El pagador necesita CUIT/CUIL válido.",
      );
  }
  await tx.$executeRaw`SELECT rental_change_payer(${id}::uuid,${person}::uuid,${relation})`;
}
