-- Plan 2 de Alquileres §2.2: borrado definitivo.
--
-- Solo Admin (o Super admin) borra definitivamente, y solo lo que ya está
-- eliminado lógicamente. La base lo valida en rental_contract_purge(), que
-- corre como dueño: app_rt sigue sin permiso de DELETE sobre los contratos.
-- El registro de actividad no se borra: queda una entrada con los valores
-- anteriores (enmascarados) del contrato.
-- No modifica datos existentes.
BEGIN;

CREATE OR REPLACE FUNCTION public.rental_activity_log()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  o jsonb := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  r jsonb := coalesce(n, o);
  skip text[] := ARRAY['id', 'tenant_id', 'created_at', 'updated_at', 'token_hash', 'password_hash', 'storage_key', 'idempotency_key', 'search_vector'];
  diff jsonb := '{}'::jsonb;
  k text;
  ctx jsonb;
  suppressing boolean := current_setting('rental.suppress', true) = 'on';
  bulk jsonb;
  tid uuid := (r->>'tenant_id')::uuid;
  d record; a record;
  cid uuid; pid uuid; per uuid;
BEGIN
  FOR k IN SELECT jsonb_object_keys(coalesce(o, '{}'::jsonb) || coalesce(n, '{}'::jsonb)) LOOP
    CONTINUE WHEN k = ANY (skip);
    IF coalesce(o->k, 'null'::jsonb) IS DISTINCT FROM coalesce(n->k, 'null'::jsonb) THEN
      diff := diff || jsonb_build_object(k, jsonb_build_object(
        'antes', coalesce(public.rental_activity_mask(k, o->k), 'null'::jsonb),
        'despues', coalesce(public.rental_activity_mask(k, n->k), 'null'::jsonb)));
    END IF;
  END LOOP;
  IF TG_OP = 'UPDATE' AND diff = '{}'::jsonb THEN RETURN NULL; END IF;

  SELECT * INTO d FROM public.rental_activity_default(TG_TABLE_NAME, TG_OP, o, n);
  BEGIN
    ctx := nullif(current_setting('rental.activity', true), '')::jsonb;
  EXCEPTION WHEN others THEN ctx := NULL;
  END;
  BEGIN
    bulk := nullif(current_setting('rental.bulk', true), '')::jsonb;
  EXCEPTION WHEN others THEN bulk := NULL;
  END;
  IF bulk IS NOT NULL AND suppressing IS NOT TRUE THEN
    -- Borrado definitivo: solo la fila principal deja una entrada, con sus
    -- valores anteriores enmascarados. Lo que se borra en cascada no se anota.
    IF TG_TABLE_NAME IS DISTINCT FROM bulk->>'table' THEN RETURN NULL; END IF;
    ctx := bulk;
  ELSIF suppressing THEN
    -- En una supresión, todo lo que se borra o anonimiza queda como una sola
    -- acción y sin valores.
    diff := '{}'::jsonb;
    ctx := jsonb_build_object('action', 'persona.datos_suprimidos',
      'summary', 'Suprimió los datos personales de una persona', 'reason', ctx->>'reason');
  ELSIF ctx IS NOT NULL AND ctx->>'table' IS DISTINCT FROM TG_TABLE_NAME THEN
    ctx := NULL;
  END IF;

  -- Vínculos para filtrar desde cada ficha.
  cid := CASE TG_TABLE_NAME WHEN 'rental_contracts' THEN (r->>'id')::uuid ELSE (r->>'contract_id')::uuid END;
  IF TG_TABLE_NAME = 'rental_payments' THEN
    SELECT contract_id INTO cid FROM public.rental_charges WHERE id = (r->>'charge_id')::uuid;
  END IF;
  IF TG_TABLE_NAME = 'rental_payment_attachments' THEN
    SELECT coalesce((SELECT contract_id FROM public.rental_payment_batches WHERE id = (r->>'batch_id')::uuid),
      (SELECT contract_id FROM public.rental_settlements WHERE id = (r->>'settlement_id')::uuid)) INTO cid;
  END IF;
  per := CASE TG_TABLE_NAME
    WHEN 'rental_people' THEN (r->>'id')::uuid
    WHEN 'rental_contracts' THEN (r->>'tenant_person_id')::uuid
    WHEN 'rental_payments' THEN (r->>'payer_person_id')::uuid
    WHEN 'rental_payment_batches' THEN (r->>'payer_person_id')::uuid
    ELSE (r->>'person_id')::uuid END;
  pid := (r->>'property_id')::uuid;
  IF TG_TABLE_NAME = 'rental_owner_shares' THEN
    SELECT property_id INTO pid FROM public.rental_ownership_versions WHERE id = (r->>'version_id')::uuid;
  END IF;
  IF pid IS NULL AND cid IS NOT NULL THEN
    SELECT property_id INTO pid FROM public.rental_contracts WHERE id = cid;
  END IF;
  -- Servicios sin contrato en la tabla: se vincula el contrato vigente, si hay.
  IF cid IS NULL AND TG_TABLE_NAME = 'rental_service_accounts' AND pid IS NOT NULL THEN
    SELECT id INTO cid FROM public.rental_contracts WHERE property_id = pid AND status = 'vigente'
      ORDER BY start_date DESC LIMIT 1;
  END IF;

  SELECT * INTO a FROM public.rental_activity_actor(tid);

  INSERT INTO public.rental_activity (tenant_id, actor_type, actor_id, actor_name, action, entity_type, entity_id,
    contract_id, property_id, person_id, summary, changes, reason)
  VALUES (tid, a.kind, a.actor, a.label,
    coalesce(ctx->>'action', d.action), TG_TABLE_NAME,
    coalesce(r->>'id', r->>'person_id', r->>'version_id'),
    cid, pid, per,
    coalesce(ctx->>'summary', d.summary), diff, coalesce(ctx->>'reason', d.reason));
  RETURN NULL;
