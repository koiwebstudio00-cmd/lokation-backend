-- Retirar los avisos aún no despachados cuando cambia el contexto comercial.
-- Los ya entregados conservan el historial y sólo incluyen texto genérico.
CREATE FUNCTION crm_invalidar_avisos() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
DECLARE consulta uuid; desde timestamptz;
BEGIN
  IF TG_TABLE_NAME='leads' THEN
    consulta:=NEW.id;
  ELSIF TG_TABLE_NAME='conversations' THEN
    consulta:=NEW.lead_id;
    desde:=NEW.ultimo_mensaje_lead_at;
  ELSIF TG_TABLE_NAME='martina_avances' THEN
    SELECT lead_id INTO consulta FROM conversations WHERE tenant_id=NEW.tenant_id AND id=NEW.conversation_id;
    desde:=NEW.creado_at;
    IF consulta IS NULL THEN RETURN NULL; END IF;
  END IF;
  UPDATE crm_plazos SET estado='cancelado'
    WHERE tenant_id=NEW.tenant_id AND lead_id=consulta AND (estado='avisado' OR (estado='pendiente' AND desde IS NOT NULL))
      AND (desde IS NULL OR (inicio<=desde AND regla<>'respuesta'));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION crm_invalidar_avisos() FROM PUBLIC;
CREATE TRIGGER crm_entrada AFTER UPDATE OF ultimo_mensaje_lead_at ON conversations FOR EACH ROW
  WHEN (NEW.ultimo_mensaje_lead_at IS NOT NULL AND NEW.ultimo_mensaje_lead_at IS DISTINCT FROM OLD.ultimo_mensaje_lead_at)
  EXECUTE FUNCTION crm_invalidar_avisos();
CREATE TRIGGER crm_avance AFTER INSERT ON martina_avances FOR EACH ROW EXECUTE FUNCTION crm_invalidar_avisos();
CREATE TRIGGER crm_cambio AFTER UPDATE ON leads FOR EACH ROW
  WHEN (OLD.etapa_version<>NEW.etapa_version OR OLD.assigned_to IS DISTINCT FROM NEW.assigned_to)
  EXECUTE FUNCTION crm_invalidar_avisos();

CREATE FUNCTION crm_retirar_push() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
BEGIN
  UPDATE push_salientes SET estado='fallido',error='Seguimiento sin vigencia'
    WHERE tenant_id=OLD.tenant_id AND notification_id=OLD.id AND estado='pendiente';
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION crm_retirar_push() FROM PUBLIC;
CREATE TRIGGER crm_push_obsoleto AFTER UPDATE OF estado ON crm_plazos FOR EACH ROW
  WHEN (OLD.estado='avisado' AND NEW.estado='cancelado') EXECUTE FUNCTION crm_retirar_push();

-- No ejecutar trabajos de un ciclo anterior al reactivar el piloto.
CREATE FUNCTION crm_pausar() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
BEGIN
  UPDATE crm_plazos SET estado='cancelado' WHERE tenant_id=NEW.id AND estado IN ('pendiente','avisado');
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION crm_pausar() FROM PUBLIC;
CREATE TRIGGER crm_pausar AFTER UPDATE OF crm_escritura,crm_avisos,crm_automatizaciones,estado ON tenants
  FOR EACH ROW WHEN (NOT NEW.crm_escritura OR NOT NEW.crm_avisos OR NOT NEW.crm_automatizaciones OR NEW.estado<>'activo')
  EXECUTE FUNCTION crm_pausar();

-- Un cambio de responsable en SQL también debe respetar la asociación vigente.
CREATE FUNCTION crm_validar_tarea() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
BEGIN
  IF EXISTS (SELECT FROM tareas_consultas v JOIN leads l ON l.id=v.lead_id
    WHERE v.tenant_id=NEW.tenant_id AND v.task_id=NEW.id AND (
      NEW.description<>'' OR NEW.title NOT IN ('Coordinar visita','Realizar seguimiento','Preparar propuesta','Revisar documentación')
      OR NOT EXISTS (SELECT FROM users u WHERE u.id=NEW.assigned_to_id AND u.tenant_id=NEW.tenant_id
        AND u.estado='activo' AND u.deleted_at IS NULL AND (u.rol='admin' OR (u.rol='agente' AND u.id=l.assigned_to)))
    )) THEN RAISE EXCEPTION 'Tarea CRM no válida' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION crm_validar_tarea() FROM PUBLIC;
CREATE TRIGGER crm_guardar_tarea BEFORE UPDATE OF assigned_to_id,title,description ON team_tasks
  FOR EACH ROW EXECUTE FUNCTION crm_validar_tarea();
CREATE POLICY tarea_neutra ON tareas_consultas AS RESTRICTIVE FOR INSERT WITH CHECK (
  EXISTS (SELECT FROM team_tasks t WHERE t.id=task_id AND t.description=''
    AND t.title IN ('Coordinar visita','Realizar seguimiento','Preparar propuesta','Revisar documentación'))
);
