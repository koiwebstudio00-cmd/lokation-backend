-- Estadísticas de la plataforma: una fila por inmobiliaria, mes y dato. El total de
-- la plataforma es la suma de esas filas, así que siempre coincide con cada una.
BEGIN;

-- En USD por millón de tokens, desde el primer día del mes. `unidad` es para lo que
-- no informa tokens, como los audios: es un costo estimado por archivo.
CREATE TABLE precios_ia (
  modelo text NOT NULL CHECK (length(modelo) BETWEEN 1 AND 120),
  desde date NOT NULL CHECK (extract(day FROM desde) = 1),
  entrada numeric(12,4) NOT NULL DEFAULT 0 CHECK (entrada >= 0),
  salida numeric(12,4) NOT NULL DEFAULT 0 CHECK (salida >= 0),
  unidad numeric(12,6) NOT NULL DEFAULT 0 CHECK (unidad >= 0),
  PRIMARY KEY (modelo, desde)
);
ALTER TABLE precios_ia ENABLE ROW LEVEL SECURITY;
CREATE POLICY precios_ia_plataforma ON precios_ia USING (is_super_admin()) WITH CHECK (is_super_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON precios_ia TO app_rt;

-- Los chats del probador del panel no son clientes: la misma regla que las analíticas de cada inmobiliaria.
CREATE VIEW consultas_reales AS
  SELECT l.id, l.tenant_id, l.canal::text AS canal, l.created_at, l.tomado_at FROM leads l
  WHERE NOT (l.canal = 'web' AND l.canal_ref IS NOT NULL AND NOT EXISTS (SELECT FROM conversations c WHERE c.lead_id = l.id AND c.channel_account_id IS NOT NULL));
REVOKE ALL ON consultas_reales FROM PUBLIC, app_rt;

-- Los parámetros llevan `p_`: hay tablas con columnas `desde` y `hasta`.
CREATE FUNCTION estadisticas(p_desde date, p_hasta date, solo uuid DEFAULT NULL)
RETURNS TABLE(tenant_id uuid, mes date, tema text, clave text, valor float8)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH p AS (SELECT p_desde::timestamp AT TIME ZONE 'America/Argentina/Tucuman' AS ini, p_hasta::timestamp AT TIME ZONE 'America/Argentina/Tucuman' AS fin),
  chats AS (SELECT c.id, c.tenant_id, c.created_at FROM conversations c JOIN consultas_reales l ON l.id = c.lead_id, p WHERE c.created_at >= ini AND c.created_at < fin),
  ia AS (
    SELECT x.tenant_id, x.mes, x.concepto, x.modelo, x.cantidad::bigint, x.tokens_entrada, x.tokens_salida FROM consumo_mensual x
      WHERE x.mes >= p_desde AND x.mes < p_hasta AND x.concepto NOT IN ('mensaje', 'seguimiento')
    UNION ALL SELECT x.tenant_id, mes_de(x.created_at), 'descripcion', x.model, count(*), coalesce(sum(x.input_tokens), 0), coalesce(sum(x.output_tokens), 0)
      FROM property_copy_usage x, p WHERE x.created_at >= ini AND x.created_at < fin GROUP BY 1, 2, 4
  ),
  costeada AS (SELECT ia.*, concepto || '|' || modelo AS clave, (SELECT ia.tokens_entrada * r.entrada / 1e6 + ia.tokens_salida * r.salida / 1e6 + ia.cantidad * r.unidad
    FROM precios_ia r WHERE r.modelo = ia.modelo AND r.desde <= ia.mes ORDER BY r.desde DESC LIMIT 1) AS costo FROM ia),
  pagos AS (SELECT x.tenant_id, date_trunc('month', x.fecha)::date AS mes, x.moneda, x.importe FROM pagos_suscripcion x WHERE x.anulado_at IS NULL AND x.fecha >= p_desde AND x.fecha < p_hasta),
  filas(tenant_id, mes, tema, clave, valor) AS (
    SELECT l.tenant_id, mes_de(l.created_at), 'consultas', l.canal, count(*)::float8 FROM consultas_reales l, p WHERE l.created_at >= ini AND l.created_at < fin GROUP BY 1, 2, 4
    UNION ALL SELECT c.tenant_id, mes_de(c.created_at), 'chats', '', count(*) FROM chats c GROUP BY 1, 2
    UNION ALL SELECT c.tenant_id, mes_de(c.created_at), 'pases', '', count(*) FROM chats c WHERE EXISTS (SELECT FROM handoffs h WHERE h.conversation_id = c.id) GROUP BY 1, 2
    UNION ALL SELECT x.tenant_id, x.mes, CASE x.concepto WHEN 'mensaje' THEN 'mensajes' ELSE 'seguimientos' END, '', sum(x.cantidad) FROM consumo_mensual x
      WHERE x.mes >= p_desde AND x.mes < p_hasta AND x.concepto IN ('mensaje', 'seguimiento') GROUP BY 1, 2, 3
    UNION ALL SELECT i.tenant_id, i.mes, 'ia_' || k.dato, i.clave, k.valor FROM costeada i
      CROSS JOIN LATERAL (VALUES ('cantidad', i.cantidad::float8), ('entrada', i.tokens_entrada::float8), ('salida', i.tokens_salida::float8), ('costo', i.costo::float8)) k(dato, valor) WHERE k.valor IS NOT NULL
    UNION ALL SELECT x.tenant_id, mes_de(x.created_at), 'propiedades', '', count(*) FROM properties x, p WHERE x.created_at >= ini AND x.created_at < fin GROUP BY 1, 2
    UNION ALL SELECT x.tenant_id, mes_de(x.created_at), 'contratos', '', count(*) FROM rental_contracts x, p WHERE x.deleted_at IS NULL AND x.created_at >= ini AND x.created_at < fin GROUP BY 1, 2
    UNION ALL SELECT x.tenant_id, date_trunc('month', x.paid_at)::date, 'cobros', '', count(*) FROM rental_payment_batches x WHERE x.voided_at IS NULL AND x.paid_at >= p_desde AND x.paid_at < p_hasta GROUP BY 1, 2
    UNION ALL SELECT x.tenant_id, x.mes, 'cobrado', x.moneda, sum(x.importe) FROM pagos x GROUP BY 1, 2, 4
    -- El plan que tenía ese mes; el actual, si todavía no se guardaba la foto.
    UNION ALL SELECT x.tenant_id, x.mes, 'cobrado_plan', x.moneda || '|' || coalesce(f.plan, a.nombre, 'Sin plan'), sum(x.importe) FROM pagos x JOIN tenants t ON t.id = x.tenant_id
      LEFT JOIN planes a ON a.id = t.plan_id LEFT JOIN fotos_mensuales f ON f.tenant_id = x.tenant_id AND f.mes = x.mes GROUP BY 1, 2, 4
    UNION ALL SELECT f.tenant_id, f.mes, 'esperado', f.moneda, CASE f.ciclo WHEN 'anual' THEN f.precio / 12 ELSE f.precio END FROM fotos_mensuales f
      WHERE f.mes >= p_desde AND f.mes < p_hasta AND f.cuenta IN ('al_dia', 'vencida') AND f.precio IS NOT NULL AND f.moneda IS NOT NULL
    UNION ALL SELECT f.tenant_id, f.mes, 'foto', k.dato, k.valor FROM fotos_mensuales f
      CROSS JOIN LATERAL (VALUES ('propiedades', f.propiedades), ('publicadas', f.publicadas), ('contratos', f.contratos), ('usuarios', f.usuarios)) k(dato, valor) WHERE f.mes >= p_desde AND f.mes < p_hasta
    UNION ALL SELECT t.id, mes_de(t.created_at), 'altas', '', 1 FROM tenants t, p WHERE t.created_at >= ini AND t.created_at < fin
    UNION ALL SELECT c.tenant_id, mes_de(c.baja_at), 'bajas', c.baja_motivo, 1 FROM clientes c, p WHERE c.baja_at >= ini AND c.baja_at < fin
    -- Las que terminaron la prueba en el mes, y cuántas de esas pagaron.
    UNION ALL SELECT t.id, date_trunc('month', t.prueba_hasta)::date, 'pruebas', k.dato, 1 FROM tenants t
      CROSS JOIN LATERAL (VALUES ('terminadas', true), ('pagaron', EXISTS (SELECT FROM pagos_suscripcion x WHERE x.tenant_id = t.id AND x.anulado_at IS NULL))) k(dato, va)
      WHERE k.va AND t.prueba_hasta >= p_desde AND t.prueba_hasta < least(p_hasta, (now() AT TIME ZONE 'America/Argentina/Tucuman')::date)
  )
  SELECT f.* FROM filas f WHERE is_super_admin() AND (solo IS NULL OR f.tenant_id = solo)
$$;
REVOKE ALL ON FUNCTION estadisticas(date, date, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION estadisticas(date, date, uuid) TO app_rt;

-- Lo que hay hoy. Solo cantidades.
CREATE FUNCTION estado_actual(hoy date, solo uuid DEFAULT NULL) RETURNS TABLE(tenant_id uuid, tema text, clave text, valor float8)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH filas(tenant_id, tema, clave, valor) AS (
    SELECT x.tenant_id, 'propiedades', x.estado::text, count(*)::float8 FROM properties x GROUP BY 1, 3
    UNION ALL SELECT x.tenant_id, 'operaciones', x.operacion::text, count(*) FROM properties x GROUP BY 1, 3
    UNION ALL SELECT x.tenant_id, 'publicadas', '', count(*) FROM properties x JOIN tenants t ON t.id = x.tenant_id WHERE t.site_published AND x.estado = 'disponible' AND NOT x.administration_only GROUP BY 1
    UNION ALL SELECT x.tenant_id, 'contratos', '', count(*) FROM rental_contracts x WHERE x.status = 'vigente' AND x.deleted_at IS NULL GROUP BY 1
    UNION ALL SELECT x.tenant_id, 'vencidos', '', count(*) FROM rental_charge_balances x WHERE x.balance > 0 AND x.due_date < hoy GROUP BY 1
    UNION ALL SELECT x.tenant_id, 'tareas', '', count(*) FROM team_tasks x WHERE x.status IN ('pendiente', 'en_curso') GROUP BY 1
  )
  SELECT f.* FROM filas f WHERE is_super_admin() AND (solo IS NULL OR f.tenant_id = solo)
$$;
REVOKE ALL ON FUNCTION estado_actual(date, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION estado_actual(date, uuid) TO app_rt;

-- Minutos hasta que alguien toma la consulta. Una mediana no se puede sumar: va aparte, con una fila sin inmobiliaria para el total.
CREATE FUNCTION tiempos_de_respuesta(desde date, hasta date, solo uuid DEFAULT NULL) RETURNS TABLE(tenant_id uuid, minutos float8)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT l.tenant_id, percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM l.tomado_at - l.created_at) / 60)
  FROM consultas_reales l WHERE is_super_admin() AND l.tomado_at IS NOT NULL AND (solo IS NULL OR l.tenant_id = solo)
    AND l.created_at >= desde::timestamp AT TIME ZONE 'America/Argentina/Tucuman' AND l.created_at < hasta::timestamp AT TIME ZONE 'America/Argentina/Tucuman'
  GROUP BY GROUPING SETS ((l.tenant_id), ()) HAVING count(*) > 0
$$;
REVOKE ALL ON FUNCTION tiempos_de_respuesta(date, date, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tiempos_de_respuesta(date, date, uuid) TO app_rt;

-- En la ficha queda solo el uso del plan y lo que muestra el resumen. Lo demás está en las estadísticas.
CREATE OR REPLACE FUNCTION plataforma_metricas(inmobiliaria uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT jsonb_build_object('uso', uso_de(inmobiliaria),
    'consultas_mes', (SELECT count(*) FROM consultas_reales WHERE tenant_id = inmobiliaria AND mes_de(created_at) = mes_de(now())),
    'contratos_vigentes', (SELECT count(*) FROM rental_contracts WHERE tenant_id = inmobiliaria AND status = 'vigente' AND deleted_at IS NULL),
    'ultimo_ingreso', (SELECT max(r.created_at) FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE u.tenant_id = inmobiliaria))
  WHERE is_super_admin()
$$;

COMMIT;
