# CRM comercial de Cubiko · Plan de implementación por fases

**Estado** — 19 de diciembre de 2026. Fases 0 a 7 implementadas y verificadas en desarrollo local. Pendiente el despliegue. Desde el 28 de diciembre el tablero, los movimientos y la ficha editable están disponibles para todas las inmobiliarias, sin activación por etapas: donde este plan habla de piloto o de opciones apagadas, queda como registro. Los contratos vigentes se describen en [la API](api-spec.md) y [los permisos](permisos-rls.md).

## Objetivo y alcance

Que un vendedor pueda abrir Consultas, identificar a quién atender, entender qué busca, responder, coordinar una visita y registrar el resultado sin perder el contexto. Que el administrador pueda ver demoras y conversiones con los mismos permisos y definiciones del CRM.

Tomar como referencia el tablero, la ficha y las reglas comerciales de Lamelas. Adaptar el diseño a los componentes de Cubiko, sus canales y su arquitectura por inmobiliaria. Mantener la mensajería, las búsquedas de Martina, las operaciones de clientes y el cierre actuales. Quedan fuera de este alcance nuevos proveedores, campañas masivas, envío de adjuntos, generación automática de contratos y cambios en la web pública.

### Base de comparación

| Área | Referencia de Lamelas en dev | Base de Cubiko revisada | Decisión |
| --- | --- | --- | --- |
| Panel | `88bcf1c` · tablero, ficha y chat | `66714a0` · tabla, tarjetas, conversación operativa y bandeja en vivo | Incorporar la tercera vista y reorganizar el detalle con shadcn/ui. |
| API | `2a198bb` · etapas, historial y reglas | `3db8920` · CRM, asignación, cierre, RLS y oportunidades | Añadir etapas con compatibilidad para los cuatro estados. |
| Agente | `feefe05` · fichas generadas por lotes | `43a8b2d` · actualización por turno con evidencia | Reutilizar la extracción incremental. Evitar un segundo procesamiento diario. |
| Demo | Solo referencia funcional | Mirador y verificador de dos inmobiliarias A/B | Usar datos ficticios locales y reproducibles. |

Los controles de avisos del equipo observados en Lamelas eran cambios locales fuera de `dev`. Se incluyen como propuesta separable en la fase 6. Las revisiones de Cubiko corresponden a la base local revisada en `main`. Antes de trabajar en `dev`, comprobar qué dependencias de esas revisiones están presentes, incluyendo la reorganización local de Configuración. No incorporar archivos, datos de clientes, credenciales ni flujos completos desde otro producto.

**Documentación relacionada** — [Martina y bandeja](PLAN_MARTINA_BANDEJA.md) · [Pruebas locales](PRUEBAS_MARTINA_LOCAL.md) · [Seed de Mirador](plan-seed-inmobiliaria-demo.md) · [Permisos y RLS](permisos-rls.md) · [Contrato HTTP](api-spec.md).

## Orden de entrega

| Fase | Resultado verificable | Depende de |
| --- | --- | --- |
| 0 | Contratos acordados, escenarios base y mediciones de referencia | Base de trabajo actualizada |
| 1 | Etapas e historial compatibles, carga histórica y aislamiento verificados | 0 |
| 2 | Pipeline navegable y editable, sincronizado entre sesiones | 1 |
| 3 | Detalle centrado en el chat y actividad comercial | 1. Puede avanzar en paralelo con 2 |
| 4 | Ficha rápida con evidencia, temperatura y correcciones protegidas | 3 y contrato de 1 |
| 5 | Seguimiento, recontacto y tareas vinculadas | 1 a 4 |
| 6 | Configuración, preferencias y métricas comerciales | 2 y 5 |
| 7 | Ensayo completo, piloto por inmobiliaria y reversión comprobada | 1 a 6 |

El seed y sus verificadores se amplían en cada fase según la matriz al final del plan. La primera entrega utilizable comprende las fases 1 a 3. Las automatizaciones pueden permanecer apagadas aunque el tablero esté habilitado.

## Fase 0 · Acordar las reglas y medir la situación inicial

- [x] Inventariar quién crea y modifica consultas en CRM, formularios, canales, despacho de Martina, derivación, toma, respuesta, reasignación y cierre. Revisar también procesos programados, importaciones y scripts que escriben directamente en la base.
- [x] Comparar esquema, migraciones, permisos y API de las ramas de trabajo con la base indicada. Acordar ejemplos de respuesta, errores, filtros, cursores e identificadores antes de desarrollar las vistas.
- [x] Registrar los totales por canal, estado, responsable y consultas sin tomar, la visibilidad de cada rol y el tiempo de carga de listado y detalle. Usar la misma muestra para contrastar el tablero. Registrar la situación inicial de los verificadores sin modificar datos para hacerlos pasar.
- [x] Definir capacidades por inmobiliaria para tablero, ficha editable, automatizaciones y avisos. Separar lectura de escritura y validar las capacidades en el backend. Comenzar con escritura automática desactivada.
- [x] Preparar casos de dos inmobiliarias, dos vendedores concurrentes, un administrador y un usuario community. Simular transporte y generación de IA en las pruebas.

**Salida** — Contrato de producto y API revisado, casos documentados y mediciones reproducibles. Las decisiones de negocio pendientes se resuelven antes de activar la fase que corresponda.

### Registro de las fases 0 y 1 · 18 de diciembre de 2026

**Ramas** — El backend `dev` partía de `8a038cb`. Se adelantó por fast-forward a `3db8920`, base del plan. El dashboard revisado en `66714a0` tiene cambios locales de configuración, su `dev` local figuraba en `36965cf`. El motor en `43a8b2d` conserva su contrato por turno. El tablero de la fase 2 deberá partir de una versión del panel con bandeja privada y cierre. Estas fases cambian solo el repositorio del backend.

**Medición local de referencia** — `npm run crm:medir` y, con la lectura habilitada, `npm run crm:medir -- --pipeline`. API local en el proceso, sesión por rol, una lectura de calentamiento y mediana de diez solicitudes por ruta. Misma muestra original de 16 consultas en Mirador, sin aplicar la ampliación del seed. El tiempo de red y de renderizado del navegador queda fuera de esta medición.

| Control | Antes | Después |
| --- | --- | --- |
| Listado con límite 100 | 8,0 ms | 7,8 ms |
| Detalle de WhatsApp nueva | 11,9 ms | 11,7 ms |
| Tablero con todos los cierres | No existía | 14,5 ms, 16 tarjetas |
| Canales y estados | 4 por canal, 4 por estado | Sin cambios |
| Responsable y toma | ventas.a 6, ventas.b 10, pendientes 4 | Sin cambios |
| Acceso por rol | Ambos admins 16, vendedores 6 y 10, community 403 | Sin cambios |

