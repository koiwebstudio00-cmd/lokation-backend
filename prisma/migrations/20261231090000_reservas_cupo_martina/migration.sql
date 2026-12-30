BEGIN;

-- La clave sobrevive al reintento y no contiene el texto del mensaje.
CREATE TABLE martina_reservas (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  operation_key text NOT NULL,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  mes date NOT NULL,
  concepto text NOT NULL CHECK (concepto IN ('mensaje','seguimiento','aviso')),
  huella bytea NOT NULL,
  paso integer,
  plantilla_id uuid,
  intento_id uuid UNIQUE REFERENCES outbound_message_attempts(id) ON DELETE SET NULL,
  estado text NOT NULL CHECK (estado IN ('reservada','en_envio','consumida','liberada')),
  creada_at timestamptz NOT NULL DEFAULT now(),
  resuelta_at timestamptz,
  PRIMARY KEY (tenant_id, operation_key)
);
CREATE INDEX martina_reservas_saldo ON martina_reservas(tenant_id, mes, concepto, estado);
ALTER TABLE martina_reservas ENABLE ROW LEVEL SECURITY;
ALTER TABLE martina_reservas FORCE ROW LEVEL SECURITY;
REVOKE ALL ON martina_reservas FROM app_rt;
GRANT SELECT ON martina_reservas TO app_rt;
CREATE POLICY reservas_worker ON martina_reservas FOR SELECT
  USING (ctx_rol()='worker' AND tenant_id=ctx_tenant_id());

