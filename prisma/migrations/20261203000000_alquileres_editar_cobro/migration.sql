-- Plan 2 de Alquileres §3.3: editar un cobro.
--
-- Se pueden cambiar la fecha, el medio, la referencia, la nota y quién pagó de
-- un cobro vigente (no revertido), en el lote y en sus aplicaciones a cada
-- cargo. El importe y los períodos no se editan: para eso se revierte.
-- Quién edita: Admin y el Vendedor sobre sus contratos, igual que revertir.
-- No modifica datos existentes.
BEGIN;

GRANT UPDATE (paid_at, method, reference, note, payer_person_id) ON rental_payment_batches TO app_rt;
GRANT UPDATE (paid_at, method, reference, note, payer_person_id) ON rental_payments TO app_rt;

CREATE POLICY admin_edit ON rental_payment_batches FOR UPDATE
  USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin' AND voided_at IS NULL)
  WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin' AND voided_at IS NULL);
CREATE POLICY seller_edit ON rental_payment_batches FOR UPDATE
  USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND seller_rental_contract(contract_id) AND voided_at IS NULL)
  WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND seller_rental_contract(contract_id) AND voided_at IS NULL);

CREATE POLICY admin_edit ON rental_payments FOR UPDATE
  USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin' AND voided_at IS NULL)
  WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin' AND voided_at IS NULL);
CREATE POLICY seller_edit ON rental_payments FOR UPDATE
  USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND voided_at IS NULL
    AND EXISTS (SELECT FROM rental_charges ch WHERE ch.id = rental_payments.charge_id AND seller_rental_contract(ch.contract_id)))
  WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND voided_at IS NULL
    AND EXISTS (SELECT FROM rental_charges ch WHERE ch.id = rental_payments.charge_id AND seller_rental_contract(ch.contract_id)));

COMMIT;
