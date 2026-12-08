# Martina y la atención comercial en tiempo real de Cubiko

Propuesta de desarrollo · Revisión del 8 de diciembre de 2026

## 1. Experiencia del lead y del vendedor

Un lead escribe a una inmobiliaria por WhatsApp, Instagram o el chat web. Martina atiende la consulta, pregunta por los criterios de búsqueda y consulta el inventario de esa inmobiliaria. Cuando corresponde la intervención de una persona, Martina solicita la derivación. El backend elige un vendedor habilitado y guarda la asignación, el motivo y el contexto. Ese es el primer momento en que el chat aparece en la bandeja de un vendedor.

El vendedor asignado abre el historial, lee el resumen de Martina y responde desde Cubiko. El lead recibe esa respuesta en la conversación y el canal donde hizo la consulta. Cada mensaje, cambio de responsable, avance comercial y resultado queda registrado en el CRM. La inmobiliaria obtiene tanto el historial de un lead como métricas de atención por canal y vendedor.

La ficha comercial acompaña al lead durante toda su relación con la inmobiliaria. Reúne criterios vigentes y cambios, propiedades ofrecidas, preguntas, descartes y motivos, visitas y próximos pasos. Si el catálogo actual no resuelve su búsqueda, puede quedar abierta para detectar nuevas coincidencias y avisarle por el canal acordado. Cuando un vendedor tomó la atención, la nueva oportunidad llega a ese responsable. El alcance implementado y la validación de este recorrido están en el [plan de desarrollo](PLAN_MARTINA_BANDEJA.md).

**Regla acordada.** La derivación puede pasar al siguiente vendedor si vence el plazo y el asignado todavía no tomó el chat ni respondió. La toma explícita o la primera respuesta aceptada por Cubiko establece al responsable hasta el cierre del lead. Leer el historial, recibir un aviso o estar conectado son acciones que dejan la asignación pendiente.

## 2. Estados, plazos y responsabilidad

| Estado de atención | Qué ve el vendedor | Qué hace el backend |
|---|---|---|
| Martina atiende | Ningún vendedor recibe esta conversación. | Registra los mensajes, agrupa el turno para Martina y valida las herramientas dentro de la inmobiliaria. |
| Asignada y pendiente | Solo el vendedor asignado recibe la consulta, el historial, el motivo y el plazo. | Pausa las respuestas comerciales de Martina, guarda la asignación y su vencimiento. Los mensajes nuevos del lead aparecen en ese mismo hilo. |
| Vencida y todavía sin tomar ni responder | Si se asigna a otro vendedor, sale de la bandeja anterior y aparece en la del nuevo asignado. | Cierra el intento anterior por vencimiento, elige al siguiente elegible y abre otro intento con su propio plazo. Conserva todo el historial. |
| Tomada | El responsable atiende desde Cubiko y sigue el avance del lead. | Cierra el vencimiento y mantiene al vendedor hasta el cierre, aunque se desconecte, tarde en volver a escribir o falle la entrega de un mensaje. |
| Cerrada | El resultado y el historial quedan disponibles según los permisos del CRM. | Registra resultado, fecha, usuario que cerró y motivo u operación, según corresponda. Finaliza la atención y cancela tareas pendientes. |

**Ejemplo de aceptación.** Con un plazo de 15 minutos dentro del horario de atención, Martina deriva a Ana a las 10:00. Si Ana sigue sin tomar ni responder a las 10:15, el sistema puede reasignar a Luis. Luis responde desde Cubiko a las 10:17. Esa respuesta toma el chat y cancela el vencimiento en la misma transacción. Luis queda a cargo hasta el cierre. Si Ana hubiera pulsado *Tomar* a las 10:14, seguiría siendo la responsable, incluso si su primera respuesta llegara después de las 10:15.

**Calendario y excepciones.** El ejemplo de 15 minutos es un parámetro de piloto. El código actual usa `HANDOFF_TIMEOUT_MIN` con un valor predeterminado de 60 minutos **hábiles**. Se propone conservar el calendario laboral al calcular el vencimiento, guardar la fecha límite de cada intento y mostrarla en el panel. Si se agota el reparto, se propone registrar «sin vendedor disponible» y avisar a un administrador de la inmobiliaria. Si ya hay un último asignado pendiente, conserva la posibilidad de aceptar hasta que exista un reemplazo efectivo. Ningún chat se ofrece en una bandeja común.

La persona que envía la primera respuesta adquiere responsabilidad al confirmar Cubiko la operación local. La entrega al canal es posterior y tiene su propio estado. Si compiten el proceso de vencimientos y una toma o respuesta, ambos bloquean el mismo lead y conversación en orden consistente, validan la asignación vigente y su versión, y solo una transición confirma. Si ganó la reasignación, el intento desde la pestaña anterior se rechaza antes de crear el envío. Si ganó la toma, el vencimiento queda sin efecto.

