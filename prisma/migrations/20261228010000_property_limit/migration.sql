-- Límite de propiedades por inmobiliaria. Arranca en 80 para todas y se cambia
-- por inmobiliaria según el plan. Cuenta todo el inventario cargado, también
-- borradores, privadas y las que administra Alquileres.
ALTER TABLE tenants ADD COLUMN property_limit integer NOT NULL DEFAULT 80
  CHECK (property_limit >= 0);

-- SECURITY DEFINER: el vendedor no ve el inventario administrativo ajeno, así
-- que contar con sus permisos daría de menos. Solo devuelve dos números de la
-- inmobiliaria del contexto.
CREATE FUNCTION property_quota() RETURNS TABLE(usadas integer, limite integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT (SELECT count(*)::integer FROM public.properties p WHERE p.tenant_id=t.id), t.property_limit
  FROM public.tenants t
  WHERE t.id=public.ctx_tenant_id() AND public.ctx_rol() IN ('admin','agente','community');
$$;
REVOKE ALL ON FUNCTION property_quota() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION property_quota() TO app_rt;