CREATE FUNCTION clave_cupo(c text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE c WHEN 'mensaje' THEN 'mensajes_ia' WHEN 'seguimiento' THEN 'seguimientos'
    WHEN 'contrato' THEN 'contratos_ia' END
$$;
CREATE FUNCTION concepto_seguimiento(inmo uuid, plantilla boolean) RETURNS text LANGUAGE sql STABLE
  AS $$ SELECT 'seguimiento'::text $$;
REVOKE ALL ON FUNCTION clave_cupo(text), concepto_seguimiento(uuid,boolean) FROM PUBLIC;

-- Una reserva todavía sin intento expira. Una vez contactado el canal solo se
-- libera si hay cancelación comprobada. Un timeout sigue ocupando su plaza.
CREATE OR REPLACE FUNCTION cupo_restante(clave text) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT limite_de(ctx_tenant_id(),clave)
    - coalesce((SELECT sum(cantidad)::integer FROM consumo_mensual
      WHERE tenant_id=ctx_tenant_id() AND mes=mes_de(now()) AND clave_cupo(concepto)=clave),0)
    - (SELECT count(*)::integer FROM martina_reservas
      WHERE tenant_id=ctx_tenant_id() AND mes=mes_de(now()) AND clave_cupo(concepto)=clave
        AND (estado='en_envio' OR (estado='reservada' AND creada_at>now()-interval '10 minutes')))
$$;

-- El lote se reserva en la transacción que fija la respuesta. El despacho
-- directo puede reservar y asociar su intento en un solo paso.
CREATE FUNCTION reservar_salidas(chat uuid, claves text[], textos text[], clase text,
  intento uuid, paso_actual integer, plantilla uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  inmo uuid := ctx_tenant_id();
  c text := clase;
  prev martina_reservas;
  i integer;
  nuevas integer := 0;
  saldo integer;
  disponible boolean;
BEGIN
  IF inmo IS NULL OR ctx_rol() NOT IN ('worker','agent') OR
    NOT EXISTS (SELECT FROM conversations WHERE id=chat AND tenant_id=inmo) OR
    cardinality(claves) NOT BETWEEN 1 AND 3 OR cardinality(claves)<>cardinality(textos) OR
    (SELECT count(DISTINCT k) FROM unnest(claves) k)<>cardinality(claves) OR
    (intento IS NULL AND (clase<>'mensaje' OR ctx_rol()<>'agent')) OR
    (intento IS NOT NULL AND (ctx_rol()<>'worker' OR cardinality(claves)<>1 OR NOT EXISTS (
      SELECT FROM outbound_message_attempts a WHERE a.id=intento AND a.tenant_id=inmo
        AND a.conversation_id=chat AND a.operation_key=claves[1] AND a.content=textos[1] AND a.status='attempted')))
  THEN RAISE EXCEPTION 'Reserva inválida' USING ERRCODE='42501'; END IF;
  IF clase='aviso' AND NOT EXISTS (
    SELECT FROM outbound_message_attempts a JOIN handoffs h ON h.id=a.handoff_id AND h.tenant_id=a.tenant_id
    WHERE a.id=intento AND h.conversation_id=chat AND h.motivo='limite_mensual' AND h.resultado='pendiente'
      AND a.operation_key LIKE 'adjunto:%' AND a.content='¡Gracias por escribirnos! Una persona del equipo te va a responder por acá.'
  ) THEN RAISE EXCEPTION 'Aviso inválido' USING ERRCODE='42501'; END IF;
  IF clase='seguimiento' THEN c := concepto_seguimiento(inmo, paso_actual=4 AND plantilla IS NOT NULL); END IF;

  -- También protege el primer mensaje del mes, cuando el agregado aún no existe.
  PERFORM pg_advisory_xact_lock(hashtextextended('martina:'||inmo,0));
  FOR i IN 1..cardinality(claves) LOOP
    SELECT * INTO prev FROM martina_reservas WHERE tenant_id=inmo AND operation_key=claves[i] FOR UPDATE;
    IF FOUND THEN
      IF prev.conversation_id<>chat OR prev.huella<>sha256(convert_to(textos[i],'UTF8')) OR prev.concepto<>c
        OR prev.estado='liberada' OR (intento IS NOT NULL AND prev.intento_id IS NOT NULL AND prev.intento_id<>intento)
        THEN RETURN false; END IF;
      IF prev.estado='reservada' AND (prev.creada_at<=now()-interval '10 minutes' OR prev.mes<>mes_de(now())) THEN
        nuevas := nuevas+1;
      END IF;
    ELSE nuevas := nuevas+1;
    END IF;
  END LOOP;
  saldo := cupo_restante(clave_cupo(c));
  disponible := saldo IS NULL OR saldo>=nuevas OR nuevas=0;
  IF NOT disponible THEN RETURN false; END IF;
  FOR i IN 1..cardinality(claves) LOOP
    INSERT INTO martina_reservas AS r(tenant_id,operation_key,conversation_id,mes,concepto,huella,paso,plantilla_id,intento_id,estado)
    VALUES (inmo,claves[i],chat,mes_de(now()),c,sha256(convert_to(textos[i],'UTF8')),paso_actual,plantilla,intento,
      CASE WHEN intento IS NULL THEN 'reservada' ELSE 'en_envio' END)
    ON CONFLICT (tenant_id,operation_key) DO UPDATE SET
      intento_id=excluded.intento_id, estado=excluded.estado, creada_at=now(), mes=excluded.mes
      WHERE r.estado='reservada';
  END LOOP;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION reservar_salidas(uuid,text[],text[],text,uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reservar_salidas(uuid,text[],text[],text,uuid,integer,uuid) TO app_rt;

CREATE FUNCTION registrar_unidad_martina(inmo uuid, periodo date, c text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  unidad text := CASE c WHEN 'mensaje' THEN 'mensajes' ELSE 'seguimientos' END;
  aviso text := CASE c WHEN 'mensaje' THEN 'cupo' ELSE 'cupo_seguimientos' END;
  total integer;
  tope integer;
BEGIN
  IF c='aviso' THEN RETURN; END IF;
  INSERT INTO consumo_mensual AS m(tenant_id,mes,concepto,cantidad) VALUES(inmo,periodo,c,1)
    ON CONFLICT (tenant_id,mes,concepto,modelo) DO UPDATE SET cantidad=m.cantidad+1 RETURNING cantidad INTO total;
  IF periodo<>mes_de(now()) THEN RETURN; END IF;
  tope := limite_de(inmo,clave_cupo(c));
  IF tope>0 AND total=tope THEN
    PERFORM avisar_inmobiliaria(inmo,aviso,jsonb_build_object('limite',tope),'/whatsapp/ajustes-agente');
    PERFORM avisar_plataforma('cupo','Cupo de Martina completo',(SELECT nombre FROM tenants WHERE id=inmo)
      || ' usó los ' || tope || ' ' || unidad || ' de este mes.', '/inmobiliarias/'||inmo||'?seccion=suscripcion');
  ELSIF tope>0 AND total=ceil(tope*0.8)::integer THEN
    PERFORM avisar_inmobiliaria(inmo,'cupo_80',jsonb_build_object('usados',total,'limite',tope,'que',unidad),'/whatsapp/ajustes-agente');
  END IF;
END $$;
REVOKE ALL ON FUNCTION registrar_unidad_martina(uuid,date,text) FROM PUBLIC;

CREATE FUNCTION resolver_reserva_martina() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r martina_reservas;
BEGIN
  UPDATE martina_reservas SET estado=CASE WHEN NEW.status='sent' THEN 'consumida' ELSE 'liberada' END,resuelta_at=now()
    WHERE intento_id=NEW.id AND tenant_id=NEW.tenant_id AND estado='en_envio' RETURNING * INTO r;
  IF FOUND AND NEW.status='sent' THEN PERFORM registrar_unidad_martina(r.tenant_id,r.mes,r.concepto); END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION resolver_reserva_martina() FROM PUBLIC;
CREATE TRIGGER resolver_reserva_martina AFTER UPDATE OF status ON outbound_message_attempts
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('sent','cancelled'))
  EXECUTE FUNCTION resolver_reserva_martina();

-- Los procesos anteriores todavía registran el consumo al insertar el historial.
CREATE OR REPLACE FUNCTION contar_mensaje_martina() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW.meta ? 'outbound_attempt_id' AND EXISTS (
    SELECT FROM martina_reservas WHERE tenant_id=NEW.tenant_id AND conversation_id=NEW.conversation_id
      AND intento_id::text=NEW.meta->>'outbound_attempt_id' AND estado='consumida'
  ) THEN RETURN NULL; END IF;
  PERFORM registrar_unidad_martina(NEW.tenant_id,mes_de(now()),
    CASE WHEN NEW.meta ?| ARRAY['automatic_followup','oportunidad_id'] THEN
      concepto_seguimiento(NEW.tenant_id, NEW.tipo='plantilla' AND NEW.meta->>'automatic_followup'='true'
        AND NEW.meta->>'followup_step'='4' AND NOT NEW.meta ? 'oportunidad_id')
    ELSE 'mensaje' END);
  RETURN NULL;
END $$;
COMMIT;
