-- Salud del servicio: qué anda, qué no y desde cuándo. Sin contenido de
-- conversaciones ni datos de clientes: estados, fechas y cantidades.
BEGIN;

-- El último resultado de cada servicio y de cada tarea automática.
CREATE TABLE salud (
  clave text PRIMARY KEY,
  ok boolean NOT NULL,
  detalle text,
  al timestamptz NOT NULL,
  ok_al timestamptz
);
CREATE TABLE incidentes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clave text NOT NULL,
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  nombre text NOT NULL,
  detalle text,
  desde timestamptz NOT NULL,
  avisado_at timestamptz,
  resuelto_at timestamptz
);
CREATE UNIQUE INDEX incidentes_abiertos ON incidentes(clave) WHERE resuelto_at IS NULL;
CREATE INDEX incidentes_fecha ON incidentes(desde DESC);
ALTER TABLE salud ENABLE ROW LEVEL SECURITY;
ALTER TABLE incidentes ENABLE ROW LEVEL SECURITY;
CREATE POLICY salud_worker ON salud USING (ctx_rol() = 'worker') WITH CHECK (ctx_rol() = 'worker');
CREATE POLICY salud_plataforma ON salud FOR SELECT USING (is_super_admin());
CREATE POLICY incidentes_plataforma ON incidentes FOR SELECT USING (is_super_admin());
GRANT SELECT, INSERT, UPDATE ON salud TO app_rt;
GRANT SELECT ON incidentes TO app_rt;

/* ── Servicios y tareas ──────────────────────────────────────────────── */

