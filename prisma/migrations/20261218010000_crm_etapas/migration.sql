BEGIN;

ALTER TABLE tenants
  ADD COLUMN crm_lectura boolean NOT NULL DEFAULT false,
  ADD COLUMN crm_escritura boolean NOT NULL DEFAULT false,
  ADD COLUMN crm_ficha_editable boolean NOT NULL DEFAULT false,
  ADD COLUMN crm_automatizaciones boolean NOT NULL DEFAULT false,
  ADD COLUMN crm_avisos boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT crm_escritura_requiere_lectura CHECK (NOT crm_escritura OR crm_lectura);

CREATE TYPE lead_etapa AS ENUM ('con_agente','para_contactar','en_seguimiento','visita',
  'negociacion','dormida','recontacto','ganada','perdida');

CREATE FUNCTION crm_estado(e lead_etapa) RETURNS lead_estado
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN e IN ('con_agente','para_contactar') THEN 'nueva'::lead_estado
    WHEN e IN ('ganada','perdida') THEN e::text::lead_estado ELSE 'en_contacto'::lead_estado END
$$;

CREATE FUNCTION crm_etapa_inicial(s lead_estado) RETURNS lead_etapa
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE s WHEN 'nueva' THEN 'para_contactar'::lead_etapa
    WHEN 'en_contacto' THEN 'en_seguimiento'::lead_etapa ELSE s::text::lead_etapa END
$$;

ALTER TABLE leads ADD COLUMN etapa lead_etapa,
  ADD COLUMN etapa_desde timestamptz(3),
  ADD COLUMN etapa_estimada boolean NOT NULL DEFAULT false,
  ADD COLUMN etapa_version integer NOT NULL DEFAULT 1,
  ADD COLUMN recontacto_vence_at timestamptz,
  ADD CONSTRAINT crm_compatibilidad CHECK (estado = crm_estado(etapa) AND etapa_version > 0
    AND (recontacto_vence_at IS NULL OR etapa='recontacto')) NOT VALID;
CREATE INDEX leads_pipeline_idx ON leads(tenant_id,etapa,etapa_desde DESC,id DESC);

CREATE TABLE lead_movimientos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  version integer NOT NULL,
  anterior lead_etapa,
  etapa lead_etapa NOT NULL,
  desde timestamptz(3) NOT NULL,
  fecha timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  origen text NOT NULL CHECK (origen IN ('humano','sistema','agente','importacion')),
  actor_id uuid,
  motivo text,
  evento text,
  operacion_id uuid NOT NULL DEFAULT gen_random_uuid(),
  firma text,
  FOREIGN KEY (lead_id, tenant_id) REFERENCES leads(id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id, tenant_id) REFERENCES users(id,tenant_id),
  UNIQUE (tenant_id, lead_id, version),
  UNIQUE (tenant_id, operacion_id)
);
CREATE INDEX lead_movimientos_pagina ON lead_movimientos(tenant_id,lead_id,fecha DESC,id DESC);
ALTER TABLE lead_movimientos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON lead_movimientos FROM PUBLIC, app_rt;
GRANT SELECT ON lead_movimientos TO app_rt;
CREATE POLICY movimientos_visibles ON lead_movimientos FOR SELECT USING (
  tenant_id=ctx_tenant_id() AND ctx_rol() IN ('admin','agente')
  AND EXISTS (SELECT FROM leads l WHERE l.id=lead_id AND l.tenant_id=ctx_tenant_id()
    AND (ctx_rol()='admin' OR l.assigned_to=ctx_user_id()))
);

