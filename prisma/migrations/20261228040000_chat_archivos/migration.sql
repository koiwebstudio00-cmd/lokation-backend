-- Copia privada de los audios, imágenes, archivos y videos que llegan por el chat.
-- El archivo vive en el disco del servidor; acá queda a qué mensaje pertenece.
CREATE TABLE conversation_files (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id bigint NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  orden smallint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('imagen', 'audio', 'video', 'documento')),
  mime text NOT NULL,
  size integer NOT NULL CHECK (size > 0),
  name text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, orden)
);
ALTER TABLE conversation_files ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON conversation_files FROM PUBLIC, app_rt;
GRANT SELECT, INSERT ON conversation_files TO app_rt;
-- Quien puede leer el mensaje puede abrir su archivo: se hereda la visibilidad del chat.
CREATE POLICY conversation_files_ver ON conversation_files FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND EXISTS (SELECT FROM conversation_messages m WHERE m.id = message_id));
CREATE POLICY conversation_files_guardar ON conversation_files FOR INSERT WITH CHECK (
  ctx_rol() = 'worker' AND tenant_id = ctx_tenant_id()
  AND EXISTS (SELECT FROM conversation_messages m WHERE m.id = message_id AND m.tenant_id = ctx_tenant_id()
    AND m.conversation_id = conversation_files.conversation_id));
CREATE INDEX conversation_files_chat ON conversation_files (conversation_id);
-- El chat abierto en el panel se actualiza cuando termina de guardarse el archivo.
CREATE TRIGGER bandeja_archivos AFTER INSERT ON conversation_files FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();

-- También completa el texto de los archivos, no solo de audios e imágenes.
CREATE OR REPLACE FUNCTION martina_guardar_lectura(p_mensaje bigint, p_texto text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF ctx_rol() IS DISTINCT FROM 'worker' OR ctx_tenant_id() IS NULL OR length(trim(coalesce(p_texto, ''))) NOT BETWEEN 1 AND 10000 THEN
    RETURN false;
  END IF;
  UPDATE conversation_messages
     SET contenido = trim(p_texto), meta = coalesce(meta, '{}'::jsonb) || '{"adjunto_leido": true}'::jsonb
   WHERE id = p_mensaje AND tenant_id = ctx_tenant_id() AND rol = 'lead' AND tipo IN ('audio', 'imagen', 'documento')
     AND NOT coalesce(meta, '{}'::jsonb) ? 'adjunto_leido';
  RETURN FOUND;
END $$;
