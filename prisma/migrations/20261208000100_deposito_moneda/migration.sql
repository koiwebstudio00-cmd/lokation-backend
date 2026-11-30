-- El depósito puede estar en otra moneda que el alquiler (ej. alquiler en USD,
-- depósito en ARS). NULL = la moneda del contrato (contratos anteriores).
ALTER TABLE rental_contracts ADD COLUMN deposit_currency moneda_enum;
GRANT UPDATE(deposit_currency) ON rental_contracts TO app_rt;

-- La renovación copia el depósito y también su moneda.
CREATE OR REPLACE FUNCTION rental_renewal_context() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE source public.rental_contracts;
BEGIN
 IF NEW.renewed_from_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO STRICT source FROM public.rental_contracts WHERE id=NEW.renewed_from_id AND tenant_id=NEW.tenant_id AND property_id=NEW.property_id
 AND owner_person_id=NEW.owner_person_id AND tenant_person_id=NEW.tenant_person_id;
 IF TG_WHEN='BEFORE' THEN
   NEW.deposit:=source.deposit;
   NEW.deposit_currency:=source.deposit_currency;
 ELSE
   INSERT INTO public.fic_payers(tenant_id,contract_id,person_id,created_by,relationship)
   SELECT NEW.tenant_id,NEW.id,f.person_id,NEW.created_by_id,f.relationship FROM public.fic_payers f
   WHERE f.tenant_id=NEW.tenant_id AND f.contract_id=source.id AND f.ended_at IS NULL;
 END IF;
 RETURN NEW;
END $$;
