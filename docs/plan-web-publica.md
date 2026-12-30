# Cubiko · Plan de adaptación de la web pública inmobiliaria

**Estado** — Fases 0 a 9 implementadas y ensayadas en local en dev. Pendientes el piloto autorizado y las mediciones de campo. Este documento vive en el backend porque la publicación, el inventario, los permisos y el ingreso de consultas atraviesan varios repositorios.

## Objetivo

Que un administrador pueda preparar, previsualizar y publicar una web con identidad propia desde **Mi sitio web**. Que un visitante pueda buscar, comparar, consultar o pedir una tasación desde el celular. Que el equipo reciba la intención, la propiedad y el contexto correctos en Consultas, con intervención opcional de Martina.

Usar como referencia de interacción la [portada de Lamelas](https://www.inmobiliarialyc.com.ar/), su [catálogo filtrado](https://www.inmobiliarialyc.com.ar/propiedades?op=alquiler&tipo=departamento) y una [ficha de alquiler](https://www.inmobiliarialyc.com.ar/propiedades/alquiler-departamento-3-dormitorios-zona-parque-9-de-julio-6db49c64). Diseñar componentes propios con marca, fotografías, textos y canales de cada inmobiliaria. Mantener Next.js, HTML inicial rastreable y las rutas `/s/[slug]`. La SPA de `legacy/` queda archivada.

**Alcance de la primera versión** — Una plantilla configurable para sitios gestionados por Cubiko. Mantener el modo de web propia, sus claves y la exportación. Dejar para proyectos separados el editor de páginas arbitrarias, la contratación de dominios y certificados, visitas con reserva automática, videos, recorridos 360° y favoritos sincronizados entre dispositivos.

## Punto de partida y responsabilidades

Revisiones locales al redactar. Las referencias indican el último commit y existen cambios locales adicionales en el CRM y Mirador. Comprobar la base efectiva al comenzar cada fase.

| Repositorio | Base | Componentes que intervienen |
| --- | --- | --- |
| `lamelas-web` | `dev · 7ec8b78` | Referencia de `Hero`, `FeaturedProperties`, `PropertyCard`, `Properties`, `PropertyDetail`, `Lightbox`, `PropertyMap` y `Contact`. Sin cambios en este producto. |
| `web-publica` | `main · 26e12eb` | `src/app/s/[slug]`, `src/components`, `src/lib/site.ts`, `src/app/contact-action.ts` y `src/app/styles.css`. Ya hay buscador, filtros, SSR, formularios, sitemaps y JSON-LD. |
| `backend` | `dev · 0db9ca1` | `src/modules/{public-site,tenants,crm,captations,agent,export}`, Prisma, políticas RLS, pruebas y seed. Fuente de verdad sobre publicación, inventario y asignación. |
| `app-dashboard` | `dev · dd7bd23` | `src/app/(app)/(admin)/mi-sitio`, `src/components/site`, `src/actions/site.ts`, `src/actions/channels.ts` y Consultas. Reutilizar shadcn/ui y los formularios de propiedades. |
| `agent-ia` | `dev · 50269f7` | `src/property-tools.mjs`, `turn.mjs`, `dispatch.mjs` y pruebas. Consumir herramientas del backend acotadas a la inmobiliaria. |

**Documentos relacionados** — [API](api-spec.md) · [Aislamiento](permisos-rls.md) · [CRM](plan-crm-comercial.md) · [Bandeja](PLAN_MARTINA_BANDEJA.md) · [Pruebas de Martina](PRUEBAS_MARTINA_LOCAL.md) · [Mirador](plan-seed-inmobiliaria-demo.md).

## Secuencia de entrega

| Fase | Entrega comprobable | Depende de |
| --- | --- | --- |
| 0 | Contratos, casos A/B y escenario web reproducible | Revisión de las ramas |
| 1 | Identidad, versión publicada y estructura común | 0 |
| 2 | Inicio configurable y secciones institucionales | 1 |
| 3 | Búsqueda paginada y tarjetas adaptables | 1 |
| 4 | Ficha y galería con datos públicos completos | 3 |
| 5 | Contacto, WhatsApp y tasaciones en el CRM | 2, 4 |
| 6 | Editor, vista previa, publicación y restauración | 1 a 5 |
| 7 | Mapas, favoritos y propiedades relacionadas | 3, 4 y editor de 6 |
| 8 | Martina integrada en catálogo, ficha y bandeja | 4, 5 y 6. Independiente de 7 |
| 9 | Validación completa, piloto y reversión | 0 a 8, con módulos opcionales apagables |

Las fases 2 y 3 pueden avanzar en paralelo. Las fases 1 a 5 se prueban con configuración de ejemplo antes de habilitar el editor a clientes. La plantilla base puede pilotearse tras la fase 6 si supera los controles de la fase 9 para las capacidades activas. Repetirlos al incorporar mapas o chat.

## Fase 0 · Contratos, medición y datos reproducibles

- [x] Revisar los cambios pendientes sin pisarlos. Confirmar la rama de trabajo en cada repositorio. Para `web-publica` preparar `dev` desde la base acordada si sigue existiendo solo `main`. Registrar capturas y tiempos de portada, catálogo, ficha y formulario en el sitio actual.
- [x] Inventariar consumidores de `configSitio`, `logoUrl`, `sitePublished` y `website_mode`. Incluir portal de alquileres, exportación con clave, exportación pública, integraciones, superadmin y enlaces que comparte Martina. Registrar ejemplos de sitio publicado, borrador, retirado, suspendido y web propia con sitio gestionado aún visible.
- [x] Documentar qué campos de `Property` pueden salir en tarjeta, detalle, mapa, buscador y herramientas del agente. Revisar `src/modules/public-site/routes.ts`, que comparte `PUBLIC_PROPERTY_SELECT` entre listado, detalle y exportación. Separar las proyecciones antes de ampliar datos. Aplicar la misma política de visibilidad en servidor y RLS.
- [x] Definir el criterio de elegibilidad por inmobiliaria activa, sitio publicado, propiedad disponible y comercializable. Cubrir borradores, alquiladas, vendidas, reservadas, privadas, pausadas, próximas a publicarse, registros de administración exclusiva y datos de otra inmobiliaria. Conservar `completitud.ts`, `normalizarTipoFiltro` y la semántica de propiedades con ambas operaciones.
- [x] Medir cantidad de consultas SQL, tamaño transferido, tiempo de respuesta y primer contenido visible con el mismo inventario y dispositivo. Registrar el resultado antes y después. Crear las pruebas y el escenario de la matriz de seed al final de este documento.
- [x] Proponer activación por inmobiliaria de plantilla, catálogo nuevo, editor, mapas y widget. Mantener la experiencia vigente mientras cada capacidad esté apagada. Actualizar [la especificación de API](api-spec.md) al implementar cada contrato.

**Salida** — Dos sitios de prueba con identidades distintas, pruebas de publicación y aislamiento reproducibles, huella de la demo base intacta y una matriz acordada de campos permitidos. Ninguna llamada a servicios externos durante el seed.

## Fase 1 · Publicación, identidad y navegación

- [x] **Backend.** Definir una configuración versionada con esquema validado y valores por defecto. Separar borrador privado, revisión publicada e historial restaurable por inmobiliaria. Conservar el indicador operativo `sitePublished`. Migrar de forma aditiva desde `configSitio` sin publicar sitios ocultos. Mantener nombre y logo de la organización independientes de las variantes visuales del sitio.
- [x] **Compatibilidad.** Hoy `PATCH /v1/tenants/current` mezcla campos sobre la misma configuración leída por la web. Para sitios migrados, centralizar las escrituras y evitar que el formulario anterior sobrescriba una revisión nueva. Mantener los campos vigentes de `GET /v1/public/sites/:slug` y sanitizar la configuración que llega a exportaciones y otros clientes. El borrador nunca viaja en la respuesta pública.
- [x] **Diseño.** Definir variables de color, contraste de texto, tipografía local, espaciado, bordes y foco. Incorporar logo claro y oscuro, favicon y alternativa con iniciales. Verificar marcas muy claras, nombres extensos y ausencia de logo. Evitar CSS o HTML libre.
- [x] **Web.** Adaptar `layout.tsx` y `site-header.tsx`. Navegación transparente sobre portada y sólida al desplazarse, menú accesible con teclado y enlace de contacto configurable. Footer con datos y enlaces reales. Omitir accesos a secciones deshabilitadas. Respetar movimiento reducido.

**Salida** — Cambiar la marca en A no altera B, el portal ni el panel. Guardar un borrador mantiene intacta la publicación. Retirar el sitio o suspender la cuenta oculta las páginas, metadatos públicos, sitemap de la inmobiliaria y exportación pública en la siguiente lectura.

## Fase 2 · Inicio y contenido institucional

- [x] Separar portada, presentación, servicios, destacados, tasaciones y contacto en componentes. Dar a cada sección una clave estable, orden, visibilidad y contenido permitido. Ofrecer valores iniciales para sitios con la configuración antigua.
- [x] Preparar imagen de escritorio y móvil, encuadre, oscurecimiento, título corto y bajada. Separar la imagen institucional de la portada. Reservar dimensiones para evitar saltos. Cargar con prioridad solo la imagen visible al entrar.
- [x] Mantener operación y tipo en el buscador. Agregar ciudad o zona cuando el inventario lo justifique. Construir enlaces rápidos a partir de combinaciones con resultados. Reutilizar la URL del catálogo. Convertir `monoambiente` en departamento de cero dormitorios.
- [x] Definir hasta cuatro destacadas elegibles. Completar con publicaciones recientes bajo un título coherente cuando falten destacadas. Mostrar contacto o servicios sin una grilla vacía cuando no haya inventario.
- [x] Permitir historia, matrícula, equipo, valores, años de trayectoria y servicios editables con iconos de una lista acotada. Vincular cada acción al catálogo o al formulario con motivo. Usar indicadores verificables de la propia inmobiliaria.

**Salida** — Una web mínima y otra completa se leen sin JavaScript, sin secciones vacías ni enlaces rotos. El buscador conserva sus criterios al entrar al catálogo. La portada de una inmobiliaria sin propiedades ofrece una vía real de contacto.

## Fase 3 · Catálogo y tarjetas

- [x] **Backend.** Incorporar una consulta paginada separada, por ejemplo `GET /v1/public/sites/:slug/catalogo`. Mantener `/properties` sin parámetros y `/export` compatibles. Devolver tarjetas livianas, total, página, tamaño, páginas y opciones de filtro calculadas solo sobre el inventario público. Limitar el tamaño y la cantidad de imágenes por tarjeta. Usar la misma consulta para destacados sin descargar todo el catálogo.
- [x] Respetar los parámetros existentes `q`, `op`, `tipo`, `zona`, `moneda`, `min`, `max`, `dormitorios`, `sort` y `pagina`. Añadir ciudad, baños, cochera, superficies, mascotas, amoblado y disponibilidad progresivamente según datos. Conservar dormitorios como mínimo y ofrecer una opción inequívoca para monoambiente. Tratar zonas del mismo nombre en ciudades distintas por separado.
- [x] Resolver en PostgreSQL filtros, conteo, orden y páginas de 12. Usar desempate estable por identificador. Con operación doble aplicar precio y moneda de la operación elegida. Sin operación conservar la regla actual de venta para el rango e indicarla. Exigir moneda para aplicar precios, agrupar por moneda cuando corresponda y evitar conversiones tácitas. Revisar planes de consulta antes de añadir índices.
- [x] **Web.** Panel lateral en escritorio y filtros plegados en celular con acceso a resultados. Actualización automática con espera breve al escribir, descarte de respuestas antiguas y envío GET funcional sin JavaScript. Mostrar filtros removibles, orden, total, carga, error recuperable, estado vacío y páginas numeradas. Volver desde el detalle a la misma búsqueda, página y posición con una ruta interna validada.
- [x] **Tarjetas.** Precio y moneda visibles, periodicidad y expensas cuando correspondan, tipo, operación, zona, destacada, iconos de ambientes y superficie. Priorizar la foto, limitar etiquetas, reservar espacio para títulos largos y evitar datos en blanco. Carrusel opcional con contador, imagen alternativa y botones independientes. Conectar WhatsApp en 5 y favoritos en 7.

**Salida** — Una búsqueda compartida produce los mismos resultados al recargar y al volver desde una ficha. Sin duplicados entre páginas con inventario estable. Verificar cero, uno, doce y trece resultados, moneda mixta, respuestas fuera de orden y nombres largos. El HTML inicial contiene los resultados de la página solicitada.

## Fase 4 · Ficha de propiedad y galería

- [x] **Backend.** Ampliar solo el detalle público por slug. Proyectar disponibilidad, superficies, cochera, ambientes, comodidades, servicios y, cuando aplique, destino, plazo, actualización, índice, expensas, depósito, garantía pública, amoblado, mascotas y requisitos aptos para publicar. Revisar los textos libres antes de habilitarlos. Nunca serializar `notas` ni `property_datos_internos`, llaves, instrucciones de visita, detalle privado de garantía o datos de propietarios.
- [x] **Dashboard.** Revisar campos existentes de edición, ofrecer una indicación de qué datos serán públicos y alertar sobre inconsistencias. Usar los valores estructurados como referencia. Mantener la obligatoriedad vigente para publicar propiedades. Una URL de Maps corresponde a `linkMaps`, no al texto de dirección.
- [x] **Web.** Cabecera con volver, compartir o copiar enlace canónico, precio, tipo, operación, ubicación autorizada y disponibilidad. Mantener el precio de alquiler en contexto si se llegó desde alquileres. Presentar galería y formulario lateral en escritorio, acciones accesibles al pie en móvil y grupos de información con títulos e iconos. Omitir grupos vacíos y condiciones de alquiler en ventas exclusivas.
- [x] Reemplazar las miniaturas estáticas por navegación entre todas las fotos ordenadas, contador, selección de miniaturas y visor ampliado con zoom, gestos, teclado y Escape. Restaurar foco e índice al cerrar. No cargar originales de toda la galería al entrar. Cubrir cero fotos, una, varias, formatos verticales y enlaces rotos.

**Salida** — La segunda foto sigue seleccionada al abrir y cerrar el visor. La ficha se lee a 360 px sin desplazamiento horizontal. Probar descripciones extensas, enlaces largos y ausencia de precio secundario. Una propiedad retirada ya no se consulta desde un enlace antiguo.

## Fase 5 · Contacto, sucursales, WhatsApp y captación

- [x] **Configuración.** Representar cada sucursal con clave estable, nombre, zona, dirección, horario, teléfono, WhatsApp público, email y enlaces opcionales. Definir sucursal principal y orden de preferencia para una propiedad. Mantener contacto general como alternativa. No deducir WhatsApp de cualquier teléfono ni exponer números privados de vendedores.
- [x] **Web.** Adaptar `ContactForm` y `contact-action.ts`. Ofrecer motivos de compra, alquiler, venta, tasación, administración y otros. Precargar motivo, inmueble y sucursal desde el botón de origen. Solicitar nombre, mensaje y teléfono o email. Diferenciar pedido de visita de visita confirmada. Mantener confirmación, reintento y validación accesibles.
- [x] **Backend y CRM.** Evolucionar `POST /v1/public/:tenant_slug/leads` con contexto opcional validado, identificador de operación para reintentos y regla explícita para formularios gestionados. Validar publicación, pertenencia, disponibilidad y sucursal en el servidor. Preservar clientes externos que usan `property_id` o altas generales sin sitio gestionado. Mantener límites, campo trampa y notificaciones transaccionales.
- [x] Mostrar motivo, página de origen, propiedad y sucursal en Consultas. Conservar asignación al responsable de la propiedad y turno comercial para consultas generales, con aviso a administradores cuando no haya vendedor. Definir enrutamiento por sucursal solo cuando haya una configuración explícita. Un reintento idéntico no repite el lead ni el aviso.
- [x] **Tasación.** Recoger operación, ubicación, tipo y superficie aproximada. Crear una consulta web y ofrecer al equipo convertirla, tras revisión, en una captación vinculada mediante `src/modules/captations`. Evitar altas automáticas de propietarios o publicaciones. Reservar adjuntos opcionales para cuando exista carga privada validada, con límites y vencimiento.
- [x] **WhatsApp.** Usar icono oficial y enlace con título y URL canónica en tarjeta y ficha. Medir el clic por separado. Crear una conversación cuando ingrese efectivamente el mensaje por el canal conectado. Mantener formulario y alternativas si WhatsApp está deshabilitado.

**Salida** — Una consulta de P04 llega a su responsable, una tasación llega al equipo y un doble envío conserva un único resultado. Alterar slug, sucursal o propiedad no permite redirigir la consulta a otra inmobiliaria. Probar con transportes simulados.

## Fase 6 · Editor visual en Mi sitio web

- [x] Reorganizar `/mi-sitio` en General, Apariencia, Inicio, Catálogo, Contacto, Martina y SEO. Mantener la elección `managed/custom` y la guía de integración. Cambiar de opción conserva la publicación existente hasta que se retire expresamente. Conservar controles de administración solo para admin de la inmobiliaria, tanto en servidor como en UI.
- [x] Proponer operaciones privadas para leer y guardar borrador, previsualizar, publicar, retirar, consultar revisiones y restaurar una revisión como borrador. Validar versión esperada y responder con conflicto si otro administrador guardó primero. Publicar atómicamente y registrar actor y fecha. Distinguir vaciar un campo de omitirlo. Mantener la descripción requerida para publicar.
- [x] Reemplazar la dependencia de URLs manuales por carga de archivos de marca y portada con tipo, dimensiones, peso, recorte y textos alternativos. Separar medios privados hasta la publicación. Preservar activos de versiones restaurables y eliminar huérfanos con una política definida.
- [x] Reutilizar el renderizador de la web pública para previsualizar en escritorio, tablet y móvil. Entregar acceso temporal acotado a usuario, inmobiliaria y revisión mediante una ruta protegida, sin credenciales en enlaces compartibles. Usar `noindex` y `no-store`. Deshabilitar envíos, navegación a canales externos, chat real y analíticas en la vista previa.
- [x] Ofrecer reordenamiento accesible, vista de cambios pendientes, errores por sección y confirmación al salir con trabajo sin guardar. Mostrar dirección efectiva y estado de publicación. Exponer controles de mapas y Martina solo cuando existan sus capacidades.

**Salida** — Crear desde cero, previsualizar, publicar, editar sin afectar el sitio activo, detectar edición concurrente, restaurar y retirar. Un usuario sin permisos, otra inmobiliaria y una sesión vencida no pueden ver el borrador. Probar el flujo anterior con una web propia y claves activas.

## Fase 7 · Ubicación, favoritos y alternativas

- [x] **Dashboard y backend.** Definir visibilidad exacta, aproximada u oculta por propiedad, con una política por defecto para la inmobiliaria. Revisar la migración de direcciones ya publicadas antes de habilitarla. Para ubicación aproximada entregar un punto de zona o ciudad. Si no existe, omitir el mapa. Ocultar coordenadas exactas, dirección, referencias y enlaces que permitan reconstruirlas cuando corresponda.
- [x] Aplicar la política antes de serializar HTML, API, marcadores, metadatos, exportación pública y respuestas de Martina. Revisar descripciones e imágenes por posibles referencias explícitas. Mantener separado el contrato autenticado de exportación. Revisar proveedor, atribución, costo y privacidad antes de encender mapas.
- [x] **Web.** Vista grilla, mapa y división en escritorio con los mismos filtros. Cargar el mapa bajo demanda, acotar marcadores por área y agrupar los cercanos. En móvil alternar lista y mapa. Mantener siempre la lista navegable si el mapa falla. En detalle ofrecer abrir Maps solo si está permitido.
- [x] Guardar favoritos locales por inmobiliaria y slug sin registro ni datos de contacto. Revalidar al mostrar, indicar retiros y ofrecer eliminación. Mostrar alternativas disponibles del mismo sitio por operación, zona, tipo y rango comparable. Excluir la propia ficha y ocultar el bloque sin candidatos.

**Salida** — Los favoritos de A no aparecen en B. Una propiedad retirada desaparece de mapa y recomendaciones. Una ficha de ubicación oculta no devuelve sus coordenadas en el código fuente ni mediante consultas de mapa o filtros.

## Fase 8 · Martina dentro de la web y continuidad comercial

- [x] **Integración existente.** Revisar `src/modules/agent/chat-web.ts`, `chat-web-pagina.ts` y `POST /v1/integrations/chat-web`. Ya existen sesión, mensajes por identificador y lectura incremental. La página independiente restringe su inclusión en marcos. Crear un componente propio en la web gestionada con una interfaz de servidor por slug que reutilice el circuito actual. Mantener intacto el acceso independiente y sus protecciones.
- [x] **Activación.** Resolver el sitio publicado y la cuenta web desde el backend. Validar la habilitación del canal y `agentEnabled` al iniciar una sesión automática. Separar mostrar el widget de habilitar la integración. Preservar conversaciones ya tomadas por humanos cuando se pausa el bot. Al retirar el sitio, cerrar el acceso gestionado y mantener el historial privado del equipo.
- [x] **Sesión.** Vincular visitante, cuenta e inmobiliaria. Reutilizar vencimiento, control de frecuencia, identificadores idempotentes y cursor `desde` de `/v1/chat/:tenant`. Evitar tokens en URLs o registros. Al recargar recuperar solo el hilo del visitante. No crear leads por una mera visita ni mostrar notas, asignaciones, mensajes fallidos o datos de otros visitantes.
- [x] **Contexto.** Admitir opcionalmente slug de propiedad, operación y filtros permitidos. El backend los valida y resuelve antes del despacho. Distinguir inmueble en pantalla de preferencias confirmadas. Al cambiar de ficha actualizar el contexto sin sobrescribir la búsqueda ni las correcciones humanas. Mantener compatibilidad con clientes que envían únicamente identificador y texto.
- [x] **Agente.** Revisar `property-tools.mjs`, `turn.mjs` y `src/modules/agent/{property-search,propiedades-compartidas,dispatch.service}.ts`. Extender las herramientas existentes de buscar, identificar y ver propiedad. Consultar inventario vigente, aclarar ambigüedades, no inferir precios ni requisitos desconocidos y respetar la política de publicación. Resolver enlaces gestionados con `/s/{slug}/propiedades/{propertySlug}` y conservar la base configurada de sitios propios. Registrar solo recomendaciones realmente enviadas.
- [x] **Web y panel.** Incorporar saludo configurable, tarjetas verificadas, estados de conexión, pausa, reintento, solicitud de asesor y alternativa de formulario. Al ingresar el primer mensaje reutilizar el procesamiento del canal web. Mantener ficha, resumen, historial, derivación, toma y respuestas en Consultas. Solicitar consentimiento antes de continuar por otro canal. No fusionar identidades por coincidencias débiles.

**Salida** — Simular preguntas de mascotas y expensas de P04, búsqueda con presupuesto, propiedad retirada durante el chat y traspaso a vendedor. Probar reconexión, reenvío de la misma operación, sesiones A/B y dos visitantes de A. Un solo hilo por sesión activa, sin respuestas dobles tras la toma y sin llamadas a IA real.

## Fase 9 · Calidad, publicación gradual y reversión

- [x] **SEO.** Revisar títulos, descripciones, canonical, Open Graph, imágenes y JSON-LD frente al precio y disponibilidad visibles. Evitar indexación de filtros arbitrarios, favoritos y borradores. Conservar rutas rastreables de paginación, sitemap global y por sitio. Verificar HTML inicial sin JavaScript, activos y enlaces de dos inmobiliarias. Confirmar 404 al retirar.
- [x] **Accesibilidad.** Recorrer a 360, 390, 768, 1024 y 1440 px, con teclado, zoom, alto contraste y movimiento reducido. Revisar foco de modal, menú y galería, etiquetas de campos, lectura del total de resultados y ausencia de solapamientos entre chat, WhatsApp y acciones móviles.
- [x] **Rendimiento de laboratorio.** Comparar con fase 0. Probar también un catálogo sintético grande en la base de prueba. Comprobar que el tamaño de una página no crece con el inventario completo.
- [ ] **Validación en campo.** Revisar presupuestos en móvil al percentil 75 con suficiente tráfico real — LCP ≤ 2,5 s, CLS ≤ 0,1 e INP ≤ 200 ms. Registrar pruebas de laboratorio por separado.
- [x] **Métricas.** Por inmobiliaria, medir búsquedas sin resultados, aperturas de ficha, formularios confirmados, errores, clics de WhatsApp, chats iniciados y derivaciones. Distinguir intención de contacto de contacto confirmado. Excluir pruebas, vista previa, texto de conversaciones y datos personales de los eventos analíticos.
- [ ] **Despliegue.** Primero migraciones aditivas y lectores compatibles, luego web y dashboard, finalmente integración del agente. Probar en Mirador y una segunda inmobiliaria controlada, después en un piloto habilitado expresamente. Revisar resultados antes de ampliar. Documentar revisión, configuración, mediciones, incidentes y decisión de avance en backend y guías de cada repositorio.
- [x] **Reversión.** Ante exposición de datos, asignaciones cruzadas o envíos duplicados, detener el piloto y desactivar la capacidad afectada. Para regresiones visuales volver al renderizador anterior o restaurar la última revisión válida. Mantener restricciones de privacidad incluso al volver atrás. No reactivar sitios retirados ni borrar leads, mensajes, captaciones o medios. Ensayar y registrar la reversión antes del piloto.

**Salida** — Pruebas y presupuestos revisados, aislamiento comprobado, recuperación ensayada y sin defectos bloqueantes en búsqueda, consulta, permisos o publicación.

## Registro de las fases 0 y 1

**Entorno** — Se creó `dev` local en `web-publica` desde `26e12eb`. Backend y dashboard ya estaban en `dev`. Los datos de prueba se aislaron de Mirador, de las demos A/B de desarrollo y de cualquier canal de envío. No hubo despliegue.

### Matriz de lectura y publicación

| Consumidor | Fuente admitida | Límite |
| --- | --- | --- |
| Panel, superadmin y portal de alquileres | Identidad de la organización en `tenants`, configuración anterior y modo | La edición del sitio no modifica nombre ni logo del panel. El historial tiene RLS exclusiva para admin del tenant. |
| Sitio publicado y JSON público | Publicación de esquema 1 o campos heredados validados | Requiere empresa activa y `sitePublished`. La migración es diferida. La primera escritura conserva como revisión 0 el sitio activo previo. Un sitio oculto permanece oculto al guardar. |
| Tarjeta, buscador, ficha y JSON público | Slug, título, descripción, operación, tipo, precios y monedas, ubicación textual, ambientes, dormitorios, baños, superficies, destacada e imágenes ordenadas | Selecciones diferenciadas de catálogo, ficha y descarga. Solo propiedades propias disponibles, fuera de administración exclusiva. Sin IDs privados, notas, llaves, instrucciones de visita ni datos de propietarios. |
| Mapa | Sin coordenadas en el contrato de navegación | Aplicar la política de precisión en la fase 7 antes de habilitarlo. |
| Integración de web propia | `/v1/export/site` con clave y campos permitidos de la organización. `/v1/export/properties` mantiene sus reglas de estados | Continúa independiente del sitio gestionado. Cambiar de modo no retira el sitio existente. |
| Martina | `AGENT_PROPERTY_SELECT` y herramientas propias, incluidas condiciones públicas y ubicación según su contrato vigente. `configSitio.url_publica` o base configurada para enlaces | No recibe revisiones ni datos internos. La adaptación de enlaces gestionados, ubicación y chat queda en fase 8. |

**Activación propuesta** — El administrador elige plantilla actual o clásica y publica. Mantener la clásica en sitios heredados. Para las próximas fases incorporar capacidades independientes de catálogo, editor visual, mapa y widget por inmobiliaria en el backend, apagadas por defecto. El enlace directo no debe saltarse esas decisiones. El formulario actual permite editar identidad y publicar, sin vista previa visual todavía.

### Prueba reproducible

1. Aplicar `20261220020000_site_revisions` y generar el cliente. En la base local de pruebas ejecutar `npm run test:prepare`. Mantener las suites que truncan datos separadas del recorrido E2E.
2. Compilar `web-publica` y `app-dashboard` con `npm run build -- --webpack`. Ejecutar `npm run test:web:e2e -- --panel` desde backend. Sin `--panel` alcanza con compilar la web. Usar una base local de test y Chromium de Playwright o Chrome instalado en macOS.
3. El script inicia API y servidores locales de prueba, valida dos marcas y escribe capturas temporales de inicio, catálogo, ficha, formulario de consulta, móvil y, con `--panel`, editor. Imprime el directorio al terminar. Solo envía consultas al CRM de prueba. No publica en desarrollo.
4. Antes de desplegar, aplicar migraciones, actualizar el backend y luego publicar los clientes. Para volver a la estética anterior seleccionar Clásica y publicar. Para volver a contenido anterior restaurar como borrador y publicar la versión revisada. Conservar las tablas y el lector de publicaciones al revertir el frontend.

**Medición local** — Chromium a 1366 × 850, compilación de producción, cinco fichas sintéticas sin fotos, una carga de calentamiento y mediana de tres navegaciones. SQL cuenta todas las sentencias del rol de aplicación hasta que se estabiliza la red, incluidas transacciones y solicitudes anticipadas. Bytes del documento HTML codificado, sin sumar imágenes o JS. TTFB y primer contenido visible (FCP) en milisegundos. El formulario de consulta es parte de la ficha.

| Página | SQL antes → después | Bytes antes → después | TTFB antes → después | FCP antes → después |
| --- | --- | --- | --- | --- |
| Inicio | 89 → 16 | 11.004 → 12.377 | 37 → 36 | 72 → 64 |
| Catálogo | 86 → 16 | 9.042 → 9.753 | 31 → 33 | 64 → 64 |
| Ficha con formulario | 21 → 16 | 6.100 → 6.939 | 27 → 30 | 60 → 56 |

Se evitó la precarga automática de destinos sin caché. El HTML aumentó y las latencias locales variaron unos milisegundos. La reducción de consultas se observó en esta muestra y debe medirse de nuevo con fotografías, tráfico y catálogos grandes. También se comprobaron anchos de 360, 390, 768, 1024 y 1440 px.

**Controles** — `test/site-versions.test.ts` cubre versiones, conflicto de edición, color y URLs, historial, cambio de modo, aislamiento, retiro y suspensión. `test/crm-mirador.test.ts` verifica el perfil opcional y la carga base. La huella local de Mirador antes y después de la migración fue `05e55a4ecca82b07b2d0e1a8c2c904a03d7c3b91ea42b8d11cdfb92589dc2ebc`. Las pruebas de A/B se mantienen independientes de la identidad de Mirador.

## Registro de la fase 2

- **Publicación**. `src/modules/public-site/versions.ts` valida el orden, la visibilidad y los campos por sección dentro de la revisión existente. La API pública omite bloques ocultos. No se necesitan tablas nuevas. El orden estable del inventario se define en `public-site/routes.ts`.
- **Panel**. En `/mi-sitio`, el administrador edita Secciones de inicio en `components/site/home-editor.tsx`. El formulario conserva los valores al plegar o reordenar. Incluye controles para portada móvil, encuadre, oscurecimiento, historia, matrícula, año de inicio, equipo, valores, servicios y sucursales. La vista previa visual sigue prevista en la fase 6.
- **Web**. `src/components/home.tsx` compone la portada en servidor. Se prioriza la imagen del primer bloque y se elige el archivo móvil hasta 640 px. Los enlaces rápidos corresponden al inventario de la inmobiliaria. El buscador ofrece ciudad cuando hay varias y, en caso contrario, zona cuando hay varias. El catálogo conserva el criterio en la URL. Un monoambiente corresponde a departamento con cero dormitorios. Las propiedades de operación doble admiten ambos destinos.
- **Sin inventario**. Desaparecen la búsqueda, el contador y las tarjetas. Las acciones comerciales sin resultados pasan al contacto. La tasación precarga un mensaje editable. El motivo estructurado y el enrutamiento por sucursal en CRM corresponden a la fase 5. La consulta de portada aún consume el listado completo hasta la fase 3.
- **Pruebas**. Pasaron las 559 pruebas del backend, las 4 del dashboard y el recorrido integrado de Chromium. Repetir el procedimiento anterior con `--panel`. El recorrido incluye una portada completa y una mínima sin JavaScript, una sola imagen de portada por dispositivo, accesos con resultados, selección de cuatro propiedades, búsqueda de monoambiente, consulta de tasación, orden y visibilidad publicados desde el panel. Las capturas temporales `inicio-completo.png`, `inicio-movil.png` y `formulario.png` quedan en el directorio indicado al finalizar. Las suites de versiones y Mirador comprueban validación, aislamiento y reejecución del seed.
- **Vuelta atrás**. Actualizar primero el backend, luego la web y el panel. Para recuperar la portada previa, restaurar la revisión de origen como borrador y volver a publicar. Si se revierte el código de los clientes, mantener el backend compatible con `inicio` mientras existan revisiones con ese campo.

## Registro de la fase 3

- **Consulta**. `src/modules/public-site/catalog.ts` filtra con SQL parametrizado y RLS. Conteo, opciones y resultados se leen bajo la misma instantánea. `routes.ts` mantiene las rutas anteriores. La portada usa `vista=inicio` para traer cuatro tarjetas y las combinaciones del inventario disponible. El sitemap sigue usando la ruta anterior.
- **Imágenes**. El catálogo limita las tarjetas a tres fotos ordenadas. Para los objetos locales, `src/lib/local-storage.ts` usa Sharp para generar WebP de hasta 720 × 540 sin ampliar. Mantiene en memoria hasta 64 miniaturas por proceso. Las URLs externas heredadas no se descargan en el servidor. El detalle conserva las imágenes de origen.
- **Web**. `components/catalog.tsx`, `lib/catalog.ts`, `components/property-card.tsx` y las rutas bajo `src/app/s/[slug]` resuelven HTML inicial, controles por inventario, orden y paginación. La búsqueda espera 350 ms al escribir, cancela la solicitud anterior y descarta respuestas atrasadas. El envío GET funciona sin JavaScript. Los enlaces de regreso validan la ruta del mismo sitio y reconstruyen los filtros. El ancla apunta a la tarjeta y se restaura el desplazamiento si hay almacenamiento de sesión.
- **Rendimiento local**. EXPLAIN ANALYZE con el rol de lectura pública y 13 propiedades de prueba registró 0,855 ms para conteo y opciones y 1,449 ms para las primeras 12 tarjetas. Para alquiler ordenado por precio registró 0,19 y 0,76 ms. PostgreSQL recorrió la tabla pequeña y usó `property_images_property_id_orden_idx` solo sobre las tarjetas de la página. Sin índices nuevos. Repetir la medición con mayor volumen antes de extrapolar.
- **Comprobaciones**. `test/public-catalog.test.ts` cubre 0, 1, 12 y 13 resultados, páginas estables, aislamiento de opciones, rangos, dos monedas y operación doble. El recorrido de `npm run test:web:e2e -- --panel` verifica además el HTML de la segunda página, la búsqueda GET, el carrusel, las respuestas demoradas, la recuperación tras un error, el regreso a la ficha de origen en la grilla y cinco anchos de pantalla. Genera `catalogo-ampliado.png` y `catalogo-movil.png` en el directorio temporal indicado al terminar.
- **Despliegue y reversión**. Instalar las dependencias del backend con las dependencias nativas de Sharp para la plataforma de destino. Actualizar backend antes que web. No hay migración nueva. Para volver a la versión anterior restaurar primero la web que consume `/properties`. La ampliación opcional de Mirador permanece en la base donde se haya ejecutado.

## Registro de implementación de las fases 4 a 9

### Ficha y contacto

La API de `src/modules/public-site` usa selecciones explícitas por superficie. Solo el detalle expone datos de alquiler y `webRequirements` revisados. El formulario de propiedades conserva el campo anterior por compatibilidad. Al habilitar la web gestionada, revisar las fichas y trasladar únicamente requisitos publicables. En `web-publica` la galería recuerda el índice, permite ampliar, navegar por teclado o deslizar y vuelve al botón de origen. Las alternativas se buscan en la misma operación, moneda, tipo, zona y ciudad disponibles, en un intervalo de ±25 % cuando se conoce el precio.

`crm/service.ts` valida el contexto contra la publicación y serializa los reintentos por inmobiliaria e identificador de operación. Se verificó responsable, turno de venta, rechazo de sucursal incorrecta, 409 al cambiar los datos del reintento y conversión de una tasación sin duplicarla. El equipo debe revisar la consulta para generar una captación. Las visitas son solicitudes. El botón de WhatsApp registra intención y abre el canal. Solo el mensaje entrante genera conversación. Se mantiene el ingreso externo por ID.

El envío de tasación sin JavaScript no completó la navegación al usar la acción de React directamente. Se implementó un POST HTML a `/s/[slug]/contacto` que reutiliza la acción del servidor y da una confirmación accesible. La prueba verifica la respuesta y una sola fila para la consulta. En la ficha se probó corregir un dato faltante y solicitar una visita.

### Editor y medios

`app-dashboard/src/components/site` agrupa el formulario por secciones y permite recorrer revisiones y restaurar como borrador. Las previsualizaciones de escritorio, tablet y celular usan el renderizador de la web en un marco sin navegación ni envíos. No contienen claves de acceso. La vista privada exige administrador, inmobiliaria y revisión vigentes. El intercambio usa orígenes explícitos y caduca a los cinco minutos. Una URL de vista previa aislada entrega solo la carcasa vacía. El panel exige guardar antes de previsualizar.

La carga de imágenes utiliza recorte de portada, reducción en el navegador y normalización WebP con Sharp. Revisar `LOCAL_STORAGE_URL`, ya que su origen debe servir también `/v1/public/sites`. Los medios privados no se hacen públicos por guardar un borrador. Se comprobó 404 antes de publicar y después de quitar la imagen, restauración de la revisión con el archivo disponible y denegación a otras cuentas.

### Privacidad, mapa y favoritos

La migración `20261220030000_web_publica` conserva inicialmente las direcciones ya publicadas. Cambiar la configuración en una revisión publicada afecta solo a propiedades sin elección individual. Antes de adoptar el modo exacto, revisar cada dirección, las imágenes y el texto comercial. Las fichas aproximadas y ocultas cambian a un alias opaco. Las URLs anteriores dejan de resolver y los favoritos guardados bajo ellas aparecen como retirados. Se excluyen fotos y texto libre en ambos modos restringidos como precaución. Las copias anteriores en sistemas ajenos, conversaciones e inventario privado no se modifican.

La consulta del catálogo aplica visibilidad antes de calcular ubicaciones, filtros y totales. El pin de zona es independiente del pin real. Si falta el centro de zona o coincide con el pin exacto se omite. Los mapas están apagados inicialmente. El visitante elige cargar las teselas de OpenStreetMap y entonces el navegador comparte con el proveedor la IP y el área consultada. La capa de Leaflet agrupa marcadores de la página en el área visible. Se probó la caída del proveedor conservando las tarjetas. Antes de ampliar el tráfico, validar condiciones de uso y capacidad del proveedor o contratar teselas con capacidad suficiente. El ensayo local no requiere claves, compras ni llamadas a ese proveedor.

### Martina y continuidad

`chat-web.ts` resuelve el sitio, verifica la opción del widget y reutiliza la cuenta, los límites, la cola, el cursor y el traspaso de atención del chat web. Un visitante de la web gestionada no comparte la sesión del chat independiente. La cookie HTTP-only vive en la ruta del sitio. Se comprobó ausencia de altas al abrir sesión, dos visitantes de A, rechazo en B, reintento idempotente, recuperación incremental y pausa tras la derivación sin segundo envío automático. El historial privado se conserva al retirar el sitio.

`agent-ia/src/generator.mjs` distingue la pantalla de la ficha confirmada. Las herramientas verifican inventario, presupuesto y moneda, mascotas y expensas. El backend revalida la propiedad y las rutas gestionadas. La migración `20261220040000_web_novedades` extiende la restricción a las coincidencias y su validación antes de enviar novedades. No se activa IA real en el seed.

### Validación y reversión

**Resultados locales** — Backend con 568 pruebas en 79 archivos, agente con 62 y dashboard con 4 de Google. Compilaron el backend, la web y el dashboard. El lint del dashboard conserva una advertencia previa en `src/components/rentals/vault-browser.tsx` sobre la referencia `loadGeneration.current`. Pasaron los escenarios integrados de web y editor, bandeja y tablero. En desarrollo se comprobaron los verificadores de Mirador y A/B, el acceso al editor, la ruta de vista previa sin datos, el rechazo de la petición privada sin sesión y el 404 del sitio de Mirador sin publicar.

Las capturas se regeneran con `npm run test:web:e2e -- --panel`. El comando informa la ubicación temporal de `ficha-movil.png`, `ficha.png`, `consulta.png`, `catalogo-ampliado.png`, `inicio-completo.png` y `formulario.png`. Las imágenes y los informes no se guardan como datos del producto.

- Se probaron portada, catálogo y ficha en 360, 390, 768, 1024 y 1440 px. El recorrido incluye teclado, Escape, zoom de imagen, foco restaurado, movimiento reducido, colores forzados, precios de operación doble, retorno al filtro, favoritos aislados, mapa sin red, chat y formularios. La vista previa permite consultar la revisión guardada antes de publicarla. El retiro produce 404 en inicio, ficha, catálogo y sitemap del sitio y lo quita del índice global.
- Se ensayó restaurar una revisión de contenido sin cambiar la publicación, publicarla luego, retirar el sitio y recuperar medios históricos en un borrador. Se validó la bandeja con transporte simulado y el tablero en dos sesiones. La verificación de desarrollo de Mirador usó `--usada` y detectó un documento adicional existente. El perfil web completo se ensayó en PostgreSQL de prueba, conservando sin publicar la instalación de desarrollo.
- Con 21 y 2.001 propiedades sintéticas se obtuvieron 12 tarjetas, 5.281 y 5.316 bytes de JSON respectivamente. El caso repite la misma distribución de facetas. Las opciones dependen de la diversidad de datos e inventario. La consulta de totales sí recorre las coincidencias.
- Los contadores diarios se agrupan por inmobiliaria y tipo de evento. Se verificó el aislamiento con dos inmobiliarias y la exclusión del modo de prueba. No guardan dirección, datos de contacto ni texto del chat. Un clic de WhatsApp no acredita un mensaje recibido.

**Mediciones de laboratorio** — Mismo protocolo que en fase 0. Medianas de tres solicitudes tras calentamiento. Se incluyen los costos de la consulta de propiedades similares en la ficha.

| Página | SQL fase 0 → actual | HTML codificado en bytes | TTFB en ms | FCP en ms |
| --- | --- | --- | --- | --- |
| Inicio | 89 → 17 | 11.004 → 11.375 | 37 → 36 | 72 → 68 |
| Catálogo | 86 → 17 | 9.042 → 7.514 | 31 → 23 | 64 → 56 |
| Ficha | 21 → 29 | 6.100 → 9.667 | 27 → 56 | 60 → 88 |

La ficha requiere más consultas y bytes que en la línea de base. Antes de ampliar el piloto, revisar el costo de similares y la carga de imágenes con datos reales. Las pruebas locales no acreditan LCP, CLS ni INP de usuarios reales.

**Decisión de salida** — Entrega local en `dev`. El despliegue y el piloto con datos reales quedan pendientes. En el entorno habilitado, aplicar migraciones y regenerar Prisma. Desplegar los lectores compatibles, la web y el panel. Alinear `PUBLIC_SITE_URL`, `DASHBOARD_URL` y `WEB_PUBLICA_URL`. Habilitar mapas y Martina de manera independiente por inmobiliaria. Habilitar métricas de navegación con `WEB_METRICS=1`. Probar con dos cuentas controladas y revisar publicación, medios, precios, consultas y derivaciones antes de habilitar una inmobiliaria piloto. Registrar fecha, versión, operador, muestra y percentiles, incidentes y decisión antes de ampliar.

**Ante incidentes** — Suspender el piloto ante cualquier filtración, cruce de cuentas o envío duplicado. Retirar la publicación afectada si hay riesgo de privacidad. Para regresiones visuales restaurar la revisión anterior, revisar ubicación y canales antes de publicar y usar la plantilla clásica si corresponde. Mantener el backend que aplica la privacidad y ambas migraciones. Conservar medios, historial, consultas y captaciones. Una retirada no se revierte automáticamente.

## Matriz de seed y verificadores

Extender `prisma/demo-inmobiliaria/`, `scripts/seed-inmobiliaria-demo.ts`, `scripts/verify-inmobiliaria-demo.ts` y `test/crm-mirador.test.ts`. El perfil opcional `--web` está disponible en carga y verificación para la identidad, las seis secciones y el catálogo ampliado. Usarlo solo en desarrollo o pruebas con destino local validado.

| Escenario | Datos y resultado esperado |
| --- | --- |
| Base actual | Conservar las ocho propiedades con una portada por propiedad, cuatro contratos, cinco usuarios, 26 consultas, 16 conversaciones, 136 mensajes y 29 movimientos. Mantener las demás aserciones actuales. P01 a P03 alquiladas quedan fuera de la web. P04 republicada y P05 a P08 permiten probar cinco fichas en una base limpia. |
| Fases 0 a 2 | En perfil web, agregar identidad ficticia de Mirador, logo, dos portadas, imagen de equipo, horarios, servicios y dos sucursales. Preparar A con web completa y B mínima en pruebas aisladas. No modificar las demos A/B compartidas. Prever publicación local explícita y preservar el estado de instalaciones usadas. |
| Fases 3 y 4 | Añadir ocho propiedades disponibles con códigos estables W01 a W08. En base limpia quedan 16 propiedades, 13 visibles y dos páginas de 12 y 1. Incluir monoambiente, operación doble, ARS/USD, zonas homónimas, ubicaciones y condiciones variadas. Varias fotos ordenadas en W01 y W02, incluida una vertical, una sola portada en las demás. Probar imágenes faltantes en un caso transitorio separado. |
| Fases 5 y 6 | Ensayar consultas general, de propiedad, de visita y de tasación, versión en borrador y publicada diferentes, restauración y retiro. Crear estos eventos en pruebas desechables para mantener estables los totales del seed. |
| Fases 7 y 8 | Una ubicación exacta, una aproximada y una oculta, similares y favoritos por sitio. Visitantes y cuenta web simulados en pruebas. Mantener Martina, seguimientos, proveedores y envíos reales apagados en la carga. |

- [x] Usar IDs deterministas, fecha anclada al tenant y recursos autorizados locales con origen, licencia, orden, clave de almacenamiento y huella. Reutilizar `fixtures.ts`, `media.ts` y las protecciones de `local.ts`. No descargar archivos al ejecutar el seed ni reemplazar datos editados o fotos ajenas.
- [x] Separar las aserciones estrictas de la base y la ampliación por manifiesto. El perfil base exige ocho propiedades y una sola imagen por registro. En instalaciones ampliadas verificar el subconjunto base y las claves adicionales por separado, sin relajar los controles generales. Mantener `--usada` y declarar cualquier diferencia.
- [x] Probar instalación limpia, actualización desde Mirador existente, interrupción tras guardar archivos y después de crear filas, dos reejecuciones y vuelta a ejecutar el comando base. Comparar huellas entre ejecuciones del mismo perfil, relaciones, fotos y revisiones. Cero intentos de salida, notificaciones externas, claves nuevas o cambios en otra inmobiliaria.

## Protocolo de comprobación por entrega

Comandos para repetir las comprobaciones, desde cada repositorio. Preparar la base de prueba aislada antes de las suites que limpian tablas. Ejecutarlas en serie si comparten PostgreSQL. No usar como destino la base de desarrollo para pruebas destructivas.

| Área | Comprobación |
| --- | --- |
| Backend | `npm run lint`, `npm run build` y `npm test -- test/public-catalog.test.ts test/public-site.test.ts test/property-inquiry.test.ts test/export.test.ts test/form-unico-rls.test.ts test/form-unico-api.test.ts test/tenant-boundaries.test.ts`. Ampliar cobertura de revisiones, publicación, filtros, tasaciones y chat. |
| Seed | `npm test -- test/crm-mirador.test.ts` en pruebas. En desarrollo local, `npm run seed:inmobiliaria-demo`, `npm run seed:inmobiliaria-demo:verify` y `npm run seed:verify`. Incorporar el perfil opcional solo tras implementarlo. |
| Web y panel | `npm run lint` y `npm run build` en ambos proyectos. Crear un recorrido E2E específico para sitios públicos con datos simulados, navegadores móvil y escritorio, formulario, errores, editor, URL compartida, mapa y modo sin JavaScript. |
| Agente y CRM | `npm test` en `agent-ia`. En backend, `npm test -- test/agent-search.test.ts test/agent-rls.test.ts test/martina-ficha.test.ts test/bandeja-comercial.test.ts`, `npm run test:bandeja:e2e` y `npm run test:pipeline:e2e`. Extender el caso web de `scripts/prueba-bandeja.mjs`. |

Para cerrar cada fase, registrar archivos afectados, cambios de contrato y datos, pruebas con resultado, capturas relevantes, limitaciones y procedimiento de vuelta atrás. Marcar una tarea como terminada únicamente después de verificar su criterio de salida.
