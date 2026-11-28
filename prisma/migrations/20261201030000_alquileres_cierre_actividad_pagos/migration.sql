-- Migración consolidada para el pase a main. Contiene, en este orden:
--   20261128020000_rental_contract_closure
--   20261128030000_rental_activity
--   20261128040000_rental_activity_record
--   20261128050000_rental_closed_state
--   20261128060000_rental_activity_auth_actor
--   20261128070000_rental_activity_order
--   20261129010000_rental_payment_batches
--   20261130010000_rental_people_scope

BEGIN;

-- ── 20261128020000_rental_contract_closure ──
-- Plan de Alquileres B-1 y B-2: rescisión y eliminación de borradores.
-- No modifica filas existentes: los contratos finalizados antes de su fecha de
-- fin siguen como `finalizado` hasta revisarlos con datos reales.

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


-- ── 20261128030000_rental_activity ──
-- Plan de Alquileres §8: registro de actividad del módulo (B-11, B-14, B-15).
--
-- rental_activity: append-only. La app (app_rt) solo lee; escribe únicamente el
-- trigger rental_activity_log() (SECURITY DEFINER). DNI, CUIT y cuenta bancaria
-- se guardan enmascarados.
-- rental_person_history: valores anteriores completos de los datos de una
-- persona. Lo lee solo el Admin y se borra al suprimir los datos de la persona.

CREATE TABLE rental_activity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('usuario', 'portal', 'sistema')),
  actor_id uuid,
  actor_name text NOT NULL,
  action text NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
  entity_type text NOT NULL,
  entity_id text,
  contract_id uuid,
  property_id uuid,
  person_id uuid,
  summary text NOT NULL,
  changes jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text
);
-- Sin claves foráneas a contratos, propiedades ni personas: el registro no se
-- borra en cascada ni con la papelera.
CREATE INDEX rental_activity_tenant_created_idx ON rental_activity (tenant_id, created_at DESC, id DESC);
CREATE INDEX rental_activity_contract_idx ON rental_activity (contract_id, created_at DESC) WHERE contract_id IS NOT NULL;
CREATE INDEX rental_activity_person_idx ON rental_activity (person_id, created_at DESC) WHERE person_id IS NOT NULL;
CREATE INDEX rental_activity_property_idx ON rental_activity (property_id, created_at DESC) WHERE property_id IS NOT NULL;
CREATE INDEX rental_activity_actor_idx ON rental_activity (tenant_id, actor_id, created_at DESC);

ALTER TABLE rental_activity ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON rental_activity FROM PUBLIC, app_rt;
GRANT SELECT ON rental_activity TO app_rt;
CREATE POLICY admin_read ON rental_activity FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin'
);
-- El vendedor ve la actividad de sus contratos, de sus inmuebles sin contrato y
-- de las personas que cargó.
CREATE POLICY seller_read ON rental_activity FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND (
    (contract_id IS NOT NULL AND seller_rental_contract(contract_id))
    OR (contract_id IS NULL AND property_id IS NOT NULL AND seller_rental_property(property_id))
    OR (contract_id IS NULL AND property_id IS NULL AND person_id IS NOT NULL AND EXISTS (
      SELECT FROM rental_people p WHERE p.id = rental_activity.person_id
        AND p.tenant_id = rental_activity.tenant_id AND p.created_by_id = ctx_user_id()))
  )
);

CREATE TABLE rental_person_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  person_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('persona', 'ficha')),
  field text NOT NULL,
  old_value text,
  actor_type text NOT NULL CHECK (actor_type IN ('usuario', 'portal', 'sistema')),
  actor_id uuid,
  actor_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rental_person_history_person_idx ON rental_person_history (tenant_id, person_id, created_at DESC);
ALTER TABLE rental_person_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON rental_person_history FROM PUBLIC, app_rt;
GRANT SELECT ON rental_person_history TO app_rt;
CREATE POLICY admin_read ON rental_person_history FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin'
);

-- Importe en formato argentino: «ARS 420.000,00».
CREATE FUNCTION rental_money(currency text, amount numeric) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(currency, '') || ' ' || translate(to_char(amount, 'FM999,999,999,990.00'), ',.', '.,')
$$;

