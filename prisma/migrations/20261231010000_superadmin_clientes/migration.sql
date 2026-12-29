-- Ficha comercial de cada inmobiliaria, solo para la plataforma. Va aparte de
-- `tenants`: esa fila la lee completa el panel de la inmobiliaria.
BEGIN;

CREATE TABLE clientes (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  responsable text,
  telefono text,
  email citext,
  origen text,
  baja_at timestamptz,
  baja_motivo text CHECK (baja_motivo IN ('precio', 'no_lo_usa', 'otro_sistema', 'cierre', 'falta_de_pago', 'otro')),
  baja_detalle text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((baja_at IS NULL) = (baja_motivo IS NULL))
);
CREATE TABLE cliente_notas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  autor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  texto text NOT NULL CHECK (length(texto) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cliente_notas_tenant ON cliente_notas(tenant_id, created_at DESC);
ALTER TABLE clientes ENABLE ROW LEVEL SECURITY;
ALTER TABLE cliente_notas ENABLE ROW LEVEL SECURITY;
CREATE POLICY clientes_plataforma ON clientes FOR ALL USING (is_super_admin()) WITH CHECK (is_super_admin());
CREATE POLICY cliente_notas_plataforma ON cliente_notas FOR ALL USING (is_super_admin()) WITH CHECK (is_super_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON clientes, cliente_notas TO app_rt;

-- Qué cambió en cada acción: [{campo, antes, despues}] o datos sueltos.
ALTER TABLE platform_audit ADD COLUMN detalle jsonb NOT NULL DEFAULT '{}';
CREATE INDEX platform_audit_fecha ON platform_audit(created_at DESC, id);

-- El archivo histórico de Alquileres es de solo lectura, salvo al borrar la inmobiliaria.
CREATE OR REPLACE FUNCTION rental_archive_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND to_jsonb(OLD)->>'tenant_id' = current_setting('cubiko.borrado', true) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Archivo histórico de sólo lectura';
END $$;

-- Mientras se borra una inmobiliaria no se anota su actividad: también se borra.
DO $$
DECLARE t record; libre text := $s$coalesce(current_setting('cubiko.borrado', true), '') = ''$s$;
BEGIN
  FOR t IN SELECT tgname, tgrelid::regclass AS tabla, pg_get_triggerdef(oid) AS definicion FROM pg_trigger
    WHERE NOT tgisinternal AND tgfoid IN ('rental_activity_log'::regproc, 'rental_person_history_log'::regproc, 'vault_audit_change'::regproc)
  LOOP
    EXECUTE format('DROP TRIGGER %I ON %s', t.tgname, t.tabla);
    EXECUTE CASE WHEN strpos(t.definicion, ' WHEN (') > 0
      THEN replace(replace(t.definicion, ' WHEN (', ' WHEN (' || libre || ' AND ('), ') EXECUTE FUNCTION ', ')) EXECUTE FUNCTION ')
      ELSE replace(t.definicion, ' EXECUTE FUNCTION ', ' WHEN (' || libre || ') EXECUTE FUNCTION ') END;
  END LOOP;
END $$;

-- Borra una inmobiliaria con todos sus datos: a los 90 días de la baja, o si nadie llegó a entrar.
CREATE FUNCTION borrar_inmobiliaria(inmobiliaria uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE tabla text; filas integer; borradas integer; trabadas text[];
BEGIN
  IF NOT is_super_admin() THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM users WHERE tenant_id = inmobiliaria)
    AND NOT EXISTS (SELECT 1 FROM clientes WHERE tenant_id = inmobiliaria AND baja_at <= now() - interval '90 days') THEN
    RAISE EXCEPTION 'La inmobiliaria todavía no se puede borrar' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('cubiko.borrado', inmobiliaria::text, true);
  DELETE FROM channel_webhook_events e USING channel_accounts c
    WHERE c.tenant_id = inmobiliaria AND strpos(e.payload::text, c.zernio_account_id) > 0;
  -- Las tablas se apuntan entre sí: se repasan hasta que no queda ninguna fila.
  LOOP
    borradas := 0; trabadas := '{}';
    FOR tabla IN SELECT c.relname FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
      WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace
    LOOP
      BEGIN
        EXECUTE format('DELETE FROM %I WHERE tenant_id = $1', tabla) USING inmobiliaria;
        GET DIAGNOSTICS filas = ROW_COUNT; borradas := borradas + filas;
      EXCEPTION WHEN integrity_constraint_violation THEN trabadas := trabadas || (tabla || ': ' || SQLERRM);
      END;
    END LOOP;
    EXIT WHEN borradas = 0;
  END LOOP;
  IF cardinality(trabadas) > 0 THEN RAISE EXCEPTION 'Quedaron datos sin borrar: %', array_to_string(trabadas, '; '); END IF;
  DELETE FROM tenants WHERE id = inmobiliaria;
END $$;
REVOKE ALL ON FUNCTION borrar_inmobiliaria(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION borrar_inmobiliaria(uuid) TO app_rt;

COMMIT;
