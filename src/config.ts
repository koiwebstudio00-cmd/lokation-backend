import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1),
  // Ningún superadministrador usa la plataforma sin verificación en dos pasos. Se apaga solo en las pruebas.
  EXIGIR_2FA: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  SUPER_ADMIN_URL: z.string().url().default("http://localhost:3003"),
  GOOGLE_CLIENT_ID: z.string().optional(),
  SECURITY_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
  JWT_SECRET: z.string().default(""),
  COOKIE_SECURE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  // Orígenes del navegador autorizados, separados por coma. Vacío = reflejar
  // cualquiera, que solo es aceptable en desarrollo (ver el guard de abajo).
  CORS_ORIGIN: z.string().default(""),
  // 'none' es obligatorio si el panel vive en otro sitio que la API (por
  // ejemplo panel en vercel.app y API en tu dominio): con 'lax' el navegador
  // directamente no manda la cookie de sesión y el login no funciona.
  // 'none' exige COOKIE_SECURE=true, si no el navegador la descarta.
  COOKIE_SAMESITE: z.enum(["lax", "none", "strict"]).default("lax"),
  // Para compartir la cookie entre subdominios del dominio de Cubiko.
  // Vacío = solo el host que la emitió. Dejarla vacía si las webs usan subdominios del
  // mismo dominio: con valor, la sesión del panel también viajaría a esas webs.
  COOKIE_DOMAIN: z.string().optional(),
  // URL del panel: los links de los emails (invitación/reset) apuntan ahí.
  // El panel corre en 3000 y la API en 3001, así que el default NO es PORT.
  BANDEJA_LISTEN_URL: z.string().min(1).optional(),
  BANDEJA_PUBLIC_URL: z.string().url().optional(),
  FRONT_URL: z.string().default("http://localhost:3005"),
  // Resend tiene prioridad sobre SMTP. Sin proveedor, desarrollo omite envíos.
  RESEND_API_KEY: z.string().optional(),
  // Para saber si cada correo llegó y se abrió. Sin esto queda en "enviado".
  RESEND_WEBHOOK_SECRET: z.string().optional(),
  // Dokploy avisa cada respaldo de la base a /webhooks/respaldo con este valor en Authorization: Bearer.
  BACKUP_WEBHOOK_SECRET: z.string().min(16).optional().or(z.literal("").transform(() => undefined)),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().default("Plataforma <no-reply@localhost>"),
  // Archivos en el disco persistente del VPS: imágenes públicas servidas en
  // /media y documentos privados en LOCAL_STORAGE_DIR/private.
  LOCAL_STORAGE_DIR: z.string().default("./storage"),
  LOCAL_STORAGE_URL: z.string().url().default("http://localhost:3001/media").transform((value) => value.replace(/\/$/, "")),
  // Borradores de fichas: credencial exclusiva del servidor, nunca del panel.
  // Avisos push al celular (PWA). Generar una sola vez por ambiente con
  // `npx web-push generate-vapid-keys`. La pública se le pasa al panel por
  // GET /v1/push; la privada nunca sale del backend. Sin claves, el push no se
  // envía (en desarrollo se loggea).
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default("mailto:no-reply@localhost"),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_PROPERTY_MODEL: z.string().default("gpt-5.4-mini"),
  // ── Agente de IA ───────────────────────────────────────────────────────────
  // Minutos HÁBILES que espera un handoff antes de reasignarse. La toma puede
  // registrarse desde el panel o desde un message.sent originado en WhatsApp
  // Business App. El margen de 60 min contempla contactos externos que el
  // backend no puede observar (por ejemplo, una llamada telefónica).
  HANDOFF_TIMEOUT_MIN: z.coerce.number().default(60),
  // Horario de atención (hora local). Fuera de esa ventana el reloj del
  // timeout se pausa: si no, los leads de la noche rebotarían por todo el
  // equipo antes de que alguien abra el celular.
  LABORAL_DESDE: z.coerce.number().min(0).max(23).default(9),
  LABORAL_HASTA: z.coerce.number().min(1).max(24).default(19),
  /** Días laborables, formato cron (0 = domingo). Default: lunes a viernes. */
  LABORAL_DIAS: z.string().default("1,2,3,4,5"),
  // Tucumán no tiene horario de verano: alcanza un offset fijo.
  TZ_OFFSET_HORAS: z.coerce.number().default(-3),
  // Web de las inmobiliarias. `https://*.dominio` da un subdominio a cada una; sin asterisco van en /s/<slug>.
  // La misma dirección va en PUBLIC_SITE_URL de web-publica, el panel y superadmin.
  WEB_PUBLICA_URL:z.string().url().default("http://localhost:3002"),
  // Fallback del link público que el agente le manda al lead, cuando el tenant
  // no tiene `config_sitio.url_publica` cargado.
  SITIO_PUBLICO_URL: z.string().default(""),
  // Servicio de Martina (agent-ia). El secreto firma credenciales breves usadas
  // solo por endpoints agent:*. Qué inmobiliarias la tienen se elige en superadmin.
  AGENT_SERVICE_URL: z.string().url().optional(),
  AGENT_SERVICE_SECRET: z.string().optional(),
  // ── Zernio (canales de mensajería) ──────────────────────────────────────────
  // Una sola key para el team de Zernio de Cubiko; nunca se expone al panel.
  ZERNIO_API_KEY: z.string().optional(),
  // Verifica X-Zernio-Signature en /webhooks/zernio. Sin ella, el endpoint
  // rechaza todo (falla cerrado: mejor no recibir mensajes que aceptarlos sin
  // poder validar el origen).
  ZERNIO_WEBHOOK_SECRET: z.string().optional(),
  // Base para armar el redirect_url del connect flow (URL del panel en cada
  // ambiente). Sin barra final.
  ZERNIO_REDIRECT_BASE_URL: z.string().default("http://localhost:3005"),
  // Ventana de agrupado de ráfagas del worker de Zernio. Zernio manda un
  // webhook por mensaje; se espera este silencio antes de despachar la
  // conversación a agent-ia, para que el lead que escribe entrecortado reciba UNA
  // respuesta y no una por mensaje. Es latencia agregada antes de que Martina
  // arranque: subirlo agrupa mejor y responde más lento.
  ZERNIO_BUFFER_MS: z.coerce.number().default(8000)
});

