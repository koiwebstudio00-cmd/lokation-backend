ALTER TABLE channel_webhook_events ADD COLUMN ingreso_at timestamptz,
  ADD COLUMN hilo_crm uuid, ADD COLUMN turno_crm text;
CREATE INDEX inbox_ingesta_pendiente ON channel_webhook_events(recibido_at) WHERE estado='pendiente' AND evento='message.received' AND ingreso_at IS NULL;

ALTER TABLE conversation_messages ADD COLUMN autor_panel_id uuid REFERENCES users(id),
  ADD COLUMN operacion_panel_id uuid, ADD COLUMN asignacion_envio_id uuid,
  ADD COLUMN estado_envio text CHECK (estado_envio IN ('pendiente','enviando','aceptado','incierto','fallido','entregado','leido')),
  ADD COLUMN envio_iniciado_at timestamptz, ADD COLUMN aceptado_at timestamptz;
CREATE UNIQUE INDEX mensaje_operacion_panel ON conversation_messages(tenant_id,operacion_panel_id) WHERE operacion_panel_id IS NOT NULL;
CREATE INDEX mensaje_envio_pendiente ON conversation_messages(id) WHERE estado_envio IN ('pendiente','enviando');
CREATE POLICY mensaje_worker_estado ON conversation_messages FOR UPDATE USING (ctx_rol()='worker' AND operacion_panel_id IS NOT NULL)
  WITH CHECK (ctx_rol()='worker' AND operacion_panel_id IS NOT NULL);
GRANT UPDATE(estado_envio,envio_iniciado_at,aceptado_at,provider_message_id) ON conversation_messages TO app_rt;
CREATE POLICY mensaje_autor_panel ON conversation_messages AS RESTRICTIVE FOR INSERT WITH CHECK (
  operacion_panel_id IS NULL OR (autor_panel_id=ctx_user_id() AND rol='vendedor' AND estado_envio='pendiente'
    AND EXISTS (SELECT 1 FROM conversations c JOIN leads l ON l.id=c.lead_id WHERE c.id=conversation_id
      AND c.tenant_id=ctx_tenant_id() AND c.vendedor_id=ctx_user_id() AND l.assigned_to=ctx_user_id()))
);

CREATE TABLE bandeja_versiones (tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, audiencia text NOT NULL,
  version bigint NOT NULL DEFAULT 1, PRIMARY KEY(tenant_id,audiencia));
CREATE TABLE bandeja_tickets (hash text PRIMARY KEY, sesion jsonb NOT NULL, vence_at timestamptz NOT NULL);
CREATE INDEX bandeja_tickets_vence ON bandeja_tickets(vence_at);
ALTER TABLE bandeja_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE bandeja_versiones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bandeja_versiones,bandeja_tickets FROM PUBLIC,app_rt;
GRANT SELECT ON bandeja_versiones TO app_rt;
GRANT SELECT,INSERT,DELETE ON bandeja_tickets TO app_rt;
CREATE POLICY bandeja_worker ON bandeja_versiones FOR SELECT USING(ctx_rol()='worker');
CREATE POLICY ticket_worker ON bandeja_tickets USING(ctx_rol()='worker') WITH CHECK(ctx_rol()='worker');

CREATE FUNCTION bandeja_actualizar() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE tenant uuid; anterior uuid; actual uuid;
BEGIN
  IF TG_TABLE_NAME='leads' THEN
    IF TG_OP<>'INSERT' THEN anterior:=OLD.assigned_to; END IF;
    IF TG_OP<>'DELETE' THEN actual:=NEW.assigned_to; END IF;
    tenant:=COALESCE(NEW.tenant_id,OLD.tenant_id);
  ELSIF TG_TABLE_NAME='conversations' THEN
    tenant:=NEW.tenant_id;
    actual:=NEW.vendedor_id;
    IF TG_OP='UPDATE' THEN anterior:=OLD.vendedor_id; END IF;
  ELSE
    SELECT c.tenant_id,l.assigned_to INTO tenant,actual FROM public.conversations c JOIN public.leads l ON l.id=c.lead_id WHERE c.id=NEW.conversation_id;
  END IF;
  IF tenant IS NOT NULL AND EXISTS (SELECT FROM public.tenants WHERE id=tenant) THEN
    INSERT INTO public.bandeja_versiones(tenant_id,audiencia)
    SELECT tenant,v FROM (SELECT DISTINCT unnest(ARRAY['admin',anterior::text,actual::text]) AS v) a WHERE v IS NOT NULL ORDER BY v
    ON CONFLICT (tenant_id,audiencia) DO UPDATE SET version=bandeja_versiones.version+1;
    PERFORM pg_notify('cubiko_bandeja','');
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION bandeja_actualizar() FROM PUBLIC;
CREATE TRIGGER bandeja_leads AFTER INSERT OR UPDATE OR DELETE ON leads FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();
CREATE TRIGGER bandeja_conversaciones AFTER INSERT OR UPDATE OF estado,vendedor_id ON conversations FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();
CREATE TRIGGER bandeja_mensajes AFTER INSERT OR UPDATE OF estado_envio ON conversation_messages FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();
ALTER TABLE conversation_messages ADD COLUMN turno_crm text;
GRANT UPDATE(turno_crm) ON conversation_messages TO app_rt;
CREATE POLICY mensaje_worker_turno ON conversation_messages FOR UPDATE USING (ctx_rol()='worker' AND rol='lead' AND tenant_id=ctx_tenant_id())
 WITH CHECK (ctx_rol()='worker' AND rol='lead' AND tenant_id=ctx_tenant_id());

-- La visibilidad de un lead manual por propiedad se conserva. Para un chat de
-- canal conectado, el titular del inmueble puede ser otro vendedor.
CREATE FUNCTION lead_tiene_canal_conectado(lead uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT EXISTS (SELECT FROM public.conversations c
    WHERE c.lead_id=lead AND c.tenant_id=public.ctx_tenant_id() AND c.channel_account_id IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION lead_tiene_canal_conectado(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lead_tiene_canal_conectado(uuid) TO app_rt;

CREATE POLICY lead_asignado_canal ON leads AS RESTRICTIVE FOR SELECT USING (
  ctx_rol() <> 'agente' OR assigned_to=ctx_user_id() OR canal <> 'whatsapp' OR NOT lead_tiene_canal_conectado(id)
);
CREATE POLICY chat_asignado_canal ON conversations AS RESTRICTIVE FOR SELECT USING (
  ctx_rol() <> 'agente' OR channel_account_id IS NULL OR (vendedor_id=ctx_user_id() AND EXISTS (
    SELECT FROM leads l WHERE l.id=lead_id AND l.assigned_to=ctx_user_id()))
);
