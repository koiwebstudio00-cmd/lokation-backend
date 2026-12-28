-- Martina anota los pedidos de inquilinos y propietarios.
--
-- Cada pedido es una tarea del equipo. Si el teléfono corresponde a alguien con
-- contrato, también es una solicitud de Alquileres, y los dos estados se siguen.
-- El contexto 'agent' no recibe acceso a personas, contratos, solicitudes ni
-- tareas: solo puede usar estas funciones, siempre sobre un chat de su inmobiliaria.
BEGIN;

-- Teléfonos argentinos escritos de distintas formas (+54 9, 0, 15) quedan en
-- código de área y número. NULL si faltan dígitos para compararlos.
CREATE FUNCTION telefono_comparable(valor text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE d text := regexp_replace(coalesce(valor, ''), '\D', '', 'g');
BEGIN
  d := regexp_replace(d, '^00', '');
  IF d ~ '^54\d{10,13}$' THEN d := substr(d, 3); END IF;
  IF d ~ '^9\d{10}$' THEN d := substr(d, 2); END IF;
  d := regexp_replace(d, '^0', '');
  d := CASE WHEN d ~ '^1115\d{8}$' THEN '11' || substr(d, 5)
    WHEN d ~ '^\d{3}15\d{7}$' THEN substr(d, 1, 3) || substr(d, 6)
    WHEN d ~ '^\d{4}15\d{6}$' THEN substr(d, 1, 4) || substr(d, 7)
    ELSE d END;
  RETURN CASE WHEN length(d) >= 10 THEN d END;
END $$;

-- Contratos de quien escribe, reconocido por el número de WhatsApp que informa
-- el canal. Los borradores no cuentan.
CREATE FUNCTION martina_contactos_alquiler(chat uuid)
RETURNS TABLE(persona_id uuid, nombre text, rol text, contrato_id uuid, propiedad_id uuid,
  propiedad text, direccion text, estado text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH hilo AS (
    SELECT c.tenant_id, public.telefono_comparable(c.canal_ref) AS telefono FROM public.conversations c
    WHERE c.id = chat AND c.tenant_id = public.ctx_tenant_id() AND public.ctx_rol() IN ('agent', 'worker')
      AND c.canal = 'whatsapp' AND c.canal_ref ~ '^\+?\d{8,15}$'
  ), persona AS (
    SELECT p.id, p.nombre, p.tenant_id FROM hilo h JOIN public.rental_people p ON p.tenant_id = h.tenant_id
    WHERE p.deleted_at IS NULL AND (public.telefono_comparable(p.telefono) = h.telefono
      OR EXISTS (SELECT FROM public.fic_profiles f WHERE f.person_id = p.id AND f.tenant_id = p.tenant_id
        AND public.telefono_comparable(f.whatsapp) = h.telefono))
  )
  SELECT p.id, p.nombre, r.rol, c.id, c.property_id, i.titulo, i.direccion, c.status::text
  FROM persona p
  JOIN public.rental_contracts c ON c.tenant_id = p.tenant_id AND c.status <> 'borrador' AND c.deleted_at IS NULL
  JOIN public.properties i ON i.id = c.property_id AND i.tenant_id = c.tenant_id
  CROSS JOIN LATERAL (
    SELECT 'inquilino' AS rol WHERE c.tenant_person_id = p.id
    UNION ALL
    SELECT 'propietario' WHERE c.owner_person_id = p.id OR EXISTS (
      SELECT FROM public.rental_owner_shares s JOIN public.rental_ownership_versions v ON v.id = s.version_id
      WHERE s.person_id = p.id AND v.property_id = c.property_id AND v.tenant_id = c.tenant_id
        AND v.effective_date = (SELECT max(u.effective_date) FROM public.rental_ownership_versions u
          WHERE u.property_id = c.property_id AND u.tenant_id = c.tenant_id AND u.effective_date <= current_date))
  ) r
  ORDER BY (c.status = 'vigente') DESC, c.start_date DESC, c.id, r.rol LIMIT 20
$$;

CREATE TABLE martina_pedidos (
  task_id uuid NOT NULL,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  request_id uuid UNIQUE REFERENCES rental_requests(id) ON DELETE SET NULL,
  person_id uuid REFERENCES rental_people(id) ON DELETE SET NULL,
  contacto text NOT NULL CHECK (contacto IN ('inquilino', 'propietario', 'sin_verificar')),
  tipo text NOT NULL CHECK (tipo IN ('consulta', 'reclamo', 'reparacion', 'otro')),
  operacion text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, tenant_id),
  UNIQUE (tenant_id, operacion),
  FOREIGN KEY (task_id, tenant_id) REFERENCES team_tasks(id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX martina_pedidos_chat ON martina_pedidos (conversation_id, created_at DESC);
CREATE INDEX martina_pedidos_persona ON martina_pedidos (person_id);
ALTER TABLE martina_pedidos ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON martina_pedidos TO app_rt;
-- Se ve con la tarea: el admin todas y cada integrante las suyas.
CREATE POLICY pedido_de_tarea ON martina_pedidos FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin', 'agente', 'community')
  AND EXISTS (SELECT FROM team_tasks t WHERE t.id = task_id)
);

-- Lo ya anotado en el chat, para no repetirlo y poder decir en qué está.
CREATE FUNCTION martina_pedidos_del_chat(chat uuid)
RETURNS TABLE(operacion text, tipo text, titulo text, estado text, fecha timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT m.operacion, m.tipo, t.title, t.status, m.created_at
  FROM public.martina_pedidos m JOIN public.team_tasks t ON t.id = m.task_id
  WHERE m.conversation_id = chat AND m.tenant_id = public.ctx_tenant_id() AND public.ctx_rol() IN ('agent', 'worker')
  ORDER BY m.created_at DESC LIMIT 10
$$;

-- Un chat de alquileres no recibe los seguimientos pensados para quien busca propiedad.
CREATE FUNCTION martina_chat_de_alquiler(chat uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT FROM public.martina_pedidos_del_chat(chat))
    OR EXISTS (SELECT FROM public.martina_contactos_alquiler(chat))
$$;

CREATE FUNCTION martina_registrar_pedido(chat uuid, clave text, contrato uuid, clase text, prioridad text,
  titulo text, detalle text, texto_tarea text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  inmobiliaria uuid := public.ctx_tenant_id();
  persona uuid;
  propiedad uuid;
  vinculo text := 'sin_verificar';
  responsable uuid;
  solicitud uuid;
  tarea uuid := gen_random_uuid();
BEGIN
  IF public.ctx_rol() IS DISTINCT FROM 'agent' OR inmobiliaria IS NULL THEN
    RAISE EXCEPTION 'agent required' USING ERRCODE = '42501';
  END IF;
  -- Dos ejecuciones del mismo turno esperan acá; la segunda encuentra el pedido.
  PERFORM 1 FROM public.conversations WHERE id = chat AND tenant_id = inmobiliaria FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Chat no disponible' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT FROM public.martina_pedidos m WHERE m.tenant_id = inmobiliaria AND m.operacion = clave) THEN
    RETURN false;
  END IF;

  IF contrato IS NOT NULL THEN
    SELECT k.persona_id, k.propiedad_id, k.rol INTO persona, propiedad, vinculo
    FROM public.martina_contactos_alquiler(chat) k WHERE k.contrato_id = contrato LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Contrato no disponible' USING ERRCODE = '42501'; END IF;
    INSERT INTO public.rental_requests (tenant_id, property_id, contract_id, title, description, type, priority,
      requested_by_person_id, awaiting_team)
    VALUES (inmobiliaria, propiedad, contrato, titulo, detalle, clase, prioridad, persona, true)
    RETURNING id, assignee_user_id INTO solicitud, responsable;
    INSERT INTO public.rental_request_messages (tenant_id, request_id, body, internal, event)
    VALUES (inmobiliaria, solicitud, detalle, true, '{"section":"pedido","origen":"martina"}');
  END IF;

  SELECT u.id INTO responsable FROM public.users u
  WHERE u.tenant_id = inmobiliaria AND u.estado = 'activo' AND u.deleted_at IS NULL
    AND (u.id = responsable OR u.rol = 'admin')
  ORDER BY (u.id = responsable) DESC NULLS LAST, u.created_at, u.id LIMIT 1;
  IF responsable IS NULL THEN RAISE EXCEPTION 'Sin responsable activo' USING ERRCODE = '55000'; END IF;

  INSERT INTO public.team_tasks (id, tenant_id, created_by_id, assigned_to_id, title, description, priority)
  VALUES (tarea, inmobiliaria, responsable, responsable, titulo, texto_tarea, prioridad);
  INSERT INTO public.martina_pedidos (task_id, tenant_id, conversation_id, request_id, person_id, contacto, tipo, operacion)
  VALUES (tarea, inmobiliaria, chat, solicitud, persona, vinculo, clase, clave);
  INSERT INTO public.notifications (tenant_id, user_id, title, body, href)
  VALUES (inmobiliaria, responsable, CASE clase WHEN 'consulta' THEN 'Nueva consulta de alquiler'
      WHEN 'reclamo' THEN 'Nuevo reclamo' WHEN 'reparacion' THEN 'Nuevo pedido de reparación' ELSE 'Nuevo pedido de alquiler' END,
    'Martina lo anotó en tus tareas con prioridad ' || CASE prioridad WHEN 'normal' THEN 'media' ELSE prioridad END || '.',
    coalesce('/alquileres/solicitudes/' || solicitud, '/tareas'));
  RETURN true;
END $$;

-- ── La tarea y la solicitud son el mismo pedido ──
CREATE FUNCTION estado_de_tarea(solicitud text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE solicitud WHEN 'nueva' THEN 'pendiente' WHEN 'resuelta' THEN 'completada'
    WHEN 'cancelada' THEN 'cancelada' ELSE 'en_curso' END
$$;

CREATE FUNCTION martina_pedido_desde_solicitud() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.team_tasks t SET status = public.estado_de_tarea(NEW.status), updated_at = now()
  FROM public.martina_pedidos m WHERE m.request_id = NEW.id AND t.id = m.task_id
    AND t.status <> public.estado_de_tarea(NEW.status);
  RETURN NULL;
END $$;
CREATE TRIGGER martina_pedido AFTER UPDATE OF status ON rental_requests
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION martina_pedido_desde_solicitud();

CREATE FUNCTION martina_pedido_desde_tarea() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  solicitud uuid;
  destino text := CASE NEW.status WHEN 'pendiente' THEN 'nueva' WHEN 'completada' THEN 'resuelta' ELSE NEW.status END;
BEGIN
  UPDATE public.rental_requests r SET status = destino,
    resolved_at = CASE WHEN destino IN ('resuelta', 'cancelada') THEN now() END
  FROM public.martina_pedidos m WHERE m.task_id = NEW.id AND r.id = m.request_id
    AND public.estado_de_tarea(r.status) <> NEW.status
  RETURNING r.id INTO solicitud;
  IF solicitud IS NOT NULL THEN
    INSERT INTO public.rental_request_messages (tenant_id, request_id, author_user_id, kind, body, internal, event)
    VALUES (NEW.tenant_id, solicitud, public.ctx_user_id(), 'evento', 'Estado: ' || CASE destino WHEN 'nueva' THEN 'Nueva'
        WHEN 'en_curso' THEN 'En gestión' WHEN 'resuelta' THEN 'Resuelta' ELSE 'Cancelada' END || ' (desde Tareas)',
      true, jsonb_build_object('section', 'gestion', 'status', destino));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER martina_pedido AFTER UPDATE OF status ON team_tasks
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION martina_pedido_desde_tarea();

REVOKE ALL ON FUNCTION martina_contactos_alquiler(uuid), martina_pedidos_del_chat(uuid), martina_chat_de_alquiler(uuid),
  martina_registrar_pedido(uuid, text, uuid, text, text, text, text, text),
  martina_pedido_desde_solicitud(), martina_pedido_desde_tarea() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION martina_contactos_alquiler(uuid), martina_pedidos_del_chat(uuid), martina_chat_de_alquiler(uuid),
  martina_registrar_pedido(uuid, text, uuid, text, text, text, text, text) TO app_rt;

COMMIT;
