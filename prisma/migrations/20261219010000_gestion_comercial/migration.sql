BEGIN;

CREATE TABLE crm_politicas (
  tenant_id uuid PRIMARY KEY REFERENCES tenants ON DELETE CASCADE,
  version integer NOT NULL CHECK(version>0), reglas jsonb NOT NULL
);
CREATE TABLE crm_canales (
  tenant_id uuid NOT NULL, usuario uuid NOT NULL, equipo boolean NOT NULL,
  preferencias jsonb NOT NULL, PRIMARY KEY(tenant_id,usuario,equipo),
  FOREIGN KEY(usuario,tenant_id) REFERENCES users(id,tenant_id) ON DELETE CASCADE
);
CREATE TABLE crm_auditoria (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  actor uuid NOT NULL, fecha timestamptz NOT NULL DEFAULT clock_timestamp(),
  seccion text NOT NULL, anterior jsonb, actual jsonb NOT NULL,
  FOREIGN KEY(actor,tenant_id) REFERENCES users(id,tenant_id)
);
CREATE INDEX crm_auditoria_reciente ON crm_auditoria(tenant_id,id DESC);
ALTER TABLE crm_politicas ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_canales ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_auditoria ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON crm_politicas,crm_canales,crm_auditoria FROM PUBLIC,app_rt;
GRANT SELECT,INSERT,UPDATE ON crm_politicas,crm_canales TO app_rt;
GRANT SELECT ON crm_auditoria TO app_rt;
CREATE POLICY politica_admin ON crm_politicas USING (tenant_id=ctx_tenant_id() AND ctx_rol()='admin');
CREATE POLICY politica_lectura ON crm_politicas FOR SELECT USING
 (tenant_id=ctx_tenant_id() AND ctx_rol() IN ('agente','worker','agent'));
CREATE POLICY auditoria_admin ON crm_auditoria FOR SELECT USING (tenant_id=ctx_tenant_id() AND ctx_rol()='admin');
CREATE POLICY canales_lectura ON crm_canales FOR SELECT USING
 (tenant_id=ctx_tenant_id() AND ctx_rol() IN ('admin','agente') AND usuario=ctx_user_id());
CREATE POLICY canales_edicion ON crm_canales USING (
 tenant_id=ctx_tenant_id() AND ((equipo AND ctx_rol()='admin') OR
   (NOT equipo AND usuario=ctx_user_id() AND ctx_rol() IN ('admin','agente'))))
 WITH CHECK (tenant_id=ctx_tenant_id() AND ((equipo AND ctx_rol()='admin') OR
   (NOT equipo AND usuario=ctx_user_id() AND ctx_rol() IN ('admin','agente')))
   AND EXISTS(SELECT FROM users u WHERE u.id=usuario AND u.tenant_id=ctx_tenant_id()
     AND u.estado='activo' AND u.deleted_at IS NULL AND u.rol IN ('agente','admin')));
CREATE FUNCTION crm_auditar_gestion() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP='INSERT' OR NEW IS DISTINCT FROM OLD THEN
    INSERT INTO crm_auditoria(tenant_id,actor,seccion,anterior,actual)
    VALUES(NEW.tenant_id,ctx_user_id(),TG_TABLE_NAME,to_jsonb(OLD),to_jsonb(NEW));
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION crm_auditar_gestion() FROM PUBLIC;
CREATE TRIGGER crm_reglas_audit AFTER INSERT OR UPDATE ON crm_politicas FOR EACH ROW EXECUTE FUNCTION crm_auditar_gestion();
CREATE TRIGGER crm_canales_audit AFTER INSERT OR UPDATE ON crm_canales FOR EACH ROW EXECUTE FUNCTION crm_auditar_gestion();

