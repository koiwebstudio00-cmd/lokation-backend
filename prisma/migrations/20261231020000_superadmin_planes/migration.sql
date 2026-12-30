-- Planes con funciones, versiones y cambios programados. Una función apagada no
-- borra nada: los datos quedan y vuelven cuando se incluye de nuevo.
BEGIN;

ALTER TABLE planes
  ADD COLUMN descripcion text CHECK (length(descripcion) <= 300),
  -- Sin la clave, la función está incluida. Martina es la excepción: hay que sumarla.
  ADD COLUMN funciones jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(funciones) = 'object'),
  ADD COLUMN orden integer NOT NULL DEFAULT 0,
  ADD COLUMN recomendado boolean NOT NULL DEFAULT false,
  -- El que se asigna en un alta si no se elige otro.
  ADD COLUMN inicial boolean NOT NULL DEFAULT false,
  ADD COLUMN archivado_at timestamptz,
  -- Al cambiar precio o límites solo para los nuevos, el anterior se archiva y apunta al que lo reemplaza.
  ADD COLUMN reemplazado_por uuid REFERENCES planes(id) ON DELETE SET NULL,
  ADD CHECK (NOT (inicial AND archivado_at IS NOT NULL));
UPDATE planes SET inicial = true WHERE id = (SELECT id FROM planes ORDER BY created_at, id LIMIT 1);
CREATE UNIQUE INDEX planes_inicial ON planes(inicial) WHERE inicial;
DROP INDEX planes_nombre;
CREATE UNIQUE INDEX planes_nombre ON planes(lower(nombre)) WHERE archivado_at IS NULL;
GRANT UPDATE(descripcion, funciones, orden, recomendado, inicial, archivado_at, reemplazado_por) ON planes TO app_rt;

ALTER TABLE tenants
  ADD COLUMN funciones jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(funciones) = 'object'),
  -- Las del plan con las excepciones encima. La mantiene el disparador.
  ADD COLUMN funciones_activas text[] NOT NULL DEFAULT '{alquileres,web,plantillas}',
  -- Estaba publicada cuando se quitó la función: vuelve sola al incluirla de nuevo.
  ADD COLUMN web_en_pausa boolean NOT NULL DEFAULT false,
  ADD COLUMN plan_siguiente_id uuid REFERENCES planes(id) ON DELETE SET NULL,
  ADD COLUMN plan_siguiente_desde date;

CREATE FUNCTION funciones_de(del_plan jsonb, propias jsonb) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(array_agg(f), '{}') FROM unnest(ARRAY['martina', 'alquileres', 'web', 'plantillas']) f
  WHERE coalesce((propias->>f)::boolean, (del_plan->>f)::boolean, f <> 'martina')
$$;
UPDATE tenants SET funciones = '{"martina": true}' WHERE martina_habilitada;
UPDATE tenants t SET funciones_activas = funciones_de((SELECT p.funciones FROM planes p WHERE p.id = t.plan_id), t.funciones);

CREATE FUNCTION tenant_funciones() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE tiene_martina boolean;
BEGIN
  NEW.funciones_activas := funciones_de((SELECT p.funciones FROM planes p WHERE p.id = NEW.plan_id), NEW.funciones);
  tiene_martina := 'martina' = ANY(NEW.funciones_activas);
  IF TG_OP = 'INSERT' THEN
    IF tiene_martina THEN NEW.martina_habilitada := true; NEW.agente_activo := true; END IF;
    RETURN NEW;
  END IF;
  -- Al sumarla queda atendiendo; la inmobiliaria puede pausarla desde su panel.
  IF tiene_martina IS DISTINCT FROM ('martina' = ANY(OLD.funciones_activas)) THEN
    NEW.martina_habilitada := tiene_martina; NEW.agente_activo := tiene_martina;
    IF NOT tiene_martina THEN
      UPDATE conversations SET seguimiento_paso = 0, seguimiento_vencimiento = NULL, seguimiento_reclamado_at = NULL WHERE tenant_id = NEW.id AND estado = 'bot';
    END IF;
  END IF;
  IF 'web' = ANY(NEW.funciones_activas) THEN
    IF NEW.web_en_pausa THEN NEW.site_published := true; NEW.web_en_pausa := false; END IF;
  ELSIF NEW.site_published THEN NEW.web_en_pausa := true; NEW.site_published := false;
  END IF;
  RETURN NEW;
