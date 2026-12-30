-- Avisos de Cubiko: a la plataforma, con activadores por persona, y a las
-- inmobiliarias, automáticos o escritos a mano. Tres canales: campana, correo y push.
BEGIN;

/* ── Canales ─────────────────────────────────────────────────────────── */

-- Solo los avisos de Cubiko llevan tipo. Los del trabajo de cada inmobiliaria
-- (consultas, alquileres) no, y por eso no aparecen en el historial de la plataforma.
ALTER TABLE notifications ADD COLUMN tipo text, ADD COLUMN envio_id uuid;

CREATE TABLE correos_salientes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  tipo text NOT NULL,
  envio_id uuid,
  -- Sin dirección cuando va a un cliente de la inmobiliaria.
  para text,
  asunto text NOT NULL,
  -- Nulo si no se puede guardar, como el enlace de una invitación: esos no se reintentan desde acá.
  texto text,
  enlace text,
  estado text NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'enviando', 'enviado', 'fallido')),
  intentos integer NOT NULL DEFAULT 0,
  proximo_intento timestamptz NOT NULL DEFAULT now(),
  reclamado_at timestamptz,
  error text,
  proveedor_id text UNIQUE,
  enviado_at timestamptz,
  entregado_at timestamptz,
  abierto_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX correos_salientes_cola ON correos_salientes(proximo_intento) WHERE estado IN ('pendiente', 'enviando');
CREATE INDEX correos_salientes_fecha ON correos_salientes(created_at DESC);
ALTER TABLE correos_salientes ENABLE ROW LEVEL SECURITY;
CREATE POLICY correos_salientes_worker ON correos_salientes USING (ctx_rol() = 'worker') WITH CHECK (ctx_rol() = 'worker');
CREATE POLICY correos_salientes_plataforma ON correos_salientes FOR SELECT USING (is_super_admin());
-- Una invitación se anota en la misma operación que la crea: la inmobiliaria todavía puede no existir para las demás.
CREATE POLICY correos_salientes_invitacion ON correos_salientes FOR INSERT WITH CHECK (
  tipo = 'invitacion' AND estado = 'enviado' AND (is_super_admin() OR (ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id())));
GRANT SELECT, INSERT, UPDATE, DELETE ON correos_salientes TO app_rt;

-- El push también para los superadministradores, que no tienen inmobiliaria.
ALTER TABLE push_subscriptions ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE push_salientes ALTER COLUMN tenant_id DROP NOT NULL, ADD COLUMN aviso text, ADD COLUMN envio_id uuid;
DROP POLICY push_subs_select ON push_subscriptions;
DROP POLICY push_subs_insert ON push_subscriptions;
DROP POLICY push_subs_update ON push_subscriptions;
DROP POLICY push_subs_delete ON push_subscriptions;
CREATE POLICY push_subs_worker ON push_subscriptions USING (ctx_rol() = 'worker') WITH CHECK (ctx_rol() = 'worker');
CREATE POLICY push_subs_propias ON push_subscriptions
  USING (ctx_rol() IN ('admin', 'agente', 'super_admin') AND user_id = ctx_user_id() AND tenant_id IS NOT DISTINCT FROM ctx_tenant_id())
  WITH CHECK (ctx_rol() IN ('admin', 'agente', 'super_admin') AND user_id = ctx_user_id() AND tenant_id IS NOT DISTINCT FROM ctx_tenant_id());
DROP POLICY push_salientes_insert ON push_salientes;
DROP POLICY push_salientes_select ON push_salientes;
CREATE POLICY push_salientes_insert ON push_salientes FOR INSERT WITH CHECK (
  tipo = 'prueba' AND user_id = ctx_user_id() AND tenant_id IS NOT DISTINCT FROM ctx_tenant_id() AND ctx_rol() IN ('admin', 'agente', 'super_admin'));
CREATE POLICY push_salientes_select ON push_salientes FOR SELECT USING (
  ctx_rol() = 'worker' OR (user_id = ctx_user_id() AND tenant_id IS NOT DISTINCT FROM ctx_tenant_id()));
