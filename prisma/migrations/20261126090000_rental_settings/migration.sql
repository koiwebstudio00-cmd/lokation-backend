BEGIN;
CREATE FUNCTION rental_property_fee(pid uuid) RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT f.percentage FROM public.properties p JOIN public.rental_fee_categories f ON f.id=p.rental_fee_category_id AND f.tenant_id=p.tenant_id
 WHERE p.id=pid AND p.tenant_id=public.ctx_tenant_id() AND (public.ctx_rol()='admin' OR public.seller_rental_property(p.id))
$$;
REVOKE ALL ON FUNCTION rental_property_fee(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_property_fee(uuid) TO app_rt;
CREATE POLICY rental_seller_services_read ON rental_service_accounts FOR SELECT USING(tenant_id=ctx_tenant_id() AND seller_rental_property(property_id));
CREATE POLICY rental_seller_services_insert ON rental_service_accounts FOR INSERT WITH CHECK(tenant_id=ctx_tenant_id() AND seller_rental_property(property_id) AND created_by_id=ctx_user_id());
CREATE POLICY rental_seller_services_update ON rental_service_accounts FOR UPDATE USING(tenant_id=ctx_tenant_id() AND seller_rental_property(property_id));
GRANT UPDATE(type,provider,account_number,meter_number,holder_name,visibility) ON rental_service_accounts TO app_rt;
COMMIT;