-- Enmascarado de DNI, CUIT/CUIL y cuenta bancaria (CBU, CVU, número o alias).
CREATE FUNCTION rental_activity_mask(field text, value jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE raw text; digits text;
BEGIN
  IF value IS NULL OR value = 'null'::jsonb OR field NOT IN ('dni', 'cuit', 'cuil', 'cuenta', 'cbu', 'cvu', 'alias') THEN
    RETURN value;
  END IF;
  raw := value #>> '{}';
  digits := regexp_replace(raw, '\D', '', 'g');
  IF field = 'dni' THEN RETURN to_jsonb('DNI ····' || right(digits, 3)); END IF;
  IF field IN ('cuit', 'cuil') THEN
    RETURN to_jsonb(left(digits, 2) || '-····-' || right(digits, 1));
  END IF;
  IF length(digits) = 22 THEN
    RETURN to_jsonb(CASE WHEN left(digits, 3) = '000' THEN 'CVU' ELSE 'CBU' END || ' ···· ' || right(digits, 4));
  END IF;
  RETURN to_jsonb('···· ' || right(raw, 4));
END $$;

CREATE FUNCTION rental_activity_actor(tid uuid, OUT kind text, OUT actor uuid, OUT label text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE rol text := public.ctx_rol(); uid uuid := public.ctx_user_id();
BEGIN
  IF rol IN ('admin', 'agente', 'super_admin') AND uid IS NOT NULL THEN
    kind := 'usuario'; actor := uid;
    SELECT nombre INTO label FROM public.users WHERE id = uid;
    label := coalesce(label, 'Usuario');
  ELSIF rol = 'portal' AND uid IS NOT NULL THEN
    kind := 'portal'; actor := uid;
    SELECT p.nombre INTO label FROM public.rental_portal_accesses a
      JOIN public.rental_people p ON p.id = a.person_id
      WHERE a.account_id = uid AND a.tenant_id = tid ORDER BY a.created_at LIMIT 1;
    IF label IS NULL THEN SELECT email::text INTO label FROM public.rental_portal_accounts WHERE id = uid; END IF;
    label := coalesce(label, 'Portal');
  ELSE
    kind := 'sistema'; actor := NULL; label := 'Sistema';
  END IF;
END $$;

-- Acción y frase por defecto de cada tabla del módulo. El backend puede
-- reemplazarlas con withActivity() (variable de sesión rental.activity).
CREATE FUNCTION rental_activity_default(tbl text, op text, o jsonb, n jsonb, OUT action text, OUT summary text, OUT reason text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public AS $$
DECLARE r jsonb := coalesce(n, o);
BEGIN
  CASE tbl
  WHEN 'rental_contracts' THEN
    IF op = 'INSERT' THEN action := 'contrato.creado'; summary := 'Creó el contrato';
    ELSIF (o->>'deleted_at') IS NULL AND (n->>'deleted_at') IS NOT NULL THEN
      action := 'contrato.eliminado'; summary := 'Eliminó el borrador'; reason := n->>'delete_reason';
    ELSIF (o->>'deleted_at') IS NOT NULL AND (n->>'deleted_at') IS NULL THEN
      action := 'contrato.restaurado'; summary := 'Restauró el borrador';
    ELSIF (o->>'status') IS DISTINCT FROM (n->>'status') THEN
      CASE n->>'status'
        WHEN 'vigente' THEN action := 'contrato.activado'; summary := 'Activó el contrato';
        WHEN 'finalizado' THEN action := 'contrato.finalizado'; summary := 'Finalizó el contrato';
        WHEN 'rescindido' THEN action := 'contrato.rescindido'; summary := 'Rescindió el contrato'; reason := n->>'termination_reason';
        ELSE action := 'contrato.estado'; summary := 'Cambió el estado del contrato';
      END CASE;
    ELSE action := 'contrato.editado'; summary := 'Editó el contrato';
    END IF;
  WHEN 'rental_charges' THEN
    action := CASE op WHEN 'INSERT' THEN 'cargo.generado' WHEN 'UPDATE' THEN 'cargo.editado' ELSE 'cargo.eliminado' END;
    summary := CASE op WHEN 'INSERT' THEN 'Generó' WHEN 'UPDATE' THEN 'Editó' ELSE 'Eliminó' END
      || CASE WHEN r->>'concept' = 'alquiler' THEN ' el cargo de alquiler' ELSE ' el concepto «' || (r->>'concept') || '»' END
      || ' de ' || to_char((r->>'period')::date, 'MM/YYYY') || ' por ' || public.rental_money(r->>'currency', (r->>'amount')::numeric);
  WHEN 'rental_payments' THEN
    IF op = 'UPDATE' AND (o->>'voided_at') IS NULL AND (n->>'voided_at') IS NOT NULL THEN
      action := 'cobro.revertido'; reason := n->>'void_reason';
      summary := 'Revirtió un cobro de ' || public.rental_money((SELECT currency::text FROM public.rental_charges WHERE id = (r->>'charge_id')::uuid), (r->>'amount')::numeric);
    ELSE
      action := CASE op WHEN 'INSERT' THEN 'cobro.registrado' ELSE 'cobro.editado' END;
      summary := CASE op WHEN 'INSERT' THEN 'Registró un cobro de ' ELSE 'Editó un cobro de ' END
        || public.rental_money((SELECT currency::text FROM public.rental_charges WHERE id = (r->>'charge_id')::uuid), (r->>'amount')::numeric)
        || CASE WHEN r->>'method' IS NOT NULL THEN ' por ' || lower(r->>'method') ELSE '' END;
    END IF;
  WHEN 'rental_adjustments' THEN
    action := 'ajuste.registrado';
    summary := 'Registró un ajuste: alquiler de ' || public.rental_money(
      (SELECT currency::text FROM public.rental_contracts WHERE id = (r->>'contract_id')::uuid), (r->>'amount')::numeric)
      || ' desde ' || to_char((r->>'effective_period')::date, 'MM/YYYY');
  WHEN 'rental_settlements' THEN
    IF op = 'INSERT' THEN action := 'pago_propietario.preparado'; summary := 'Preparó el pago al propietario por ' || public.rental_money(r->>'currency', (r->>'net')::numeric);
    ELSIF n->>'status' = 'pagada' AND (o->>'status') IS DISTINCT FROM 'pagada' THEN
      action := 'pago_propietario.pagado'; summary := 'Registró el pago al propietario por ' || public.rental_money(r->>'currency', (r->>'net')::numeric);
    ELSIF n->>'status' = 'cancelada' AND (o->>'status') IS DISTINCT FROM 'cancelada' THEN
      action := 'pago_propietario.cancelado'; summary := 'Canceló el pago al propietario'; reason := n->>'cancel_reason';
    ELSE action := 'pago_propietario.editado'; summary := 'Editó el pago al propietario';
    END IF;
  WHEN 'rental_terms' THEN action := 'condiciones.editadas'; summary := 'Cambió las condiciones de actualización y comisión'; reason := r->>'note';
  WHEN 'rental_guarantors' THEN
    action := CASE op WHEN 'DELETE' THEN 'garante.quitado' ELSE 'garante.agregado' END;
    summary := CASE op WHEN 'DELETE' THEN 'Quitó a ' ELSE 'Agregó a ' END
      || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona') || ' como garante';
  WHEN 'fic_payers' THEN
    IF op = 'INSERT' THEN action := 'pagador.asignado';
      summary := 'Asignó a ' || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona') || ' como pagador';
    ELSE action := 'pagador.finalizado'; summary := 'Dejó de usar el pagador anterior'; reason := r->>'motivo';
    END IF;
  WHEN 'rental_service_accounts' THEN
    action := CASE op WHEN 'INSERT' THEN 'servicio.agregado' WHEN 'UPDATE' THEN 'servicio.editado' ELSE 'servicio.quitado' END;
    summary := CASE op WHEN 'INSERT' THEN 'Agregó el servicio ' WHEN 'UPDATE' THEN 'Editó el servicio ' ELSE 'Quitó el servicio ' END || coalesce(r->>'type', '');
  WHEN 'rental_people' THEN
    action := CASE op WHEN 'INSERT' THEN 'persona.creada' WHEN 'UPDATE' THEN 'persona.editada' ELSE 'persona.eliminada' END;
    summary := CASE op WHEN 'INSERT' THEN 'Cargó a ' WHEN 'UPDATE' THEN 'Editó los datos de ' ELSE 'Eliminó a ' END || coalesce(r->>'nombre', 'una persona');
  WHEN 'fic_profiles' THEN
    IF coalesce(o->'modalidad', 'null') IS DISTINCT FROM coalesce(n->'modalidad', 'null')
      OR coalesce(o->'entidad', 'null') IS DISTINCT FROM coalesce(n->'entidad', 'null')
      OR coalesce(o->'titular', 'null') IS DISTINCT FROM coalesce(n->'titular', 'null')
      OR coalesce(o->'cuenta', 'null') IS DISTINCT FROM coalesce(n->'cuenta', 'null') THEN
      action := 'ficha_bancaria.editada'; summary := 'Editó la forma de cobro de ';
    ELSE action := 'ficha_fiscal.editada'; summary := 'Editó los datos fiscales de ';
    END IF;
    summary := summary || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona');
  WHEN 'fic_relations' THEN
    action := CASE op WHEN 'DELETE' THEN 'vinculo.quitado' ELSE 'vinculo.registrado' END;
    summary := CASE op WHEN 'DELETE' THEN 'Quitó el vínculo de ' ELSE 'Vinculó a ' END
      || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona') || ' con el inmueble';
  WHEN 'fic_documents' THEN
    action := CASE op WHEN 'DELETE' THEN 'documento_persona.eliminado' ELSE 'documento_persona.subido' END;
    summary := CASE op WHEN 'DELETE' THEN 'Eliminó el documento ' ELSE 'Subió el documento ' END || coalesce('«' || (r->>'nombre') || '»', '');
  WHEN 'rental_portal_accesses' THEN
    IF op = 'INSERT' THEN action := 'portal.acceso_otorgado'; summary := 'Habilitó el acceso al portal';
    ELSIF (n->>'active')::boolean IS FALSE THEN action := 'portal.acceso_quitado'; summary := 'Quitó el acceso al portal';
    ELSE action := 'portal.acceso_reactivado'; summary := 'Reactivó el acceso al portal';
    END IF;
  WHEN 'rental_portal_invitations' THEN
    IF op = 'INSERT' THEN action := 'portal.invitacion_enviada'; summary := 'Invitó al portal a ' || coalesce(r->>'email', 'la persona');
    ELSIF op = 'DELETE' THEN action := 'portal.invitacion_anulada'; summary := 'Anuló la invitación al portal';
    ELSE action := 'portal.invitacion_aceptada'; summary := 'Aceptó la invitación al portal';
    END IF;
  WHEN 'rental_fee_categories' THEN
    action := CASE op WHEN 'INSERT' THEN 'honorarios.categoria_creada' ELSE 'honorarios.categoria_editada' END;
    summary := CASE op WHEN 'INSERT' THEN 'Creó la categoría de honorarios «' ELSE 'Editó la categoría de honorarios «' END || coalesce(r->>'name', '') || '»';
  WHEN 'rental_property_assignments' THEN
    action := 'responsable.asignado';
    summary := 'Asignó como responsable a ' || coalesce((SELECT nombre FROM public.users WHERE id = (r->>'user_id')::uuid), 'un usuario'); reason := r->>'reason';
  WHEN 'rental_ownership_versions' THEN action := 'titularidad.registrada'; summary := 'Registró la titularidad del inmueble';
  WHEN 'rental_owner_shares' THEN
    action := 'titularidad.propietario';
    summary := 'Registró a ' || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona')
      || ' como propietario (' || coalesce(r->>'percentage', '?') || ' %)';
  WHEN 'rental_documents' THEN
    action := CASE op WHEN 'INSERT' THEN 'documento.subido' WHEN 'UPDATE' THEN 'documento.editado' ELSE 'documento.eliminado' END;
    summary := CASE op WHEN 'INSERT' THEN 'Subió ' WHEN 'UPDATE' THEN 'Editó ' ELSE 'Eliminó ' END || 'el documento';
  WHEN 'rental_requests' THEN
    IF op = 'INSERT' THEN action := 'solicitud.creada'; summary := 'Creó la solicitud «' || coalesce(r->>'title', '') || '»';
    ELSIF (o->>'status') IS DISTINCT FROM (n->>'status') THEN action := 'solicitud.estado'; summary := 'Cambió el estado de la solicitud a ' || (n->>'status');
    ELSE action := 'solicitud.editada'; summary := 'Editó la solicitud «' || coalesce(r->>'title', '') || '»';
    END IF;
  ELSE
    action := tbl || '.' || lower(op); summary := 'Modificó un registro';
  END CASE;
END $$;

CREATE FUNCTION rental_activity_log() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  r jsonb := coalesce(n, o);
  skip text[] := ARRAY['id', 'tenant_id', 'created_at', 'updated_at', 'token_hash', 'password_hash', 'storage_key', 'idempotency_key', 'search_vector'];
  diff jsonb := '{}'::jsonb;
  k text;
  ctx jsonb;
  suppressing boolean := current_setting('rental.suppress', true) = 'on';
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
  IF suppressing THEN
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
  per := CASE TG_TABLE_NAME
    WHEN 'rental_people' THEN (r->>'id')::uuid
    WHEN 'rental_contracts' THEN (r->>'tenant_person_id')::uuid
    WHEN 'rental_payments' THEN (r->>'payer_person_id')::uuid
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
END $$;

-- Valores anteriores completos de datos personales, fiscales y bancarios.
CREATE FUNCTION rental_person_history_log() RETURNS trigger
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

-- Supresión de los datos de una persona (pedido de la persona). Solo Admin y
-- sin contratos vigentes. Borra ficha, documentos de ficha e historial, y deja
-- la persona como «Persona suprimida» para no romper contratos anteriores.
-- Devuelve las claves de almacenamiento de los documentos borrados.
CREATE FUNCTION rental_suppress_person(pid uuid, motivo text) RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE tid uuid := public.ctx_tenant_id();
BEGIN
  IF public.ctx_rol() <> 'admin' OR tid IS NULL THEN RAISE EXCEPTION 'Solo el administrador puede suprimir datos' USING ERRCODE = '42501'; END IF;
  IF length(trim(coalesce(motivo, ''))) < 5 THEN RAISE EXCEPTION 'Indicá el motivo' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM public.rental_people WHERE id = pid AND tenant_id = tid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Persona no disponible' USING ERRCODE = 'P0002'; END IF;
  IF EXISTS (SELECT FROM public.rental_contracts c WHERE c.tenant_id = tid AND c.status = 'vigente' AND c.deleted_at IS NULL
      AND (pid IN (c.owner_person_id, c.tenant_person_id)
        OR EXISTS (SELECT FROM public.rental_guarantors g WHERE g.contract_id = c.id AND g.person_id = pid)
        OR EXISTS (SELECT FROM public.fic_payers f WHERE f.contract_id = c.id AND f.person_id = pid AND f.ended_at IS NULL))) THEN
    RAISE EXCEPTION 'La persona tiene contratos vigentes' USING ERRCODE = '23514';
  END IF;

  PERFORM set_config('rental.suppress', 'on', true);
  PERFORM set_config('rental.activity', jsonb_build_object('table', 'rental_people', 'action', 'persona.datos_suprimidos',
    'summary', 'Suprimió los datos personales de una persona', 'reason', trim(motivo))::text, true);

  RETURN QUERY DELETE FROM public.fic_documents WHERE person_id = pid AND tenant_id = tid RETURNING storage_key;
  DELETE FROM public.fic_profiles WHERE person_id = pid AND tenant_id = tid;
  UPDATE public.rental_people SET nombre = 'Persona suprimida', email = NULL, telefono = NULL WHERE id = pid AND tenant_id = tid;
  DELETE FROM public.rental_person_history WHERE person_id = pid AND tenant_id = tid;

  PERFORM set_config('rental.suppress', 'off', true);
  PERFORM set_config('rental.activity', '', true);
END $$;
REVOKE ALL ON FUNCTION rental_suppress_person(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_suppress_person(uuid, text) TO app_rt;

-- Triggers en cada tabla del módulo.
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_contracts FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_charges FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_payments FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_adjustments FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_settlements FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_terms FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_guarantors FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON fic_payers FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_service_accounts FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_people FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON fic_profiles FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON fic_relations FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON fic_documents FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_portal_accesses FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_portal_invitations FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_fee_categories FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_property_assignments FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_ownership_versions FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_owner_shares FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_documents FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_requests FOR EACH ROW EXECUTE FUNCTION rental_activity_log();

CREATE TRIGGER rental_person_history AFTER UPDATE OR DELETE ON rental_people FOR EACH ROW EXECUTE FUNCTION rental_person_history_log();
CREATE TRIGGER rental_person_history AFTER UPDATE OR DELETE ON fic_profiles FOR EACH ROW EXECUTE FUNCTION rental_person_history_log();

-- B-14: rental_contract_events pasa a rental_activity conservando id, fecha y
-- actor. La tabla vieja queda como respaldo de solo lectura.
INSERT INTO rental_activity (id, tenant_id, created_at, actor_type, actor_id, actor_name, action, entity_type, entity_id,
  contract_id, property_id, person_id, summary, changes, reason)
SELECT e.id, e.tenant_id, e.created_at, 'usuario', e.actor_id, coalesce(u.nombre, 'Usuario'),
  m.action, m.entity, coalesce(e.details->>'registro', e.contract_id::text),
  e.contract_id, c.property_id, c.tenant_person_id, m.summary,
  CASE WHEN e.action = 'edited' THEN coalesce((
    SELECT jsonb_object_agg(k, jsonb_build_object('antes', e.details->'before'->k, 'despues', e.details->'after'->k))
    FROM jsonb_object_keys(coalesce(e.details->'before', '{}'::jsonb) || coalesce(e.details->'after', '{}'::jsonb)) k
    WHERE (e.details->'before'->k) IS DISTINCT FROM (e.details->'after'->k)), '{}'::jsonb)
  WHEN e.action IN ('edited', 'activated', 'finished') THEN '{}'::jsonb
  ELSE jsonb_build_object('detalle', jsonb_build_object('antes', NULL, 'despues', e.details)) END,
  coalesce(e.details->>'note', e.details->>'motivo')
FROM rental_contract_events e
JOIN rental_contracts c ON c.id = e.contract_id
LEFT JOIN users u ON u.id = e.actor_id
CROSS JOIN LATERAL (SELECT
  CASE e.action
    WHEN 'edited' THEN 'contrato.editado' WHEN 'activated' THEN 'contrato.activado'
    WHEN 'finished' THEN 'contrato.finalizado' WHEN 'terms_changed' THEN 'condiciones.editadas'
    WHEN 'cobro' THEN 'cobro.registrado' WHEN 'cobro_revertido' THEN 'cobro.revertido'
    WHEN 'ajuste' THEN 'ajuste.registrado' WHEN 'pago_propietario' THEN 'pago_propietario.editado'
    WHEN 'garantes' THEN 'garante.agregado' WHEN 'pagador' THEN 'pagador.asignado'
    WHEN 'servicios' THEN 'servicio.editado'
    ELSE 'contrato.' || regexp_replace(lower(e.action), '[^a-z_]', '_', 'g') END AS action,
  CASE e.action
    WHEN 'edited' THEN 'rental_contracts' WHEN 'activated' THEN 'rental_contracts' WHEN 'finished' THEN 'rental_contracts'
    WHEN 'terms_changed' THEN 'rental_terms' WHEN 'cobro' THEN 'rental_payments' WHEN 'cobro_revertido' THEN 'rental_payments'
    WHEN 'ajuste' THEN 'rental_adjustments' WHEN 'pago_propietario' THEN 'rental_settlements'
    WHEN 'garantes' THEN 'rental_guarantors' WHEN 'pagador' THEN 'fic_payers' WHEN 'servicios' THEN 'rental_service_accounts'
    ELSE 'rental_contracts' END AS entity,
  CASE e.action
    WHEN 'edited' THEN 'Editó el borrador' WHEN 'activated' THEN 'Activó el contrato'
    WHEN 'finished' THEN 'Finalizó el contrato' WHEN 'terms_changed' THEN 'Cambió las condiciones de actualización y comisión'
    WHEN 'cobro' THEN 'Registró un cobro' WHEN 'cobro_revertido' THEN 'Revirtió un cobro'
    WHEN 'ajuste' THEN 'Registró un ajuste' WHEN 'pago_propietario' THEN 'Modificó un pago al propietario'
    WHEN 'garantes' THEN 'Modificó los garantes' WHEN 'pagador' THEN 'Modificó el pagador'
    WHEN 'servicios' THEN 'Modificó un servicio'
    ELSE 'Modificó el contrato' END AS summary) m
ON CONFLICT (id) DO NOTHING;

DROP TRIGGER rental_payment_event ON rental_payments;
DROP TRIGGER rental_adjustment_event ON rental_adjustments;
DROP TRIGGER rental_settlement_event ON rental_settlements;
DROP TRIGGER rental_guarantor_event ON rental_guarantors;
DROP TRIGGER rental_payer_event ON fic_payers;
DROP TRIGGER rental_service_event ON rental_service_accounts;
DROP FUNCTION rental_operation_event();
REVOKE INSERT ON rental_contract_events FROM app_rt;


-- ── 20261128040000_rental_activity_record ──
-- Registro manual de operaciones del módulo que no pasan por una tabla con
-- trigger (por ejemplo, republicar la propiedad). La app no tiene INSERT sobre
-- rental_activity: escribe solo por esta función, que valida el acceso al
-- contrato o inmueble con las mismas reglas que el resto del módulo.
CREATE FUNCTION rental_activity_record(cid uuid, pid uuid, act text, summ text, why text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE tid uuid := public.ctx_tenant_id(); a record; prop uuid := pid;
BEGIN
  IF tid IS NULL OR public.ctx_rol() NOT IN ('admin', 'agente') THEN
    RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501';
  END IF;
  IF cid IS NOT NULL THEN
    SELECT property_id INTO prop FROM public.rental_contracts WHERE id = cid AND tenant_id = tid;
    IF NOT FOUND THEN RAISE EXCEPTION 'Contrato no disponible' USING ERRCODE = '42501'; END IF;
  END IF;
  IF prop IS NULL OR NOT EXISTS (SELECT FROM public.properties WHERE id = prop AND tenant_id = tid
      AND (public.ctx_rol() = 'admin' OR user_id = public.ctx_user_id())) THEN
    RAISE EXCEPTION 'Inmueble no disponible' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO a FROM public.rental_activity_actor(tid);
  INSERT INTO public.rental_activity (tenant_id, actor_type, actor_id, actor_name, action, entity_type, entity_id,
    contract_id, property_id, summary, reason)
  VALUES (tid, a.kind, a.actor, a.label, act, 'properties', prop::text, cid, prop, summ, why);
END $$;
REVOKE ALL ON FUNCTION rental_activity_record(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_activity_record(uuid, uuid, text, text, text) TO app_rt;

-- ── 20261128050000_rental_closed_state ──
-- B-1: un contrato rescindido también queda cerrado con fecha (closed_at).
-- Las filas existentes ya cumplen la regla nueva: no se modifican datos.
ALTER TABLE rental_contracts DROP CONSTRAINT rental_contracts_closed_state_check;
ALTER TABLE rental_contracts ADD CONSTRAINT rental_contracts_closed_state_check CHECK (
  (status IN ('finalizado', 'rescindido') AND closed_at IS NOT NULL)
  OR (status NOT IN ('finalizado', 'rescindido') AND closed_at IS NULL)
);

-- ── 20261128060000_rental_activity_auth_actor ──
-- Algunas operaciones del panel (como quitar el acceso al portal) corren en el
-- contexto interno `auth` porque solo él tiene permiso sobre esas tablas. En ese
-- contexto el servidor indica el usuario real con `rental.actor_user`, y el
-- registro lo toma como autor si pertenece a la misma inmobiliaria.
CREATE OR REPLACE FUNCTION rental_activity_actor(tid uuid, OUT kind text, OUT actor uuid, OUT label text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE rol text := public.ctx_rol(); uid uuid := public.ctx_user_id(); delegated uuid;
BEGIN
  IF rol = 'auth' THEN
    delegated := nullif(current_setting('rental.actor_user', true), '')::uuid;
    IF delegated IS NOT NULL THEN
      SELECT nombre INTO label FROM public.users WHERE id = delegated AND tenant_id = tid;
      IF FOUND THEN kind := 'usuario'; actor := delegated; RETURN; END IF;
    END IF;
  END IF;
  IF rol IN ('admin', 'agente', 'super_admin') AND uid IS NOT NULL THEN
    kind := 'usuario'; actor := uid;
    SELECT nombre INTO label FROM public.users WHERE id = uid;
    label := coalesce(label, 'Usuario');
  ELSIF rol = 'portal' AND uid IS NOT NULL THEN
    kind := 'portal'; actor := uid;
    SELECT p.nombre INTO label FROM public.rental_portal_accesses a
      JOIN public.rental_people p ON p.id = a.person_id
      WHERE a.account_id = uid AND a.tenant_id = tid ORDER BY a.created_at LIMIT 1;
    IF label IS NULL THEN SELECT email::text INTO label FROM public.rental_portal_accounts WHERE id = uid; END IF;
    label := coalesce(label, 'Portal');
  ELSE
    kind := 'sistema'; actor := NULL; label := 'Sistema';
  END IF;
END $$;

-- ── 20261128070000_rental_activity_order ──
-- Varias operaciones de una misma transacción (por ejemplo, la penalidad y la
-- rescisión) tienen que quedar en el orden en que ocurrieron: se usa la hora
-- real de cada fila en lugar de la hora de inicio de la transacción.
ALTER TABLE rental_activity ALTER COLUMN created_at SET DEFAULT clock_timestamp();
ALTER TABLE rental_person_history ALTER COLUMN created_at SET DEFAULT clock_timestamp();

-- ── 20261129010000_rental_payment_batches ──
-- Plan de Alquileres, Etapa 3: medio de pago cerrado (B-10), cobro en varios
-- períodos por lote (B-5) y comprobantes (B-6).
--
-- Datos existentes: se conservan todos los IDs. Cada cobro anterior queda en
-- un lote propio cuyo id es el mismo del cobro. Los medios que no se reconocen
-- pasan a «otro» y el texto original se guarda en la referencia.

-- B-10 ─────────────────────────────────────────────────────────────────
CREATE FUNCTION rental_payment_method(raw text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN v ~ '^(transf|transferencia|cbu|cvu)' THEN 'transferencia'
    WHEN v ~ '^(efectivo|cash)' THEN 'efectivo'
    WHEN v ~ '^dep' THEN 'deposito'
    WHEN v ~ '^(cheque|echeq)' THEN 'cheque'
    WHEN v ~ '^(mercado ?pago|mp)$' OR v ~ '^mercado ?pago' THEN 'mercado_pago'
    ELSE 'otro' END
  FROM (SELECT lower(trim(translate(coalesce(raw, ''), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU'))) AS v) s
$$;

UPDATE rental_payments SET
  reference = CASE WHEN rental_payment_method(method) = 'otro' AND lower(trim(method)) <> 'otro'
    THEN left(trim(method) || coalesce(' · ' || reference, ''), 160) ELSE reference END,
  method = rental_payment_method(method)
WHERE method IS DISTINCT FROM rental_payment_method(method);

ALTER TABLE rental_payments DROP CONSTRAINT rental_payments_method_check;
ALTER TABLE rental_payments ADD CONSTRAINT rental_payments_method_check
  CHECK (method IN ('transferencia', 'efectivo', 'deposito', 'cheque', 'mercado_pago', 'otro'));

-- B-5 ──────────────────────────────────────────────────────────────────
CREATE TABLE rental_payment_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL,
  created_by_id uuid NOT NULL REFERENCES users(id),
  idempotency_key uuid NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  currency moneda_enum NOT NULL,
  paid_at date NOT NULL,
  method text NOT NULL CHECK (method IN ('transferencia', 'efectivo', 'deposito', 'cheque', 'mercado_pago', 'otro')),
  payer_person_id uuid,
  reference text CHECK (reference IS NULL OR length(reference) <= 160),
  note text CHECK (note IS NULL OR length(note) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  void_reason text,
  voided_by_id uuid REFERENCES users(id),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (contract_id, tenant_id) REFERENCES rental_contracts(id, tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (payer_person_id, tenant_id) REFERENCES rental_people(id, tenant_id),
  CONSTRAINT rental_payment_batches_void_check CHECK (
    (voided_at IS NULL AND void_reason IS NULL AND voided_by_id IS NULL)
    OR (voided_at IS NOT NULL AND length(trim(void_reason)) BETWEEN 5 AND 1000 AND voided_by_id IS NOT NULL))
);
CREATE INDEX rental_payment_batches_tenant_paid_idx ON rental_payment_batches (tenant_id, paid_at DESC, created_at DESC);
CREATE INDEX rental_payment_batches_contract_idx ON rental_payment_batches (contract_id, paid_at DESC);

INSERT INTO rental_payment_batches (id, tenant_id, contract_id, created_by_id, idempotency_key, amount, currency, paid_at,
  method, payer_person_id, reference, note, created_at, voided_at, void_reason, voided_by_id)
SELECT p.id, p.tenant_id, c.contract_id, p.created_by_id, p.idempotency_key, p.amount, c.currency, p.paid_at,
  p.method, p.payer_person_id, p.reference, p.note, p.created_at, p.voided_at, p.void_reason, p.voided_by_id
FROM rental_payments p JOIN rental_charges c ON c.id = p.charge_id;

ALTER TABLE rental_payments ADD COLUMN batch_id uuid;
-- Vínculo estructural con el lote recién creado: no es una operación de un
-- usuario, así que no se registra en la actividad.
ALTER TABLE rental_payments DISABLE TRIGGER rental_activity;
UPDATE rental_payments SET batch_id = id;
ALTER TABLE rental_payments ENABLE TRIGGER rental_activity;
ALTER TABLE rental_payments ALTER COLUMN batch_id SET NOT NULL,
  ADD CONSTRAINT rental_payments_batch_fkey FOREIGN KEY (batch_id, tenant_id) REFERENCES rental_payment_batches(id, tenant_id) ON DELETE RESTRICT;
CREATE INDEX rental_payments_batch_idx ON rental_payments (batch_id);

ALTER TABLE rental_payment_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_payment_batches FORCE ROW LEVEL SECURITY;
REVOKE ALL ON rental_payment_batches FROM PUBLIC, app_rt;
GRANT SELECT, INSERT ON rental_payment_batches TO app_rt;
GRANT UPDATE (voided_at, void_reason, voided_by_id) ON rental_payment_batches TO app_rt;
CREATE POLICY admin_read ON rental_payment_batches FOR SELECT USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin');
CREATE POLICY admin_create ON rental_payment_batches FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin' AND created_by_id = ctx_user_id() AND voided_at IS NULL);
CREATE POLICY admin_void ON rental_payment_batches FOR UPDATE
  USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin' AND voided_at IS NULL)
  WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin' AND voided_at IS NOT NULL AND voided_by_id = ctx_user_id());
CREATE POLICY seller_read ON rental_payment_batches FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND seller_rental_contract(contract_id));
CREATE POLICY seller_create ON rental_payment_batches FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND seller_rental_contract(contract_id)
  AND created_by_id = ctx_user_id() AND voided_at IS NULL);
CREATE POLICY seller_void ON rental_payment_batches FOR UPDATE
  USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND seller_rental_contract(contract_id) AND voided_at IS NULL)
  WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND seller_rental_contract(contract_id)
    AND voided_at IS NOT NULL AND voided_by_id = ctx_user_id());
CREATE POLICY portal_read ON rental_payment_batches FOR SELECT USING (
  ctx_rol() = 'portal' AND portal_contract_role(contract_id) = 'inquilino');

-- B-6 ──────────────────────────────────────────────────────────────────
CREATE TABLE rental_payment_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  batch_id uuid,
  settlement_id uuid,
  kind text NOT NULL DEFAULT 'comprobante' CHECK (kind IN ('comprobante', 'factura')),
  storage_key text NOT NULL UNIQUE,
  mime text NOT NULL CHECK (mime IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  size integer NOT NULL CHECK (size > 0 AND size <= 10485760),
  created_by_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((batch_id IS NULL) <> (settlement_id IS NULL)),
  FOREIGN KEY (batch_id, tenant_id) REFERENCES rental_payment_batches(id, tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (settlement_id, tenant_id) REFERENCES rental_settlements(id, tenant_id) ON DELETE RESTRICT
);
CREATE INDEX rental_payment_attachments_batch_idx ON rental_payment_attachments (batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX rental_payment_attachments_settlement_idx ON rental_payment_attachments (settlement_id) WHERE settlement_id IS NOT NULL;

CREATE FUNCTION rental_attachment_contract(batch uuid, settlement uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT coalesce((SELECT contract_id FROM public.rental_payment_batches WHERE id = batch AND tenant_id = public.ctx_tenant_id()),
    (SELECT contract_id FROM public.rental_settlements WHERE id = settlement AND tenant_id = public.ctx_tenant_id()))
$$;
REVOKE ALL ON FUNCTION rental_attachment_contract(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_attachment_contract(uuid, uuid) TO app_rt;

ALTER TABLE rental_payment_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_payment_attachments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON rental_payment_attachments FROM PUBLIC, app_rt;
GRANT SELECT, INSERT, DELETE ON rental_payment_attachments TO app_rt;
CREATE POLICY admin_all ON rental_payment_attachments FOR ALL
  USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin')
  WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() = 'admin' AND created_by_id = ctx_user_id());
CREATE POLICY seller_all ON rental_payment_attachments FOR ALL
  USING (tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND seller_rental_contract(rental_attachment_contract(batch_id, settlement_id)))
  WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() = 'agente' AND created_by_id = ctx_user_id()
    AND seller_rental_contract(rental_attachment_contract(batch_id, settlement_id)));

-- Registro de actividad ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rental_activity_default(tbl text, op text, o jsonb, n jsonb, OUT action text, OUT summary text, OUT reason text)
 RETURNS record
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE r jsonb := coalesce(n, o);
BEGIN
  CASE tbl
  WHEN 'rental_contracts' THEN
    IF op = 'INSERT' THEN action := 'contrato.creado'; summary := 'Creó el contrato';
    ELSIF (o->>'deleted_at') IS NULL AND (n->>'deleted_at') IS NOT NULL THEN
      action := 'contrato.eliminado'; summary := 'Eliminó el borrador'; reason := n->>'delete_reason';
    ELSIF (o->>'deleted_at') IS NOT NULL AND (n->>'deleted_at') IS NULL THEN
      action := 'contrato.restaurado'; summary := 'Restauró el borrador';
    ELSIF (o->>'status') IS DISTINCT FROM (n->>'status') THEN
      CASE n->>'status'
        WHEN 'vigente' THEN action := 'contrato.activado'; summary := 'Activó el contrato';
        WHEN 'finalizado' THEN action := 'contrato.finalizado'; summary := 'Finalizó el contrato';
        WHEN 'rescindido' THEN action := 'contrato.rescindido'; summary := 'Rescindió el contrato'; reason := n->>'termination_reason';
        ELSE action := 'contrato.estado'; summary := 'Cambió el estado del contrato';
      END CASE;
    ELSE action := 'contrato.editado'; summary := 'Editó el contrato';
    END IF;
  WHEN 'rental_charges' THEN
    action := CASE op WHEN 'INSERT' THEN 'cargo.generado' WHEN 'UPDATE' THEN 'cargo.editado' ELSE 'cargo.eliminado' END;
    summary := CASE op WHEN 'INSERT' THEN 'Generó' WHEN 'UPDATE' THEN 'Editó' ELSE 'Eliminó' END
      || CASE WHEN r->>'concept' = 'alquiler' THEN ' el cargo de alquiler' ELSE ' el concepto «' || (r->>'concept') || '»' END
      || ' de ' || to_char((r->>'period')::date, 'MM/YYYY') || ' por ' || public.rental_money(r->>'currency', (r->>'amount')::numeric);
  WHEN 'rental_payment_batches' THEN
    IF op = 'UPDATE' AND (o->>'voided_at') IS NULL AND (n->>'voided_at') IS NOT NULL THEN
      action := 'cobro.revertido'; reason := n->>'void_reason';
      summary := 'Revirtió un cobro de ' || public.rental_money(r->>'currency', (r->>'amount')::numeric);
    ELSE
      action := CASE op WHEN 'INSERT' THEN 'cobro.registrado' ELSE 'cobro.editado' END;
      summary := CASE op WHEN 'INSERT' THEN 'Registró un cobro de ' ELSE 'Editó un cobro de ' END
        || public.rental_money(r->>'currency', (r->>'amount')::numeric) || ' por ' || replace(r->>'method', '_', ' ');
    END IF;
  WHEN 'rental_payment_attachments' THEN
    action := CASE op WHEN 'DELETE' THEN 'comprobante.eliminado' ELSE 'comprobante.adjuntado' END;
    summary := CASE op WHEN 'DELETE' THEN 'Quitó ' ELSE 'Adjuntó ' END
      || CASE WHEN r->>'kind' = 'factura' THEN 'la factura' ELSE 'el comprobante' END
      || CASE WHEN r->>'settlement_id' IS NOT NULL THEN ' del pago al propietario' ELSE ' del cobro' END
      || coalesce(' «' || (r->>'name') || '»', '');
  WHEN 'rental_payments' THEN
    IF (r->>'batch_id') IS NOT NULL AND op = 'INSERT' THEN
      action := 'cobro.aplicado';
      summary := 'Aplicó ' || public.rental_money((SELECT currency::text FROM public.rental_charges WHERE id = (r->>'charge_id')::uuid), (r->>'amount')::numeric)
        || ' a ' || coalesce((SELECT CASE WHEN concept = 'alquiler' THEN 'alquiler' ELSE concept END || ' de ' || to_char(period, 'MM/YYYY') FROM public.rental_charges WHERE id = (r->>'charge_id')::uuid), 'un cargo');
    ELSIF (r->>'batch_id') IS NOT NULL AND op = 'UPDATE' AND (o->>'voided_at') IS NULL AND (n->>'voided_at') IS NOT NULL THEN
      action := 'cobro.aplicacion_revertida'; reason := n->>'void_reason';
      summary := 'Devolvió el saldo de ' || coalesce((SELECT CASE WHEN concept = 'alquiler' THEN 'alquiler' ELSE concept END || ' de ' || to_char(period, 'MM/YYYY') FROM public.rental_charges WHERE id = (r->>'charge_id')::uuid), 'un cargo');
    ELSIF op = 'UPDATE' AND (o->>'voided_at') IS NULL AND (n->>'voided_at') IS NOT NULL THEN
      action := 'cobro.revertido'; reason := n->>'void_reason';
      summary := 'Revirtió un cobro de ' || public.rental_money((SELECT currency::text FROM public.rental_charges WHERE id = (r->>'charge_id')::uuid), (r->>'amount')::numeric);
    ELSE
      action := CASE op WHEN 'INSERT' THEN 'cobro.registrado' ELSE 'cobro.editado' END;
      summary := CASE op WHEN 'INSERT' THEN 'Registró un cobro de ' ELSE 'Editó un cobro de ' END
        || public.rental_money((SELECT currency::text FROM public.rental_charges WHERE id = (r->>'charge_id')::uuid), (r->>'amount')::numeric)
        || CASE WHEN r->>'method' IS NOT NULL THEN ' por ' || lower(r->>'method') ELSE '' END;
    END IF;
  WHEN 'rental_adjustments' THEN
    action := 'ajuste.registrado';
    summary := 'Registró un ajuste: alquiler de ' || public.rental_money(
      (SELECT currency::text FROM public.rental_contracts WHERE id = (r->>'contract_id')::uuid), (r->>'amount')::numeric)
      || ' desde ' || to_char((r->>'effective_period')::date, 'MM/YYYY');
  WHEN 'rental_settlements' THEN
    IF op = 'INSERT' THEN action := 'pago_propietario.preparado'; summary := 'Preparó el pago al propietario por ' || public.rental_money(r->>'currency', (r->>'net')::numeric);
    ELSIF n->>'status' = 'pagada' AND (o->>'status') IS DISTINCT FROM 'pagada' THEN
      action := 'pago_propietario.pagado'; summary := 'Registró el pago al propietario por ' || public.rental_money(r->>'currency', (r->>'net')::numeric);
    ELSIF n->>'status' = 'cancelada' AND (o->>'status') IS DISTINCT FROM 'cancelada' THEN
      action := 'pago_propietario.cancelado'; summary := 'Canceló el pago al propietario'; reason := n->>'cancel_reason';
    ELSE action := 'pago_propietario.editado'; summary := 'Editó el pago al propietario';
    END IF;
  WHEN 'rental_terms' THEN action := 'condiciones.editadas'; summary := 'Cambió las condiciones de actualización y comisión'; reason := r->>'note';
  WHEN 'rental_guarantors' THEN
    action := CASE op WHEN 'DELETE' THEN 'garante.quitado' ELSE 'garante.agregado' END;
    summary := CASE op WHEN 'DELETE' THEN 'Quitó a ' ELSE 'Agregó a ' END
      || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona') || ' como garante';
  WHEN 'fic_payers' THEN
    IF op = 'INSERT' THEN action := 'pagador.asignado';
      summary := 'Asignó a ' || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona') || ' como pagador';
    ELSE action := 'pagador.finalizado'; summary := 'Dejó de usar el pagador anterior'; reason := r->>'motivo';
    END IF;
  WHEN 'rental_service_accounts' THEN
    action := CASE op WHEN 'INSERT' THEN 'servicio.agregado' WHEN 'UPDATE' THEN 'servicio.editado' ELSE 'servicio.quitado' END;
    summary := CASE op WHEN 'INSERT' THEN 'Agregó el servicio ' WHEN 'UPDATE' THEN 'Editó el servicio ' ELSE 'Quitó el servicio ' END || coalesce(r->>'type', '');
  WHEN 'rental_people' THEN
    action := CASE op WHEN 'INSERT' THEN 'persona.creada' WHEN 'UPDATE' THEN 'persona.editada' ELSE 'persona.eliminada' END;
    summary := CASE op WHEN 'INSERT' THEN 'Cargó a ' WHEN 'UPDATE' THEN 'Editó los datos de ' ELSE 'Eliminó a ' END || coalesce(r->>'nombre', 'una persona');
  WHEN 'fic_profiles' THEN
    IF coalesce(o->'modalidad', 'null') IS DISTINCT FROM coalesce(n->'modalidad', 'null')
      OR coalesce(o->'entidad', 'null') IS DISTINCT FROM coalesce(n->'entidad', 'null')
      OR coalesce(o->'titular', 'null') IS DISTINCT FROM coalesce(n->'titular', 'null')
      OR coalesce(o->'cuenta', 'null') IS DISTINCT FROM coalesce(n->'cuenta', 'null') THEN
      action := 'ficha_bancaria.editada'; summary := 'Editó la forma de cobro de ';
    ELSE action := 'ficha_fiscal.editada'; summary := 'Editó los datos fiscales de ';
    END IF;
    summary := summary || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona');
  WHEN 'fic_relations' THEN
    action := CASE op WHEN 'DELETE' THEN 'vinculo.quitado' ELSE 'vinculo.registrado' END;
    summary := CASE op WHEN 'DELETE' THEN 'Quitó el vínculo de ' ELSE 'Vinculó a ' END
      || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona') || ' con el inmueble';
  WHEN 'fic_documents' THEN
    action := CASE op WHEN 'DELETE' THEN 'documento_persona.eliminado' ELSE 'documento_persona.subido' END;
    summary := CASE op WHEN 'DELETE' THEN 'Eliminó el documento ' ELSE 'Subió el documento ' END || coalesce('«' || (r->>'nombre') || '»', '');
  WHEN 'rental_portal_accesses' THEN
    IF op = 'INSERT' THEN action := 'portal.acceso_otorgado'; summary := 'Habilitó el acceso al portal';
    ELSIF (n->>'active')::boolean IS FALSE THEN action := 'portal.acceso_quitado'; summary := 'Quitó el acceso al portal';
    ELSE action := 'portal.acceso_reactivado'; summary := 'Reactivó el acceso al portal';
    END IF;
  WHEN 'rental_portal_invitations' THEN
    IF op = 'INSERT' THEN action := 'portal.invitacion_enviada'; summary := 'Invitó al portal a ' || coalesce(r->>'email', 'la persona');
    ELSIF op = 'DELETE' THEN action := 'portal.invitacion_anulada'; summary := 'Anuló la invitación al portal';
    ELSE action := 'portal.invitacion_aceptada'; summary := 'Aceptó la invitación al portal';
    END IF;
  WHEN 'rental_fee_categories' THEN
    action := CASE op WHEN 'INSERT' THEN 'honorarios.categoria_creada' ELSE 'honorarios.categoria_editada' END;
    summary := CASE op WHEN 'INSERT' THEN 'Creó la categoría de honorarios «' ELSE 'Editó la categoría de honorarios «' END || coalesce(r->>'name', '') || '»';
  WHEN 'rental_property_assignments' THEN
    action := 'responsable.asignado';
    summary := 'Asignó como responsable a ' || coalesce((SELECT nombre FROM public.users WHERE id = (r->>'user_id')::uuid), 'un usuario'); reason := r->>'reason';
  WHEN 'rental_ownership_versions' THEN action := 'titularidad.registrada'; summary := 'Registró la titularidad del inmueble';
  WHEN 'rental_owner_shares' THEN
    action := 'titularidad.propietario';
    summary := 'Registró a ' || coalesce((SELECT nombre FROM public.rental_people WHERE id = (r->>'person_id')::uuid), 'una persona')
      || ' como propietario (' || coalesce(r->>'percentage', '?') || ' %)';
  WHEN 'rental_documents' THEN
    action := CASE op WHEN 'INSERT' THEN 'documento.subido' WHEN 'UPDATE' THEN 'documento.editado' ELSE 'documento.eliminado' END;
    summary := CASE op WHEN 'INSERT' THEN 'Subió ' WHEN 'UPDATE' THEN 'Editó ' ELSE 'Eliminó ' END || 'el documento';
  WHEN 'rental_requests' THEN
    IF op = 'INSERT' THEN action := 'solicitud.creada'; summary := 'Creó la solicitud «' || coalesce(r->>'title', '') || '»';
    ELSIF (o->>'status') IS DISTINCT FROM (n->>'status') THEN action := 'solicitud.estado'; summary := 'Cambió el estado de la solicitud a ' || (n->>'status');
    ELSE action := 'solicitud.editada'; summary := 'Editó la solicitud «' || coalesce(r->>'title', '') || '»';
    END IF;
  ELSE
    action := tbl || '.' || lower(op); summary := 'Modificó un registro';
  END CASE;
END $function$;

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
  IF suppressing THEN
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

CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_payment_batches FOR EACH ROW EXECUTE FUNCTION rental_activity_log();
CREATE TRIGGER rental_activity AFTER INSERT OR UPDATE OR DELETE ON rental_payment_attachments FOR EACH ROW EXECUTE FUNCTION rental_activity_log();


-- ── 20261130010000_rental_people_scope ──

-- Personas de Alquileres (plan §6.8, B-8). El Vendedor ve las personas que
-- cargó (fic_agent_read) y las que participan en contratos de inmuebles que
-- cargó: inquilino, propietario del contrato, garante, pagador habitual o
-- titular con porcentaje en la titularidad del inmueble. Solo dentro de la API
-- de Alquileres (app.rental_management = 'on'). No modifica datos.
CREATE FUNCTION seller_rental_person(person_uuid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT public.ctx_rol() = 'agente'
    AND current_setting('app.rental_management', true) = 'on'
    AND (
      EXISTS (SELECT FROM public.rental_contracts c
        WHERE c.tenant_id = public.ctx_tenant_id() AND person_uuid IN (c.owner_person_id, c.tenant_person_id)
          AND public.seller_rental_property(c.property_id))
      OR EXISTS (SELECT FROM public.rental_guarantors g JOIN public.rental_contracts c ON c.id = g.contract_id
        WHERE g.person_id = person_uuid AND c.tenant_id = public.ctx_tenant_id() AND public.seller_rental_property(c.property_id))
      OR EXISTS (SELECT FROM public.fic_payers f JOIN public.rental_contracts c ON c.id = f.contract_id
        WHERE f.person_id = person_uuid AND f.ended_at IS NULL AND c.tenant_id = public.ctx_tenant_id()
          AND public.seller_rental_property(c.property_id))
      OR EXISTS (SELECT FROM public.rental_owner_shares s JOIN public.rental_ownership_versions v ON v.id = s.version_id
        WHERE s.person_id = person_uuid AND v.tenant_id = public.ctx_tenant_id() AND public.seller_rental_property(v.property_id))
    );
$$;
REVOKE ALL ON FUNCTION seller_rental_person(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seller_rental_person(uuid) TO app_rt;

DROP POLICY seller_contract_party_read ON rental_people;
CREATE POLICY seller_contract_party_read ON rental_people FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND seller_rental_person(id)
);


COMMIT;
