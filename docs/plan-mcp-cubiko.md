# Plan de implementación del MCP de Cubiko

**Estado:** propuesta de desarrollo · **Fecha:** 1 de diciembre de 2026 · **Responsable funcional:** administrador de una inmobiliaria.

El objetivo es que un administrador conecte Grok, Claude o Codex a Cubiko y pueda consultar su cartera, preparar propiedades y contratos, y autorizar operaciones concretas de alquiler. El primer recorrido debe responder «¿Qué propiedades no recibieron consultas este mes y qué contratos vencen en los próximos 60 días?». El recorrido completo agrega «Prepará el contrato de esta propiedad» y «Registrá el cobro de este período», con el resultado visible en el panel.

**Complejidad global alta.** La lectura reutiliza consultas existentes. El mayor trabajo está en delegar la identidad del administrador, extraer operaciones hoy implementadas en rutas HTTP y conservar su comportamiento cuando el panel y un agente actúan al mismo tiempo. Conviene entregar la consulta de cartera antes de habilitar escrituras. Cada fase tiene su propia condición de salida.

## 1. Punto de partida

El relevamiento corresponde al código local. Para planificar el despliegue hay que identificar la revisión y las migraciones aplicadas en cada ambiente.

| Área | Qué existe | Qué hay que modificar o agregar |
| --- | --- | --- |
| Acceso | El panel valida sesión, rol, usuario activo, inmobiliaria y versiones de autorización. Las claves de integración representan sistemas y tienen los permisos `export:read`, `agent:read` y `agent:write`. [Autenticación](../src/middleware/auth.ts) · [Permisos de integración](../src/lib/scopes.ts) | Incorporar autorización delegada individual, revocación y permisos específicos del MCP. Compartir la verificación del estado de cuenta con el panel. |
| Estado comercial | Hay indicadores por período, comparaciones, inventario disponible y consultas por propiedad. [Servicio](../src/modules/analytics/service.ts) · [Consultas](../src/modules/analytics/repo.ts) | Compartir la validación de filtros y seleccionar los indicadores que responden a cada pregunta. |
| Propiedades | Los servicios listan, cargan, editan y cambian estados. La API valida completitud y responsable. El alta HTTP toma `disponible` como valor predeterminado. [Rutas](../src/modules/properties/routes.ts) · [Servicio](../src/modules/properties/service.ts) | Agregar herramientas con campos permitidos, alta explícita en borrador y publicación confirmada. |
| Alquileres | El resumen incluye contratos, ocupación, cobrado, saldo y cargos vencidos. Hay listado por vencimiento, alta, edición y activación de contratos. El registro de cobros usa transacciones y una clave de idempotencia. [Resumen](../src/modules/rentals/summary.ts) · [Contratos](../src/modules/rentals/contracts.ts) · [Cobros](../src/modules/rentals/payments.ts) | Extraer la lógica necesaria de las rutas. Preparar respuestas breves, borradores controlados y confirmación de operaciones sensibles. |
| Agente comercial | Tiene búsqueda de catálogo, detalle y operaciones sobre conversaciones con credenciales de integración. [Rutas del agente](../src/modules/agent/routes.ts) | Crear una entrada administrativa independiente en Express. Conservar el contrato y los permisos del agente comercial. |

## 2. Entregas, complejidad y dependencias

| Fase | Entrega verificable | Complejidad y motivo | Depende de |
| --- | --- | --- | --- |
| 0 | Identidad pública y ambientes definidos | **Baja** para nombre y configuración. Un cambio de dominio del panel sería una migración aparte. | Decisión sobre URL y proveedor de autorización |
| 1 | Un administrador conecta y revoca un cliente MCP | **Alta**. Cruza identidad, autorización, protocolo, panel y base de datos. | 0 |
| 2 | Consultas de estado general, propiedades y alquileres | **Media**. Las consultas existen, pero difieren en períodos, filtros y alcance de los totales. | 1 |
| 3 | Alta y edición de borradores desde un agente | **Media-alta**. Hay que compartir transacciones y evitar publicaciones, activaciones o duplicados accidentales. | 2 |
| 4 | Publicación, activación y registro de cobros confirmados | **Alta**. Hay efectos públicos, contractuales y contables, además de concurrencia con el panel. | 3 |
| 5 | Piloto verificable desde Grok, Claude y Codex | **Media**. Requiere cuentas habilitadas, HTTPS, pruebas reales y reversión por inmobiliaria. | Se puede pilotear lectura tras 2. La aceptación completa requiere 4. |

