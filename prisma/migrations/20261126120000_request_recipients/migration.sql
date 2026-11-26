BEGIN;
CREATE FUNCTION rental_request_recipient(pid uuid,cid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT public.ctx_rol()='portal' AND EXISTS(SELECT FROM public.rental_portal_accesses a
 JOIN public.rental_contracts c ON c.id=cid AND c.tenant_id=a.tenant_id
 WHERE a.tenant_id=public.ctx_tenant_id() AND a.account_id=public.ctx_user_id() AND a.active
 AND a.person_id=pid AND pid IN(c.tenant_person_id,c.owner_person_id))
$$;
REVOKE ALL ON FUNCTION rental_request_recipient(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_request_recipient(uuid,uuid) TO app_rt;
CREATE POLICY request_recipient_read ON rental_requests FOR SELECT USING (
 tenant_id=ctx_tenant_id() AND rental_request_recipient(requested_by_person_id,contract_id));
CREATE OR REPLACE FUNCTION request_notice_address(request_uuid uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT CASE WHEN public.ctx_rol()='portal' AND (r.portal_account_id=public.ctx_user_id() OR public.rental_request_recipient(r.requested_by_person_id,r.contract_id)) AND public.portal_contract_role(r.contract_id) IS NOT NULL
 THEN coalesce(u.email,(SELECT email FROM public.users WHERE tenant_id=r.tenant_id AND estado='activo' AND rol='admin' ORDER BY id LIMIT 1))
 WHEN public.ctx_rol()='admin' OR public.seller_rental_property(r.property_id) THEN coalesce(a.email,p.email) END
 FROM public.rental_requests r LEFT JOIN public.users u ON u.id=r.assignee_user_id AND u.estado='activo'
 LEFT JOIN public.rental_portal_accounts a ON a.id=r.portal_account_id LEFT JOIN public.rental_people p ON p.id=r.requested_by_person_id AND p.tenant_id=r.tenant_id
 WHERE r.tenant_id=public.ctx_tenant_id() AND r.id=request_uuid
$$;
COMMIT;