## 3. Qué existe y qué hay que construir

| Área | Disponible en el proyecto | Cambio propuesto |
|---|---|---|
| Motor de Martina | `agent-ia` ya usa AI SDK 7 y OpenAI directo. Implementa `/turn`, `/preview`, búsqueda y detalle de propiedades y derivación idempotente. El motor en código procesa texto de WhatsApp. | Evolucionar este servicio. Versionar el contrato para consumir mensajes ya registrados en el CRM. Incorporar Instagram, chat web y tratamiento explícito de adjuntos por etapas. |
| Entrada y despacho | El webhook de Zernio valida la firma y guarda el evento crudo en PostgreSQL. El worker agrupa ráfagas y el motor abre el hilo y registra las entradas. Ya hay claves de idempotencia e intentos de salida para Martina. | Registrar cada mensaje en el backend antes de la espera de Martina. Reutilizar la deduplicación y el registro de intentos para el despacho humano, con autorización y autor propios. |
| Derivación | El backend elige vendedor, actualiza lead y conversación, inserta el handoff y emite `lead.assigned`. Existe `POST /v1/agent/handoffs/vencidos` y hay pruebas de exclusión de derivaciones tomadas. | La rama `agente` ya ejecuta la revisión desde un worker del backend activable por inmobiliaria. Queda comprobar su operación en Dokploy. El worker de seguimientos comerciales tiene otra función. Centralizar la regla de responsable hasta el cierre, también en las rutas existentes de devolución al bot y reasignación administrativa para leads atendidos por Martina. |
| Panel y permisos | Next.js, React y shadcn/ui. La ficha permite leer, tomar y devolver el chat al bot. Las políticas distinguen entre la visibilidad de una ficha de lead y la de su conversación. | Bandeja privada, aviso en vivo, compositor y estados de envío. Aplicar la asignación vigente al listado, hilo, suscripción, envío y recuperación tras reconexión. Mantener los permisos administrativos de supervisión. |
| Analíticas | Ya existen resultados comerciales, historial de etapas, tiempos de toma y agregaciones de conversión. El mensaje guarda el rol y el ID del proveedor. | Añadir autor humano explícito, intento de asignación y marcas de envío. Atribuir respuestas y cierres con los datos vigentes cuando ocurrieron. |

Referencias del workspace. Motor del turno (`agent-ia/src/turn.mjs` en el workspace) · [Asignación y vencimientos](../src/modules/agent/service.ts) · [Arranque de workers](../src/server.ts) · [Rutas del panel](../src/modules/agent/routes.ts) · [Modelo de datos](../prisma/schema.prisma)

## 4. Arquitectura del agente y del CRM en tiempo real

```mermaid
flowchart LR
  META["WhatsApp e Instagram · Zernio"] -->|Webhook firmado| API["Backend Cubiko · Express"]
  WEB["Chat web del lead"] -->|Sesión del canal| API
  API <-->|CRM, RLS, mensajes y asignaciones| PG[("PostgreSQL 17")]
  API -->|Turno autenticado| IA["Martina · agent-ia"]
  IA -->|Herramientas HTTP y derivación| API
  IA --> LLM["Proveedor del modelo"]
  PG -->|Eventos confirmados| RT["Gateway Socket.IO · Dokploy"]
  RT <-->|WSS autenticado| UI["Panel del vendedor asignado"]
  UI -->|HTTPS · tomar, responder, cerrar| API
  PG -->|Intentos de envío| OUT["Despacho del backend"]
  OUT -->|Respuesta al mismo hilo| META
  OUT -->|Respuesta a la sesión| WEB
```

**Entrada.** El backend identifica la cuenta de canal y su inmobiliaria, persiste el webhook y confirma la recepción al proveedor. Un consumidor inmediato normaliza y registra cada mensaje por cuenta, conversación e ID del proveedor, con recuperación de eventos pendientes tras reiniciar. En la misma transacción guarda el evento interno correspondiente. Solo la generación de la respuesta espera la ráfaga. Con Martina caída, el CRM sigue registrando entradas y los vendedores continúan atendiendo sus chats asignados.

**Decisiones e identidad.** Martina accede al CRM mediante las herramientas HTTP del backend y una credencial efímera por inmobiliaria. El backend comprueba el estado de la conversación antes de cada despacho automático. Conserva la excepción existente del aviso canónico de derivación mientras el handoff siga pendiente. Un turno reintentado reutiliza la respuesta guardada y la misma clave por fragmento. Para WhatsApp e Instagram, el backend resuelve el destino desde la cuenta y el hilo registrados. El chat web requiere una sesión de visitante con permisos propios, limitada a su conversación.

