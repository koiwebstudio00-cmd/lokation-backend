CREATE TABLE martina_avances (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL, conversation_id uuid NOT NULL REFERENCES conversations ON DELETE CASCADE,
 actor_id uuid NOT NULL REFERENCES users, oportunidad_id uuid REFERENCES martina_oportunidades ON DELETE SET NULL,
 etapa text NOT NULL CHECK(etapa IN ('contacto','visita_agendada','visita_realizada','reserva')),
 nota text, creado_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id) REFERENCES tenants ON DELETE CASCADE
);
ALTER TABLE martina_avances ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON martina_avances FROM PUBLIC,app_rt;
GRANT SELECT,INSERT ON martina_avances TO app_rt;
CREATE POLICY avance_leer ON martina_avances FOR SELECT USING (tenant_id=ctx_tenant_id() AND
 EXISTS(SELECT FROM conversations c WHERE c.id=conversation_id AND (ctx_rol()='admin' OR (ctx_rol()='agente' AND c.vendedor_id=ctx_user_id()))));
CREATE POLICY avance_guardar ON martina_avances FOR INSERT WITH CHECK (tenant_id=ctx_tenant_id() AND actor_id=ctx_user_id()
 AND EXISTS(SELECT FROM conversations c WHERE c.id=conversation_id AND c.tenant_id=ctx_tenant_id() AND c.estado='humano' AND c.vendedor_id=ctx_user_id())
 AND (oportunidad_id IS NULL OR EXISTS(SELECT FROM martina_oportunidades o WHERE o.id=oportunidad_id AND o.conversation_id=martina_avances.conversation_id)));
CREATE INDEX martina_avances_conversacion ON martina_avances(conversation_id,creado_at DESC);
CREATE TRIGGER bandeja_avance AFTER INSERT ON martina_avances FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();

CREATE TABLE martina_turnos (
 tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE, conversation_id uuid NOT NULL REFERENCES conversations ON DELETE CASCADE,
 turno text NOT NULL, textos jsonb NOT NULL, creado_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(conversation_id,turno)
);
ALTER TABLE martina_turnos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON martina_turnos FROM PUBLIC,app_rt;
GRANT SELECT,INSERT ON martina_turnos TO app_rt;
CREATE POLICY turno_interno ON martina_turnos USING(tenant_id=ctx_tenant_id() AND is_agent_ctx()) WITH CHECK(tenant_id=ctx_tenant_id() AND is_agent_ctx()
 AND EXISTS(SELECT FROM conversations c WHERE c.id=conversation_id AND c.tenant_id=ctx_tenant_id() AND c.estado='bot'));

-- La misma búsqueda puede enriquecerse en turnos distintos. Un mensaje reenviado conserva su evidencia original.
ALTER TABLE martina_busquedas ADD COLUMN clave_motor text;
CREATE UNIQUE INDEX martina_busqueda_nombre_motor ON martina_busquedas(lead_id,clave_motor) WHERE clave_motor IS NOT NULL;
CREATE TABLE martina_evidencias_busqueda (
  tenant_id uuid NOT NULL, busqueda_id uuid NOT NULL, mensaje_id bigint NOT NULL REFERENCES conversation_messages ON DELETE CASCADE,
  campo text NOT NULL, cita text NOT NULL, valor jsonb NOT NULL, PRIMARY KEY(busqueda_id,mensaje_id,campo),
  FOREIGN KEY(busqueda_id,tenant_id) REFERENCES martina_busquedas(id,tenant_id) ON DELETE CASCADE
);
ALTER TABLE martina_evidencias_busqueda ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON martina_evidencias_busqueda FROM PUBLIC,app_rt;
GRANT SELECT,INSERT ON martina_evidencias_busqueda TO app_rt;
CREATE POLICY evidencia_busqueda_leer ON martina_evidencias_busqueda FOR SELECT USING (tenant_id=ctx_tenant_id()
 AND EXISTS(SELECT FROM martina_busquedas b WHERE b.id=busqueda_id));
CREATE POLICY evidencia_busqueda_cargar ON martina_evidencias_busqueda FOR INSERT WITH CHECK (is_agent_ctx() AND tenant_id=ctx_tenant_id()
 AND EXISTS(SELECT FROM martina_busquedas b JOIN conversation_messages m ON m.conversation_id=b.conversation_id
 WHERE b.id=busqueda_id AND m.id=mensaje_id AND m.rol='lead' AND m.tenant_id=ctx_tenant_id()));
