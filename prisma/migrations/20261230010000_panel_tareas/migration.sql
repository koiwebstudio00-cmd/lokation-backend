-- Panel de tareas: propiedad, a quién se le pasó por fuera del equipo e historial.
BEGIN;

ALTER TABLE team_tasks
  ADD COLUMN property_id uuid,
  -- Última persona de afuera a la que se le pasó la tarea por WhatsApp.
  ADD COLUMN shared_name text CHECK (length(shared_name) BETWEEN 2 AND 80),
  ADD COLUMN shared_phone text CHECK (shared_phone ~ '^\d{8,15}$'),
  ADD COLUMN shared_at timestamptz,
  ADD CHECK ((shared_name IS NULL) = (shared_at IS NULL)),
  ADD FOREIGN KEY (property_id, tenant_id) REFERENCES properties(id, tenant_id) ON DELETE SET NULL (property_id);
CREATE INDEX team_tasks_property_id_idx ON team_tasks(property_id);
UPDATE team_tasks t SET property_id = r.property_id FROM martina_pedidos m JOIN rental_requests r ON r.id = m.request_id
  WHERE m.task_id = t.id AND r.tenant_id = t.tenant_id;

CREATE TABLE team_task_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL CHECK (action IN ('creada','estado','prioridad','responsable','vencimiento','editada','compartida')),
  detail text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (task_id, tenant_id) REFERENCES team_tasks(id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX team_task_events_task_id_idx ON team_task_events(task_id, id DESC);
ALTER TABLE team_task_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON team_task_events FROM PUBLIC, app_rt;
GRANT SELECT ON team_task_events TO app_rt;
-- Se ve con la tarea: el admin todas y cada integrante las suyas.
CREATE POLICY evento_de_tarea ON team_task_events FOR SELECT USING (
  tenant_id = ctx_tenant_id() AND ctx_rol() IN ('admin', 'agente', 'community')
  AND EXISTS (SELECT FROM team_tasks t WHERE t.id = task_id)
);
-- Sin actor, la anotó Martina.
INSERT INTO team_task_events(tenant_id, task_id, actor_id, action, created_at)
  SELECT t.tenant_id, t.id, CASE WHEN m.task_id IS NULL THEN t.created_by_id END, 'creada', t.created_at
  FROM team_tasks t LEFT JOIN martina_pedidos m ON m.task_id = t.id;

CREATE FUNCTION team_task_registrar() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE actor uuid := ctx_user_id();
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO team_task_events(tenant_id, task_id, actor_id, action)
    VALUES (NEW.tenant_id, NEW.id, CASE WHEN ctx_rol() = 'agent' THEN NULL ELSE coalesce(actor, NEW.created_by_id) END, 'creada');
  ELSE
    INSERT INTO team_task_events(tenant_id, task_id, actor_id, action, detail)
    SELECT NEW.tenant_id, NEW.id, actor, c.action, c.detail FROM (VALUES
      (NEW.status <> OLD.status, 'estado', NEW.status),
      (NEW.priority <> OLD.priority, 'prioridad', NEW.priority),
      (NEW.assigned_to_id <> OLD.assigned_to_id, 'responsable', (SELECT nombre FROM users WHERE id = NEW.assigned_to_id)),
      (NEW.due_date IS DISTINCT FROM OLD.due_date, 'vencimiento', NEW.due_date::text),
      ((NEW.title, NEW.description) <> (OLD.title, OLD.description) OR NEW.property_id IS DISTINCT FROM OLD.property_id, 'editada', NULL),
      (NEW.shared_at IS DISTINCT FROM OLD.shared_at AND NEW.shared_at IS NOT NULL, 'compartida', NEW.shared_name)
    ) AS c(cambio, action, detail) WHERE c.cambio;
  END IF;
  -- Aviso a quien la recibe, si se la asignó otra persona.
  IF ctx_rol() = 'admin' AND NEW.assigned_to_id <> actor AND (TG_OP = 'INSERT' OR NEW.assigned_to_id <> OLD.assigned_to_id) THEN
    INSERT INTO notifications(tenant_id, user_id, title, body, href)
    SELECT NEW.tenant_id, id, 'Te asignaron una tarea', NEW.title, '/tareas/' || NEW.id
    FROM users WHERE id = NEW.assigned_to_id AND rol IN ('admin', 'agente');
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION team_task_registrar() FROM PUBLIC;
CREATE TRIGGER team_task_registrar AFTER INSERT OR UPDATE ON team_tasks
  FOR EACH ROW EXECUTE FUNCTION team_task_registrar();

-- El responsable cambia el estado y registra a quién se la pasó. Lo que cambia la
-- base sola, como desvincular una propiedad eliminada, no pasa por este control.
CREATE OR REPLACE FUNCTION guard_task_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE libres text[] := ARRAY['status','updated_at','shared_name','shared_phone','shared_at'];
BEGIN
  IF ctx_rol() IN ('agente','community') AND pg_trigger_depth() < 2 AND (to_jsonb(NEW) - libres) IS DISTINCT FROM (to_jsonb(OLD) - libres) THEN
    RAISE EXCEPTION 'Only task status can be changed' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

-- Martina deja la tarea vinculada a la propiedad del contrato.
CREATE OR REPLACE FUNCTION martina_registrar_pedido(chat uuid, clave text, contrato uuid, clase text, prioridad text,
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

  INSERT INTO public.team_tasks (id, tenant_id, created_by_id, assigned_to_id, title, description, priority, property_id)
  VALUES (tarea, inmobiliaria, responsable, responsable, titulo, texto_tarea, prioridad, propiedad);
  INSERT INTO public.martina_pedidos (task_id, tenant_id, conversation_id, request_id, person_id, contacto, tipo, operacion)
  VALUES (tarea, inmobiliaria, chat, solicitud, persona, vinculo, clase, clave);
  INSERT INTO public.notifications (tenant_id, user_id, title, body, href)
  VALUES (inmobiliaria, responsable, CASE clase WHEN 'consulta' THEN 'Nueva consulta de alquiler'
      WHEN 'reclamo' THEN 'Nuevo reclamo' WHEN 'reparacion' THEN 'Nuevo pedido de reparación' ELSE 'Nuevo pedido de alquiler' END,
    'Martina lo anotó en tus tareas con prioridad ' || CASE prioridad WHEN 'normal' THEN 'media' ELSE prioridad END || '.',
    coalesce('/alquileres/solicitudes/' || solicitud, '/tareas/' || tarea));
  RETURN true;
END $$;

COMMIT;
