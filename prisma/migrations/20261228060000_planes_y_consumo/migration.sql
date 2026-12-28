-- Planes, límites y habilitación de Martina por inmobiliaria, a cargo de la app
-- de superadmin. Un límite ausente o nulo significa sin límite.
CREATE TABLE planes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nombre text NOT NULL CHECK (length(btrim(nombre)) BETWEEN 2 AND 60),
  limites jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(limites)='object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX planes_nombre ON planes(lower(nombre));
ALTER TABLE planes ENABLE ROW LEVEL SECURITY;
ALTER TABLE planes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON planes FROM app_rt;
GRANT SELECT,INSERT,DELETE ON planes TO app_rt;
GRANT UPDATE(nombre,limites) ON planes TO app_rt;
CREATE POLICY planes_plataforma ON planes USING (is_super_admin()) WITH CHECK (is_super_admin());

INSERT INTO planes(nombre,limites) VALUES ('Inicial','{"propiedades":80,"mensajes_ia":1000,"seguimientos":50}');

ALTER TABLE tenants
  ADD COLUMN plan_id uuid REFERENCES planes(id),
  -- Excepciones de esta inmobiliaria: pisan el límite del plan clave por clave.
  ADD COLUMN limites jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(limites)='object'),
  ADD COLUMN martina_habilitada boolean NOT NULL DEFAULT false;
UPDATE tenants SET plan_id=(SELECT id FROM planes), martina_habilitada=agente_activo,
  limites=CASE WHEN property_limit<>80 THEN jsonb_build_object('propiedades',property_limit) ELSE '{}'::jsonb END;
-- agente_activo es la pausa que maneja la inmobiliaria. Solo vale con Martina habilitada.
ALTER TABLE tenants ADD CONSTRAINT martina_activa_requiere_habilitacion CHECK (NOT agente_activo OR martina_habilitada);

CREATE FUNCTION tenant_solo_plataforma() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- 'none' es una conexión de mantenimiento, sin contexto de la aplicación.
  IF ctx_rol() NOT IN ('super_admin','none') THEN
    RAISE EXCEPTION 'El plan y la habilitación de Martina los administra la plataforma.' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tenant_solo_plataforma BEFORE UPDATE OF plan_id,limites,martina_habilitada ON tenants
  FOR EACH ROW WHEN (OLD.plan_id IS DISTINCT FROM NEW.plan_id OR OLD.limites IS DISTINCT FROM NEW.limites
    OR OLD.martina_habilitada IS DISTINCT FROM NEW.martina_habilitada)
  EXECUTE FUNCTION tenant_solo_plataforma();

-- Uso interno de las funciones de abajo. La aplicación solo consulta el propio.
CREATE FUNCTION limite_de(inmobiliaria uuid, clave text) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT ((coalesce(p.limites,'{}'::jsonb) || t.limites)->>clave)::integer
  FROM public.tenants t LEFT JOIN public.planes p ON p.id=t.plan_id WHERE t.id=inmobiliaria