El control A/B pasó antes y después. El verificador estricto de la demo usada ya encontraba un evento extra `cargo.generado` antes de la migración. Se conserva esa validación. La prueba `test/crm-mirador.test.ts` ejecuta y verifica dos cargas de la nueva versión en una base limpia con almacenamiento temporal. Las 8 consultas adicionales son instantáneas de etapa, con IDs estables independientes del estado. Los hilos, evidencias y tareas vinculadas se completarán según las fases siguientes.

**Inventario de escrituras**

| Entrada | Responsabilidad y control |
| --- | --- |
| `crm/service.ts` y `crm/repo.ts` | Alta web y manual, edición anterior, toma, asignación, movimiento y cierre. Validación de permisos, bloqueo de chats y luego de la consulta, eventos y notas. |
| `agent/service.ts`, `agent/repo.ts`, workers de derivación y seguimiento | Alta en canal, atención del bot, derivación sin vendedor, reparto y reasignación. Con escritura del tablero, la derivación inicial queda para contactar hasta confirmar el contacto. Con el piloto apagado se mantiene la semántica de estado anterior. |
| `agent/respuestas-vendedor.ts`, `agent/conciliacion.ts` y `integrations/zernioWebhook.worker.ts` | Primer envío aceptado, conciliación confirmada y salida registrada desde la app de WhatsApp. Un intento pendiente o fallido no avanza la etapa. |
| `prisma/seed.ts`, `prisma/seed-clients.ts`, `scripts/seed-inmobiliaria-demo.ts`, importación SQL | El disparador inicializa la proyección y audita cambios de estado incluso si el escritor desconoce las etapas. Los datos históricos usan el origen importación. |

**Orden de aplicación** — Ejecutar las migraciones por orden. La expansión `20261218010000` y la protección de fechas `20261218015000` preceden a la conciliación `20261218020000`. En una base grande se pueden desplegar las dos primeras y correr `npm run crm:conciliar` con el rol propietario antes de incorporar la conciliación final. Cada lote de 500 se confirma por separado en el script. La migración final completa los pendientes, verifica la compatibilidad del estado y del último movimiento y exige etapa e inicio. La política `20261218030000` habilita el registro del primer envío aceptado. Generar Prisma antes de arrancar la nueva API.

En desarrollo, 26 consultas de tres inmobiliarias conservaron estados, fechas, responsables y tomas según la huella previa. La primera ejecución reveló que el trigger heredado actualizaba la fecha. Se restauró el valor exacto y se agregó la protección previa a la conciliación con prueba de regresión. Dos conciliaciones posteriores deben producir cero diferencias. Los movimientos importados son estimaciones y no constituyen conversiones. Para desactivar el piloto, apagar escritura y luego lectura, sin borrar movimientos. Mantener apagadas las automatizaciones.

## Fase 1 · Modelo comercial, migración y API de movimientos

**Superficie** — `prisma/schema.prisma`, nuevas migraciones en `prisma/migrations/`, `src/modules/crm/{routes,service,repo}.ts`, `src/modules/agent/` y `src/modules/bandeja/`.

### Un solo criterio para la etapa

Una consulta tiene una etapa comercial vigente. Una conversación conserva su control de atención, una búsqueda conserva sus criterios y una oportunidad conserva sus avances particulares. El movimiento de una tarjeta nunca otorga acceso a un chat. La primera toma conserva su significado y fecha, incluso si la etapa continúa en Para contactar hasta el primer contacto efectivo.

| Etapa propuesta | Estado compatible | Regla de entrada |
| --- | --- | --- |
| `con_agente` · Con Martina | `nueva` | Solo por atención efectiva del bot en un canal válido. Nunca por falta de vendedor. |
| `para_contactar` · Para contactar | `nueva` | Alta sin conversación activa del bot, derivación pendiente o devolución explícita a la cola autorizada. |
| `en_seguimiento` · En seguimiento | `en_contacto` | Contacto humano registrado, primera respuesta con envío confirmado o respuesta a un recontacto. |
| `visita` · Visita | `en_contacto` | Visita agendada o realizada, confirmada por el vendedor. Una solicitud sola queda como señal. |
| `negociacion` · Negociación | `en_contacto` | Avance confirmado por el vendedor. Una reserva propone el cambio. |
| `dormida` · Dormida | `en_contacto` | Pausa explícita por falta de respuesta o regla habilitada sobre seguimiento previo. |
| `recontacto` · Recontacto | `en_contacto` | Solo desde Dormida con constancia de contacto. |
| `ganada` · Ganada | `ganada` | Cierre existente con venta o alquiler. |
| `perdida` · Perdida | `perdida` | Cierre existente con motivo válido de Cubiko. |

### Persistencia y compatibilidad

1. Agregar de forma aditiva etapa, inicio de etapa, versión y vencimiento opcional de recontacto. Crear historial de movimientos con tenant, consulta, origen, actor, etapas anterior y nueva, instante, motivo, identificador de operación y referencia opcional al evento causante. Indexar por tenant, etapa, fecha e ID, y por consulta y fecha para lectura del historial.
2. Aplicar claves compuestas con tenant, políticas RLS y permisos mínimos al historial y a las tablas posteriores. Los permisos de lectura heredan la visibilidad efectiva de la consulta. El conteo, las búsquedas y los eventos deben aplicar el mismo límite. Proteger propiedades en borrador y datos internos.
3. Centralizar transiciones en un servicio transaccional. Bloquear los registros en el orden usado por toma y cierre, validar la asignación vigente y la versión esperada, escribir etapa y estado compatible, registrar el movimiento y publicar la invalidación después del commit. Mantener `LeadStatusHistory` para cambios de estado reales y resultados. Evitar dos entradas visibles por la misma acción.
4. Mantener `PATCH /v1/leads/:id` para clientes previos. Si el estado sigue siendo compatible, conservar la etapa específica. Traducir cambios legítimos de estado a su etapa segura. Respetar las restricciones actuales sobre chats activos. Las operaciones de cierre deben pasar por la lógica de `POST /v1/leads/:id/close`, que cierra conversaciones y cancela seguimientos. Corregir un cierre no duplica conversiones ni reactiva chats.
5. Migrar por lotes reanudables. Conservar ganadas y perdidas. Mapear en contacto a seguimiento y nuevas a para contactar, salvo evidencia de atención vigente por Martina. Marcar el inicio histórico desconocido como estimado, registrar la importación una vez y excluirla de tiempos y conversiones. Preservar fechas originales, responsables y tomas. No emitir avisos ni crear vencimientos retroactivos.
6. Probar primero con campos opcionales y lectura compatible. Comparar totales, filas pendientes y estados incompatibles por tenant. Endurecer restricciones cuando todos los escritores estén actualizados y la conciliación dé cero diferencias.

### Contratos propuestos bajo /v1

