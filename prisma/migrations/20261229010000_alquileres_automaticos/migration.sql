-- Ajustes por índice, cargos mensuales sin interruptor y contratos en curso.

-- ── Índices oficiales ─────────────────────────────────────────────────
-- Son los mismos para todas las inmobiliarias. ICL: un valor por día (BCRA).
-- IPC: un valor por mes, fechado el día 1 (INDEC). `provisional` marca un mes de
-- IPC calculado con la variación publicada hasta que esté el índice exacto.
CREATE TABLE rental_indices (
  kind text NOT NULL CHECK (kind IN ('ICL','IPC')),
  day date NOT NULL,
  value numeric(18,6) NOT NULL CHECK (value > 0),
  provisional boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, day)
);
ALTER TABLE rental_indices ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_indices FORCE ROW LEVEL SECURITY;
REVOKE ALL ON rental_indices FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON rental_indices TO app_rt;
CREATE POLICY rental_indices_read ON rental_indices FOR SELECT USING (true);
CREATE POLICY rental_indices_create ON rental_indices FOR INSERT WITH CHECK (ctx_rol() = 'worker');
CREATE POLICY rental_indices_edit ON rental_indices FOR UPDATE USING (ctx_rol() = 'worker') WITH CHECK (ctx_rol() = 'worker');

-- ── Contratos ─────────────────────────────────────────────────────────
ALTER TABLE rental_contracts
  -- Cómo se cobra un mes que el contrato no cubre entero. Los contratos que ya
  -- existían cobraban siempre el mes completo.
  ADD COLUMN partial_months text NOT NULL DEFAULT 'completo' CHECK (partial_months IN ('proporcional','completo')),
  ADD COLUMN first_amount numeric(14,2) CHECK (first_amount > 0),
  -- Primer mes que emite el sistema. Lo anterior se cargó al ingresar el contrato.
  ADD COLUMN billing_from date CHECK (extract(day FROM billing_from) = 1),
  -- Situación al ingresar un contrato en curso: { pagado_hasta, pendientes, saldo_a_favor, desde }.
  ADD COLUMN opening jsonb CHECK (jsonb_typeof(opening) = 'object'),
  -- Saldo a favor del inquilino. Se descuenta de los próximos meses.
  ADD COLUMN credit numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0);
ALTER TABLE rental_contracts ALTER COLUMN partial_months SET DEFAULT 'proporcional';
GRANT UPDATE (partial_months, first_amount, billing_from, opening, credit) ON rental_contracts TO app_rt;

-- La actividad registra operaciones de personas, no este dato inicial.
ALTER TABLE rental_contracts DISABLE TRIGGER rental_activity;
UPDATE rental_contracts SET billing_from = greatest(date_trunc('month', start_date),
  date_trunc('month', now() AT TIME ZONE 'America/Argentina/Tucuman'))::date WHERE status = 'vigente';
ALTER TABLE rental_contracts ENABLE TRIGGER rental_activity;

-- Una renovación cobra los meses incompletos igual que el contrato anterior.
CREATE OR REPLACE FUNCTION rental_renewal_context() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE source public.rental_contracts;
BEGIN
 IF NEW.renewed_from_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO STRICT source FROM public.rental_contracts WHERE id=NEW.renewed_from_id AND tenant_id=NEW.tenant_id AND property_id=NEW.property_id
 AND owner_person_id=NEW.owner_person_id AND tenant_person_id=NEW.tenant_person_id;
 IF TG_WHEN='BEFORE' THEN
   NEW.deposit:=source.deposit;
   NEW.deposit_currency:=source.deposit_currency;
   NEW.partial_months:=source.partial_months;
 ELSE
   INSERT INTO public.fic_payers(tenant_id,contract_id,person_id,created_by,relationship)
   SELECT NEW.tenant_id,NEW.id,f.person_id,NEW.created_by_id,f.relationship FROM public.fic_payers f
   WHERE f.tenant_id=NEW.tenant_id AND f.contract_id=source.id AND f.ended_at IS NULL;
 END IF;
 RETURN NEW;
END $$;

