-- Plan 2 de Alquileres §3.4: Solicitudes como bandeja de conversaciones.
--
-- - Código único por inmobiliaria con formato TIPO-AAMM-NNNN (CON, MAN, REC,
--   OTR; mes de creación; correlativo de la inmobiliaria). Las solicitudes
--   existentes conservan su id y reciben el código a partir de su número y su
--   fecha de creación. Es el único cambio sobre datos existentes.
-- - Lectura por usuario del equipo, para marcar las no leídas.
-- - Archivos de hasta 50 MB (el límite por tipo lo valida la API: imágenes y
--   PDF 10 MB, audio 16 MB, video 50 MB).
BEGIN;

CREATE FUNCTION rental_request_code(kind text, created timestamptz, n integer) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE kind WHEN 'consulta' THEN 'CON' WHEN 'reparacion' THEN 'MAN' WHEN 'reclamo' THEN 'REC' ELSE 'OTR' END
    || '-' || to_char(created AT TIME ZONE 'America/Argentina/Buenos_Aires', 'YYMM') || '-' || lpad(n::text, 4, '0')
$$;

ALTER TABLE rental_requests ADD COLUMN code text;
UPDATE rental_requests SET code = rental_request_code(type, created_at, number);
ALTER TABLE rental_requests ALTER COLUMN code SET NOT NULL;
ALTER TABLE rental_requests ADD CONSTRAINT rental_requests_code_key UNIQUE (tenant_id, code);

-- Corre después de rental_request_number (los BEFORE se ejecutan por nombre).
CREATE FUNCTION rental_request_tag() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.code := public.rental_request_code(NEW.type, coalesce(NEW.created_at, now()), NEW.number);
  RETURN NEW;
END $$;
CREATE TRIGGER rental_request_tag BEFORE INSERT ON rental_requests FOR EACH ROW EXECUTE FUNCTION rental_request_tag();

CREATE TABLE rental_request_reads (
  request_id uuid NOT NULL REFERENCES rental_requests(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (request_id, user_id)
);
ALTER TABLE rental_request_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_request_reads FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE (read_at) ON rental_request_reads TO app_rt;
CREATE POLICY own_reads ON rental_request_reads
  USING (tenant_id = ctx_tenant_id() AND user_id = ctx_user_id() AND ctx_rol() IN ('admin', 'agente'))
  WITH CHECK (tenant_id = ctx_tenant_id() AND user_id = ctx_user_id() AND ctx_rol() IN ('admin', 'agente')
    AND EXISTS (SELECT FROM rental_requests r WHERE r.id = request_id));

ALTER TABLE rental_request_uploads DROP CONSTRAINT rental_request_uploads_size_check,
  ADD CONSTRAINT rental_request_uploads_size_check CHECK (size BETWEEN 1 AND 52428800);
ALTER TABLE rental_request_attachments DROP CONSTRAINT rental_request_attachments_size_check,
  ADD CONSTRAINT rental_request_attachments_size_check CHECK (size BETWEEN 1 AND 52428800);

COMMIT;