| Operación | Comportamiento esperado |
| --- | --- |
| `GET /leads/pipeline` | Filtros compartidos, totales autorizados, tarjetas, versión y cursor independiente por etapa. Registrar antes de `/leads/:id`. |
| `GET /leads/:id/actividad` | Historial paginado de eventos permitidos con identificador, origen y fecha estable. |
| `PATCH /leads/:id/etapa` | Destino, versión esperada, identificador de operación y motivo cuando aplique. Devuelve la tarjeta vigente. Rechaza cierres directos y etapas automáticas. |
| `POST /leads/:id/close` | Ampliar de forma compatible con versión e idempotencia para el tablero. Conservar operación, motivos, nota y corrección. |

Repetir la misma operación devuelve su resultado sin duplicar eventos. Reutilizar la clave con otro contenido o intentar mover una versión vencida produce conflicto. Ante dos movimientos simultáneos solo uno se confirma. Respetar la convención de acceso denegado y recurso invisible de la API actual.

**Salida** — Carga histórica ejecutable dos veces sin duplicar eventos de importación, ninguna diferencia en los cuatro estados, pruebas de concurrencia y permisos en dos tenants, clientes existentes operativos. Actualizar `docs/api-spec.md` y `docs/permisos-rls.md` al implementar.

## Fase 2 · Tablero integrado en Consultas

**Dashboard** — Trabajar en `src/app/(app)/consultas/page.tsx`, `src/components/leads/`, `src/lib/{queries,types}.ts` y `src/actions/leads.ts`. Mantener las llamadas al backend a través del servidor del panel.

- [x] Incorporar Tabla, Tarjetas y Pipeline, con preferencia independiente de Propiedades. Mantener filtros en la URL al cambiar de vista y al volver del detalle. Incorporar etapas a las filas y a las últimas consultas de Inicio.
- [x] Reutilizar la consulta filtrada del backend en las tres vistas. Cubrir texto, canal, estado, responsable, propiedad, clasificación, atención, sin tomar y exclusión del probador web. Añadir etapa y temperatura. Distinguir derivación pendiente de consulta sin tomar. Si se agrega un filtro de avance pendiente, aplicarlo también al tablero y a sus totales.
- [x] Entregar primero lectura. Cada columna lleva icono, nombre, cantidad, plegado, encabezado fijo y carga incremental con orden estable por fecha e ID. Mostrar cierres recientes de 30 días por defecto solo en el tablero, identificar el corte y permitir ver todos para conciliar con la lista. Evitar consultas individuales por tarjeta.
- [x] Mostrar identidad, canal, responsable, búsqueda principal, presupuesto y moneda cuando existan, propiedad, temperatura, próxima acción y antigüedad. Dar prioridad a atención pendiente y vencimientos. Usar texto además de color. Ofrecer estado vacío y datos desconocidos sin inventar valores.
- [x] Habilitar arrastre, menú Mover a y operación por teclado. Validar destinos en el servidor. Abrir el diálogo existente de `lead-estado-select.tsx` para cerrar. Cancelar, recibir un conflicto o perder permisos debe restaurar o retirar la tarjeta y actualizar los contadores.
- [x] Extender `bandeja-en-vivo.tsx` y la señal `bandeja.actualizada`. Reconsultar con permisos vigentes y reconciliar por ID y versión, conservando columnas cargadas, posición y foco. Tras reconexión, recuperar cambios omitidos. Una reasignación debe retirar la consulta del vendedor anterior.
- [x] En espacios reducidos mostrar una etapa seleccionable con contador y lista. Sin desplazamiento horizontal de pestañas ni dependencia del arrastre. Validar a 360, 768, 1024 y 1440 px, con la barra lateral abierta y cerrada.

**Salida** — Con iguales filtros y período, la suma de tarjetas coincide con el listado autorizado. Probar paginación, dos sesiones, reconexión, rechazo de movimientos, cierre y regreso desde detalle. Medir consultas SQL y tiempos contra la fase 0.

### Registro de la fase 2 · 18 de diciembre de 2026

Backend en `dev` sobre `3db8920` y dashboard en `dev` sobre `66714a0`. El motor conserva su contrato. La migración `20261218040000_pipeline_actualizaciones` extiende la señal de bandeja a perfiles y derivaciones. La API resuelve identificadores por columna y trae las relaciones de todas las tarjetas en grupo. El panel pide 12 tarjetas por etapa y revalida las páginas abiertas al recibir cambios.

| Muestra de Mirador | Listado | Detalle | Tablero con todos los cierres |
| --- | --- | --- | --- |
| 16 consultas originales, 4 etapas ocupadas | 10,6 ms / 14 | 15,0 ms / 15 | 34,6 ms / 22 |
| 24 consultas, 9 etapas ocupadas | 9,1 ms / 15 | 13,6 ms / 15 | 38,8 ms / 27 |

Cada celda indica mediana y cantidad de sentencias SQL por solicitud, incluidas autorización y transacciones. Medición con `npm run crm:medir -- --pipeline`. La referencia de la fase 0 no registraba cantidad de sentencias. El tablero incorpora más datos por tarjeta y lleva más tiempo que los 14,5 ms de la fase 1. El costo de seleccionar IDs crece por etapa ocupada. Estas mediciones locales no estiman la latencia con una cartera de producción.

**Reproducción** — Compilar el dashboard con `npm run build -- --webpack` y preparar una base de prueba local migrada con `npm run test:prepare` en backend. Ejecutar `npm run test:pipeline:e2e` después de Vitest, en serie. Usa Playwright con Chromium o el ejecutable definido en `CHROMIUM_PATH`. Crea una inmobiliaria de prueba con 14 consultas y levanta sus propios procesos de API y panel. Cubre paginación, dos sesiones, arrastre, teclado, cancelación, conflicto, cierre, reasignación, reconexión, regreso desde detalle y filtros. A 360 px usa el menú móvil. En los otros tres anchos alterna la barra lateral.

**Demo** — Para ver las 24 consultas en `/consultas?vista=pipeline&cierres=todos`, ingresar como administrador de Mirador. El 18 de diciembre hay 16 abiertas y los ocho cierres quedan fuera de los últimos 30 días. Solo la demo local usada para la revisión tiene habilitada la escritura. El seed conserva los permisos existentes. Las automatizaciones siguen apagadas. El control estricto de esa base usada detecta el evento de alquiler previo `cargo.generado`. La doble carga en una base limpia y el aislamiento A/B se verifican por separado.

## Fase 3 · Detalle, conversación y actividad

**Dashboard** — Reorganizar `src/app/(app)/consultas/[id]/page.tsx`, `lead-conversation.tsx`, `lead-perfil.tsx`, controles de asignación, notas y cierre.

