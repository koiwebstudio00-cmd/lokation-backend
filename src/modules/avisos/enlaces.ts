import { config } from "../../config.js";

/** Los avisos guardan la ruta. La app depende de quién lo recibe: el panel o, sin inmobiliaria, superadmin. */
export const enlaceDe = (tenantId: string | null, ruta: string | null) => (tenantId ? config.FRONT_URL : config.SUPER_ADMIN_URL).replace(/\/+$/, "") + (ruta ?? "/");
