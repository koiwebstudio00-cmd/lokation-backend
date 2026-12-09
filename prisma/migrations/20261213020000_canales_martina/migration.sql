ALTER TYPE conversacion_canal ADD VALUE IF NOT EXISTS 'instagram';
ALTER TABLE channel_accounts DROP CONSTRAINT channel_accounts_canal_check;
ALTER TABLE channel_accounts ADD CONSTRAINT channel_accounts_canal_check CHECK(canal IN ('instagram','whatsapp','web'));
CREATE TABLE martina_visitantes (
  hash text PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  cuenta_id uuid NOT NULL REFERENCES channel_accounts ON DELETE CASCADE, hilo uuid NOT NULL UNIQUE,
  vence_at timestamptz NOT NULL DEFAULT now()+interval '30 days'
);
ALTER TABLE martina_visitantes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON martina_visitantes FROM PUBLIC,app_rt;
GRANT SELECT,INSERT,DELETE ON martina_visitantes TO app_rt;
CREATE POLICY visitante_interno ON martina_visitantes USING (ctx_rol()='worker' AND tenant_id=ctx_tenant_id())
 WITH CHECK (ctx_rol()='worker' AND tenant_id=ctx_tenant_id());
CREATE INDEX visitante_vence ON martina_visitantes(tenant_id,vence_at);
