// Copia de los datos de una inmobiliaria: una planilla por tema, en un .zip.
// Se arma con los permisos del administrador que la pidió, así que las políticas
// de la base la limitan a su inmobiliaria.
import { Prisma } from "@prisma/client";
import { strToU8, zipSync } from "fflate";
import { csv } from "../../lib/csv.js";
import { runWithContext } from "../../lib/prisma.js";

const dia = (c: string) => `to_char(${c}, 'DD/MM/YYYY')`;
const momento = (c: string) => `to_char(${c} AT TIME ZONE 'America/Argentina/Tucuman', 'DD/MM/YYYY HH24:MI')`;
const numero = (c: string) => `replace(${c}::text, '.', ',')`;
/** `en_contacto` se lee "En contacto". */
const opcion = (c: string) => `upper(left(${c}::text, 1)) || replace(substr(${c}::text, 2), '_', ' ')`;
/** Con un espacio: Excel toma un número largo como cifra y lo redondea. */
const telefono = (c: string) => `regexp_replace(ltrim(${c}, '+'), '^(\\d+)(\\d{4})$', '\\1 \\2')`;

const PLANILLAS: Record<string, string> = {
  propiedades: `SELECT p.titulo AS "Título", ${opcion("p.operacion")} AS "Operación", ${opcion("p.tipo")} AS "Tipo", ${opcion("p.estado")} AS "Estado",
      p.moneda AS "Moneda", ${numero("p.precio")} AS "Precio", p.moneda_alquiler AS "Moneda del alquiler", ${numero("p.precio_alquiler")} AS "Precio del alquiler", p.expensas AS "Expensas",
      p.direccion AS "Dirección", p.zona AS "Zona", p.ciudad AS "Ciudad", p.ambientes AS "Ambientes", p.dormitorios AS "Dormitorios", p.banios AS "Baños",
      ${numero("p.sup_cubierta")} AS "Superficie cubierta", ${numero("p.sup_total")} AS "Superficie total", p.descripcion AS "Descripción", p.requisitos AS "Requisitos", p.notas AS "Notas",
      ${opcion("i.llaves")} AS "Llaves", i.visitas AS "Visitas", i.garantia_detalle AS "Garantía", u.nombre AS "Responsable", ${momento("p.created_at")} AS "Cargada"
    FROM properties p LEFT JOIN property_datos_internos i ON i.property_id = p.id LEFT JOIN users u ON u.id = p.user_id ORDER BY p.created_at`,
  personas: `SELECT p.nombre AS "Nombre", ${opcion("array_to_string(p.roles, ', ')")} AS "Roles", f.dni AS "DNI", f.cuit AS "CUIT", ${telefono("p.telefono")} AS "Teléfono", p.email AS "Email",
      ${momento("p.created_at")} AS "Cargada"
    FROM rental_people p LEFT JOIN fic_profiles f ON f.person_id = p.id WHERE p.deleted_at IS NULL ORDER BY p.nombre`,
  consultas: `SELECT ${momento("l.created_at")} AS "Fecha", l.nombre AS "Nombre", ${telefono("l.telefono")} AS "Teléfono", l.email AS "Email", ${opcion("l.canal")} AS "Canal", ${opcion("l.etapa")} AS "Etapa",
      ${opcion("l.clasificacion")} AS "Clasificación", u.nombre AS "Responsable", p.titulo AS "Propiedad", l.mensaje AS "Mensaje",
      (SELECT string_agg(n.nota, E'\\n' ORDER BY n.created_at) FROM lead_notes n WHERE n.lead_id = l.id) AS "Notas"
    FROM leads l LEFT JOIN users u ON u.id = l.assigned_to LEFT JOIN properties p ON p.id = l.property_id ORDER BY l.created_at`,
  mensajes: `SELECT ${momento("m.created_at")} AS "Fecha", l.nombre AS "Consulta", ${opcion("c.canal")} AS "Canal",
      CASE m.rol WHEN 'lead' THEN l.nombre WHEN 'agente_ia' THEN 'Martina' WHEN 'vendedor' THEN coalesce(u.nombre, 'Equipo') ELSE 'Sistema' END AS "Escribió", m.contenido AS "Mensaje"
    FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id JOIN leads l ON l.id = c.lead_id LEFT JOIN users u ON u.id = m.autor_panel_id ORDER BY c.id, m.id`,
  contratos: `SELECT p.titulo AS "Propiedad", p.direccion AS "Dirección", t.nombre AS "Inquilino", o.nombre AS "Propietario",
      (SELECT string_agg(g.nombre, ', ' ORDER BY g.nombre) FROM rental_guarantors x JOIN rental_people g ON g.id = x.person_id WHERE x.contract_id = c.id) AS "Garantes",
      ${opcion("c.status")} AS "Estado", ${dia("c.start_date")} AS "Inicio", ${dia("c.end_date")} AS "Fin", ${dia("c.termination_date")} AS "Rescisión", c.currency AS "Moneda", ${numero("c.monthly_rent")} AS "Alquiler inicial",
      c.due_day AS "Día de vencimiento"
    FROM rental_contracts c JOIN properties p ON p.id = c.property_id LEFT JOIN rental_people t ON t.id = c.tenant_person_id LEFT JOIN rental_people o ON o.id = c.owner_person_id
    WHERE c.deleted_at IS NULL ORDER BY c.start_date`,
  cargos: `SELECT p.titulo AS "Propiedad", t.nombre AS "Inquilino", to_char(b.period, 'MM/YYYY') AS "Período", ${opcion("b.concept")} AS "Concepto", ${dia("b.due_date")} AS "Vencimiento",
      b.currency AS "Moneda", ${numero("b.amount")} AS "Importe", ${numero("b.paid")} AS "Pagado", ${numero("b.balance")} AS "Saldo"
    FROM rental_charge_balances b JOIN rental_contracts c ON c.id = b.contract_id JOIN properties p ON p.id = c.property_id LEFT JOIN rental_people t ON t.id = c.tenant_person_id
    WHERE c.deleted_at IS NULL ORDER BY b.due_date`,
  pagos: `SELECT ${dia("b.paid_at")} AS "Fecha", p.titulo AS "Propiedad", t.nombre AS "Inquilino", y.nombre AS "Pagó", ${opcion("b.method")} AS "Medio", b.currency AS "Moneda", ${numero("b.amount")} AS "Importe",
      b.reference AS "Referencia", b.note AS "Nota", CASE WHEN b.voided_at IS NULL THEN 'Registrado' ELSE 'Revertido' END AS "Estado"
    FROM rental_payment_batches b JOIN rental_contracts c ON c.id = b.contract_id JOIN properties p ON p.id = c.property_id
    LEFT JOIN rental_people t ON t.id = c.tenant_person_id LEFT JOIN rental_people y ON y.id = b.payer_person_id ORDER BY b.paid_at`,
  tareas: `SELECT k.title AS "Tarea", k.description AS "Detalle", CASE k.priority WHEN 'normal' THEN 'Media' ELSE ${opcion("k.priority")} END AS "Prioridad", ${opcion("k.status")} AS "Estado",
      ${dia("k.due_date")} AS "Para cuándo", p.titulo AS "Propiedad", u.nombre AS "Responsable", k.shared_name AS "Pasada a", ${momento("k.created_at")} AS "Creada"
    FROM team_tasks k LEFT JOIN properties p ON p.id = k.property_id LEFT JOIN users u ON u.id = k.assigned_to_id ORDER BY k.created_at`
};

export function copiaDeDatos(tenantId: string, userId: string) {
  return runWithContext({ tenantId, userId, rol: "admin" }, async (tx) => {
    const { slug } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true } });
    const archivos: Record<string, Uint8Array> = {};
    for (const [nombre, consulta] of Object.entries(PLANILLAS)) {
      const filas = await tx.$queryRaw<Record<string, unknown>[]>(Prisma.raw(consulta));
      if (filas.length) archivos[`${nombre}.csv`] = strToU8(csv(Object.keys(filas[0]!), filas.map((fila) => Object.values(fila))));
    }
    return { nombre: `datos-${slug}.zip`, contenido: Buffer.from(zipSync(archivos)) };
  }, { timeout: 60_000, isolationLevel: "RepeatableRead" });
}