-- ── Reglas de cobro ───────────────────────────────────────────────────
-- Próximo ajuste sin confirmar, según las condiciones que rigen en `day`. Si más
-- adelante hay condiciones nuevas, mandan ellas.
CREATE FUNCTION rental_next_adjustment(cid uuid, day date) RETURNS date
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT min(d)::date FROM rental_contracts c
  JOIN LATERAL (SELECT * FROM rental_terms WHERE contract_id = c.id AND effective_period <= day
    ORDER BY effective_period DESC, created_at DESC, id DESC LIMIT 1) t ON t.frequency_months > 0
  CROSS JOIN LATERAL generate_series(t.first_adjustment_period::timestamp, c.end_date::timestamp, make_interval(months => t.frequency_months)) d
  WHERE c.id = cid AND c.status = 'vigente'
    AND d > coalesce((SELECT max(effective_period) FROM rental_adjustments WHERE contract_id = cid), '-infinity'::date)
    AND NOT EXISTS (SELECT FROM rental_terms v WHERE v.contract_id = cid AND v.effective_period > day AND v.effective_period <= d)
$$;

-- Importe del alquiler de un mes. Nulo: ese mes no se cobra.
CREATE FUNCTION rental_month_amount(c rental_contracts, m date) RETURNS numeric
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public AS $$
DECLARE
  rent numeric;
  ini date := date_trunc('month', c.start_date); fin date := date_trunc('month', c.end_date);
  dias int := extract(day FROM m + interval '1 month - 1 day');
  desde int := extract(day FROM c.start_date); hasta int := extract(day FROM c.end_date);
BEGIN
  IF m < ini OR m > fin THEN RETURN NULL; END IF;
  IF m = ini AND c.first_amount IS NOT NULL THEN RETURN c.first_amount; END IF;
  SELECT amount INTO rent FROM public.rental_adjustments
    WHERE contract_id = c.id AND effective_period <= m ORDER BY effective_period DESC LIMIT 1;
  rent := coalesce(rent, c.monthly_rent);
  IF c.partial_months = 'completo' THEN
    -- Del 15 al 14, los últimos días ya quedaron pagos con el mes anterior.
    RETURN CASE WHEN m = fin AND fin <> ini AND hasta < desde THEN NULL ELSE rent END;
  END IF;
  IF m <> ini THEN desde := 1; END IF;
  IF m <> fin THEN hasta := dias; END IF;
  RETURN round(rent * (hasta - desde + 1) / dias, 2);
END $$;

-- Emite un mes y descuenta el saldo a favor. Uso interno de las funciones de abajo.
CREATE FUNCTION rental_issue_month(cid uuid, m date, how text) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE c public.rental_contracts; valor numeric; cargo uuid; usa numeric; lote uuid; paga uuid;
BEGIN
  SELECT * INTO STRICT c FROM public.rental_contracts WHERE id = cid FOR UPDATE;
  IF EXISTS (SELECT FROM public.rental_charges WHERE contract_id = cid AND period = m AND concept = 'alquiler') THEN RETURN 'existente'; END IF;
  valor := public.rental_month_amount(c, m);
  IF valor IS NULL OR valor <= 0 THEN RETURN 'fuera'; END IF;
  -- Un mes con ajuste sin confirmar espera: no sale con el importe viejo.
  IF public.rental_next_adjustment(cid, m) <= m THEN RETURN 'ajuste_pendiente'; END IF;
  PERFORM set_config('rental.activity', '', true);
  INSERT INTO public.rental_charges(tenant_id, contract_id, created_by_id, period, due_date, amount, currency, concept, origin)
  VALUES (c.tenant_id, cid, CASE how WHEN 'manual' THEN public.ctx_user_id() END, m,
    greatest(c.start_date, least(m + c.due_day - 1, (m + interval '1 month - 1 day')::date)), valor, c.currency, 'alquiler', how)
  RETURNING id INTO cargo;
  IF c.credit > 0 THEN
    usa := least(c.credit, valor);
    paga := coalesce((SELECT person_id FROM public.fic_payers WHERE contract_id = cid AND ended_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1), c.tenant_person_id);
    PERFORM set_config('rental.activity', jsonb_build_object('table', 'rental_payment_batches', 'action', 'cobro.registrado',
      'summary', 'Aplicó saldo a favor al alquiler de ' || to_char(m, 'MM/YYYY'))::text, true);
    INSERT INTO public.rental_payment_batches(tenant_id, contract_id, created_by_id, idempotency_key, amount, currency, paid_at, method, payer_person_id, reference)
    VALUES (c.tenant_id, cid, coalesce(public.ctx_user_id(), c.created_by_id), gen_random_uuid(), usa, c.currency,
      (now() AT TIME ZONE 'America/Argentina/Tucuman')::date, 'otro', paga, 'Saldo a favor') RETURNING id INTO lote;
    INSERT INTO public.rental_payments(tenant_id, charge_id, created_by_id, batch_id, payer_person_id, idempotency_key, amount, paid_at, method, reference)
    VALUES (c.tenant_id, cargo, coalesce(public.ctx_user_id(), c.created_by_id), lote, paga, gen_random_uuid(), usa,
      (now() AT TIME ZONE 'America/Argentina/Tucuman')::date, 'otro', 'Saldo a favor');
    PERFORM set_config('rental.activity', jsonb_build_object('table', 'rental_contracts', 'action', 'contrato.saldo_a_favor',
      'summary', 'Descontó saldo a favor')::text, true);
    UPDATE public.rental_contracts SET credit = credit - usa WHERE id = cid;
    PERFORM set_config('rental.activity', '', true);
  END IF;
  RETURN 'generado';
