-- Las ofertas anteriores conservan posición desconocida.
ALTER TABLE lead_propiedades_compartidas ADD COLUMN orden integer CHECK (orden > 0);

CREATE TABLE lead_propiedad_reacciones (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  conversacion_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  mensaje_id bigint NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  envio_id bigint NOT NULL,
  propiedad_id uuid NOT NULL,
  tipo text NOT NULL CHECK (tipo IN ('consulta','interes','descarte','solicitud_visita','reconsideracion')),
  cita text NOT NULL CHECK (length(cita) BETWEEN 1 AND 500),
  motivo text CHECK (length(motivo) BETWEEN 1 AND 300 AND strpos(cita, motivo) > 0),
  CHECK (mensaje_id > envio_id),
  UNIQUE (mensaje_id, propiedad_id, tipo),
  FOREIGN KEY (lead_id, tenant_id) REFERENCES leads(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (envio_id, propiedad_id) REFERENCES lead_propiedades_compartidas(mensaje_id, propiedad_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX reaccion_decision_por_mensaje ON lead_propiedad_reacciones (mensaje_id, propiedad_id)
  WHERE tipo IN ('descarte','reconsideracion');
CREATE INDEX reaccion_decision_vigente ON lead_propiedad_reacciones (tenant_id, conversacion_id, propiedad_id, mensaje_id DESC)
  WHERE tipo IN ('descarte','reconsideracion');
CREATE INDEX reaccion_historial_lead ON lead_propiedad_reacciones (tenant_id, lead_id, mensaje_id DESC, id DESC);
ALTER TABLE lead_propiedad_reacciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_propiedad_reacciones FORCE ROW LEVEL SECURITY;
REVOKE ALL ON lead_propiedad_reacciones FROM PUBLIC, app_rt;
GRANT SELECT, INSERT ON lead_propiedad_reacciones TO app_rt;
GRANT USAGE ON SEQUENCE lead_propiedad_reacciones_id_seq TO app_rt;

CREATE POLICY reaccion_lectura ON lead_propiedad_reacciones FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND (ctx_rol() IN ('admin','agent') OR
    (ctx_rol() = 'agente' AND EXISTS (SELECT 1 FROM leads l
      WHERE l.id = lead_propiedad_reacciones.lead_id AND l.assigned_to = ctx_user_id())))
);
CREATE POLICY reaccion_registro ON lead_propiedad_reacciones FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND is_agent_ctx() AND EXISTS (
    SELECT 1 FROM conversations c
      JOIN conversation_messages entrada ON entrada.conversation_id = c.id AND entrada.tenant_id = c.tenant_id
      JOIN conversation_messages salida ON salida.conversation_id = c.id AND salida.tenant_id = c.tenant_id
      JOIN lead_propiedades_compartidas oferta ON oferta.mensaje_id = salida.id AND oferta.lead_id = c.lead_id
    WHERE c.id = lead_propiedad_reacciones.conversacion_id AND c.tenant_id = ctx_tenant_id()
      AND c.lead_id = lead_propiedad_reacciones.lead_id AND entrada.id = lead_propiedad_reacciones.mensaje_id
      AND entrada.rol = 'lead' AND strpos(entrada.contenido, lead_propiedad_reacciones.cita) > 0
      AND salida.id = lead_propiedad_reacciones.envio_id AND oferta.propiedad_id = lead_propiedad_reacciones.propiedad_id
  )
);
