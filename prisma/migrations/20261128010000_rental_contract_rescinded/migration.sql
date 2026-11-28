-- Plan de Alquileres B-1. Va sola: un valor nuevo de enum no puede usarse en
-- la misma transacción que lo agrega.
ALTER TYPE rental_contract_status ADD VALUE IF NOT EXISTS 'rescindido';
