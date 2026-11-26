BEGIN;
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
COMMIT;