1. Cabecera con identidad, canal, responsable, etapa y acciones permitidas. Mantener clasificación, vínculos a clientes, editar, tomar, liberar y corregir cierre según contexto.
2. Conversación principal y ficha lateral en escritorio. En tablet y móvil usar un resumen compacto expandible y mantener el compositor accesible con teclado abierto. Conservar acceso a la ficha completa y al historial.
3. Para consultas manuales y formularios, mostrar el mensaje de origen y las notas, junto con acciones válidas de contacto. Evitar duplicar el primer mensaje si ya está en el hilo. Usar el icono de WhatsApp existente. No mostrar envío interno ni controles de adjuntos si el canal carece de soporte.
4. Integrar mensajes, cambios de etapa, tomas, reasignaciones, avances y notas en orden cronológico, con indicación clara de actividad interna. Paginar por fecha e ID y cargar mensajes anteriores sin saltos. Respetar los límites de acceso entre conversaciones. Las notas internas nunca se envían al interesado.
5. Conservar el envío de texto real con clave de operación y asignación vigente, borrador durante actualizaciones, errores recuperables y estado de entrega. Al perder autorización, retirar los datos del hilo y bloquear envío. Mantener las restricciones del canal y el bloqueo al cerrar.

**Salida** — Recorrer un chat atendido por Martina, una derivación, una primera respuesta, una reasignación pendiente, una consulta manual, un formulario y un cierre. Abrir o leer nunca toma la consulta. El reintento envía una sola vez. El detalle sigue funcionando sin IA habilitada.

### Registro de la fase 3 · 18 de diciembre de 2026

Backend y dashboard en `dev`, sobre las mismas revisiones de la fase 2. Las migraciones `20261218050000_actividad_consulta` y `20261218051000_canal_disponible` incorporan la auditoría de reasignaciones manuales, las señales de notas y la consulta de disponibilidad del canal. El contrato del agente sigue igual.

El detalle usa `GET /leads/:id/hilo` en páginas de 30 eventos. El historial comercial de `/actividad` sigue disponible para consumidores anteriores. La ficha lateral se pliega cuando quedan menos de 55 rem de ancho en el contenido. Las notas se guardan con una acción independiente. El borrador de respuesta pertenece a la asignación actual, se conserva durante refrescos y se descarta al perder acceso.

**Validación local** — Ejecutar la suite de backend con PostgreSQL de prueba, compilar el panel y correr los recorridos por separado. `scripts/prueba-bandeja.mjs` usa el agente con un modelo y un transporte simulados. Comprueba la nota privada sin toma ni envío, la retirada del hilo tras reasignación, el borrador, el compositor a 360 px, la primera respuesta y el cierre. `scripts/prueba-pipeline.mjs` agrega casos de formulario, carga manual y 55 mensajes con carga hacia atrás. Al vincular un chat con una consulta manual o de formulario, se conserva el texto original salvo que coincida con el primer mensaje del interesado. Si cambia el ámbito de lectura, el panel descarta las páginas anteriores en la siguiente actualización. Los tests de API verifican acceso entre inmobiliarias, cursores de otro contexto, empates de fecha, idempotencia y rechazo del canal desconectado.

Para revisar Mirador, abrir a Ana Díaz (bot en pausa), Pablo Nieto (reasignación pendiente), Elena Navarro (respuesta y nota interna), Irene Ocampo (formulario) o César Ríos (manual). El seed mantiene los dos servicios automáticos apagados. El historial manual comienza con la migración y no inventa cambios previos.

## Fase 4 · Ficha rápida y Martina

**Puntos de integración** — Backend en `src/modules/agent/{ficha,resumen,busquedas,reacciones,oportunidades.routes}.ts`. Motor en `agent-ia/src/{ficha-tool,handoff-tool,turn,generator}.mjs`. Panel en `consultas/[id]/ficha/page.tsx` y `busquedas-martina.tsx`.

| Dato visible | Fuente y criterio |
| --- | --- |
| Busca, presupuesto y preferencias | Ficha vigente y búsqueda seleccionada. Mostrar la principal por defecto e indicar cuántas más existen. Mantener separados montos y monedas. |
| Situación y próximo paso | Usar `estado_conversacion` y `proximo_paso_sugerido`. Priorizar el compromiso registrado por el vendedor y distinguir sugerencia de fecha acordada. |
| Temperatura | Reutilizar `Conversation.temperatura` y `LeadTemperatura` de la conversación autorizada vigente. Ofrecer Fría, Tibia, Caliente o Sin evaluar. Es independiente de potencial/fantasma y de la etapa. |
| Propiedades | Distinguir propiedad de origen, recomendación, interés explícito, descarte y solicitud de visita. Conservar la cita y el mensaje que justifican cada reacción. |
| Falta saber | Calcular en backend los campos pertinentes aún desconocidos para la operación. Evitar preguntar por datos ya aportados o retirados explícitamente. |

- [x] Exponer un resumen liviano en el detalle y una proyección acotada para tarjetas. Mantener `GET /v1/leads/:id/ficha`, sus cursores y el historial completo. Para consultas sin hilo usar los datos de la consulta y aportes humanos autorizados.
- [x] Proponer `PATCH /v1/leads/:id/ficha` con campo permitido, valor, alcance de consulta o búsqueda, versión, motivo y acción de corregir o liberar. Verificar pertenencia y permiso del editor. Registrar versiones humanas con actor y fecha sin inventar un mensaje del interesado. Una corrección vigente prevalece sobre la extracción de Martina. Al liberarla se recupera la última evidencia válida.
- [x] Mantener la extracción incremental de `ficha-tool.mjs` con esquema estricto, cita e ID de mensaje del proveedor. Versionar cualquier extensión del contrato, actualizar productor y consumidor y probar ambos órdenes de despliegue. Distinguir inferencias del resumen de datos explícitos. Descartar evidencia ajena, ambigua o repetida. Evitar llamadas al modelo al abrir el panel.
- [x] Conservar `POST /v1/leads/:lead/busquedas/avances` para contacto, visita agendada, visita realizada y reserva. Vincular el avance con su conversación y oportunidad cuando corresponda. Proponer el movimiento al vendedor sin sobrescribir otras búsquedas. El motor carece de permiso para cerrar ventas o alterar correcciones humanas.
- [x] Probar dos búsquedas activas, cambio de presupuesto, retiro de un criterio, reacción ambigua, mensajes fuera de orden, corrección protegida y liberación. Simular fallo del motor y reintento de un turno.

**Salida** — La ficha rápida coincide con la completa para la misma búsqueda. Cada dato muestra procedencia verificable. Las correcciones sobreviven a nuevos turnos. El tablero funciona con valores ausentes y sin ejecutar el motor.

### Registro de la fase 4 · Ficha rápida

Backend y dashboard en `dev`. La rama local `dev` del agente parte de `43a8b2d`. El contrato de extracción sigue siendo el mismo. La herramienta exige fuentes del turno actual y el backend vuelve a validarlas. El modelo recibe los criterios efectivos y los retiros explícitos, sin las notas de auditoría. El resumen inferido queda separado de la corrección antes de guardar el perfil de una derivación.

