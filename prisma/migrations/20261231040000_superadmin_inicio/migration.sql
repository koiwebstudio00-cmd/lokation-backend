-- Lo que la plataforma ve al entrar: qué le falta a cada cliente para arrancar y
-- quién se quedó sin cupo. Solo sí o no, sin datos de la inmobiliaria.
CREATE FUNCTION puesta_en_marcha() RETURNS TABLE(tenant_id uuid, pasos jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT t.id, jsonb_build_object(
      'ingreso', EXISTS (SELECT FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE u.tenant_id = t.id),
      'datos', nullif(perfil->>'logo_url', '') IS NOT NULL AND nullif(perfil->>'telefono', '') IS NOT NULL,
      'propiedades', EXISTS (SELECT FROM properties p WHERE p.tenant_id = t.id),
      'whatsapp', EXISTS (SELECT FROM channel_accounts c WHERE c.tenant_id = t.id AND c.canal = 'whatsapp' AND c.estado = 'activa'))
    -- Lo que su plan no incluye no se le pide.
    || CASE WHEN 'plantillas' = ANY(t.funciones_activas) THEN jsonb_build_object('plantilla', EXISTS (SELECT FROM whatsapp_templates w WHERE w.tenant_id = t.id AND w.status = 'APPROVED' AND w.deleted_at IS NULL)) ELSE '{}' END
    || CASE WHEN 'web' = ANY(t.funciones_activas) THEN jsonb_build_object('web', t.site_published) ELSE '{}' END
    || CASE WHEN t.martina_habilitada THEN jsonb_build_object('martina', t.agente_activo) ELSE '{}' END
  FROM tenants t
  CROSS JOIN LATERAL (SELECT CASE jsonb_typeof(t.config_sitio) WHEN 'object' THEN t.config_sitio ELSE '{}' END || jsonb_build_object('logo_url', t.logo_url)
    || coalesce((SELECT config FROM site_revisions v WHERE v.tenant_id = t.id ORDER BY version DESC LIMIT 1), '{}') AS perfil) x
  WHERE is_super_admin() AND t.estado = 'activo'
$$;
REVOKE ALL ON FUNCTION puesta_en_marcha() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION puesta_en_marcha() TO app_rt;

-- Solo lo que se renueva cada mes: tener el lugar completo de usuarios o propiedades es normal.
CREATE FUNCTION cupos_completos() RETURNS TABLE(tenant_id uuid, clave text, limite integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT t.id, k.clave, limite_de(t.id, k.clave) FROM tenants t CROSS JOIN LATERAL uso_de(t.id) uso CROSS JOIN unnest(ARRAY['mensajes_ia', 'seguimientos', 'contratos_ia']) k(clave)
  WHERE is_super_admin() AND t.estado = 'activo' AND limite_de(t.id, k.clave) > 0 AND (uso->>k.clave)::integer >= limite_de(t.id, k.clave)
$$;
REVOKE ALL ON FUNCTION cupos_completos() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cupos_completos() TO app_rt;
