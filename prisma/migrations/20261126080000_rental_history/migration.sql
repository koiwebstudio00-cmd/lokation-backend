BEGIN;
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
COMMIT;
