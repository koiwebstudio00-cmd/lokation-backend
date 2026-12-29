-- Suscripción de cada inmobiliaria: precio del plan, vencimiento, pagos y pedidos
-- de una copia de sus datos. Los pagos los carga la plataforma.
BEGIN;

ALTER TABLE planes
  ADD COLUMN moneda text NOT NULL DEFAULT 'USD' CHECK (moneda IN ('USD', 'ARS')),
  ADD COLUMN precio_mensual numeric(12,2) CHECK (precio_mensual >= 0),
  ADD COLUMN precio_anual numeric(12,2) CHECK (precio_anual >= 0);
GRANT UPDATE (moneda, precio_mensual, precio_anual) ON planes TO app_rt;

ALTER TABLE tenants
  ADD COLUMN ciclo text NOT NULL DEFAULT 'mensual' CHECK (ciclo IN ('mensual', 'anual')),
  ADD COLUMN prueba_hasta date;
DROP TRIGGER tenant_solo_plataforma ON tenants;
CREATE TRIGGER tenant_solo_plataforma BEFORE UPDATE OF plan_id, limites, martina_habilitada, ciclo, prueba_hasta ON tenants
  FOR EACH ROW WHEN ((OLD.plan_id, OLD.limites, OLD.martina_habilitada, OLD.ciclo, OLD.prueba_hasta)
    IS DISTINCT FROM (NEW.plan_id, NEW.limites, NEW.martina_habilitada, NEW.ciclo, NEW.prueba_hasta))
  EXECUTE FUNCTION tenant_solo_plataforma();

-- Un pago cubre un período. No se borra: se anula, y queda quién lo hizo.
CREATE TABLE pagos_suscripcion (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  fecha date NOT NULL,
  desde date NOT NULL,
  hasta date NOT NULL,
  moneda text NOT NULL CHECK (moneda IN ('USD', 'ARS')),
  importe numeric(12,2) NOT NULL CHECK (importe > 0),
  medio text NOT NULL CHECK (medio IN ('transferencia', 'efectivo', 'tarjeta', 'otro')),
  nota text CHECK (length(nota) <= 300),
  creado_por uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  anulado_por uuid REFERENCES users(id) ON DELETE SET NULL,
  anulado_at timestamptz,
  CHECK (hasta >= desde)
);
CREATE INDEX pagos_suscripcion_tenant ON pagos_suscripcion(tenant_id, hasta DESC);

CREATE TABLE solicitudes_datos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  enviada_por uuid REFERENCES users(id) ON DELETE SET NULL,
  enviada_at timestamptz
);
CREATE UNIQUE INDEX solicitud_datos_pendiente ON solicitudes_datos(tenant_id) WHERE enviada_at IS NULL;

ALTER TABLE pagos_suscripcion ENABLE ROW LEVEL SECURITY;
ALTER TABLE pagos_suscripcion FORCE ROW LEVEL SECURITY;
ALTER TABLE solicitudes_datos ENABLE ROW LEVEL SECURITY;
ALTER TABLE solicitudes_datos FORCE ROW LEVEL SECURITY;
REVOKE ALL ON pagos_suscripcion, solicitudes_datos FROM app_rt;
GRANT SELECT, INSERT ON pagos_suscripcion, solicitudes_datos TO app_rt;
GRANT UPDATE (anulado_por, anulado_at) ON pagos_suscripcion TO app_rt;
GRANT UPDATE (enviada_por, enviada_at) ON solicitudes_datos TO app_rt;
CREATE POLICY pagos_lectura ON pagos_suscripcion FOR SELECT
  USING (is_super_admin() OR (ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id()));
CREATE POLICY pagos_alta ON pagos_suscripcion FOR INSERT WITH CHECK (is_super_admin());
CREATE POLICY pagos_anulacion ON pagos_suscripcion FOR UPDATE USING (is_super_admin());
CREATE POLICY solicitudes_lectura ON solicitudes_datos FOR SELECT
  USING (is_super_admin() OR (ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id()));
CREATE POLICY solicitudes_alta ON solicitudes_datos FOR INSERT WITH CHECK (
  ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id() AND user_id = ctx_user_id() AND enviada_at IS NULL);
CREATE POLICY solicitudes_envio ON solicitudes_datos FOR UPDATE USING (is_super_admin());

CREATE FUNCTION solicitud_datos_avisar() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO notifications(user_id, title, body, href)
    SELECT u.id, 'Pedido de datos', t.nombre || ' pidió una copia de sus datos.', '/inmobiliarias/' || t.id
    FROM users u CROSS JOIN tenants t
    WHERE t.id = NEW.tenant_id AND u.rol = 'super_admin' AND u.estado = 'activo' AND u.deleted_at IS NULL;
  ELSE
    INSERT INTO notifications(tenant_id, user_id, title, body, href)
    SELECT NEW.tenant_id, u.id, 'Enviamos tus datos', 'Ya salió la copia que pediste. Revisá tu correo.', '/cuenta?seccion=inmobiliaria'
    FROM users u WHERE u.id = NEW.user_id AND u.estado = 'activo' AND u.deleted_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION solicitud_datos_avisar() FROM PUBLIC;
