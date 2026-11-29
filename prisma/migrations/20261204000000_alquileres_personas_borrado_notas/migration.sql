-- Plan 2 de Alquileres §2.2 y §3.5: personas eliminadas, notas internas y
-- borrado definitivo.
--
-- - Eliminar (lógico): la persona sale de las listas y buscadores y queda en
--   «Eliminadas». Los contratos anteriores la siguen nombrando. Lo hace el
--   Admin o el Vendedor que la cargó; no si tiene contratos vigentes o
--   borradores (lo valida la API).
-- - Borrar definitivamente: solo Admin, solo una persona ya eliminada y sin
--   historial que la referencie. Si tiene historial, se usa «Suprimir datos».
-- - Notas internas de la persona: las ve y escribe el equipo que ve a la
--   persona; las edita o elimina quien las escribió o el Admin. El portal no
--   las ve.
-- No modifica datos existentes.
BEGIN;

ALTER TABLE rental_people
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by_id uuid REFERENCES users(id),
  ADD COLUMN delete_reason text,
  ADD CONSTRAINT rental_people_deleted_check CHECK (
    (deleted_at IS NULL AND deleted_by_id IS NULL AND delete_reason IS NULL)
    OR (deleted_at IS NOT NULL AND deleted_by_id IS NOT NULL AND length(trim(delete_reason)) BETWEEN 5 AND 1000));
GRANT UPDATE (deleted_at, deleted_by_id, delete_reason) ON rental_people TO app_rt;
CREATE INDEX rental_people_deleted_idx ON rental_people (tenant_id, deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE rental_person_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  person_id uuid NOT NULL,
  author_id uuid NOT NULL REFERENCES users(id),
  body text NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deleted_at timestamptz,
  deleted_by_id uuid REFERENCES users(id),
  FOREIGN KEY (person_id, tenant_id) REFERENCES rental_people(id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX rental_person_notes_person_idx ON rental_person_notes (person_id, created_at DESC) WHERE deleted_at IS NULL;
ALTER TABLE rental_person_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_person_notes FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON rental_person_notes TO app_rt;
GRANT UPDATE (body, updated_at, deleted_at, deleted_by_id) ON rental_person_notes TO app_rt;

CREATE POLICY team_read ON rental_person_notes FOR SELECT
  USING (tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin', 'agente')
    AND EXISTS (SELECT FROM rental_people p WHERE p.id = person_id));
CREATE POLICY team_create ON rental_person_notes FOR INSERT
  WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin', 'agente') AND author_id = ctx_user_id()
    AND deleted_at IS NULL AND EXISTS (SELECT FROM rental_people p WHERE p.id = person_id));
CREATE POLICY author_edit ON rental_person_notes FOR UPDATE
  USING (tenant_id = ctx_tenant_id() AND deleted_at IS NULL AND (ctx_rol() = 'admin' OR author_id = ctx_user_id())
    AND EXISTS (SELECT FROM rental_people p WHERE p.id = person_id))
  WITH CHECK (tenant_id = ctx_tenant_id() AND (ctx_rol() = 'admin' OR author_id = ctx_user_id()));

CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_person_notes
  FOR EACH ROW EXECUTE FUNCTION rental_activity_log();

-- El historial de datos personales no se escribe en un borrado definitivo.
CREATE OR REPLACE FUNCTION rental_person_history_log() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  o jsonb := to_jsonb(OLD);
  n jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(NEW) END;
  fields text[] := CASE TG_TABLE_NAME
    WHEN 'rental_people' THEN ARRAY['nombre', 'email', 'telefono', 'roles']
    ELSE ARRAY['dni', 'cuit', 'whatsapp', 'same_phone', 'modalidad', 'entidad', 'titular', 'cuenta'] END;
  k text; a record;
BEGIN
  IF current_setting('rental.suppress', true) = 'on' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' AND coalesce(current_setting('rental.bulk', true), '') <> '' THEN RETURN NULL; END IF;
  SELECT * INTO a FROM public.rental_activity_actor((o->>'tenant_id')::uuid);
  FOREACH k IN ARRAY fields LOOP
    IF TG_OP = 'DELETE' OR coalesce(o->k, 'null'::jsonb) IS DISTINCT FROM coalesce(n->k, 'null'::jsonb) THEN
      CONTINUE WHEN TG_OP = 'DELETE' AND coalesce(o->k, 'null'::jsonb) = 'null'::jsonb;
      INSERT INTO public.rental_person_history (tenant_id, person_id, source, field, old_value, actor_type, actor_id, actor_name)
      VALUES ((o->>'tenant_id')::uuid,
        CASE TG_TABLE_NAME WHEN 'rental_people' THEN (o->>'id')::uuid ELSE (o->>'person_id')::uuid END,
        CASE TG_TABLE_NAME WHEN 'rental_people' THEN 'persona' ELSE 'ficha' END,
        k, o->>k, a.kind, a.actor, a.label);
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

-- Borra definitivamente una persona eliminada sin historial. Si algo la
-- referencia (contratos, cobros, garantías, titularidad, solicitudes,
-- captaciones, documentos o portal), falla con 23503 y no borra nada.
-- Devuelve las claves de almacenamiento de los documentos de su ficha.
CREATE FUNCTION rental_person_purge(pid uuid, motivo text) RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  tid uuid := public.ctx_tenant_id();
  p public.rental_people;
BEGIN
  IF public.ctx_rol() NOT IN ('admin', 'super_admin') OR tid IS NULL THEN
    RAISE EXCEPTION 'Solo el administrador puede borrar definitivamente' USING ERRCODE = '42501';
  END IF;
  IF length(trim(coalesce(motivo, ''))) < 5 THEN RAISE EXCEPTION 'Indicá el motivo' USING ERRCODE = '22023'; END IF;
  SELECT * INTO p FROM public.rental_people WHERE id = pid AND tenant_id = tid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Persona no disponible' USING ERRCODE = 'P0002'; END IF;
  IF p.deleted_at IS NULL THEN RAISE EXCEPTION 'Primero hay que eliminar a la persona' USING ERRCODE = '23514'; END IF;

  PERFORM set_config('rental.bulk', jsonb_build_object('table', 'rental_people',
    'action', 'persona.borrado_definitivo', 'summary', 'Borró definitivamente a ' || p.nombre,
    'reason', trim(motivo))::text, true);
  DELETE FROM public.rental_person_notes WHERE person_id = pid AND tenant_id = tid;
  DELETE FROM public.rental_person_history WHERE person_id = pid AND tenant_id = tid;
  RETURN QUERY DELETE FROM public.fic_documents WHERE person_id = pid AND tenant_id = tid RETURNING storage_key;
  DELETE FROM public.rental_people WHERE id = pid;
END $$;
REVOKE ALL ON FUNCTION rental_person_purge(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_person_purge(uuid, text) TO app_rt;

COMMIT;
