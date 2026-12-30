-- Recibos de los cobros de alquiler, numerados por inmobiliaria.

-- Membrete: lo que no está en el perfil público de la inmobiliaria.
ALTER TABLE tenants
  ADD COLUMN razon_social text CHECK (length(razon_social) BETWEEN 2 AND 160),
  ADD COLUMN cuit text CHECK (cuit ~ '^[0-9]{11}$');

-- `data` guarda quién pagó, de qué alquiler, qué se cobró y qué saldo quedó en ese
-- momento: el recibo entregado no cambia si después cambia el contrato.
CREATE TABLE rental_receipts (
  batch_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  issued_by_id uuid NOT NULL REFERENCES users(id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  -- Última vez que se corrigió el cobro después de emitirlo.
  revised_at timestamptz,
  UNIQUE (tenant_id, number),
  FOREIGN KEY (batch_id, tenant_id) REFERENCES rental_payment_batches(id, tenant_id) ON DELETE RESTRICT
);
ALTER TABLE rental_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON rental_receipts FROM PUBLIC, app_rt;
-- Se emiten y se corrigen solo por las funciones de abajo.
GRANT SELECT ON rental_receipts TO app_rt;
CREATE POLICY rental_receipts_read ON rental_receipts FOR SELECT USING (tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin','agente')
  AND EXISTS (SELECT FROM rental_payment_batches b WHERE b.id = batch_id));

CREATE FUNCTION rental_receipt_person(pid uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT jsonb_build_object('nombre', p.nombre, 'dni', f.dni, 'cuit', f.cuit)
  FROM public.rental_people p LEFT JOIN public.fic_profiles f ON f.person_id = p.id WHERE p.id = pid
$$;

-- Emite el recibo de un cobro, o devuelve el número que ya tiene. Un cobro revertido sin recibo no emite.
CREATE FUNCTION rental_receipt_issue(bid uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE b public.rental_payment_batches; c public.rental_contracts; n integer;
BEGIN
  SELECT * INTO b FROM public.rental_payment_batches WHERE id = bid AND tenant_id = public.ctx_tenant_id();
  IF NOT FOUND OR NOT public.rental_can_manage(b.contract_id) THEN RAISE EXCEPTION 'Cobro no disponible' USING ERRCODE = '42501'; END IF;
  -- De a uno por inmobiliaria: los números salen seguidos y sin repetir.
  PERFORM pg_advisory_xact_lock(hashtextextended('recibos:' || b.tenant_id, 0));
  SELECT number INTO n FROM public.rental_receipts WHERE batch_id = bid;
  IF FOUND THEN RETURN n; END IF;
  IF b.voided_at IS NOT NULL THEN RETURN NULL; END IF;
  SELECT * INTO STRICT c FROM public.rental_contracts WHERE id = b.contract_id;
  SELECT coalesce(max(number), 0) + 1 INTO n FROM public.rental_receipts WHERE tenant_id = b.tenant_id;
  INSERT INTO public.rental_receipts(batch_id, tenant_id, number, issued_by_id, data)
  SELECT b.id, b.tenant_id, n, public.ctx_user_id(), jsonb_build_object(
    'pagador', public.rental_receipt_person(coalesce(b.payer_person_id, c.tenant_person_id)),
    'inquilino', public.rental_receipt_person(c.tenant_person_id),
    'propietario', (SELECT nombre FROM public.rental_people WHERE id = c.owner_person_id),
    'propiedad', p.titulo, 'direccion', concat_ws(', ', nullif(trim(p.direccion), ''), nullif(trim(p.ciudad), '')),
    'detalle', (SELECT jsonb_agg(jsonb_build_object('concepto', ch.concept, 'periodo', to_char(ch.period, 'YYYY-MM'), 'importe', pm.amount::text,
        'saldo', (ch.amount - (SELECT sum(o.amount) FROM public.rental_payments o WHERE o.charge_id = ch.id AND o.voided_at IS NULL
          AND (o.batch_id = b.id OR o.created_at < b.created_at)))::text) ORDER BY ch.period, ch.concept <> 'alquiler', ch.concept)
      FROM public.rental_payments pm JOIN public.rental_charges ch ON ch.id = pm.charge_id WHERE pm.batch_id = b.id))
  FROM public.properties p WHERE p.id = c.property_id;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION rental_receipt_person(uuid), rental_receipt_issue(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_receipt_issue(uuid) TO app_rt;

-- Corregir el cobro corrige su recibo, con el mismo número.
CREATE FUNCTION rental_receipt_revise() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.rental_receipts r SET revised_at = now(), data = CASE WHEN OLD.payer_person_id IS NOT DISTINCT FROM NEW.payer_person_id THEN r.data
    ELSE r.data || jsonb_build_object('pagador', coalesce(public.rental_receipt_person(NEW.payer_person_id), r.data->'inquilino')) END
  WHERE r.batch_id = NEW.id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION rental_receipt_revise() FROM PUBLIC;
CREATE TRIGGER rental_receipt_revise AFTER UPDATE ON rental_payment_batches FOR EACH ROW
  WHEN ((OLD.paid_at, OLD.method, OLD.reference, OLD.payer_person_id) IS DISTINCT FROM (NEW.paid_at, NEW.method, NEW.reference, NEW.payer_person_id))
  EXECUTE FUNCTION rental_receipt_revise();

-- Membrete de los recibos: los últimos datos guardados de la inmobiliaria y su logo.
-- El vendedor también emite recibos, pero no lee el perfil en edición: por eso es una función.
CREATE FUNCTION rental_receipt_issuer(OUT perfil jsonb, OUT logo bytea)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE tid uuid := public.ctx_tenant_id(); guardado jsonb;
BEGIN
  IF tid IS NULL OR public.ctx_rol() NOT IN ('admin','agente') THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  SELECT CASE jsonb_typeof(t.config_sitio) WHEN 'object' THEN t.config_sitio ELSE '{}' END || jsonb_build_object('nombre', t.nombre, 'logo_url', t.logo_url),
      jsonb_build_object('razon_social', t.razon_social, 'cuit', t.cuit)
    INTO STRICT perfil, guardado FROM public.tenants t WHERE t.id = tid;
  -- El perfil con versiones y las imágenes propias llegan con el editor de la web.
  IF to_regclass('public.site_revisions') IS NOT NULL THEN
    DECLARE version jsonb; BEGIN
      EXECUTE 'SELECT config FROM public.site_revisions WHERE tenant_id = $1 ORDER BY version DESC LIMIT 1' INTO version USING tid;
      perfil := perfil || coalesce(version, '{}');
    END;
  END IF;
  IF to_regclass('public.site_assets') IS NOT NULL THEN
    EXECUTE 'SELECT bytes FROM public.site_assets WHERE tenant_id = $1 AND id::text = $2' INTO logo
      USING tid, substring(perfil->>'logo_url' FROM '/v1/public/sites/[^/]+/media/([0-9a-f-]{36})$');
  END IF;
  perfil := (SELECT coalesce(jsonb_object_agg(key, value), '{}') FROM jsonb_each(perfil)
    WHERE key IN ('nombre','direccion','ciudad','telefono','email','logo_url')) || guardado;
END $$;
REVOKE ALL ON FUNCTION rental_receipt_issuer() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_receipt_issuer() TO app_rt;
