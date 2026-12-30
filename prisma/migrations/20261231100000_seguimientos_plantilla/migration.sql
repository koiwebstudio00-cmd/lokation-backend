BEGIN;

-- Clave ausente: conserva el plan compartido. null explícito: sin límite.
ALTER TABLE consumo_mensual DROP CONSTRAINT consumo_mensual_concepto_check;
ALTER TABLE consumo_mensual ADD CONSTRAINT consumo_mensual_concepto_check
  CHECK (concepto IN ('mensaje','seguimiento','respuesta','adjunto','prueba','contrato','seguimiento_plantilla'));
ALTER TABLE martina_reservas DROP CONSTRAINT martina_reservas_concepto_check;
ALTER TABLE martina_reservas ADD CONSTRAINT martina_reservas_concepto_check
  CHECK (concepto IN ('mensaje','seguimiento','aviso','seguimiento_plantilla'));

CREATE OR REPLACE FUNCTION clave_cupo(c text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE c WHEN 'mensaje' THEN 'mensajes_ia' WHEN 'seguimiento' THEN 'seguimientos'
    WHEN 'seguimiento_plantilla' THEN 'seguimientos_plantilla' WHEN 'contrato' THEN 'contratos_ia' END
$$;
CREATE OR REPLACE FUNCTION concepto_seguimiento(inmo uuid, plantilla boolean) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  SELECT CASE WHEN plantilla AND EXISTS (
    SELECT FROM tenants t LEFT JOIN planes p ON p.id=t.plan_id
    WHERE t.id=inmo AND (coalesce(p.limites,'{}') || t.limites) ? 'seguimientos_plantilla'
  ) THEN 'seguimiento_plantilla' ELSE 'seguimiento' END
$$;
CREATE FUNCTION clave_seguimiento_plantilla() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT clave_cupo(concepto_seguimiento(ctx_tenant_id(),true))
$$;
REVOKE ALL ON FUNCTION clave_seguimiento_plantilla() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clave_seguimiento_plantilla() TO app_rt;

INSERT INTO avisos_automaticos(tipo,nombre,orden,correo,titulo_original,texto_original,variables)
VALUES ('cupo_plantillas','Cupo de seguimientos con plantilla completo',7,false,'Consumo de Martina',
 'Martina completó los {limite} seguimientos con plantilla de este mes. Se reanudan el mes que viene.', '{inmobiliaria,limite}');

CREATE OR REPLACE FUNCTION registrar_unidad_martina(inmo uuid, periodo date, c text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  unidad text := CASE c WHEN 'mensaje' THEN 'mensajes' WHEN 'seguimiento_plantilla' THEN 'seguimientos con plantilla' ELSE 'seguimientos' END;
  aviso text := CASE c WHEN 'mensaje' THEN 'cupo' WHEN 'seguimiento_plantilla' THEN 'cupo_plantillas' ELSE 'cupo_seguimientos' END;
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

CREATE OR REPLACE FUNCTION uso_de(inmobiliaria uuid) RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT jsonb_build_object(
    'propiedades', (SELECT count(*) FROM properties WHERE tenant_id=inmobiliaria),
    'usuarios', (SELECT count(*) FROM users WHERE tenant_id=inmobiliaria AND estado='activo' AND deleted_at IS NULL),
    'canales', (SELECT count(*) FROM channel_accounts WHERE tenant_id=inmobiliaria AND estado='activa' AND canal IN ('whatsapp','instagram')),
    'mensajes_ia', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='mensaje'),
    'seguimientos', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='seguimiento'),
    'contratos_ia', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='contrato'))
    || CASE WHEN concepto_seguimiento(inmobiliaria,true)='seguimiento_plantilla'
      THEN jsonb_build_object('seguimientos_plantilla',(SELECT coalesce(sum(cantidad),0) FROM consumo_mensual
        WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='seguimiento_plantilla'))
      ELSE '{}'::jsonb END
$$;

CREATE OR REPLACE FUNCTION cupos_completos() RETURNS TABLE(tenant_id uuid, clave text, limite integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT t.id, k.clave, limite_de(t.id, k.clave) FROM tenants t CROSS JOIN LATERAL uso_de(t.id) uso CROSS JOIN unnest(ARRAY['mensajes_ia', 'seguimientos', 'seguimientos_plantilla', 'contratos_ia']) k(clave)
  WHERE is_super_admin() AND t.estado = 'activo' AND limite_de(t.id, k.clave) > 0 AND (uso->>k.clave)::integer >= limite_de(t.id, k.clave)
$$;

CREATE OR REPLACE FUNCTION estadisticas(p_desde date, p_hasta date, solo uuid DEFAULT NULL)
RETURNS TABLE(tenant_id uuid, mes date, tema text, clave text, valor float8)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH p AS (SELECT p_desde::timestamp AT TIME ZONE 'America/Argentina/Tucuman' AS ini, p_hasta::timestamp AT TIME ZONE 'America/Argentina/Tucuman' AS fin),
  chats AS (SELECT c.id, c.tenant_id, c.created_at FROM conversations c JOIN consultas_reales l ON l.id = c.lead_id, p WHERE c.created_at >= ini AND c.created_at < fin),
  ia AS (
    SELECT x.tenant_id, x.mes, x.concepto, x.modelo, x.cantidad::bigint, x.tokens_entrada, x.tokens_salida FROM consumo_mensual x
      WHERE x.mes >= p_desde AND x.mes < p_hasta AND x.concepto NOT IN ('mensaje', 'seguimiento','seguimiento_plantilla')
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
    UNION ALL SELECT x.tenant_id, x.mes, CASE x.concepto WHEN 'mensaje' THEN 'mensajes' WHEN 'seguimiento_plantilla' THEN 'seguimientos_plantilla' ELSE 'seguimientos' END, '', sum(x.cantidad) FROM consumo_mensual x
      WHERE x.mes >= p_desde AND x.mes < p_hasta AND x.concepto IN ('mensaje', 'seguimiento','seguimiento_plantilla') GROUP BY 1, 2, 3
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
COMMIT;