CREATE TRIGGER solicitud_datos_alta AFTER INSERT ON solicitudes_datos
  FOR EACH ROW EXECUTE FUNCTION solicitud_datos_avisar();
CREATE TRIGGER solicitud_datos_envio AFTER UPDATE OF enviada_at ON solicitudes_datos
  FOR EACH ROW WHEN (OLD.enviada_at IS NULL AND NEW.enviada_at IS NOT NULL) EXECUTE FUNCTION solicitud_datos_avisar();

-- Lo que usa hoy de cada límite. Interno: lo leen las dos funciones de abajo.
CREATE FUNCTION uso_de(inmobiliaria uuid) RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT jsonb_build_object(
    'propiedades', (SELECT count(*) FROM properties WHERE tenant_id=inmobiliaria),
    'usuarios', (SELECT count(*) FROM users WHERE tenant_id=inmobiliaria AND estado='activo' AND deleted_at IS NULL),
    'canales', (SELECT count(*) FROM channel_accounts WHERE tenant_id=inmobiliaria AND estado='activa' AND canal IN ('whatsapp','instagram')),
    'mensajes_ia', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='mensaje'),
    'seguimientos', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='seguimiento'),
    'contratos_ia', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='contrato'))
$$;
REVOKE ALL ON FUNCTION uso_de(uuid) FROM PUBLIC;
CREATE OR REPLACE FUNCTION plataforma_metricas(inmobiliaria uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  WITH mes AS (SELECT mes_de(now())::timestamp AT TIME ZONE 'America/Argentina/Tucuman' AS desde)
  SELECT jsonb_build_object(
    'uso', uso_de(inmobiliaria),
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

-- El plan propio. La tabla de planes sigue siendo solo de la plataforma.
CREATE FUNCTION cuenta_propia() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT jsonb_build_object('estado', t.estado, 'ciclo', t.ciclo, 'prueba_hasta', t.prueba_hasta,
    'plan', CASE WHEN p.id IS NOT NULL THEN jsonb_build_object('nombre', p.nombre, 'moneda', p.moneda,
      'precio', CASE t.ciclo WHEN 'anual' THEN p.precio_anual ELSE p.precio_mensual END) END,
    'limites', coalesce(p.limites, '{}') || t.limites, 'uso', uso_de(t.id))
  FROM tenants t LEFT JOIN planes p ON p.id = t.plan_id
  WHERE t.id = ctx_tenant_id() AND ctx_rol() = 'admin'
$$;
REVOKE ALL ON FUNCTION cuenta_propia() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cuenta_propia() TO app_rt;

-- Un aviso cinco días antes de vencer y otro al vencer. Nunca suspende.
CREATE TABLE avisos_suscripcion (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  vence date NOT NULL,
  vencida boolean NOT NULL,
  PRIMARY KEY (tenant_id, vence, vencida)
);
ALTER TABLE avisos_suscripcion ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON avisos_suscripcion FROM app_rt;
CREATE FUNCTION avisar_suscripciones(hoy date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE total integer;
BEGIN
  IF ctx_rol() <> 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  WITH cuentas AS (
    SELECT t.id, greatest(t.prueba_hasta, max(p.hasta)) AS vence
    FROM tenants t LEFT JOIN pagos_suscripcion p ON p.tenant_id = t.id AND p.anulado_at IS NULL
    WHERE t.estado = 'activo' GROUP BY t.id
  ), nuevos AS (
    INSERT INTO avisos_suscripcion(tenant_id, vence, vencida)
    SELECT id, vence, vence < hoy FROM cuentas WHERE vence <= hoy + 5
    ON CONFLICT DO NOTHING RETURNING *
  )
  INSERT INTO notifications(tenant_id, user_id, title, body, href)
  SELECT u.tenant_id, u.id, CASE WHEN n.vencida THEN 'Plan vencido' ELSE 'Tu plan está por vencer' END,
    CASE WHEN u.rol = 'super_admin' THEN t.nombre || ': el plan venció el ' WHEN n.vencida THEN 'Venció el ' ELSE 'Vence el ' END
      || to_char(n.vence, 'DD/MM/YYYY') || '.',
    CASE WHEN u.rol = 'super_admin' THEN '/inmobiliarias/' || t.id ELSE '/cuenta' END
  FROM nuevos n JOIN tenants t ON t.id = n.tenant_id
  JOIN users u ON (u.tenant_id = t.id AND u.rol = 'admin') OR (n.vencida AND u.rol = 'super_admin')
  WHERE u.estado = 'activo' AND u.deleted_at IS NULL;
  GET DIAGNOSTICS total = ROW_COUNT;
  RETURN total;
END $$;
REVOKE ALL ON FUNCTION avisar_suscripciones(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION avisar_suscripciones(date) TO app_rt;

COMMIT;
