BEGIN;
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
COMMIT;