-- Todos los escritores, incluso los previos al tablero, comparten versión y reloj.
CREATE FUNCTION crm_sincronizar() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.etapa := coalesce(NEW.etapa,crm_etapa_inicial(NEW.estado));
    NEW.etapa_desde := coalesce(NEW.etapa_desde, NEW.created_at);
    NEW.etapa_version := 1;
  ELSIF OLD.etapa IS NULL THEN
    NEW.etapa := coalesce(NEW.etapa,crm_etapa_inicial(NEW.estado));
    NEW.etapa_desde := coalesce(NEW.etapa_desde, OLD.updated_at);
    NEW.etapa_estimada := true;
  ELSE
    IF NEW.estado <> OLD.estado AND NEW.etapa = OLD.etapa THEN
      NEW.etapa := crm_etapa_inicial(NEW.estado);
    END IF;
    NEW.etapa_version := OLD.etapa_version;
    NEW.etapa_desde := OLD.etapa_desde;
    NEW.etapa_estimada := OLD.etapa_estimada;
    IF NEW.etapa <> OLD.etapa THEN
      NEW.etapa_desde := clock_timestamp();
      NEW.etapa_estimada := false;
      NEW.recontacto_vence_at := NULL;
      NEW.etapa_version := OLD.etapa_version + 1;
    ELSIF nullif(current_setting('app.crm_evento',true),'')::jsonb->>'tipo' = 'correccion' THEN
      NEW.etapa_version := OLD.etapa_version + 1;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER crm_sincronizar BEFORE INSERT OR UPDATE ON leads
  FOR EACH ROW EXECUTE FUNCTION crm_sincronizar();

-- La API sólo puede leer. El trigger escribe la auditoría en la misma transacción.
CREATE FUNCTION crm_auditar() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  m jsonb := nullif(current_setting('app.crm_evento',true),'')::jsonb;
  actor uuid := CASE WHEN ctx_rol() IN ('admin','agente') THEN ctx_user_id() END;
  fuente text := CASE WHEN actor IS NOT NULL THEN 'humano'
    WHEN ctx_rol()='agent' THEN 'agente' ELSE 'sistema' END;
BEGIN
  IF TG_OP='UPDATE' AND OLD.etapa IS NOT NULL AND NEW.etapa_version=OLD.etapa_version THEN
    RETURN NULL;
  END IF;
  IF TG_OP='UPDATE' AND OLD.etapa IS NULL THEN fuente:='importacion'; actor:=NULL; END IF;
  INSERT INTO lead_movimientos(tenant_id,lead_id,version,anterior,etapa,desde,fecha,origen,actor_id,
    motivo,evento,operacion_id,firma)
  VALUES(NEW.tenant_id, NEW.id, NEW.etapa_version, OLD.etapa, NEW.etapa, NEW.etapa_desde,
    CASE WHEN TG_OP='INSERT' OR fuente='importacion' THEN NEW.etapa_desde ELSE clock_timestamp() END,
    fuente, actor, m->>'motivo', m->>'evento', coalesce((m->>'operacion_id')::uuid,gen_random_uuid()),m->>'firma');
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION crm_auditar() FROM PUBLIC;
CREATE TRIGGER crm_auditar AFTER INSERT OR UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION crm_auditar();

-- La importación no cambia la bandeja, el responsable ni las fechas comerciales.
DROP TRIGGER bandeja_leads ON leads;
CREATE TRIGGER bandeja_leads AFTER INSERT OR DELETE ON leads FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();
CREATE TRIGGER bandeja_leads_cambio AFTER UPDATE ON leads FOR EACH ROW
  WHEN (OLD.etapa IS NOT NULL OR OLD.estado<>NEW.estado OR OLD.assigned_to IS DISTINCT FROM NEW.assigned_to)
  EXECUTE FUNCTION bandeja_actualizar();

CREATE FUNCTION crm_importar_lote(n int) RETURNS int LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE cantidad int;
BEGIN
  WITH lote AS (
    SELECT id FROM leads WHERE etapa IS NULL ORDER BY id LIMIT n FOR UPDATE SKIP LOCKED
  )
  UPDATE leads l SET etapa=CASE WHEN l.estado='nueva' AND EXISTS (
    SELECT FROM conversations c JOIN tenants t ON t.id=c.tenant_id
    WHERE c.lead_id=l.id AND c.tenant_id=l.tenant_id AND c.estado='bot'
      AND c.channel_account_id IS NOT NULL AND t.agente_activo AND t.estado='activo'
  ) THEN 'con_agente'::lead_etapa ELSE crm_etapa_inicial(l.estado) END
  FROM lote WHERE l.id=lote.id;
  GET DIAGNOSTICS cantidad=ROW_COUNT;
  RETURN cantidad;
END $$;
REVOKE ALL ON FUNCTION crm_importar_lote(int) FROM PUBLIC,app_rt;

COMMIT;
