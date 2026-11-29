-- Formulario único de propiedades, fase 1 (2/3): campos nuevos, datos internos,
-- borrador oculto y responsable. Plan: docs/PLAN_FORM_UNICO_Y_PWA.md (repo raíz).
--
-- SQL escrito a mano. Todo es opcional en la base: qué hace falta para publicar
-- lo decide la API (properties/completitud.ts). Para un borrador alcanzan
-- título, operación, tipo y precio, que ya son NOT NULL.

-- ── Listas nuevas ───────────────────────────────────────────────────────────
CREATE TYPE "cochera_enum" AS ENUM ('no_tiene', 'un_auto', 'dos_autos', 'tres_o_mas');
CREATE TYPE "si_no_convenir_enum" AS ENUM ('si', 'no', 'a_convenir');
CREATE TYPE "garantia_enum" AS ENUM ('recibo_sueldo', 'especial');
CREATE TYPE "deposito_enum" AS ENUM ('sin_deposito', 'un_mes', 'dos_meses', 'dolares', 'otro');
CREATE TYPE "disponibilidad_enum" AS ENUM ('inmediata', 'mostrar_desde', 'se_desocupa', 'a_convenir');
CREATE TYPE "llaves_enum" AS ENUM ('oficina', 'propietario', 'inquilino', 'encargado', 'sin_llaves');

-- ── properties: campos públicos nuevos ──────────────────────────────────────
-- Los pueden ver el sitio, el export y el agente. Nada interno va acá: el
-- detalle de la garantía especial vive en property_datos_internos.
-- Los grants de tabla de `properties` a app_rt ya cubren las columnas nuevas.
ALTER TABLE "properties"
  ADD COLUMN "indice_otro"      TEXT,
  ADD COLUMN "cochera"          "cochera_enum",
  ADD COLUMN "cochera_cubierta" BOOLEAN,
  ADD COLUMN "ambientes_lista"  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "medidas_lote"     TEXT,
  ADD COLUMN "comodidades"      TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "servicios"        TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "acepta_ninos"     "si_no_convenir_enum",
  ADD COLUMN "garantia"         "garantia_enum",
  ADD COLUMN "deposito"         "deposito_enum",
  ADD COLUMN "deposito_detalle" TEXT,
  ADD COLUMN "disponibilidad"   "disponibilidad_enum",
  ADD COLUMN "disponible_desde" DATE;

