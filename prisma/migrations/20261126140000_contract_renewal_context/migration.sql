BEGIN;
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