-- El calendario de cada ciclo queda congelado. Una pausa cancela lo que aún
-- no salió. Al reactivar no se reconstruyen plazos anteriores.
ALTER TABLE crm_plazos ADD COLUMN calendario jsonb;
CREATE FUNCTION crm_fijar_regla() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
BEGIN
  SELECT reglas->NEW.regla INTO NEW.calendario FROM crm_politicas WHERE tenant_id=NEW.tenant_id;
  IF NOT coalesce((NEW.calendario->>'activa')::boolean,true) THEN RETURN NULL; END IF;
  IF NEW.regla='silencio' AND NEW.calendario IS NOT NULL THEN
    NEW.vence:=NEW.inicio+make_interval(hours => 24*(NEW.calendario->>'plazo')::integer);
    NEW.proximo:=NEW.vence;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION crm_fijar_regla() FROM PUBLIC;
CREATE TRIGGER crm_fijar_regla BEFORE INSERT ON crm_plazos FOR EACH ROW EXECUTE FUNCTION crm_fijar_regla();
CREATE FUNCTION crm_desactivar_reglas() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
BEGIN
  UPDATE crm_plazos p SET estado='cancelado' WHERE p.tenant_id=NEW.tenant_id
    AND p.estado IN ('pendiente','avisado') AND NOT (NEW.reglas->p.regla->>'activa')::boolean;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION crm_desactivar_reglas() FROM PUBLIC;
CREATE TRIGGER crm_desactivar AFTER INSERT OR UPDATE ON crm_politicas FOR EACH ROW EXECUTE FUNCTION crm_desactivar_reglas();

-- Sólo se etiquetan eventos comerciales. La campana y los otros módulos
-- conservan su contrato y sus propias reglas.
ALTER TABLE notifications ADD COLUMN crm_tipo text, ADD COLUMN crm_lead uuid;
CREATE TABLE crm_correos (
  notificacion uuid PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  creado timestamptz NOT NULL DEFAULT now(),
  estado text NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente','reclamado','enviado','cancelado','incierto'))
);
CREATE INDEX crm_correos_cola ON crm_correos(creado,notificacion) WHERE estado='pendiente';
ALTER TABLE crm_correos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON crm_correos FROM PUBLIC,app_rt;
GRANT SELECT,UPDATE(estado) ON crm_correos TO app_rt;
CREATE POLICY correo_worker ON crm_correos USING(ctx_rol()='worker');

