-- PWA con avisos push. Plan: docs/PLAN_FORM_UNICO_Y_PWA.md (repo raíz), fase 5.
--
-- El push es un canal más de los avisos de la campana (tabla `notifications`,
-- que llenan triggers internos). Cada aviso nuevo de una inmobiliaria se
-- encola para el celular si el destinatario activó los avisos y tiene al menos
-- un dispositivo. El envío va por una cola (outbox): nunca hay una llamada al
-- servicio de push dentro de la transacción del negocio. El aviso de la
-- campana queda siempre, salga o no el push.
--
-- SQL escrito a mano.

-- ── Preferencia por usuario ─────────────────────────────────────────────────
ALTER TABLE users ADD COLUMN notif_push boolean NOT NULL DEFAULT false;

-- ── Dispositivos (una suscripción Web Push por navegador / app instalada) ────
CREATE TABLE push_subscriptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  -- URL del servicio de push del navegador (FCM, Apple, Mozilla…). Única: si
  -- otra persona inicia sesión en el mismo celular, la fila pasa a ser suya.
  endpoint    text NOT NULL UNIQUE,
  p256dh      text NOT NULL,
  auth        text NOT NULL,
  -- Para reconocer el dispositivo en el perfil ("iPhone", "Android").
  etiqueta    text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  ultimo_uso  timestamptz
);

CREATE INDEX push_subscriptions_user_id_idx ON push_subscriptions (user_id);
CREATE INDEX push_subscriptions_tenant_id_idx ON push_subscriptions (tenant_id);

ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;

-- Cada persona ve, registra, actualiza y quita solo los suyos, en su tenant.
-- El worker los lee para enviar y borra los que el servicio da por muertos.
CREATE POLICY push_subs_select ON push_subscriptions FOR SELECT USING (
  ctx_rol() = 'worker'
  OR (user_id = ctx_user_id() AND tenant_id = ctx_tenant_id())
);
CREATE POLICY push_subs_insert ON push_subscriptions FOR INSERT WITH CHECK (
  user_id = ctx_user_id()
  AND tenant_id = ctx_tenant_id()
  AND ctx_rol() IN ('admin', 'agente')
);
CREATE POLICY push_subs_update ON push_subscriptions FOR UPDATE
  USING (ctx_rol() = 'worker' OR (user_id = ctx_user_id() AND tenant_id = ctx_tenant_id()))
  WITH CHECK (ctx_rol() = 'worker' OR (user_id = ctx_user_id() AND tenant_id = ctx_tenant_id()));
CREATE POLICY push_subs_delete ON push_subscriptions FOR DELETE USING (
  ctx_rol() = 'worker'
  OR (user_id = ctx_user_id() AND tenant_id = ctx_tenant_id())
);

GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions TO app_rt;

-- Mismo celular, otra sesión: antes de registrar el endpoint a nombre de quien
-- lo presenta, se borra la fila anterior, aunque sea de otra persona o de otra
-- inmobiliaria (Cubiko tiene varias). Solo borra por endpoint exacto, que
-- únicamente conoce el navegador que lo generó, y no devuelve nada de la fila.
CREATE FUNCTION push_liberar_endpoint(p_endpoint text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF ctx_rol() NOT IN ('admin', 'agente') OR ctx_user_id() IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM push_subscriptions
  WHERE endpoint = p_endpoint
    AND (user_id IS DISTINCT FROM ctx_user_id() OR tenant_id IS DISTINCT FROM ctx_tenant_id());
END $$;

REVOKE ALL ON FUNCTION push_liberar_endpoint(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION push_liberar_endpoint(text) TO app_rt;

-- ── Cola de envíos ──────────────────────────────────────────────────────────
-- Una fila por aviso y persona: el worker la manda a todos sus dispositivos.
CREATE TABLE push_salientes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  notification_id uuid REFERENCES notifications(id) ON DELETE SET NULL ON UPDATE CASCADE,
  tipo            text NOT NULL CHECK (tipo IN ('notificacion', 'prueba')),
  titulo          text NOT NULL,
  cuerpo          text NOT NULL,
  -- Ruta del panel (`/consultas/<id>`); el worker la completa con FRONT_URL.
  link            text,
  estado          text NOT NULL DEFAULT 'pendiente'
                  CHECK (estado IN ('pendiente', 'enviando', 'enviado', 'fallido')),
  intentos        int NOT NULL DEFAULT 0,
  proximo_intento timestamptz NOT NULL DEFAULT now(),
  reclamado_at    timestamptz,
  error           text,
  enviado_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX push_salientes_cola_idx ON push_salientes (proximo_intento)
  WHERE estado IN ('pendiente', 'enviando');
CREATE INDEX push_salientes_tenant_id_created_at_idx ON push_salientes (tenant_id, created_at DESC);

ALTER TABLE push_salientes ENABLE ROW LEVEL SECURITY;

-- Alta desde la app: solo el aviso de prueba, de cada persona a sí misma.
-- Los avisos de la campana los encola el trigger de abajo (rol dueño).
CREATE POLICY push_salientes_insert ON push_salientes FOR INSERT WITH CHECK (
  tipo = 'prueba'
  AND user_id = ctx_user_id()
  AND tenant_id = ctx_tenant_id()
  AND ctx_rol() IN ('admin', 'agente')
);
-- Lectura: el worker, y cada persona sus propios envíos (resultado de la prueba).
CREATE POLICY push_salientes_select ON push_salientes FOR SELECT USING (
  ctx_rol() = 'worker'
  OR (user_id = ctx_user_id() AND tenant_id = ctx_tenant_id())
);
CREATE POLICY push_salientes_worker_update ON push_salientes FOR UPDATE
  USING (ctx_rol() = 'worker') WITH CHECK (ctx_rol() = 'worker');
CREATE POLICY push_salientes_worker_delete ON push_salientes FOR DELETE
  USING (ctx_rol() = 'worker');

GRANT SELECT, INSERT, UPDATE, DELETE ON push_salientes TO app_rt;

-- ── Cada aviso de la campana se encola para el celular ──────────────────────
-- Solo avisos de una inmobiliaria (los de plataforma, sin tenant, no van por
-- push en esta fase), y solo si la persona activó los avisos, sigue activa y
-- tiene algún dispositivo registrado.
CREATE FUNCTION encolar_push_de_notificacion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.tenant_id IS NULL THEN
    RETURN NEW;
  END IF;
  INSERT INTO push_salientes (tenant_id, user_id, notification_id, tipo, titulo, cuerpo, link)
  SELECT NEW.tenant_id, u.id, NEW.id, 'notificacion', NEW.title, NEW.body, NEW.href
  FROM users u
  WHERE u.id = NEW.user_id
    AND u.tenant_id = NEW.tenant_id
    AND u.notif_push
    AND u.estado = 'activo'
    AND u.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id = u.id AND s.tenant_id = NEW.tenant_id);
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION encolar_push_de_notificacion() FROM PUBLIC;

CREATE TRIGGER notifications_push
  AFTER INSERT ON notifications
  FOR EACH ROW EXECUTE FUNCTION encolar_push_de_notificacion();