Aplicar `20261218060000_ficha_humana` antes del backend. Desplegar el panel después de la API. El agente puede actualizarse independientemente. La edición se habilita por inmobiliaria mediante `crmFichaEditable`. Desactivarla impide nuevas ediciones y conserva el historial. El movimiento propuesto después de un avance exige además escritura del tablero y confirmación del vendedor.

La ficha rápida y la completa comparten la proyección y el selector de búsqueda. El panel muestra el valor, su procedencia desplegable y los datos pendientes. La temperatura usa la conversación vigente. El resumen de tarjetas consulta criterios y correcciones en grupo. La fecha de un compromiso pertenece a esa búsqueda. Una sugerencia no fija una fecha.

**Reproducción local** — Ejecutar `npm run test:prepare`, `npm run lint`, `npm run build` y `npm test` en backend. En el agente ejecutar `npm test` y en el panel `npm run lint`, `npm run test:google` y `npm run build -- --webpack`. Tras Vitest, ejecutar en serie los recorridos de bandeja y pipeline con la configuración de la fase 3.

**Piloto** — La edición se habilitó solo en Mirador local. El seed mantiene las preferencias de instalaciones ya creadas. Dos cargas de esa base con `--usada` en el verificador devolvieron la misma huella de filas y archivos.

| Carga | Huella |
| --- | --- |
| 1 | `8b991d89821f062ed8f94910620802b7b17720d2a0b7e71da48d0b40cace8217` |
| 2 | `8b991d89821f062ed8f94910620802b7b17720d2a0b7e71da48d0b40cace8217` |

Se mantuvieron los conteos por etapa de la matriz de 24 consultas. La demo usada conserva tres eventos de generación de cargos y un documento adicional, incluidos en la huella. El verificador estricto se ejecuta dos veces sobre una base limpia en `test/crm-mirador.test.ts`. Las pruebas de aislamiento de A/B pasaron antes y después. Los hilos de Mirador no tienen cuentas conectadas ni envíos de panel.

## Fase 5 · Seguimiento, recontacto y tareas

### Reglas operativas

| Evento | Acción propuesta | Protección |
| --- | --- | --- |
| Derivación pendiente | Mostrar Para contactar y plazo de asignación existente | No reiniciar el reloj al leer o refrescar. Conservar la reasignación vigente. |
| Falta de avance | Avisar al responsable según política | Evitar duplicar los avisos de derivación o seguimiento de Martina. |
| Silencio tras contacto | Sugerir Dormida o aplicar la política habilitada | Excluir visitas futuras, negociaciones activas, cierres y casos sin contacto efectivo. |
| Intento de recuperación | Registrar Recontacto y calcular vencimiento | Requerir envío confirmado o registro manual explícito. Abrir WhatsApp o correo no inicia un plazo. |
| Respuesta entrante | Cancelar el vencimiento y avisar al vendedor autorizado | Si estaba en Recontacto, pasar a Seguimiento. Si estaba Dormida, respetar el control actual del chat. |
| Vencimiento sin respuesta | Proponer pérdida por `sin_respuesta` | Cerrar solo con política explícita y comprobación final de actividad. No reabrir cierres al recibir mensajes tardíos. |

- [x] Revisar `handoff.worker.ts`, `followup.worker.ts`, `oportunidades.worker.ts` y `respuestas-vendedor.ts`. Separar recordatorios internos de envíos al cliente. No generar mensajes automáticos adicionales por mover una tarjeta. Respetar permisos de contacto, configuración del canal y horarios del tenant.
- [x] Procesar vencimientos por lotes con bloqueo, clave única por regla y ciclo, reintentos acotados y nueva validación de versión, actividad, asignación y cierre. Cancelar trabajos obsoletos. Probar carreras entre dos procesos, respuesta al límite y cierre manual.
- [x] Agregar vínculo opcional entre `TeamTask` y consulta del mismo tenant, con acceso desde ambos módulos. Mantener `dueDate` como fecha. Si se requiere una hora de visita, definir un instante adicional con zona horaria. Completar una tarea no confirma una visita ni cierra la consulta.
- [x] Mantener inicialmente la creación de tareas por admin en `src/modules/tasks/routes.ts`. Para que un vendedor cree las propias, proponer un permiso separado restringido a su consulta y a sí mismo, con RLS y pruebas. Impedir asociación con community o personas sin acceso. Ante reasignación, ocultar el vínculo y evitar datos privados en título, descripción y avisos.

**Salida** — Ensayo con reloj controlado en días hábiles y fines de semana. Cada ciclo produce como máximo un aviso de cada clase y ninguna acción sobre una consulta cerrada, reasignada o ya respondida.

### Implementación local en dev

Backend `3db8920` y panel `66714a0`, con cambios locales sobre las fases anteriores. Agente `43a8b2d` sin cambios de contrato en esta fase. Aplicar `20261218070000_crm_seguimiento` y `20261218071000_crm_invalidacion` antes de actualizar API y panel. Ambas migraciones se aplicaron en desarrollo y pruebas.

- Se conserva la derivación vigente. El registro de contacto manual al pasar de Para contactar a En seguimiento y los contactos aceptados inician ciclos. Los avances de contacto registrados en el hilo también renuevan el ciclo. La cola se limita a avisos internos para el responsable activo. Los envíos de Martina y las respuestas del vendedor conservan sus controles de canal.
- El piloto usa el calendario laboral de la instalación y 24 horas hábiles para el recordatorio de avance y el vencimiento de recontacto. A los siete días corridos de silencio se propone Dormida. La pérdida por `sin_respuesta` sigue requiriendo confirmación. Ajustes por inmobiliaria y preferencias individuales quedan en la fase 6.
- `crmEscritura` permite registrar un recontacto explícito con motivo. `crmAutomatizaciones` habilita los cambios por envío aceptado y respuesta. Para encolar y emitir hace falta además `crmAvisos`. Una respuesta a Dormida conserva la etapa y el control del hilo. Desactivar el piloto cancela los avisos pendientes. No se cargan ciclos retroactivos.
- Cada 30 segundos, dentro de horario laboral, se revisan hasta 50 vencimientos. El orden de bloqueo es conversación, consulta y plazo. Hay tres intentos en total, con esperas de cinco y diez minutos. Se revalida la situación comercial antes de emitir. Un aviso en la campana puede activar el push existente según las preferencias del destinatario.
- El admin crea tareas en el detalle. Se puede volver desde Tareas, editar la asignación o quitar el vínculo. La fecha es civil y no fija una hora de visita. Un eventual permiso `tareas_propias_crm` requeriría que creador, responsable y vendedor vigente coincidan, con validación en API y en la política de inserción. Queda fuera del piloto.
- Mirador conserva 20 tareas. La de visita de ventas.b apunta a CRM-04. No se habilitaron automatizaciones ni se crearon plazos ejecutables en la demo. Las dos cargas con fecha base 1 de diciembre de 2026, verificadas con `--usada`, conservaron los tres cargos y el documento extra preexistentes. A/B pasó antes y después. La prueba de instalación limpia repite la comprobación estricta.

