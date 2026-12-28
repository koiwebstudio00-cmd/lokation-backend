-- Contratos en PDF que se leen con IA y se revisan antes de cargarlos.
CREATE TABLE rental_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  created_by_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  size integer NOT NULL CHECK (size > 0),
  sha256 text NOT NULL CHECK (length(sha256) = 64),
  -- Nulo cuando se descarta: el archivo se borra y queda quién y cuándo.
  storage_key text UNIQUE,
  status text NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente','leyendo','listo','sin_leer','cargado','descartado')),
  attempts smallint NOT NULL DEFAULT 0,
  -- Mientras se lee, hasta cuándo se espera. En un reintento, desde cuándo.
  lease_until timestamptz,
  reading jsonb CHECK (jsonb_typeof(reading) = 'object'),
  problem text CHECK (length(problem) <= 300),
  contract_id uuid REFERENCES rental_contracts(id) ON DELETE SET NULL,
  closed_by_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'descartado' OR storage_key IS NOT NULL)
);
-- El mismo PDF no se carga dos veces. Descartarlo permite subirlo de nuevo.
CREATE UNIQUE INDEX rental_imports_file ON rental_imports (tenant_id, sha256) WHERE status <> 'descartado';
CREATE INDEX rental_imports_queue ON rental_imports (created_at) WHERE status IN ('pendiente','leyendo');
CREATE INDEX rental_imports_list ON rental_imports (tenant_id, created_at DESC);
ALTER TABLE rental_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_imports FORCE ROW LEVEL SECURITY;
REVOKE ALL ON rental_imports FROM PUBLIC, app_rt;
GRANT SELECT, INSERT ON rental_imports TO app_rt;
GRANT UPDATE (status, attempts, lease_until, reading, problem, storage_key, closed_by_id, updated_at) ON rental_imports TO app_rt;
-- El administrador ve todos; el vendedor, los que subió. La lectura corre como tarea del sistema.
CREATE POLICY rental_imports_read ON rental_imports FOR SELECT USING (ctx_rol() = 'worker' OR (tenant_id = ctx_tenant_id()
  AND (ctx_rol() = 'admin' OR (ctx_rol() = 'agente' AND created_by_id = ctx_user_id()))));
CREATE POLICY rental_imports_create ON rental_imports FOR INSERT WITH CHECK (tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin','agente')
  AND created_by_id = ctx_user_id() AND status = 'pendiente' AND contract_id IS NULL);
CREATE POLICY rental_imports_edit ON rental_imports FOR UPDATE USING (ctx_rol() = 'worker' OR (tenant_id = ctx_tenant_id()
  AND (ctx_rol() = 'admin' OR (ctx_rol() = 'agente' AND created_by_id = ctx_user_id()))));

