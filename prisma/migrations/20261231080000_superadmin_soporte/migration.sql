-- Soporte y equipo: dos niveles de superadministrador, sesiones que se pueden
-- cerrar de a una y acceso al panel de una inmobiliaria, con su permiso y sin poder guardar.
BEGIN;

/* ── Niveles ─────────────────────────────────────────────────────────── */

-- `soporte` no ve pagos ni precios, y no suspende, da de baja ni cambia planes.
ALTER TABLE users ADD COLUMN nivel text NOT NULL DEFAULT 'completo' CHECK (nivel IN ('completo', 'soporte')),
  ADD CONSTRAINT users_nivel_de_plataforma CHECK (rol = 'super_admin' OR nivel = 'completo');
CREATE FUNCTION es_soporte() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT ctx_rol() = 'super_admin' AND EXISTS (SELECT FROM users WHERE id = ctx_user_id() AND nivel = 'soporte')
$$;
REVOKE ALL ON FUNCTION es_soporte() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION es_soporte() TO app_rt;
CREATE POLICY soporte_sin_pagos ON pagos_suscripcion AS RESTRICTIVE USING (NOT (SELECT es_soporte())) WITH CHECK (NOT (SELECT es_soporte()));
CREATE POLICY soporte_no_crea_planes ON planes AS RESTRICTIVE FOR INSERT WITH CHECK (NOT (SELECT es_soporte()));
CREATE POLICY soporte_no_cambia_planes ON planes AS RESTRICTIVE FOR UPDATE USING (NOT (SELECT es_soporte()));
CREATE POLICY soporte_no_borra_planes ON planes AS RESTRICTIVE FOR DELETE USING (NOT (SELECT es_soporte()));
CREATE POLICY soporte_sin_ajustes ON ajustes_plataforma AS RESTRICTIVE USING (NOT (SELECT es_soporte())) WITH CHECK (NOT (SELECT es_soporte()));
CREATE POLICY soporte_sin_costos ON precios_ia AS RESTRICTIVE USING (NOT (SELECT es_soporte())) WITH CHECK (NOT (SELECT es_soporte()));
CREATE POLICY soporte_sin_fotos ON fotos_mensuales AS RESTRICTIVE USING (NOT (SELECT es_soporte()));
CREATE POLICY soporte_no_crea ON tenants AS RESTRICTIVE FOR INSERT WITH CHECK (NOT (SELECT es_soporte()));
CREATE POLICY soporte_no_cambia ON tenants AS RESTRICTIVE FOR UPDATE USING (NOT (SELECT es_soporte()));
CREATE POLICY soporte_no_borra ON tenants AS RESTRICTIVE FOR DELETE USING (NOT (SELECT es_soporte()));
-- De su equipo solo se cambia a sí mismo, y no su nivel.
CREATE POLICY soporte_no_crea_equipo ON users AS RESTRICTIVE FOR INSERT WITH CHECK (rol <> 'super_admin' OR NOT (SELECT es_soporte()));
CREATE POLICY soporte_no_cambia_equipo ON users AS RESTRICTIVE FOR UPDATE USING (rol <> 'super_admin' OR id = ctx_user_id() OR NOT (SELECT es_soporte()))
  WITH CHECK (rol <> 'super_admin' OR (id = ctx_user_id() AND nivel = 'soporte') OR NOT (SELECT es_soporte()));

/* ── Sesiones ────────────────────────────────────────────────────────── */

-- Cada renovación crea otro token. `sesion_id` los une desde que la persona entró.
ALTER TABLE refresh_tokens ADD COLUMN sesion_id uuid NOT NULL DEFAULT gen_random_uuid(), ADD COLUMN iniciada_at timestamptz NOT NULL DEFAULT now();
UPDATE refresh_tokens SET iniciada_at = created_at;
CREATE INDEX refresh_tokens_sesion ON refresh_tokens(sesion_id) WHERE revoked_at IS NULL;

/* ── Contacto ────────────────────────────────────────────────────────── */

