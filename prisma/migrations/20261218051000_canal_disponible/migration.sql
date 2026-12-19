-- El vendedor no tiene acceso a las credenciales de channel_accounts.
-- Devolver solo la disponibilidad de la cuenta para su conversación vigente.
CREATE FUNCTION crm_canal_activo(chat uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public AS $$
  SELECT EXISTS (
    SELECT FROM conversations c JOIN leads l ON l.id=c.lead_id AND l.tenant_id=c.tenant_id
    JOIN channel_accounts a ON a.id=c.channel_account_id AND a.tenant_id=c.tenant_id
    WHERE c.id=chat AND c.tenant_id=ctx_tenant_id() AND a.estado='activa'
      AND (ctx_rol()='admin' OR (ctx_rol()='agente' AND c.vendedor_id=ctx_user_id() AND l.assigned_to=ctx_user_id()))
  )
$$;
REVOKE ALL ON FUNCTION crm_canal_activo(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_canal_activo(uuid) TO app_rt;
