-- Permiso acotado a la columna y a las expensas del contrato administrado.
GRANT UPDATE (amount) ON rental_charges TO app_rt;
CREATE POLICY rental_building_expenses_update ON rental_charges FOR UPDATE USING (
  tenant_id = ctx_tenant_id() AND lower(trim(concept)) = 'expensas'
  AND (ctx_rol() = 'admin' OR seller_rental_contract(contract_id))
  AND period >= date_trunc('month', now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date
);

-- Las políticas de lectura de los cobros consultan rental_charges. Hacer esta
-- comprobación en un trigger evita una referencia circular entre las políticas.
CREATE FUNCTION check_building_expense_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.rental_contracts WHERE id = OLD.contract_id AND status = 'vigente')
    OR EXISTS (SELECT FROM public.rental_payments WHERE charge_id = OLD.id) THEN
    RAISE EXCEPTION 'Sólo se pueden corregir expensas pendientes de un contrato vigente' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_building_expense_update BEFORE UPDATE OF amount ON rental_charges
  FOR EACH ROW WHEN (lower(trim(OLD.concept)) = 'expensas') EXECUTE FUNCTION check_building_expense_update();
