// Corre antes de cada archivo de test (vitest setupFiles).
// La app se conecta a la BD de test como app_rt (para que RLS aplique de verdad).
import "dotenv/config";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.env.DATABASE_URL_TEST) {
  const url = new URL(process.env.DATABASE_URL_TEST);
  url.username = "app_rt";
  url.password = "app_rt_dev";
  process.env.DATABASE_URL = url.toString();
  process.env.BANDEJA_LISTEN_URL = process.env.DATABASE_URL;
}
process.env.NODE_ENV = "test";
// La verificación en dos pasos obligatoria se prueba en soporte.test.ts.
process.env.EXIGIR_2FA = "false";
// Fijo y conocido para los tests de firma del webhook de Zernio — no depende
// de si el .env local tiene (o no) un secret real configurado.
process.env.ZERNIO_WEBHOOK_SECRET = "test-zernio-secret";
process.env.ZERNIO_API_KEY = "test-zernio-api-key";
// config.ts lee process.env una sola vez al importarse: el puerto tiene que
// estar fijado antes. zernio-channels.test.ts levanta ahí un agent-ia simulado.
process.env.AGENT_SERVICE_URL = "http://127.0.0.1:34600";
process.env.AGENT_SERVICE_SECRET = "test-agent-service-secret-32-characters-long";
// Avisos push: claves de juguete para que el alta de dispositivos no rebote por
// "push no configurado". Los tests nunca mandan push de verdad: el worker
// recibe un `enviar` falso.
process.env.VAPID_PUBLIC_KEY = "BTestPublicKeyNoSeUsaParaEnviar";
process.env.VAPID_PRIVATE_KEY = "test-private-key";

// Los tests nunca envían correos reales aun si el .env tiene credenciales.
process.env.RESEND_API_KEY = "";
process.env.SMTP_HOST = "";

// Archivos subidos durante los tests: carpeta temporal, nunca ./storage.
process.env.LOCAL_STORAGE_DIR = mkdtempSync(join(tmpdir(), "cubiko-test-storage-"));
process.env.LOCAL_STORAGE_URL = "http://localhost:3001/media";