END $function$;

-- Borra definitivamente un borrador eliminado, sin cargos, cobros, ajustes,
-- pagos al propietario, solicitudes ni renovaciones. Devuelve las claves de
-- almacenamiento de sus documentos para borrar los archivos después.
CREATE FUNCTION rental_contract_purge(cid uuid, motivo text) RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  tid uuid := public.ctx_tenant_id();
  c public.rental_contracts;
BEGIN
  IF public.ctx_rol() NOT IN ('admin', 'super_admin') OR tid IS NULL THEN
    RAISE EXCEPTION 'Solo el administrador puede borrar definitivamente' USING ERRCODE = '42501';
  END IF;
  IF length(trim(coalesce(motivo, ''))) < 5 THEN RAISE EXCEPTION 'Indicá el motivo' USING ERRCODE = '22023'; END IF;
  SELECT * INTO c FROM public.rental_contracts WHERE id = cid AND tenant_id = tid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Contrato no disponible' USING ERRCODE = 'P0002'; END IF;
  IF c.deleted_at IS NULL THEN RAISE EXCEPTION 'Primero hay que eliminar el borrador' USING ERRCODE = '23514'; END IF;
  IF c.status <> 'borrador' THEN RAISE EXCEPTION 'Solo se borran definitivamente los borradores' USING ERRCODE = '23514'; END IF;
  IF EXISTS (SELECT FROM public.rental_charges WHERE contract_id = cid)
    OR EXISTS (SELECT FROM public.rental_payment_batches WHERE contract_id = cid)
    OR EXISTS (SELECT FROM public.rental_settlements WHERE contract_id = cid)
    OR EXISTS (SELECT FROM public.rental_adjustments WHERE contract_id = cid)
    OR EXISTS (SELECT FROM public.rental_requests WHERE contract_id = cid)
    OR EXISTS (SELECT FROM public.rental_contracts WHERE renewed_from_id = cid) THEN
    RAISE EXCEPTION 'El contrato tiene movimientos y no se puede borrar' USING ERRCODE = '23514';
  END IF;

  PERFORM set_config('rental.bulk', jsonb_build_object('table', 'rental_contracts',
    'action', 'contrato.borrado_definitivo', 'summary', 'Borró definitivamente el borrador',
    'reason', trim(motivo))::text, true);
  DELETE FROM public.rental_guarantors WHERE contract_id = cid;
  DELETE FROM public.fic_payers WHERE contract_id = cid;
  DELETE FROM public.rental_terms WHERE contract_id = cid;
  RETURN QUERY DELETE FROM public.rental_documents WHERE contract_id = cid RETURNING storage_key;
  DELETE FROM public.rental_contracts WHERE id = cid;
  -- La marca no se limpia acá: los triggers AFTER se disparan al terminar la
  -- sentencia que llamó a esta función. Vale hasta el fin de la transacción,
  -- y la API no hace nada más en ella.
END $$;
REVOKE ALL ON FUNCTION rental_contract_purge(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_contract_purge(uuid, text) TO app_rt;

COMMIT;