CREATE FUNCTION crm_entrega(nid uuid, medio text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
  SELECT CASE WHEN n.crm_tipo IS NULL THEN medio='push'
    ELSE coalesce(t.estado='activo' AND u.estado='activo' AND u.deleted_at IS NULL
      AND u.rol IN ('admin','agente') AND l.estado IN ('nueva','en_contacto')
      AND (l.assigned_to=u.id OR (u.rol='admin' AND n.crm_tipo='nueva' AND (medio='push' OR l.assigned_to IS NULL))
        OR (u.rol='admin' AND n.crm_tipo='derivacion'))
      AND (n.crm_tipo IN ('nueva','asignacion','derivacion') OR
        (t.crm_escritura AND t.crm_automatizaciones AND t.crm_avisos AND p.estado IN ('pendiente','avisado')
          AND p.version=l.etapa_version AND p.responsable=l.assigned_to))
      AND (medio<>'push' OR u.notif_push)
      AND coalesce((a.preferencias->n.crm_tipo->>medio)::boolean,
        medio='push' OR n.crm_tipo IN ('nueva','asignacion'))
      AND coalesce((b.preferencias->n.crm_tipo->>medio)::boolean,true),false) END
  FROM notifications n JOIN tenants t ON n.tenant_id=t.id
  JOIN users u ON u.id=n.user_id AND u.tenant_id=t.id
  LEFT JOIN leads l ON l.id=n.crm_lead AND l.tenant_id=t.id
  LEFT JOIN crm_plazos p ON p.id=n.id AND p.tenant_id=t.id
  LEFT JOIN crm_canales a ON a.tenant_id=t.id AND a.usuario=u.id AND a.equipo
  LEFT JOIN crm_canales b ON b.tenant_id=t.id AND b.usuario=u.id AND NOT b.equipo
  WHERE n.id=nid
$$;
REVOKE ALL ON FUNCTION crm_entrega(uuid,text) FROM PUBLIC,app_rt;

CREATE FUNCTION crm_push_vigente(pid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
  SELECT CASE WHEN p.tipo='prueba' THEN true ELSE coalesce(crm_entrega(p.notification_id,'push'),false) END
    FROM push_salientes p WHERE ctx_rol()='worker' AND p.id=pid AND p.estado='enviando'
$$;
REVOKE ALL ON FUNCTION crm_push_vigente(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_push_vigente(uuid) TO app_rt;

CREATE FUNCTION crm_destino_correo(nid uuid) RETURNS TABLE(email text, titulo text, enlace text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT u.email::text,n.title,n.href FROM crm_correos c JOIN notifications n ON c.notificacion=n.id
    JOIN users u ON u.id=n.user_id WHERE c.notificacion=nid AND c.tenant_id=ctx_tenant_id()
    AND ctx_rol()='worker' AND c.estado='reclamado' AND crm_entrega(n.id,'email')
$$;
REVOKE ALL ON FUNCTION crm_destino_correo(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_destino_correo(uuid) TO app_rt;

CREATE OR REPLACE FUNCTION notify_lead_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
BEGIN
 IF NEW.canal = 'web' AND NEW.canal_ref IS NOT NULL AND NOT EXISTS (SELECT FROM conversations c WHERE c.lead_id=NEW.id AND c.channel_account_id IS NOT NULL) THEN RETURN NEW; END IF;
 IF TG_OP = 'INSERT' THEN
  INSERT INTO notifications(tenant_id,user_id,title,body,href,crm_tipo,crm_lead)
  SELECT NEW.tenant_id,u.id,'Nueva consulta','Ingresó una consulta para tu inmobiliaria.','/consultas/' || NEW.id,'nueva',NEW.id
  FROM users u WHERE u.tenant_id = NEW.tenant_id AND u.rol IN ('admin','agente') AND u.estado = 'activo' AND u.deleted_at IS NULL
   AND (u.rol = 'admin' OR u.id = NEW.assigned_to);
 ELSIF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to AND NEW.assigned_to IS NOT NULL THEN
  INSERT INTO notifications(tenant_id,user_id,title,body,href,crm_tipo,crm_lead)
  SELECT NEW.tenant_id,u.id,'Consulta asignada','Tenés una consulta asignada para atender.','/consultas/' || NEW.id,'asignacion',NEW.id
  FROM users u WHERE u.id = NEW.assigned_to AND u.tenant_id = NEW.tenant_id AND u.rol IN ('admin','agente') AND u.estado = 'activo' AND u.deleted_at IS NULL;
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION notify_handoff_sin_reemplazo() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO notifications(tenant_id, user_id, title, body, href, crm_tipo, crm_lead)
  SELECT c.tenant_id, u.id, 'Derivación sin reemplazo',
    'Venció el plazo de toma. La consulta sigue pendiente con el último vendedor asignado.',
    '/consultas/' || c.lead_id, 'derivacion', c.lead_id
  FROM conversations c JOIN users u ON u.tenant_id = c.tenant_id
  WHERE c.id = NEW.conversation_id AND c.tenant_id = NEW.tenant_id
    AND u.rol = 'admin' AND u.estado = 'activo' AND u.deleted_at IS NULL;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION crm_resolver(clave uuid, ahora timestamptz, hoy date) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE p crm_plazos; texto text;
BEGIN
  IF ctx_rol() IS DISTINCT FROM 'worker' THEN RETURN; END IF;
  SELECT * INTO p FROM crm_plazos WHERE id=clave AND tenant_id=ctx_tenant_id()
    AND estado='pendiente' AND proximo<=ahora FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT EXISTS (
    SELECT FROM leads l JOIN tenants t ON t.id=l.tenant_id JOIN users u ON u.id=l.assigned_to
    WHERE l.id=p.lead_id AND l.tenant_id=p.tenant_id AND l.assigned_to=p.responsable
      AND l.etapa_version=p.version AND t.estado='activo' AND t.crm_escritura AND t.crm_automatizaciones AND t.crm_avisos
      AND u.tenant_id=p.tenant_id AND u.rol IN ('admin','agente') AND u.estado='activo' AND u.deleted_at IS NULL
      AND CASE WHEN p.regla='respuesta' THEN l.etapa IN ('dormida','en_seguimiento')
        WHEN p.regla='sin_respuesta' THEN l.etapa='recontacto' AND l.recontacto_vence_at=p.vence
        ELSE l.etapa='en_seguimiento' END
  ) OR EXISTS (
    SELECT FROM conversations c WHERE c.tenant_id=p.tenant_id AND c.lead_id=p.lead_id AND (
      c.seguimiento_paso>0 OR (c.estado='bot' AND c.channel_account_id IS NOT NULL)
      OR (c.channel_account_id IS NOT NULL AND c.estado<>'cerrada' AND c.vendedor_id IS DISTINCT FROM p.responsable)
      OR EXISTS(SELECT FROM handoffs h WHERE h.conversation_id=c.id AND h.resultado='pendiente')
      OR (p.regla<>'respuesta' AND (c.ultimo_mensaje_lead_at>=p.inicio OR EXISTS (
        SELECT FROM martina_avances a WHERE a.conversation_id=c.id AND a.creado_at>p.inicio)))
      OR (p.regla<>'respuesta' AND (SELECT a.etapa FROM martina_avances a
          WHERE a.conversation_id=c.id ORDER BY creado_at DESC,id DESC LIMIT 1) IN ('visita_agendada','reserva'))
    )
  ) OR (p.regla<>'respuesta' AND (
    EXISTS(SELECT FROM martina_busquedas WHERE lead_id=p.lead_id AND activa AND fecha_paso>=hoy)
    OR EXISTS(SELECT FROM tareas_consultas v JOIN team_tasks t ON t.id=v.task_id
      WHERE v.lead_id=p.lead_id AND t.status IN ('pendiente','en_curso') AND t.due_date>=hoy)
  )) THEN
    UPDATE crm_plazos SET estado='cancelado' WHERE id=p.id;
    RETURN;
  END IF;
  texto:=CASE p.regla
    WHEN 'avance' THEN 'Revisá el próximo paso de la consulta.'
    WHEN 'silencio' THEN 'Se cumplió el plazo sin respuesta. Evaluá pasar la consulta a Dormida.'
    WHEN 'sin_respuesta' THEN 'Venció el recontacto. Revisá el hilo antes de cerrar por falta de respuesta.'
    ELSE 'Recibiste una respuesta. Revisá la conversación.' END;
  INSERT INTO notifications(id,tenant_id,user_id,title,body,href,crm_tipo,crm_lead)
    VALUES(p.id,p.tenant_id,p.responsable,'Seguimiento comercial',texto,'/consultas/'||p.lead_id,p.regla,p.lead_id);
  UPDATE crm_plazos SET estado='avisado' WHERE id=p.id;
END $$;

CREATE OR REPLACE FUNCTION encolar_push_de_notificacion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.tenant_id IS NULL OR current_setting('app.crm_demo',true)='1' THEN
    RETURN NEW;
  END IF;
  IF NEW.crm_tipo IS NOT NULL THEN
    -- Misma audiencia del formulario y la derivación. El alta manual no envía correos.
    IF ((NEW.crm_tipo='nueva' AND ctx_rol()='auth') OR (NEW.crm_tipo='asignacion' AND ctx_rol()='agent')
         OR NEW.crm_tipo NOT IN ('nueva','asignacion')) AND crm_entrega(NEW.id,'email') THEN
      INSERT INTO crm_correos(notificacion,tenant_id) VALUES(NEW.id,NEW.tenant_id);
    END IF;
    IF NOT coalesce(crm_entrega(NEW.id,'push'),false) THEN RETURN NEW; END IF;
  END IF;
  INSERT INTO push_salientes (tenant_id, user_id, notification_id, tipo, titulo, cuerpo, link)
  SELECT NEW.tenant_id, u.id, NEW.id, 'notificacion', NEW.title, NEW.body, NEW.href
  FROM users u
  WHERE u.id = NEW.user_id
    AND u.tenant_id = NEW.tenant_id
    AND u.notif_push
    AND u.estado = 'activo'
    AND u.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id = u.id AND s.tenant_id = NEW.tenant_id);
  RETURN NEW;
END $$;

COMMIT;
