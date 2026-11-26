BEGIN;
-- La persona a la que se refiere un documento compartido es independiente
-- del vínculo del legajo privado y de los permisos de descarga.
ALTER TABLE rental_documents ADD COLUMN subject_person_id uuid;
ALTER TABLE rental_documents ADD CONSTRAINT rental_document_subject_tenant
 FOREIGN KEY(subject_person_id,tenant_id) REFERENCES rental_people(id,tenant_id);
GRANT UPDATE(subject_person_id) ON rental_documents TO app_rt;
COMMIT;