-- Cierra la importación con el contrato creado: el PDF pasa a sus documentos, solo
-- para la inmobiliaria, y se borra la lectura.
CREATE FUNCTION rental_import_finish(import_id uuid, cid uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i public.rental_imports;
BEGIN
  IF NOT public.rental_can_manage(cid) THEN RAISE EXCEPTION 'Contrato no disponible' USING ERRCODE = '42501'; END IF;
  SELECT * INTO i FROM public.rental_imports WHERE id = import_id AND tenant_id = public.ctx_tenant_id()
    AND (public.ctx_rol() = 'admin' OR created_by_id = public.ctx_user_id()) FOR UPDATE;
  IF NOT FOUND OR i.status IN ('cargado','descartado') THEN RETURN false; END IF;
  INSERT INTO public.rental_documents(tenant_id, contract_id, uploaded_by_id, title, kind, visibility, storage_key, mime_type, original_name, size, access_mode)
  VALUES (i.tenant_id, cid, public.ctx_user_id(), 'Contrato de alquiler', 'contrato', 'interna', i.storage_key, 'application/pdf', i.name, i.size, 'admin');
  UPDATE public.rental_imports SET status = 'cargado', contract_id = cid, reading = NULL, problem = NULL, lease_until = NULL,
    closed_by_id = public.ctx_user_id(), updated_at = now() WHERE id = i.id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION rental_import_finish(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rental_import_finish(uuid, uuid) TO app_rt;

-- ── Consumo y límite del plan ─────────────────────────────────────────
ALTER TABLE consumo_mensual DROP CONSTRAINT consumo_mensual_concepto_check;
ALTER TABLE consumo_mensual ADD CONSTRAINT consumo_mensual_concepto_check
  CHECK (concepto IN ('mensaje','seguimiento','respuesta','adjunto','prueba','contrato'));
UPDATE planes SET limites = '{"contratos_ia":50}'::jsonb || limites WHERE nombre = 'Inicial';

CREATE OR REPLACE FUNCTION consumo_ia(que text, que_modelo text, entrada bigint, salida bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF ctx_tenant_id() IS NULL OR ctx_rol() NOT IN ('worker','admin') OR que NOT IN ('respuesta','adjunto','prueba','contrato') THEN
    RAISE EXCEPTION 'Consumo no autorizado.' USING ERRCODE='42501';
  END IF;
  INSERT INTO consumo_mensual AS c (tenant_id,mes,concepto,modelo,cantidad,tokens_entrada,tokens_salida)
  VALUES (ctx_tenant_id(), mes_de(now()), que, left(que_modelo,120), 1, greatest(entrada,0), greatest(salida,0))
  ON CONFLICT (tenant_id,mes,concepto,modelo) DO UPDATE SET cantidad=c.cantidad+1,
    tokens_entrada=c.tokens_entrada+excluded.tokens_entrada, tokens_salida=c.tokens_salida+excluded.tokens_salida;
END $$;

CREATE OR REPLACE FUNCTION cupo_restante(clave text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT limite_de(ctx_tenant_id(),clave) - coalesce((SELECT sum(cantidad)::integer FROM consumo_mensual
    WHERE tenant_id=ctx_tenant_id() AND mes=mes_de(now())
      AND concepto=CASE clave WHEN 'mensajes_ia' THEN 'mensaje' WHEN 'seguimientos' THEN 'seguimiento' WHEN 'contratos_ia' THEN 'contrato' END),0)
$$;

CREATE OR REPLACE FUNCTION plataforma_metricas(inmobiliaria uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  WITH mes AS (SELECT mes_de(now())::timestamp AT TIME ZONE 'America/Argentina/Tucuman' AS desde)
  SELECT jsonb_build_object(
    'uso', jsonb_build_object(
      'propiedades', (SELECT count(*) FROM properties WHERE tenant_id=inmobiliaria),
      'usuarios', (SELECT count(*) FROM users WHERE tenant_id=inmobiliaria AND estado='activo' AND deleted_at IS NULL),
      'canales', (SELECT count(*) FROM channel_accounts WHERE tenant_id=inmobiliaria AND estado='activa' AND canal IN ('whatsapp','instagram')),
      'mensajes_ia', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='mensaje'),
      'seguimientos', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='seguimiento'),
      'contratos_ia', (SELECT coalesce(sum(cantidad),0) FROM consumo_mensual WHERE tenant_id=inmobiliaria AND mes=mes_de(now()) AND concepto='contrato')),
    'propiedades', (SELECT coalesce(jsonb_object_agg(estado,n),'{}') FROM
      (SELECT estado::text,count(*) AS n FROM properties WHERE tenant_id=inmobiliaria GROUP BY 1) x),
    'consultas', (SELECT coalesce(jsonb_object_agg(estado,n),'{}') FROM
      (SELECT estado::text,count(*) AS n FROM leads WHERE tenant_id=inmobiliaria GROUP BY 1) x),
    'consultas_mes', (SELECT coalesce(jsonb_object_agg(canal,n),'{}') FROM
      (SELECT canal::text,count(*) AS n FROM leads,mes WHERE tenant_id=inmobiliaria AND created_at>=desde GROUP BY 1) x),
    'chats_mes', (SELECT count(DISTINCT conversation_id) FROM conversation_messages,mes
      WHERE tenant_id=inmobiliaria AND rol='agente_ia' AND created_at>=desde),
    'derivaciones_mes', (SELECT coalesce(jsonb_object_agg(motivo,n),'{}') FROM
      (SELECT motivo,count(*) AS n FROM handoffs,mes WHERE tenant_id=inmobiliaria AND asignado_at>=desde GROUP BY 1) x),
    'pedidos_mes', (SELECT count(*) FROM martina_pedidos,mes WHERE tenant_id=inmobiliaria AND created_at>=desde),
    'contratos_vigentes', (SELECT count(*) FROM rental_contracts WHERE tenant_id=inmobiliaria AND status='vigente' AND deleted_at IS NULL),
    'tareas_abiertas', (SELECT count(*) FROM team_tasks WHERE tenant_id=inmobiliaria AND status IN ('pendiente','en_curso')),
    'ultimo_ingreso', (SELECT max(r.created_at) FROM refresh_tokens r JOIN users u ON u.id=r.user_id WHERE u.tenant_id=inmobiliaria),
    'meses', (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.mes,m.concepto,m.modelo),'[]') FROM (
      SELECT to_char(mes,'YYYY-MM') AS mes,concepto,modelo,cantidad,tokens_entrada,tokens_salida FROM consumo_mensual
        WHERE tenant_id=inmobiliaria AND mes>mes_de(now())-interval '12 months'
      UNION ALL SELECT to_char(mes_de(created_at),'YYYY-MM'),'descripcion',model,count(*)::integer,
        coalesce(sum(input_tokens),0),coalesce(sum(output_tokens),0) FROM property_copy_usage
        WHERE tenant_id=inmobiliaria AND mes_de(created_at)>mes_de(now())-interval '12 months' GROUP BY 1,3) m))
  WHERE is_super_admin()
$$;
