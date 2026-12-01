-- Sugerencias y reportes: tercer tipo "problema" (algo traba o no se sabe cómo
-- hacerlo), igual que el canal de feedback de Lamelas. Va sola porque
-- PostgreSQL no deja usar un valor nuevo de un enum en la misma transacción
-- que lo crea.
ALTER TYPE feedback_tipo ADD VALUE IF NOT EXISTS 'problema';
