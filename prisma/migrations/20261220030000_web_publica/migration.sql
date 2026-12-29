ALTER TABLE tenants ADD COLUMN web_privacy text NOT NULL DEFAULT 'exacta'
 CHECK (web_privacy IN ('exacta','aproximada','oculta'));
ALTER TABLE properties
 ADD COLUMN web_location text CHECK (web_location IN ('exacta','aproximada','oculta')),
 ADD COLUMN web_ref uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
 ADD COLUMN web_branch text, ADD COLUMN web_requirements text, ADD COLUMN web_center text;
ALTER TABLE leads ADD COLUMN web_context jsonb, ADD COLUMN web_operation uuid, ADD COLUMN web_fingerprint text,
 ADD UNIQUE(tenant_id,web_operation);
ALTER TABLE captations ADD COLUMN web_lead_id uuid UNIQUE,
 ADD FOREIGN KEY (web_lead_id, tenant_id) REFERENCES leads(id,tenant_id) ON DELETE SET NULL (web_lead_id);
ALTER TABLE martina_visitantes ADD COLUMN contexto jsonb;
GRANT UPDATE(contexto) ON martina_visitantes TO app_rt;
CREATE POLICY visitante_contexto ON martina_visitantes FOR SELECT USING (ctx_rol()='agent' AND tenant_id=ctx_tenant_id());
CREATE TABLE site_assets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 bytes bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX site_asset_age ON site_assets(tenant_id,created_at);
ALTER TABLE site_assets ENABLE ROW LEVEL SECURITY;
CREATE POLICY site_assets_admin ON site_assets USING (ctx_rol()='admin' AND tenant_id=ctx_tenant_id());
CREATE POLICY site_assets_published ON site_assets FOR SELECT USING (is_auth_ctx() AND tenant_id=ctx_tenant_id()
 AND EXISTS (SELECT FROM site_publications s WHERE s.tenant_id=site_assets.tenant_id AND strpos(s.config::text,site_assets.id::text)>0));
GRANT SELECT,INSERT,DELETE ON site_assets TO app_rt;
CREATE TABLE site_metrics (
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, day date NOT NULL DEFAULT current_date,
 event text NOT NULL, total bigint NOT NULL DEFAULT 1, PRIMARY KEY(tenant_id,day,event)
);
ALTER TABLE site_metrics ENABLE ROW LEVEL SECURITY;
CREATE POLICY site_metrics_internal ON site_metrics USING (tenant_id=ctx_tenant_id() AND ctx_rol() IN ('admin','auth','worker','agent'));
GRANT SELECT,INSERT,UPDATE ON site_metrics TO app_rt;