$$;
REVOKE ALL ON FUNCTION limite_de(uuid,text) FROM PUBLIC;
CREATE FUNCTION limite_propio(clave text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$ SELECT limite_de(ctx_tenant_id(),clave) $$;
REVOKE ALL ON FUNCTION limite_propio(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION limite_propio(text) TO app_rt;

CREATE OR REPLACE FUNCTION property_quota() RETURNS TABLE(usadas integer, limite integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT (SELECT count(*)::integer FROM public.properties p WHERE p.tenant_id=t.id), public.limite_de(t.id,'propiedades')
  FROM public.tenants t
  WHERE t.id=public.ctx_tenant_id() AND public.ctx_rol() IN ('admin','agente','community');
$$;
ALTER TABLE tenants DROP COLUMN property_limit;

-- Consumo por mes calendario de Tucumán. Se suma al enviar, así que borrar una
-- consulta no devuelve cupo. Los tokens son los que informa OpenAI.
CREATE FUNCTION mes_de(momento timestamptz) RETURNS date LANGUAGE sql IMMUTABLE AS
  $$ SELECT date_trunc('month', momento AT TIME ZONE 'America/Argentina/Tucuman')::date $$;

CREATE TABLE consumo_mensual (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  mes date NOT NULL,
  concepto text NOT NULL CHECK (concepto IN ('mensaje','seguimiento','respuesta','adjunto','prueba')),
  modelo text NOT NULL DEFAULT '' CHECK (length(modelo)<=120),
  cantidad integer NOT NULL DEFAULT 0,
  tokens_entrada bigint NOT NULL DEFAULT 0,
  tokens_salida bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id,mes,concepto,modelo)
);
ALTER TABLE consumo_mensual ENABLE ROW LEVEL SECURITY;
ALTER TABLE consumo_mensual FORCE ROW LEVEL SECURITY;
REVOKE ALL ON consumo_mensual FROM app_rt;
GRANT SELECT ON consumo_mensual TO app_rt;
CREATE POLICY consumo_lectura ON consumo_mensual FOR SELECT USING (
  is_super_admin() OR (ctx_rol()='admin' AND tenant_id=ctx_tenant_id())
);

INSERT INTO consumo_mensual(tenant_id,mes,concepto,cantidad)
SELECT tenant_id, mes_de(created_at), CASE WHEN coalesce(meta ?| ARRAY['automatic_followup','oportunidad_id'],false)
  THEN 'seguimiento' ELSE 'mensaje' END, count(*)
FROM conversation_messages WHERE rol='agente_ia' GROUP BY 1,2,3;

CREATE FUNCTION contar_mensaje_martina() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=public,pg_temp AS $$
DECLARE
  seguimiento boolean := coalesce(NEW.meta ?| ARRAY['automatic_followup','oportunidad_id'],false);
  unidad text := CASE WHEN seguimiento THEN 'seguimientos' ELSE 'mensajes' END;
  total integer; tope integer;
BEGIN
  INSERT INTO consumo_mensual AS c (tenant_id,mes,concepto,cantidad)
  VALUES (NEW.tenant_id, mes_de(now()), CASE WHEN seguimiento THEN 'seguimiento' ELSE 'mensaje' END, 1)
  ON CONFLICT (tenant_id,mes,concepto,modelo) DO UPDATE SET cantidad=c.cantidad+1 RETURNING c.cantidad INTO total;
  tope := limite_de(NEW.tenant_id, CASE WHEN seguimiento THEN 'seguimientos' ELSE 'mensajes_ia' END);
  -- Un aviso al 80 % y otro al completar el cupo.
  IF tope > 0 AND total IN (ceil(tope*0.8)::integer, tope) THEN
    INSERT INTO notifications(tenant_id,user_id,title,body,href)
    SELECT NEW.tenant_id, id, 'Consumo de Martina',
      CASE WHEN total<tope THEN 'Martina usó ' || total || ' de los ' || tope || ' ' || unidad || ' de este mes.'
        WHEN seguimiento THEN 'Martina completó los ' || tope || ' seguimientos de este mes. Se reanudan el mes que viene.'
        ELSE 'Martina completó los ' || tope || ' mensajes de este mes. Las consultas nuevas pasan al equipo.' END,
      '/whatsapp/ajustes-agente'
    FROM users WHERE tenant_id=NEW.tenant_id AND rol='admin' AND estado='activo' AND deleted_at IS NULL;
    IF total=tope THEN
      INSERT INTO notifications(user_id,title,body,href)
      SELECT u.id, 'Cupo de Martina completo', t.nombre || ' usó los ' || tope || ' ' || unidad || ' de este mes.', '/inmobiliarias/' || t.id
      FROM users u CROSS JOIN tenants t WHERE t.id=NEW.tenant_id AND u.rol='super_admin' AND u.estado='activo' AND u.deleted_at IS NULL;
    END IF;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION contar_mensaje_martina() FROM PUBLIC;
CREATE TRIGGER contar_mensaje_martina AFTER INSERT ON conversation_messages
  FOR EACH ROW WHEN (NEW.rol='agente_ia') EXECUTE FUNCTION contar_mensaje_martina();

CREATE FUNCTION consumo_ia(que text, que_modelo text, entrada bigint, salida bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF ctx_tenant_id() IS NULL OR ctx_rol() NOT IN ('worker','admin') OR que NOT IN ('respuesta','adjunto','prueba') THEN
    RAISE EXCEPTION 'Consumo no autorizado.' USING ERRCODE='42501';
  END IF;
  INSERT INTO consumo_mensual AS c (tenant_id,mes,concepto,modelo,cantidad,tokens_entrada,tokens_salida)
  VALUES (ctx_tenant_id(), mes_de(now()), que, left(que_modelo,120), 1, greatest(entrada,0), greatest(salida,0))
  ON CONFLICT (tenant_id,mes,concepto,modelo) DO UPDATE SET cantidad=c.cantidad+1,
    tokens_entrada=c.tokens_entrada+excluded.tokens_entrada, tokens_salida=c.tokens_salida+excluded.tokens_salida;
END $$;
REVOKE ALL ON FUNCTION consumo_ia(text,text,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION consumo_ia(text,text,bigint,bigint) TO app_rt;

-- Lo que queda del cupo mensual. Nulo: sin límite.
CREATE FUNCTION cupo_restante(clave text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT limite_de(ctx_tenant_id(),clave) - coalesce((SELECT sum(cantidad)::integer FROM consumo_mensual
    WHERE tenant_id=ctx_tenant_id() AND mes=mes_de(now())
      AND concepto=CASE clave WHEN 'mensajes_ia' THEN 'mensaje' WHEN 'seguimientos' THEN 'seguimiento' END),0)
$$;
REVOKE ALL ON FUNCTION cupo_restante(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cupo_restante(text) TO app_rt;

-- Solo totales: la plataforma no accede a consultas, chats ni datos de personas.
CREATE FUNCTION plataforma_metricas(inmobiliaria uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  WITH mes AS (SELECT mes_de(now())::timestamp AT TIME ZONE 'America/Argentina/Tucuman' AS desde)
  SELECT jsonb_build_object(
    'uso', jsonb_build_object(
      'propiedades', (SELECT count(*) FROM properties WHERE tenant_id=inmobiliaria),
      'usuarios', (SELECT count(*) FROM users WHERE tenant_id=inmobiliaria AND estado='activo' AND deleted_at IS NULL),
      'canales', (SELECT count(*) FROM channel_accounts WHERE tenant_id=inmobiliaria AND estado='activa' AND canal IN ('whatsapp','instagram')),
      'mensajes_ia', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='mensaje'),
      'seguimientos', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='seguimiento')),
    'propiedades', (SELECT coalesce(jsonb_object_agg(estado,n),'{}') FROM
      (SELECT estado::text,count(*) AS n FROM properties WHERE tenant_id=inmobiliaria GROUP BY 1) x),
    'consultas', (SELECT coalesce(jsonb_object_agg(estado,n),'{}') FROM
      (SELECT estado::text,count(*) AS n FROM leads WHERE tenant_id=inmobiliaria GROUP BY 1) x),
    'consultas_mes', (SELECT coalesce(jsonb_object_agg(canal,n),'{}') FROM
      (SELECT canal::text,count(*) AS n FROM leads,mes WHERE tenant_id=inmobiliaria AND created_at>=desde GROUP BY 1) x),
    'chats_mes', (SELECT count(DISTINCT conversation_id) FROM conversation_messages,mes
      WHERE tenant_id=inmobiliaria AND rol='agente_ia' AND created_at>=desde),
    'derivaciones_mes', (SELECT coalesce(jsonb_object_agg(motivo,n),'{}') FROM
      (SELECT motivo,count(*) AS n FROM handoffs,mes WHERE tenant_id=inmobiliaria AND asignado_at>=desde GROUP BY 1) x),
    'pedidos_mes', (SELECT count(*) FROM martina_pedidos,mes WHERE tenant_id=inmobiliaria AND created_at>=desde),
    'contratos_vigentes', (SELECT count(*) FROM rental_contracts WHERE tenant_id=inmobiliaria AND status='vigente' AND deleted_at IS NULL),
    'tareas_abiertas', (SELECT count(*) FROM team_tasks WHERE tenant_id=inmobiliaria AND status IN ('pendiente','en_curso')),
    'ultimo_ingreso', (SELECT max(r.created_at) FROM refresh_tokens r JOIN users u ON u.id=r.user_id WHERE u.tenant_id=inmobiliaria),
    'meses', (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.mes,m.concepto,m.modelo),'[]') FROM (
      SELECT to_char(mes,'YYYY-MM') AS mes,concepto,modelo,cantidad,tokens_entrada,tokens_salida FROM consumo_mensual
        WHERE tenant_id=inmobiliaria AND mes>mes_de(now())-interval '12 months'
      UNION ALL SELECT to_char(mes_de(created_at),'YYYY-MM'),'descripcion',model,count(*)::integer,
        coalesce(sum(input_tokens),0),coalesce(sum(output_tokens),0) FROM property_copy_usage
        WHERE tenant_id=inmobiliaria AND mes_de(created_at)>mes_de(now())-interval '12 months' GROUP BY 1,3) m))
  WHERE is_super_admin()
$$;
REVOKE ALL ON FUNCTION plataforma_metricas(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION plataforma_metricas(uuid) TO app_rt;
