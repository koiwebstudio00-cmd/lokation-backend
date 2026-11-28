-- Migración consolidada para el pase a main. Contiene, en este orden:
--   20261126000000_fic_agent_access
--   20261126010000_fic_persona
--   20261126010100_fic_contract_scope
--   20261126030000_seller_rental_management
--   20261126040000_rental_billing
--   20261126050000_rental_requests
--   20261126060000_request_attachments
--   20261126070000_rental_property_records
--   20261126080000_rental_history
--   20261126090000_rental_settings
--   20261126100000_request_compatibility
--   20261126110000_rental_payer_projection
--   20261126120000_request_recipients
--   20261126130000_contract_document_subject
--   20261126140000_contract_renewal_context

BEGIN;

-- ── 20261126000000_fic_agent_access ──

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

-- ── 20261126010000_fic_persona ──
CREATE TABLE fic_profiles (
 person_id uuid PRIMARY KEY, tenant_id uuid NOT NULL, dni text, cuit text CHECK(cuit ~ '^[0-9]{11}$'),
 whatsapp text, same_phone boolean NOT NULL DEFAULT false, modalidad text CHECK(modalidad IN ('transferencia','efectivo')),
 entidad text, titular text, cuenta text,
 CHECK(modalidad IS DISTINCT FROM 'transferencia' OR (entidad IS NOT NULL AND titular IS NOT NULL AND cuenta IS NOT NULL)),
 FOREIGN KEY(person_id,tenant_id) REFERENCES rental_people(id,tenant_id) ON DELETE CASCADE
);
CREATE TABLE fic_relations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), person_id uuid NOT NULL, property_id uuid NOT NULL, tenant_id uuid NOT NULL,
 caracter text NOT NULL CHECK(caracter IN ('titular','condómino','apoderado','heredero')),
 UNIQUE(person_id,property_id,caracter), UNIQUE(id,person_id,tenant_id),
 FOREIGN KEY(person_id,tenant_id) REFERENCES rental_people(id,tenant_id) ON DELETE CASCADE,
 FOREIGN KEY(property_id,tenant_id) REFERENCES properties(id,tenant_id)
);
CREATE TABLE fic_documents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, person_id uuid NOT NULL, relation_id uuid,
 tipo text NOT NULL CHECK(tipo IN ('identidad','legitimación','ingresos')), nombre text NOT NULL,
 storage_key text NOT NULL UNIQUE, mime text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(person_id,tenant_id) REFERENCES rental_people(id,tenant_id) ON DELETE CASCADE,
 FOREIGN KEY(relation_id,person_id,tenant_id) REFERENCES fic_relations(id,person_id,tenant_id)
);
CREATE TABLE fic_payers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, person_id uuid NOT NULL, contract_id uuid NOT NULL,
 created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), ended_at timestamptz, ended_by uuid, motivo text,
 FOREIGN KEY(person_id,tenant_id) REFERENCES rental_people(id,tenant_id),
 FOREIGN KEY(contract_id,tenant_id) REFERENCES rental_contracts(id,tenant_id),
 FOREIGN KEY(created_by,tenant_id) REFERENCES users(id,tenant_id),
 FOREIGN KEY(ended_by,tenant_id) REFERENCES users(id,tenant_id)
);
CREATE UNIQUE INDEX fic_payer_active ON fic_payers(contract_id,person_id) WHERE ended_at IS NULL;
CREATE INDEX fic_payer_person ON fic_payers(person_id);
CREATE POLICY fic_contract_summary ON rental_contracts FOR SELECT USING (
 current_setting('app.fic_contracts',true)='on' AND ctx_rol()='agente' AND tenant_id=ctx_tenant_id()
 AND EXISTS(SELECT FROM properties p WHERE p.id=property_id AND p.managed AND p.user_id=ctx_user_id())
);
ALTER TABLE fic_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE fic_profiles FORCE ROW LEVEL SECURITY;
REVOKE ALL ON fic_profiles FROM app_rt;
GRANT SELECT,INSERT,UPDATE ON fic_profiles TO app_rt;
CREATE POLICY fic_profiles_access ON fic_profiles USING (tenant_id=ctx_tenant_id() AND ctx_rol() IN ('admin','agente')
 AND EXISTS(SELECT FROM rental_people p WHERE p.id=fic_profiles.person_id AND p.tenant_id=fic_profiles.tenant_id));
