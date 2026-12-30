// Dos niveles de superadministrador. Soporte atiende a las inmobiliarias; los
// pagos, los planes, las altas, las bajas y el equipo son de nivel completo.
// Acá se cortan las rutas y se quitan los importes; la base tiene la misma regla.
import { ApiError } from "./errors.js";

export type Nivel = "completo" | "soporte";
const ID = "[a-f0-9-]{36}", VER = "GET", CAMBIAR = "GET|POST|PUT|PATCH|DELETE";
/** Lo único que puede usar Soporte. Una ruta nueva queda afuera hasta sumarla. */
const PERMITIDO: [metodos: string, ruta: string][] = [
  [CAMBIAR, "/(?:auth|notifications|push|feedback)(?:/.*)?"], [CAMBIAR, "/users/me"], [CAMBIAR, "/platform/(?:security|avisos|salud)(?:/.*)?"],
  [VER, "/tenants"], [VER, "/platform/(?:inicio|actividad|estadisticas|operators)"], [VER, `/platform/tenants/${ID}`],
  [CAMBIAR, `/platform/tenants/${ID}/(?:cliente|notas|invitaciones|usuarios|soporte)(?:/.*)?`]
];
const permitido = PERMITIDO.map(([metodos, ruta]) => new RegExp(`^(?:${metodos}) ${ruta}$`));
export function exigirNivel(nivel: Nivel | undefined, metodo: string, ruta: string) {
  if (nivel === "soporte" && !permitido.some((p) => p.test(`${metodo} ${ruta}`))) throw new ApiError("FORBIDDEN", "Tu usuario es de Soporte. Esto lo hace un superadministrador completo.");
}
/** Saca el importe de una cuenta. El estado y el vencimiento quedan. */
export const sinImportes = <T extends { precio: number | null; moneda: string | null }>(cuenta: T, nivel?: Nivel): T => nivel === "soporte" ? { ...cuenta, precio: null, moneda: null } : cuenta;