El alcance inicial comprende al rol `admin` de una inmobiliaria. Las renovaciones, rescisiones, ajustes, liquidaciones, anulaciones y eliminaciones siguen disponibles por los circuitos que ya ofrece Cubiko. Para incorporarlas al MCP habrá que definir en una entrega posterior su permiso, vista previa, efecto y prueba de reversión o compensación.

## 3. Fase 0 · Nombre público y decisiones de despliegue

- Usar **Cubiko** en el listado de herramientas, consentimiento, conexión y revocación. Elegir una URL HTTPS estable con ruta `/mcp`, controlada por la plataforma. Registrar por ambiente la URL pública, el emisor OAuth y el recurso al que se destinan los tokens.
- Elegir un servidor de autorización con soporte para código de autorización y PKCE. Documentar cómo vincula la identidad con el usuario autenticado de Cubiko y cómo se identifica cada cliente. Probar el método de registro que admite cada uno antes de fijar la configuración productiva.
- Coordinar el trabajo del panel en su propio repositorio. Allí se reutilizarán la sesión, los componentes shadcn/ui y los patrones de cuentas e integraciones. El cambio de nombre de paquetes, archivos históricos y servicios internos puede hacerse después. Los registros de inmobiliarias mantienen su identidad.

**Se acepta cuando** los responsables pueden completar una ficha por ambiente con URL, emisor, recurso, clientes y responsable de despliegue, y el recorrido de autorización muestra Cubiko. Si cambia el dominio de acceso al panel, planificar por separado cookies, redirecciones de login y passkeys ligadas al dominio.

## 4. Fase 1 · Conexión, autorización y auditoría