ALTER TABLE fic_relations ENABLE ROW LEVEL SECURITY;
ALTER TABLE fic_relations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON fic_relations FROM app_rt;
GRANT SELECT,INSERT ON fic_relations TO app_rt;
CREATE POLICY fic_relations_access ON fic_relations USING (tenant_id=ctx_tenant_id() AND ctx_rol() IN ('admin','agente')
 AND EXISTS(SELECT FROM rental_people p WHERE p.id=fic_relations.person_id AND p.tenant_id=fic_relations.tenant_id) AND EXISTS(SELECT FROM properties i WHERE i.id=property_id AND i.managed AND (ctx_rol()='admin' OR i.user_id=ctx_user_id())));
ALTER TABLE fic_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE fic_documents FORCE ROW LEVEL SECURITY;
REVOKE ALL ON fic_documents FROM app_rt;
GRANT SELECT,INSERT ON fic_documents TO app_rt;
CREATE POLICY fic_documents_access ON fic_documents USING (tenant_id=ctx_tenant_id() AND ctx_rol() IN ('admin','agente')
 AND EXISTS(SELECT FROM rental_people p WHERE p.id=fic_documents.person_id AND p.tenant_id=fic_documents.tenant_id) AND (relation_id IS NULL OR EXISTS(SELECT FROM fic_relations r WHERE r.id=relation_id)));
ALTER TABLE fic_payers ENABLE ROW LEVEL SECURITY;
ALTER TABLE fic_payers FORCE ROW LEVEL SECURITY;
REVOKE ALL ON fic_payers FROM app_rt;
GRANT SELECT,INSERT,UPDATE(ended_at,ended_by,motivo) ON fic_payers TO app_rt;
CREATE POLICY fic_payers_access ON fic_payers USING (tenant_id=ctx_tenant_id() AND ctx_rol() IN ('admin','agente')
 AND EXISTS(SELECT FROM rental_people p WHERE p.id=fic_payers.person_id AND p.tenant_id=fic_payers.tenant_id) AND EXISTS(SELECT FROM rental_contracts c WHERE c.id=contract_id));

-- ── 20261126010100_fic_contract_scope ──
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

-- ── 20261126030000_seller_rental_management ──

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

-- ── 20261126040000_rental_billing ──
ALTER TABLE rental_charges ALTER COLUMN created_by_id DROP NOT NULL,
  ADD COLUMN origin text NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','automatico'));
ALTER TABLE rental_payments ADD COLUMN payer_person_id uuid,
  ADD FOREIGN KEY (payer_person_id,tenant_id) REFERENCES rental_people(id,tenant_id);
