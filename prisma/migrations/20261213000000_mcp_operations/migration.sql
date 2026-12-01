ALTER TABLE tenants ADD COLUMN mcp_drafts_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN mcp_actions_enabled boolean NOT NULL DEFAULT false;
CREATE TABLE mcp_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), connection_id uuid NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL, user_id uuid NOT NULL, request_key uuid NOT NULL, tool text NOT NULL, fingerprint text NOT NULL,
  payload jsonb NOT NULL, preview jsonb, result jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','denied')),
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id, tenant_id, request_key)
);
CREATE INDEX mcp_operations_tenant_id_user_id_created_at_idx ON mcp_operations(tenant_id,user_id,created_at);
ALTER TABLE mcp_operations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mcp_operations FROM PUBLIC, app_rt;
GRANT SELECT, INSERT, UPDATE(preview, result, status) ON mcp_operations TO app_rt;
CREATE POLICY mcp_ops_owner ON mcp_operations USING (
  ctx_rol()='admin' AND tenant_id=ctx_tenant_id() AND user_id=ctx_user_id()
) WITH CHECK (
  ctx_rol()='admin' AND tenant_id=ctx_tenant_id() AND user_id=ctx_user_id()
  AND EXISTS (SELECT 1 FROM mcp_connections c WHERE c.id=connection_id AND c.tenant_id=mcp_operations.tenant_id AND c.user_id=mcp_operations.user_id AND c.revoked_at IS NULL)
);
ALTER TABLE mcp_tool_calls ADD COLUMN operation_id uuid, ADD COLUMN error_code text;
