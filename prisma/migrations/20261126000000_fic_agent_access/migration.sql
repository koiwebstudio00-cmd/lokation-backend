BEGIN;

UPDATE rental_people
SET roles = CASE WHEN 'propietario' = ANY(roles)
  THEN array_remove(roles, 'vendedor'::rental_person_role)
  ELSE array_replace(roles, 'vendedor'::rental_person_role, 'propietario'::rental_person_role)
END
WHERE 'vendedor' = ANY(roles);

ALTER TABLE rental_people ADD CONSTRAINT rental_people_active_categories
  CHECK (NOT ('vendedor' = ANY(roles)));

CREATE POLICY fic_agent_read ON rental_people FOR SELECT USING (
  ctx_rol() = 'agente' AND tenant_id = ctx_tenant_id() AND created_by_id = ctx_user_id()
);
CREATE POLICY fic_agent_create ON rental_people FOR INSERT WITH CHECK (
  ctx_rol() = 'agente' AND tenant_id = ctx_tenant_id() AND created_by_id = ctx_user_id()
);
CREATE POLICY fic_agent_edit ON rental_people FOR UPDATE USING (
  ctx_rol() = 'agente' AND tenant_id = ctx_tenant_id() AND created_by_id = ctx_user_id()
) WITH CHECK (
  ctx_rol() = 'agente' AND tenant_id = ctx_tenant_id() AND created_by_id = ctx_user_id()
);

CREATE POLICY fic_agent_private_inventory ON properties AS RESTRICTIVE FOR SELECT USING (
  NOT administration_only OR ctx_rol() <> 'agente' OR user_id = ctx_user_id()
);
COMMIT;
