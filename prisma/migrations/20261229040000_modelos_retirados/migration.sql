-- OpenAI apagó estos modelos el 11/12/2026. Una inmobiliaria que tenía uno guardado
-- vuelve al modelo común de Martina, que se define en agent-ia.
UPDATE tenants SET agent_config = agent_config - 'model'
WHERE agent_config->>'model' ~ '^(gpt-5|gpt-5-mini|gpt-5-nano|gpt-5-pro|o3|o3-pro)(-\d{4}-\d{2}-\d{2})?$';