**Envío del vendedor.** Se propone `POST /v1/conversations/:id/messages` para la sesión del panel. El servidor valida inmobiliaria, usuario asignado, estado y versión de la asignación. Una sola transacción acepta la toma si seguía pendiente, registra el autor, crea el mensaje y la intención de envío con una clave estable del cliente. Después del commit, el worker entrega por el canal. Una repetición con la misma clave y contenido devuelve el intento existente. Los acuses del proveedor se correlacionan con el mensaje original. El panel distingue pendiente, aceptado por el proveedor, entregado, fallido y resultado incierto, según lo que informe el canal. Un envío incierto se reconcilia antes de autorizar otro intento.

**Convivencia con WhatsApp Business.** El worker actual puede detectar un mensaje escrito desde la aplicación del teléfono y marcar la conversación como humana. En el piloto, una intervención externa se registra con su origen y se evita una respuesta simultánea de Martina. Solo la identidad comprobada del vendedor asignado puede contar como su primera respuesta o consolidar su toma. Un mensaje del teléfono compartido cuya autoría sea desconocida requiere conciliación y queda fuera de las métricas individuales. [Tratamiento actual de intervención externa](../src/modules/integrations/zernioWebhook.worker.ts)

### WebSockets, permisos y recuperación

- **Una conexión por pestaña.** Usar Socket.IO sobre WSS, con TLS en Traefik y gateway Node en Dokploy. El panel obtiene por HTTPS un ticket de corta duración y un solo uso mediante su sesión actual. El gateway verifica origen, vigencia y usuario. La sala personal se deriva en el servidor de la inmobiliaria y el usuario autenticados. Para abrir el hilo se autoriza además la asignación vigente. Las acciones comerciales siguen usando la API autenticada y su protección CSRF.
- **Eventos dirigidos.** La asignación avisa únicamente al vendedor elegido entre las bandejas comerciales. En una reasignación, el anterior recibe una orden mínima para retirar la ficha, el gateway revoca su suscripción y el nuevo vendedor recibe el alta. Los cambios de mensaje, entrega y cierre se publican a destinatarios con permiso vigente. El consumidor comprueba de nuevo la audiencia al distribuir eventos atrasados. Al suspender una sesión o cambiar permisos se invalidan las suscripciones afectadas.
- **Entrega recuperable.** El backend guarda en una tabla de eventos internos el identificador del evento, recurso, versión y cambio dentro de la transacción de negocio. El gateway entrega después del commit. Las notificaciones de PostgreSQL pueden despertar al distribuidor. La tabla permite retomar trabajo pendiente tras una caída. Socket.IO garantiza orden en una conexión y ofrece entrega por defecto de como máximo una vez. El panel deduplica por evento, aplica versiones y, ante un salto o una reconexión, sincroniza su bandeja y el hilo con la API bajo los permisos actuales. Esa sincronización también retira chats reasignados mientras el vendedor estuvo desconectado. [PostgreSQL NOTIFY](https://www.postgresql.org/docs/17/sql-notify.html) · [Garantías de Socket.IO](https://socket.io/docs/v4/delivery-guarantees/)
- **Escalado.** Para un gateway basta la distribución local desde el registro persistente. Al desplegar varias réplicas, usar el adaptador Redis Streams de Socket.IO para distribuir avisos entre ellas y recuperar cortes breves. PostgreSQL conserva el historial. Dos réplicas en el mismo VPS cubren reinicios de procesos. La tolerancia a la caída completa del VPS requiere capacidad en otro host. [Adaptador Redis Streams](https://socket.io/docs/v4/redis-streams-adapter/)

## 5. Configuración de Martina, stack y despliegue

Koi publica plantillas versionadas con el núcleo del agente, modelo y herramientas permitidas. La inmobiliaria configura tono, FAQ, respuestas fijas y reglas de un catálogo cerrado. Por ejemplo, ante un rechazo puede ampliar la búsqueda, pedir más criterios o derivar. Los textos del lead y de la inmobiliaria se tratan como datos. El backend aplica los permisos de cada acción y decide la asignación. La conversación fija sus versiones de plantilla y configuración, mientras disponibilidad, precios, permisos y responsable se consultan en vivo.

Mantener Node 22, Express, Prisma y PostgreSQL para el CRM, y el motor existente con AI SDK 7 y proveedor directo para Martina. Migrar el par actual `{model, instructions}` con lectura compatible hasta actualizar motor y panel. Revisar el texto heredado antes de convertirlo en reglas. El panel reutiliza shadcn/ui para configuración y pruebas. El simulador necesita conversaciones y transporte aislados porque el `/preview` actual registra entradas si se conecta al CRM real.

El backend conserva los relojes de seguimiento y de vencimiento de derivaciones. Evaluar DBOS por separado para futuros flujos largos, con pruebas de reinicio y actualización durante una espera. Instrumentar latencia, errores de canal, tokens y costos por tenant con OpenTelemetry, evitando incluir el contenido de las conversaciones en las trazas operativas. Evaluar Phoenix y modelos adicionales después de medir carga y calidad en el VPS.

Desplegar agente y gateway en Hostinger con Dokploy y Traefik. La conexión backend–agente usa HTTPS en producción y tokens firmados con `AGENT_SERVICE_SECRET`. Activar Martina por tenant mediante `AGENT_CODE_TENANT_IDS`. La recepción del canal y la atención de chats humanos deben continuar al desactivar Martina. El despliegue requiere ajustar el enrutamiento de tenants sin agente porque producción bloquea el webhook n8n heredado. Mantener las ventanas de atención, plantillas y estados de entrega propios de cada canal. [Configuración del backend](../src/config.ts) · [WhatsApp en Zernio](https://docs.zernio.com/platforms/whatsapp/inbox)

## 6. Analíticas de atención y resultados

| Pregunta | Hechos y cálculo |
|---|---|
| ¿Qué consultas resuelve Martina y cuáles deriva? | Registrar entrada, canal, atención de Martina, motivo y fecha de derivación. Distinguir resolución confirmada, derivación y conversación aún abierta. |
| ¿Cuánto esperó el lead y cuánto tardó el vendedor? | Medir desde la primera derivación hasta la primera respuesta humana aceptada por el proveedor para la espera total. Para el vendedor, medir desde **su propia asignación** hasta esa respuesta. Registrar separadamente la toma, la aceptación local y la entrega. En el ejemplo, Ana acumula un vencimiento y Luis tarda dos minutos si el proveedor acepta a las 10:17. |
| ¿Qué necesita seguimiento? | Mostrar asignaciones pendientes y su vencimiento, chats tomados cuyo último mensaje del lead espera respuesta y antigüedad de cada caso. La inactividad posterior a la toma puede generar una alerta al responsable. El responsable se conserva. |
| ¿Cómo avanzan los leads y quién los cierra? | Reutilizar el historial de etapas, los resultados ganada/perdida y el motivo u operación del cierre. Guardar autor, responsable y tiempo de cada hecho. Contar una vez cada lead en el embudo y conservar por separado cada intento de asignación. |

Los reportes se calculan desde hechos persistidos. El modelo actual de mensajes necesita un campo explícito de autor humano. Para mensajes históricos o externos sin identidad verificable se conserva el origen y se indica autor desconocido. Así se evita atribuir la respuesta de otra persona al vendedor que figura hoy en la ficha.

## 7. Entregas y criterios de aceptación

1. **Recepción y estado de atención.** Separar registro y turno de Martina. Cubrir WhatsApp de texto con dos inmobiliarias, mensajes repetidos, motor caído y una respuesta automática en curso cuando se deriva.
2. **Derivación y vencimiento.** Probar toma explícita, primera respuesta como toma, vencimiento sin acción, nuevo plazo del siguiente vendedor, falta de reemplazo y carrera entre respuesta y vencimiento. Verificar que ni un reinicio, ni un seguimiento comercial, ni una tarea vieja cambien al responsable de un lead tomado. Probar el calendario en el límite de la jornada.
3. **Bandeja privada y respuesta desde Cubiko.** Con dos vendedores de la misma inmobiliaria y otro de una segunda, verificar que solo el asignado reciba el aviso, pueda leer y responder. Reasignar con la pestaña anterior abierta y con ella desconectada. Probar reinicio del gateway, reconexión, doble clic de envío y acuse tardío. Objetivo inicial a medir en el VPS: p95 inferior a un segundo desde el commit hasta el cambio visible en una pestaña conectada. Medir aparte webhook a registro y envío a aceptación del proveedor.
4. **Cierre y piloto real.** Recorrer en un número controlado el flujo completo desde el primer mensaje hasta entrega y cierre. Conciliar el historial con el canal y reproducir en el reporte los tiempos de Martina, vencimiento, respuesta del vendedor y resultado. Validar FAQ, rechazo de propiedades, exactitud de precios y derivación antes de activar otra inmobiliaria.
5. **Extensión de canales.** Para Instagram, adaptar identidad de cuenta e hilo, entrada, envío, permisos y acuses. Para web, implementar sesión de visitante y reconexión al propio hilo. Ambos deben pasar los mismos criterios de aislamiento, toma y analíticas. La agenda de visitas requiere disponibilidad y confirmación propias. Mientras tanto Martina puede derivar por motivo de visita.

La estimación original de dos a tres días corresponde a una prueba técnica acotada. El piloto comercial incluye despacho humano, vencimientos, autorización en vivo y conciliación de métricas. Quedan por medir la capacidad del VPS y el recorrido real con cada canal.
