# Pruebas de Martina con cuentas reales de WhatsApp e Instagram

Esta guía se ejecuta después del ensayo local. Usá una inmobiliaria de staging, un número de WhatsApp Business y una cuenta profesional de Instagram dedicados a pruebas. Una segunda cuenta controlada por el equipo hace de lead en cada canal. Prepará dos vendedores de la inmobiliaria y un vendedor de otra inmobiliaria para comprobar los permisos.

## Preparar el piloto

1. Instalá los commits del backend, el dashboard y el motor que figuran en el [registro de la prueba local](PLAN_MARTINA_BANDEJA.md#1-estado-para-pruebas-manuales). Aplicá las migraciones con `npm run db:deploy` con la conexión de migraciones de **staging**, generá Prisma con `npm run db:generate` y compilá el backend y el dashboard. Usá el rol de aplicación con RLS en ejecución.
2. Configurá `FRONT_URL` con el origen HTTPS del panel y `BANDEJA_PUBLIC_URL` con el origen HTTPS de la API. El proxy debe admitir WebSocket en `/bandeja/socket.io`. Si PostgreSQL está detrás de un pool transaccional, configurá `BANDEJA_LISTEN_URL` con una conexión directa o de sesión.
3. El motor necesita `BACKEND_API_URL`, `OPENAI_API_KEY` y `AGENT_SERVICE_SECRET`. El backend necesita el mismo secreto de al menos 32 caracteres y `AGENT_SERVICE_URL` apuntando al motor. Configurá `AGENT_CODE_TENANT_IDS` y `HANDOFF_WORKER_TENANT_IDS` con el UUID de la inmobiliaria de prueba. Para probar el vencimiento de ejemplo, usá `HANDOFF_TIMEOUT_MIN=15` en esta instancia aislada y empezá dentro del horario hábil. Conservá los secretos en el gestor del entorno.
4. En el backend configurá `ZERNIO_API_KEY`, `ZERNIO_WEBHOOK_SECRET` y `ZERNIO_REDIRECT_BASE_URL` con el origen del dashboard. Registrá en Zernio el webhook HTTPS `/webhooks/zernio` con ese secreto y los eventos de recepción, salida y acuses disponibles para cada canal. El retorno OAuth del panel es `/whatsapp/conectar/callback`.
5. En el dashboard, como administrador, abrí `/whatsapp/conectar`. Conectá cada cuenta de prueba por separado y verificá su identidad y estado en Zernio. En los ajustes de Martina guardá modelo e instrucciones de prueba, activá la atención y comprobá que haya vendedores disponibles. Cargá dos propiedades publicadas y verificá que sus enlaces abran el sitio de esa inmobiliaria.
6. Abrí sesiones separadas para administrador, vendedores y lead. Delimitá una franja de pruebas y anotá quién va a recibir los mensajes. El simulador localhost usa un proveedor y un modelo ficticios, con una base descartable. Para este piloto usá los servicios normales del proyecto.

## Recorrido por canal

Repetí los pasos completos primero por WhatsApp y luego mediante mensajes directos en Instagram. Usá nombres de prueba y un identificador de corrida en la primera consulta.

| Paso | Acción | Comprobación |
| --- | --- | --- |
| 1 | Desde la cuenta del lead enviá una consulta, por ejemplo una compra de hasta USD 90.000. Añadí una preferencia y corregí el presupuesto en otro mensaje. | Respuesta en el mismo hilo, ficha con los valores vigentes y citas del lead, una sola conversación. Los vendedores todavía carecen de acceso. |
| 2 | Pedí opciones. Descartá una por un motivo concreto y pedí visitar otra o hablar con una persona. | Inventario de la inmobiliaria, registro de enlaces enviados y reacciones. Solo el vendedor asignado recibe la derivación con su contexto. |
| 3 | Con el primer vendedor, abrí y leé sin tomar ni contestar. Esperá el plazo hábil y la pasada del worker. | El chat sale de su bandeja. Pierde también el acceso por URL directa. El siguiente vendedor recibe el historial. El vendedor ajeno sigue sin verlo. |
| 4 | Respondé desde Cubiko como el segundo vendedor. Enviá después otro mensaje desde el dispositivo del lead. Interrumpí y restablecé la red del navegador. | La primera respuesta toma el chat y llega una sola vez al mismo hilo. El nuevo mensaje aparece sin recargar. Al reconectar se recuperan cambios y permisos. Esperá otro vencimiento y comprobá que el responsable se mantiene. |
| 5 | Cerrá el lead y anotá el resultado. Volvé a escribir desde la misma cuenta. | El cierre conserva su autor y su fecha. La nueva atención tiene un resultado independiente y puede recuperar criterios anteriores del mismo contacto y cuenta. |
| 6 | En una búsqueda abierta, escribí `AVISARME`. Publicá una propiedad compatible y otra fuera del presupuesto. Repetí con la búsqueda a cargo de un vendedor. | Con Martina, una única novedad compatible. Con vendedor, una oportunidad en la ficha para que el responsable decida el envío. Verificá el enlace y el mensaje recibido en el teléfono. |
| 7 | Escribí `BAJA` y publicá una nueva coincidencia. Repetí con una búsqueda pausada, una propiedad retirada y una propiedad de otra inmobiliaria. | Ningún envío nuevo como consecuencia de esas pruebas. |

Para probar WhatsApp fuera de la ventana de atención, usá una plantilla aprobada para esa cuenta, en el idioma registrado, con los parámetros del cuerpo en orden de título y enlace. Esperá el vencimiento real antes de probarla. En Instagram, verificá la ventana aplicable a la cuenta y los acuses que efectivamente devuelve el proveedor. [WhatsApp Inbox](https://docs.zernio.com/platforms/whatsapp/inbox) · [Instagram](https://docs.zernio.com/platforms/instagram)

Para conciliar la aceptación con los acuses, compará `data.messageId` de la respuesta de envío con `message.platformMessageId` en el webhook. Usá `message.sentAt` para comprobar la hora de origen. Los eventos de muestra y los mensajes en modo standby quedan fuera de las respuestas automáticas. [Enviar un mensaje](https://docs.zernio.com/messages/send-inbox-message) · [Webhook entrante](https://docs.zernio.com/webhooks/inbox/message-received)

## Evidencia y cierre

Guardá en el registro del piloto el canal, el ID interno de la consulta, las horas de asignación, toma, primera aceptación del proveedor, recepción observada y cierre, además del responsable de cada tramo. Compará la mediana del informe con las respuestas aceptadas. Si Martina habló veinte minutos y el vendedor respondió un minuto después de su asignación, el tiempo del vendedor es un minuto. La entrega o lectura requiere el acuse correspondiente. Una respuesta HTTP aceptada por el proveedor por sí sola acredita la aceptación.

Ante un envío incierto, buscá la cuenta, el hilo y la hora en el inbox del proveedor antes de considerar otro envío. Si aparece contenido de otra inmobiliaria, se duplica una respuesta o se reasigna un chat tomado, detené el piloto, pausá Martina en el tenant de prueba y registrá la discrepancia. Mantené la ingesta activa para que las respuestas al vendedor se conserven. Al terminar, pausá los seguimientos del tenant de prueba, cerrá sus búsquedas o retirales el consentimiento y registrá qué casos pasaron y cuáles siguen pendientes. En los reportes compartidos omití teléfonos, usuarios de Instagram, cuerpos de mensajes y credenciales.

### Conciliar un intento incierto

En el backend de staging, ejecutá `npm run martina:conciliar -- --tenant UUID_TENANT --chat UUID_CHAT --intento ID_INTENTO`. Para un mensaje humano, el ID es el de `conversation_messages`. Para Martina, es el UUID de `outbound_message_attempts`. El comando consulta los últimos cien mensajes del hilo en el proveedor y muestra únicamente IDs y horas candidatos. Compará el mensaje en el inbox controlado. Para registrar una única coincidencia comprobada, repetí el comando con `--confirmar ID_DEL_CANAL`. Si hay ambigüedad, contenido no retenido o la respuesta está fuera de la página o de la ventana de dos minutos del intento, queda para revisión. El comando nunca reenvía el mensaje. [Historial de mensajes del proveedor](https://docs.zernio.com/messages/get-inbox-conversation-messages)
