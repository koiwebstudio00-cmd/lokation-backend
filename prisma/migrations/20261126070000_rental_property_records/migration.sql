BEGIN;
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
COMMIT;
