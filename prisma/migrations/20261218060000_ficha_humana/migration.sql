-- Una corrección no es un mensaje. Secuencia por consulta, serializada bajo el lock del lead.
CREATE TABLE lead_ficha_ediciones (
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  version integer NOT NULL CHECK(version > 0),
  busqueda_id uuid,
  conversation_id uuid,
  campo text NOT NULL,
  accion text NOT NULL CHECK (accion IN ('corregir','liberar')),
  valor jsonb NOT NULL,
  motivo text NOT NULL CHECK (length(trim(motivo)) BETWEEN 1 AND 300),
  actor_id uuid NOT NULL,
  fecha timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(lead_id,version),
  FOREIGN KEY(lead_id,tenant_id) REFERENCES leads(id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY(busqueda_id,tenant_id) REFERENCES martina_busquedas(id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY(actor_id,tenant_id) REFERENCES users(id,tenant_id),
  FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  CHECK ((campo='temperatura')=(conversation_id IS NOT NULL)),
  CHECK (accion='corregir' OR valor='null')
);
CREATE INDEX ficha_ediciones_vigentes ON lead_ficha_ediciones(tenant_id,lead_id,busqueda_id,campo,version DESC);
ALTER TABLE lead_ficha_ediciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_ficha_ediciones FORCE ROW LEVEL SECURITY;
REVOKE ALL ON lead_ficha_ediciones FROM PUBLIC,app_rt;
GRANT SELECT,INSERT ON lead_ficha_ediciones TO app_rt;
CREATE POLICY ediciones_lectura ON lead_ficha_ediciones FOR SELECT USING (
 tenant_id=ctx_tenant_id() AND (ctx_rol() IN ('admin','agent') OR
 (ctx_rol()='agente' AND EXISTS (SELECT FROM leads l WHERE l.id=lead_id AND l.assigned_to=ctx_user_id())))
);
CREATE POLICY ediciones_alta ON lead_ficha_ediciones FOR INSERT WITH CHECK (
 tenant_id=ctx_tenant_id() AND actor_id=ctx_user_id() AND ctx_rol() IN ('admin','agente')
 AND EXISTS (SELECT FROM tenants t WHERE t.id=tenant_id AND t.crm_ficha_editable AND t.estado='activo')
 AND EXISTS (SELECT FROM leads l WHERE l.id=lead_id AND l.estado NOT IN ('ganada','perdida')
    AND (ctx_rol()='admin' OR l.assigned_to=ctx_user_id()))
 AND (busqueda_id IS NULL OR EXISTS (SELECT FROM martina_busquedas b WHERE b.id=busqueda_id
    AND b.lead_id=lead_ficha_ediciones.lead_id AND NOT b.principal))
 AND (conversation_id IS NULL OR EXISTS (SELECT FROM conversations c WHERE c.id=conversation_id
    AND c.lead_id=lead_ficha_ediciones.lead_id))
);
CREATE TRIGGER bandeja_ficha AFTER INSERT ON lead_ficha_ediciones FOR EACH ROW EXECUTE FUNCTION bandeja_nota();

-- Guardar la última fuente aun cuando haya criterios protegidos. Las coincidencias
-- y las oportunidades siempre leen criterios efectivos, también en reintentos.
ALTER TABLE martina_busquedas ADD COLUMN criterios_fuente jsonb;
CREATE FUNCTION crm_proteger_criterios() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE ajustes jsonb;
BEGIN
  NEW.criterios_fuente:=NEW.criterios;
  SELECT jsonb_object_agg(campo,valor) INTO ajustes FROM (
    SELECT DISTINCT ON (campo) campo,valor,accion FROM lead_ficha_ediciones
    WHERE tenant_id=NEW.tenant_id AND lead_id=NEW.lead_id AND
      busqueda_id IS NOT DISTINCT FROM (CASE WHEN NEW.principal THEN NULL ELSE NEW.id END)
      AND campo IN ('operacion','tipo_propiedad','ciudad','zonas','moneda','presupuesto_min',
                    'presupuesto_max','dormitorios_min','requisitos','preferencias')
    ORDER BY campo,version DESC
  ) a WHERE accion='corregir';
  NEW.criterios:=jsonb_strip_nulls(NEW.criterios || coalesce(ajustes,'{}'));
  RETURN NEW;
END $$;
CREATE TRIGGER proteger_criterios BEFORE INSERT OR UPDATE OF criterios ON martina_busquedas
  FOR EACH ROW EXECUTE FUNCTION crm_proteger_criterios();
