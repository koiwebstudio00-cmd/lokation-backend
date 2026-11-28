-- Varias operaciones de una misma transacción (por ejemplo, la penalidad y la
-- rescisión) tienen que quedar en el orden en que ocurrieron: se usa la hora
-- real de cada fila en lugar de la hora de inicio de la transacción.
ALTER TABLE rental_activity ALTER COLUMN created_at SET DEFAULT clock_timestamp();
ALTER TABLE rental_person_history ALTER COLUMN created_at SET DEFAULT clock_timestamp();