END $$;
-- El nombre lo deja después de `tenant_solo_plataforma`, que controla quién cambia el plan.
DROP TRIGGER tenant_solo_plataforma ON tenants;
CREATE TRIGGER tenant_solo_plataforma BEFORE UPDATE OF plan_id, limites, funciones, plan_siguiente_id, plan_siguiente_desde, martina_habilitada, ciclo, prueba_hasta ON tenants
  FOR EACH ROW WHEN ((OLD.plan_id, OLD.limites, OLD.funciones, OLD.plan_siguiente_id, OLD.plan_siguiente_desde, OLD.martina_habilitada, OLD.ciclo, OLD.prueba_hasta)
    IS DISTINCT FROM (NEW.plan_id, NEW.limites, NEW.funciones, NEW.plan_siguiente_id, NEW.plan_siguiente_desde, NEW.martina_habilitada, NEW.ciclo, NEW.prueba_hasta))
  EXECUTE FUNCTION tenant_solo_plataforma();
CREATE TRIGGER tenant_y_funciones BEFORE INSERT OR UPDATE OF plan_id, funciones ON tenants FOR EACH ROW EXECUTE FUNCTION tenant_funciones();

ALTER TABLE tenants ADD CONSTRAINT web_publicada_requiere_funcion CHECK (NOT site_published OR 'web' = ANY(funciones_activas));

CREATE FUNCTION plan_funciones() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE tenants SET funciones = funciones WHERE plan_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER plan_funciones AFTER UPDATE OF funciones ON planes FOR EACH ROW WHEN (OLD.funciones IS DISTINCT FROM NEW.funciones) EXECUTE FUNCTION plan_funciones();

-- Los cambios de plan programados, cuando llega el día.
CREATE FUNCTION aplicar_planes(hoy date) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE total integer;
BEGIN
  IF ctx_rol() <> 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  PERFORM set_config('app.rol', 'super_admin', true);
  UPDATE tenants SET plan_id = plan_siguiente_id, plan_siguiente_id = NULL, plan_siguiente_desde = NULL
    WHERE plan_siguiente_id IS NOT NULL AND plan_siguiente_desde <= hoy;
  GET DIAGNOSTICS total = ROW_COUNT;
  PERFORM set_config('app.rol', 'worker', true);
  RETURN total;
END $$;
REVOKE ALL ON FUNCTION aplicar_planes(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aplicar_planes(date) TO app_rt;

-- Sin Alquileres no se emiten cargos ni avisos. Al volver, se emite lo que faltó.
DO $$
DECLARE antes text; despues text;
BEGIN
  FOR antes, despues IN
    SELECT d, replace(d, 'status = ''vigente'' AND ', 'status = ''vigente'' AND EXISTS (SELECT FROM public.tenants i WHERE i.id = ' || fila || ' AND ''alquileres'' = ANY(i.funciones_activas)) AND ')
    FROM (VALUES (pg_get_functiondef('rental_period_charges(date)'::regprocedure), 'rental_contracts.tenant_id'), (pg_get_functiondef('rental_adjustments_due(date)'::regprocedure), 'c.tenant_id')) f(d, fila)
  LOOP
    IF antes = despues THEN RAISE EXCEPTION 'No se pudo limitar la emisión de cargos'; END IF;
    EXECUTE despues;
  END LOOP;
END $$;

-- Lo que ve la inmobiliaria para comparar y pedir un cambio.
CREATE FUNCTION planes_ofrecidos() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'nombre', p.nombre, 'descripcion', p.descripcion, 'moneda', p.moneda, 'precio_mensual', p.precio_mensual, 'precio_anual', p.precio_anual,
      'limites', p.limites, 'funciones', to_jsonb(funciones_de(p.funciones, '{}')), 'recomendado', p.recomendado, 'actual', p.id = t.plan_id) ORDER BY p.orden, p.created_at), '[]')
  FROM planes p, tenants t
  WHERE t.id = ctx_tenant_id() AND ctx_rol() = 'admin' AND p.archivado_at IS NULL AND (p.precio_mensual IS NOT NULL OR p.precio_anual IS NOT NULL OR p.id = t.plan_id)
