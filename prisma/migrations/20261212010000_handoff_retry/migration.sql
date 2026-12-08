ALTER TABLE handoffs ADD COLUMN reintentar_at timestamptz;

CREATE INDEX handoffs_proxima_revision_idx ON handoffs
  (tenant_id, COALESCE(reintentar_at, vence_at, asignado_at), id)
  WHERE resultado = 'pendiente' AND reasignable;

-- El revisor anterior podía cerrar el último intento aunque no hubiera reemplazo.
-- Recuperar sólo el intento inequívocamente vigente de una consulta abierta.
UPDATE handoffs h SET resultado = 'pendiente'
FROM conversations c JOIN leads l ON l.id = c.lead_id AND l.tenant_id = c.tenant_id
WHERE h.conversation_id = c.id AND h.tenant_id = c.tenant_id
  AND h.resultado = 'timeout_reasignado' AND h.reasignable AND h.tomado_at IS NULL
  AND c.estado = 'esperando_humano' AND c.vendedor_id = h.vendedor_id
  AND l.assigned_to = h.vendedor_id AND l.tomado_at IS NULL AND l.estado IN ('nueva','en_contacto')
  AND NOT EXISTS (SELECT 1 FROM handoffs otro WHERE otro.conversation_id = c.id
    AND otro.id <> h.id AND (otro.asignado_at >= h.asignado_at OR otro.resultado = 'pendiente'));

CREATE FUNCTION notify_handoff_sin_reemplazo() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO notifications(tenant_id, user_id, title, body, href)
  SELECT c.tenant_id, u.id, 'Derivación sin reemplazo',
    'Venció el plazo de toma. La consulta sigue pendiente con el último vendedor asignado.',
    '/consultas/' || c.lead_id
  FROM conversations c JOIN users u ON u.tenant_id = c.tenant_id
  WHERE c.id = NEW.conversation_id AND c.tenant_id = NEW.tenant_id
    AND u.rol = 'admin' AND u.estado = 'activo' AND u.deleted_at IS NULL;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION notify_handoff_sin_reemplazo() FROM PUBLIC;
CREATE TRIGGER handoff_sin_reemplazo AFTER UPDATE OF reintentar_at ON handoffs
  FOR EACH ROW WHEN (OLD.reintentar_at IS NULL AND NEW.reintentar_at IS NOT NULL
    AND NEW.resultado = 'pendiente' AND NEW.reasignable)
  EXECUTE FUNCTION notify_handoff_sin_reemplazo();