END $$;

-- Pone al día un contrato: desde el primer mes a su cargo hasta `day`.
CREATE FUNCTION rental_issue_until(cid uuid, day date) RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE c public.rental_contracts; m date; r text; n int := 0; tope date := date_trunc('month', day);
BEGIN
  SELECT * INTO c FROM public.rental_contracts WHERE id = cid AND status = 'vigente' AND deleted_at IS NULL AND start_date <= day;
  IF NOT FOUND THEN RETURN 0; END IF;
  FOR m IN SELECT g::date FROM generate_series(coalesce(c.billing_from, tope)::timestamp, tope::timestamp, interval '1 month') g LOOP
    r := public.rental_issue_month(cid, m, 'automatico');
    IF r = 'generado' THEN n := n + 1; END IF;
    EXIT WHEN r = 'ajuste_pendiente';
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION rental_issue_month(uuid, date, text), rental_issue_until(uuid, date) FROM PUBLIC;

-- Tarea automática: todos los contratos vigentes.
CREATE OR REPLACE FUNCTION rental_period_charges(day date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE cid uuid; n int := 0;
BEGIN
  IF public.ctx_rol() IS DISTINCT FROM 'worker' THEN RAISE EXCEPTION 'worker required' USING ERRCODE='42501'; END IF;
  FOR cid IN SELECT id FROM public.rental_contracts WHERE status = 'vigente' AND deleted_at IS NULL AND start_date <= day
    AND end_date >= date_trunc('month', day)::date ORDER BY id LOOP
    n := n + public.rental_issue_until(cid, day);
  END LOOP;
  RETURN n;
END $$;

-- Lo mismo, a pedido de quien administra el contrato.
CREATE FUNCTION rental_can_manage(cid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT FROM rental_contracts WHERE id = cid AND tenant_id = ctx_tenant_id())
    AND (ctx_rol() = 'admin' OR (ctx_rol() = 'agente' AND seller_rental_contract(cid)))
$$;
CREATE FUNCTION rental_contract_charges(cid uuid, day date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT public.rental_can_manage(cid) THEN RAISE EXCEPTION 'Contrato no disponible' USING ERRCODE = '42501'; END IF;
  RETURN public.rental_issue_until(cid, day);
END $$;
CREATE FUNCTION rental_contract_month(cid uuid, m date) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT public.rental_can_manage(cid) THEN RAISE EXCEPTION 'Contrato no disponible' USING ERRCODE = '42501'; END IF;
  RETURN public.rental_issue_month(cid, m, 'manual');
END $$;

-- Pasa a un ajuste recién confirmado los meses que ya habían salido. No toca un
-- mes liquidado ni lo deja por debajo de lo cobrado.
CREATE FUNCTION rental_reprice(cid uuid, desde date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n int;
BEGIN
  IF NOT public.rental_can_manage(cid) THEN RAISE EXCEPTION 'Contrato no disponible' USING ERRCODE = '42501'; END IF;
  UPDATE public.rental_charges ch SET amount = public.rental_month_amount(c, ch.period)
  FROM public.rental_contracts c
  WHERE c.id = cid AND ch.contract_id = cid AND ch.concept = 'alquiler' AND ch.period >= greatest(desde, c.billing_from)
    AND ch.amount IS DISTINCT FROM public.rental_month_amount(c, ch.period)
    AND public.rental_month_amount(c, ch.period) >= coalesce((SELECT sum(amount) FROM public.rental_payments WHERE charge_id = ch.id AND voided_at IS NULL), 0)
    AND NOT EXISTS (SELECT FROM public.rental_settlements WHERE charge_id = ch.id AND status <> 'cancelada');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION rental_can_manage(uuid), rental_contract_charges(uuid, date), rental_contract_month(uuid, date), rental_reprice(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_can_manage(uuid), rental_contract_charges(uuid, date), rental_contract_month(uuid, date), rental_reprice(uuid, date) TO app_rt;

-- ── Avisos de ajustes listos para confirmar ───────────────────────────
CREATE TABLE rental_adjustment_notices (
  contract_id uuid NOT NULL REFERENCES rental_contracts(id) ON DELETE CASCADE,
  period date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (contract_id, period)
);
ALTER TABLE rental_adjustment_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_adjustment_notices FORCE ROW LEVEL SECURITY;
REVOKE ALL ON rental_adjustment_notices FROM PUBLIC, app_rt;

-- Contratos con ajuste sin confirmar hasta `hasta`, de todas las inmobiliarias.
CREATE FUNCTION rental_adjustments_due(hasta date) RETURNS TABLE(contract_id uuid, period date, method text, frequency int, fixed numeric, rent numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF public.ctx_rol() IS DISTINCT FROM 'worker' THEN RAISE EXCEPTION 'worker required' USING ERRCODE='42501'; END IF;
  RETURN QUERY SELECT c.id, x.p, t.adjustment_method, t.frequency_months, t.fixed_percent,
      coalesce((SELECT a.amount FROM public.rental_adjustments a WHERE a.contract_id = c.id ORDER BY a.effective_period DESC LIMIT 1), c.monthly_rent)
    FROM public.rental_contracts c
    CROSS JOIN LATERAL (SELECT public.rental_next_adjustment(c.id, hasta) AS p) x
    JOIN LATERAL (SELECT * FROM public.rental_terms r WHERE r.contract_id = c.id AND r.effective_period <= hasta
      ORDER BY r.effective_period DESC, r.created_at DESC, r.id DESC LIMIT 1) t ON true
    WHERE c.status = 'vigente' AND c.deleted_at IS NULL AND x.p <= hasta
      AND NOT EXISTS (SELECT FROM public.rental_adjustment_notices n WHERE n.contract_id = c.id AND n.period = x.p);
END $$;

-- Un aviso por persona, aunque haya varios contratos. No se repite por contrato y mes.
CREATE FUNCTION rental_notify_adjustments(ids uuid[], periods date[]) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n int;
BEGIN
  IF public.ctx_rol() IS DISTINCT FROM 'worker' THEN RAISE EXCEPTION 'worker required' USING ERRCODE='42501'; END IF;
  WITH nuevos AS (
    INSERT INTO public.rental_adjustment_notices(contract_id, period) SELECT * FROM unnest(ids, periods)
    ON CONFLICT DO NOTHING RETURNING contract_id
  )
  INSERT INTO public.notifications(tenant_id, user_id, title, body, href)
  SELECT c.tenant_id, u.id, 'Ajustes de alquiler', CASE count(*)
      WHEN 1 THEN 'El ajuste de ' || min(p.titulo) || ' está listo para confirmar.'
      ELSE 'Hay ' || count(*) || ' ajustes listos para confirmar.' END, '/alquileres/ajustes'
  FROM nuevos JOIN public.rental_contracts c ON c.id = nuevos.contract_id JOIN public.properties p ON p.id = c.property_id
  JOIN public.users u ON u.tenant_id = c.tenant_id AND u.estado = 'activo' AND u.deleted_at IS NULL
    AND (u.rol = 'admin' OR (u.rol = 'agente' AND p.user_id = u.id))
  GROUP BY c.tenant_id, u.id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION rental_adjustments_due(date), rental_notify_adjustments(uuid[], date[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_adjustments_due(date), rental_notify_adjustments(uuid[], date[]) TO app_rt;
