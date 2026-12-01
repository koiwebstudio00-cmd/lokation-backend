ALTER TABLE tenants ADD COLUMN mcp_reads_enabled boolean NOT NULL DEFAULT false;
CREATE TABLE mcp_tool_calls (
  id uuid PRIMARY KEY,
  connection_id uuid NOT NULL,
  user_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  client_id text NOT NULL,
  tool text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('ok','denied','invalid_input','failed')),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mcp_tool_calls_tenant_id_created_at_idx ON mcp_tool_calls (tenant_id, created_at);
ALTER TABLE mcp_tool_calls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mcp_tool_calls FROM PUBLIC, app_rt;
GRANT SELECT, INSERT ON mcp_tool_calls TO app_rt;
CREATE POLICY mcp_calls_read ON mcp_tool_calls FOR SELECT USING (
  ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id() AND user_id = ctx_user_id()
);
CREATE POLICY mcp_calls_insert ON mcp_tool_calls FOR INSERT WITH CHECK (
  ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id() AND user_id = ctx_user_id()
  AND EXISTS (SELECT 1 FROM mcp_connections mc WHERE mc.id = connection_id AND mc.client_id = mcp_tool_calls.client_id
    AND mc.user_id = mcp_tool_calls.user_id AND mc.tenant_id = mcp_tool_calls.tenant_id)
);
