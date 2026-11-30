-- El día de vencimiento puede ser del 1 al 30. En meses más cortos (febrero)
-- vence el último día del mes.
ALTER TABLE rental_contracts DROP CONSTRAINT rental_contracts_due_day_check;
ALTER TABLE rental_contracts ADD CONSTRAINT rental_contracts_due_day_check CHECK (due_day BETWEEN 1 AND 30);

CREATE OR REPLACE FUNCTION rental_period_charges(day date) RETURNS integer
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
      greatest(c.start_date,least(date_trunc('month',day)::date+c.due_day-1,
        (date_trunc('month',day)+interval '1 month - 1 day')::date)),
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
