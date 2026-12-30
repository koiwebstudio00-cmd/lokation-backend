-- Plantillas de WhatsApp de cada inmobiliaria. Meta las aprueba; acá se guarda qué va
-- en cada variable, para qué se usan y quién hizo cada cambio.
CREATE TABLE whatsapp_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_account_id uuid NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
  -- Id de esta variante (nombre e idioma) en Meta.
  meta_id text,
  name text NOT NULL,
  language text NOT NULL,
  category text NOT NULL,
  status text NOT NULL,
  -- Por qué la rechazó Meta.
  reason text,
  components jsonb NOT NULL CHECK (jsonb_typeof(components) = 'array'),
  -- Nombre de lo que va en {{1}}, {{2}}…
  variables jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(variables) = 'array'),
  created_by_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (channel_account_id, name, language),
  UNIQUE (id, tenant_id)
);
CREATE INDEX whatsapp_templates_list ON whatsapp_templates (tenant_id, name) WHERE deleted_at IS NULL;

-- Quién la creó, editó, eliminó o puso en uso, y qué resolvió Meta (sin actor).
CREATE TABLE whatsapp_template_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  template_id uuid NOT NULL REFERENCES whatsapp_templates(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES users(id),
  action text NOT NULL CHECK (action IN ('creada','importada','editada','estado','categoria','eliminada','en_uso','sin_uso')),
  detail text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX whatsapp_template_events_list ON whatsapp_template_events (template_id, id DESC);

ALTER TABLE whatsapp_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_templates FORCE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_template_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_template_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_templates, whatsapp_template_events FROM PUBLIC, app_rt;
GRANT SELECT, INSERT ON whatsapp_templates TO app_rt;
GRANT UPDATE (meta_id, category, status, reason, components, variables, created_by_id, created_at, updated_at, synced_at, deleted_at) ON whatsapp_templates TO app_rt;
GRANT SELECT ON whatsapp_template_events TO app_rt;
-- Las administra todo el equipo de la inmobiliaria. El worker trae lo que resuelve Meta.
CREATE POLICY whatsapp_templates_read ON whatsapp_templates FOR SELECT USING (
  ctx_rol() = 'worker' OR (tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin','agente','agent')));
CREATE POLICY whatsapp_templates_create ON whatsapp_templates FOR INSERT WITH CHECK (tenant_id = ctx_tenant_id()
  AND ((ctx_rol() IN ('admin','agente') AND created_by_id = ctx_user_id()) OR (ctx_rol() = 'worker' AND created_by_id IS NULL)));
CREATE POLICY whatsapp_templates_edit ON whatsapp_templates FOR UPDATE USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin','agente','worker'));
CREATE POLICY whatsapp_template_events_read ON whatsapp_template_events FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin','agente'));

-- Qué plantilla usa cada envío automático. La clave compuesta impide usar la de otra inmobiliaria.
ALTER TABLE tenants
  ADD COLUMN seguimiento_plantilla_id uuid,
  ADD COLUMN seguimiento_plantilla_dias smallint NOT NULL DEFAULT 2 CHECK (seguimiento_plantilla_dias BETWEEN 1 AND 15),
  ADD COLUMN novedades_plantilla_id uuid,
  ADD FOREIGN KEY (seguimiento_plantilla_id, id) REFERENCES whatsapp_templates(id, tenant_id) ON DELETE SET NULL (seguimiento_plantilla_id),
  ADD FOREIGN KEY (novedades_plantilla_id, id) REFERENCES whatsapp_templates(id, tenant_id) ON DELETE SET NULL (novedades_plantilla_id);
-- El nombre y el idioma ya no se escriben a mano.
UPDATE tenants SET agent_config = agent_config - 'plantilla_novedades' - 'idioma_plantilla'
  WHERE agent_config ?| ARRAY['plantilla_novedades','idioma_plantilla'];

CREATE FUNCTION whatsapp_template_registrar() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE actor uuid := ctx_user_id(); aviso text;
BEGIN
  IF TG_OP = 'INSERT' OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL) THEN
    INSERT INTO whatsapp_template_events(tenant_id, template_id, actor_id, action, detail)
    VALUES (NEW.tenant_id, NEW.id, actor, CASE WHEN actor IS NULL THEN 'importada' ELSE 'creada' END, NEW.status);
    RETURN NULL;
  END IF;
  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
    INSERT INTO whatsapp_template_events(tenant_id, template_id, actor_id, action) VALUES (NEW.tenant_id, NEW.id, actor, 'eliminada');
    UPDATE tenants SET seguimiento_plantilla_id = NULL WHERE id = NEW.tenant_id AND seguimiento_plantilla_id = NEW.id;
    UPDATE tenants SET novedades_plantilla_id = NULL WHERE id = NEW.tenant_id AND novedades_plantilla_id = NEW.id;
    RETURN NULL;
  END IF;
  IF actor IS NOT NULL THEN
    IF NEW.components <> OLD.components THEN
      INSERT INTO whatsapp_template_events(tenant_id, template_id, actor_id, action) VALUES (NEW.tenant_id, NEW.id, actor, 'editada');
    END IF;
    RETURN NULL;
  END IF;
  -- Sin actor, el cambio viene de Meta.
  IF NEW.status <> OLD.status THEN
    INSERT INTO whatsapp_template_events(tenant_id, template_id, action, detail) VALUES (NEW.tenant_id, NEW.id, 'estado', NEW.status);
    aviso := CASE NEW.status WHEN 'APPROVED' THEN 'Meta aprobó la plantilla. Ya se puede usar.'
      WHEN 'REJECTED' THEN 'Meta rechazó la plantilla. Revisá el motivo, corregila y volvé a enviarla.'
      WHEN 'PAUSED' THEN 'Meta pausó la plantilla. No se envía hasta que la habilite de nuevo.'
      WHEN 'DISABLED' THEN 'Meta desactivó la plantilla. Ya no se puede enviar.' END;
  ELSIF NEW.category <> OLD.category THEN
    aviso := 'Meta cambió la categoría de la plantilla. Puede cambiar lo que cobra por cada envío.';
  END IF;
  IF NEW.category <> OLD.category THEN
    INSERT INTO whatsapp_template_events(tenant_id, template_id, action, detail) VALUES (NEW.tenant_id, NEW.id, 'categoria', NEW.category);
  END IF;
  IF aviso IS NOT NULL THEN
    INSERT INTO notifications(tenant_id, user_id, title, body, href)
    SELECT NEW.tenant_id, id, 'Plantilla «' || left(NEW.name, 80) || '»', aviso, '/whatsapp/plantillas/' || NEW.id
    FROM users WHERE tenant_id = NEW.tenant_id AND estado = 'activo' AND deleted_at IS NULL AND (rol = 'admin' OR (id = NEW.created_by_id AND rol = 'agente'));
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION whatsapp_template_registrar() FROM PUBLIC;
CREATE TRIGGER whatsapp_template_registrar AFTER INSERT OR UPDATE ON whatsapp_templates
  FOR EACH ROW EXECUTE FUNCTION whatsapp_template_registrar();

CREATE FUNCTION whatsapp_template_uso() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO whatsapp_template_events(tenant_id, template_id, actor_id, action, detail)
  SELECT NEW.id, u.template_id, ctx_user_id(), u.action, u.detail FROM (VALUES
    (OLD.seguimiento_plantilla_id, NEW.seguimiento_plantilla_id, 'sin_uso', 'seguimientos'),
    (NEW.seguimiento_plantilla_id, OLD.seguimiento_plantilla_id, 'en_uso', 'seguimientos'),
    (OLD.novedades_plantilla_id, NEW.novedades_plantilla_id, 'sin_uso', 'novedades'),
    (NEW.novedades_plantilla_id, OLD.novedades_plantilla_id, 'en_uso', 'novedades')
  ) AS u(template_id, otra, action, detail)
  WHERE u.template_id IS NOT NULL AND u.template_id IS DISTINCT FROM u.otra
    AND EXISTS (SELECT FROM whatsapp_templates t WHERE t.id = u.template_id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION whatsapp_template_uso() FROM PUBLIC;
CREATE TRIGGER whatsapp_template_uso AFTER UPDATE OF seguimiento_plantilla_id, novedades_plantilla_id ON tenants
  FOR EACH ROW EXECUTE FUNCTION whatsapp_template_uso();

-- Envíos de cada plantilla en los últimos 30 días. Solo totales: un vendedor no ve chats ajenos.
CREATE INDEX conversation_messages_plantilla ON conversation_messages (tenant_id, created_at) WHERE meta ? 'plantilla_id';
CREATE FUNCTION whatsapp_template_envios() RETURNS TABLE (template_id uuid, enviados integer, entregados integer, leidos integer, fallidos integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT (meta->>'plantilla_id')::uuid, count(*)::integer,
    (count(*) FILTER (WHERE estado_envio IN ('entregado','leido')))::integer,
    (count(*) FILTER (WHERE estado_envio = 'leido'))::integer,
    (count(*) FILTER (WHERE estado_envio = 'fallido'))::integer
  FROM conversation_messages WHERE tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin','agente')
    AND meta ? 'plantilla_id' AND created_at > now() - interval '30 days' GROUP BY 1
$$;
REVOKE ALL ON FUNCTION whatsapp_template_envios() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION whatsapp_template_envios() TO app_rt;

-- ── Seguimientos ──────────────────────────────────────────────────────
-- Paso 4: recordatorio con plantilla, después de las 24 horas.
ALTER TABLE conversations DROP CONSTRAINT conversations_seguimiento_paso_check, DROP CONSTRAINT conversations_seguimiento_estado_check,
  ADD CONSTRAINT conversations_seguimiento_paso_check CHECK (seguimiento_paso BETWEEN 0 AND 4),
  ADD CONSTRAINT conversations_seguimiento_estado_check CHECK ((seguimiento_paso = 0) = (seguimiento_vencimiento IS NULL));
DROP INDEX idx_conversations_seguimiento_vencimiento;
CREATE INDEX idx_conversations_seguimiento_vencimiento ON conversations (seguimiento_vencimiento) WHERE estado = 'bot' AND seguimiento_paso > 0;

-- La novedad fuera de las 24 horas sale con la plantilla elegida, si sigue aprobada.
DROP FUNCTION martina_validar_envio(uuid, uuid);
CREATE FUNCTION martina_validar_envio(oid uuid, cid uuid)
RETURNS TABLE(titulo text, slug text, libre boolean, plantilla uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE tid uuid := public.ctx_tenant_id();
BEGIN
  IF public.ctx_rol()<>'worker' OR tid IS NULL THEN RETURN; END IF;
  PERFORM 1 FROM public.martina_oportunidades o JOIN public.martina_busquedas b ON b.id=o.busqueda_id
    JOIN public.properties p ON p.id=o.propiedad_id WHERE o.id=oid AND o.conversation_id=cid AND o.tenant_id=tid FOR SHARE OF b,p,o;
  RETURN QUERY SELECT m.titulo,m.slug,
    (c.canal='web' OR c.ultimo_mensaje_lead_at > now()-interval '24 hours'),CASE WHEN c.canal='whatsapp' THEN t.novedades_plantilla_id END
    FROM public.martina_coincidencias m JOIN public.martina_oportunidades o USING(busqueda_id,propiedad_id,conversation_id,tenant_id)
    JOIN public.conversations c ON c.id=m.conversation_id JOIN public.tenants t ON t.id=m.tenant_id
    WHERE o.id=oid AND o.tenant_id=tid AND c.id=cid AND o.descartada_at IS NULL AND c.permiso_novedades AND t.estado='activo';
END $$;
REVOKE ALL ON FUNCTION martina_validar_envio(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION martina_validar_envio(uuid,uuid) TO app_rt;
