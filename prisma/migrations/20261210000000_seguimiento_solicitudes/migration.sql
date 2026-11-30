ALTER TABLE rental_requests
  ADD COLUMN description text,
  ADD COLUMN next_step text,
  ADD COLUMN follow_up date;
CREATE INDEX rental_requests_follow_up ON rental_requests(tenant_id, follow_up)
  WHERE status NOT IN ('resuelta','cancelada');

-- Los registros anteriores conservan su contexto y visibilidad.
-- Las nuevas entradas usan event.section y las mismas políticas RLS que sus adjuntos.
CREATE INDEX rental_request_work_entries ON rental_request_messages(request_id, (event->>'work_id'))
  WHERE event ? 'work_id';
CREATE UNIQUE INDEX rental_request_operation_key ON rental_request_messages(request_id, (event->>'operation_id')) WHERE event ? 'operation_id';
