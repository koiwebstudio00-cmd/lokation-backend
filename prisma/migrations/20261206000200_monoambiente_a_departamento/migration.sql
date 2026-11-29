-- Formulario único de propiedades, fase 1 (3/3): monoambiente deja de ser un tipo.
-- Plan: docs/PLAN_FORM_UNICO_Y_PWA.md (repo raíz).
--
-- Un monoambiente es un departamento con `dormitorios = 0`. El valor
-- `monoambiente` queda en `tipo_enum` (Postgres no deja quitarlo sin recrear el
-- tipo), pero la API, el panel y los filtros dejan de ofrecerlo.
--
-- Las que tienen dormitorios > 0 NO se tocan: son datos contradictorios y se
-- corrigen a mano. Antes de migrar en producción, guardar la lista para poder
-- revertir (y, después de migrar, la misma consulta lista las que quedaron):
--   select id, tenant_id, titulo, dormitorios from properties
--   where tipo = 'monoambiente';

DO $$
DECLARE
  pendientes integer;
BEGIN
  SELECT count(*) INTO pendientes
  FROM properties
  WHERE tipo = 'monoambiente' AND dormitorios > 0;

  IF pendientes > 0 THEN
    RAISE NOTICE 'Monoambientes con dormitorios > 0 sin migrar (revisar a mano): %', pendientes;
  END IF;
END $$;

-- `updated_at` no se toca a propósito: no es un cambio hecho por una persona.
-- Se apaga solo ese trigger durante el UPDATE (el del slug es de INSERT y el
-- slug no cambia: las URLs viejas siguen andando). Corre con el rol dueño, sin
-- contexto, así que el trigger del responsable no interviene.
ALTER TABLE properties DISABLE TRIGGER trg_properties_updated_at;

UPDATE properties
SET tipo = 'departamento',
    dormitorios = 0
WHERE tipo = 'monoambiente'
  AND (dormitorios IS NULL OR dormitorios = 0);

ALTER TABLE properties ENABLE TRIGGER trg_properties_updated_at;