$$;
REVOKE ALL ON FUNCTION planes_ofrecidos() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION planes_ofrecidos() TO app_rt;

CREATE TABLE pedidos_plan (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES planes(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resuelto_at timestamptz,
  aprobado boolean,
  CHECK ((resuelto_at IS NULL) = (aprobado IS NULL))
);
CREATE UNIQUE INDEX pedidos_plan_pendiente ON pedidos_plan(tenant_id) WHERE resuelto_at IS NULL;
ALTER TABLE pedidos_plan ENABLE ROW LEVEL SECURITY;
CREATE POLICY pedidos_plan_ver ON pedidos_plan FOR SELECT USING (is_super_admin() OR (ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id()));
CREATE POLICY pedidos_plan_crear ON pedidos_plan FOR INSERT WITH CHECK (ctx_rol() = 'admin' AND tenant_id = ctx_tenant_id() AND user_id = ctx_user_id() AND resuelto_at IS NULL);
CREATE POLICY pedidos_plan_resolver ON pedidos_plan FOR UPDATE USING (is_super_admin()) WITH CHECK (is_super_admin());
GRANT SELECT, INSERT, UPDATE ON pedidos_plan TO app_rt;

CREATE FUNCTION pedido_plan_aviso() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE plan text := (SELECT nombre FROM planes WHERE id = NEW.plan_id);
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO notifications(user_id, title, body, href)
    SELECT u.id, 'Pedido de cambio de plan', t.nombre || ' quiere pasar a ' || plan || '.', '/inmobiliarias/' || t.id || '?seccion=suscripcion'
    FROM users u CROSS JOIN tenants t WHERE t.id = NEW.tenant_id AND u.rol = 'super_admin' AND u.estado = 'activo' AND u.deleted_at IS NULL;
  ELSE
    INSERT INTO notifications(tenant_id, user_id, title, body, href)
    SELECT NEW.tenant_id, u.id, CASE WHEN NEW.aprobado THEN 'Cambio de plan aprobado' ELSE 'Cambio de plan sin aprobar' END,
      CASE WHEN NEW.aprobado THEN 'Aprobamos tu pase a ' || plan || '.' ELSE 'No pudimos hacer el pase a ' || plan || '. Escribinos si tenés dudas.' END, '/cuenta'
    FROM users u WHERE u.id = NEW.user_id AND u.estado = 'activo' AND u.deleted_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER pedido_plan_alta AFTER INSERT ON pedidos_plan FOR EACH ROW EXECUTE FUNCTION pedido_plan_aviso();
CREATE TRIGGER pedido_plan_resuelto AFTER UPDATE OF resuelto_at ON pedidos_plan FOR EACH ROW WHEN (OLD.resuelto_at IS NULL AND NEW.resuelto_at IS NOT NULL) EXECUTE FUNCTION pedido_plan_aviso();

CREATE OR REPLACE FUNCTION cuenta_propia() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT jsonb_build_object('estado', t.estado, 'ciclo', t.ciclo, 'prueba_hasta', t.prueba_hasta,
    'plan', CASE WHEN p.id IS NOT NULL THEN jsonb_build_object('nombre', p.nombre, 'moneda', p.moneda,
      'precio', CASE t.ciclo WHEN 'anual' THEN p.precio_anual ELSE p.precio_mensual END) END,
    'plan_siguiente', CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('nombre', s.nombre, 'desde', t.plan_siguiente_desde) END,
    'limites', coalesce(p.limites, '{}') || t.limites, 'uso', uso_de(t.id))
  FROM tenants t LEFT JOIN planes p ON p.id = t.plan_id LEFT JOIN planes s ON s.id = t.plan_siguiente_id
  WHERE t.id = ctx_tenant_id() AND ctx_rol() = 'admin'
$$;

COMMIT;
