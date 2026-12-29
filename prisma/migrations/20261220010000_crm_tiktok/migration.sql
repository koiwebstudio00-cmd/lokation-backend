-- Canal de origen e historial. La conexión de cuentas y el despacho conservan su lista de canales.
ALTER TYPE "lead_canal" ADD VALUE IF NOT EXISTS 'tiktok';
ALTER TYPE "conversacion_canal" ADD VALUE IF NOT EXISTS 'tiktok';