-- Avisa recién a los diez minutos, y una vez más cuando vuelve.
CREATE FUNCTION revisar_incidente(p_clave text, p_nombre text, p_falla boolean, p_detalle text, p_desde timestamptz, p_ahora timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i incidentes; hora text; minutos integer;
BEGIN
  IF ctx_rol() <> 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  IF p_falla THEN
    INSERT INTO incidentes(clave, nombre, detalle, desde) VALUES (p_clave, p_nombre, p_detalle, p_desde)
      ON CONFLICT (clave) WHERE resuelto_at IS NULL DO UPDATE SET detalle = excluded.detalle;
    UPDATE incidentes SET avisado_at = p_ahora WHERE clave = p_clave AND resuelto_at IS NULL AND avisado_at IS NULL AND desde <= p_ahora - interval '10 minutes' RETURNING * INTO i;
    IF NOT FOUND THEN RETURN; END IF;
    hora := to_char(i.desde AT TIME ZONE 'America/Argentina/Tucuman', 'DD/MM HH24:MI');
    PERFORM avisar_plataforma('servicio', i.nombre, concat_ws(' ', 'Desde el ' || hora || '.', i.detalle), '/salud');
  ELSE
    UPDATE incidentes SET resuelto_at = p_ahora WHERE clave = p_clave AND resuelto_at IS NULL RETURNING * INTO i;
    IF NOT FOUND OR i.avisado_at IS NULL THEN RETURN; END IF;
    minutos := round(extract(epoch FROM p_ahora - i.desde) / 60);
    PERFORM avisar_plataforma('servicio', 'Resuelto: ' || i.nombre, 'Duró ' || CASE WHEN minutos < 120 THEN minutos || ' minutos.' ELSE round(minutos / 60.0) || ' horas.' END, '/salud');
  END IF;
END $$;
REVOKE ALL ON FUNCTION revisar_incidente(text, text, boolean, text, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION revisar_incidente(text, text, boolean, text, timestamptz, timestamptz) TO app_rt;

-- Cuánto espera en cada cola, y desde cuándo lo más viejo.
CREATE FUNCTION colas() RETURNS TABLE(clave text, pendientes integer, desde timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT c.clave, count(*)::integer, min(c.desde) FROM (
    SELECT CASE WHEN evento = 'message.received' AND ingreso_at IS NULL THEN 'ingreso' ELSE 'turnos' END AS clave, recibido_at AS desde FROM channel_webhook_events WHERE estado = 'pendiente'
    UNION ALL SELECT 'respuestas', created_at FROM conversation_messages WHERE estado_envio IN ('pendiente', 'enviando')
    UNION ALL SELECT 'seguimientos', seguimiento_vencimiento FROM conversations WHERE seguimiento_vencimiento <= now() AND estado = 'bot'
    UNION ALL SELECT 'plazos', proximo FROM crm_plazos WHERE estado = 'pendiente' AND proximo <= now()
    UNION ALL SELECT 'correos_consultas', creado FROM crm_correos WHERE estado = 'pendiente'
    UNION ALL SELECT 'correos', created_at FROM correos_salientes WHERE estado IN ('pendiente', 'enviando')
    UNION ALL SELECT 'push', created_at FROM push_salientes WHERE estado IN ('pendiente', 'enviando')
    UNION ALL SELECT 'avisos', programado_para FROM envios WHERE estado = 'programado'
    UNION ALL SELECT 'contratos', created_at FROM rental_imports WHERE status IN ('pendiente', 'leyendo')
    UNION ALL SELECT 'webhooks', d.created_at FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id AND e.activo WHERE d.estado = 'pendiente'
  ) c WHERE ctx_rol() IN ('super_admin', 'worker') GROUP BY 1
$$;
REVOKE ALL ON FUNCTION colas() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION colas() TO app_rt;

/* ── Canales ─────────────────────────────────────────────────────────── */

UPDATE tipos_aviso SET nombre = 'WhatsApp o Instagram desconectado' WHERE tipo = 'whatsapp';
INSERT INTO avisos_automaticos(tipo, nombre, orden, correo, titulo_original, texto_original, variables) VALUES
  ('canal', 'Al desconectarse WhatsApp o Instagram', 7, true, 'Se desconectó {canal}', 'Dejaron de entrar y de salir los mensajes de {cuenta}. Volvé a conectarlo desde el panel.', '{inmobiliaria,canal,cuenta}'),
  ('canal_volvio', 'Al volver a conectarse', 8, false, '{canal} volvió a funcionar', 'Ya entran y salen los mensajes de {cuenta}.', '{inmobiliaria,canal,cuenta}');

CREATE FUNCTION nombre_canal(canal text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE canal WHEN 'instagram' THEN 'Instagram' ELSE 'WhatsApp' END $$;
-- Lo que informa Zernio de una cuenta, por su id. Devuelve si cambió algo.
CREATE FUNCTION canal_revisado(p_cuenta text, p_conectado boolean, p_motivo text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c channel_accounts;
BEGIN
  IF ctx_rol() <> 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  IF p_conectado THEN
    -- Si mientras tanto conectaron otro número, el viejo queda como está.
    UPDATE channel_accounts a SET estado = 'activa', disconnected_at = NULL WHERE a.zernio_account_id = p_cuenta AND a.estado = 'error'
      AND NOT EXISTS (SELECT FROM channel_accounts o WHERE o.tenant_id = a.tenant_id AND o.canal = a.canal AND o.estado = 'activa');
    RETURN FOUND;
  END IF;
  UPDATE channel_accounts SET estado = 'error', disconnected_at = now() WHERE zernio_account_id = p_cuenta AND estado = 'activa' AND canal <> 'web' RETURNING * INTO c;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO incidentes(clave, tenant_id, nombre, detalle, desde, avisado_at) VALUES ('canal:' || c.tenant_id || ':' || c.canal, c.tenant_id, nombre_canal(c.canal) || ' desconectado', p_motivo, now(), now()) ON CONFLICT DO NOTHING;
  PERFORM avisar_inmobiliaria(c.tenant_id, 'canal', jsonb_build_object('canal', nombre_canal(c.canal), 'cuenta', coalesce(c.display_phone, c.display_name, 'tu cuenta')), '/whatsapp/conectar?canal=' || c.canal);
  PERFORM avisar_plataforma('whatsapp', nombre_canal(c.canal) || ' desconectado', (SELECT nombre FROM tenants WHERE id = c.tenant_id) || ': dejaron de entrar y de salir los mensajes.', '/salud?seccion=canales');
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION canal_revisado(text, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canal_revisado(text, boolean, text) TO app_rt;

-- Vuelva solo, lo reconecten o lo den por desconectado, el incidente se cierra.
CREATE FUNCTION canal_resuelto() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE incidentes SET resuelto_at = now() WHERE clave = 'canal:' || NEW.tenant_id || ':' || NEW.canal AND resuelto_at IS NULL;
  IF FOUND AND NEW.estado = 'activa' THEN
    PERFORM avisar_inmobiliaria(NEW.tenant_id, 'canal_volvio', jsonb_build_object('canal', nombre_canal(NEW.canal), 'cuenta', coalesce(NEW.display_phone, NEW.display_name, 'tu cuenta')), '/whatsapp/conectar?canal=' || NEW.canal);
    PERFORM avisar_plataforma('whatsapp', nombre_canal(NEW.canal) || ' volvió a funcionar', (SELECT nombre FROM tenants WHERE id = NEW.tenant_id) || '.', '/salud?seccion=canales');
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION canal_resuelto() FROM PUBLIC, app_rt;
CREATE TRIGGER canal_resuelto AFTER INSERT OR UPDATE OF estado ON channel_accounts FOR EACH ROW WHEN (NEW.estado <> 'error' AND NEW.canal <> 'web') EXECUTE FUNCTION canal_resuelto();

-- Un renglón por canal de cada inmobiliaria: el número que usa o, si no tiene, el último.
CREATE FUNCTION salud_canales(p_solo uuid DEFAULT NULL) RETURNS TABLE(tenant_id uuid, inmobiliaria text, canal text, cuenta text, estado text, desde timestamptz, motivo text, recibido timestamptz, enviado timestamptz,
  rechazados integer, sin_confirmar integer, plantillas_rechazadas integer, plantillas_pausadas integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT t.id, t.nombre, c.canal, coalesce(c.display_phone, c.display_name), c.estado, c.disconnected_at, i.detalle, m.recibido, m.enviado, m.rechazados, m.sin_confirmar, p.rechazadas, p.pausadas
  FROM (SELECT DISTINCT ON (a.tenant_id, a.canal) a.* FROM channel_accounts a WHERE a.canal <> 'web' AND (p_solo IS NULL OR a.tenant_id = p_solo)
    ORDER BY a.tenant_id, a.canal, array_position(ARRAY['activa', 'error', 'desconectada'], a.estado), a.updated_at DESC) c
  JOIN tenants t ON t.id = c.tenant_id AND t.estado = 'activo'
  LEFT JOIN incidentes i ON i.clave = 'canal:' || c.tenant_id || ':' || c.canal AND i.resuelto_at IS NULL
  CROSS JOIN LATERAL (SELECT max(g.created_at) FILTER (WHERE g.rol = 'lead') AS recibido, max(g.created_at) FILTER (WHERE g.rol IN ('agente_ia', 'vendedor') AND g.estado_envio IS DISTINCT FROM 'fallido') AS enviado,
      (count(*) FILTER (WHERE g.estado_envio = 'fallido' AND g.created_at > now() - interval '7 days'))::integer AS rechazados, (count(*) FILTER (WHERE g.estado_envio = 'incierto' AND g.created_at > now() - interval '7 days'))::integer AS sin_confirmar
    FROM conversations v JOIN conversation_messages g ON g.conversation_id = v.id WHERE v.channel_account_id = c.id AND g.created_at > now() - interval '90 days') m
  CROSS JOIN LATERAL (SELECT (count(*) FILTER (WHERE w.status = 'REJECTED'))::integer AS rechazadas, (count(*) FILTER (WHERE w.status IN ('PAUSED', 'DISABLED')))::integer AS pausadas FROM whatsapp_templates w WHERE w.channel_account_id = c.id AND w.deleted_at IS NULL) p
  WHERE is_super_admin() ORDER BY array_position(ARRAY['error', 'desconectada', 'activa'], c.estado), t.nombre, c.canal
$$;
REVOKE ALL ON FUNCTION salud_canales(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION salud_canales(uuid) TO app_rt;

/* ── Lo que falló ────────────────────────────────────────────────────── */

-- De los últimos siete días. `reintentable` solo si repetirlo no puede mandar dos veces lo mismo.
CREATE FUNCTION fallas() RETURNS TABLE(tipo text, id text, tenant_id uuid, inmobiliaria text, detalle text, motivo text, al timestamptz, reintentable boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT f.tipo, f.id, f.tenant_id, t.nombre, f.detalle, f.motivo, f.al, f.reintentable FROM (
    -- Responder un mensaje de hace más de un día confunde más de lo que ayuda.
    SELECT 'entrante' AS tipo, e.id::text AS id, c.tenant_id, NULL::text AS detalle, e.error_detalle AS motivo, e.recibido_at AS al, e.recibido_at > now() - interval '24 hours' AS reintentable
      FROM channel_webhook_events e JOIN channel_accounts c ON c.zernio_account_id = coalesce(e.payload#>>'{account,accountId}', e.payload#>>'{account,id}') WHERE e.estado = 'error' AND e.evento = 'message.received'
    UNION ALL SELECT 'plazo', p.id::text, p.tenant_id, NULL, NULL, p.proximo, true FROM crm_plazos p WHERE p.estado = 'error'
    UNION ALL SELECT 'webhook', d.id::text, w.tenant_id, d.evento, CASE WHEN d.http_status IS NULL THEN 'No respondió.' ELSE 'Respondió con el código ' || d.http_status || '.' END, d.created_at, w.activo
      FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id = d.endpoint_id WHERE d.estado = 'fallida'
    UNION ALL SELECT h.canal, h.id::text, h.tenant_id, h.asunto, h.error, h.created_at, h.reintentable FROM historial_avisos() h WHERE h.estado = 'fallido'
    UNION ALL SELECT 'mensajes', m.tenant_id::text, m.tenant_id, count(*)::text, NULL, max(m.created_at), false FROM conversation_messages m WHERE m.estado_envio IN ('fallido', 'incierto') AND m.created_at > now() - interval '7 days' GROUP BY 3
    UNION ALL SELECT 'correos_consultas', k.tenant_id::text, k.tenant_id, count(*)::text, NULL, max(k.creado), false FROM crm_correos k WHERE k.estado = 'incierto' AND k.creado > now() - interval '7 days' GROUP BY 3
  ) f LEFT JOIN tenants t ON t.id = f.tenant_id WHERE is_super_admin() AND f.al > now() - interval '7 days' ORDER BY f.al DESC LIMIT 200
$$;
REVOKE ALL ON FUNCTION fallas() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fallas() TO app_rt;

-- Vuelve a la cola una falla o, sin `p_id`, todas las de ese tipo. Devuelve cuántas.
CREATE FUNCTION reintentar_fallas(p_tipo text, p_id text DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE ids uuid[]; total integer;
BEGIN
  IF NOT is_super_admin() THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  SELECT array_agg(f.id::uuid) INTO ids FROM fallas() f WHERE f.tipo = p_tipo AND f.reintentable AND (p_id IS NULL OR f.id = p_id);
  CASE p_tipo
    WHEN 'entrante' THEN UPDATE channel_webhook_events SET estado = 'pendiente', intentos = 0, error_detalle = NULL, claim_id = NULL, claimed_at = NULL, ingreso_at = CASE WHEN hilo_crm IS NOT NULL THEN ingreso_at END WHERE id = ANY(ids) AND estado = 'error';
    WHEN 'plazo' THEN UPDATE crm_plazos SET estado = 'pendiente', intentos = 0, proximo = now() WHERE id = ANY(ids) AND estado = 'error';
    WHEN 'webhook' THEN UPDATE webhook_deliveries SET estado = 'pendiente', intentos = 0, next_retry_at = NULL, claim_id = NULL, claimed_at = NULL WHERE id = ANY(ids) AND estado = 'fallida';
    ELSE SELECT count(*) INTO total FROM unnest(ids) x WHERE reintentar_aviso(p_tipo, x); RETURN total;
  END CASE;
  GET DIAGNOSTICS total = ROW_COUNT;
  RETURN total;
END $$;
REVOKE ALL ON FUNCTION reintentar_fallas(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reintentar_fallas(text, text) TO app_rt;

COMMIT;