| Carga | Huella de filas y archivos |
| --- | --- |
| 1 | `99a4f37016c7117ac5b67b8c8e69cd52bf19eca67884cf95da888cb2b018d0e6` |
| 2 | `99a4f37016c7117ac5b67b8c8e69cd52bf19eca67884cf95da888cb2b018d0e6` |

**Verificación** — Pasaron 543 pruebas de backend, 60 del agente y 4 del panel, junto con lint y compilación de backend y dashboard. El lint del panel conserva una advertencia previa en `vault-browser.tsx`. Una corrida intermedia detectó un aviso de prueba todavía pendiente. Se fijó el reloj del ensayo a partir de la última alta del lote y se comprobó que salieran ambos avisos simulados. El transporte de push de producción conserva su implementación.

Pasaron los recorridos de bandeja y tablero en Chromium. La prueba del tablero crea y completa una tarea desde una consulta y verifica que la etapa se conserve. Con `CRM_CAPTURAS` apuntando a un directorio local, `npm run test:pipeline:e2e` guarda `nueva-tarea.png` y `tareas-de-consulta.png` con datos de prueba. Queda pendiente validar los plazos con la inmobiliaria antes de habilitar el piloto.

## Fase 6 · Configuración, avisos y métricas

- [x] En **Configuración → Mi inmobiliaria → Gestión comercial**, permitir al admin definir horarios y plazos de cada regla, estado de activación y período visible de cierres. Mostrar un ejemplo del próximo vencimiento antes de guardar. Auditar cambios y aplicarlos a nuevos ciclos, sin disparar acciones retroactivas.
- [x] Propuesta inicial para el piloto — conservar el plazo actual de asignación de cada tenant. Probar recordatorio de avance a las 24 horas hábiles, sugerencia de pausa tras 7 días de silencio y vencimiento de recontacto tras 24 horas hábiles. Mantener el cierre automático apagado. La validación de estos valores con la inmobiliaria sigue pendiente antes de activar el piloto.
- [x] En **Mi inmobiliaria → Equipo** y **Mi perfil → Notificaciones**, separar canales habilitados por el administrador y preferencias individuales. Definir la combinación efectiva por tipo de aviso, dispositivo y destinatario autorizado. Mantener campana interna y aislar feedback, contratos y pagos.
- [x] Reutilizar `notifications`, el disparador `notifications_push` y el worker de push. Revisar el envío actual de correos de consultas para evitar duplicados. Respetar pausas y permisos antes de enviar. No invocar proveedores dentro de la transacción comercial ni incluir mensajes privados en notificaciones.
- [x] Ampliar las analíticas existentes con tiempo mediano por etapa completada, consultas pendientes, visitas confirmadas, tasa de recuperación y cierres por canal y vendedor. Contar consultas únicas por cohorte. Para recuperación, dividir ciclos con respuesta por ciclos resueltos de recontacto. Para éxito comercial, dividir ganadas por cierres válidos del período. Excluir importaciones, probador y datos sin tiempos confiables. Mostrar sin datos cuando falte denominador.
- [x] Mantener estadísticas globales para admin y el alcance actual de los vendedores. Conservar las definiciones existentes de primera respuesta y toma. Verificar que una corrección de cierre actualice el resultado sin sumar otro cierre.

**Salida** — Dos inmobiliarias con políticas distintas producen vencimientos, avisos y métricas propios. Los totales coinciden con la muestra de control y la configuración previa sigue funcionando con las capacidades apagadas.

### Evidencia de la fase 6 · 19 de diciembre de 2026

Backend `3db8920`, dashboard `66714a0` y agente `43a8b2d` en dev, con cambios locales de las fases previas. Se aplicó `20261219010000_gestion_comercial` en prueba y desarrollo. La política se resuelve en el backend y el agente mantiene su contrato.

- Configuración → Mi inmobiliaria → Gestión comercial permite simular plazos, cambiar reglas por versión y consultar las últimas revisiones. Los horarios usan el desplazamiento de la instalación. Una revisión de calendario conserva los vencimientos anteriores. Desactivar una regla cancela sus avisos pendientes. No se activaron automatizaciones ni cierres por silencio en Mirador.
- Equipo limita los canales de cada persona. Mi perfil permite elegir entre los habilitados. El push sigue requiriendo registro del dispositivo. Se comprobó el reparto de formularios y derivaciones con dobles de correo y push. Un correo de resultado incierto requiere conciliación manual para evitar repeticiones. Ver [contratos](api-spec.md) y [permisos](permisos-rls.md).
- La muestra limpia de 24 consultas produce 5 pendientes, una visita, un recontacto recuperado de uno resuelto y 4 ganadas en 8 cierres. La corrección de pérdida a ganada conserva un único cierre. La prueba de ciclos sucesivos comprueba una recuperación de dos y excluye el intento abierto.
- La demo local conserva las 16 importaciones verificadas por ID. El tablero sigue mostrando 24 consultas. Las métricas consideran 8, con una pendiente, una visita y una recuperación. Los 8 cierres son importados, por lo que éxito comercial aparece sin datos. Las dos pasadas con `--usada` conservaron tres cargos y un documento adicional. Huella de filas y archivos `cfa86a30b482be491b20b160fa3bff2d5569ca75f0f090204e9c1f7a386519b4`. Pasaron A/B antes y después.
- Backend con lint y build correctos. Suite completa de 547 pruebas y verificación final de 40 en cinco archivos tras ampliar los casos de derivación y recuperación. Agente con 60 pruebas. Panel con 4 pruebas de Google y build webpack correcto. Lint del panel conserva el aviso previo de `vault-browser.tsx`.
- Chromium completó bandeja y tablero. El recorrido de configuración guarda una revisión, actualiza canales y comprueba analíticas y preferencias del vendedor. Verifica 360, 768 y 1440 px. Con `CRM_CAPTURAS` se generan `gestion-comercial.png`, `gestion-movil.png` y `metricas.png` en la carpeta indicada.

## Seed transversal · Inmobiliaria Mirador Demo

**Archivos** — `prisma/demo-inmobiliaria/{fixtures,local,media}.ts`, `scripts/seed-inmobiliaria-demo.ts`, `scripts/verify-inmobiliaria-demo.ts` y `scripts/verify-demo.ts`. Mantener la prueba A/B independiente. Separar los nuevos escenarios en un archivo específico dentro de `prisma/demo-inmobiliaria/`.