-- ── property_datos_internos ─────────────────────────────────────────────────
-- Llaves, visitas y qué pide el propietario en una garantía especial. Van
-- aparte para que la RLS los niegue a todo lo que no sea admin o vendedor:
-- nunca salen por el sitio, el export, el agente, el portal ni a community.
-- La FK compuesta garantiza que la fila sea del mismo tenant que la propiedad.
CREATE TABLE "property_datos_internos" (
  "property_id"      UUID NOT NULL,
  "tenant_id"        UUID NOT NULL REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "llaves"           "llaves_enum",
  "visitas"          TEXT,
  "garantia_detalle" TEXT,
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "property_datos_internos_pkey" PRIMARY KEY ("property_id"),
  CONSTRAINT "property_datos_internos_property_id_tenant_id_fkey" FOREIGN KEY ("property_id", "tenant_id")
    REFERENCES "properties"("id", "tenant_id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "property_datos_internos_tenant_id_idx" ON "property_datos_internos"("tenant_id");
-- Redundante con la PK, pero Prisma lo pide para la relación 1 a 1 compuesta.
CREATE UNIQUE INDEX "property_datos_internos_property_id_tenant_id_key"
  ON "property_datos_internos"("property_id", "tenant_id");

CREATE TRIGGER trg_property_datos_internos_updated_at
  BEFORE UPDATE ON "property_datos_internos"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE "property_datos_internos" ENABLE ROW LEVEL SECURITY;

-- Lectura: super admin, o admin y vendedores del tenant, y solo si la propiedad
-- les es visible (así hereda las restricciones de inventario administrativo).
-- Sin rama para community, portal, public, auth, worker, export ni agent: para
-- ellos la tabla está vacía.
CREATE POLICY pdi_select ON "property_datos_internos" FOR SELECT USING (
  is_super_admin()
  OR (
    tenant_id = ctx_tenant_id()
    AND ctx_rol() IN ('admin', 'agente')
    AND EXISTS (SELECT 1 FROM properties p WHERE p.id = property_id)
  )
);

-- Escritura: la misma regla que editar la propiedad (admin cualquiera del
-- tenant; vendedor solo las suyas).
CREATE POLICY pdi_write ON "property_datos_internos" FOR ALL USING (
  tenant_id = ctx_tenant_id()
  AND EXISTS (
    SELECT 1 FROM properties p
    WHERE p.id = property_id
      AND p.tenant_id = ctx_tenant_id()
      AND (ctx_rol() = 'admin' OR (ctx_rol() = 'agente' AND p.user_id = ctx_user_id()))
  )
) WITH CHECK (
  tenant_id = ctx_tenant_id()
  AND EXISTS (
    SELECT 1 FROM properties p
    WHERE p.id = property_id
      AND p.tenant_id = ctx_tenant_id()
      AND (ctx_rol() = 'admin' OR (ctx_rol() = 'agente' AND p.user_id = ctx_user_id()))
  )
);

GRANT SELECT, INSERT, UPDATE, DELETE ON "property_datos_internos" TO app_rt;
-- La propiedad y el tenant no cambian después del alta.
REVOKE UPDATE ON "property_datos_internos" FROM app_rt;
GRANT UPDATE ("llaves", "visitas", "garantia_detalle", "updated_at")
  ON "property_datos_internos" TO app_rt;

-- ── Borrador: solo lo ven admin, vendedores y community ─────────────────────
-- Restrictiva, como administrative_inventory_private: se suma a las policies
-- permisivas existentes sin reescribirlas. Para public (sitio y export), auth,
-- agent, portal y worker un borrador no existe. Las fotos lo heredan por
-- administrative_images_private, que hace EXISTS sobre properties.
CREATE POLICY property_draft_private ON properties AS RESTRICTIVE FOR SELECT USING (
  estado <> 'borrador'
  OR is_super_admin()
  OR (SELECT ctx_rol()) IN ('admin', 'agente', 'community')
);

-- ── Responsable: el admin carga a nombre de otro ────────────────────────────
-- Antes: user_id = ctx_user_id() siempre. Ahora el admin puede poner un usuario
-- de su tenant; el vendedor sigue cargando solo a su nombre.
DROP POLICY prop_insert ON properties;
CREATE POLICY prop_insert ON properties FOR INSERT WITH CHECK (
  tenant_id = ctx_tenant_id()
  AND (
    (ctx_rol() = 'agente' AND user_id = ctx_user_id())
    OR (
      ctx_rol() = 'admin'
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = user_id AND u.tenant_id = ctx_tenant_id())
    )
  )
);

-- Edición: antes el WITH CHECK solo miraba el tenant, así que un vendedor podía
-- pasarle su propiedad a otro. Ahora el vendedor no puede cambiar el
-- responsable y el admin solo puede poner un usuario de su tenant.
DROP POLICY prop_update ON properties;
CREATE POLICY prop_update ON properties FOR UPDATE USING (
  tenant_id = ctx_tenant_id()
  AND (ctx_rol() = 'admin' OR (ctx_rol() = 'agente' AND user_id = ctx_user_id()))
) WITH CHECK (
  tenant_id = ctx_tenant_id()
  AND (
    (ctx_rol() = 'agente' AND user_id = ctx_user_id())
    OR (
      ctx_rol() = 'admin'
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = user_id AND u.tenant_id = ctx_tenant_id())
    )
  )
);

-- El responsable nuevo tiene que ser un admin o vendedor activo del tenant.
-- Va en un trigger porque la policy no ve la fila anterior: así un admin sigue
-- pudiendo editar una propiedad cuyo responsable ya no está activo, mientras
-- no le cambie el responsable. Solo corre en contextos de persona (admin y
-- agente); los procesos internos y las semillas no pasan por acá.
CREATE FUNCTION check_property_responsable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ctx_rol() NOT IN ('admin', 'agente') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM users u
    WHERE u.id = NEW.user_id
      AND u.tenant_id = NEW.tenant_id
      AND u.rol IN ('admin', 'agente')
      AND u.estado = 'activo'
      AND u.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'El responsable tiene que ser un admin o vendedor activo de la inmobiliaria.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_properties_responsable
  BEFORE INSERT OR UPDATE OF user_id ON properties
  FOR EACH ROW EXECUTE FUNCTION check_property_responsable();
