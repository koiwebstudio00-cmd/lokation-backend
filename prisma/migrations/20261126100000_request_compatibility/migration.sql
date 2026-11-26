BEGIN;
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
COMMIT;
