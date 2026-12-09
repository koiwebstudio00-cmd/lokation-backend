CREATE TABLE martina_derivaciones_pendientes (
 conversation_id uuid PRIMARY KEY REFERENCES conversations ON DELETE CASCADE, tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
 motivo text NOT NULL, operacion text, proximo_intento timestamptz NOT NULL DEFAULT now(), UNIQUE(tenant_id,operacion)
);
ALTER TABLE martina_derivaciones_pendientes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON martina_derivaciones_pendientes FROM PUBLIC,app_rt;
GRANT SELECT,INSERT,UPDATE,DELETE ON martina_derivaciones_pendientes TO app_rt;
CREATE POLICY derivacion_interna ON martina_derivaciones_pendientes USING (tenant_id=ctx_tenant_id() AND is_agent_ctx())
 WITH CHECK (tenant_id=ctx_tenant_id() AND is_agent_ctx() AND EXISTS (SELECT FROM conversations c WHERE c.id=conversation_id AND c.tenant_id=ctx_tenant_id()));
CREATE INDEX martina_derivaciones_por_revisar ON martina_derivaciones_pendientes(tenant_id,proximo_intento);
