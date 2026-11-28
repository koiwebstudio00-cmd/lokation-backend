-- Plan de Alquileres, Etapa 3: medio de pago cerrado (B-10), cobro en varios
-- períodos por lote (B-5) y comprobantes (B-6).
--
-- Datos existentes: se conservan todos los IDs. Cada cobro anterior queda en
-- un lote propio cuyo id es el mismo del cobro. Los medios que no se reconocen
-- pasan a «otro» y el texto original se guarda en la referencia.
BEGIN;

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

COMMIT;
