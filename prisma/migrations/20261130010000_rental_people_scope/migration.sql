BEGIN;

-- Personas de Alquileres (plan §6.8, B-8). El Vendedor ve las personas que
-- cargó (fic_agent_read) y las que participan en contratos de inmuebles que
-- cargó: inquilino, propietario del contrato, garante, pagador habitual o
-- titular con porcentaje en la titularidad del inmueble. Solo dentro de la API
-- de Alquileres (app.rental_management = 'on'). No modifica datos.
CREATE FUNCTION seller_rental_person(person_uuid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT public.ctx_rol() = 'agente'
    AND current_setting('app.rental_management', true) = 'on'
    AND (
      EXISTS (SELECT FROM public.rental_contracts c
        WHERE c.tenant_id = public.ctx_tenant_id() AND person_uuid IN (c.owner_person_id, c.tenant_person_id)
          AND public.seller_rental_property(c.property_id))
      OR EXISTS (SELECT FROM public.rental_guarantors g JOIN public.rental_contracts c ON c.id = g.contract_id
        WHERE g.person_id = person_uuid AND c.tenant_id = public.ctx_tenant_id() AND public.seller_rental_property(c.property_id))
      OR EXISTS (SELECT FROM public.fic_payers f JOIN public.rental_contracts c ON c.id = f.contract_id
        WHERE f.person_id = person_uuid AND f.ended_at IS NULL AND c.tenant_id = public.ctx_tenant_id()
          AND public.seller_rental_property(c.property_id))
      OR EXISTS (SELECT FROM public.rental_owner_shares s JOIN public.rental_ownership_versions v ON v.id = s.version_id
        WHERE s.person_id = person_uuid AND v.tenant_id = public.ctx_tenant_id() AND public.seller_rental_property(v.property_id))
    );
$$;
REVOKE ALL ON FUNCTION seller_rental_person(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seller_rental_person(uuid) TO app_rt;

DROP POLICY seller_contract_party_read ON rental_people;
CREATE POLICY seller_contract_party_read ON rental_people FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND seller_rental_person(id)
);

COMMIT;