### Escenarios mínimos propuestos

Conservar los 16 IDs originales, cuatro por canal y cuatro por estado. Proyectar las cuatro nuevas en Para contactar, las cuatro en contacto en Seguimiento y las ocho cerradas en sus resultados correspondientes. Conservar el formulario web sin referencia artificial y la consulta manual sin conversación inventada. Añadir ocho consultas identificadas con claves estables independientes del estado.

| Caso nuevo | Canal | Etapa final | Evidencia para la demo |
| --- | --- | --- | --- |
| CRM-01 | WhatsApp | Con Martina | Hilo simulado en atención automática, sin vendedor habilitado. |
| CRM-02 | Instagram | Para contactar | Derivación pendiente y asignación sin tomar. |
| CRM-03 | WhatsApp | En seguimiento | Respuesta humana, dos búsquedas, presupuesto corregido y propiedad descartada. |
| CRM-04 | Instagram | Visita | Pedido seguido de confirmación, avance y tarea asociada. |
| CRM-05 | Web | Negociación | Formulario, toma, notas de negociación y próximo paso. |
| CRM-06 | Manual | Dormida | Último contacto documentado sin respuesta. |
| CRM-07 | WhatsApp | Recontacto | Envío histórico confirmado, sin trabajo saliente pendiente. |
| CRM-08 | Instagram | En seguimiento | Recontacto respondido, historial del cambio y vencimiento cancelado. |

**Control para una instalación limpia** — 24 consultas. Por canal, 7 de WhatsApp, 7 de Instagram, 5 web y 5 manuales. Por estado, 6 nuevas, 10 en contacto, 4 ganadas y 4 perdidas. Por etapa, 1 con Martina, 5 para contactar, 6 en seguimiento, 1 visita, 1 negociación, 1 dormida, 1 en recontacto, 4 ganadas y 4 perdidas. Comparar como administrador con todos los cierres visibles. Cubrir las tres temperaturas y el valor desconocido.

### Evolución y verificación

1. **Fases 0 y 1** — Versionar los casos y sus resultados esperados. Reutilizar el generador de IDs, la fecha base guardada en el tenant, el bloqueo transaccional y las protecciones de `localOwner()`. Mantener el anclaje de fechas al repetir y ordenar los eventos desde el alta hasta la etapa final. No sobrescribir trabajo manual, regenerar contraseñas ni borrar archivos de una demo usada.
2. **Fases 2 y 3** — Cargar las historias de conversación, mensajes, asignaciones y notas que correspondan con identificadores ficticios, relaciones válidas y sin credenciales. Usar transporte simulado para ensayos interactivos. Mantener `agentEnabled` y `followupEnabled` apagados en Mirador, sin envíos, webhooks, avisos externos ni tareas programadas ejecutables. El hilo de bot representa una instantánea. Probar procesamiento real del código con dobles en una base de prueba separada.
3. **Fases 4 a 6** — Incorporar cambios de ficha con referencias a mensajes, propiedades compartidas, reacciones, búsquedas, oportunidades, avances y correcciones. Vincular una tarea de visita compatible de las 20 originales o versionar el total si se añade otra. Mantener cinco usuarios, ocho propiedades con portada, tres contratos activos, uno vencido, cuatro carpetas, cuatro PDF y tres entradas de feedback.
4. **Verificador** — Sustituir la suposición de cuatro consultas totales por canal por comprobaciones separadas del conjunto original y la ampliación. Verificar IDs y relaciones por API y con rol runtime sujeto a RLS. Extender la huella a las tablas nuevas, incluyendo eventos derivados y colas. Comparar también objetos físicos. Mantener el control estricto en una instalación limpia. En una demo usada, informar diferencias previas por separado sin omitir fallas ni eliminar datos.
5. **Prueba de repetición** — En entorno local compatible, ejecutar `npm run seed:inmobiliaria-demo` y `npm run seed:inmobiliaria-demo:verify`, guardar huella y conteos, repetir ambos comandos con la misma fecha y comparar. Exigir igualdad exacta y cero duplicados, incluso en mensajes, historial, tareas y avisos. Ejecutar `npm run seed:verify` con los fixtures A/B antes y después. Ensayar por separado actualización desde la versión de 16 consultas e interrupción a mitad de carga.

## Fase 7 · Pruebas, despliegue y reversión

### Matriz mínima de validación

| Área | Ensayo y resultado esperado |
| --- | --- |
| Backend | Ampliar `test/crm.test.ts`, `test/bandeja-comercial.test.ts`, `test/martina-ficha.test.ts` y pruebas de RLS. Incluir migración, movimientos, cierres, concurrencia y políticas. Ejecutar lint, build y `npm test` con base de prueba migrada. |
| Dashboard | Ejecutar `npm run lint` y `npm run build`. Recorrer las tres vistas en los cuatro anchos, teclado, modo oscuro, filtros, estados vacíos, errores y borradores. |
| Agente | Ejecutar `npm test` en `agent-ia` con contratos versionados, respuestas simuladas y sin conexiones reales. Validar evidencia, consumo por turno, permisos y reintentos. |
| Integración | Ampliar `scripts/prueba-bandeja.mjs` y ejecutar `npm run test:bandeja:e2e` en la base local de prueba. Simular dos navegadores, pérdida de acceso, reconexión, envío, visita, cierre y recuperación. |
| Seguridad | Probar acceso cruzado por ID, búsqueda, totales, cursores, historial, tareas y eventos. Community sin CRM. Vendedor anterior sin acceso al chat tras reasignación. Admin limitado a su inmobiliaria. |
| Demo | Adjuntar las dos huellas, conteos por etapa, resultados A/B y evidencia de cero salidas externas. Probar con fecha fija para que el corte de 30 días no altere el resultado. |

### Activación gradual

1. Ensayar respaldo y restauración, migrar de forma aditiva y desplegar primero la API compatible. Validar la lectura de datos previos y nuevos y conciliación antes de habilitar escrituras. Desplegar el motor compatible y el panel con las nuevas capacidades ocultas.
2. Habilitar lectura para usuarios internos. Comparar permisos, conteos y latencia con la fase 0. Habilitar movimientos, detalle y ficha en una inmobiliaria piloto. Activar reglas primero en simulación, revisando a quién afectarían y cuándo.
3. Medir conflictos, demoras, fallos de envío, movimientos repetidos, trabajos vencidos y discrepancias de estado. No registrar nombres, teléfonos, mensajes, citas ni credenciales en telemetría. Detener la ampliación ante fugas, envíos duplicados o diferencias de conciliación.
4. **Reversión** — Suspender automatizaciones y reclamos de trabajos nuevos, invalidar pendientes afectados y desactivar escritura del tablero. Volver a tabla, tarjetas y detalle previo. Mantener la API compatible, las columnas y el historial. Conciliar cambios producidos por clientes anteriores antes de reactivar. No revertir eventos comerciales confirmados mediante borrados masivos.

