-- El tablero, los movimientos y la ficha editable dejan de ser un piloto: están
-- disponibles para todas las inmobiliarias. Los recordatorios y sus avisos al
-- equipo siguen siendo una preferencia de cada una y arrancan encendidos.
ALTER TABLE tenants
  ALTER COLUMN crm_automatizaciones SET DEFAULT true,
  ALTER COLUMN crm_avisos SET DEFAULT true;

-- Quien ya eligió sus reglas en Configuración conserva su elección.
UPDATE tenants t SET crm_automatizaciones=true, crm_avisos=true
WHERE NOT EXISTS (SELECT FROM crm_politicas p WHERE p.tenant_id=t.id);

DROP TRIGGER crm_pausar ON tenants;
CREATE TRIGGER crm_pausar AFTER UPDATE OF crm_avisos,crm_automatizaciones,estado ON tenants
  FOR EACH ROW WHEN (NOT NEW.crm_avisos OR NOT NEW.crm_automatizaciones OR NEW.estado<>'activo')
  EXECUTE FUNCTION crm_pausar();

ALTER POLICY ediciones_alta ON lead_ficha_ediciones WITH CHECK (
 tenant_id=ctx_tenant_id() AND actor_id=ctx_user_id() AND ctx_rol() IN ('admin','agente')
 AND EXISTS (SELECT FROM tenants t WHERE t.id=tenant_id AND t.estado='activo')
 AND EXISTS (SELECT FROM leads l WHERE l.id=lead_id AND l.estado NOT IN ('ganada','perdida')
    AND (ctx_rol()='admin' OR l.assigned_to=ctx_user_id()))
 AND (busqueda_id IS NULL OR EXISTS (SELECT FROM martina_busquedas b WHERE b.id=busqueda_id
    AND b.lead_id=lead_ficha_ediciones.lead_id AND NOT b.principal))
 AND (conversation_id IS NULL OR EXISTS (SELECT FROM conversations c WHERE c.id=conversation_id
    AND c.lead_id=lead_ficha_ediciones.lead_id))
);

-- crm_programar, crm_resolver y crm_entrega: misma definición sin la condición del piloto.
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT pg_get_functiondef(p.oid) AS definicion FROM pg_proc p
    WHERE p.pronamespace='public'::regnamespace AND p.prosrc LIKE '%crm_escritura AND %'
  LOOP
    EXECUTE regexp_replace(f.definicion, '(t\.)?crm_escritura AND ', '', 'g');
  END LOOP;
  IF EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
      AND p.prosrc ~ 'crm_(lectura|escritura|ficha_editable)') THEN
    RAISE EXCEPTION 'Quedan funciones que dependen del piloto del CRM.';
  END IF;
END $$;

ALTER TABLE tenants DROP COLUMN crm_lectura, DROP COLUMN crm_escritura, DROP COLUMN crm_ficha_editable;
