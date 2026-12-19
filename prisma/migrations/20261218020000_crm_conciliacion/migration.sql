-- Cierre de la expansión. En bases grandes se puede adelantar la carga con
-- crm:conciliar entre ambas migraciones, confirmando cada lote por separado.
BEGIN;
DO $$
BEGIN
  WHILE crm_importar_lote(500) > 0 LOOP END LOOP;
  IF EXISTS (
    SELECT FROM leads l LEFT JOIN lead_movimientos m
      ON (m.tenant_id,m.lead_id,m.version)=(l.tenant_id,l.id,l.etapa_version)
    WHERE l.etapa IS NULL OR m.etapa IS DISTINCT FROM l.etapa OR l.estado<>crm_estado(l.etapa)
  ) THEN RAISE EXCEPTION 'CRM: quedan consultas sin conciliar. Reintentar la carga histórica.'; END IF;
END $$;
ALTER TABLE leads VALIDATE CONSTRAINT crm_compatibilidad;
ALTER TABLE leads ALTER COLUMN etapa SET NOT NULL, ALTER COLUMN etapa_desde SET NOT NULL;
COMMIT;
