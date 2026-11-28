-- Migración consolidada para el pase a main. Contiene, en este orden:
--   20261128010000_rental_contract_rescinded


-- ── 20261128010000_rental_contract_rescinded ──
-- Plan de Alquileres B-1. Va sola: un valor nuevo de enum no puede usarse en
-- la misma transacción que lo agrega.
ALTER TYPE rental_contract_status ADD VALUE IF NOT EXISTS 'rescindido';
