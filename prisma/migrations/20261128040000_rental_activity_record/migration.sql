-- Registro manual de operaciones del módulo que no pasan por una tabla con
-- trigger (por ejemplo, republicar la propiedad). La app no tiene INSERT sobre
-- rental_activity: escribe solo por esta función, que valida el acceso al
-- contrato o inmueble con las mismas reglas que el resto del módulo.
BEGIN;
CREATE FUNCTION rental_activity_record(cid uuid, pid uuid, act text, summ text, why text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE tid uuid := public.ctx_tenant_id(); a record; prop uuid := pid;
BEGIN
  IF tid IS NULL OR public.ctx_rol() NOT IN ('admin', 'agente') THEN
    RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501';
  END IF;
  IF cid IS NOT NULL THEN
    SELECT property_id INTO prop FROM public.rental_contracts WHERE id = cid AND tenant_id = tid;
    IF NOT FOUND THEN RAISE EXCEPTION 'Contrato no disponible' USING ERRCODE = '42501'; END IF;
  END IF;
  IF prop IS NULL OR NOT EXISTS (SELECT FROM public.properties WHERE id = prop AND tenant_id = tid
      AND (public.ctx_rol() = 'admin' OR user_id = public.ctx_user_id())) THEN
    RAISE EXCEPTION 'Inmueble no disponible' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO a FROM public.rental_activity_actor(tid);
  INSERT INTO public.rental_activity (tenant_id, actor_type, actor_id, actor_name, action, entity_type, entity_id,
    contract_id, property_id, summary, reason)
  VALUES (tid, a.kind, a.actor, a.label, act, 'properties', prop::text, cid, prop, summ, why);
END $$;
REVOKE ALL ON FUNCTION rental_activity_record(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_activity_record(uuid, uuid, text, text, text) TO app_rt;
COMMIT;