ALTER TABLE ajustes_plataforma ADD COLUMN contacto jsonb NOT NULL DEFAULT '{}';
CREATE FUNCTION contacto_de_soporte() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT contacto FROM ajustes_plataforma WHERE ctx_rol() IN ('super_admin', 'admin', 'agente')
$$;
REVOKE ALL ON FUNCTION contacto_de_soporte() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION contacto_de_soporte() TO app_rt;

/* ── Acceso al panel ─────────────────────────────────────────────────── */

CREATE TABLE accesos_soporte (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Soporte ve lo que ve esta persona.
  otorgado_por uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hasta timestamptz NOT NULL,
  cortado_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (hasta <= created_at + interval '24 hours')
);
CREATE INDEX accesos_soporte_tenant ON accesos_soporte(tenant_id, created_at DESC);
CREATE TABLE soporte_entradas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  acceso_id uuid NOT NULL REFERENCES accesos_soporte(id) ON DELETE CASCADE,
  operador_id uuid REFERENCES users(id) ON DELETE SET NULL,
  operador text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX soporte_entradas_acceso ON soporte_entradas(acceso_id);
ALTER TABLE accesos_soporte ENABLE ROW LEVEL SECURITY;
ALTER TABLE soporte_entradas ENABLE ROW LEVEL SECURITY;
CREATE POLICY accesos_ver ON accesos_soporte FOR SELECT USING (is_super_admin() OR is_auth_ctx() OR (ctx_rol() IN ('admin', 'agente') AND tenant_id = ctx_tenant_id()));
CREATE POLICY accesos_dar ON accesos_soporte FOR INSERT WITH CHECK (ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id() AND otorgado_por = ctx_user_id());
CREATE POLICY accesos_cortar ON accesos_soporte FOR UPDATE USING (ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id());
CREATE POLICY entradas_ver ON soporte_entradas FOR SELECT USING (is_super_admin() OR (ctx_rol() = 'admin' AND EXISTS (SELECT FROM accesos_soporte a WHERE a.id = acceso_id AND a.tenant_id = ctx_tenant_id())));
CREATE POLICY entradas_anotar ON soporte_entradas FOR INSERT WITH CHECK (is_super_admin() AND operador_id = ctx_user_id()
  AND EXISTS (SELECT FROM accesos_soporte a WHERE a.id = acceso_id AND a.cortado_at IS NULL AND a.hasta > now()));
GRANT SELECT, INSERT, UPDATE (cortado_at) ON accesos_soporte TO app_rt;
GRANT SELECT, INSERT ON soporte_entradas TO app_rt;

INSERT INTO tipos_aviso(tipo, nombre, push, orden) VALUES ('soporte', 'Acceso concedido a un panel', true, 13);
CREATE FUNCTION acceso_soporte_aviso() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM avisar_plataforma('soporte', 'Te dieron acceso', (SELECT nombre FROM tenants WHERE id = NEW.tenant_id) || ' deja ver su panel hasta el ' || to_char(NEW.hasta AT TIME ZONE 'America/Argentina/Tucuman', 'DD/MM HH24:MI') || '.', '/inmobiliarias/' || NEW.tenant_id);
  RETURN NULL;
END $$;
-- La inmobiliaria se entera cada vez que alguien entra.
CREATE FUNCTION soporte_entrada_aviso() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM despachar_aviso(a.otorgado_por, 'soporte', true, false, true, 'Soporte entró a tu panel', NEW.operador || ' está viendo tu panel. No puede guardar cambios.', '/cuenta?seccion=soporte') FROM accesos_soporte a WHERE a.id = NEW.acceso_id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION acceso_soporte_aviso() FROM PUBLIC, app_rt;
REVOKE ALL ON FUNCTION soporte_entrada_aviso() FROM PUBLIC, app_rt;
CREATE TRIGGER acceso_soporte_alta AFTER INSERT ON accesos_soporte FOR EACH ROW EXECUTE FUNCTION acceso_soporte_aviso();
CREATE TRIGGER soporte_entrada_alta AFTER INSERT ON soporte_entradas FOR EACH ROW EXECUTE FUNCTION soporte_entrada_aviso();

COMMIT;
