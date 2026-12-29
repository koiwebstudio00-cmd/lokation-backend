-- Las versiones se inicializan al adoptar el formulario nuevo, nunca por una lectura.
CREATE TABLE site_revisions (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 0),
  actor_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('migrar','guardar','publicar','retirar','restaurar')),
  config jsonb NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,version)
);
CREATE TABLE site_publications (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  version integer NOT NULL,
  config jsonb NOT NULL,
  FOREIGN KEY (tenant_id,version) REFERENCES site_revisions(tenant_id,version) ON DELETE CASCADE
);
ALTER TABLE site_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE site_publications ENABLE ROW LEVEL SECURITY;
CREATE POLICY site_history_read ON site_revisions FOR SELECT
  USING (ctx_rol()='admin' AND tenant_id=ctx_tenant_id());
CREATE POLICY site_history_append ON site_revisions FOR INSERT
  WITH CHECK (ctx_rol()='admin' AND tenant_id=ctx_tenant_id() AND actor_id=ctx_user_id());
CREATE POLICY site_release_admin ON site_publications FOR ALL
  USING (ctx_rol()='admin' AND tenant_id=ctx_tenant_id())
  WITH CHECK (ctx_rol()='admin' AND tenant_id=ctx_tenant_id());
CREATE POLICY site_release_read ON site_publications FOR SELECT
  USING (is_auth_ctx() AND EXISTS (SELECT FROM tenants t WHERE t.id=tenant_id AND t.site_published AND t.estado='activo'));
GRANT SELECT, INSERT ON site_revisions TO app_rt;
GRANT SELECT, INSERT, UPDATE ON site_publications TO app_rt;

-- El rol public también sirve a la API con clave, que admite otros estados.
-- Limitar solo el contexto de navegación al inventario comercial disponible.
CREATE POLICY site_visible_inventory ON properties AS RESTRICTIVE FOR SELECT USING (
  ctx_rol() <> 'public' OR current_setting('app.public_site',true) IS DISTINCT FROM '1'
  OR (estado='disponible' AND NOT administration_only)
);
