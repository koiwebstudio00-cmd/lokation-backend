BEGIN;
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
COMMIT;