-- Keep pre-existing receipts unchanged. Record the actual payer on new receipts.
CREATE FUNCTION rental_period_charges(day date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE affected integer;
BEGIN
  IF public.ctx_rol() IS DISTINCT FROM 'worker' THEN RAISE EXCEPTION 'worker required' USING ERRCODE='42501'; END IF;
  WITH eligible AS (
    SELECT * FROM public.rental_contracts
    WHERE status='vigente' AND start_date <= day AND end_date >= date_trunc('month',day)::date
    ORDER BY id FOR UPDATE
  )
  INSERT INTO public.rental_charges(tenant_id,contract_id,period,due_date,amount,currency,concept,origin)
    SELECT c.tenant_id,c.id,date_trunc('month',day)::date,
      greatest(c.start_date,date_trunc('month',day)::date+c.due_day-1),
      coalesce(a.amount,c.monthly_rent),c.currency,'alquiler','automatico'
    FROM eligible c LEFT JOIN LATERAL (
      SELECT amount FROM public.rental_adjustments WHERE contract_id=c.id AND tenant_id=c.tenant_id
        AND effective_period <= date_trunc('month',day)::date ORDER BY effective_period DESC LIMIT 1
    ) a ON TRUE
    ON CONFLICT (contract_id,period,concept) DO NOTHING;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END $$;
REVOKE ALL ON FUNCTION rental_period_charges(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_period_charges(date) TO app_rt;

CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE rental_contracts ADD CONSTRAINT rental_active_dates
  EXCLUDE USING gist (property_id WITH =, daterange(start_date,end_date,'[]') WITH &&) WHERE (status='vigente');
DROP INDEX rental_contracts_one_active_property_idx;
CREATE VIEW rental_charge_balances WITH (security_invoker=true) AS
 SELECT c.*,coalesce(p.paid,0) AS paid,c.amount-coalesce(p.paid,0) AS balance
 FROM rental_charges c LEFT JOIN LATERAL (
   SELECT sum(amount) AS paid FROM rental_payments WHERE charge_id=c.id AND voided_at IS NULL
 ) p ON TRUE;
GRANT SELECT ON rental_charge_balances TO app_rt;

-- ── 20261126050000_rental_requests ──
CREATE TABLE rental_requests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 number integer NOT NULL,property_id uuid NOT NULL,contract_id uuid, type text NOT NULL CHECK(type IN ('reparacion','reclamo','consulta','otro')),
 title text NOT NULL,priority text NOT NULL DEFAULT 'normal' CHECK(priority IN ('baja','normal','alta','urgente')),
 status text NOT NULL DEFAULT 'nueva' CHECK(status IN ('nueva','en_curso','esperando_cliente','resuelta','cancelada')),
 requested_by_person_id uuid,portal_account_id uuid REFERENCES rental_portal_accounts(id),created_by_user_id uuid,
 assignee_user_id uuid,provider_name text,provider_phone text,cost numeric(14,2) CHECK(cost>=0),cost_currency moneda_enum,
 cost_payer text CHECK(cost_payer IN ('inquilino','propietario','inmobiliaria')),last_message_at timestamptz NOT NULL DEFAULT now(),
 awaiting_team boolean NOT NULL DEFAULT false,resolved_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,tenant_id), UNIQUE(tenant_id,number),
 FOREIGN KEY(property_id,tenant_id) REFERENCES properties(id,tenant_id),
 FOREIGN KEY(contract_id,property_id,tenant_id) REFERENCES rental_contracts(id,property_id,tenant_id),
 FOREIGN KEY(requested_by_person_id,tenant_id) REFERENCES rental_people(id,tenant_id),
 FOREIGN KEY(created_by_user_id,tenant_id) REFERENCES users(id,tenant_id),
 FOREIGN KEY(assignee_user_id,tenant_id) REFERENCES users(id,tenant_id)
);
CREATE TABLE rental_request_messages (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,request_id uuid NOT NULL,
 author_user_id uuid,author_account_id uuid REFERENCES rental_portal_accounts(id),
 kind text NOT NULL DEFAULT 'mensaje' CHECK(kind IN ('mensaje','evento')),body text NOT NULL,internal boolean NOT NULL DEFAULT false,event jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(id,tenant_id),
 FOREIGN KEY(request_id,tenant_id) REFERENCES rental_requests(id,tenant_id) ON DELETE CASCADE,
 FOREIGN KEY(author_user_id,tenant_id) REFERENCES users(id,tenant_id)
);
CREATE TABLE rental_request_attachments(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,message_id uuid NOT NULL,
 storage_key text UNIQUE NOT NULL,mime text NOT NULL,size integer NOT NULL CHECK(size BETWEEN 1 AND 10485760),
 original_name text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(message_id,tenant_id) REFERENCES rental_request_messages(id,tenant_id) ON DELETE CASCADE
);
CREATE INDEX rental_requests_queue ON rental_requests(tenant_id,awaiting_team DESC,last_message_at DESC);
CREATE INDEX rental_message_thread ON rental_request_messages(request_id,created_at,id);

INSERT INTO rental_requests(id,tenant_id,number,property_id,contract_id,type,title,priority,status,portal_account_id,created_by_user_id,
 last_message_at,awaiting_team,resolved_at,created_at)
SELECT id,tenant_id,row_number() OVER(PARTITION BY tenant_id ORDER BY created_at,id),property_id,contract_id,type,title,priority,status,
 account_id,user_id,activity,waiting,resolved,created_at FROM (
 SELECT m.id,m.tenant_id,m.property_id,m.contract_id,'reparacion' AS type,m.title,m.priority::text AS priority,
 CASE m.status::text WHEN 'abierta' THEN 'nueva' WHEN 'en_gestion' THEN 'en_curso' ELSE m.status::text END AS status,
 NULL::uuid AS account_id,m.created_by_id AS user_id,m.updated_at AS activity,false AS waiting,m.resolved_at AS resolved,m.created_at
 FROM maintenance_requests m UNION ALL
 SELECT i.id,i.tenant_id,c.property_id,i.contract_id,i.category,i.title,'normal',
 CASE i.status WHEN 'resuelta' THEN 'resuelta' WHEN 'en_gestion' THEN 'en_curso' ELSE 'nueva' END,i.account_id,NULL,
 coalesce(i.answered_at,i.created_at),i.response IS NULL,CASE WHEN i.status='resuelta' THEN i.answered_at END,i.created_at
 FROM rental_inquiries i JOIN rental_contracts c ON c.id=i.contract_id AND c.tenant_id=i.tenant_id
) legacy;
INSERT INTO rental_request_messages(tenant_id,request_id,author_user_id,body,created_at)
 SELECT tenant_id,id,created_by_id,description,created_at FROM maintenance_requests;
INSERT INTO rental_request_messages(id,tenant_id,request_id,author_user_id,kind,body,internal,event,created_at)
 SELECT id,tenant_id,request_id,actor_id,'evento',note,true,jsonb_build_object('estado',to_state),created_at FROM maintenance_events;
