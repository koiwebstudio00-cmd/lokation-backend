CREATE TABLE martina_simulaciones (
 id text NOT NULL, tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE, turnos jsonb NOT NULL DEFAULT '[]',
 revision int NOT NULL DEFAULT 0, creada_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id)
);
ALTER TABLE martina_simulaciones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON martina_simulaciones FROM PUBLIC,app_rt;
GRANT SELECT,INSERT,UPDATE,DELETE ON martina_simulaciones TO app_rt;
CREATE POLICY simular_admin ON martina_simulaciones USING(ctx_rol()='admin' AND tenant_id=ctx_tenant_id());
-- Copiar los historiales previos del probador a su almacenamiento separado.
INSERT INTO martina_simulaciones(tenant_id,id,creada_at,turnos)
SELECT l.tenant_id,l.canal_ref,min(l.created_at),coalesce(jsonb_agg(jsonb_build_object('rol',
 CASE m.rol WHEN 'lead' THEN 'lead' WHEN 'agente_ia' THEN 'agente' ELSE 'sistema' END,'texto',m.contenido) ORDER BY m.id)
 FILTER(WHERE m.id IS NOT NULL),'[]') FROM leads l LEFT JOIN conversations c ON c.lead_id=l.id AND c.channel_account_id IS NULL
 LEFT JOIN conversation_messages m ON m.conversation_id=c.id WHERE l.canal='web' AND l.canal_ref LIKE 'prueba-%'
 GROUP BY l.tenant_id,l.canal_ref ON CONFLICT DO NOTHING;

ALTER TABLE tenants ADD COLUMN martina_config_version integer NOT NULL DEFAULT 1;
CREATE FUNCTION martina_versionar_config() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.agent_config IS DISTINCT FROM NEW.agent_config THEN NEW.martina_config_version:=OLD.martina_config_version+1; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER martina_config_revision BEFORE UPDATE OF agent_config ON tenants FOR EACH ROW EXECUTE FUNCTION martina_versionar_config();
ALTER TABLE martina_turnos ADD COLUMN config_version int;

ALTER TABLE conversations ADD COLUMN martina_config_inicial jsonb, ADD COLUMN martina_version_inicial int;
CREATE FUNCTION martina_config_de_apertura() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW.channel_account_id IS NOT NULL AND NEW.martina_config_inicial IS NULL THEN
    SELECT t.agent_config,t.martina_config_version INTO NEW.martina_config_inicial,NEW.martina_version_inicial
      FROM public.tenants t WHERE t.id=NEW.tenant_id AND t.agent_config IS NOT NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION martina_config_de_apertura() FROM PUBLIC;
CREATE TRIGGER martina_config_de_apertura BEFORE INSERT OR UPDATE OF channel_account_id ON conversations
 FOR EACH ROW EXECUTE FUNCTION martina_config_de_apertura();
CREATE INDEX martina_turno_cabecera ON channel_webhook_events(hilo_crm,recibido_at,id)
 WHERE hilo_crm IS NOT NULL AND evento='message.received' AND estado='pendiente';

-- Los acuses de una respuesta automática también pertenecen a su cuenta, hilo e intento.
CREATE POLICY acuse_martina ON conversation_messages FOR UPDATE USING (
 ctx_rol()='worker' AND tenant_id=ctx_tenant_id() AND rol='agente_ia' AND meta ? 'outbound_attempt_id'
) WITH CHECK (
 ctx_rol()='worker' AND tenant_id=ctx_tenant_id() AND rol='agente_ia' AND meta ? 'outbound_attempt_id'
);
