BEGIN;
CREATE TABLE rental_request_uploads(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 actor_id uuid NOT NULL,actor_role text NOT NULL,storage_key text NOT NULL UNIQUE,mime text NOT NULL,
 size integer NOT NULL CHECK(size BETWEEN 1 AND 10485760),original_name text NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE rental_request_uploads ENABLE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,DELETE ON rental_request_uploads TO app_rt;
CREATE POLICY own_uploads ON rental_request_uploads USING(tenant_id=ctx_tenant_id() AND actor_id=ctx_user_id() AND actor_role=ctx_rol());
CREATE FUNCTION request_notice_address(request_uuid uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT CASE WHEN public.ctx_rol()='portal' AND r.portal_account_id=public.ctx_user_id() AND public.portal_contract_role(r.contract_id) IS NOT NULL
   THEN coalesce(u.email,(SELECT email FROM public.users WHERE tenant_id=r.tenant_id AND estado='activo' AND rol='admin' ORDER BY id LIMIT 1))
   WHEN public.ctx_rol()='admin' OR public.seller_rental_property(r.property_id) THEN coalesce(a.email,p.email) END
 FROM public.rental_requests r LEFT JOIN public.users u ON u.id=r.assignee_user_id AND u.estado='activo'
 LEFT JOIN public.rental_portal_accounts a ON a.id=r.portal_account_id LEFT JOIN public.rental_people p ON p.id=r.requested_by_person_id
 WHERE r.tenant_id=public.ctx_tenant_id() AND r.id=request_uuid
$$;
REVOKE ALL ON FUNCTION request_notice_address(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION request_notice_address(uuid) TO app_rt;
COMMIT;