INSERT INTO rental_request_messages(tenant_id,request_id,author_account_id,body,created_at)
 SELECT tenant_id,id,account_id,description,created_at FROM rental_inquiries;
INSERT INTO rental_request_messages(tenant_id,request_id,author_user_id,body,created_at)
 SELECT tenant_id,id,answered_by_id,response,coalesce(answered_at,created_at) FROM rental_inquiries WHERE response IS NOT NULL;
CREATE TABLE rental_request_counters(tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,last_number integer NOT NULL);
INSERT INTO rental_request_counters SELECT tenant_id,max(number) FROM rental_requests GROUP BY tenant_id;
CREATE FUNCTION rental_request_number() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 INSERT INTO public.rental_request_counters VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id)
 DO UPDATE SET last_number=rental_request_counters.last_number+1 RETURNING last_number INTO NEW.number;
 RETURN NEW;
END $$;
CREATE TRIGGER rental_request_number BEFORE INSERT ON rental_requests FOR EACH ROW EXECUTE FUNCTION rental_request_number();
CREATE FUNCTION rental_request_activity() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE public.rental_requests SET last_message_at=greatest(last_message_at,NEW.created_at),
 awaiting_team=CASE WHEN NEW.kind='mensaje' AND NOT NEW.internal THEN NEW.author_account_id IS NOT NULL ELSE awaiting_team END,
 status=CASE WHEN status='nueva' AND NEW.author_user_id IS NOT NULL AND NEW.kind='mensaje' AND NOT NEW.internal
 AND EXISTS(SELECT FROM public.rental_request_messages WHERE request_id=NEW.request_id AND id<>NEW.id) THEN 'en_curso' ELSE status END
 WHERE id=NEW.request_id AND tenant_id=NEW.tenant_id;
 RETURN NEW;
END $$;
CREATE TRIGGER rental_request_activity AFTER INSERT ON rental_request_messages FOR EACH ROW EXECUTE FUNCTION rental_request_activity();
ALTER TABLE rental_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_request_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_request_attachments ENABLE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE ON rental_requests TO app_rt;
GRANT SELECT,INSERT ON rental_request_messages,rental_request_attachments TO app_rt;
CREATE POLICY request_staff ON rental_requests USING (tenant_id=ctx_tenant_id() AND (ctx_rol()='admin' OR seller_rental_property(property_id)));
CREATE POLICY request_portal_read ON rental_requests FOR SELECT USING (tenant_id=ctx_tenant_id() AND portal_account_id=ctx_user_id() AND ctx_rol()='portal' AND portal_contract_role(contract_id) IS NOT NULL);
CREATE POLICY request_portal_create ON rental_requests FOR INSERT WITH CHECK (tenant_id=ctx_tenant_id() AND portal_account_id=ctx_user_id() AND ctx_rol()='portal' AND portal_contract_role(contract_id) IS NOT NULL AND created_by_user_id IS NULL);
CREATE POLICY message_read ON rental_request_messages FOR SELECT USING (tenant_id=ctx_tenant_id() AND (ctx_rol()<>'portal' OR NOT internal)
 AND EXISTS(SELECT FROM rental_requests r WHERE r.id=request_id));
CREATE POLICY message_create ON rental_request_messages FOR INSERT WITH CHECK (tenant_id=ctx_tenant_id() AND EXISTS(SELECT FROM rental_requests r WHERE r.id=request_id)
 AND ((ctx_rol() IN ('admin','agente') AND author_user_id=ctx_user_id() AND author_account_id IS NULL)
 OR (ctx_rol()='portal' AND author_account_id=ctx_user_id() AND author_user_id IS NULL AND NOT internal AND kind='mensaje')));
CREATE POLICY attachment_read ON rental_request_attachments FOR SELECT USING (tenant_id=ctx_tenant_id() AND EXISTS(SELECT FROM rental_request_messages m WHERE m.id=message_id));
CREATE POLICY attachment_create ON rental_request_attachments FOR INSERT WITH CHECK (tenant_id=ctx_tenant_id() AND EXISTS(SELECT FROM rental_request_messages m WHERE m.id=message_id AND (m.author_user_id=ctx_user_id() OR m.author_account_id=ctx_user_id())));

-- ── 20261126060000_request_attachments ──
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

