# Cubiko · Plan de implementación del seed de una inmobiliaria demo

**Estado al 20 de diciembre de 2026** — Implementado y verificado en desarrollo local. Inmobiliaria Mirador Demo (`cubiko-mirador-demo`) reúne cinco usuarios, ocho propiedades con portada, cuatro contratos, 26 consultas en nueve etapas, 20 tareas, cuatro carpetas, cuatro PDF y tres publicaciones de Feedback. Las operaciones son ficticias. El [registro de la fase 7](plan-crm-comercial.md#registro-de-la-fase-7--19-de-diciembre-de-2026) conserva las dos huellas de esa fase, la distribución por etapa y las comprobaciones de aislamiento y de ausencia de envíos.

## Perfil opcional de la web · fases 0 a 9

En instalaciones nuevas W01 incluye requisitos revisados y sucursal Centro. W03 usa un punto de zona ficticio y W04 oculta la ubicación. W05 tiene un punto exacto ficticio. Los mapas y el chat arrancan apagados. Los alias públicos de W03 y W04 se obtienen de la API. Las imágenes originales se verifican en el inventario privado. Las consultas, tasaciones, visitas y sesiones simuladas se ensayan en la base descartable. La carga no reemplaza fichas previas ni activa canales.


El comando habitual conserva las ocho propiedades, las fotos y los datos comerciales. `npm run seed:inmobiliaria-demo -- --web` prepara un borrador gestionado de Mirador con logo local, favicon, email de prueba y las seis secciones de inicio. Reutiliza las imágenes verificadas de P05 y P06 como portadas de escritorio y móvil. La ilustración original del equipo se sirve desde `web-publica/public/demo/equipo-mirador.svg`. Incluye historia, matrícula ficticia, servicios, horarios y dos sucursales. Requiere la migración de revisiones y el mismo entorno de desarrollo local que el seed base. La identidad gráfica se sirve desde `web-publica/public/demo/mirador.svg` en el puerto 3002.

Para hacer visible ese ejemplo en la base local usar explícitamente `npm run seed:inmobiliaria-demo -- --web --publicar-web`. Solo publica una instalación sin personalizar o el borrador inicial intacto. Respeta cambios posteriores, retiros y sitios propios. La publicación conserva los avisos internos del panel. El perfil se ensaya sin conectar canales ni habilitar IA.

Verificar con `npm run seed:inmobiliaria-demo:verify -- --web` y agregar `--usada` si corresponde. La huella del perfil incluye las dos tablas de la web. Comparar siempre el mismo perfil. Con la demo completa y el sitio publicado se esperan 13 fichas públicas, P04 a P08 y W01 a W08, en `/s/cubiko-mirador-demo`. Las tres primeras están alquiladas. La prueba en base aislada usa la misma carga con un administrador adicional de demo-b.

El perfil `--web` de la fase 3 agrega ocho publicaciones disponibles al inventario base. Se obtienen 16 propiedades y 20 fotos en total, con dos páginas de 12 y 1 resultados. Si el sitio ya estaba publicado, las propiedades disponibles se incorporan al catálogo. La opción de publicación explícita solo es necesaria para publicar el sitio.

El manifiesto `prisma/demo-inmobiliaria/web-listings.ts` asigna a W01 y W02 tres fotos por propiedad y una a cada una de W03 a W08. Reutiliza archivos locales de `assets/fotos.json` con autor, licencia y SHA-256 ya verificados. P04 aporta la imagen vertical. Cada copia tiene una clave propia derivada del código y el orden. El seed conserva los registros editados y detiene la transacción si detecta una galería distinta. El verificador base reconoce el manifiesto instalado, verifica el conjunto completo y sigue exigiendo las ocho propiedades originales. El comando base no elimina la ampliación.

## Conversaciones sociales · 20 de diciembre de 2026

La muestra incluye siete chats de WhatsApp, siete de Instagram y dos de TikTok, además de cinco consultas web y cinco manuales. El verificador comprueba 16 hilos, 136 mensajes y 29 movimientos. Los [diálogos ficticios](../prisma/demo-inmobiliaria/chats.ts) completan los hilos anteriores y dan contexto a las fichas y los resúmenes. La carga no conecta canales ni envía mensajes.

En Consultas, abrir el WhatsApp de Elena Navarro para revisar sus dos búsquedas, el Instagram de Pablo Nieto o el TikTok de Valentina Roldán. Las notas internas se consultan en el historial de acciones. En pantallas chicas, abrir **Ficha y gestión** para ver los datos sin perder el lugar en el chat.

## Historial de la ampliación del CRM · 18 de diciembre de 2026

El comando de carga conserva las 16 consultas originales y agrega las 8 instantáneas de [la matriz comercial](plan-crm-comercial.md) con las nueve etapas. En la fase 2 se agregan seis hilos simulados con doce mensajes, seis búsquedas principales, una derivación pendiente sin reasignación automática y dos notas para los casos web y manual. En la fase 3 se agrega una derivación histórica vencida antes del pase pendiente de CRM-02, cuatro pases tomados y una nota interna de CRM-03. Cada registro se identifica por una clave estable. El verificador lee las cronologías con el rol de la aplicación. No se conectan cuentas ni se programan envíos. En una instalación limpia se habilita la lectura del tablero de Mirador. La escritura del tablero, la IA y los seguimientos quedan apagados. La fase 4 habilita la edición de la ficha en una nueva Mirador. En una demo existente se conservan las preferencias, fechas y datos editados. La fase 6 agrega envíos históricos confirmados en CRM-07 y CRM-08. El segundo incluye la respuesta y un plazo cancelado. Antes de incorporar los chats sociales, el verificador estricto esperaba 24 consultas, 27 movimientos y 18 mensajes. La instalación limpia tiene ocho cierres computables. En una demo actualizada con `--usada` el verificador reconoce por ID las 16 importaciones originales y las excluye de las tasas comerciales. No usarlo como herramienta para limpiar una base en uso.

## Ejecutar la implementación local

Con PostgreSQL de desarrollo en `localhost:5433/ubikka_dev`, aplicar las migraciones con `npm run db:migrate:deploy` y generar el cliente con `npm run db:generate`. Para la primera carga, definir `DEMO_INMOBILIARIA_PASSWORD` en el entorno o en el archivo local ignorado `.env.mirador.local` (mínimo 12 caracteres). Los cinco correos usan el dominio `cubiko-mirador-demo.test` y los nombres de cuenta `direccion`, `alquileres`, `ventas.a`, `ventas.b` y `community`.

```sh
npm run seed:inmobiliaria-demo
npm run seed:inmobiliaria-demo:verify
```

La ficha de Elena Navarro (CRM-03) agrega tres mensajes a los doce originales, dos presupuestos sucesivos en USD, una corrección humana, una segunda búsqueda en ARS, una propiedad recomendada, interés, solicitud de visita y un avance vinculado a una oportunidad. Se reutiliza la oportunidad existente si ya se había procesado esa coincidencia. En una demo usada, `npm run seed:inmobiliaria-demo:verify -- --usada` reporta aparte eventos de facturación y documentos adicionales. Ambos se incluyen en la huella. El comando sin parámetro conserva la validación estricta.

El verificador usa la API del propio backend, el rol de runtime de PostgreSQL y un admin de las demos locales A/B para la prueba de aislamiento. Imprime una huella de los registros y archivos. Para reproducir la prueba de idempotencia, repetir ambos comandos y comparar las dos huellas. La fecha base se fija en la primera carga y se conserva en el tenant. Se puede indicar `DEMO_INMOBILIARIA_FECHA=AAAA-MM-DD` en esa primera ejecución. Las fotos y los PDF se leen de [los recursos de la demo](../prisma/demo-inmobiliaria/assets).

## Punto de partida del plan original

Las secciones siguientes conservan el diseño del 1 de diciembre. Las 16 consultas de la matriz original son un subconjunto de las 26 actuales.

| Lo que existe en el backend | Decisión para la demo |
| --- | --- |
| El [seed actual](../prisma/seed.ts) prepara dos inmobiliarias, usa consultas manuales y registra tres fotos sobre una sola propiedad mediante URLs locales ficticias. El [verificador actual](../scripts/verify-demo.ts) depende de esos tenants, fechas y contratos concretos. | Agregar un comando independiente. Reutilizar el patrón de protección de la base y las utilidades de almacenamiento. Conservar los escenarios A/B para regresión y aislamiento. |
| El [esquema Prisma](../prisma/schema.prisma) identifica al vendedor con el rol `agente`. La [completitud](../src/modules/properties/completitud.ts) depende del tipo y la operación, e incluye datos internos. | Crear cinco integrantes activos. Asignar cada ficha comercial a uno de los dos vendedores y validar la ficha completa antes de persistirla. |
| El [CRM](../src/modules/crm/service.ts) distingue una consulta del formulario web de una conversación del agente web por `canalRef`. Las conversaciones de Instagram y manuales tampoco tienen representación en `ConversacionCanal`. | Representar las consultas de los cuatro orígenes con `Lead`. Usar IDs de fixture para reconocerlas y dejar `canalRef = null` en las del formulario. |
| El [ciclo de alquiler](../src/modules/rentals/contracts.ts) marca la propiedad como `alquilada` al activar. El [listado de cartera](../src/modules/rentals/portfolio.ts) deriva la etiqueta visible de las fechas y del estado persistido. | Usar tres contratos `vigente` que ya comenzaron y un `finalizado` por vencimiento natural con fecha efectiva de cierre. |
| Las [fotos](../src/modules/images/service.ts) se sirven desde el almacenamiento público. Los [documentos](../src/modules/rentals/documents.ts) usan almacenamiento privado y la [bóveda](../src/modules/rentals/vault.ts) evalúa la cadena de permisos de las carpetas. | Validar bytes y descarga para cada archivo. Probar los permisos con identidades del panel, además de contar filas. |

## Datos de la muestra original

### Equipo, propiedades y alquileres

Crear dos admins (dirección y administración de alquileres), dos vendedores (A y B) y una persona de community. Usar nombres inventados, correos bajo `cubiko-mirador-demo.test` y el mecanismo de hash del backend. La clave inicial se obtiene del entorno en la primera carga. Una segunda ejecución conserva las credenciales. Las personas propietarias e inquilinas se registran como `RentalPerson`, separadas de las cinco cuentas del equipo.

Los precios propuestos son ilustrativos. Cada fila tendrá título, descripción propia, dirección de demostración, localidad, barrio, moneda, precio, datos por tipo y operación, responsable y una portada distinta. Las fotos propuestas ilustran el tipo de ambiente. Conservar su procedencia conforme a la [licencia de Pexels](https://www.pexels.com/license/).

| Ficha | Operación y precio | Responsable | Situación para el recorrido | Foto propuesta |
| --- | --- | --- | --- | --- |
| P01 · Departamento de dos dormitorios, Barrio Norte | Alquiler · ARS 650.000/mes | A | Contrato vigente | [Ansar Muhammad](https://www.pexels.com/photo/a-living-room-in-an-apartment-23916862/) |
| P02 · Casa con estar familiar, Yerba Buena | Alquiler · ARS 980.000/mes | B | Contrato vigente | [Rodrigo Santos](https://www.pexels.com/photo/a-cozy-living-room-of-a-house-4931412/) |
| P03 · Dúplex con cocina integrada, El Corte | Alquiler · ARS 830.000/mes | A | Contrato vigente | [Max Vakhtbovych](https://www.pexels.com/photo/apartment-interior-7746646/) |
| P04 · Departamento de un dormitorio, Barrio Sur | Alquiler · ARS 520.000/mes | B | Contrato finalizado, ficha republicada | [PNW Production](https://www.pexels.com/photo/living-room-on-a-home-8997726/) |
| P05 · Casa con hogar, Marcos Paz | Venta · USD 165.000 | A | Disponible | [Curtis Adams](https://www.pexels.com/photo/the-interior-of-a-living-room-of-a-house-7027771/) |
| P06 · Departamento con cocina abierta, Centro | Venta · USD 82.000 | B | Disponible | [Alexander F Ungerer](https://www.pexels.com/photo/living-room-and-kitchen-in-an-apartment-19013524/) |
| P07 · Oficina con divisiones de vidrio, Centro | Alquiler · ARS 580.000/mes | A | Disponible | [Valentin Ivantsov](https://www.pexels.com/photo/spacious-modern-office-interior-with-glass-partitions-40325299/) |
| P08 · Casa con estar luminoso, San Pablo | Venta · USD 148.000 | B | Disponible | [Max Vakhtbovych](https://www.pexels.com/photo/a-home-interior-7745945/) |

Para las cuatro propiedades administradas, vincular un propietario y un inquilino distintos por contrato, con sus roles, contactos y perfil de persona. Completar creador, alquiler mensual, moneda, depósito, día de pago y fechas. Usar un día base **D** en la zona horaria de negocio. Los tres vigentes pueden abarcar de D−180 a D+185, D−120 a D+245 y D−60 a D+305 días. Así aparecen como vigentes incluso en el listado que anticipa vencimientos a 60 días. Para P04 usar un período ya cumplido, desde D−400 hasta D−35, con `closedAt = endDate`. La API rechaza activar hoy un contrato ya vencido. Cargar ese caso como historia transcurrida, con activación y cierre fechados, y reproducir por separado la republicación con la ficha completa. Verificar los eventos que ya genera PostgreSQL para evitar duplicarlos.

### Consultas comerciales

Cargar **16 consultas**, cuatro por canal. Cada celda indica los días anteriores a D en que ingresó esa consulta. La antigüedad pertenece al contacto inicial. Los cambios de estado y las notas tienen fechas posteriores, hasta D.

| Canal persistido | Nueva | En contacto | Ganada | Perdida |
| --- | ---: | ---: | ---: | ---: |
| WhatsApp · `whatsapp` | 1 | 8 | 28 | 45 |
| Instagram · `instagram` | 2 | 11 | 31 | 50 |
| Formulario web · `web` | 3 | 14 | 34 | 55 |
| Atención presencial o telefónica · `manual` | 4 | 17 | 38 | 60 |

Cada ficha llevará nombre, correo, teléfono de prueba, mensaje original, propiedad, vendedor asignado, clasificación, estado, fecha de alta y última actualización. Redactar cada mensaje para su canal e inmueble. Por ejemplo, una persona pregunta por WhatsApp si puede visitar P04 el sábado después de su republicación y otra consulta por Instagram si la oficina P07 admite atención al público. Distribuir consultas nuevas sobre P04–P08 y vincular las históricas solo a inmuebles comercialmente disponibles en la fecha de la consulta.

Agregar una nota humana con autor, fecha y contexto útil por consulta. Registrar toma (`tomadoAt`, `tomadoPor`, `tomadoOrigen`) en las atendidas y conservar las nuevas pendientes de toma. En los cierres, registrar la secuencia `nueva → en_contacto → ganada/perdida` y hacer coincidir el último evento con el estado de la ficha. Guardar `operation` de venta o alquiler en las ganadas y un `reason` admitido, como `presupuesto` o `eligio_otra`, en las perdidas. Todos los WhatsApp tienen responsable para que el vendedor pueda verlos. Para Instagram y WhatsApp usar referencias sintéticas si el origen las requiere. La carga histórica funciona sin conectar cuentas externas ni enviar mensajes.

### Tareas, archivos y feedback

Crear **20 tareas**, cuatro por integrante, una en cada estado admitido por el [módulo de tareas](../src/modules/tasks/routes.ts). Un admin figura como creador. Incluir prioridad y fecha límite, con vencimientos pasados y futuros coherentes. La tarea vinculada a CRM-04 usa título neutro y descripción vacía. Las demás llevan una descripción accionable. La actualización de una demo anterior solo sustituye el texto original de la visita de ventas.b.

| Asignación | Pendiente | En curso | Completada | Cancelada |
| --- | --- | --- | --- | --- |
| Admin de dirección | Revisar valores de venta | Preparar reunión de cartera | Aprobar ficha P05 | Reunión comercial duplicada |
| Admin de alquileres | Revisar depósito P01 | Conciliar documentación P02 | Archivar cierre P04 | Reprogramación de entrega P04 |
| Vendedor A | Confirmar visita P07 | Responder sobre gastos P05 | Entregar inventario P03 | Segunda visita P05 desistida |
| Vendedor B | Coordinar visita (CRM-04, P08) | Preparar propuesta P06 | Actualizar fotos P08 | Visita P06 reprogramada |
| Community | Redactar publicación P04 | Editar carrusel P08 | Preparar portada P06 | Publicación duplicada P05 |

Crear **cuatro carpetas y cuatro PDF legibles**. Cada documento tendrá título, nombre original, MIME, tamaño real, autor y `visibility = interna`. Un admin cargará los documentos con `accessMode = inherit` dentro de su carpeta. Así el recorrido comprueba tanto la jerarquía como el permiso efectivo.

| Carpeta | Regla de carpeta | Archivo de ejemplo y acceso esperado |
| --- | --- | --- |
| Administración | `admin` | Acta de entrega P04. Solo los dos admins. |
| Material comercial | `team / read` | Guía de publicaciones. Los cinco integrantes la pueden leer. |
| Material comercial / Campaña de diciembre | `inherit` | Calendario editorial. Community puede abrirlo y los vendedores tienen lectura por herencia. |
| Seguimiento comercial | `selected` | Agenda de visitas. Vendedor A tiene `edit`, vendedor B tiene `read`, ambos admins administran y community carece de acceso. |

Crear **tres entradas de feedback** con `autorId`, `autorNombre`, título, descripción, pantalla y fecha. Ejemplos: community propone incorporar formato vertical en las fichas (`sugerencia/nuevo`), un vendedor reporta una miniatura girada (`error/resuelta`) y el admin de alquileres describe una dificultad al identificar el acta (`problema/nuevo`). Documentar el resultado del reporte resuelto. Respetar la visibilidad por inmobiliaria y la supervisión de plataforma vigentes en las [políticas de soporte](../prisma/migrations/20261211010000_feedback_soporte/migration.sql).

## Orden de implementación

1. **Preparar el comando y el destino.** Agregar en `package.json` los comandos propuestos `seed:inmobiliaria-demo` y `seed:inmobiliaria-demo:verify`, con entradas en `scripts/` y datos en `prisma/demo-inmobiliaria/`. Aplicar la protección de los seeds locales a ambas conexiones (base `ubikka_dev`, loopback, puerto 5433, entorno de desarrollo). Separar el cliente de carga del cliente de runtime que verifica RLS. Consolidar la fecha base al crear la demo y reutilizarla en los reintentos. Aceptar una fecha explícita para pruebas reproducibles.
2. **Preparar medios antes de escribir filas.** Descargar una vez las ocho fotos seleccionadas, convertirlas a WebP y validar que se decodifican. Incluir las versiones optimizadas en los recursos del seed y un manifiesto con ficha, autor, página de origen, licencia y SHA-256. Preparar los PDF con texto de muestra. La ejecución normal se podrá repetir sin conexión al banco de imágenes.
3. **Crear el tenant y sus relaciones.** Usar UUID estables para los registros del escenario y prefijar slugs y correos de unicidad global. Si un ID, slug o correo ya pertenece a otra entidad, abortar antes de escribir. Crear equipo, propiedades, datos internos, personas y contratos en ese orden. Ejecutar `faltantes()` con los datos internos y exigir una lista vacía en las ocho fichas. Conservar agente y seguimiento automático desactivados en la demo. Insertar el CRM histórico sin pasar por webhooks entrantes ni por servicios que envían correos.
4. **Persistir medios y actividad.** Escribir las portadas bajo la clave válida `<tenant UUID>/<property UUID>/<image UUID>.webp`. Reutilizar `localPath`, `verifyUploadedObject` y `publicUrl` para crear `PropertyImage` con `esPortada = true` y `orden = 0`. Para los PDF usar almacenamiento privado bajo la convención de la bóveda y `savePrivateFile`. Crear carpetas de raíz a hija antes de los documentos. Cargar tareas, notas, historial y feedback con IDs estables. Evitar el envío SMTP de soporte. Conservar los [avisos internos de feedback que generan los triggers](../prisma/migrations/20261211020000_feedback_avisos/migration.sql) en el entorno local, contando su efecto al verificar la repetición.
5. **Hacer recuperable la carga.** Serializar ejecuciones por slug, escribir los archivos por clave estable y comparar su hash antes de reutilizarlos. Confirmar en una transacción las filas con sus relaciones una vez disponibles los bytes. Ante un archivo existente con otro contenido, detener la ejecución e identificarlo. Un reintento debe adoptar archivos válidos que hayan quedado de una interrupción, completar lo faltante y omitir filas correctas, evitando disparar actividad por actualizaciones vacías. Devolver un resumen por entidad y canal.

## Criterios de aceptación

- En una base local migrada, ejecutar el nuevo comando dos veces con la misma fecha base. Verificar mismos IDs y hashes, cinco integrantes activos (2/2/1), ocho fichas completas con portada y cuatro contratos sobre cuatro inmuebles distintos. La segunda pasada tampoco duplica notas, eventos, avisos ni archivos. Repetir después de interrumpir la carga entre escritura de bytes y confirmación de filas.
- Abrir la URL de **cada** portada en `/media` y comprobar HTTP 200, MIME de imagen y contenido decodificable. Descargar los cuatro PDF con una sesión autorizada y verificar nombre, tamaño, hash y contenido. Con un vendedor sin permiso o un usuario ajeno, la descarga privada debe fallar también por ID directo. Las fotos son públicas por diseño.
- Comprobar las 26 consultas con `cierres=todos`. En el subconjunto de las 16 originales hay cuatro por canal, una por estado dentro de cada canal. Inspeccionar los detalles, los campos exigidos, la cronología y las notas de cierre. Desde cada vendedor, comprobar al menos su WhatsApp asignado. Desde community, comprobar que carece de acceso al CRM y a los datos internos de las propiedades.
- Consultar Alquileres como admin. Deben aparecer tres contratos vigentes en propiedades alquiladas y uno finalizado con fin pasado, cierre y ficha republicada. Comprobar importes, partes e historial en el detalle.
- Como admin, verificar 20 tareas. Como cada vendedor y como community, ver las cuatro propias. Comprobar los permisos de la tabla de carpetas, incluida la diferencia entre editar y leer la agenda. Verificar tres publicaciones de feedback con sus autores desde la demo.
- Con el cliente de runtime y un segundo tenant de prueba, comprobar aislamiento de consultas, alquileres, tareas, documentos y feedback. Comprobar que siguen pasando `npm run seed:verify` sobre sus fixtures A/B y las pruebas existentes de CRM, contratos, community, bóveda y feedback. El cambio queda acotado a comandos, recursos y verificación del seed.
