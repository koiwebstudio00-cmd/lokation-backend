BEGIN;
-- La política del portal en properties ya consulta rental_contracts. Esta función
-- comprueba sólo la autoría del inmueble sin volver a entrar en esa política.
CREATE FUNCTION fic_owns_managed_property(inmueble uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
 SELECT public.ctx_rol()='agente' AND EXISTS (
   SELECT FROM public.properties WHERE id=inmueble AND managed
     AND tenant_id=public.ctx_tenant_id() AND user_id=public.ctx_user_id()
 );
$$;
REVOKE ALL ON FUNCTION fic_owns_managed_property(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fic_owns_managed_property(uuid) TO app_rt;
ALTER POLICY fic_contract_summary ON rental_contracts USING (
 current_setting('app.fic_contracts',true)='on' AND tenant_id=ctx_tenant_id()
 AND fic_owns_managed_property(property_id)
);
COMMIT;
