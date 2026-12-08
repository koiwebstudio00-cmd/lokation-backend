-- Las versiones anteriores siguen pudiendo crear derivaciones. Para ellas la
-- aplicación conserva el cálculo por calendario a partir de asignado_at.
ALTER TABLE handoffs ADD COLUMN vence_at timestamptz;
ALTER TABLE handoffs ADD CONSTRAINT handoffs_vencimiento_valido
  CHECK (vence_at IS NULL OR (reasignable AND vence_at >= asignado_at));

CREATE INDEX handoffs_pendientes_vencimiento_idx
  ON handoffs (tenant_id, vence_at, asignado_at)
  WHERE resultado = 'pendiente' AND reasignable;