**Cambios en backend.** Montar `/mcp` en [la aplicación Express](../src/app.ts), antes del manejador 404. Crear un módulo `src/modules/mcp/` para transporte, catálogo de herramientas y adaptación de entradas y salidas. Usar el SDK oficial compatible con el runtime del proyecto y fijar su versión en el lockfile. Servir MCP por Streamable HTTP. Publicar los metadatos de recurso protegido y el mecanismo de descubrimiento del emisor. Verificar inicialización, listado de herramientas y llamada desde un cliente antes de incorporar escrituras. [Transporte MCP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [Autorización MCP](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

**Recorrido del administrador.** El cliente abre el consentimiento de Cubiko. El administrador inicia sesión con el flujo vigente, ve la inmobiliaria, el cliente y las acciones solicitadas, y autoriza. El cliente recibe un token para ese recurso. En el panel, «Conexiones de IA» permite identificar y revocar una conexión. Una ampliación de permisos vuelve a solicitar consentimiento.

**Control por llamada.** Validar emisor, audiencia, vencimiento, conexión vigente y permisos concedidos. Resolver en servidor usuario, inmobiliaria y rol actual, incluyendo suspensión, baja y versiones de autorización. Aplicar la intersección entre rol, permisos y funciones habilitadas al listar **y** al ejecutar herramientas. Ejecutar los servicios con el contexto RLS usado por Cubiko. Las entradas de herramientas excluyen `tenantId`, rol y usuario actuante. Mantener la autenticación por cookie y el control CSRF en los recorridos del panel.

**Persistencia y operación.** Agregar migraciones para conexiones y auditoría en [Prisma](../prisma/schema.prisma). Asociar cada conexión a usuario, inmobiliaria, identificador de cliente, permisos, fechas y revocación. El emisor administra el ciclo de vida de sus credenciales. Guardar para cada llamada identificador de correlación, herramienta, actor, cliente, inmobiliaria, resultado, duración y referencia del registro cuando corresponda. Excluir tokens, texto libre, documentos y respuestas completas de los logs. Proteger tablas de negocio y conexiones con políticas por inmobiliaria y probarlas con el rol de aplicación.

**Se acepta cuando** dos administradores de dos inmobiliarias conectan cuentas separadas. Revocar una conexión, desactivar al administrador o suspender la inmobiliaria impide la siguiente llamada, incluso con un token aún vigente. Un vendedor, usuario de portal, superadmin o poseedor de una clave comercial no obtiene acceso al MCP administrativo. Se puede rastrear una llamada a partir de su identificador.

## 5. Fase 2 · Consultas rápidas y significado de las cifras

| Herramienta propuesta | Entradas y resultado | Permiso propuesto |
| --- | --- | --- |
| `resumen_inmobiliaria` | Período comercial y zona horaria. Devuelve consultas, inventario disponible, contratos vigentes, ocupación, cobro mensual, saldo pendiente y cantidad de cargos vencidos. Indica el período o corte de cada grupo y separa importes por moneda. | `resumen:leer` |
| `buscar_propiedades` y `ver_propiedad` | Filtros de inventario o ID. Lista paginada y ficha administrativa reducida con título, estado, operación, precio y moneda. | `propiedades:leer` |
| `propiedades_sin_consultas` | Fechas y zona horaria. Devuelve propiedades disponibles sin consultas en ese período, total y detalle ordenado. | `propiedades:leer` |
| `contratos_por_vencer` y `consultar_saldo` | Días hasta el vencimiento o ID del contrato. Devuelve contratos vigentes con fecha final, o cargos, período, moneda, saldo y vencimiento del contrato seleccionado. | `alquileres:leer` |

**Implementación.** Extraer los filtros validados de [Analítica](../src/modules/analytics/routes.ts) y las consultas compartidas de [Resumen de alquileres](../src/modules/rentals/summary.ts). Mantener los esquemas de respuesta de las rutas actuales. En el resumen MCP pedir agregados, evitando construir toda la vista del panel. Para los detalles usar selección explícita de campos, límite y paginación reproducible. No enviar llaves, instrucciones de visita, detalle de garantías, documentos privados ni credenciales al modelo. [Reglas de propiedades](../CLAUDE.md)

**Tres casos de aceptación con datos conocidos**

1. Una propiedad con una consulta el mes pasado y ninguna este mes aparece en «sin consultas este mes». El indicador histórico del resumen comercial cuenta disponibles que nunca tuvieron consultas. Usar las consultas por período de `idleProperties` y `idlePropertiesCount` para responder la primera pregunta. Probar también que un total mayor al tamaño de página se informa completo.
2. Pedir un resumen del mes pasado devuelve los flujos comerciales de ese rango. El inventario indica su corte actual y el cobro mensual del resumen de alquileres indica su propio mes. Identificar la cantidad de cargos vencidos y el saldo pendiente por separado. Los importes ARS y USD conservan su moneda y precisión.
3. Pedir contratos a 60 días usa el filtro `vence_en_dias` del listado. El resumen actual incluye una muestra con límite de filas. Probar el primer y último día del intervalo, una segunda página y una cartera vacía. Comparar contra el panel con las mismas fechas, identidad y datos.

## 6. Fase 3 · Crear y editar borradores

**Propiedades.** Agregar `crear_borrador_propiedad` y `editar_borrador_propiedad` con el permiso `propiedades:borradores`. Reutilizar validación de título, tipo, operación, precio y responsable activo de la inmobiliaria. Fijar `estado = borrador` en el servidor y limitar los campos editables. Devolver ID, estado y campos faltantes para publicar. La edición verifica dentro de la operación que la propiedad siga en borrador.

**Contratos.** Agregar `crear_borrador_contrato` y `editar_borrador_contrato` con `alquileres:borradores`. Extraer de [las rutas de contratos](../src/modules/rentals/contracts.ts) el alta y la edición transaccionales para usarlas desde REST y MCP. Empezar por propiedad y personas existentes, con búsqueda acotada de candidatos de la misma inmobiliaria para resolver nombres ambiguos. Mostrar inmueble, partes, vigencia, importe, moneda y día de pago. El alta actual también puede marcar la propiedad como administrada y admite activación en el mismo pedido. Informar el primer efecto y excluir el parámetro de activación, la creación implícita de personas y los campos fuera del alcance del piloto.

**Reintentos.** Persistir una clave de operación estable con actor, inmobiliaria, herramienta, huella de entradas y resultado. Reservar la clave y efectuar la escritura de forma atómica. Repetir la misma solicitud devuelve el ID original. Reutilizar la clave con otro contenido devuelve conflicto. Al editar, comprobar la versión revisada para detectar cambios concurrentes del panel.

**Se acepta cuando** el administrador puede retomar ambos borradores desde el panel. Dos llamadas simultáneas con la misma clave generan un solo registro. Una edición concurrente devuelve un conflicto recuperable. Intentar usar una relación de otra inmobiliaria deja ambas carteras intactas. El borrador de propiedad queda fuera del catálogo público y de los webhooks de publicación.

## 7. Fase 4 · Acciones confirmadas

| Operación | Qué debe ver el administrador antes de aprobar | Qué reutilizar y cómo verificar |
| --- | --- | --- |
| Publicar propiedad · `propiedades:publicar` | Propiedad, precio, moneda, estado actual y visibilidad resultante. | Usar el cambio de estado y reglas de completitud. Con datos faltantes, informar los campos. Una publicación correcta produce el evento de dominio correspondiente una sola vez. |
| Activar contrato · `alquileres:activar` | Inmueble, partes, fechas, importe y moneda. | Usar la activación transaccional. Probar un contrato vigente incompatible y verificar que activar un contrato de una propiedad en borrador conserve la privacidad del inmueble. |
| Registrar cobro · `cobros:registrar` | Contrato, cargos y períodos, saldo previo, importe, moneda, fecha, medio de pago y distribución del cobro. | Usar `recordBatch` con la clave de la operación. Verificar el cobro, su aplicación, el nuevo saldo y la actividad contra el panel. [Registro de cobros](../src/modules/rentals/payments.ts) |

**Confirmación común.** La herramienta prepara una operación pendiente y devuelve una vista previa y un enlace al panel. El administrador revisa allí los datos exactos y aprueba con su sesión. El backend vincula la operación al usuario, inmobiliaria, cliente, parámetros, versión y vencimiento. El agente puede consultar el resultado. La aprobación humana ocurre en Cubiko y la ejecución revalida permisos y estado dentro de la transacción. Un cambio de precio, estado o saldo desde la vista previa exige actualizarla. Registrar la escritura y su auditoría de manera atómica, conservando los eventos de dominio existentes.

**Se acepta cuando** abandonar o dejar vencer una propuesta produce cero cambios de negocio. Aprobar dos veces o perder la respuesta después de confirmar produce un solo efecto y devuelve un resultado recuperable. Con un importe mayor al saldo, un contrato incompatible o una propiedad incompleta, el panel y el MCP aplican la misma regla y el registro indica el motivo.

## 8. Fase 5 · Pruebas, piloto y reversión

| Verificación | Evidencia para cerrar la entrega |
| --- | --- |
| Regresión del backend | Ejecutar `npm run lint`, `npm run build` y `npm test` con la base de pruebas preparada. Extender los casos de [analítica](../test/analytics.test.ts), [resumen](../test/rental-summary.test.ts), [propiedades](../test/form-unico-api.test.ts), [contratos](../test/rental-contracts.test.ts) y [cobros](../test/rental-payments.test.ts). Conservar las respuestas REST que consume el panel. |
| Aislamiento y permisos | Probar dos inmobiliarias con títulos y montos distinguibles. Cubrir totales, páginas, detalle por ID, relaciones, borradores, propuestas de confirmación y revocación. Un administrador de A obtiene exclusivamente resultados de A. El permiso de lectura rechaza cada escritura incluso si se llama por nombre directamente. [Pruebas de límites por inmobiliaria](../test/tenant-boundaries.test.ts) |
| Interoperabilidad | Con datos de prueba en HTTPS ejecutar en **Grok, Claude y Codex** el alta de conexión, consentimiento, descubrimiento, resumen, consulta de vencimientos, borrador, aprobación y revocación. Registrar cliente, versión o superficie, fecha y resultados. Una prueba con el SDK cubre el protocolo. La compatibilidad de cada cliente se declara al completar su recorrido real. [Grok](https://docs.x.ai/grok/connectors) · [Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) · [Codex](https://developers.openai.com/codex/mcp/) |
| Rapidez y diagnóstico | Medir tiempo del backend por herramienta con una cartera representativa y consultas repetidas. Como objetivo inicial de piloto, proponer p95 ≤ 2 s para el resumen, excluyendo red del cliente y generación del modelo. Registrar tamaño de cartera, concurrencia, muestra, errores y percentil observado antes de habilitar más inmobiliarias. |
| Reversión | Aplicar migraciones aditivas con backup y restauración probada. Habilitar por inmobiliaria en el orden lectura, borradores y acciones confirmadas. Ensayar apagar escrituras con una propuesta pendiente, revocar la conexión y seguir operando desde el panel. Conservar la auditoría y los movimientos válidos ya confirmados. |

**Cierre del piloto.** Guardar la revisión desplegada, las migraciones aplicadas, la matriz de pruebas por cliente y un recorrido reconciliado con el panel. El piloto de lectura se considera exitoso cuando las cifras coinciden y el aislamiento está probado. La gestión completa se declara exitosa cuando, además, el administrador crea y edita borradores, publica una propiedad, activa un contrato y registra un único cobro verificable después de un reintento. El responsable de operación debe poder identificar quién autorizó cada cambio y deshabilitar el conector de una inmobiliaria de forma independiente.
