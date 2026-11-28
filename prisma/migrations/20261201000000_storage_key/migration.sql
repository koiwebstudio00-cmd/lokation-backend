-- Migración consolidada para el pase a main. Contiene, en este orden:
--   20261126020000_storage_key

BEGIN;

-- ── 20261126020000_storage_key ──
-- Las imágenes ya no se guardan en Cloudflare R2 sino en el disco del VPS.
-- Se renombra la clave del archivo para que el nombre no dependa del proveedor.
-- Los valores no cambian: siguen siendo rutas relativas a LOCAL_STORAGE_DIR.
ALTER TABLE property_images RENAME COLUMN r2_key TO storage_key;
ALTER TABLE property_images RENAME CONSTRAINT property_images_r2_key_key TO property_images_storage_key_key;
ALTER TABLE feedback_adjuntos RENAME COLUMN r2_key TO storage_key;
ALTER TABLE feedback_adjuntos RENAME CONSTRAINT feedback_adjuntos_r2_key_key TO feedback_adjuntos_storage_key_key;

COMMIT;
