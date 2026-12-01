-- Sugerencias y reportes como canal de soporte con Koi.
-- Plan: "Plan: Sugerencias y reportes de Cubiko" (2026-11-30).
--
-- Antes: todas las inmobiliarias veían y comentaban todo (global_feedback).
-- Ahora: cada inmobiliaria ve lo suyo y Koi (super_admin) atiende todo desde
-- el panel de super admin. SQL escrito a mano.

-- ── Publicaciones: cada inmobiliaria ve las suyas; Koi ve todas ────────────────
DROP POLICY feedback_select ON feedback_items;
CREATE POLICY feedback_select ON feedback_items FOR SELECT USING (
  is_super_admin()
  OR (tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin', 'agente', 'community'))
);

-- Estado: Koi cualquiera; quien publicó solo puede darla por resuelta.
DROP POLICY feedback_update ON feedback_items;
CREATE POLICY feedback_update ON feedback_items FOR UPDATE
  USING (
    is_super_admin()
    OR (autor_id = ctx_user_id() AND tenant_id = ctx_tenant_id())
  )
  WITH CHECK (
    is_super_admin()
    OR (autor_id = ctx_user_id() AND tenant_id = ctx_tenant_id() AND estado = 'resuelta')
  );

-- La policy no puede comparar con la fila anterior: el trigger impide que el
-- autor toque otra cosa que el estado.
CREATE FUNCTION feedback_autor_solo_resuelve() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF ctx_rol() IN ('admin', 'agente', 'community') AND (
       NEW.estado IS DISTINCT FROM 'resuelta'
    OR (NEW.tenant_id, NEW.autor_id, NEW.autor_nombre, NEW.tipo, NEW.titulo, NEW.descripcion,
        NEW.url_contexto, NEW.user_agent, NEW.created_at)
       IS DISTINCT FROM
       (OLD.tenant_id, OLD.autor_id, OLD.autor_nombre, OLD.tipo, OLD.titulo, OLD.descripcion,
        OLD.url_contexto, OLD.user_agent, OLD.created_at)
  ) THEN
    RAISE EXCEPTION 'Solo podés marcar tu publicación como resuelta.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_feedback_autor_solo_resuelve
  BEFORE UPDATE ON feedback_items
  FOR EACH ROW EXECUTE FUNCTION feedback_autor_solo_resuelve();

-- ── Respuestas ───────────────────────────────────────────────────────────────
-- autor_tenant_id: inmobiliaria de quien responde; NULL = Koi (soporte).
-- Con eso la inmobiliaria ve "Soporte" y se ocultan, sin borrarlas, las
-- respuestas que otras inmobiliarias dejaron cuando el canal era compartido.
ALTER TABLE feedback_comentarios ADD COLUMN autor_tenant_id uuid;
UPDATE feedback_comentarios c SET autor_tenant_id = u.tenant_id FROM users u WHERE u.id = c.autor_id;

DROP POLICY feedback_comentarios_select ON feedback_comentarios;
CREATE POLICY feedback_comentarios_select ON feedback_comentarios FOR SELECT USING (
  is_super_admin()
  OR (
    tenant_id = ctx_tenant_id()
    AND (autor_tenant_id IS NULL OR autor_tenant_id = tenant_id)
    AND EXISTS (SELECT 1 FROM feedback_items f WHERE f.id = feedback_id)
  )
);

DROP POLICY feedback_comentarios_insert ON feedback_comentarios;
CREATE POLICY feedback_comentarios_insert ON feedback_comentarios FOR INSERT WITH CHECK (
  autor_id = ctx_user_id()
  AND EXISTS (
    SELECT 1 FROM feedback_items f
    WHERE f.id = feedback_id AND f.tenant_id = feedback_comentarios.tenant_id
  )
  AND (
    (is_super_admin() AND autor_tenant_id IS NULL)
    OR (
      ctx_rol() IN ('admin', 'agente', 'community')
      AND tenant_id = ctx_tenant_id()
      AND autor_tenant_id = ctx_tenant_id()
    )
  )
);

-- Cada uno borra sus respuestas; Koi, cualquiera.
CREATE POLICY feedback_comentarios_delete ON feedback_comentarios FOR DELETE USING (
  is_super_admin()
  OR (autor_id = ctx_user_id() AND tenant_id = ctx_tenant_id())
);

-- ── Registro de actividad: quién hizo qué y cuándo ───────────────────────────
-- Sin FK a feedback_items: el registro sobrevive al borrado de la publicación.
CREATE TABLE feedback_actividad (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  feedback_id  uuid NOT NULL,
  actor_id     uuid,
  actor_nombre text NOT NULL DEFAULT '',
  accion       text NOT NULL CHECK (accion IN (
                 'creada', 'estado', 'borrada', 'comentario', 'comentario_borrado',
                 'adjunto', 'adjunto_borrado')),
  detalle      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_feedback_actividad ON feedback_actividad (feedback_id, created_at);

ALTER TABLE feedback_actividad ENABLE ROW LEVEL SECURITY;
-- Solo Koi lo consulta. Lo escriben los triggers (rol dueño), nunca la app.
CREATE POLICY feedback_actividad_select ON feedback_actividad FOR SELECT USING (is_super_admin());
GRANT SELECT ON feedback_actividad TO app_rt;

CREATE FUNCTION feedback_registrar(
  p_tenant uuid, p_feedback uuid, p_accion text, p_detalle jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO feedback_actividad (tenant_id, feedback_id, actor_id, actor_nombre, accion, detalle)
  VALUES (
    p_tenant, p_feedback, ctx_user_id(),
    coalesce((SELECT nombre FROM users WHERE id = ctx_user_id()), ''),
    p_accion, p_detalle
  );
END $$;
REVOKE ALL ON FUNCTION feedback_registrar(uuid, uuid, text, jsonb) FROM PUBLIC;

CREATE FUNCTION feedback_actividad_item() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM feedback_registrar(NEW.tenant_id, NEW.id, 'creada',
      jsonb_build_object('tipo', NEW.tipo, 'titulo', NEW.titulo));
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.estado IS DISTINCT FROM OLD.estado THEN
      PERFORM feedback_registrar(NEW.tenant_id, NEW.id, 'estado',
        jsonb_build_object('de', OLD.estado, 'a', NEW.estado));
    END IF;
  ELSE
    PERFORM feedback_registrar(OLD.tenant_id, OLD.id, 'borrada',
      jsonb_build_object('tipo', OLD.tipo, 'titulo', OLD.titulo));
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION feedback_actividad_item() FROM PUBLIC;
CREATE TRIGGER trg_feedback_actividad_item
  AFTER INSERT OR UPDATE OF estado OR DELETE ON feedback_items
  FOR EACH ROW EXECUTE FUNCTION feedback_actividad_item();

-- Respuestas y capturas. Al borrar una publicación, la cascada borra sus hijos:
-- eso ya quedó registrado como 'borrada', así que no se repite por cada hijo.
CREATE FUNCTION feedback_actividad_hijo() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  tipo text := CASE TG_TABLE_NAME WHEN 'feedback_comentarios' THEN 'comentario' ELSE 'adjunto' END;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM feedback_registrar(NEW.tenant_id, NEW.feedback_id, tipo, jsonb_build_object('id', NEW.id));
  ELSIF EXISTS (SELECT 1 FROM feedback_items WHERE id = OLD.feedback_id) THEN
    PERFORM feedback_registrar(OLD.tenant_id, OLD.feedback_id, tipo || '_borrado', jsonb_build_object('id', OLD.id));
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION feedback_actividad_hijo() FROM PUBLIC;
CREATE TRIGGER trg_feedback_actividad_comentario
  AFTER INSERT OR DELETE ON feedback_comentarios
  FOR EACH ROW EXECUTE FUNCTION feedback_actividad_hijo();
CREATE TRIGGER trg_feedback_actividad_adjunto
  AFTER INSERT OR DELETE ON feedback_adjuntos
  FOR EACH ROW EXECUTE FUNCTION feedback_actividad_hijo();
