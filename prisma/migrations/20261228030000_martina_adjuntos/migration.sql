-- Texto de un audio o una imagen que mandó el lead. El historial sigue siendo de
-- solo lectura para la aplicación: esta función completa una única vez el mensaje
-- que entró como adjunto, y solo desde el proceso que atiende la cola del canal.
CREATE FUNCTION martina_guardar_lectura(p_mensaje bigint, p_texto text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF ctx_rol() IS DISTINCT FROM 'worker' OR ctx_tenant_id() IS NULL OR length(trim(coalesce(p_texto, ''))) NOT BETWEEN 1 AND 10000 THEN
    RETURN false;
  END IF;
  UPDATE conversation_messages
     SET contenido = trim(p_texto), meta = coalesce(meta, '{}'::jsonb) || '{"adjunto_leido": true}'::jsonb
   WHERE id = p_mensaje AND tenant_id = ctx_tenant_id() AND rol = 'lead' AND tipo IN ('audio', 'imagen')
     AND NOT coalesce(meta, '{}'::jsonb) ? 'adjunto_leido';
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION martina_guardar_lectura(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION martina_guardar_lectura(bigint, text) TO app_rt;
