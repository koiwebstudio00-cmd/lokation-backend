BEGIN;
-- set_updated_at se ejecuta después de crm_sincronizar. La proyección inicial
-- debe conservar updated_at íntegro, incluidos los microsegundos históricos.
DROP TRIGGER trg_leads_updated_at ON leads;
CREATE TRIGGER trg_leads_updated_at BEFORE UPDATE ON leads FOR EACH ROW
  WHEN (OLD.etapa IS NOT NULL OR NOT NEW.etapa_estimada OR NEW.estado <> OLD.estado
    OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to OR NEW.updated_at IS DISTINCT FROM OLD.updated_at)
  EXECUTE FUNCTION set_updated_at();
COMMIT;
