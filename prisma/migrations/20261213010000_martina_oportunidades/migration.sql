-- Una operación nueva conserva su propio vendedor, etapas y cierre. El motor
-- puede recuperar criterios anteriores de la misma identidad de canal.
ALTER TABLE leads ADD COLUMN ficha_anterior jsonb NOT NULL DEFAULT '{}';
CREATE INDEX conversaciones_contacto_martina ON conversations(tenant_id,channel_account_id,canal_ref,created_at DESC)
  WHERE channel_account_id IS NOT NULL;
CREATE POLICY compartida_autor_panel ON lead_propiedades_compartidas FOR INSERT WITH CHECK (
  tenant_id=ctx_tenant_id() AND ctx_rol()='worker' AND EXISTS (
    SELECT FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
    WHERE m.id=mensaje_id AND m.tenant_id=ctx_tenant_id() AND m.rol='vendedor'
    AND m.autor_panel_id IS NOT NULL AND m.estado_envio='aceptado' AND c.lead_id=lead_propiedades_compartidas.lead_id)
);

CREATE TABLE martina_busquedas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, lead_id uuid NOT NULL,
  conversation_id uuid NOT NULL REFERENCES conversations ON DELETE CASCADE, nombre text NOT NULL,
  principal boolean NOT NULL DEFAULT false, activa boolean NOT NULL DEFAULT true, criterios jsonb NOT NULL,
  siguiente_paso text, fecha_paso date, creada_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), FOREIGN KEY(lead_id,tenant_id) REFERENCES leads(id,tenant_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX martina_busqueda_principal ON martina_busquedas(lead_id) WHERE principal;
CREATE INDEX martina_busquedas_activas ON martina_busquedas(tenant_id,lead_id) WHERE activa;
CREATE TABLE martina_oportunidades (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, busqueda_id uuid NOT NULL,
  conversation_id uuid NOT NULL REFERENCES conversations ON DELETE CASCADE, propiedad_id uuid NOT NULL,
  detectada_at timestamptz NOT NULL DEFAULT now(), descartada_at timestamptz,
  UNIQUE(busqueda_id,propiedad_id),
  FOREIGN KEY(busqueda_id,tenant_id) REFERENCES martina_busquedas(id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY(propiedad_id,tenant_id) REFERENCES properties(id,tenant_id) ON DELETE CASCADE
);
CREATE TABLE martina_revisiones (
  tenant_id uuid REFERENCES tenants ON DELETE CASCADE, clase text CHECK (clase IN ('busqueda','propiedad')),
  recurso uuid NOT NULL, pendiente_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,clase,recurso)
);
CREATE INDEX martina_revisiones_pendientes ON martina_revisiones(pendiente_at);
ALTER TABLE martina_busquedas ENABLE ROW LEVEL SECURITY;
ALTER TABLE martina_oportunidades ENABLE ROW LEVEL SECURITY;
ALTER TABLE martina_revisiones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON martina_busquedas,martina_oportunidades,martina_revisiones FROM PUBLIC,app_rt;
GRANT SELECT,INSERT,UPDATE ON martina_busquedas TO app_rt;
GRANT SELECT,INSERT,UPDATE(descartada_at) ON martina_oportunidades TO app_rt;
GRANT SELECT,DELETE ON martina_revisiones TO app_rt;
CREATE POLICY busquedas_acceso ON martina_busquedas USING (tenant_id=ctx_tenant_id() AND
  (ctx_rol() IN ('agent','admin') OR (ctx_rol()='agente' AND EXISTS (SELECT FROM leads l WHERE l.id=lead_id AND l.assigned_to=ctx_user_id()))))
  WITH CHECK (tenant_id=ctx_tenant_id() AND EXISTS (SELECT FROM conversations c WHERE c.id=conversation_id AND c.lead_id=martina_busquedas.lead_id)
    AND (ctx_rol() IN ('agent','admin') OR (ctx_rol()='agente' AND EXISTS (SELECT FROM leads l WHERE l.id=lead_id AND l.assigned_to=ctx_user_id()))));
CREATE POLICY oportunidad_lectura ON martina_oportunidades FOR SELECT USING (tenant_id=ctx_tenant_id() AND EXISTS (SELECT FROM martina_busquedas b WHERE b.id=busqueda_id));
CREATE POLICY oportunidad_creacion ON martina_oportunidades FOR INSERT WITH CHECK (tenant_id=ctx_tenant_id() AND ctx_rol()='agent'
  AND EXISTS (SELECT FROM martina_busquedas b WHERE b.id=busqueda_id AND b.conversation_id=martina_oportunidades.conversation_id));
CREATE POLICY oportunidad_editar ON martina_oportunidades FOR UPDATE USING (tenant_id=ctx_tenant_id() AND ctx_rol() IN ('admin','agente') AND EXISTS (SELECT FROM martina_busquedas b WHERE b.id=busqueda_id));
CREATE POLICY revisar_martina ON martina_revisiones FOR SELECT USING (ctx_rol()='worker' OR (tenant_id=ctx_tenant_id() AND is_agent_ctx()));
CREATE POLICY borrar_revision_martina ON martina_revisiones FOR DELETE USING (tenant_id=ctx_tenant_id() AND is_agent_ctx());

CREATE FUNCTION martina_encolar_revision() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  INSERT INTO public.martina_revisiones(tenant_id,clase,recurso) VALUES(NEW.tenant_id,TG_ARGV[0],NEW.id)
  ON CONFLICT(tenant_id,clase,recurso) DO UPDATE SET pendiente_at=EXCLUDED.pendiente_at;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION martina_encolar_revision() FROM PUBLIC;
CREATE TRIGGER martina_inventario AFTER INSERT OR UPDATE OF operacion,tipo,estado,administration_only,precio,moneda,precio_alquiler,moneda_alquiler,ciudad,zona,dormitorios,comodidades,ambientes_lista,servicios ON properties
  FOR EACH ROW EXECUTE FUNCTION martina_encolar_revision('propiedad');
CREATE TRIGGER martina_criterios AFTER INSERT OR UPDATE OF criterios,activa ON martina_busquedas
  FOR EACH ROW EXECUTE FUNCTION martina_encolar_revision('busqueda');
CREATE TRIGGER bandeja_oportunidad AFTER INSERT OR UPDATE ON martina_oportunidades
  FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();
CREATE TRIGGER bandeja_busqueda AFTER INSERT OR UPDATE ON martina_busquedas
  FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();

CREATE FUNCTION martina_normalizar(v text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
 SELECT trim(regexp_replace(translate(lower(coalesce(v,'')),'áéíóúüñ','aeiouun'),'[^a-z0-9]+',' ','g'))
$$;
-- La misma consulta se usa al detectar y al entregar la lista al panel.
CREATE VIEW martina_coincidencias WITH (security_invoker=true) AS
SELECT b.id AS busqueda_id,b.tenant_id,b.lead_id,b.conversation_id,p.id AS propiedad_id,p.titulo,p.slug,p.zona,p.ciudad,
  precio.importe,precio.divisa::text AS moneda, ARRAY(SELECT pref FROM jsonb_array_elements_text(b.criterios->'preferencias') pref
    WHERE EXISTS(SELECT FROM unnest(p.comodidades || p.ambientes_lista || p.servicios) a WHERE martina_normalizar(a)=martina_normalizar(pref))) AS afinidades
FROM martina_busquedas b JOIN leads l ON l.id=b.lead_id AND l.tenant_id=b.tenant_id
JOIN properties p ON p.tenant_id=b.tenant_id
CROSS JOIN LATERAL (SELECT
  CASE WHEN p.operacion='ambos' AND b.criterios->>'operacion'='alquilar' THEN p.precio_alquiler ELSE p.precio END AS importe,
  CASE WHEN p.operacion='ambos' AND b.criterios->>'operacion'='alquilar' THEN p.moneda_alquiler ELSE p.moneda END AS divisa) precio
WHERE b.activa AND l.estado NOT IN ('ganada','perdida') AND p.estado='disponible' AND NOT p.administration_only
AND b.criterios->>'operacion' IN ('comprar','alquilar')
AND (p.operacion='ambos' OR p.operacion::text=CASE b.criterios->>'operacion' WHEN 'comprar' THEN 'venta' ELSE 'alquiler' END)
AND (NOT (b.criterios ?| ARRAY['presupuesto_min','presupuesto_max']) OR b.criterios->>'moneda' IN ('USD','ARS'))
AND (NOT (b.criterios ? 'moneda') OR precio.divisa::text=b.criterios->>'moneda')
AND (NOT (b.criterios ? 'presupuesto_max') OR (b.criterios ? 'moneda' AND precio.importe BETWEEN 0.01 AND (b.criterios->>'presupuesto_max')::numeric))
AND (NOT (b.criterios ? 'presupuesto_min') OR (b.criterios ? 'moneda' AND precio.importe >= (b.criterios->>'presupuesto_min')::numeric))
AND (NOT (b.criterios ? 'dormitorios_min') OR p.dormitorios >= (b.criterios->>'dormitorios_min')::int)
AND (NOT (b.criterios ? 'ciudad') OR martina_normalizar(p.ciudad)=martina_normalizar(b.criterios->>'ciudad'))
AND (NOT (b.criterios ? 'zonas') OR EXISTS (SELECT FROM jsonb_array_elements_text(b.criterios->'zonas') z WHERE martina_normalizar(z)=martina_normalizar(p.zona)))
AND (NOT (b.criterios ? 'tipo_propiedad') OR (b.criterios->'tipo_propiedad') ? p.tipo::text OR (p.tipo='departamento' AND p.dormitorios=0 AND (b.criterios->'tipo_propiedad') ? 'monoambiente'))
AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(b.criterios->'requisitos') r WHERE NOT EXISTS
  (SELECT FROM unnest(p.comodidades || p.ambientes_lista || p.servicios) a WHERE martina_normalizar(a)=martina_normalizar(r)))
AND NOT EXISTS (SELECT FROM lead_propiedades_compartidas s WHERE s.tenant_id=b.tenant_id AND s.lead_id=b.lead_id AND s.propiedad_id=p.id)
AND (SELECT r.tipo FROM lead_propiedad_reacciones r WHERE r.lead_id=l.id AND r.propiedad_id=p.id
  AND r.tipo IN ('descarte','reconsideracion') ORDER BY r.mensaje_id DESC LIMIT 1) IS DISTINCT FROM 'descarte';
GRANT SELECT ON martina_coincidencias TO app_rt;

-- Consentimiento a novedades por el mismo hilo. Una nueva operación empieza sin alta.
ALTER TABLE conversations ADD COLUMN permiso_novedades boolean NOT NULL DEFAULT false,
  ADD COLUMN permiso_mensaje_id bigint;
CREATE FUNCTION martina_permiso_entrante() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE texto text := public.martina_normalizar(NEW.contenido);
BEGIN
  IF NEW.rol='lead' AND NEW.provider_message_id IS NOT NULL AND texto IN ('avisarme','baja','stop','cancelar avisos') THEN
    UPDATE public.conversations SET permiso_novedades=(texto='avisarme'), permiso_mensaje_id=NEW.id
    WHERE id=NEW.conversation_id AND tenant_id=NEW.tenant_id AND (permiso_mensaje_id IS NULL OR permiso_mensaje_id<NEW.id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION martina_permiso_entrante() FROM PUBLIC;
CREATE TRIGGER martina_permiso AFTER INSERT ON conversation_messages FOR EACH ROW EXECUTE FUNCTION martina_permiso_entrante();

-- Solo el despachador consulta una oferta específica. Los locks duran hasta
-- guardar la aceptación del proveedor, igual que en el despacho convencional.
CREATE FUNCTION martina_validar_envio(oid uuid,cid uuid)
RETURNS TABLE(titulo text,slug text,libre boolean,plantilla text,idioma text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE tid uuid := public.ctx_tenant_id();
BEGIN
  IF public.ctx_rol()<>'worker' OR tid IS NULL THEN RETURN; END IF;
  PERFORM 1 FROM public.martina_oportunidades o JOIN public.martina_busquedas b ON b.id=o.busqueda_id
    JOIN public.properties p ON p.id=o.propiedad_id WHERE o.id=oid AND o.conversation_id=cid AND o.tenant_id=tid FOR SHARE OF b,p,o;
  RETURN QUERY SELECT m.titulo,m.slug,
    (c.canal='web' OR c.ultimo_mensaje_lead_at > now()-interval '24 hours'),CASE WHEN c.canal='whatsapp' THEN t.agent_config->>'plantilla_novedades' END,CASE WHEN c.canal='whatsapp' THEN t.agent_config->>'idioma_plantilla' END
    FROM public.martina_coincidencias m JOIN public.martina_oportunidades o USING(busqueda_id,propiedad_id,conversation_id,tenant_id)
    JOIN public.conversations c ON c.id=m.conversation_id JOIN public.tenants t ON t.id=m.tenant_id
    WHERE o.id=oid AND o.tenant_id=tid AND c.id=cid AND o.descartada_at IS NULL AND c.permiso_novedades AND t.estado='activo';
END $$;
REVOKE ALL ON FUNCTION martina_validar_envio(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION martina_validar_envio(uuid,uuid) TO app_rt;
-- El motor necesita conocer solo la existencia de su intento de novedad.
CREATE VIEW martina_intentos_novedad WITH (security_barrier=true) AS
SELECT o.id AS oportunidad_id FROM martina_oportunidades o JOIN outbound_message_attempts a
  ON a.tenant_id=o.tenant_id AND a.operation_key='novedad:'||o.id::text
WHERE o.tenant_id=ctx_tenant_id() AND ctx_rol()='agent';
GRANT SELECT ON martina_intentos_novedad TO app_rt;

-- Incorporar fichas abiertas anteriores a la migración.
INSERT INTO martina_busquedas(tenant_id,lead_id,conversation_id,nombre,principal,criterios)
SELECT l.tenant_id,l.id,c.id,'Búsqueda de la ficha',true,campos.criterios FROM leads l
JOIN LATERAL (SELECT id FROM conversations WHERE lead_id=l.id AND channel_account_id IS NOT NULL AND estado<>'cerrada'
  ORDER BY created_at DESC,id LIMIT 1) c ON true
JOIN LATERAL (SELECT jsonb_strip_nulls(jsonb_object_agg(campo,valor)) AS criterios FROM (
  SELECT DISTINCT ON(campo) campo,valor FROM lead_ficha_cambios f WHERE f.lead_id=l.id AND
    campo IN ('operacion','moneda','ciudad','zonas','tipo_propiedad','requisitos','preferencias','dormitorios_min','presupuesto_max','presupuesto_min')
  ORDER BY campo,mensaje_id DESC) f) campos ON campos.criterios->>'operacion' IN ('comprar','alquilar')
WHERE l.estado NOT IN ('ganada','perdida');
