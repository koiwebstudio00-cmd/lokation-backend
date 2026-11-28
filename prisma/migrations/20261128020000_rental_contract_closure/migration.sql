-- Plan de Alquileres B-1 y B-2: rescisión y eliminación de borradores.
-- No modifica filas existentes: los contratos finalizados antes de su fecha de
-- fin siguen como `finalizado` hasta revisarlos con datos reales.
BEGIN;

ALTER TABLE rental_contracts
  ADD COLUMN termination_date date,
  ADD COLUMN terminated_by text CHECK (terminated_by IN ('inquilino', 'propietario', 'mutuo')),
  ADD COLUMN termination_reason text CHECK (length(trim(termination_reason)) BETWEEN 5 AND 1000),
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by_id uuid REFERENCES users(id),
  ADD COLUMN delete_reason text CHECK (length(trim(delete_reason)) BETWEEN 5 AND 1000);

ALTER TABLE rental_contracts
  ADD CONSTRAINT rental_contracts_rescission_data CHECK (
    status <> 'rescindido' OR (termination_date IS NOT NULL AND terminated_by IS NOT NULL AND termination_reason IS NOT NULL)
  ),
  ADD CONSTRAINT rental_contracts_deleted_draft CHECK (
    deleted_at IS NULL OR (status = 'borrador' AND deleted_by_id IS NOT NULL AND delete_reason IS NOT NULL)
  );

CREATE INDEX rental_contracts_tenant_deleted_idx ON rental_contracts (tenant_id) WHERE deleted_at IS NOT NULL;

GRANT UPDATE (termination_date, terminated_by, termination_reason, deleted_at, deleted_by_id, delete_reason)
  ON rental_contracts TO app_rt;

-- A-2: el vendedor solo elimina los borradores que cargó. Restringe, no amplía,
-- lo que ya permite seller_update.
CREATE POLICY seller_delete_own ON rental_contracts AS RESTRICTIVE FOR UPDATE
  USING (true)
  WITH CHECK (ctx_rol() <> 'agente' OR deleted_at IS NULL OR created_by_id = ctx_user_id());

COMMIT;
