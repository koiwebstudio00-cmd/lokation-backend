BEGIN;

-- Only transactions serving the rental management API enable this scope.
CREATE FUNCTION seller_rental_property(property_uuid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT public.ctx_rol() = 'agente'
    AND current_setting('app.rental_management', true) = 'on'
    AND EXISTS (SELECT FROM public.properties p WHERE p.id = property_uuid
      AND p.tenant_id = public.ctx_tenant_id() AND p.user_id = public.ctx_user_id());
$$;

CREATE FUNCTION seller_rental_contract(contract_uuid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT FROM public.rental_contracts c WHERE c.id = contract_uuid
    AND c.tenant_id = public.ctx_tenant_id() AND public.seller_rental_property(c.property_id));
$$;

REVOKE ALL ON FUNCTION seller_rental_property(uuid), seller_rental_contract(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seller_rental_property(uuid), seller_rental_contract(uuid) TO app_rt;

-- A contract can involve clients created by the administrator. Its API only
-- projects their contractual identity. Client directory and FIC keep their own scope.
CREATE POLICY seller_contract_party_read ON rental_people FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente'
  AND current_setting('app.rental_management', true) = 'on'
  AND EXISTS (SELECT FROM rental_contracts c WHERE c.tenant_id = rental_people.tenant_id
    AND rental_people.id IN (c.owner_person_id, c.tenant_person_id) AND seller_rental_property(c.property_id))
);

CREATE POLICY seller_read ON rental_contracts FOR SELECT USING (tenant_id = ctx_tenant_id() AND seller_rental_property(property_id));
CREATE POLICY seller_create ON rental_contracts FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND seller_rental_property(property_id) AND created_by_id = ctx_user_id() AND status = 'borrador'
);
CREATE POLICY seller_update ON rental_contracts FOR UPDATE USING (
  tenant_id = ctx_tenant_id() AND seller_rental_property(property_id)
) WITH CHECK (
  tenant_id = ctx_tenant_id() AND seller_rental_property(property_id)
);

CREATE POLICY seller_read ON rental_contract_events FOR SELECT USING (tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id));
CREATE POLICY seller_create ON rental_contract_events FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id) AND actor_id = ctx_user_id()
);

CREATE POLICY seller_read ON rental_terms FOR SELECT USING (tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id));
CREATE POLICY seller_create ON rental_terms FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id) AND created_by_id = ctx_user_id()
);

CREATE POLICY seller_read ON rental_adjustments FOR SELECT USING (tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id));
CREATE POLICY seller_create ON rental_adjustments FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id) AND created_by_id = ctx_user_id()
);

CREATE POLICY seller_read ON rental_guarantors FOR SELECT USING (tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id));
CREATE POLICY seller_create ON rental_guarantors FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id)
);

CREATE POLICY seller_read ON rental_charges FOR SELECT USING (tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id));
CREATE POLICY seller_create ON rental_charges FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id) AND created_by_id = ctx_user_id()
);

CREATE POLICY seller_read ON rental_payments FOR SELECT USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND EXISTS (SELECT FROM rental_charges ch WHERE ch.id = charge_id AND seller_rental_contract(ch.contract_id)));
CREATE POLICY seller_create ON rental_payments FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND EXISTS (SELECT FROM rental_charges ch WHERE ch.id = charge_id AND seller_rental_contract(ch.contract_id)) AND created_by_id = ctx_user_id() AND voided_at IS NULL
);
CREATE POLICY seller_update ON rental_payments FOR UPDATE USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND EXISTS (SELECT FROM rental_charges ch WHERE ch.id = charge_id AND seller_rental_contract(ch.contract_id)) AND voided_at IS NULL
) WITH CHECK (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND EXISTS (SELECT FROM rental_charges ch WHERE ch.id = charge_id AND seller_rental_contract(ch.contract_id)) AND voided_by_id = ctx_user_id() AND voided_at IS NOT NULL
);

CREATE POLICY seller_read ON rental_settlements FOR SELECT USING (tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id));
CREATE POLICY seller_create ON rental_settlements FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id) AND created_by_id = ctx_user_id() AND status = 'preparada' AND EXISTS (SELECT FROM rental_charges ch WHERE ch.id = charge_id AND ch.contract_id = rental_settlements.contract_id)
);
CREATE POLICY seller_update ON rental_settlements FOR UPDATE USING (
  tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id) AND status = 'preparada'
) WITH CHECK (
  tenant_id = ctx_tenant_id() AND seller_rental_contract(contract_id) AND ((status = 'pagada' AND paid_by_id = ctx_user_id()) OR (status = 'cancelada' AND cancelled_by_id = ctx_user_id()))
);

ALTER TABLE rental_contracts ADD COLUMN renewed_from_id uuid,
  ADD CONSTRAINT rental_renewal_source_fk FOREIGN KEY (renewed_from_id, tenant_id)
    REFERENCES rental_contracts(id, tenant_id),
  ADD CONSTRAINT rental_renewal_once UNIQUE (renewed_from_id);
COMMIT;