-- ── 20261126070000_rental_property_records ──
CREATE TABLE rental_ownership_versions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,property_id uuid NOT NULL,
 effective_date date NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),created_by uuid NOT NULL,
 UNIQUE(id,tenant_id),UNIQUE(property_id,effective_date),
 FOREIGN KEY(property_id,tenant_id) REFERENCES properties(id,tenant_id) ON DELETE CASCADE,
 FOREIGN KEY(created_by,tenant_id) REFERENCES users(id,tenant_id));
CREATE TABLE rental_owner_shares(tenant_id uuid NOT NULL,version_id uuid NOT NULL,person_id uuid NOT NULL,
 percentage numeric(5,2) NOT NULL CHECK(percentage>0 AND percentage<=100),capacity text NOT NULL,contact boolean NOT NULL DEFAULT false,
 PRIMARY KEY(version_id,person_id), FOREIGN KEY(version_id,tenant_id) REFERENCES rental_ownership_versions(id,tenant_id) ON DELETE CASCADE,
 FOREIGN KEY(person_id,tenant_id) REFERENCES rental_people(id,tenant_id));
CREATE UNIQUE INDEX rental_owner_contact ON rental_owner_shares(version_id) WHERE contact;
CREATE TABLE rental_property_assignments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,property_id uuid NOT NULL,user_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),assigned_by uuid NOT NULL,reason text NOT NULL,
 FOREIGN KEY(property_id,tenant_id) REFERENCES properties(id,tenant_id) ON DELETE CASCADE,FOREIGN KEY(user_id,tenant_id) REFERENCES users(id,tenant_id),
 FOREIGN KEY(assigned_by,tenant_id) REFERENCES users(id,tenant_id));
CREATE TABLE rental_fee_categories(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 name text NOT NULL,percentage numeric(5,2) NOT NULL CHECK(percentage BETWEEN 0 AND 100),active boolean NOT NULL DEFAULT true,
 UNIQUE(tenant_id,name),UNIQUE(id,tenant_id));
ALTER TABLE properties ADD COLUMN rental_fee_category_id uuid, ADD FOREIGN KEY(rental_fee_category_id,tenant_id) REFERENCES rental_fee_categories(id,tenant_id);
ALTER TABLE rental_ownership_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_owner_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_property_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_fee_categories ENABLE ROW LEVEL SECURITY;
GRANT SELECT,INSERT ON rental_ownership_versions,rental_owner_shares,rental_property_assignments TO app_rt;
GRANT SELECT,INSERT,UPDATE ON rental_fee_categories TO app_rt;
GRANT UPDATE(rental_fee_category_id) ON properties TO app_rt;
CREATE POLICY ownership_scope ON rental_ownership_versions USING(tenant_id=ctx_tenant_id() AND (ctx_rol()='admin' OR seller_rental_property(property_id)))
 WITH CHECK(tenant_id=ctx_tenant_id() AND created_by=ctx_user_id() AND (ctx_rol()='admin' OR seller_rental_property(property_id)));
CREATE POLICY shares_scope ON rental_owner_shares USING(tenant_id=ctx_tenant_id() AND EXISTS(SELECT FROM rental_ownership_versions WHERE id=version_id));
CREATE POLICY assignments_read ON rental_property_assignments FOR SELECT USING(tenant_id=ctx_tenant_id() AND (ctx_rol()='admin' OR seller_rental_property(property_id)));
CREATE POLICY assignments_write ON rental_property_assignments FOR INSERT WITH CHECK(tenant_id=ctx_tenant_id() AND ctx_rol()='admin' AND assigned_by=ctx_user_id());
CREATE POLICY fees_admin ON rental_fee_categories USING(tenant_id=ctx_tenant_id() AND ctx_rol()='admin');
CREATE FUNCTION rental_initial_assignee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NEW.assignee_user_id IS NULL THEN
 SELECT u.id INTO NEW.assignee_user_id FROM public.rental_property_assignments a JOIN public.users u ON u.id=a.user_id
 WHERE a.property_id=NEW.property_id AND a.tenant_id=NEW.tenant_id AND u.estado='activo' ORDER BY a.created_at DESC,a.id DESC LIMIT 1;
 IF NEW.assignee_user_id IS NULL THEN SELECT id INTO NEW.assignee_user_id FROM public.users WHERE tenant_id=NEW.tenant_id
 AND rol='admin' AND estado='activo' ORDER BY id LIMIT 1; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER rental_initial_assignee BEFORE INSERT ON rental_requests FOR EACH ROW EXECUTE FUNCTION rental_initial_assignee();

