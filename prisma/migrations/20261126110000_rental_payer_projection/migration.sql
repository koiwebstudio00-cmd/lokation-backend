BEGIN;
-- La identidad contractual permite registrar el cobro sin abrir la ficha fiscal.
CREATE FUNCTION rental_contract_payers(cid uuid)
RETURNS TABLE(id uuid,person_id uuid,nombre text,created_at timestamptz,ended_at timestamptz,motivo text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT f.id,f.person_id,p.nombre,f.created_at,f.ended_at,f.motivo FROM public.fic_payers f
 JOIN public.rental_people p ON p.id=f.person_id AND p.tenant_id=f.tenant_id
 WHERE f.tenant_id=public.ctx_tenant_id() AND f.contract_id=cid
 AND (public.ctx_rol()='admin' OR public.seller_rental_contract(cid))
$$;
REVOKE ALL ON FUNCTION rental_contract_payers(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_contract_payers(uuid) TO app_rt;
COMMIT;
