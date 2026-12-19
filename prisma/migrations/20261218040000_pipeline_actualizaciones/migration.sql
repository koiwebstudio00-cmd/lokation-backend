-- Cambios que no necesariamente actualizan el lead. La señal sigue sin transportar datos.
CREATE TRIGGER bandeja_perfil AFTER UPDATE OF temperatura, presupuesto_min, presupuesto_max,
  moneda, intencion, zonas, tipo_propiedad, ciudad, resumen ON conversations
  FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();
CREATE TRIGGER bandeja_derivacion AFTER INSERT OR UPDATE OF resultado, vence_at ON handoffs
  FOR EACH ROW EXECUTE FUNCTION bandeja_actualizar();
