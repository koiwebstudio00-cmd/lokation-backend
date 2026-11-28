-- B-1: un contrato rescindido también queda cerrado con fecha (closed_at).
-- Las filas existentes ya cumplen la regla nueva: no se modifican datos.
BEGIN;
ALTER TABLE rental_contracts DROP CONSTRAINT rental_contracts_closed_state_check;
ALTER TABLE rental_contracts ADD CONSTRAINT rental_contracts_closed_state_check CHECK (
  (status IN ('finalizado', 'rescindido') AND closed_at IS NOT NULL)
  OR (status NOT IN ('finalizado', 'rescindido') AND closed_at IS NULL)
);
COMMIT;
