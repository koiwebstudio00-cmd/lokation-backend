-- Novedades y validación final del envío deben ver la misma ubicación que la ficha.
CREATE OR REPLACE VIEW martina_coincidencias WITH (security_invoker=true) AS
SELECT b.id AS busqueda_id,b.tenant_id,b.lead_id,b.conversation_id,p.id AS propiedad_id,CASE WHEN policy='exacta' THEN p.titulo ELSE initcap(replace(p.tipo::text,'_',' ')) END AS titulo,
  CASE WHEN policy='exacta' THEN p.slug ELSE 'ref-'||p.web_ref END AS slug,
  CASE WHEN policy<>'oculta' THEN p.zona END AS zona,
  CASE WHEN policy<>'oculta' THEN p.ciudad END AS ciudad,
  precio.importe,precio.divisa::text AS moneda, ARRAY(SELECT pref FROM jsonb_array_elements_text(b.criterios->'preferencias') pref
    WHERE EXISTS(SELECT FROM unnest(p.comodidades || p.ambientes_lista || p.servicios) a WHERE martina_normalizar(a)=martina_normalizar(pref))) AS afinidades
FROM martina_busquedas b JOIN leads l ON l.id=b.lead_id AND l.tenant_id=b.tenant_id
JOIN properties p ON p.tenant_id=b.tenant_id
JOIN tenants t ON t.id=b.tenant_id
CROSS JOIN LATERAL (SELECT coalesce(p.web_location,t.web_privacy) AS policy) visibility
CROSS JOIN LATERAL (SELECT
  CASE WHEN p.operacion='ambos' AND b.criterios->>'operacion'='alquilar' THEN p.precio_alquiler ELSE p.precio END AS importe,
  CASE WHEN p.operacion='ambos' AND b.criterios->>'operacion'='alquilar' THEN p.moneda_alquiler ELSE p.moneda END AS divisa) precio
WHERE b.activa AND (policy<>'oculta' OR NOT (b.criterios ?| ARRAY['ciudad','zonas'])) AND l.estado NOT IN ('ganada','perdida') AND p.estado='disponible' AND NOT p.administration_only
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
