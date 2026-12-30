-- Cobro de Cubiko: comprobantes, precio por cliente, datos para transferir y foto mensual.
BEGIN;

ALTER TABLE pagos_suscripcion
  -- Archivo privado. Se ve solo a través de la API.
  ADD COLUMN comprobante_clave text,
  ADD COLUMN comprobante_nombre text CHECK (length(comprobante_nombre) <= 200),
  ADD COLUMN comprobante_mime text,
  ADD COLUMN anulado_motivo text CHECK (length(anulado_motivo) <= 300),
  -- Para la pasarela: el mismo cobro no se carga dos veces.
  ADD COLUMN origen text NOT NULL DEFAULT 'manual' CHECK (origen IN ('manual', 'automatico')),
  ADD COLUMN externo_id text UNIQUE,
  ADD CHECK (num_nonnulls(comprobante_clave, comprobante_nombre, comprobante_mime) IN (0, 3));
GRANT UPDATE (comprobante_clave, comprobante_nombre, comprobante_mime, anulado_motivo) ON pagos_suscripcion TO app_rt;
CREATE INDEX pagos_suscripcion_fecha ON pagos_suscripcion(fecha DESC, created_at DESC);

-- Precio acordado con un cliente. Vale para el período en que paga: por mes o por año.
ALTER TABLE clientes
  ADD COLUMN precio numeric(12,2) CHECK (precio >= 0),
  ADD COLUMN precio_moneda text CHECK (precio_moneda IN ('USD', 'ARS')),
  ADD COLUMN precio_ciclo text CHECK (precio_ciclo IN ('mensual', 'anual')),
  ADD COLUMN precio_motivo text CHECK (length(precio_motivo) <= 200),
  ADD COLUMN precio_hasta date,
  ADD CHECK (num_nonnulls(precio, precio_moneda, precio_ciclo) IN (0, 3));

-- Una sola fila, de toda la plataforma.
CREATE TABLE ajustes_plataforma (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  transferencia jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(transferencia) = 'object')
);
INSERT INTO ajustes_plataforma DEFAULT VALUES;
ALTER TABLE ajustes_plataforma ENABLE ROW LEVEL SECURITY;
CREATE POLICY ajustes_plataforma_operador ON ajustes_plataforma USING (is_super_admin()) WITH CHECK (is_super_admin());
GRANT SELECT, UPDATE ON ajustes_plataforma TO app_rt;

