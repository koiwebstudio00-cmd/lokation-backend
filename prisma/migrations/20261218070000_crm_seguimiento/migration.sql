BEGIN;
-- El vínculo tiene su propia visibilidad. La tarea sigue siendo del responsable
-- aunque éste pierda acceso al CRM. La FK compuesta impide cruzar inmobiliarias.
ALTER TABLE team_tasks ADD UNIQUE(id,tenant_id);
CREATE TABLE tareas_consultas (
  task_id uuid NOT NULL, tenant_id uuid NOT NULL, lead_id uuid NOT NULL,
  PRIMARY KEY(task_id,tenant_id),
  FOREIGN KEY(task_id,tenant_id) REFERENCES team_tasks(id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY(lead_id,tenant_id) REFERENCES leads(id,tenant_id) ON DELETE CASCADE
);
CREATE INDEX tareas_por_consulta ON tareas_consultas(tenant_id,lead_id);
ALTER TABLE tareas_consultas ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON tareas_consultas FROM PUBLIC,app_rt;
GRANT SELECT,INSERT,DELETE ON tareas_consultas TO app_rt;
CREATE POLICY tarea_consulta_ver ON tareas_consultas FOR SELECT USING (
  tenant_id=ctx_tenant_id() AND (ctx_rol()='admin' OR
    (ctx_rol()='agente' AND EXISTS (SELECT FROM team_tasks WHERE id=task_id AND assigned_to_id=ctx_user_id())
     AND EXISTS (SELECT FROM leads WHERE id=lead_id AND assigned_to=ctx_user_id())))
);
CREATE POLICY tarea_consulta_quitar ON tareas_consultas FOR DELETE USING (
  tenant_id=ctx_tenant_id() AND ctx_rol()='admin'
);
CREATE POLICY tarea_consulta_crear ON tareas_consultas FOR INSERT WITH CHECK (
  tenant_id=ctx_tenant_id() AND ctx_rol()='admin' AND EXISTS (
    SELECT FROM team_tasks t JOIN users u ON u.id=t.assigned_to_id JOIN leads l ON l.id=lead_id
    WHERE t.id=task_id AND u.tenant_id=ctx_tenant_id() AND l.tenant_id=ctx_tenant_id()
      AND u.estado='activo' AND u.deleted_at IS NULL AND (u.rol='admin' OR (u.rol='agente' AND l.assigned_to=u.id)))
);

-- Cola privada de avisos internos. No hay cargas históricas ni mensajes salientes al cliente.
CREATE TABLE crm_plazos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, lead_id uuid NOT NULL,
  responsable uuid NOT NULL, version int NOT NULL, ciclo text NOT NULL,
  regla text NOT NULL CHECK(regla IN ('avance','silencio','sin_respuesta','respuesta')),
  inicio timestamptz NOT NULL, vence timestamptz NOT NULL,
  estado text NOT NULL DEFAULT 'pendiente' CHECK(estado IN ('pendiente','avisado','cancelado','error')),
  intentos int NOT NULL DEFAULT 0, proximo timestamptz NOT NULL,
  FOREIGN KEY(lead_id,tenant_id) REFERENCES leads(id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY(responsable,tenant_id) REFERENCES users(id,tenant_id) ON DELETE CASCADE,
  UNIQUE(tenant_id,lead_id,ciclo,regla)
);
CREATE INDEX crm_plazos_cola ON crm_plazos(proximo,id) WHERE estado='pendiente';
ALTER TABLE crm_plazos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON crm_plazos FROM PUBLIC,app_rt;
GRANT SELECT,UPDATE(intentos,proximo,estado) ON crm_plazos TO app_rt;
CREATE POLICY crm_plazos_worker ON crm_plazos USING (ctx_rol()='worker' AND
  (ctx_tenant_id() IS NULL OR tenant_id=ctx_tenant_id())) WITH CHECK (
  ctx_rol()='worker' AND tenant_id=ctx_tenant_id() AND estado IN ('pendiente','error','cancelado'));

CREATE FUNCTION crm_cancelar_plazos() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
BEGIN
  NEW.recontacto_vence_at:=NULL;
  UPDATE crm_plazos SET estado='cancelado' WHERE tenant_id=OLD.tenant_id AND lead_id=OLD.id AND estado='pendiente';
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION crm_cancelar_plazos() FROM PUBLIC;
-- Corre después de crm_sincronizar, también si el cambio vino del cliente anterior.
CREATE TRIGGER crm_vencimientos BEFORE UPDATE ON leads FOR EACH ROW
  WHEN (OLD.etapa_version<>NEW.etapa_version OR OLD.assigned_to IS DISTINCT FROM NEW.assigned_to)
  EXECUTE FUNCTION crm_cancelar_plazos();

CREATE FUNCTION crm_programar(consulta uuid, ciclo_id text, inicio_at timestamptz, limite timestamptz, entrada boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE l leads; r text;
BEGIN
  SELECT * INTO l FROM leads WHERE id=consulta AND tenant_id=ctx_tenant_id() FOR UPDATE;
  IF NOT FOUND OR ctx_rol() NOT IN ('agent','worker','admin','agente')
    OR (ctx_rol()='agente' AND l.assigned_to IS DISTINCT FROM ctx_user_id())
    OR l.etapa NOT IN ('en_seguimiento','recontacto','dormida') THEN RETURN; END IF;
  IF EXISTS(SELECT FROM crm_plazos WHERE tenant_id=l.tenant_id AND lead_id=l.id AND ciclo=ciclo_id) THEN RETURN; END IF;
  UPDATE crm_plazos SET estado='cancelado' WHERE tenant_id=l.tenant_id AND lead_id=l.id
    AND estado='pendiente' AND inicio<=inicio_at AND regla<>'respuesta';
  IF l.assigned_to IS NULL OR NOT EXISTS(SELECT FROM tenants WHERE id=l.tenant_id AND estado='activo'
    AND crm_escritura AND crm_automatizaciones AND crm_avisos) THEN RETURN; END IF;
  IF entrada THEN r:='respuesta'; limite:=inicio_at;
  ELSIF l.etapa='recontacto' THEN r:='sin_respuesta';
  ELSIF l.etapa='en_seguimiento' THEN r:='avance';
  ELSE RETURN; END IF;
  INSERT INTO crm_plazos(tenant_id,lead_id,responsable,version,ciclo,regla,inicio,vence,proximo)
    VALUES(l.tenant_id,l.id,l.assigned_to,l.etapa_version,ciclo_id,r,inicio_at,limite,limite);
  IF r='avance' THEN
    INSERT INTO crm_plazos(tenant_id,lead_id,responsable,version,ciclo,regla,inicio,vence,proximo)
      VALUES(l.tenant_id,l.id,l.assigned_to,l.etapa_version,ciclo_id,'silencio',inicio_at,
        inicio_at+interval '168 hours',inicio_at+interval '168 hours');
  END IF;
END $$;
REVOKE ALL ON FUNCTION crm_programar(uuid,text,timestamptz,timestamptz,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_programar(uuid,text,timestamptz,timestamptz,boolean) TO app_rt;

-- El worker toma primero los chats y la consulta, como la bandeja. La emisión
-- y el consumo del plazo son atómicos, sin dar INSERT sobre notifications.
CREATE FUNCTION crm_resolver(clave uuid, ahora timestamptz, hoy date) RETURNS void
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
    WHEN 'silencio' THEN 'Pasaron siete días sin respuesta. Evaluá pasar la consulta a Dormida.'
    WHEN 'sin_respuesta' THEN 'Venció el recontacto. Revisá el hilo antes de cerrar por falta de respuesta.'
    ELSE 'Recibiste una respuesta. Revisá la conversación.' END;
  INSERT INTO notifications(id,tenant_id,user_id,title,body,href)
    VALUES(p.id,p.tenant_id,p.responsable,'Seguimiento comercial',texto,'/consultas/'||p.lead_id);
  UPDATE crm_plazos SET estado='avisado' WHERE id=p.id;
END $$;
REVOKE ALL ON FUNCTION crm_resolver(uuid,timestamptz,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_resolver(uuid,timestamptz,date) TO app_rt;
COMMIT;
