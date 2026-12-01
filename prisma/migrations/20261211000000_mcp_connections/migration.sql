CREATE TABLE mcp_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  issuer text NOT NULL,
  resource text NOT NULL,
  client_id text NOT NULL,
  client_name text NOT NULL,
  scopes text[] NOT NULL,
  user_auth_version integer NOT NULL,
  tenant_auth_version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  FOREIGN KEY (user_id, tenant_id) REFERENCES users(id, tenant_id)
    ON UPDATE RESTRICT ON DELETE CASCADE
);

CREATE INDEX mcp_connections_user_id_tenant_id_idx ON mcp_connections(user_id, tenant_id);
ALTER TABLE mcp_connections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mcp_connections FROM PUBLIC, app_rt;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON mcp_connections TO app_rt;

CREATE POLICY mcp_connections_read ON mcp_connections FOR SELECT USING (
  ctx_rol() = 'admin' AND user_id = ctx_user_id() AND tenant_id = ctx_tenant_id()
);
CREATE POLICY mcp_connections_create ON mcp_connections FOR INSERT WITH CHECK (
  ctx_rol() = 'admin' AND user_id = ctx_user_id() AND tenant_id = ctx_tenant_id()
  AND revoked_at IS NULL
);
CREATE POLICY mcp_connections_revoke ON mcp_connections FOR UPDATE USING (
  ctx_rol() = 'admin' AND user_id = ctx_user_id() AND tenant_id = ctx_tenant_id()
  AND revoked_at IS NULL
) WITH CHECK (
  ctx_rol() = 'admin' AND user_id = ctx_user_id() AND tenant_id = ctx_tenant_id()
  AND revoked_at IS NOT NULL
);