-- ── 20261126080000_rental_history ──
ALTER TABLE rental_contract_events DROP CONSTRAINT rental_contract_events_action_check;
ALTER TABLE fic_payers ADD COLUMN relationship text;
ALTER TABLE rental_contracts ADD COLUMN deposit numeric(14,2) CHECK(deposit>=0);
GRANT UPDATE(deposit) ON rental_contracts TO app_rt;
CREATE FUNCTION rental_change_payer(cid uuid,pid uuid,relationship_text text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE tid uuid := public.ctx_tenant_id(); uid uuid := public.ctx_user_id(); source public.rental_contracts;
BEGIN
 SELECT * INTO source FROM public.rental_contracts WHERE id=cid AND tenant_id=tid FOR UPDATE;
 IF NOT FOUND OR NOT (public.ctx_rol()='admin' OR public.fic_owns_managed_property(source.property_id)) THEN RAISE EXCEPTION 'Contrato no disponible'; END IF;
 IF pid IS NOT NULL AND NOT EXISTS(SELECT FROM public.rental_people p JOIN public.fic_profiles f ON f.person_id=p.id
 WHERE p.id=pid AND p.tenant_id=tid AND f.cuit IS NOT NULL AND (public.ctx_rol()='admin' OR p.created_by_id=uid)) THEN RAISE EXCEPTION 'Pagador no disponible'; END IF;
 UPDATE public.fic_payers SET ended_at=now(),ended_by=uid,motivo='Cambio de pagador' WHERE contract_id=cid AND ended_at IS NULL AND person_id IS DISTINCT FROM pid;
 IF pid IS NOT NULL THEN INSERT INTO public.fic_payers(tenant_id,contract_id,person_id,created_by,relationship)
 VALUES(tid,cid,pid,uid,relationship_text) ON CONFLICT DO NOTHING; END IF;
END $$;
REVOKE ALL ON FUNCTION rental_change_payer(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_change_payer(uuid,uuid,text) TO app_rt;
CREATE FUNCTION rental_operation_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r jsonb; cid uuid; actor uuid; event_type text;
BEGIN
 r=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
 actor=public.ctx_user_id(); IF actor IS NULL OR public.ctx_rol() NOT IN ('admin','agente') THEN RETURN NULL; END IF;
 cid=(r->>'contract_id')::uuid;event_type=TG_ARGV[0];
 IF TG_TABLE_NAME='rental_payments' THEN SELECT contract_id INTO cid FROM public.rental_charges WHERE id=(r->>'charge_id')::uuid;
 IF TG_OP='UPDATE' THEN event_type='cobro_revertido';END IF; END IF;
 IF TG_TABLE_NAME='rental_service_accounts' THEN SELECT id INTO cid FROM public.rental_contracts WHERE property_id=(r->>'property_id')::uuid AND status='vigente' ORDER BY start_date DESC LIMIT 1; END IF;
 IF cid IS NOT NULL THEN INSERT INTO public.rental_contract_events(tenant_id,contract_id,actor_id,action,details)
 VALUES((r->>'tenant_id')::uuid,cid,actor,event_type,jsonb_build_object('registro',coalesce(r->>'id',r->>'person_id'),'operacion',TG_OP)); END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER rental_payment_event AFTER INSERT OR UPDATE ON rental_payments FOR EACH ROW EXECUTE FUNCTION rental_operation_event('cobro');
CREATE TRIGGER rental_adjustment_event AFTER INSERT ON rental_adjustments FOR EACH ROW EXECUTE FUNCTION rental_operation_event('ajuste');
CREATE TRIGGER rental_settlement_event AFTER INSERT OR UPDATE ON rental_settlements FOR EACH ROW EXECUTE FUNCTION rental_operation_event('pago_propietario');
CREATE TRIGGER rental_guarantor_event AFTER INSERT OR DELETE ON rental_guarantors FOR EACH ROW EXECUTE FUNCTION rental_operation_event('garantes');
CREATE TRIGGER rental_payer_event AFTER INSERT OR UPDATE ON fic_payers FOR EACH ROW EXECUTE FUNCTION rental_operation_event('pagador');
CREATE TRIGGER rental_service_event AFTER INSERT OR UPDATE ON rental_service_accounts FOR EACH ROW EXECUTE FUNCTION rental_operation_event('servicios');

-- ── 20261126090000_rental_settings ──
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

-- ── 20261126100000_request_compatibility ──
-- Conservar los originales para cotejo. Los consumidores anteriores operan sobre
-- proyecciones del hilo, con las mismas políticas que el resto del módulo.
ALTER TABLE maintenance_events RENAME TO maintenance_events_archivo;
ALTER TABLE maintenance_requests RENAME TO maintenance_requests_archivo;
ALTER TABLE rental_inquiries RENAME TO rental_inquiries_archivo;
CREATE FUNCTION rental_archive_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Archivo histórico de sólo lectura'; END $$;
CREATE TRIGGER archive_write BEFORE INSERT OR UPDATE OR DELETE ON maintenance_events_archivo FOR EACH ROW EXECUTE FUNCTION rental_archive_immutable();
CREATE TRIGGER archive_write BEFORE INSERT OR UPDATE OR DELETE ON maintenance_requests_archivo FOR EACH ROW EXECUTE FUNCTION rental_archive_immutable();
CREATE TRIGGER archive_write BEFORE INSERT OR UPDATE OR DELETE ON rental_inquiries_archivo FOR EACH ROW EXECUTE FUNCTION rental_archive_immutable();

CREATE FUNCTION rental_old_status(s text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE s WHEN 'nueva' THEN 'abierta' WHEN 'en_curso' THEN 'en_gestion' WHEN 'esperando_cliente' THEN 'en_gestion' ELSE s END
$$;
CREATE FUNCTION rental_new_status(s text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE s WHEN 'abierta' THEN 'nueva' WHEN 'en_gestion' THEN 'en_curso' ELSE s END
$$;
CREATE VIEW maintenance_requests WITH (security_invoker=true) AS
 SELECT r.id,r.tenant_id,r.property_id,r.contract_id,r.created_by_user_id AS created_by_id,r.title,
 coalesce((SELECT body FROM rental_request_messages WHERE request_id=r.id AND kind='mensaje' ORDER BY created_at,id LIMIT 1),'') AS description,
 r.priority::maintenance_priority AS priority,rental_old_status(r.status)::maintenance_status AS status,
 r.created_at,r.last_message_at AS updated_at,r.resolved_at FROM rental_requests r WHERE r.type='reparacion' AND r.created_by_user_id IS NOT NULL;
CREATE VIEW maintenance_events WITH (security_invoker=true) AS
 SELECT m.id,m.tenant_id,m.request_id,m.author_user_id AS actor_id,(m.event->>'from_state')::maintenance_status AS from_state,
 rental_old_status(coalesce(m.event->>'estado',m.event->>'status'))::maintenance_status AS to_state,m.body AS note,m.created_at
 FROM rental_request_messages m JOIN maintenance_requests r ON r.id=m.request_id
 WHERE m.kind='evento' AND coalesce(m.event->>'estado',m.event->>'status') IS NOT NULL AND m.author_user_id IS NOT NULL;
CREATE VIEW rental_inquiries WITH (security_invoker=true) AS
 SELECT r.id,r.tenant_id,r.contract_id,r.portal_account_id AS account_id,r.type AS category,r.title,
 coalesce((SELECT body FROM rental_request_messages WHERE request_id=r.id AND kind='mensaje' AND NOT internal ORDER BY created_at,id LIMIT 1),'') AS description,
 rental_old_status(r.status) AS status,reply.body AS response,reply.author_user_id AS answered_by_id,reply.created_at AS answered_at,r.created_at
 FROM rental_requests r LEFT JOIN LATERAL (SELECT m.* FROM rental_request_messages m WHERE m.request_id=r.id AND m.kind='mensaje' AND NOT m.internal AND m.author_user_id IS NOT NULL ORDER BY m.created_at DESC,m.id DESC LIMIT 1) reply ON true
 WHERE r.portal_account_id IS NOT NULL;

CREATE FUNCTION rental_legacy_write() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE pid uuid;
BEGIN
 IF TG_OP='INSERT' THEN
   NEW.id:=coalesce(NEW.id,gen_random_uuid()); NEW.created_at:=coalesce(NEW.created_at,now());
   IF TG_TABLE_NAME='maintenance_events' THEN
     INSERT INTO rental_request_messages(id,tenant_id,request_id,author_user_id,kind,internal,body,event,created_at)
     VALUES(NEW.id,NEW.tenant_id,NEW.request_id,NEW.actor_id,'evento',true,NEW.note,jsonb_build_object('estado',NEW.to_state,'from_state',NEW.from_state),NEW.created_at);
   ELSIF TG_TABLE_NAME='maintenance_requests' THEN
     NEW.status:=coalesce(NEW.status,'abierta'); NEW.priority:=coalesce(NEW.priority,'normal'); NEW.updated_at:=coalesce(NEW.updated_at,NEW.created_at);
     INSERT INTO rental_requests(id,tenant_id,property_id,contract_id,type,title,priority,status,created_by_user_id,created_at,last_message_at)
     VALUES(NEW.id,NEW.tenant_id,NEW.property_id,NEW.contract_id,'reparacion',NEW.title,NEW.priority::text,rental_new_status(NEW.status::text),NEW.created_by_id,NEW.created_at,NEW.updated_at);
     INSERT INTO rental_request_messages(tenant_id,request_id,author_user_id,body,created_at) VALUES(NEW.tenant_id,NEW.id,NEW.created_by_id,NEW.description,NEW.created_at);
   ELSE
     SELECT property_id INTO STRICT pid FROM rental_contracts WHERE id=NEW.contract_id AND tenant_id=NEW.tenant_id;
     NEW.status:=coalesce(NEW.status,'abierta');
     INSERT INTO rental_requests(id,tenant_id,property_id,contract_id,type,title,status,portal_account_id,created_at,last_message_at)
     VALUES(NEW.id,NEW.tenant_id,pid,NEW.contract_id,NEW.category,NEW.title,rental_new_status(NEW.status),NEW.account_id,NEW.created_at,NEW.created_at);
     INSERT INTO rental_request_messages(tenant_id,request_id,author_account_id,body,created_at) VALUES(NEW.tenant_id,NEW.id,NEW.account_id,NEW.description,NEW.created_at);
     IF NEW.response IS NOT NULL THEN
       INSERT INTO rental_request_messages(tenant_id,request_id,author_user_id,body,created_at) VALUES(NEW.tenant_id,NEW.id,NEW.answered_by_id,NEW.response,coalesce(NEW.answered_at,now()));
     END IF;
   END IF;
 ELSIF TG_TABLE_NAME='maintenance_requests' THEN
   UPDATE rental_requests SET status=rental_new_status(NEW.status::text),resolved_at=NEW.resolved_at,last_message_at=now() WHERE id=OLD.id;
 ELSE
   INSERT INTO rental_request_messages(tenant_id,request_id,author_user_id,body) VALUES(OLD.tenant_id,OLD.id,NEW.answered_by_id,NEW.response);
   UPDATE rental_requests SET status=rental_new_status(NEW.status),resolved_at=CASE WHEN NEW.status='resuelta' THEN now() END WHERE id=OLD.id;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER compatibility INSTEAD OF INSERT OR UPDATE ON maintenance_requests FOR EACH ROW EXECUTE FUNCTION rental_legacy_write();
CREATE TRIGGER compatibility INSTEAD OF INSERT ON maintenance_events FOR EACH ROW EXECUTE FUNCTION rental_legacy_write();
CREATE TRIGGER compatibility INSTEAD OF INSERT OR UPDATE ON rental_inquiries FOR EACH ROW EXECUTE FUNCTION rental_legacy_write();
GRANT SELECT,INSERT,UPDATE ON maintenance_requests,rental_inquiries TO app_rt;
GRANT SELECT,INSERT ON maintenance_events TO app_rt;

-- ── 20261126110000_rental_payer_projection ──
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

-- ── 20261126120000_request_recipients ──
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

-- ── 20261126130000_contract_document_subject ──
-- La persona a la que se refiere un documento compartido es independiente
-- del vínculo del legajo privado y de los permisos de descarga.
ALTER TABLE rental_documents ADD COLUMN subject_person_id uuid;
ALTER TABLE rental_documents ADD CONSTRAINT rental_document_subject_tenant
 FOREIGN KEY(subject_person_id,tenant_id) REFERENCES rental_people(id,tenant_id);
GRANT UPDATE(subject_person_id) ON rental_documents TO app_rt;

-- ── 20261126140000_contract_renewal_context ──
CREATE FUNCTION rental_renewal_context() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE source public.rental_contracts;
BEGIN
 IF NEW.renewed_from_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO STRICT source FROM public.rental_contracts WHERE id=NEW.renewed_from_id AND tenant_id=NEW.tenant_id AND property_id=NEW.property_id
 AND owner_person_id=NEW.owner_person_id AND tenant_person_id=NEW.tenant_person_id;
 IF TG_WHEN='BEFORE' THEN
   NEW.deposit:=source.deposit;
 ELSE
   INSERT INTO public.fic_payers(tenant_id,contract_id,person_id,created_by,relationship)
   SELECT NEW.tenant_id,NEW.id,f.person_id,NEW.created_by_id,f.relationship FROM public.fic_payers f
   WHERE f.tenant_id=NEW.tenant_id AND f.contract_id=source.id AND f.ended_at IS NULL;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER rental_renew_deposit BEFORE INSERT ON rental_contracts FOR EACH ROW WHEN(NEW.renewed_from_id IS NOT NULL) EXECUTE FUNCTION rental_renewal_context();
CREATE TRIGGER rental_renew_payer AFTER INSERT ON rental_contracts FOR EACH ROW WHEN(NEW.renewed_from_id IS NOT NULL) EXECUTE FUNCTION rental_renewal_context();

COMMIT;
