-- Algunas operaciones del panel (como quitar el acceso al portal) corren en el
-- contexto interno `auth` porque solo él tiene permiso sobre esas tablas. En ese
-- contexto el servidor indica el usuario real con `rental.actor_user`, y el
-- registro lo toma como autor si pertenece a la misma inmobiliaria.
BEGIN;
CREATE OR REPLACE FUNCTION rental_activity_actor(tid uuid, OUT kind text, OUT actor uuid, OUT label text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE rol text := public.ctx_rol(); uid uuid := public.ctx_user_id(); delegated uuid;
BEGIN
  IF rol = 'auth' THEN
    delegated := nullif(current_setting('rental.actor_user', true), '')::uuid;
    IF delegated IS NOT NULL THEN
      SELECT nombre INTO label FROM public.users WHERE id = delegated AND tenant_id = tid;
      IF FOUND THEN kind := 'usuario'; actor := delegated; RETURN; END IF;
    END IF;
  END IF;
  IF rol IN ('admin', 'agente', 'super_admin') AND uid IS NOT NULL THEN
    kind := 'usuario'; actor := uid;
    SELECT nombre INTO label FROM public.users WHERE id = uid;
    label := coalesce(label, 'Usuario');
  ELSIF rol = 'portal' AND uid IS NOT NULL THEN
    kind := 'portal'; actor := uid;
    SELECT p.nombre INTO label FROM public.rental_portal_accesses a
      JOIN public.rental_people p ON p.id = a.person_id
      WHERE a.account_id = uid AND a.tenant_id = tid ORDER BY a.created_at LIMIT 1;
    IF label IS NULL THEN SELECT email::text INTO label FROM public.rental_portal_accounts WHERE id = uid; END IF;
    label := coalesce(label, 'Portal');
  ELSE
    kind := 'sistema'; actor := NULL; label := 'Sistema';
  END IF;
END $$;
COMMIT;