-- Estado, vencimiento y precio de cada cuenta. Es la única regla: la usan las
-- pantallas, los avisos y la foto mensual. Sin prueba ni pagos, no vence.
CREATE FUNCTION cuentas(hoy date, solo uuid DEFAULT NULL)
RETURNS TABLE(tenant_id uuid, estado text, vence date, moneda text, precio numeric, precio_propio boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT t.id,
    CASE WHEN c.baja_at IS NOT NULL THEN 'baja' WHEN t.estado = 'suspendido' THEN 'suspendida' WHEN v.vence IS NULL THEN 'sin_vencimiento'
      WHEN v.vence < hoy THEN 'vencida' WHEN pagado.hasta >= hoy THEN 'al_dia' ELSE 'prueba' END,
    v.vence, CASE WHEN x.propio THEN c.precio_moneda ELSE p.moneda END,
    CASE WHEN x.propio THEN c.precio WHEN t.ciclo = 'anual' THEN p.precio_anual ELSE p.precio_mensual END, x.propio
  FROM tenants t LEFT JOIN clientes c ON c.tenant_id = t.id LEFT JOIN planes p ON p.id = t.plan_id
  LEFT JOIN LATERAL (SELECT max(hasta) AS hasta FROM pagos_suscripcion WHERE tenant_id = t.id AND anulado_at IS NULL) pagado ON true
  CROSS JOIN LATERAL (SELECT greatest(t.prueba_hasta, pagado.hasta) AS vence) v
  CROSS JOIN LATERAL (SELECT coalesce(c.precio_ciclo = t.ciclo AND (c.precio_hasta IS NULL OR c.precio_hasta >= hoy), false) AS propio) x
  WHERE (solo IS NULL OR t.id = solo) AND (ctx_rol() IN ('super_admin', 'worker') OR (ctx_rol() = 'admin' AND t.id = ctx_tenant_id()))
$$;
REVOKE ALL ON FUNCTION cuentas(date, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cuentas(date, uuid) TO app_rt;

DROP FUNCTION cuenta_propia();
CREATE FUNCTION cuenta_propia(hoy date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT jsonb_build_object('estado', c.estado, 'vence', c.vence, 'ciclo', t.ciclo, 'plan', p.nombre,
    'precio', CASE WHEN c.precio IS NOT NULL THEN jsonb_build_object('moneda', c.moneda, 'importe', c.precio) END,
    'plan_siguiente', CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('nombre', s.nombre, 'desde', t.plan_siguiente_desde) END,
    'limites', coalesce(p.limites, '{}') || t.limites, 'uso', uso_de(t.id),
    'transferencia', (SELECT nullif(transferencia, '{}') FROM ajustes_plataforma))
  FROM cuentas(hoy, ctx_tenant_id()) c JOIN tenants t ON t.id = c.tenant_id
  LEFT JOIN planes p ON p.id = t.plan_id LEFT JOIN planes s ON s.id = t.plan_siguiente_id
  WHERE ctx_rol() = 'admin'
$$;
REVOKE ALL ON FUNCTION cuenta_propia(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cuenta_propia(date) TO app_rt;

-- Deja el aviso en el panel de los administradores y devuelve a quiénes escribirles.
CREATE FUNCTION avisar_administradores(inmobiliaria uuid, titulo text, texto text, enlace text) RETURNS TABLE(nombre text, email text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH quienes AS (
    SELECT u.id, u.nombre, u.email::text FROM users u
    WHERE is_super_admin() AND u.tenant_id = inmobiliaria AND u.rol = 'admin' AND u.estado = 'activo' AND u.deleted_at IS NULL
  ), avisos AS (
    INSERT INTO notifications(tenant_id, user_id, title, body, href) SELECT inmobiliaria, id, titulo, texto, enlace FROM quienes
  )
  SELECT quienes.nombre, quienes.email FROM quienes
$$;
REVOKE ALL ON FUNCTION avisar_administradores(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION avisar_administradores(uuid, text, text, text) TO app_rt;

-- A la plataforma ahora también le avisa cinco días antes.
CREATE OR REPLACE FUNCTION avisar_suscripciones(hoy date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE total integer;
BEGIN
  IF ctx_rol() <> 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  WITH nuevos AS (
    INSERT INTO avisos_suscripcion(tenant_id, vence, vencida)
    SELECT c.tenant_id, c.vence, c.vence < hoy FROM cuentas(hoy) c WHERE c.estado IN ('prueba', 'al_dia', 'vencida') AND c.vence <= hoy + 5
    ON CONFLICT DO NOTHING RETURNING *
  )
  INSERT INTO notifications(tenant_id, user_id, title, body, href)
  SELECT u.tenant_id, u.id, CASE WHEN n.vencida THEN 'Plan vencido' WHEN u.rol = 'super_admin' THEN 'Plan por vencer' ELSE 'Tu plan está por vencer' END,
    CASE WHEN u.rol = 'super_admin' THEN t.nombre || ': el plan ' || CASE WHEN n.vencida THEN 'venció' ELSE 'vence' END WHEN n.vencida THEN 'Venció' ELSE 'Vence' END
      || ' el ' || to_char(n.vence, 'DD/MM/YYYY') || '.',
    CASE WHEN u.rol = 'super_admin' THEN '/inmobiliarias/' || t.id || '?seccion=suscripcion' ELSE '/cuenta' END
  FROM nuevos n JOIN tenants t ON t.id = n.tenant_id
  JOIN users u ON (u.tenant_id = t.id AND u.rol = 'admin') OR u.rol = 'super_admin'
  WHERE u.estado = 'activo' AND u.deleted_at IS NULL;
  GET DIAGNOSTICS total = ROW_COUNT;
  RETURN total;
END $$;

-- Cómo terminó cada mes cada inmobiliaria. Es lo que no se puede reconstruir después.
CREATE TABLE fotos_mensuales (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  mes date NOT NULL,
  cuenta text NOT NULL,
  plan text,
  ciclo text NOT NULL,
  moneda text,
  precio numeric(12,2),
  propiedades integer NOT NULL,
  publicadas integer NOT NULL,
  contratos integer NOT NULL,
  usuarios integer NOT NULL,
  PRIMARY KEY (tenant_id, mes)
);
ALTER TABLE fotos_mensuales ENABLE ROW LEVEL SECURITY;
CREATE POLICY fotos_mensuales_plataforma ON fotos_mensuales FOR SELECT USING (is_super_admin());
GRANT SELECT ON fotos_mensuales TO app_rt;
CREATE FUNCTION guardar_fotos(hoy date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE total integer;
BEGIN
  IF ctx_rol() <> 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  INSERT INTO fotos_mensuales
  SELECT t.id, date_trunc('month', hoy)::date, c.estado, p.nombre, t.ciclo, c.moneda, c.precio,
    (SELECT count(*) FROM properties x WHERE x.tenant_id = t.id),
    CASE WHEN t.site_published THEN (SELECT count(*) FROM properties x WHERE x.tenant_id = t.id AND x.estado = 'disponible' AND NOT x.administration_only) ELSE 0 END,
    (SELECT count(*) FROM rental_contracts x WHERE x.tenant_id = t.id AND x.status = 'vigente' AND x.deleted_at IS NULL),
    (SELECT count(*) FROM users x WHERE x.tenant_id = t.id AND x.estado = 'activo' AND x.deleted_at IS NULL)
  FROM cuentas(hoy) c JOIN tenants t ON t.id = c.tenant_id LEFT JOIN planes p ON p.id = t.plan_id
  ON CONFLICT (tenant_id, mes) DO UPDATE SET (cuenta, plan, ciclo, moneda, precio, propiedades, publicadas, contratos, usuarios) =
    (EXCLUDED.cuenta, EXCLUDED.plan, EXCLUDED.ciclo, EXCLUDED.moneda, EXCLUDED.precio, EXCLUDED.propiedades, EXCLUDED.publicadas, EXCLUDED.contratos, EXCLUDED.usuarios);
  GET DIAGNOSTICS total = ROW_COUNT;
  RETURN total;
END $$;
REVOKE ALL ON FUNCTION guardar_fotos(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardar_fotos(date) TO app_rt;

COMMIT;