**Criterio de cierre** — Registrar por fase revisión de cada repositorio, migraciones aplicadas en prueba, resultados, capturas de UI y riesgos abiertos. Ampliar el piloto cuando las verificaciones de aislamiento, mensajería, idempotencia, compatibilidad y reversión estén completas.

### Registro de la fase 7 · 19 de diciembre de 2026

**Alcance** — Validación local en `dev` sobre backend `3db8920`, dashboard `66714a0` y agente `43a8b2d`, con el trabajo local acumulado de las fases previas. El agente conserva su contrato. [Guía de despliegue, monitoreo y reversión](operacion-crm.md). No se activaron reglas ni envíos para clientes reales.

**Migración y piloto** — La base de prueba tiene 122 migraciones. Se restauró un respaldo sintético de las primeras 111 en otra base temporal y se aplicaron las once que van de `20261218010000_crm_etapas` a `20261219010000_gestion_comercial`. La fase 7 no agrega migraciones. Se importaron ocho consultas sin alterar fechas, responsables, estados ni avisos. El rol de aplicación vio cuatro de las ocho. Dos conciliaciones procesaron cero filas. La prueba de activación, pausa, doble reversión, cierre compatible y reactivación mantuvo la otra inmobiliaria intacta y no reabrió plazos cancelados.

**Verificación** — Backend con lint, compilación y 553 pruebas en 76 archivos. Agente con 60 pruebas simuladas. Dashboard con cuatro pruebas de Google, compilación con webpack y lint sin errores, con la advertencia previa de `vault-browser.tsx:52`. Chromium completó bandeja y tablero con dos sesiones. Se verificaron pérdida de acceso tras reasignar, aislamiento de cursores y actividad, reconexión durante un recontacto, borrador conservado, envío único, visita, teclado, conflicto de cierre, tareas, preferencias y retorno al detalle clásico. La prueba móvil controla además que las etiquetas quepan dentro de la tarjeta.

**Muestra de referencia** — Se reconstruyeron las 16 consultas originales antes de ampliar a 24. Ambos administradores vieron 16, los vendedores 6 y 10, Community recibió 403. Se mantuvieron cuatro por canal, cuatro por estado y cuatro sin tomar. Medianas de diez lecturas después de una de calentamiento en la API local. Las dos corridas de fase 7 usaron Vitest y la base de prueba.

| Ruta | Fase 0 | Fase 2 con 16 | Fase 7 completa | Fase 7 aislada | Sentencias fase 7 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Listado | 8,0 ms | 10,6 ms | 9,4 ms | 17,9 ms | 14 |
| Detalle | 11,9 ms | 15,0 ms | 14,9 ms | 14,8 ms | 15 |
| Tablero | Sin tablero | 34,6 ms | 45,1 ms | 42,2 ms | 23 |

El tablero ejecutó una sentencia más que en la fase 2. Los tiempos aumentaron frente a las referencias y el listado varió entre corridas. Antes de ampliar el piloto, medir bajo carga representativa en el mismo entorno, revisar el costo de las consultas y contrastar las demoras de trabajos y envíos con los proveedores. La prueba local no mide la red ni la entrega real.

**Mirador local** — Fecha base `2026-12-01`, verificación con `--usada` en ambas pasadas. Se conservaron tres cargos y un documento previos. La huella ahora incluye plazos y correos. La suite también verificó una base limpia y la recuperación de una carga interrumpida de 16 a 24 sin cambiar fechas ni duplicar consultas. Los verificadores de demo-a, demo-b y aislamiento RLS pasaron antes y después.

| Pasada | Huella de filas y archivos | Intentos de salida |
| --- | --- | ---: |
| 1 | `1f11f96586933f17b31f1c721a6a6207bd55351be078b5fbc0192aac78561024` | 0 |
| 2 | `1f11f96586933f17b31f1c721a6a6207bd55351be078b5fbc0192aac78561024` | 0 |

En las dos cargas se verificaron 24 consultas en nueve etapas, con 1 con agente, 5 para contactar, 6 en seguimiento, 1 visita, 1 negociación, 1 dormida, 1 recontacto, 4 ganadas y 4 perdidas. Se verificaron los canales, webhooks, push, operaciones de envío y correos CRM sin salidas. El plazo de la consulta recuperada quedó cancelado. La simulación de Mirador devolvió cero diferencias y mantuvo apagados avisos y automatizaciones.

**Capturas de Chromium** — Datos sintéticos de los recorridos de integración. Se probaron búsqueda, filtros, estados vacíos y las tres vistas en cuatro anchos.

| Ancho | Tabla | Tarjetas | Pipeline |
| ---: | --- | --- | --- |
| 360 px | [Tabla](evidencias/crm-fase-7/tabla-360.png) | [Tarjetas](evidencias/crm-fase-7/cards-360.png) | [Pipeline](evidencias/crm-fase-7/pipeline-360.png) |
| 768 px | [Tabla](evidencias/crm-fase-7/tabla-768.png) | [Tarjetas](evidencias/crm-fase-7/cards-768.png) | [Pipeline](evidencias/crm-fase-7/pipeline-768.png) |
| 1024 px | [Tabla](evidencias/crm-fase-7/tabla-1024.png) | [Tarjetas](evidencias/crm-fase-7/cards-1024.png) | [Pipeline](evidencias/crm-fase-7/pipeline-1024.png) |
| 1440 px | [Tabla](evidencias/crm-fase-7/tabla-1440.png) | [Tarjetas](evidencias/crm-fase-7/cards-1440.png) | [Pipeline](evidencias/crm-fase-7/pipeline-1440.png) |

También se registraron [detalle clásico tras revertir](evidencias/crm-fase-7/detalle-clasico.png), [gestión comercial](evidencias/crm-fase-7/gestion-comercial.png) y [métricas](evidencias/crm-fase-7/metricas.png).

## Decisiones de producto para el piloto

| Momento | Decisión | Opción inicial recomendada |
| --- | --- | --- |
| Antes de habilitar movimientos | ¿Cuándo avanza una consulta tomada? | Al confirmar el primer contacto o registrarlo explícitamente. La toma conserva su significado actual. |
| Antes de habilitar ficha editable | ¿Quién puede corregir y desbloquear un dato? | Admin y vendedor con permiso efectivo de gestión, con auditoría por campo y búsqueda. |
| Antes de habilitar tareas | ¿El vendedor puede crear una tarea propia? | Empezar con el permiso actual de admin y evaluar la ampliación acotada. |
| Antes de activar reglas | ¿Cuándo se pausa, recupera o cierra una consulta? | Probar primero sugerencias y plazos por inmobiliaria. Exigir confirmación para cerrar por silencio. |
