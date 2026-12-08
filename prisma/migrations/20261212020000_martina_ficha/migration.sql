CREATE TABLE lead_ficha_cambios (
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  mensaje_id bigint NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  campo text NOT NULL,
  valor jsonb NOT NULL,
  cita text NOT NULL CHECK (length(cita) BETWEEN 1 AND 500),
  creado_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mensaje_id, campo),
  FOREIGN KEY (lead_id, tenant_id) REFERENCES leads(id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX lead_ficha_vigente_idx ON lead_ficha_cambios (tenant_id, lead_id, campo, mensaje_id DESC);
ALTER TABLE lead_ficha_cambios ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_ficha_cambios FORCE ROW LEVEL SECURITY;
REVOKE ALL ON lead_ficha_cambios FROM PUBLIC, app_rt;
GRANT SELECT, INSERT ON lead_ficha_cambios TO app_rt;
CREATE POLICY ficha_lectura ON lead_ficha_cambios FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND (ctx_rol() IN ('admin','agent') OR
    (ctx_rol() = 'agente' AND EXISTS (SELECT 1 FROM leads l
      WHERE l.id = lead_id AND l.tenant_id = ctx_tenant_id() AND l.assigned_to = ctx_user_id())))
);
CREATE POLICY ficha_registro ON lead_ficha_cambios FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND is_agent_ctx() AND EXISTS (
    SELECT 1 FROM conversation_messages m JOIN conversations c
      ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
    WHERE m.id = mensaje_id AND m.rol = 'lead' AND m.tenant_id = ctx_tenant_id()
      AND c.lead_id = lead_ficha_cambios.lead_id
  )
);

-- Las notas de derivación incluyen la ficha. Un vendedor que cargó la
-- propiedad consultada sólo accede a un lead creado por Martina si se le asignó.
-- Las consultas manuales del CRM conservan canal_ref nulo.
CREATE POLICY lead_de_martina_asignado ON leads AS RESTRICTIVE FOR SELECT USING (
  ctx_rol() <> 'agente' OR canal_ref IS NULL OR assigned_to = ctx_user_id()
);

CREATE TABLE lead_propiedades_compartidas (
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  mensaje_id bigint NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  propiedad_id uuid NOT NULL,
  slug text NOT NULL,
  titulo text NOT NULL,
  PRIMARY KEY (mensaje_id, propiedad_id),
  FOREIGN KEY (lead_id, tenant_id) REFERENCES leads(id, tenant_id) ON DELETE CASCADE
);
-- Conservar la identificación enviada aun cuando después se elimine la propiedad.
CREATE INDEX propiedades_compartidas_lead_idx ON lead_propiedades_compartidas (tenant_id, lead_id, mensaje_id DESC, propiedad_id);
ALTER TABLE lead_propiedades_compartidas ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_propiedades_compartidas FORCE ROW LEVEL SECURITY;
REVOKE ALL ON lead_propiedades_compartidas FROM PUBLIC, app_rt;
GRANT SELECT, INSERT ON lead_propiedades_compartidas TO app_rt;
CREATE POLICY compartidas_lectura ON lead_propiedades_compartidas FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND (ctx_rol() IN ('admin','agent','worker') OR
    (ctx_rol() = 'agente' AND EXISTS (SELECT 1 FROM leads l
      WHERE l.id = lead_id AND l.tenant_id = ctx_tenant_id() AND l.assigned_to = ctx_user_id())))
);
CREATE POLICY compartidas_registro ON lead_propiedades_compartidas FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'worker' AND EXISTS (
    SELECT 1 FROM conversation_messages m JOIN conversations c
      ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
    WHERE m.id = mensaje_id AND m.rol = 'agente_ia' AND m.tenant_id = ctx_tenant_id()
      AND c.lead_id = lead_propiedades_compartidas.lead_id
  )
);
