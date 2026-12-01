-- Avisos de Sugerencias y reportes en la campana (tabla notifications).
-- Koi recibe publicaciones y respuestas nuevas; quien publicó recibe las
-- respuestas de Koi y los cambios de estado que hace Koi. SQL escrito a mano.

-- Community recibe solo los avisos de sus publicaciones. Sus avisos viejos
-- (de cuando era otro rol) siguen ocultos.
DROP POLICY community_notifications_hidden ON notifications;
CREATE POLICY community_notifications_hidden ON notifications AS RESTRICTIVE USING (
  ctx_rol() <> 'community' OR href LIKE '/sugerencias-y-reportes/%'
);
DROP POLICY own_notifications ON notifications;
CREATE POLICY own_notifications ON notifications FOR SELECT USING (
  user_id = ctx_user_id() AND (
    (ctx_rol() IN ('admin', 'agente', 'community') AND tenant_id = ctx_tenant_id())
    OR (ctx_rol() = 'super_admin' AND tenant_id IS NULL))
);
DROP POLICY read_own_notifications ON notifications;
CREATE POLICY read_own_notifications ON notifications FOR UPDATE USING (
  user_id = ctx_user_id() AND (
    (ctx_rol() IN ('admin', 'agente', 'community') AND tenant_id = ctx_tenant_id())
    OR (ctx_rol() = 'super_admin' AND tenant_id IS NULL))
) WITH CHECK (user_id = ctx_user_id());

CREATE FUNCTION feedback_tipo_texto(p_tipo feedback_tipo) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_tipo WHEN 'error' THEN 'reporte de error' WHEN 'problema' THEN 'problema' ELSE 'sugerencia' END
$$;

CREATE FUNCTION feedback_estado_texto(p_estado feedback_estado) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_estado
    WHEN 'nuevo' THEN 'Nuevo' WHEN 'en_revision' THEN 'En revisión'
    WHEN 'planificada' THEN 'Planificada' WHEN 'resuelta' THEN 'Resuelta'
    ELSE 'Descartada' END
$$;

-- Avisa a todos los operadores activos de Koi.
CREATE FUNCTION feedback_avisar_koi(p_titulo text, p_cuerpo text, p_feedback uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO notifications (user_id, title, body, href)
  SELECT id, p_titulo, left(p_cuerpo, 300), '/sugerencias/' || p_feedback
  FROM users WHERE rol = 'super_admin' AND estado = 'activo' AND deleted_at IS NULL;
$$;
REVOKE ALL ON FUNCTION feedback_avisar_koi(text, text, uuid) FROM PUBLIC;

-- Avisa a quien publicó, si sigue activo en su inmobiliaria.
CREATE FUNCTION feedback_avisar_autor(p_item feedback_items, p_titulo text, p_cuerpo text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO notifications (tenant_id, user_id, title, body, href)
  SELECT p_item.tenant_id, u.id, p_titulo, left(p_cuerpo, 300), '/sugerencias-y-reportes/' || p_item.id
  FROM users u
  WHERE u.id = p_item.autor_id AND u.tenant_id = p_item.tenant_id
    AND u.estado = 'activo' AND u.deleted_at IS NULL;
$$;
REVOKE ALL ON FUNCTION feedback_avisar_autor(feedback_items, text, text) FROM PUBLIC;

CREATE FUNCTION feedback_aviso_item() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  inmo text := coalesce((SELECT nombre FROM tenants WHERE id = NEW.tenant_id), '');
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM feedback_avisar_koi(
      'Nuevo ' || feedback_tipo_texto(NEW.tipo),
      inmo || ' · ' || NEW.titulo, NEW.id);
  ELSIF NEW.estado IS DISTINCT FROM OLD.estado AND is_super_admin() THEN
    PERFORM feedback_avisar_autor(NEW, 'Tu publicación cambió de estado',
      NEW.titulo || ': ' || feedback_estado_texto(NEW.estado) || '.');
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION feedback_aviso_item() FROM PUBLIC;
CREATE TRIGGER trg_feedback_aviso_item
  AFTER INSERT OR UPDATE OF estado ON feedback_items
  FOR EACH ROW EXECUTE FUNCTION feedback_aviso_item();

CREATE FUNCTION feedback_aviso_comentario() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  item feedback_items;
BEGIN
  SELECT * INTO item FROM feedback_items WHERE id = NEW.feedback_id;
  IF NEW.autor_tenant_id IS NULL THEN
    -- Respondió Koi: avisa a quien publicó.
    IF item.autor_id IS DISTINCT FROM NEW.autor_id THEN
      PERFORM feedback_avisar_autor(item, 'Soporte respondió', item.titulo);
    END IF;
  ELSE
    PERFORM feedback_avisar_koi('Nueva respuesta',
      coalesce((SELECT nombre FROM tenants WHERE id = item.tenant_id), '') || ' · ' || item.titulo,
      item.id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION feedback_aviso_comentario() FROM PUBLIC;
CREATE TRIGGER trg_feedback_aviso_comentario
  AFTER INSERT ON feedback_comentarios
  FOR EACH ROW EXECUTE FUNCTION feedback_aviso_comentario();
