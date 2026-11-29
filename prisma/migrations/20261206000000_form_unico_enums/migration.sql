-- Formulario único de propiedades, fase 1 (1/3): valores nuevos de enum.
-- Plan: docs/PLAN_FORM_UNICO_Y_PWA.md (repo raíz).
--
-- Van solos en esta migración: Postgres no deja usar un valor agregado con
-- ALTER TYPE … ADD VALUE dentro de la misma transacción. Las columnas, la tabla
-- de datos internos, las policies y la migración de monoambiente van en las
-- siguientes.

-- Propiedad incompleta: la ven solo admin, vendedores y community del tenant.
ALTER TYPE "estado_enum" ADD VALUE IF NOT EXISTS 'borrador';

-- Quinta / Country.
ALTER TYPE "tipo_enum" ADD VALUE IF NOT EXISTS 'quinta';

-- Cada cuánto se actualiza el alquiler.
ALTER TYPE "ajuste_enum" ADD VALUE IF NOT EXISTS 'semestral';
ALTER TYPE "ajuste_enum" ADD VALUE IF NOT EXISTS 'anual';

-- Índices. El detalle de `otro` va en la columna `indice_otro`.
ALTER TYPE "indice_ajuste_enum" ADD VALUE IF NOT EXISTS 'casa_propia';
ALTER TYPE "indice_ajuste_enum" ADD VALUE IF NOT EXISTS 'otro';
ALTER TYPE "indice_ajuste_enum" ADD VALUE IF NOT EXISTS 'a_convenir';

ALTER TYPE "plazo_contrato_enum" ADD VALUE IF NOT EXISTS 'a_convenir';
ALTER TYPE "amoblado_enum" ADD VALUE IF NOT EXISTS 'semiamoblado';
ALTER TYPE "mascotas_enum" ADD VALUE IF NOT EXISTS 'a_convenir';