CREATE OR REPLACE FUNCTION push_liberar_endpoint(p_endpoint text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF ctx_rol() NOT IN ('admin', 'agente', 'super_admin') OR ctx_user_id() IS NULL THEN RETURN; END IF;
  DELETE FROM push_subscriptions WHERE endpoint = p_endpoint
    AND (user_id IS DISTINCT FROM ctx_user_id() OR tenant_id IS DISTINCT FROM ctx_tenant_id());
END $$;
-- Los avisos de Cubiko ya se revisaron al encolarlos.
CREATE OR REPLACE FUNCTION crm_push_vigente(pid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN p.tipo = 'prueba' OR p.aviso IS NOT NULL THEN true ELSE coalesce(crm_entrega(p.notification_id, 'push'), false) END
    FROM push_salientes p WHERE ctx_rol() = 'worker' AND p.id = pid AND p.estado = 'enviando'
$$;

-- Un aviso a una persona, por los canales que correspondan. Es la única puerta de los avisos de Cubiko.
CREATE FUNCTION despachar_aviso(p_usuario uuid, p_tipo text, p_campana boolean, p_correo boolean, p_push boolean, p_titulo text, p_texto text, p_enlace text, p_envio uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE u users; aviso uuid;
BEGIN
  SELECT * INTO u FROM users WHERE id = p_usuario AND estado = 'activo' AND deleted_at IS NULL;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_campana THEN
    INSERT INTO notifications(tenant_id, user_id, title, body, href, tipo, envio_id) VALUES (u.tenant_id, u.id, p_titulo, p_texto, p_enlace, p_tipo, p_envio) RETURNING id INTO aviso;
  END IF;
  IF p_push AND u.notif_push AND EXISTS (SELECT FROM push_subscriptions WHERE user_id = u.id) THEN
    INSERT INTO push_salientes(tenant_id, user_id, notification_id, tipo, titulo, cuerpo, link, aviso, envio_id)
    VALUES (u.tenant_id, u.id, aviso, 'notificacion', p_titulo, left(p_texto, 300), p_enlace, p_tipo, p_envio);
  END IF;
  IF p_correo THEN
    INSERT INTO correos_salientes(tenant_id, user_id, tipo, envio_id, para, asunto, texto, enlace) VALUES (u.tenant_id, u.id, p_tipo, p_envio, u.email, p_titulo, p_texto, p_enlace);
  END IF;
END $$;
REVOKE ALL ON FUNCTION despachar_aviso(uuid, text, boolean, boolean, boolean, text, text, text, uuid) FROM PUBLIC, app_rt;

-- Los de Cubiko ya encolaron su push en `despachar_aviso`.
CREATE OR REPLACE FUNCTION encolar_push_de_notificacion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.tenant_id IS NULL OR NEW.tipo IS NOT NULL OR current_setting('app.crm_demo',true)='1' THEN
    RETURN NEW;
  END IF;
  IF NEW.crm_tipo IS NOT NULL THEN
    -- Misma audiencia del formulario y la derivación. El alta manual no envía correos.
    IF ((NEW.crm_tipo='nueva' AND ctx_rol()='auth') OR (NEW.crm_tipo='asignacion' AND ctx_rol()='agent')
         OR NEW.crm_tipo NOT IN ('nueva','asignacion')) AND crm_entrega(NEW.id,'email') THEN
      INSERT INTO crm_correos(notificacion,tenant_id) VALUES(NEW.id,NEW.tenant_id);
    END IF;
    IF NOT coalesce(crm_entrega(NEW.id,'push'),false) THEN RETURN NEW; END IF;
  END IF;
  INSERT INTO push_salientes (tenant_id, user_id, notification_id, tipo, titulo, cuerpo, link)
  SELECT NEW.tenant_id, u.id, NEW.id, 'notificacion', NEW.title, NEW.body, NEW.href
  FROM users u
  WHERE u.id = NEW.user_id AND u.tenant_id = NEW.tenant_id AND u.notif_push AND u.estado = 'activo' AND u.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id = u.id AND s.tenant_id = NEW.tenant_id);
  RETURN NEW;
END $$;

/* ── A la plataforma ─────────────────────────────────────────────────── */

-- Con qué arranca cada superadministrador. Lo que cambie queda en `preferencias_avisos`.
CREATE TABLE tipos_aviso (
  tipo text PRIMARY KEY,
  nombre text NOT NULL,
  campana boolean NOT NULL DEFAULT true,
  correo boolean NOT NULL DEFAULT false,
  push boolean NOT NULL DEFAULT false,
  orden integer NOT NULL
);
INSERT INTO tipos_aviso(tipo, nombre, correo, push, orden) VALUES
  ('vencido', 'Plan vencido', true, true, 1), ('pedido_plan', 'Pedido de cambio de plan', true, true, 2), ('servicio', 'Servicio caído', true, true, 3), ('whatsapp', 'WhatsApp desconectado', false, true, 4),
  ('feedback', 'Feedback nuevo o con respuesta', false, true, 5), ('por_vencer', 'Plan o prueba por vencer', true, false, 6), ('datos', 'Pedido de una copia de los datos', true, false, 7), ('acceso', 'Cambios en tu acceso', true, false, 8),
  ('inmobiliaria', 'Nueva inmobiliaria o invitación aceptada', false, false, 9), ('cupo', 'Cupo de Martina completo', false, false, 10), ('sin_uso', 'Inmobiliaria sin uso por 14 días', false, false, 11), ('sitio', 'Sitio publicado o retirado', false, false, 12);
CREATE TABLE preferencias_avisos (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tipo text NOT NULL REFERENCES tipos_aviso(tipo),
  campana boolean NOT NULL,
  correo boolean NOT NULL,
  push boolean NOT NULL,
  PRIMARY KEY (user_id, tipo)
);
ALTER TABLE tipos_aviso ENABLE ROW LEVEL SECURITY;
ALTER TABLE preferencias_avisos ENABLE ROW LEVEL SECURITY;
CREATE POLICY tipos_aviso_plataforma ON tipos_aviso FOR SELECT USING (is_super_admin());
CREATE POLICY preferencias_avisos_propias ON preferencias_avisos USING (is_super_admin() AND user_id = ctx_user_id()) WITH CHECK (is_super_admin() AND user_id = ctx_user_id());
GRANT SELECT ON tipos_aviso TO app_rt;
GRANT SELECT, INSERT, UPDATE ON preferencias_avisos TO app_rt;

-- Con `p_solo`, a un superadministrador. Uso interno: la llaman los disparadores.
CREATE FUNCTION avisar_plataforma(p_tipo text, p_titulo text, p_texto text, p_enlace text, p_solo uuid DEFAULT NULL)
RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH enviados AS (
    SELECT despachar_aviso(u.id, t.tipo, coalesce(p.campana, t.campana), coalesce(p.correo, t.correo), coalesce(p.push, t.push), p_titulo, p_texto, p_enlace)
    FROM tipos_aviso t CROSS JOIN users u LEFT JOIN preferencias_avisos p ON p.user_id = u.id AND p.tipo = t.tipo
    WHERE t.tipo = p_tipo AND u.rol = 'super_admin' AND u.estado = 'activo' AND u.deleted_at IS NULL AND (p_solo IS NULL OR u.id = p_solo)
  ) SELECT count(*)::integer FROM enviados
$$;
REVOKE ALL ON FUNCTION avisar_plataforma(text, text, text, text, uuid) FROM PUBLIC, app_rt;
-- La que usa la API: las tareas automáticas, cualquiera; quien cambia un acceso, solo a su dueño.
CREATE FUNCTION avisar_desde_api(p_tipo text, p_titulo text, p_texto text, p_enlace text, p_solo uuid DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF ctx_rol() = 'worker' OR (ctx_rol() IN ('super_admin', 'auth') AND p_tipo = 'acceso' AND p_solo IS NOT NULL) THEN RETURN avisar_plataforma(p_tipo, p_titulo, p_texto, p_enlace, p_solo); END IF;
  RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION avisar_desde_api(text, text, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION avisar_desde_api(text, text, text, text, uuid) TO app_rt;

/* ── Automáticos a las inmobiliarias ─────────────────────────────────── */

-- `titulo` y `texto` pisan a los originales. Lo que va entre llaves se completa al enviarlo.
CREATE TABLE avisos_automaticos (
  tipo text PRIMARY KEY,
  nombre text NOT NULL,
  orden integer NOT NULL,
  campana boolean NOT NULL DEFAULT true,
  correo boolean NOT NULL DEFAULT false,
  push boolean NOT NULL DEFAULT true,
  titulo_original text NOT NULL,
  texto_original text NOT NULL,
  variables text[] NOT NULL,
  titulo text CHECK (length(titulo) BETWEEN 3 AND 120),
  texto text CHECK (length(texto) BETWEEN 3 AND 1000)
);
INSERT INTO avisos_automaticos(tipo, nombre, orden, correo, titulo_original, texto_original, variables) VALUES
  ('por_vencer', 'Cinco días antes de vencer', 1, true, 'Tu plan está por vencer', 'Vence el {fecha}.', '{inmobiliaria,fecha}'),
  ('vencido', 'Al vencer', 2, true, 'Plan vencido', 'Venció el {fecha}. Podés seguir usando Cubiko; escribinos cuando pagues.', '{inmobiliaria,fecha}'),
  ('pago', 'Pago registrado', 3, true, 'Pago registrado', 'Recibimos tu pago de {importe}. Cubre hasta el {fecha}.', '{inmobiliaria,importe,fecha}'),
  ('cupo_80', 'Al usar el 80 % del cupo de Martina', 4, false, 'Consumo de Martina', 'Martina usó {usados} de los {limite} {que} de este mes.', '{inmobiliaria,usados,limite,que}'),
  ('cupo', 'Cupo de mensajes completo', 5, true, 'Consumo de Martina', 'Martina completó los {limite} mensajes de este mes. Las consultas nuevas pasan al equipo.', '{inmobiliaria,limite}'),
  ('cupo_seguimientos', 'Cupo de seguimientos completo', 6, false, 'Consumo de Martina', 'Martina completó los {limite} seguimientos de este mes. Se reanudan el mes que viene.', '{inmobiliaria,limite}');
ALTER TABLE avisos_automaticos ENABLE ROW LEVEL SECURITY;
CREATE POLICY avisos_automaticos_plataforma ON avisos_automaticos USING (is_super_admin()) WITH CHECK (is_super_admin());
GRANT SELECT, UPDATE (campana, correo, push, titulo, texto) ON avisos_automaticos TO app_rt;

-- A los administradores de una inmobiliaria. Uso interno.
CREATE FUNCTION avisar_inmobiliaria(p_inmobiliaria uuid, p_tipo text, p_datos jsonb, p_enlace text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a avisos_automaticos; dato record; total integer;
BEGIN
  SELECT * INTO STRICT a FROM avisos_automaticos WHERE tipo = p_tipo;
  a.titulo := coalesce(a.titulo, a.titulo_original); a.texto := coalesce(a.texto, a.texto_original);
  FOR dato IN SELECT * FROM jsonb_each_text(p_datos || jsonb_build_object('inmobiliaria', (SELECT nombre FROM tenants WHERE id = p_inmobiliaria))) LOOP
    a.titulo := replace(a.titulo, '{' || dato.key || '}', dato.value); a.texto := replace(a.texto, '{' || dato.key || '}', dato.value);
  END LOOP;
  SELECT count(despachar_aviso(u.id, a.tipo, a.campana, a.correo, a.push, a.titulo, a.texto, p_enlace)) INTO total
    FROM users u WHERE u.tenant_id = p_inmobiliaria AND u.rol = 'admin' AND u.estado = 'activo' AND u.deleted_at IS NULL;
  RETURN total;
END $$;
REVOKE ALL ON FUNCTION avisar_inmobiliaria(uuid, text, jsonb, text) FROM PUBLIC, app_rt;
CREATE FUNCTION avisar_pago(p_inmobiliaria uuid, p_importe text, p_fecha text) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT avisar_inmobiliaria(p_inmobiliaria, 'pago', jsonb_build_object('importe', p_importe, 'fecha', p_fecha), '/cuenta') WHERE is_super_admin()
$$;
REVOKE ALL ON FUNCTION avisar_pago(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION avisar_pago(uuid, text, text) TO app_rt;

-- El recordatorio de pago: el correo lo manda la API, que informa si salió.
CREATE OR REPLACE FUNCTION avisar_administradores(inmobiliaria uuid, titulo text, texto text, enlace text) RETURNS TABLE(nombre text, email text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT u.nombre, u.email::text FROM users u, LATERAL (SELECT despachar_aviso(u.id, 'recordatorio', true, false, true, titulo, texto, enlace)) enviado
  WHERE is_super_admin() AND u.tenant_id = inmobiliaria AND u.rol = 'admin' AND u.estado = 'activo' AND u.deleted_at IS NULL
$$;

/* ── Escritos a mano ─────────────────────────────────────────────────── */

CREATE TABLE envios (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clase text NOT NULL CHECK (clase IN ('novedad', 'mantenimiento', 'importante')),
  titulo text NOT NULL CHECK (length(titulo) BETWEEN 3 AND 120),
  texto text NOT NULL CHECK (length(texto) BETWEEN 3 AND 2000),
  enlace text NOT NULL DEFAULT '/notificaciones' CHECK (enlace ~ '^/[a-z0-9/?=&#-]*$'),
  campana boolean NOT NULL,
  correo boolean NOT NULL,
  push boolean NOT NULL,
  -- {"a": "todas"} o {"a": "plan" | "cuenta" | "elegidas", "valores": [...]}
  destino jsonb NOT NULL,
  -- Si no, solo a los administradores.
  equipo boolean NOT NULL DEFAULT false,
  -- Cartel en el panel hasta ese día, o hasta que la persona lo cierra.
  fijo_hasta date,
  programado_para timestamptz NOT NULL DEFAULT now(),
  estado text NOT NULL DEFAULT 'programado' CHECK (estado IN ('programado', 'enviado', 'cancelado')),
  inmobiliarias integer,
  personas integer,
  enviado_at timestamptz,
  creado_por uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (campana OR correo OR push OR fijo_hasta IS NOT NULL)
);
CREATE INDEX envios_cola ON envios(programado_para) WHERE estado = 'programado';
ALTER TABLE envios ENABLE ROW LEVEL SECURITY;
CREATE POLICY envios_plataforma ON envios USING (is_super_admin()) WITH CHECK (is_super_admin());
GRANT SELECT, INSERT, UPDATE (estado) ON envios TO app_rt;
CREATE TABLE avisos_fijos (
  envio_id uuid NOT NULL REFERENCES envios(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  cerrado_at timestamptz,
  PRIMARY KEY (envio_id, user_id)
);
CREATE INDEX avisos_fijos_user ON avisos_fijos(user_id) WHERE cerrado_at IS NULL;
ALTER TABLE avisos_fijos ENABLE ROW LEVEL SECURITY;
CREATE POLICY avisos_fijos_propios ON avisos_fijos USING (user_id = ctx_user_id() AND tenant_id = ctx_tenant_id());
GRANT SELECT, UPDATE (cerrado_at) ON avisos_fijos TO app_rt;

CREATE FUNCTION destinatarios(p_destino jsonb, p_equipo boolean, p_hoy date) RETURNS TABLE(user_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT u.id, t.id FROM users u JOIN tenants t ON t.id = u.tenant_id JOIN cuentas(p_hoy) c ON c.tenant_id = t.id
  WHERE ctx_rol() IN ('super_admin', 'worker') AND t.estado = 'activo' AND u.estado = 'activo' AND u.deleted_at IS NULL AND (u.rol = 'admin' OR (p_equipo AND u.rol = 'agente'))
    AND CASE p_destino->>'a' WHEN 'todas' THEN true WHEN 'plan' THEN p_destino->'valores' ? t.plan_id::text WHEN 'cuenta' THEN p_destino->'valores' ? c.estado WHEN 'elegidas' THEN p_destino->'valores' ? t.id::text ELSE false END
$$;
REVOKE ALL ON FUNCTION destinatarios(jsonb, boolean, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION destinatarios(jsonb, boolean, date) TO app_rt;

CREATE FUNCTION enviar_programados(p_ahora timestamptz, p_hoy date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE e envios; total integer := 0;
BEGIN
  IF ctx_rol() <> 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  FOR e IN SELECT * FROM envios WHERE estado = 'programado' AND programado_para <= p_ahora ORDER BY programado_para FOR UPDATE SKIP LOCKED LOOP
    PERFORM despachar_aviso(d.user_id, 'envio', e.campana, e.correo, e.push, e.titulo, e.texto, e.enlace, e.id) FROM destinatarios(e.destino, e.equipo, p_hoy) d;
    IF e.fijo_hasta IS NOT NULL THEN INSERT INTO avisos_fijos(envio_id, user_id, tenant_id) SELECT e.id, d.user_id, d.tenant_id FROM destinatarios(e.destino, e.equipo, p_hoy) d; END IF;
    UPDATE envios SET (estado, enviado_at, inmobiliarias, personas) = (SELECT 'enviado', p_ahora, count(DISTINCT d.tenant_id), count(*) FROM destinatarios(e.destino, e.equipo, p_hoy) d) WHERE id = e.id;
    total := total + 1;
  END LOOP;
  RETURN total;
END $$;
REVOKE ALL ON FUNCTION enviar_programados(timestamptz, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION enviar_programados(timestamptz, date) TO app_rt;

CREATE FUNCTION avisos_fijos_vigentes(p_hoy date) RETURNS TABLE(id uuid, clase text, titulo text, texto text, enlace text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT e.id, e.clase, e.titulo, e.texto, e.enlace FROM avisos_fijos f JOIN envios e ON e.id = f.envio_id
  WHERE f.user_id = ctx_user_id() AND f.tenant_id = ctx_tenant_id() AND f.cerrado_at IS NULL AND e.fijo_hasta >= p_hoy ORDER BY e.enviado_at DESC
$$;
REVOKE ALL ON FUNCTION avisos_fijos_vigentes(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION avisos_fijos_vigentes(date) TO app_rt;

/* ── Historial ───────────────────────────────────────────────────────── */

-- Los avisos de Cubiko de los últimos 90 días, por los tres canales. Nunca los del trabajo de la inmobiliaria.
CREATE FUNCTION historial_avisos() RETURNS TABLE(id uuid, canal text, tipo text, envio_id uuid, tenant_id uuid, inmobiliaria text, persona text, para text, asunto text, estado text, error text, reintentable boolean, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT h.id, h.canal, h.tipo, h.envio_id, h.tenant_id, t.nombre, u.nombre, coalesce(h.para, CASE WHEN h.canal <> 'correo' THEN u.email END), h.asunto, h.estado, h.error, h.reintentable, h.created_at FROM (
    SELECT c.id, 'correo' AS canal, c.tipo, c.envio_id, c.tenant_id, c.user_id, c.para, c.asunto, CASE WHEN c.abierto_at IS NOT NULL THEN 'abierto' WHEN c.entregado_at IS NOT NULL AND c.estado = 'enviado' THEN 'entregado' WHEN c.estado = 'enviando' THEN 'pendiente' ELSE c.estado END AS estado,
      c.error, c.estado = 'fallido' AND c.texto IS NOT NULL AS reintentable, c.created_at FROM correos_salientes c
    UNION ALL SELECT p.id, 'push', p.aviso, p.envio_id, p.tenant_id, p.user_id, NULL, p.titulo, CASE p.estado WHEN 'enviando' THEN 'pendiente' ELSE p.estado END, p.error, p.estado = 'fallido', p.created_at FROM push_salientes p WHERE p.aviso IS NOT NULL
    UNION ALL SELECT n.id, 'campana', n.tipo, n.envio_id, n.tenant_id, n.user_id, NULL, n.title, CASE WHEN n.read_at IS NULL THEN 'entregado' ELSE 'abierto' END, NULL, false, n.created_at FROM notifications n WHERE n.tipo IS NOT NULL
  ) h LEFT JOIN tenants t ON t.id = h.tenant_id LEFT JOIN users u ON u.id = h.user_id
  WHERE is_super_admin() AND h.created_at > now() - interval '90 days'
$$;
REVOKE ALL ON FUNCTION historial_avisos() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION historial_avisos() TO app_rt;
CREATE FUNCTION reintentar_aviso(p_canal text, p_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT is_super_admin() THEN RETURN false; END IF;
  IF p_canal = 'correo' THEN UPDATE correos_salientes SET estado = 'pendiente', intentos = 0, proximo_intento = now(), error = NULL WHERE id = p_id AND estado = 'fallido' AND texto IS NOT NULL;
  ELSE UPDATE push_salientes SET estado = 'pendiente', intentos = 0, proximo_intento = now(), error = NULL WHERE id = p_id AND estado = 'fallido' AND aviso IS NOT NULL; END IF;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION reintentar_aviso(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reintentar_aviso(text, uuid) TO app_rt;

/* ── Lo que ya avisaba, ahora por la misma puerta ────────────────────── */

CREATE OR REPLACE FUNCTION notify_tenant_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM avisar_plataforma('inmobiliaria', 'Nueva inmobiliaria', NEW.nombre || ' se registró en la plataforma.', '/inmobiliarias/' || NEW.id);
    RETURN NEW;
  END IF;
  IF NEW.estado IS DISTINCT FROM OLD.estado THEN
    PERFORM avisar_plataforma('inmobiliaria', CASE NEW.estado WHEN 'activo' THEN 'Inmobiliaria reactivada' ELSE 'Inmobiliaria suspendida' END, NEW.nombre || '.', '/inmobiliarias/' || NEW.id);
  END IF;
  IF NEW.site_published IS DISTINCT FROM OLD.site_published THEN
    PERFORM avisar_plataforma('sitio', CASE WHEN NEW.site_published THEN 'Sitio publicado' ELSE 'Sitio retirado' END, NEW.nombre || CASE WHEN NEW.site_published THEN ' publicó su web.' ELSE ' ya no tiene la web publicada.' END, '/inmobiliarias/' || NEW.id);
    INSERT INTO notifications(tenant_id, user_id, title, body, href)
    SELECT NEW.id, id, 'Sitio web actualizado', CASE WHEN NEW.site_published THEN 'Tu sitio web está publicado.' ELSE 'Tu sitio web volvió a borrador.' END, '/mi-sitio'
    FROM users WHERE tenant_id = NEW.id AND rol = 'admin' AND estado = 'activo' AND deleted_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION invitacion_aceptada_aviso() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  -- Las de la plataforma. Las que manda cada inmobiliaria a su equipo son cosa suya.
  IF EXISTS (SELECT FROM users WHERE id = NEW.invited_by AND rol = 'super_admin') THEN
    PERFORM avisar_plataforma('inmobiliaria', 'Invitación aceptada', NEW.email || ' ya entró a ' || (SELECT nombre FROM tenants WHERE id = NEW.tenant_id) || '.', '/inmobiliarias/' || NEW.tenant_id || '?seccion=usuarios');
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION invitacion_aceptada_aviso() FROM PUBLIC, app_rt;
CREATE TRIGGER invitacion_aceptada AFTER UPDATE OF accepted_at ON invitations FOR EACH ROW WHEN (OLD.accepted_at IS NULL AND NEW.accepted_at IS NOT NULL) EXECUTE FUNCTION invitacion_aceptada_aviso();

CREATE OR REPLACE FUNCTION feedback_avisar_koi(p_titulo text, p_cuerpo text, p_feedback uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$ SELECT avisar_plataforma('feedback', p_titulo, left(p_cuerpo, 300), '/sugerencias/' || p_feedback) $$;

CREATE OR REPLACE FUNCTION solicitud_datos_avisar() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM avisar_plataforma('datos', 'Pedido de datos', (SELECT nombre FROM tenants WHERE id = NEW.tenant_id) || ' pidió una copia de sus datos.', '/inmobiliarias/' || NEW.tenant_id);
  ELSE PERFORM despachar_aviso(NEW.user_id, 'datos', true, false, true, 'Enviamos tus datos', 'Ya salió la copia que pediste. Revisá tu correo.', '/cuenta?seccion=inmobiliaria');
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION pedido_plan_aviso() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE plan text := (SELECT nombre FROM planes WHERE id = NEW.plan_id);
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM avisar_plataforma('pedido_plan', 'Pedido de cambio de plan', (SELECT nombre FROM tenants WHERE id = NEW.tenant_id) || ' quiere pasar a ' || plan || '.', '/inmobiliarias/' || NEW.tenant_id);
  ELSIF NEW.aprobado THEN PERFORM despachar_aviso(NEW.user_id, 'pedido_plan', true, true, true, 'Cambio de plan aprobado', 'Aprobamos tu pase a ' || plan || '.', '/cuenta');
  ELSE PERFORM despachar_aviso(NEW.user_id, 'pedido_plan', true, true, true, 'Cambio de plan sin aprobar', 'No pudimos hacer el pase a ' || plan || '. Escribinos si tenés dudas.', '/cuenta');
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION contar_mensaje_martina() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  seguimiento boolean := coalesce(NEW.meta ?| ARRAY['automatic_followup','oportunidad_id'], false);
  unidad text := CASE WHEN seguimiento THEN 'seguimientos' ELSE 'mensajes' END;
  total integer; tope integer;
BEGIN
  INSERT INTO consumo_mensual AS c (tenant_id, mes, concepto, cantidad) VALUES (NEW.tenant_id, mes_de(now()), CASE WHEN seguimiento THEN 'seguimiento' ELSE 'mensaje' END, 1)
  ON CONFLICT (tenant_id, mes, concepto, modelo) DO UPDATE SET cantidad = c.cantidad + 1 RETURNING c.cantidad INTO total;
  tope := limite_de(NEW.tenant_id, CASE WHEN seguimiento THEN 'seguimientos' ELSE 'mensajes_ia' END);
  -- Un aviso al 80 % y otro al completar el cupo.
  IF tope > 0 AND total = tope THEN
    PERFORM avisar_inmobiliaria(NEW.tenant_id, CASE WHEN seguimiento THEN 'cupo_seguimientos' ELSE 'cupo' END, jsonb_build_object('limite', tope), '/whatsapp/ajustes-agente');
    PERFORM avisar_plataforma('cupo', 'Cupo de Martina completo', (SELECT nombre FROM tenants WHERE id = NEW.tenant_id) || ' usó los ' || tope || ' ' || unidad || ' de este mes.', '/inmobiliarias/' || NEW.tenant_id || '?seccion=suscripcion');
  ELSIF tope > 0 AND total = ceil(tope * 0.8)::integer THEN
    PERFORM avisar_inmobiliaria(NEW.tenant_id, 'cupo_80', jsonb_build_object('usados', total, 'limite', tope, 'que', unidad), '/whatsapp/ajustes-agente');
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION avisar_suscripciones(hoy date) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n avisos_suscripcion; total integer := 0; fecha text; nombre text;
BEGIN
  IF ctx_rol() <> 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  FOR n IN INSERT INTO avisos_suscripcion(tenant_id, vence, vencida)
    SELECT c.tenant_id, c.vence, c.vence < hoy FROM cuentas(hoy) c WHERE c.estado IN ('prueba', 'al_dia', 'vencida') AND c.vence <= hoy + 5 ON CONFLICT DO NOTHING RETURNING *
  LOOP
    fecha := to_char(n.vence, 'DD/MM/YYYY'); nombre := (SELECT t.nombre FROM tenants t WHERE t.id = n.tenant_id);
    total := total + avisar_inmobiliaria(n.tenant_id, CASE WHEN n.vencida THEN 'vencido' ELSE 'por_vencer' END, jsonb_build_object('fecha', fecha), '/cuenta')
      + CASE WHEN n.vencida THEN avisar_plataforma('vencido', 'Plan vencido', nombre || ': el plan venció el ' || fecha || '.', '/inmobiliarias/' || n.tenant_id || '?seccion=suscripcion')
        ELSE avisar_plataforma('por_vencer', 'Plan por vencer', nombre || ': el plan vence el ' || fecha || '.', '/inmobiliarias/' || n.tenant_id || '?seccion=suscripcion') END;
  END LOOP;
  RETURN total;
END $$;

-- Una vez por cada ausencia de 14 días: si entra y se vuelve a ir, avisa de nuevo.
CREATE TABLE avisos_sin_uso (tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, ultimo timestamptz NOT NULL, PRIMARY KEY (tenant_id, ultimo));
ALTER TABLE avisos_sin_uso ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION avisar_sin_uso(ahora timestamptz) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n avisos_sin_uso; total integer := 0;
BEGIN
  IF ctx_rol() <> 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  FOR n IN INSERT INTO avisos_sin_uso(tenant_id, ultimo) SELECT u.tenant_id, max(r.created_at) FROM refresh_tokens r JOIN users u ON u.id = r.user_id JOIN tenants t ON t.id = u.tenant_id
      WHERE t.estado = 'activo' GROUP BY 1 HAVING max(r.created_at) < ahora - interval '14 days' ON CONFLICT DO NOTHING RETURNING *
  LOOP
    total := total + avisar_plataforma('sin_uso', 'Inmobiliaria sin uso', (SELECT t.nombre FROM tenants t WHERE t.id = n.tenant_id) || ' no entra hace 14 días.', '/inmobiliarias/' || n.tenant_id || '?seccion=usuarios');
  END LOOP;
  RETURN total;
END $$;
REVOKE ALL ON FUNCTION avisar_sin_uso(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION avisar_sin_uso(timestamptz) TO app_rt;

COMMIT;