// Una variable vacía es una sin configurar: docker compose las pasa así.
export const config = envSchema.parse(Object.fromEntries(Object.entries(process.env).filter(([, valor]) => valor !== "")));

if (config.AGENT_SERVICE_URL) {
  // Sin secreto Martina queda sin configurar y superadmin no deja habilitarla.
  if (config.AGENT_SERVICE_SECRET && config.AGENT_SERVICE_SECRET.length < 32) {
    throw new Error("AGENT_SERVICE_SECRET debe tener al menos 32 caracteres.");
  }
  if (config.NODE_ENV === "production" && !config.AGENT_SERVICE_URL.startsWith("https://")) {
    throw new Error("AGENT_SERVICE_URL debe usar HTTPS en producción.");
  }
}

if (config.NODE_ENV === "production") {
  if ((!config.LOCAL_STORAGE_DIR.startsWith("/") || !config.LOCAL_STORAGE_URL.startsWith("https://"))) {
    throw new Error("Almacenamiento local requiere LOCAL_STORAGE_DIR absoluto y LOCAL_STORAGE_URL HTTPS en producción.");
  }
  if (!config.EXIGIR_2FA) throw new Error("EXIGIR_2FA no se puede apagar en producción.");
  if (!config.SUPER_ADMIN_URL.startsWith("https://")) throw new Error("SUPER_ADMIN_URL debe usar HTTPS en producción.");
  if (!config.JWT_SECRET) {
    throw new Error("JWT_SECRET es obligatorio en producción (openssl rand -hex 32).");
  }
  // Sin allowlist, cors({ origin: true }) refleja el Origin de quien pregunte y
  // con credentials:true eso deja que cualquier sitio haga requests
  // autenticados con la cookie del usuario. El CSRF cubre las mutaciones, no
  // las lecturas. Preferimos no arrancar antes que arrancar así.
  if (!config.CORS_ORIGIN) {
    throw new Error(
      "CORS_ORIGIN es obligatorio en producción: lista separada por comas de los orígenes del panel y del sitio."
    );
  }
  if (!config.COOKIE_SECURE) {
    throw new Error("COOKIE_SECURE debe ser 'true' en producción (las cookies viajan por HTTPS).");
  }
  if ((!config.RESEND_API_KEY && !config.SMTP_HOST) || config.EMAIL_FROM.includes("@localhost")) {
    throw new Error("RESEND_API_KEY (o SMTP_HOST) y EMAIL_FROM propio son obligatorios en producción.");
  }
  if (config.BANDEJA_PUBLIC_URL && !config.BANDEJA_PUBLIC_URL.startsWith("https://")) {
    throw new Error("BANDEJA_PUBLIC_URL debe usar HTTPS en producción.");
  }
  if (!config.FRONT_URL.startsWith("https://")) {
    throw new Error("FRONT_URL debe usar HTTPS en producción para los enlaces de acceso.");
  }
}

// El navegador descarta SameSite=None sin Secure: fallaría en silencio y el
// síntoma sería "el login no persiste", que es carísimo de diagnosticar.
if (config.COOKIE_SAMESITE === "none" && !config.COOKIE_SECURE) {
  throw new Error("COOKIE_SAMESITE=none requiere COOKIE_SECURE=true.");
}

/** Orígenes permitidos, ya parseados. Vacío = reflejar (solo dev). */
export const corsOrigins: string[] = config.CORS_ORIGIN.split(",")
  .map((o) => o.trim())
  .filter(Boolean);

// Solo dev/test: secret fijo para no frenar el arranque local.
export const jwtSecret =
  config.JWT_SECRET || "dev-secret-no-usar-en-produccion-0123456789abcdef";
