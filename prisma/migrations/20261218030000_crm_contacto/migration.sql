-- Un despacho confirmado permite al worker reflejar sólo ese primer contacto
-- en el historial previo. No se conceden permisos para cerrar ni leer notas.
CREATE POLICY estado_respuesta_panel ON lead_status_history FOR INSERT WITH CHECK (
  ctx_rol()='worker' AND tenant_id=ctx_tenant_id()
  AND from_state='nueva' AND to_state='en_contacto' AND note IS NULL
  AND EXISTS (
    SELECT FROM conversations c JOIN conversation_messages m
      ON m.conversation_id=c.id AND m.tenant_id=c.tenant_id
    WHERE c.tenant_id=ctx_tenant_id() AND c.lead_id=lead_status_history.lead_id
      AND c.vendedor_id=lead_status_history.actor_id AND m.autor_panel_id=c.vendedor_id
      AND m.estado_envio='aceptado' AND m.rol='vendedor'
      AND m.id::text=nullif(current_setting('app.crm_evento',true),'')::jsonb->>'evento'
  )
);
