-- Las derivaciones de canal ya tienen historial en handoffs. Este registro
-- audita el cambio explícito de responsable desde el panel, sin duplicar tomas.
CREATE TABLE lead_reasignaciones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  anterior_id uuid,
  responsable_id uuid,
  fecha timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (lead_id,tenant_id) REFERENCES leads(id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id,tenant_id) REFERENCES users(id,tenant_id),
  FOREIGN KEY (anterior_id,tenant_id) REFERENCES users(id,tenant_id),
  FOREIGN KEY (responsable_id,tenant_id) REFERENCES users(id,tenant_id)
);
CREATE INDEX lead_reasignaciones_pagina ON lead_reasignaciones(tenant_id,lead_id,fecha DESC,id DESC);
ALTER TABLE lead_reasignaciones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON lead_reasignaciones FROM PUBLIC, app_rt;
GRANT SELECT ON lead_reasignaciones TO app_rt;
CREATE POLICY reasignaciones_visibles ON lead_reasignaciones FOR SELECT USING (
  tenant_id=ctx_tenant_id() AND ctx_rol() IN ('admin','agente') AND EXISTS (
    SELECT FROM leads l WHERE l.id=lead_id AND l.tenant_id=ctx_tenant_id()
    AND (ctx_rol()='admin' OR l.assigned_to=ctx_user_id()))
);

CREATE FUNCTION crm_reasignacion_manual() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
BEGIN
  IF ctx_rol()='admin' AND ctx_tenant_id()=NEW.tenant_id THEN
    INSERT INTO lead_reasignaciones(tenant_id,lead_id,actor_id,anterior_id,responsable_id)
    VALUES(NEW.tenant_id,NEW.id,ctx_user_id(),OLD.assigned_to,NEW.assigned_to);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION crm_reasignacion_manual() FROM PUBLIC;
CREATE TRIGGER crm_reasignacion AFTER UPDATE OF assigned_to ON leads FOR EACH ROW
  WHEN (OLD.assigned_to IS DISTINCT FROM NEW.assigned_to AND OLD.tomado_at IS NOT DISTINCT FROM NEW.tomado_at)
  EXECUTE FUNCTION crm_reasignacion_manual();

-- Las notas pertenecen a la consulta, incluso cuando no hay conversación.
CREATE FUNCTION bandeja_nota() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
BEGIN
  INSERT INTO bandeja_versiones(tenant_id,audiencia)
    SELECT l.tenant_id,v FROM leads l CROSS JOIN LATERAL unnest(ARRAY['admin',l.assigned_to::text]) AS v
    WHERE l.id=NEW.lead_id AND l.tenant_id=NEW.tenant_id AND v IS NOT NULL ORDER BY v
    ON CONFLICT (tenant_id,audiencia) DO UPDATE SET version=bandeja_versiones.version+1;
  PERFORM pg_notify('cubiko_bandeja','');
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION bandeja_nota() FROM PUBLIC;
CREATE TRIGGER bandeja_nota AFTER INSERT ON lead_notes FOR EACH ROW EXECUTE FUNCTION bandeja_nota();
