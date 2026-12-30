# Especificación de API — Ubikka

> Documento heredado en actualización. Para las adiciones del dashboard de 2026-10-01 y su validación, ver [README](../README.md#dashboard-contratos-nuevos--2026-10-01). Las rutas del código y sus pruebas son la referencia ejecutable; los dominios y políticas del prototipo no definen el despliegue de Ubikka.

**Base URL local de Ubikka:** `http://localhost:3001/v1` · **Formato:** JSON
**Auth interna:** cookies httpOnly (access + refresh) + header CSRF en mutations · **Auth de integraciones:** `X-Api-Key` con scopes
**Referencia:** `permisos-rls.md` (matriz de permisos), `diagrama-er.md` (entidades). Este Markdown es el contrato documentado actual; el proyecto no expone hoy una spec OpenAPI generada ni una ruta `/docs`.

## 1. Convenciones

- **Versionado por path** (`/v1`). Cambios breaking ⇒ `/v2`.
- **Paginación:** `?page=1&limit=24` (máx. 100) → respuesta `{ data: [...], meta: { page, limit, total } }`.
- **Filtros y búsqueda en query params** (mismos criterios que el MVP: compartibles por URL).
- **Fechas:** ISO 8601 UTC. **IDs:** UUID v4. **Idioma de mensajes de error:** español (AR).
- Campos de negocio en español (`titulo`, `operacion`...), igual que la BD.

## 2. Errores

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "El precio es obligatorio.", "details": [{ "field": "precio", "message": "Requerido" }] } }
```

| HTTP | code | Uso |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Zod falló |
| 401 | `UNAUTHORIZED` | Sesión/cookie o API key ausente, expirada o inválida |
| 403 | `FORBIDDEN` | Rol/RLS/CSRF deniega |
| 404 | `NOT_FOUND` | No existe o RLS lo oculta (indistinguible a propósito) |
| 409 | `CONFLICT` | Estado ilegal, email o slug duplicado |
| 422 | `LIMIT_EXCEEDED` | Límites fijos (ej. 20 fotos por propiedad) |
| 422 | `INCOMPLETE` | Faltan datos para publicar una propiedad. `details` lista cada campo (`field` en snake_case, en el orden del formulario) |
| 429 | `RATE_LIMITED` | Rate limit (login, endpoints públicos, export) |
| 500 | `INTERNAL` | Error no manejado (sin detalles internos) |

## 3. Auth (sesión por cookies)

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| POST | `/auth/login` | — | `{ email, password }` → setea cookies `access_token` (15 min) y `refresh_token` (30 días, path `/v1/auth`) httpOnly/Secure/SameSite=Lax + devuelve `{ user, csrf_token }`. Rate limit 5/min/IP. Error genérico (no revela si el email existe) |
| POST | `/auth/refresh` | cookie refresh | Rota el refresh (el usado se revoca) y renueva ambas cookies + nuevo `csrf_token` |
| POST | `/auth/logout` | ✔︎ | Revoca el refresh actual (o todos con `{ all: true }`) y limpia cookies |
| POST | `/auth/forgot-password` | — | `{ email }` → siempre 200 (mismo mensaje exista o no) |
| POST | `/auth/reset-password` | — | `{ token, password }` (≥ 8 chars) |
| POST | `/auth/accept-invitation` | — | `{ token, nombre, password }` → crea el usuario con el rol/tenant de la invitación y setea sesión |
| GET | `/auth/me` | ✔︎ | Usuario actual + tenant + rol |

- Access JWT: claims `{ sub, tenant_id, rol }`. Refresh: rotativo, hash en BD.
- **CSRF (double-submit):** toda mutation exige header `X-CSRF-Token` igual al token entregado en login/refresh. GETs no lo requieren.
- **No hay registro abierto:** todo usuario entra por invitación (cierra el riesgo "registro abierto" del PRD) o por onboarding de tenant (ver `onboarding.md`).

## 4. Tenants

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/tenants` | super_admin | Lista con estado y contadores |
| POST | `/tenants` | super_admin | `{ nombre, slug, admin_email, plan_id?, martina? }` → crea tenant + invitación de admin (ver `onboarding.md`). El `slug` es el subdominio de su web: minúsculas, números y guiones, sin guion al final, de 2 a 49. Los que usa la plataforma (`app`, `api`, `admin`, `www`…) dan 409. Sin `plan_id` usa el plan más antiguo |
| GET | `/tenants/current` | admin, agente | Tenant propio con config |
| PATCH | `/tenants/current` | admin | `{ logo_url?, config_sitio?, agente_activo?, seguimiento_activo?, seguimiento_mensaje_1?, seguimiento_mensaje_2? }`. Los mensajes son texto no vacío de hasta 1000 caracteres |
| PATCH | `/tenants/:id` | super_admin | `{ estado }` suspende o reactiva. `{ plan_id?, desde?, limites?, funciones?, ciclo?, prueba_hasta? }` cambia el plan, sus excepciones o la suscripción. Con `desde` futuro, el cambio de plan queda programado; mandar el plan actual lo cancela |
| GET | `/tenants/current/consumo` | admin | Mensajes y seguimientos de Martina de este mes, con su límite |

*(Dominios/subdominios custom: fuera de alcance por ahora.)*

### Sitio gestionado · revisiones e identidad

Solo un admin de la propia inmobiliaria puede usar estas rutas privadas. Las escrituras usan la misma protección CSRF del panel. La inmobiliaria y el actor se obtienen de la sesión.

| Método y ruta | Contrato |
| --- | --- |
| `GET /v1/tenants/current/site` | Responde `{ version, config, publicada, history }`. `version` identifica el último borrador. `publicada` indica la versión visible, incluido el valor 0 para una web anterior, o `null` si está retirada. `history` lista las últimas veinte operaciones con versión, acción y fecha. La respuesta es privada y sin caché. |
| `PUT /v1/tenants/current/site` | Acepta `{ version, accion, config }` para `guardar` o `publicar`, `{ version, accion: "perfil", perfil }`, `{ version, accion: "retirar" }` o `{ version, accion: "restaurar", origen }`. Devuelve `{ version }`. Cada operación crea una revisión. Restaurar copia a un borrador. Publicar reemplaza la proyección visible en la misma transacción. |
| `PATCH /v1/tenants/current` | Sigue gestionando la organización, `website_mode` y la configuración de la web propia. Una vez migrado el sitio gestionado, intentar publicarlo o editarlo por el contrato anterior devuelve 409. Cambiar a `custom` mantiene la web ya publicada. |

`config` es una instantánea completa, validada por `src/modules/public-site/versions.ts`. El esquema 1 contiene nombre público, descripción, lema, ciudad, dirección, teléfono, email, URLs HTTP(S) de logo, logo claro, ícono y portada, color hexadecimal, `tipografia` (geometrica o inter), `plantilla` (actual o clasica), `contacto` (formulario, telefono o email) y `mostrar_nosotros`. Los campos opcionales omitidos toman valores por defecto. El borrador admite descripción incompleta. Publicar requiere al menos 30 caracteres y un dato válido para la acción elegida. Una versión desactualizada responde 409, una revisión de origen ajena o inexistente responde 404 y una configuración inválida responde 400.

### Secciones de inicio

En el esquema 1, `config.inicio` es una lista ordenada con seis claves únicas. El editor recibe las seis, incluidas las ocultas. La lectura pública y la descarga solo incluyen las visibles y no exponen la imagen de portada cuando está oculta. Los sitios anteriores reciben valores iniciales al leer. En escrituras anteriores sin `inicio` se conserva el contenido y se respeta `mostrar_nosotros`. Si llega la lista se deriva ese indicador de la sección correspondiente.

Cada elemento admite `clave`, `visible` (por defecto verdadero), `titulo` de hasta 100 caracteres y `bajada` de hasta 240. El orden inicial y los campos adicionales son los siguientes.

| Clave | Campos específicos |
| --- | --- |
| `portada` | `imagen_movil_url`, `encuadre` (left, center, right, top o bottom) y `oscurecimiento` entre 35 y 85. En escritorio se usa `imagen_portada_url` de la identidad. |
| `destacadas` | La portada muestra hasta cuatro tarjetas. Respeta las destacadas y completa los lugares libres priorizando las publicaciones con foto pública. Dentro de cada grupo se ordena por fecha descendente. |
| `nosotros` | `historia`, `matricula`, `desde` (año o null), `equipo`, `valores` e `imagen_url`. |
| `servicios` | De uno a seis `items` con `titulo`, `descripcion`, `icono` (casa, llave, mensaje, edificio, tasacion o administracion) y `destino` (venta, alquiler, consulta, tasacion o administracion). |
| `tasaciones` | Usa el formulario con mensaje inicial de tasación o el contacto directo cuando el formulario está oculto. |
| `contacto` | `horarios` y hasta seis `sucursales` con `nombre` y `direccion` obligatorios y `horarios` opcional. |

Para publicar se necesita una sección visible independiente del inventario. Si se oculta Contacto debe haber una acción directa válida de email o teléfono. Incumplir estas condiciones devuelve 409. Los botones se construyen con destinos internos y valores enumerados.

Ejemplo de primera escritura en un sitio nuevo con versión 0

```json
{
  "version": 0,
  "accion": "guardar",
  "config": {
    "esquema": 1,
    "nombre": "Mirador Inmobiliaria",
    "descripcion": "Propiedades seleccionadas en Tucumán y Yerba Buena.",
    "color_primario": "#185148",
    "plantilla": "actual"
  }
}
```

Para administración, `GET /v1/tenants/current/site?vista=perfil` devuelve `config`, `version`, `publicada` y las vistas previas `images.logo` e `images.cover`. Los archivos del borrador se incluyen como datos WebP para que la web pública siga sin exponerlos.

La acción `perfil` guarda una revisión privada del perfil público. El formulario envía `nombre` (obligatorio), `descripcion`, `telefono`, `email`, `whatsapp`, `direccion`, `ciudad`, `logo_url` e `imagen_portada_url`. El servidor genera `logo_alt` con el nombre y `portada_alt` con el nombre y la ciudad, si está disponible. Al cambiar o quitar el logo principal, se descarta la variante anterior para fondos oscuros. Se conservan la modalidad web y los demás ajustes omitidos, incluidos los horarios y las imágenes de portada móvil y equipo.

Para publicar, enviar de nuevo la configuración completa con `accion` igual a `publicar` y la versión obtenida al guardar. Conservar `version` y recargar ante conflicto. Retirar mantiene el historial y el último borrador.

`GET /v1/public/sites/:slug` y su `/export` entregan la identidad publicada con `slug` y campos explícitos. Nunca entregan borrador, historial, actor ni configuración privada. El catálogo `/properties`, la ficha `/properties/:propertySlug` y la descarga pública siguen disponibles solo para sitios activos y publicados. La exportación con clave `/v1/export/site` mantiene la identidad de la organización y restringe `configSitio` a sus datos de integración y presentación.

### Ficha, editor y contacto gestionados

- `GET /v1/public/sites/:slug/properties/:propertySlug` devuelve `property` con disponibilidad, superficies, cochera, distribución, comodidades y servicios. Solo si admite alquiler incluye condiciones, garantía estructurada y `webRequirements`. No se proyectan requisitos internos, instrucciones, notas ni titulares.
- Las altas y ediciones de propiedades admiten `webLocation`, `webCenter`, `webRequirements` y `webBranch`. Los valores nulos quitan una selección. La ubicación predeterminada del sitio es `exacta` por compatibilidad. `aproximada` publica zona y ciudad con un centro de zona opcional en formato `lat,lng`. `oculta` omite los tres. Los dos modos restringidos usan `ref-<uuid>` y suprimen imágenes, dirección, coordenadas reales, Maps y texto libre antes de publicar. Los filtros solo usan campos visibles. La exportación autenticada tiene un contrato independiente.
- En configuración de sitio, `ubicacion`, `mapas`, `martina`, `saludo`, `whatsapp`, `logo_alt`, `portada_alt`, `seo_titulo` y `seo_descripcion` son opcionales. Las sucursales admiten `clave` estable, `principal`, `zona`, `telefono`, `whatsapp`, `email` y `enlace`. El contacto usa la sucursal del inmueble, luego principal y finalmente general. El campo WhatsApp requiere un número internacional, sin espacios. No se deriva del teléfono.
- `POST /v1/tenants/current/site/media` requiere admin y CSRF. Recibe `{data}` en base64 sin prefijo, hasta 900.000 caracteres. JPEG, PNG y WebP estáticos de 24 px por lado a 12 MP se normalizan a WebP sin metadatos. La URL `/v1/public/sites/:slug/media/:id` responde 404 hasta que una sección visible la referencia en una publicación vigente. Al subir se eliminan medios del mismo sitio sin revisión después de 48 horas. El historial conserva sus archivos.
- `GET /v1/tenants/current/site/preview?version=N` requiere la sesión de administración vigente y devuelve la revisión actual, destacados, medios privados integrados y `expires` a cinco minutos. Responde 409 ante cambios concurrentes. `GET /v1/tenants/current/site` también informa capacidades, revisiones y totales agregados de los últimos 30 días.
- `POST /v1/public/:tenant_slug/leads` mantiene los clientes externos. Los formularios gestionados agregan `contexto` con `operacion_id` UUID, `motivo` (compra, alquiler, venta, tasacion, administracion, visita u otros), `origen` (inicio, ficha, tasaciones o servicios), `sucursal` opcional y, para tasación, `tasacion` con operación, tipo, dirección, ciudad y superficie numérica positiva. Una ficha requiere `property_slug` vigente. Exige nombre, mensaje y teléfono o correo. Se valida publicación y sucursal. La asignación corresponde al responsable o al turno comercial. Igual identificador y contenido devuelven el mismo lead sin repetir avisos. Reutilizar el identificador con otros datos devuelve 409.
- `POST /v1/captations/from-lead/:id` con `{"revisada":true}` crea o recupera la captación en revisión para el administrador o el vendedor asignado. Conserva el vínculo con la consulta y deja publicación pendiente, sin propietario ni inmueble nuevos.
- `POST /v1/public/sites/:slug/chat/sesion` y `GET/POST /v1/public/sites/:slug/chat/mensajes` conservan el contrato incremental del chat independiente. Las sesiones son independientes por superficie. Para enviar se admite `contexto` con `propiedad`, `op`, `tipo`, `moneda`, `dormitorios` y `max`. El contexto de pantalla solo orienta la lectura del turno.
- `POST /v1/public/sites/:slug/eventos` admite únicamente `evento` con `ficha`, `whatsapp`, `sin_resultados` o `error`. Los eventos `formulario`, `chat` y `derivacion` se cuentan en servidor. Los conteos de navegador son orientativos y no acreditan una consulta recibida.

### Catálogo paginado del sitio gestionado

`GET /v1/public/sites/:slug/catalogo` requiere una inmobiliaria activa con sitio publicado. Aplica el contexto público de RLS y devuelve solo propiedades disponibles y comerciales. Responde 404 para una web retirada o suspendida. La búsqueda es pública y sin caché.

| Parámetros opcionales | Interpretación |
| --- | --- |
| `q`, `ciudad`, `zona` | Hasta 120 caracteres. Texto libre literal sobre título, ciudad, zona y dirección. Ciudad y zona exactas, combinables para distinguir barrios homónimos. |
| `op`, `tipo` | Venta o alquiler en minúsculas. Ambos incluyen las publicaciones de operación doble. Tipos de `TIPOS_FILTRO`. El alias `monoambiente` busca departamentos con cero dormitorios y registros históricos equivalentes. |
| `moneda`, `min`, `max` | ARS o USD. Los extremos son inclusivos y requieren moneda. En una operación doble se usa el alquiler con `op=alquiler` y el precio de venta en los demás casos. No hay conversión. |
| `dormitorios`, `banios`, `cochera` | Mínimos para dormitorios y baños. La selección explícita de monoambiente tiene prioridad sobre dormitorios. Cochera usa los valores de `COCHERA`. |
| `sup_min`, `sup_max`, `cubierta_min`, `cubierta_max` | Rangos inclusivos en metros cuadrados para superficie total y cubierta. |
| `mascotas`, `amoblado`, `disponibilidad` | Valores estructurados de `src/lib/property-opciones.ts`. Las opciones utilizables se incluyen en la respuesta. |
| `sort` | `featured` por defecto, `recent`, `price-asc` o `price-desc`. Orden de precio agrupado por moneda, faltantes al final de su grupo. Desempate por identificador interno. |
| `pagina`, `vista` | Desde 1, acotada a la última página. 12 tarjetas por página, 4 para `vista=inicio`. La búsqueda vacía devuelve la página 1 sin tarjetas. |

El cuerpo incluye `data`, `total`, `pagina`, `tamano`, `paginas` y `opciones`. Las opciones describen el inventario visible completo de esa inmobiliaria. Incluyen pares de ciudad y zona, combinaciones de operación y tipo, monedas, máximos de habitaciones y disponibilidad de cada filtro. Los valores vacíos se ignoran. Un rango invertido, una página inválida o un filtro enumerado desconocido devuelve 400.

Cada tarjeta proyecta slug, título, operación, tipo, precios, monedas, ciudad, zona, ambientes, dormitorios, baños, superficies, destacada, expensas de alquiler y hasta tres imágenes con la portada primero. No incluye descripción, dirección, coordenadas, IDs internos, notas ni claves de almacenamiento independientes. El parámetro `vista=tarjeta` de las imágenes locales entrega una miniatura WebP. Las rutas anteriores de listado, ficha, descarga y exportación con clave mantienen sus contratos.

## 5. Usuarios y equipo

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/users` | miembros | Equipo del tenant (`?estado=activo`) |
| POST | `/invitations` | admin | `{ email, rol }` (admin\|agente) → email con link, expira 7 días |
| GET/DELETE | `/invitations`, `/invitations/:id` | admin | Listar pendientes / revocar |
| PATCH | `/users/:id` | admin | `{ rol?, estado? }` — no puede tocar super_admins ni degradarse a sí mismo si es el último admin |
| PATCH | `/users/me` | ✔︎ | `{ nombre? }` |
| POST | `/users/me/password` | ✔︎ | `{ current_password, new_password }` |
| POST | `/users/:id/password` | admin, super_admin | `{ new_password, notify? }` — cambia la contraseña de un usuario, revoca sus sesiones activas y opcionalmente envía email con contraseña temporal. No modifica `super_admins` |

## 6. Propiedades

**Formulario único** (plan en `docs/PLAN_FORM_UNICO_Y_PWA.md` del repo raíz). Una propiedad se puede guardar como **borrador** con título, operación, tipo y precio. Para publicarla (cualquier otro estado) tiene que estar completa según `properties/completitud.ts`; si no, `422 INCOMPLETE` con los campos que faltan. En una publicada, el guardado solo se bloquea si el cambio deja sin completar un obligatorio que antes tenía valor: lo que ya faltaba en propiedades viejas no impide editarlas. El inventario solo administrativo (`administrationOnly`, de Alquileres) no pide nada.

Un borrador no lo ven el sitio, el export, el agente de IA ni el portal (RLS), y no genera eventos de webhooks: al publicarse se anuncia como `property.created`, y al volver a borrador solo se emite `property.estado_changed`.

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/properties` | miembros | Todas las del tenant, cada una con `faltantes: string[]`. Filtros: `operacion, tipo, estado` (incluye `borrador`), `vendedor, dormitorios` (exacto; 4 = 4 o más; 0 = Monoambiente), `q`, `zona_revisar`. `tipo=monoambiente` = departamento con 0 dormitorios. Orden `created_at desc`, paginado 24 |
| GET | `/properties/mine` | miembros | Las del usuario + contadores por estado |
| GET | `/properties/quota` | miembros | `{ usadas, limite }`: propiedades cargadas y máximo de la inmobiliaria |
| POST | `/properties` | admin, agente | Alta: `{ titulo, operacion, tipo, precio, moneda?, estado? }` más, opcionalmente, cualquier campo del PATCH en el mismo pedido. `estado` default `disponible` (exige completitud); `borrador` alcanza con los cuatro mínimos |
| GET | `/properties/:id` | miembros | Ficha completa con imágenes ordenadas (portada primero), `faltantes` y, para admin y agente, `datosInternos` |
| PATCH | `/properties/:id` | dueño/admin | Cualquier campo opcional (ver abajo) |
| DELETE | `/properties/:id` | dueño/admin | Borra fila + archivos de imágenes |
| PATCH | `/properties/:id/estado` | dueño/admin | `{ estado }`. Salir de borrador exige completitud |

**Campos editables** (alta y PATCH): descripción, dirección, `zona`, `ciudad`, `punto_referencia`, ambientes, `dormitorios` (0 = Monoambiente), baños, superficies, `notas`, `requisitos`, mapa `lat/lng/link_maps`; alquiler `destino`, `plazo_contrato` (+ `a_convenir`), `plazo_otro`, `ajuste` (+ `semestral`, `anual`), `ajuste_otro`, `indice_ajuste` (+ `casa_propia`, `otro`, `a_convenir`), `indice_otro`, `indice_fijo_pct`, `expensas`, `mascotas` (+ `a_convenir`), `amoblado` (+ `semiamoblado`), `precio_alquiler`, `moneda_alquiler`; formulario único `cochera`, `cochera_cubierta`, `ambientes_lista`, `medidas_lote`, `comodidades`, `servicios` (listas de etiquetas cerradas), `acepta_ninos`, `garantia`, `deposito`, `deposito_detalle`, `disponibilidad`, `disponible_desde` (`AAAA-MM-DD`).

- **Límite:** cada inmobiliaria tiene el máximo de propiedades de su plan (80 en el inicial) o uno propio. `limite: null` es sin límite. Cuenta todo el inventario, también borradores, privadas y las de Alquileres. Al llegar, las altas (`POST /properties`, `POST /rental-properties` y `POST /rental-contracts` con `nueva_propiedad`) responden `422 LIMIT_EXCEEDED`; editar y eliminar siguen funcionando.
- **`linkPublico`:** el listado, `mine` y el detalle traen la dirección de la ficha en la web, o `null` si un visitante no la puede abrir (web sin publicar, propiedad no disponible, privada o administrativa). Con la ubicación restringida usa la referencia y no el slug.
- **Tipos:** `departamento, casa, duplex, quinta, local_comercial, oficina, galpon, estacionamiento, terreno, otro`. `monoambiente` ya no es un tipo: si llega se guarda como departamento con 0 dormitorios.
- **`user_id` (responsable):** solo admin puede mandar otro usuario, y tiene que ser un admin o agente activo del tenant (`400` si no; `403` si lo intenta un agente).
- **`datos_internos`:** `{ llaves, visitas, garantia_detalle }`. Se guardan en `property_datos_internos`; nunca salen por el export, el sitio, el agente, el portal, los webhooks ni a `community`.

## 7. Imágenes

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| POST | `/properties/:id/images/presign` | dueño/admin | `{ count }` → valida límite 20 → `[{ upload_url, storage_key }]` (PUT a `/media/upload` firmado con HMAC, expira 10 min) |
| POST | `/properties/:id/images/confirm` | dueño/admin | `{ keys: [storage_key] }` → verifica que el archivo exista y crea filas; primera = portada |
| PATCH | `/images/:id/portada` | dueño/admin | Marca portada única (desmarca la anterior) |
| PATCH | `/properties/:id/images/order` | dueño/admin | `{ ids: [...] }` reordena |
| DELETE | `/images/:id` | dueño/admin | Borra fila + archivo; si era portada, promueve la siguiente |

## 8. CRM (leads)

Gestión de consultas/leads. Canales activos en el código: formularios del sitio (`web`), alta manual, probador web de Sofía y WhatsApp mediante Zernio. El modelo también contempla `instagram` y `messenger`, pero esos conectores todavía no están implementados.

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| POST | `/public/:tenant_slug/leads` | public | `{ property_id?, nombre, email?, telefono?, mensaje }`. Rate limit + honeypot. `canal = web`. Con propiedad asigna al usuario que la cargó; sin propiedad reparte entre vendedores activos por round-robin. Si no hay disponibles, crea sin asignar y avisa a admins → email + evento `lead.created` |
| GET | `/leads` | admin, agente | Admin: todos; agente: asignados, de sus propiedades y libres, salvo WhatsApp sin asignar mientras Sofía lo atiende. Cada lead incluye `tomadoAt`, `tomadoPor`, `tomadoOrigen` (`panel\|whatsapp_business_app\|sistema`) y `takenBy` (`id`, `nombre`; null si no se conoce la persona física). Filtros: `estado, canal, clasificacion, assigned_to, property_id, sin_tomar, q` (nombre/email/teléfono). `sin_tomar=true` filtra `tomadoAt=null`; `false`, los ya tomados |
| POST | `/leads` | admin, agente | Alta manual (`canal = manual`), ej. consulta telefónica |
| POST | `/leads/:id/take` | admin, agente asignado o agente sobre lead libre no WhatsApp | Registra la primera toma de forma idempotente y transfiere `assignedTo` al usuario actual. Un WhatsApp controlado por Sofía debe pasar primero por el handoff. No cambia `estado`. Si hay conversación activa, la pasa a humano y cierra el handoff pendiente |
| POST | `/conversations/:id/take` | admin, agente asignado | Toma el chat mediante la misma operación universal: marca y asigna el lead al usuario actual, pasa la conversación a humano y cierra el handoff. Un admin puede tomar un chat conectado mientras lo atiende Martina o espera a otra persona (ese handoff queda `rechazado`); si otra persona ya lo atiende responde `409`. |
| GET | `/leads/:id` | quien lo ve | Lead + notas de seguimiento + propiedad asociada + datos de toma (`tomadoAt`, `tomadoPor`, `tomadoOrigen`, `takenBy`) |
| PATCH | `/leads/:id` | admin, agente asignado | `{ estado?: nueva\|en_contacto, clasificacion?: potencial\|fantasma\|null, assigned_to? }` (reasignar: solo admin) → evento `lead.updated`. Marcar `fantasma` manualmente apaga a Sofía y cancela seguimientos, pero no asigna ni cambia el responsable |
| POST | `/leads/:id/notes` | quien lo ve | `{ nota }` — historial de seguimiento |
| GET | `/leads/stats` | admin | Contadores por estado, canal y clasificación (`por_clasificacion`, con `sin_clasificar` para los null) |

### CRM comercial · etapas y actividad

Rutas bajo `/v1`, con sesión de admin o agente y CSRF para escrituras. Las columnas nuevas de la consulta son `etapa`, `etapaDesde`, `etapaEstimada`, `etapaVersion` y `recontactoVenceAt`. La fecha estimada identifica una importación histórica. La versión inicial es 1 y cambia con la etapa o corrección de cierre. La toma por sí misma conserva esa versión.

| Método | Ruta | Contrato |
| --- | --- | --- |
| GET | `/leads/opciones` | Devuelve `diasCierres`, los días de cierres recientes que muestra el tablero. El tablero, los movimientos y la ficha editable están disponibles para toda inmobiliaria. Los recordatorios y sus avisos se eligen en `/crm/gestion`. |
| GET | `/leads/propiedades` | Devuelve `data` con `id` y `titulo` de propiedades visibles con consultas de la bandeja. Excluye borradores y el probador web. |
| GET | `/leads/pipeline` | Requiere lectura. Una columna por etapa o solo la elegida con `etapa`. Cada columna tiene `etapa`, `total`, `tarjetas` y `siguiente`. El corte temporal aparece en `cierres_desde`. |
| GET | `/leads/:id/ficha/rapida` | Admin o vendedor asignado. Devuelve datos y fuentes por campo, versión, búsquedas, faltantes, compromiso, temperatura y hasta tres recomendaciones y reacciones recientes. Acepta `busqueda_id` para seleccionar otra búsqueda. |
| GET | `/leads/:id/ficha` | Mantiene actual, historial y cursores de mensajes, propiedades y reacciones. Agrega `rapida`, `ediciones` y `siguiente_equipo`. Usar `cursor_equipo` para recorrer las correcciones por versión descendente. |
| PATCH | `/leads/:id/ficha` | En una consulta abierta con edición habilitada, requiere `version`, `campo`, `motivo` y `accion` igual a `corregir` o `liberar`. Enviar `valor` tipado al corregir. Una versión vencida devuelve 409. |
| GET | `/leads/:id/hilo` | Cronología del detalle. Devuelve `conversacion` o null, `data` en orden ascendente dentro de la página y `siguiente` para retroceder. |
| GET | `/leads/:id/actividad` | Requiere lectura. Devuelve `data` con ID, fecha, versión, etapas anterior y actual, origen, actor, motivo y referencia de evento, y `siguiente`. En esta fase incluye únicamente movimientos comerciales. Una corrección repite la etapa y conserva la fecha de inicio. |
| PATCH | `/leads/:id/etapa` | Requiere escritura. Recibe `etapa`, `version`, `operacion_id` UUID y `motivo` opcional de 1 a 500 caracteres. |
| POST | `/leads/:id/close` | Ganada exige `operacion` venta o alquiler. Perdida exige `motivo` entre no_califica, sin_respuesta, sin_interes, presupuesto, eligio_otra u otro. Admite `nota` de hasta 1000 caracteres. El par opcional `version` y `operacion_id` activa el control de escritura y repetición. Sin ambos conserva el contrato anterior y devuelve el lead completo. |

La versión humana empieza en cero y aumenta por consulta. Sin `busqueda_id` se edita la consulta o su búsqueda principal. Para búsquedas adicionales se admiten operación, tipo, zonas, ciudad, dormitorios, moneda, importes, requisitos y preferencias. La temperatura de la conversación admite `fria`, `tibia`, `caliente` o null para dejarla sin evaluar. Liberar restaura la última fuente disponible, incluso cuando el interesado retiró el criterio. El registro de un avance no cambia de etapa hasta que el vendedor confirma el movimiento por separado.

**Conversaciones sociales.** `GET /v1/leads/:id/hilo` incluye `conversacion.resumen` cuando hay un hilo visible. El valor es `null` o un objeto con `estado`, `detalles`, `siguiente` y `fecha`. Se proyecta el resumen guardado sin invocar a Martina. Listado, Pipeline y analíticas admiten el filtro `canal=tiktok`. TikTok permite consultar conversaciones de demostración sin cuenta conectada y con `salida_activa=false`.

**Paginación y reversión.** Los cursores de Pipeline y actividad pertenecen a la inmobiliaria, usuario y rol que los obtuvieron. Pipeline también comprueba columna y filtros. Actividad comprueba la consulta. Ante `VALIDATION_ERROR` por cursor inválido, volver a pedir la primera página. Cada lectura verifica los permisos actuales.

El cuerpo de `GET /leads/:id/hilo` incluye `tablero`. Si es falso, mostrar el detalle clásico y descartar los filtros de etapa y cierres al volver al listado. Reiniciar la paginación del hilo cuando cambie su ámbito, por ejemplo tras una reasignación o al desactivar la lectura del tablero.

**Detalle y actividad.** La consulta con `sin_notas=true` permite obtener la cabecera y el historial de estados sin descargar todas las notas. `GET /leads/:id/hilo` admite `limit` de 1 a 50 y `cursor`. La primera respuesta contiene los eventos más recientes. Cada entrada tiene `id`, `fecha` UTC con microsegundos, `autor` opcional y `datos.tipo` entre `mensaje`, `nota`, `etapa`, `toma`, `asignacion`, `pase` y `avance`. El campo opaco `ambito` vincula el cursor con el usuario, la consulta, la asignación del hilo y los permisos de lectura. Si cambia, descartar las páginas acumuladas y usar la nueva página inicial. Leer no toma la consulta.

Se incluyen mensajes, derivaciones y avances de la conversación visible de actualización más reciente. Las notas, tomas y reasignaciones pertenecen a la consulta. Las etapas requieren lectura del tablero. Se conserva el acceso a la bandeja aun cuando el tablero o Martina estén desactivados. El panel muestra el mensaje de origen en consultas sin hilo.

`salida_activa` indica que el canal tiene destino y cuenta activa. Para enviar texto, el responsable vigente usa `POST /conversations/:id/messages` con `contenido`, `asignacion_id` y la misma `operacion_id` UUID en cada reintento del mismo contenido. El servidor vuelve a validar los permisos y la disponibilidad. Las notas solo usan `POST /leads/:id/notes`.

Las tarjetas incluyen identidad, etapa y versión, canal, responsable, propiedad, `tomadoAt`, `atencion`, `venceAt`, `temperatura` y `puedeMover`. La escritura requiere además la capacidad del tenant y un destino válido. Los criterios provienen de la búsqueda principal activa o del último perfil visible. Se devuelven `operacion`, `tipos`, `zonas`, `ciudad`, `presupuestoMin`, `presupuestoMax`, `moneda`, `siguientePaso` y `fechaPaso`. Los valores desconocidos son nulos o listas vacías. La respuesta omite el contenido de los mensajes.

El filtro `temperatura` acepta `fria`, `tibia`, `caliente` y `sin_evaluar`. Usa el hilo visible más reciente, con desempate por ID. Sin evaluar incluye consultas sin conversación. `atencion=true` requiere una derivación pendiente y `sin_tomar=true` selecciona consultas sin fecha de toma.

Para comparar con la lista, enviar los mismos `q`, `canal`, `assigned_to`, `property_id`, `estado`, `etapa`, `temperatura`, `clasificacion`, `atencion`, `sin_tomar`, `excluir_agente_web` y elegir `cierres=todos`. El valor predeterminado `recientes` usa `diasCierres` de `/v1/leads/opciones` para ganadas y perdidas (30 días por defecto). Pipeline y actividad admiten `limit` de 1 a 50 (15 por defecto) y orden descendente por fecha e ID. Para continuar una columna enviar su `etapa` y el `cursor` opaco devuelto en `siguiente`, conservando los filtros. Un valor nulo indica fin.

Ejemplo de movimiento con versión 2 y respuesta abreviada del servidor

```http
PATCH /v1/leads/4762534c-ebe5-4a3b-9280-555337a8007c/etapa
Content-Type: application/json

{"etapa":"visita","version":2,"operacion_id":"69df3f73-b4f0-4180-bddb-6f16ad488469","motivo":"Horario confirmado"}
```

```json
{"lead":{"id":"4762534c-ebe5-4a3b-9280-555337a8007c","estado":"en_contacto","etapa":"visita","etapaVersion":3,"etapaDesde":"2026-12-18T15:00:00.000Z"}}
```

Los cambios versionados devuelven esta proyección también al reintentar la misma operación. Reutilizar un UUID con otro contenido o enviar una versión vencida devuelve 409. Tras un conflicto volver a leer antes de decidir. El servidor rechaza datos o cursores inválidos con 400, permisos insuficientes con 403 y recursos ocultos por RLS con 404.

Solo el sistema establece `con_agente`. Para devolver a `para_contactar` se exige motivo. Se puede pasar a `dormida` desde `en_seguimiento` y a `recontacto` desde `dormida` con constancia en el motivo. Una visita o negociación representa confirmación manual. Los cierres se corrigen por la ruta de cierre. La [matriz de estados](plan-crm-comercial.md) especifica la compatibilidad con los cuatro estados previos.

### Seguimiento comercial y tareas

`GET /v1/leads/:id` incluye `recontactoVenceAt` como instante o null. El tablero muestra `venceAt`, dando prioridad a la derivación pendiente. Para registrar un intento manual, mover de Dormida a Recontacto con responsable, versión, UUID de operación y motivo. Con automatizaciones activas, un envío humano aceptado también inicia el ciclo. Abrir un enlace, encolar o reintentar la misma operación conserva el reloj. Una entrada posterior cancela el vencimiento. La transición automática a Seguimiento requiere escritura y automatizaciones activas.

| Operación | Acceso y resultado |
| --- | --- |
| `GET /v1/tasks` | Filtros: `leadId`, `propertyId`, `q` (título, detalle, propiedad o persona), `status` (`abierta`, `pendiente`, `en_curso`, `completada`, `cancelada`), `priority`, `assignedToId`, `page` y `limit` (hasta 50). Primero las abiertas, por prioridad y vencimiento; después las cerradas, de la más reciente a la más vieja. `meta` trae `prioridades: { alta, normal, baja }`, con los demás filtros aplicados, y `vencidas`. Cada tarea lleva `property` y, si se puede ver la consulta, `consulta: { leadId, lead: { assignedTo, nombre, telefono, property } }`; si no, null. |
| `GET /v1/tasks/:id` | `{ task, historial, contactos }`. `historial` son los cambios con su autor; en la creación, `autor: null` es Martina. `contactos` son las últimas personas a las que se les pasó una tarea. |
| `POST /v1/tasks/:id/compartir` | Admin o responsable. `{ nombre, telefono? }`, con el teléfono en formato internacional sin `+`. Deja registrado a quién se le pasó; el mensaje lo manda la persona desde su WhatsApp, no la API. |
| `POST /v1/tasks` | Admin. Agregar `leadId` opcional, `assignedToId` de un admin o del vendedor vigente, `propertyId` opcional y `dueDate` opcional en formato AAAA-MM-DD. Si la recibe otra persona, se le avisa. |
| `PATCH /v1/tasks/:id` | Admin puede cambiar los vínculos o quitarlos mediante `leadId: null` o `propertyId: null`. El responsable puede cambiar únicamente `status`. |
| `martina` en cada tarea | Pedido de un inquilino o propietario que anotó Martina: `{ tipo, contacto, requestId, conversation: { leadId } }`, o null. `contacto` es `inquilino`, `propietario` o `sin_verificar`. `leadId` también filtra estas tareas. El estado de la tarea y el de la solicitud se siguen entre sí. |

Para una tarea vinculada, elegir como título Coordinar visita, Realizar seguimiento, Preparar propuesta o Revisar documentación. La descripción queda vacía. El estado de la tarea es independiente de visitas, etapas y cierres.

### Gestión comercial y canales

Todas las escrituras requieren sesión y CSRF. El administrador accede desde Configuración → Mi inmobiliaria → Gestión comercial.

| Ruta | Acceso y resultado |
| --- | --- |
| `GET /v1/crm/gestion` | Admin. Devuelve `version`, `reglas`, `escritura`, `zona` (desplazamiento UTC en horas), `ejemplo` y las últimas cinco revisiones. |
| `POST /v1/crm/gestion/ejemplo` | Admin. Recibe el objeto de reglas y proyecta los vencimientos desde el momento actual sin guardar. |
| `PUT /v1/crm/gestion` | Admin. Recibe `{version, reglas}` y devuelve la nueva versión. Ante 409 releer y revisar cambios. |
| `GET /v1/crm/avisos/equipo` | Admin. Mapa de canales por ID de usuario elegible. |
| `PUT /v1/crm/avisos/equipo/:id` | Admin. Reemplaza los canales habilitados para un administrador o vendedor activo de su inmobiliaria. |
| `GET /v1/crm/avisos/mios` | Admin o vendedor. Devuelve `equipo` y `personal`. |
| `PUT /v1/crm/avisos/mios` | Admin o vendedor. Reemplaza las preferencias propias. |

El objeto de reglas contiene `diasCierres` (1 a 365), `automatizaciones`, `avisos` y cinco reglas. Cada una lleva `activa`, `plazo`, `dias` (0 domingo a 6 sábado), `desde` y `hasta` en minutos desde medianoche, con fin exclusivo. El horario de atención se interpreta en la zona de la instalación. La asignación conserva su funcionamiento independiente. Los avisos de seguimiento requieren escritura y automatizaciones activas.

| Regla | Plazo inicial | Unidad |
| --- | --- | --- |
| `asignacion` | `HANDOFF_TIMEOUT_MIN` | Minutos hábiles |
| `avance` | 24 | Horas hábiles |
| `silencio` | 7 | Días corridos |
| `sin_respuesta` | 24 | Horas hábiles |
| `respuesta` | 0 | Sin demora dentro del horario de aviso |

Los avisos vencidos fuera de horario esperan el próximo turno habilitado. Las ediciones de calendario se aplican a ciclos nuevos. Desactivar cancela los avisos pendientes de la regla. La reactivación no reconstruye ciclos.

Los canales son un objeto con las claves `nueva`, `asignacion`, `derivacion`, `avance`, `silencio`, `sin_respuesta` y `respuesta`. Cada valor contiene los booleanos `push` y `email`. El correo de alta pública se dirige al responsable o, si falta, a los administradores. El de asignación corresponde a una derivación de Martina. El resto de los correos comienza deshabilitado. El push requiere además preferencia global y dispositivo registrado.

### Analíticas comerciales (MVP)

Los indicadores del MVP son de solo lectura y exclusivos para administradores.
Los indicadores originales miden una **cohorte de leads creados dentro del período** observada en su estado actual.
Los chats web de prueba (`canal=web` con `canal_ref`) se excluyen.

Filtros comunes: `from`, `to` (`AAAA-MM-DD`, máximo 366 días), `timezone`
(IANA), `canal`, `seller_id`, `operacion`, `tipo`, `zona` y `clasificacion`.
Sin fechas se usan los últimos 30 días según `America/Argentina/Tucuman`.

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/analytics/overview` | admin | KPIs de altas, toma, estado actual, conversaciones de Sofía, handoffs e inventario disponible |
| GET | `/analytics/leads` | admin | Volumen diario, distribuciones, asignación, origen de toma, mediana/P90 y pendientes por antigüedad |

El bloque `comercial` de `GET /v1/analytics/leads` conserva los filtros, excluye pruebas, importaciones y fechas estimadas, y no modifica la toma ni la primera respuesta.

- `consultas`, `pendientes` (Para contactar) y `visitas` cuentan consultas únicas de la cohorte. Una visita se confirma por etapa manual o avance de visita agendada o realizada.
- `etapas` informa la mediana de minutos de cada etapa completada. Omite etapas abiertas y correcciones sin transición.
- `recuperacion` expresa el porcentaje de ciclos resueltos de recontacto cuya salida fue una respuesta entrante. Se incluyen `recuperados` y `resueltos`.
- `cierres` agrupa por canal y vendedor. Se usa la fecha del primer cierre dentro del filtro temporal, independientemente del ingreso. Cada consulta cuenta una sola vez y aporta su resultado vigente. `exito` es el porcentaje de `ganadas` sobre `total`. Ambas tasas son null sin denominador.

## 9. Export (info pública para sitios y plataformas de clientes)

Para clientes que tienen su propio sitio web u otra plataforma y necesitan consumir sus propiedades. Autenticación por **API key** (`X-Api-Key: <key>`); la key identifica al tenant y expone sus propiedades **sin campos internos** (`notas`, `user_id`, datos de otros tenants). Solo lectura. El campo `estado` sí se expone para que el sitio del cliente pueda filtrar (ej. mostrar solo disponibles).

**Gestión (panel, admin):**

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET/POST | `/api-keys` | admin | Listar (solo `prefix`) / crear `{ nombre }` → devuelve la key completa **una sola vez** |
| DELETE | `/api-keys/:id` | admin | Revocar |

**Consumo (con `X-Api-Key`, rate limit 120 req/min por key, CORS abierto):**

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/export/properties` | Propiedades del tenant, **nunca borradores**. Filtros: `operacion, tipo` (`monoambiente` = departamento con 0 dormitorios), `estado` (no acepta `borrador`), `zona, ciudad, precio_min, precio_max, ambientes, dormitorios_min, updated_since` (sync incremental). Orden: `sort=recent\|price-asc\|price-desc`. Paginado (`page`, `limit` máx. 100) |
| GET | `/export/properties/:idOrSlug` | Ficha pública + galería (URLs absolutas). Resuelve por uuid o por `slug` |
| GET | `/export/ciudades` | Ciudades con inventario, alfabéticas y sin repetir. Filtro opcional `estado` — puebla el selector del sitio sin traer el listado entero |
| GET | `/export/site` | Datos de la inmobiliaria (nombre, logo, config de contacto) |

Incluye los campos públicos del formulario único (`cochera`, `ambientesLista`, `comodidades`, `servicios`, `aceptaNinos`, `garantia`, `deposito`, `disponibilidad`, etc.); nunca los datos internos.

`ambientes` y `dormitorios_min` son **mínimos** (`3` ⇒ 3 o más), criterio inmobiliario. Sin filtro `estado` se devuelve todo menos borradores: cada sitio decide si muestra reservadas o vendidas. El orden lleva `id` como criterio secundario para que la paginación no duplique ni saltee filas.

Cache: `s-maxage=60, stale-while-revalidate`. `updated_since` + webhooks (`property.published/updated/...`, ver `webhooks.md`) permiten a los clientes mantener réplicas sincronizadas sin polling agresivo. Estos mismos endpoints servirán al futuro sitio público propio de la plataforma.

## 10. Webhooks (gestión)

Ver `webhooks.md` para el contrato de entrega. Gestión:

| Método | Ruta | Rol |
|---|---|---|
| GET/POST | `/webhooks` | admin (del tenant), super_admin (globales con `?scope=global`) |
| PATCH/DELETE | `/webhooks/:id` | idem |
| GET | `/webhooks/:id/deliveries` | idem — últimas entregas con status y payload |
| POST | `/webhooks/:id/test` | idem — envía evento `ping` |

## 11. Plataforma

### Canales de mensajeria

`GET /integrations/channels` devuelve las cuentas visibles para el admin del
tenant. Cada cuenta incluye `connection_mode` (`unknown`, `coexistence` o
`cloud_api`) y `disconnected_at` nullable, ademas del estado y snapshot del
numero. Estos campos son aditivos y no cambian el contrato `/v1` existente.

El workflow Zernio abre conversaciones con `channel_account_id` y
`provider_conversation_id` además de `canal_ref`. Ambos campos se envían juntos
y permiten resolver una conversación por cuenta + ID del proveedor. Un
`message.sent` con `source=whatsapp_business_app` se registra como mensaje de
vendedor, silencia el bot y marca la atención con usuario desconocido; uno con
`source=cloud_api` sólo se audita y nunca se interpreta como intervención humana.

### Seguimiento automático de WhatsApp

### Planes, límites y consumo

`super_admin` administra los planes en `/platform/plans`. Un plan es `{ nombre, descripcion, limites, funciones, moneda, precioMensual, precioAnual, orden, recomendado }`; un precio `null` es sin precio.

| Ruta | Resultado |
| --- | --- |
| `GET /platform/plans` | Primero los activos. Cada uno con las inmobiliarias que lo tienen |
| `POST /platform/plans` | Crea un plan |
| `PATCH /platform/plans/:id` | Además del plan, `aplicar` y `desde`. Si cambian precio, funciones o límites y hay clientes: `nuevos` archiva el plan con sus condiciones y crea otro con el mismo nombre; `todos` cambia el mismo plan, o programa el pase si `desde` es futuro. Nombre, descripción y orden siempre cambian en el lugar |
| `POST /platform/plans/:id/estado` | `{ archivado }`, o `{ inicial: true }` para asignarlo en las altas |
| `DELETE /platform/plans/:id` | Solo si nadie lo tiene ni lo tiene programado, y no es el de las altas |
| `POST /platform/tenants/:id/pedido-plan/rechazar` | Rechaza el pedido de la inmobiliaria. Se aprueba cambiándole el plan |

Las claves de `limites` son `propiedades`, `usuarios`, `canales`, `mensajes_ia`, `seguimientos`, `contratos_ia` y `espacio_mb`; `null` o ausente es sin límite. Las de `funciones` son `martina`, `alquileres`, `web` y `plantillas`; ausente es incluida, salvo Martina. `tenants.limites` y `tenants.funciones` guardan las excepciones de una inmobiliaria con la misma forma: una clave presente pisa al plan. La base deja el resultado en `tenants.funciones_activas`, que también devuelve `GET /auth/me` en `funciones`.

| Función apagada | Qué pasa |
| --- | --- |
| `martina` | Deja de responder y se cortan los seguimientos. Las consultas entran para el equipo |
| `alquileres` | Las rutas de contratos, cobros, ajustes, solicitudes e importación responden 403, el portal no abre y no se emiten cargos ni avisos. Personas y documentos siguen |
| `web` | El sitio se despublica y vuelve a publicarse solo al incluirla de nuevo. Se puede seguir editando |
| `plantillas` | No se administran ni se envían |

No se borra nada: al volver a incluirla, los datos están como quedaron.

| Límite | Al completarlo |
|---|---|
| `propiedades`, `usuarios`, `canales` | El alta responde `422 LIMIT_EXCEEDED`. Lo existente sigue funcionando. En usuarios cuentan las invitaciones pendientes; en canales, WhatsApp e Instagram |
| `mensajes_ia` (mes) | Las consultas nuevas pasan al equipo con el motivo `limite_mensual` y un aviso fijo. No se llama al modelo |
| `seguimientos` (mes) | No se mandan más recordatorios ni novedades hasta el mes siguiente |
| `contratos_ia` (mes) | Los contratos en PDF se siguen subiendo, pero no se leen: se cargan a mano con el archivo a la vista |
| `espacio_mb` | Subir fotos, documentos o comprobantes responde `422 LIMIT_EXCEEDED`. No corta lo que llega por el chat ni lo que sube un inquilino en el portal. Se mide sobre el disco y se guarda cinco minutos |

El mes es calendario, en horario de Tucumán. Se avisa a los administradores al 80 % y al completar cada cupo; al completarlo también a la plataforma. Un mensaje se cuenta al enviarse: borrar la consulta no devuelve cupo.

### Inicio de la plataforma

`GET /platform/inicio`, solo `super_admin`: `invitaciones` de cuentas en las que no entró nadie, `sinComprobante` (cuántos pagos), `feedback` sin respuesta, `cupos` mensuales completos, `puesta` en marcha de cada inmobiliaria activa y la última `actividad`. En `puesta`, cada paso es sí o no; falta la clave de lo que su plan no incluye. Los vencimientos y los pedidos salen de `GET /tenants`.

### Estadísticas de la plataforma

Solo `super_admin`. Los meses son calendario, en horario de Tucumán, y se comparan con la misma cantidad de meses anteriores.

| Ruta | Resultado |
| --- | --- |
| `GET /platform/estadisticas?desde=2026-10&hasta=2026-12` | `serie` por mes, `anterior`, `ahora` y `respuesta` (mediana en minutos). Con `inmobiliaria`, de una sola; sin ella suma `inmobiliarias`, `ahoraPorInmobiliaria` y `respuestas` para comparar. Hasta dos años |
| `GET /platform/precios-ia` | Precios cargados y modelos usados |
| `PUT /platform/precios-ia` | `{ modelo, desde, entrada, salida, unidad }`. USD por millón de tokens desde ese mes; `unidad` es por archivo, para los audios |
| `DELETE /platform/precios-ia` | `{ modelo, desde }` |

Cada dato es `{ tema, clave, valor }`. Los totales son la suma de las filas de cada inmobiliaria (`estadisticas()` en la base), y las consultas y chats siguen la misma regla que sus propias analíticas: no cuentan las pruebas del panel. El costo de IA (`ia_costo`, con clave `uso|modelo`) falta si el modelo no tenía precio ese mes. El ingreso esperado y las cantidades a fin de mes salen de `fotos_mensuales`, desde diciembre de 2026.

### Avisos de Cubiko

Solo `super_admin`, bajo `/platform/avisos`. Los avisos del trabajo de cada inmobiliaria (consultas, alquileres) son otra cosa y no pasan por acá.

| Ruta | Resultado |
| --- | --- |
| `GET /preferencias`, `PUT /preferencias/:tipo` | Los activadores de quien está en la sesión: `{ campana, correo, push }` por tipo |
| `POST /alcance` | `{ destino, equipo }` devuelve cuántas `inmobiliarias` y `personas` lo recibirían |
| `GET /envios`, `POST /envios` | Avisos escritos a mano. `destino` es `{ a: "todas" }` o `{ a: "plan" \| "cuenta" \| "elegidas", valores }`; con `programadoPara` sale después y con `fijoHasta` queda arriba en el panel |
| `POST /envios/:id/cancelar` | Solo si todavía no salió |
| `GET /automaticos`, `PUT /automaticos/:tipo` | Texto y canales de lo que Cubiko manda solo. Las variables van entre llaves; una que el aviso no conoce responde 400 |
| `GET /historial` | Filtros `canal`, `estado`, `inmobiliaria`, `envio` y `pagina`. Últimos 90 días |
| `POST /historial/:canal/:id/reintentar` | `correo` o `push` fallidos. Las invitaciones y las claves no: llevan un enlace que no se guarda |

En el panel, `GET /avisos-fijos` y `POST /avisos-fijos/:id/cerrar` son de la persona de la sesión. Las rutas de `/push` valen también para `super_admin`.

Los correos salen de una cola con cuatro intentos en 36 minutos. `POST /webhooks/resend`, fuera de `/v1`, recibe de Resend si cada uno llegó, se abrió o rebotó; exige la firma con `RESEND_WEBHOOK_SECRET`.

### Salud del servicio

Solo `super_admin`, bajo `/platform/salud`. Da estados, fechas y cantidades; nunca el contenido de un chat ni datos de un cliente.

| Ruta | Resultado |
| --- | --- |
| `GET /` | `servicios` (base, Martina, Zernio, correo, disco y respaldo), `procesos` (cada tarea automática, su última vuelta y lo que tiene en espera) e `incidentes` de 30 días |
| `POST /revisar` | Revisa todos los servicios en el momento. Solos se revisan cada minuto, y Zernio cada cinco |
| `GET /canales?inmobiliaria=` | WhatsApp e Instagram de cada una: estado, último mensaje recibido y enviado, envíos con problemas y plantillas rechazadas o pausadas |
| `GET /fallas`, `POST /fallas/reintentar` | Lo que falló en siete días. `{ tipo, id? }`; sin `id`, todas las de ese tipo. Solo lo que no puede mandarse dos veces: `entrante` (hasta 24 h), `plazo`, `webhook`, `correo` y `push` |

Un servicio caído o una tarea detenida abre un incidente, avisa a los diez minutos y otra vez al volver. Un canal avisa en el momento. `channel_accounts.estado` pasa a `error` cuando Zernio informa que se desconectó, y vuelve a `activa` si se recupera o si entra un mensaje; `desconectada` es cuando lo quitaron desde el panel.

`POST /webhooks/respaldo`, fuera de `/v1`, recibe el aviso de Dokploy al terminar cada respaldo, con `Authorization: Bearer` y `BACKUP_WEBHOOK_SECRET`.

### Soporte y equipo

`super_admin` tiene dos niveles, en `users.nivel`. `completo` puede todo. `soporte` solo usa las rutas de la lista de `src/lib/niveles.ts`; el resto responde 403, y una ruta nueva queda afuera hasta sumarla. No le llegan precios, pagos, ingresos ni costo de IA.

Sin la verificación en dos pasos activa, un `super_admin` solo puede usar `/auth/*`, `/users/me` y `/platform/security/*`. `EXIGIR_2FA=false` la vuelve opcional en desarrollo; en producción la API no arranca así. `GET /auth/me` devuelve `nivel` y `falta2fa`.

| Ruta | Quién | Resultado |
| --- | --- | --- |
| `GET/POST /platform/operators`, `PATCH/DELETE /platform/operators/:id` | Completo; Soporte solo lo lee | El equipo, con nivel, dos pasos, último ingreso y sesiones abiertas. Nadie cambia su propio nivel y siempre queda uno completo activo |
| `POST /platform/operators/:id/sesiones` | Completo | Cierra todas las de esa persona |
| `GET /platform/security`, `POST /platform/security/sesiones/cerrar` | Cada uno | Sus sesiones con el dispositivo. Con `{ id }` cierra una; sin `id`, todas menos la actual. Se corta en el momento |
| `POST /platform/security/2fa/setup`, `/enable` | Cada uno | Activa los dos pasos o los pasa a otra app. Con los dos pasos activos, `setup` pide también el código |
| `GET/PUT /platform/soporte/contacto` | Completo | `{ whatsapp, correo, horario }` que ven las inmobiliarias |
| `GET /platform/tenants/:id/soporte` | Los dos | Los accesos que dio la inmobiliaria y quién entró |
| `POST /platform/tenants/:id/soporte/pedir` | Los dos | Les avisa a sus administradores |
| `POST /platform/tenants/:id/soporte/entrar` | Los dos | `{ url }` del panel, con un código que sirve una vez y por un minuto |
| `GET /soporte` | `admin`, `agente` | El contacto y el acceso abierto, si hay |
| `GET/POST /cuenta/soporte`, `POST /cuenta/soporte/cortar` | `admin` | Da acceso por `{ horas }`, de 1 a 24, o lo corta |
| `POST /auth/soporte` | Pública | Cambia el código por la sesión de soporte |

La sesión de soporte ve lo que ve el administrador que dio el permiso. Termina con el permiso, no se renueva, y se corta si lo cierran o si esa persona deja el equipo. No puede guardar: `requireAuth` rechaza todo lo que no sea una consulta y cada transacción se abre en solo lectura, así que Postgres también lo rechaza.

### Gestión de clientes

Todas exigen `super_admin`. Cada cambio queda en `platform_audit` con su `detalle`: `cambios: [{ campo, antes, despues }]` o datos sueltos.

| Ruta | Resultado |
| --- | --- |
| `POST /tenants` | Además de lo básico acepta `ciclo`, `prueba_hasta`, `responsable` y `telefono`. |
| `PUT /platform/tenants/:id/cliente` | `{ nombre, razonSocial, cuit, responsable, telefono, email, origen }`. Texto vacío borra el dato. |
| `POST /platform/tenants/:id/notas` · `DELETE …/notas/:nota` | `{ texto }`. Notas internas con autor y fecha. |
| `POST /platform/tenants/:id/invitaciones` | `{ email, rol }`. No cuenta contra el límite de usuarios del plan. |
| `PATCH …/invitaciones/:id` · `DELETE …/invitaciones/:id` | Con `{ email }` corrige el correo; sin cuerpo la reenvía. El enlace anterior deja de servir. |
| `PATCH …/usuarios/:id` | `{ rol?, estado? }`. 409 si la inmobiliaria queda sin un administrador activo; vale también para `PATCH /users/:id`. |
| `POST …/usuarios/:id/clave` · `POST …/usuarios/:id/sesiones` | Manda el enlace para crear una clave nueva, o cierra sus sesiones. La plataforma no conoce ni cambia contraseñas. |
| `POST /platform/tenants/:id/baja` | `{ motivo, detalle? }`. Suspende la cuenta y guarda el motivo. `PATCH /tenants/:id` con `{ estado: "activo" }` la deshace. |
| `DELETE /platform/tenants/:id` | `{ confirmacion: slug }`. Borra todo, con sus archivos. Solo a los 90 días de la baja o si nadie llegó a entrar. |
| `GET /platform/actividad` | Filtros `inmobiliaria`, `persona`, `tipo` (`clientes`, `pagos`, `planes`, `equipo`) y `pagina`. |

Sin correo configurado, y fuera de producción, las invitaciones y el enlace de clave responden `dev_url` para entregarlos a mano.

### Suscripción y Mi cuenta

| Ruta | Acceso y resultado |
| --- | --- |
| `GET /cuenta` | Admin. `estado` (`prueba`, `al_dia`, `vencida`, `suspendida` o `sin_vencimiento`), `desde` y `vence` del período que corre, `ciclo`, `plan`, `precio` (`{ moneda, importe }`, con lo acordado), `transferencia`, `limites`, `uso`, `inmobiliaria`, `pagos` sin los anulados y la última `solicitud` de datos. |
| `GET /cuenta/planes` | Admin. Los planes activos con precio, el propio, y el pedido de cambio pendiente. |
| `POST /cuenta/pedido-plan` | Admin. `{ plan_id }`. Avisa a la plataforma. 409 si ya hay uno pendiente. |
| `POST /cuenta/datos` | Admin. Pide una copia de los datos y avisa a la plataforma. 409 si hay otra sin enviar. |
| `POST /platform/tenants/:id/pagos` | super_admin. `{ fecha, desde, hasta, moneda, importe, medio, nota? }`. `nota` es interna. |
| `POST /platform/tenants/:id/pagos/:pago/anular` | super_admin. `{ motivo }`. Deja de contar para el vencimiento; el registro y su comprobante quedan. |
| `POST` y `GET /platform/tenants/:id/pagos/:pago/comprobante` | super_admin. Se sube con `?nombre=` y el archivo en el cuerpo, como `application/octet-stream`: PDF, JPG, PNG o WebP de hasta 10 MB. Uno nuevo reemplaza al anterior. |
| `GET /cuenta/pagos/:pago/comprobante` | Admin. El de un pago propio que no esté anulado. |
| `GET /platform/pagos` | super_admin. De todas las inmobiliarias. Filtros `mes`, `medio`, `moneda` y `ver` (`sin_comprobante` o `anulados`). `totales` por moneda, sin convertir. |
| `PUT /platform/tenants/:id/precio` | super_admin. `{ precio: { importe, moneda, motivo, hasta } }`, o `null` para volver al del plan. Vale para la forma de pago actual. |
| `POST /platform/tenants/:id/recordatorio` | super_admin. Aviso en el panel y correo a los administradores. Devuelve a cuántos les salió el correo. |
| `GET` y `PUT /platform/transferencia` | super_admin. `{ alias, titular, indicaciones }`. Se ven en Mi cuenta y van en el recordatorio. |
| `GET /platform/tenants/:id/datos` | super_admin, con un pedido pendiente o la inmobiliaria de baja. `.zip` con una planilla por tema: propiedades, personas, consultas, mensajes, contratos, cargos, pagos y tareas. |
| `POST /platform/tenants/:id/datos/enviar` | super_admin. `{ por: "correo" }` la manda a quien la pidió; `{ por: "manual" }` la marca como enviada. |

`vence` es la fecha más lejana entre el fin de la prueba y lo que cubren los pagos. Una cuenta vencida sigue funcionando: la suspensión se hace a mano. Cinco días antes de vencer, y otra vez al vencer, sale un aviso a los administradores y a la plataforma. `GET /tenants` y `GET /platform/tenants/:id` incluyen el estado de cuenta y el precio.

El estado, el vencimiento y el precio salen de una sola función de la base, `cuentas()`. `fotos_mensuales` guarda cómo terminó cada mes cada inmobiliaria: estado, plan, precio, propiedades, contratos y usuarios. La tarea automática la actualiza cada hora hasta que el mes termina.

Cada pago guarda su `origen` (`manual` o `automatico`) y un `externo_id` único, para la pasarela.

`consumo_mensual` suma mensajes, seguimientos y los tokens que informa `agent-ia` en `uso` (respuestas, lectura de adjuntos y pruebas). `GET /platform/tenants/:id` agrega `metricas`: uso del plan, consultas del mes, contratos vigentes y último ingreso. Son solo totales, sin nombres, teléfonos ni mensajes.

`tenants.martina_habilitada` se cambia únicamente desde la plataforma. Deshabilitarla corta las credenciales de `agent-ia` para esa inmobiliaria y cancela los seguimientos. Las consultas siguen entrando.

`agente_activo` es la pausa de Martina que maneja la inmobiliaria. Encenderla requiere `martina_habilitada`; si no, responde 409. Cuando está
en `false`, `conversation.bot_activo` se devuelve en `false` aunque la
conversación conserve `estado=bot`, y se cancelan todos los seguimientos
pendientes. Al volver a encenderlo no se reponen vencimientos anteriores: Sofía
retoma en el próximo mensaje entrante de cada conversación que siga en `bot`.
Este interruptor es independiente de `seguimiento_activo`.

Una respuesta normal de Sofía programa dos recontactos con intervalos continuos
de dos horas, sin pausa por horario laboral. Cada mensaje entrante del lead o
una intervención humana cancela el vencimiento pendiente. Dos horas después del
segundo recontacto sin respuesta, el backend clasifica el lead como `fantasma`,
lo asigna por round-robin y pasa la conversación a `esperando_humano`.

El handoff generado lleva `motivo=seguimiento_sin_respuesta` y
`reasignable=false`, por lo que no entra al cron de handoffs vencidos. El worker
usa claim con lease, envía a Zernio fuera de la transacción y solo avanza la
etapa después de un envío exitoso. Si no hay vendedor, reintenta la finalización
sin apagar a Sofía.

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/health` | — | Liveness (BD incluida) para monitoreo |
| GET | `/admin/metrics` | super_admin | Tenants activos, propiedades, usuarios, leads por período |

## 12. Herramientas del agente: búsqueda e identificación

Todas las rutas siguientes tienen prefijo `/v1`, autenticación `X-Api-Key`,
scope `agent:read` y contexto RLS `agent` del tenant de la key. No devuelven
`notas`, `user_id` ni `tenant_id` de propiedades. Ampliación aditiva de 2026-08-30.

### Buscar opciones

`GET /agent/properties`: conserva `q`, `operacion`, `tipo`, `estado`, `zona`,
`ciudad`, `precio_min`, `precio_max`, `ambientes` (mínimo), `dormitorios_min`,
`sort`, `page` y `limit` (default 5, máximo 20).

Nuevos filtros opcionales:

| Parámetro | Valores / significado |
|---|---|
| `zonas` | Hasta 10 zonas alternativas, separadas por coma o como parámetros repetidos. Se unen con `zona` por OR |
| `moneda` | `ARS`, `USD`; no hay conversión monetaria |
| `mascotas` | `se_permiten`, `no_se_permiten`, `sin_especificar` |
| `amoblado` | `amoblado`, `sin_amoblar`, `sin_especificar` |
| `dormitorios_max` | Entero >= 0, mayor o igual al mínimo |
| `ambientes_exactos` | Entero >= 0; no cambia la semántica mínima de `ambientes` |
| `excluir_ids` | Hasta 50 UUIDs, separados por coma o parámetros repetidos |
| `excluir_slugs` | Hasta 50 slugs reales, separados por coma o parámetros repetidos |

Desde 2026-08-31, tanto `zona` como los elementos de `zonas` aceptan alternativas
separadas por coma o por la conjunción `o`: `zona=Barrio Norte o Centro` busca
cualquiera de las dos. Se combinan ambos parámetros, se eliminan duplicados sin
distinción de acentos/mayúsculas y se valida un máximo total de 10 zonas.
`meta.filtros_aplicados.zonas` muestra la lista separada. No se interpreta `y`
ni se extraen ubicaciones de frases generales en `q`.

Equivalencia de inventario confirmada: para propiedades con ciudad
`San Miguel de Tucumán` (comparación sin acentos/mayúsculas), las etiquetas
completas `Barrio Norte`, `Norte` y `ZON NORTE` coinciden entre sí. No se amplía
a `Lomas del Norte`, `Zona Norte` ni otras variantes sin confirmar. Fuera de
esa ciudad, o cuando falta ciudad en la propiedad, se conserva la comparación
literal anterior sin expandir alias. El filtro de ciudad enviado sigue aplicando;
no se modifica la información almacenada ni se infiere ubicación desde títulos.

`q` busca todas las palabras normalizadas (sin acentos y con algunos alias de
tipos) sobre título, descripción, dirección, zona, ciudad, tipo y operación.
No es búsqueda semántica, por radio ni interpretación general de negaciones.
Las alturas numéricas se comparan como palabras: 660 no coincide con 6600.
Zonas/ciudad se comparan sin acentos. Tipo desconocido mantiene compatibilidad:
se ignora y se informa en `meta.advertencias`; el modelo no debe asumir que se aplicó.

Por defecto se conserva la inclusión de `disponible` y `privado`. La tool no
expone `estado` al modelo. Exclusiones se aplican antes de contar y paginar.
En `operacion=alquiler`, propiedades `ambos` filtran y ordenan por
`precio_alquiler`/`moneda_alquiler`, sin usar venta como reemplazo si faltan.
Sin moneda se mantienen los filtros numéricos por compatibilidad, con advertencia;
el orden por precio agrupa monedas, no compara ARS con USD. Expensas no se suman.

Respuesta: `{ data, meta }`. Cada propiedad agrega `precio_consulta` y
`moneda_consulta` según la operación, sin modificar `precio`/`moneda` existentes.
`meta` agrega `filtros_aplicados` y `advertencias` (array de strings).

Sin `sort` se ordena por relevancia: destacada, con fotos, dormitorios justos, precio cercano al presupuesto y carga reciente. `sort=recent` conserva el orden anterior. `tipo=monoambiente` incluye los departamentos con 0 dormitorios.

`alternativas_mas_dormitorios` trae hasta tres opciones cuando la búsqueda fija `dormitorios_max`, `precio_max` y `moneda`: más dormitorios y hasta un 10% sobre el tope, con `diferencias` en texto. Nunca cuentan como coincidencias.

### Buscar parecidas

`GET /agent/properties/:idOrSlug/similares`: propiedades ofrecibles parecidas a una de referencia, con `agent:read`. Acepta `operacion`, `precio_max`, `moneda`, `mascotas`, `excluir_slugs`, `conversacion_id` (omite las descartadas en ese chat) y `limit` (default 5, máximo 10). Filtra por operación, tipo compatible, un dormitorio de diferencia y entre 70% y 130% del precio; `precio_max` reemplaza ese techo y, si su `moneda` es otra, se busca en esa moneda sin convertir. Ordena por zona, ciudad, tipo, dormitorios y precio.

Cada resultado agrega `precio_consulta`, `moneda_consulta` y `diferencias`. `meta.referencia` es la propiedad consultada. La referencia puede estar reservada, vendida, alquilada o próxima a publicarse; borradores, pausadas y ajenas responden 404.

### Propiedades que ya no se ofrecen

`ver_propiedad`, `identify` y `similares` devuelven de una reservada, vendida, alquilada o próxima solo `{ id, titulo, estado, disponible: false }`: sin precio, dirección, fotos ni enlace. El título respeta la privacidad de ubicación.

### Identificar una referencia

`GET /agent/properties/identify?referencia=...&direccion_estricta=true`: con `direccion_estricta`, una referencia con altura se compara solo con la dirección; un título que la mencione no la reemplaza y no se proponen otras alturas. `referencia` es un string obligatorio, 1 a 500
caracteres. Acepta dirección/título, UUID, slug generado con prefijo de operación
y URL del dominio público configurado para el tenant. No descarga URLs.
Enlaces externos requieren otra referencia; no se leen redes sociales.

Respuesta 200: `{ resultado, propiedad, candidatos, total, motivo? }`.
`resultado`: `identificada`, `ambigua` o `no_identificada`. `propiedad` es null
salvo identificación; `candidatos` contiene hasta 5 propiedades públicas para
aclarar, no confirmaciones. `total` puede superar cinco. Reconoce también
una unidad reservada, vendida, alquilada o próxima, sin ofrecerla.
Si la altura no coincide, las referencias similares quedan ambiguas; nunca se
confirma automáticamente otra altura. Tampoco se elige una unidad si hay varias.

### Configuración de Martina

`PATCH /tenants/current` acepta en `agent_config` los datos propios de la inmobiliaria, todos opcionales. Los requisitos para alquilar no van acá: son de cada propiedad. Campos: `nombre` (40), `presentacion` (160), `quien_atiende` (60), `ciudad` (100), `tono` (300), `faq` (4000), `reglas_catalogo` (2000), `instructions` (6000) y `model`. Sin configuración, Martina atiende con la guía común de `agent-ia`. `GET /agent/config` agrega `inmobiliaria: { nombre }`.

### Origen de cada mensaje y adjuntos

`GET /agent/conversations/:id/context` agrega `inmobiliaria`, `campos_corregidos` (campos de la ficha que editó el equipo) y, por mensaje, `cita` (`{ rol, extracto }` o `{ desconocida: true }`), `anuncio` (`{ headline, body }` del aviso por el que llegó) y `automatico` en los recordatorios.

Los adjuntos de WhatsApp e Instagram se bajan de Zernio (la API key solo viaja a `zernio.com`) y se guarda una copia privada en `LOCAL_STORAGE_DIR/private`, con el tipo tomado del contenido y hasta 20 MB. Se guardan aunque el chat lo atienda una persona. Al borrar la consulta se borran sus archivos.

| Adjunto | Qué lee Martina |
|---|---|
| Audio (OGG, MP3, M4A, WebM) | `[Audio]` y la transcripción |
| Imagen (JPG, PNG, WebP) | `[Imagen, sin verificar]`, qué es y las referencias a propiedades |
| PDF, Word (`docx`), planilla (`xlsx`), texto o CSV | `[Archivo, sin verificar]`, qué es, qué pide y las referencias |
| Video, HEIC, `doc`, `xls` o ilegible | `[Video, sin leer]` o equivalente: Martina pide que se lo cuenten |

La lectura la hace `agent-ia` por `POST /adjunto` y reemplaza una única vez el contenido del mensaje. De la documentación personal (identidad, recibos, contratos, comprobantes) se indica solo de qué se trata. Si un adjunto no se puede bajar o su formato no se admite, el chat se deriva a una persona.

`GET /leads/:id/hilo` agrega `archivos: [{ id, nombre, mime, size }]` a los mensajes que los tienen. `GET /conversations/archivos/:id/ticket` (sesión del panel) devuelve `{ url }`, válida por cinco minutos, para quien puede ver ese mensaje.

### Datos de la propiedad para Martina

`GET /agent/properties`, `/identify`, `/:idOrSlug` y `/similares` incluyen `garantia`, `deposito`, `deposito_detalle`, `acepta_ninos`, `disponibilidad`, `disponible_desde`, `cochera`, `cochera_cubierta`, `ambientes_lista`, `comodidades`, `servicios`, `medidas_lote`, `punto_referencia` e `indice_otro`. Son los mismos campos públicos de la web y respetan la privacidad de ubicación. El detalle interno de la garantía no sale. Los filtros de zona y `q` también miran `punto_referencia` cuando la ubicación es exacta.

### Seguimientos

Un recordatorio sale solo si quedó una pregunta de Martina sin responder. No se envía a quien se despidió, lo está pensando o pidió la baja. A quien ya contó qué busca se le manda uno solo y no se marca como `fantasma`. Tras el segundo sin respuesta, la consulta pasa a `dormida` con un responsable. Si la persona vuelve a escribir antes de que alguien tome el chat, vuelve a `con_agente` y Martina la retoma; al derivarla otra vez la recibe el mismo responsable si sigue disponible.

Los dos textos los escribe la inmobiliaria en Ajustes (`seguimiento_mensaje_1` y `seguimiento_mensaje_2`), con uno propuesto por defecto. **Pendiente:** que Martina los redacte con IA según cada charla cuando la inmobiliaria no escribió los suyos. Salen dentro de las 24 horas del último mensaje del lead. Pasado ese plazo WhatsApp solo admite plantillas: si la inmobiliaria eligió una para los seguimientos, sale una vez, a los días que haya indicado, y la consulta pasa a `dormida` un día después. Sin nombre real, sin aprobación de Meta o sin cupo, no sale.

### Plantillas de WhatsApp

Cada inmobiliaria administra las plantillas de su número desde el panel. Las guarda y revisa Meta; Cubiko las lee y las cambia por Zernio (API v1). En el texto las variables van con su nombre, `Hola {cliente}`, y a Meta se envían numeradas. Cubiko completa `cliente`, `inmobiliaria`, `responsable`, `propiedad` y `enlace`; cualquier otra la escribe quien envía.

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/whatsapp-templates` | admin, agente | Consulta a Meta y devuelve `{ cuenta, actualizada, usos, seguimientos_activos, data }`. Si Meta no responde, `actualizada` es `false` y sale lo último conocido. Sin número conectado, `cuenta` es `null` |
| POST | `/whatsapp-templates` | admin, agente | `{ nombre, idioma, categoria: MARKETING\|UTILITY, texto, ejemplos, botones }` → `201 { id }`. Queda en revisión de Meta. `ejemplos` es obligatorio para las variables propias; hasta tres `botones` de 25 caracteres |
| GET | `/whatsapp-templates/:id` | admin, agente | `{ plantilla, historial }`. `autor: null` es Meta |
| PATCH | `/whatsapp-templates/:id` | admin, agente | `{ texto, ejemplos, botones }`. Vuelve a revisión. Meta no permite cambiar nombre, idioma ni categoría, ni editar mientras revisa |
| DELETE | `/whatsapp-templates/:id` | admin, agente | La elimina también de Meta. `409` si se usa en envíos automáticos |
| PUT | `/whatsapp-templates/usos` | admin | `{ seguimientos: { plantilla_id, dias }, novedades: { plantilla_id } }`. `dias`, de 1 a 15. Seguimientos admite `cliente`, `inmobiliaria` y `responsable`; novedades exige además `enlace` |
| GET | `/conversations/:id/templates` | quien puede responder | Las aprobadas, con los valores que Cubiko ya conoce |
| POST | `/conversations/:id/templates` | quien puede responder | `{ plantilla_id, valores, operacion_id, asignacion_id }` → `202`. Repetir la misma operación no la envía dos veces |

`GET /leads/:id/hilo` agrega `conversacion.ventana_abierta`. Con más de 24 horas desde el último mensaje, `POST /conversations/:id/messages` responde `409` en WhatsApp. Las plantillas con imágenes, variables con nombre de Meta o enlaces variables se muestran, pero Cubiko no las envía ni las edita.

El estado se actualiza al abrir la lista, con los avisos de Zernio ([webhooks](webhooks.md)) y cada diez minutos mientras haya alguna en revisión. Aprobaciones, rechazos y pausas avisan a los administradores y a quien la creó. Meta cobra cada envío a la cuenta de la inmobiliaria.

### Pedidos de inquilinos y propietarios

`GET /agent/conversations/:id/context` agrega `alquileres: { contactos, pedidos }`. `contactos` trae los contratos de quien escribe, reconocido por el número que informa WhatsApp (teléfono o WhatsApp de Personas), con `rol`, `contrato_id`, propiedad y estado. `pedidos` trae lo ya anotado en el chat. No incluye importes ni datos de la otra parte.

`POST /agent/conversations/:id/pedido-alquiler` con scope `agent:write` recibe `{ turn_id, tipo, titulo, detalle, contrato_id?, nombre?, direccion? }`. `tipo` es `consulta`, `reclamo`, `reparacion` u `otro`. La prioridad la fija la API: `alta` para reclamos y reparaciones, `normal` (media) para el resto. Crea una tarea para el responsable de la propiedad o un admin, la solicitud de Alquileres del contrato y un aviso. Reintentar un turno no duplica: hay a lo sumo un pedido por tipo en cada turno.

Responde `{ registrado: true, prioridad }`, o `{ registrado: false, motivo }` con `elegir_propiedad` (más de un contrato, con `opciones`) o `faltan_datos` (teléfono sin reconocer y sin `nombre` y `direccion`). Con esos dos datos queda una tarea sin verificar, sin solicitud. Los chats de alquileres no reciben los seguimientos automáticos de venta.

### Derivación sin vendedores

Si la inmobiliaria no tiene vendedores activos, la derivación se asigna a un admin activo. Si tiene vendedores y ninguno está disponible, espera como hasta ahora.

### Catálogo en contexto

`GET /agent/properties/catalog`: `{ tipos, ubicaciones: [{ ciudad, zona }] }`,
sin duplicados y del inventario disponible/privado del tenant. Campos de ubicación
pueden ser null. `tipos` es el enum admitido, no una garantía de stock por tipo.
El mismo objeto se agrega como `catalogo_propiedades` al endpoint existente
`GET /agent/conversations/:id/context`; n8n ya lo recibe sin una tool adicional.

El historial del contexto selecciona los últimos `k` mensajes ordenando por
`created_at DESC, id DESC`, y los devuelve cronológicamente. El ID desempata
mensajes del mismo instante antes de aplicar el límite; no se mezclan conversaciones.
La respuesta incluye además `mensajes_total`, el total real de mensajes de la
conversación sin aplicar `k`, para que los workflows ejecuten tareas periódicas
sin depender del tamaño de la ventana de contexto. `mensajes_desde_resumen`
cuenta los posteriores a `resumen_at` (o todos si todavía no hay resumen) y
permite actualizar la memoria cada diez mensajes aunque una respuesta se divida
en varios envíos.
La corrección de zonas y orden de 2026-08-31 no requiere nuevas migraciones,
variables ni cambios de workflow. No incluye cambios de prompt o de derivación.

Migración requerida: `20260830230000_agent_tenant_site_read`, lectura de la
configuración del propio tenant para construir/reconocer enlaces públicos.
No agrega columnas ni cambia asignaciones. Pruebas: `test/agent-search.test.ts`,
incluido RLS con dos tenants, contexto público y denegación de escritura.

## 13. Alquileres · cobro automático e importación

Rol `admin`, o `agente` sobre los inmuebles y archivos propios. Todo queda en el historial del contrato.

### Cargos y ajustes

Una tarea del servidor corre cada hora para todas las inmobiliarias. Actualiza los índices, emite el alquiler del mes de cada contrato vigente y avisa qué ajustes están listos. Si el servidor estuvo apagado, emite los meses que falten. No tiene variables para encenderla.

Un mes con un ajuste sin confirmar **no se emite** hasta que alguien confirme el importe. Al confirmarlo salen los meses que esperaban.

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/rental-adjustments` | Ajustes de este mes y del próximo. `proposals` trae el importe calculado y de dónde sale; `waiting`, qué índice falta publicar; `blocking`, si frena un cobro |
| POST | `/rental-adjustments/confirm` | `{ items: [{ contract_id, period, amount, note? }] }`, hasta 100. Cada contrato informa si se guardó |
| POST | `/rental-contracts/:id/adjustments` | Cambio acordado. Vale desde el mes actual, o desde un mes anterior si es el que quedó sin confirmar. Corrige el cargo ya emitido; responde 409 si ese mes está liquidado o se cobró más que el importe nuevo |

| Método | Cálculo |
|---|---|
| `ICL` | ICL del día 1 del mes que ajusta sobre el del día 1 de `frequency` meses antes. Fuente: BCRA, variable 40 |
| `IPC` | Variación de los últimos `frequency` meses publicados al empezar el mes (hasta dos meses antes). Como alternativa, hasta el mes anterior, cuando ya se publicó. Fuente: INDEC en datos.gob.ar. Si se demora, se completa con la variación mensual del BCRA (variable 27) y `provisional: true` |
| `fijo` | El porcentaje de las condiciones |
| `manual`, `otro` | Sin cálculo: se carga el importe acordado |

`meses_incompletos` define cómo se cobra un mes que el contrato no cubre entero: `proporcional` a los días (por defecto) o `completo`. Con `completo`, un contrato del 15 al 14 no cobra el último mes parcial. `primer_importe` reemplaza el cálculo del primer mes. Los contratos anteriores a este cambio quedaron en `completo`.

### Recibos de los cobros

Cada cobro emite su recibo al registrarse, con el número que sigue en esa inmobiliaria. `GET /rental-payment-batches/:id` y `GET /rental-payments` lo informan en `receipt`.

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/rental-payment-batches/:id/receipt` | El PDF para descargar, o para ver con `?preview=1`. Un cobro anterior a los recibos lo emite la primera vez. Responde 409 si se revirtió antes de tenerlo |
| GET, PUT | `/rental-receipt-settings` | Solo `admin`. `{ razon_social, cuit }`, que no están en el perfil público |

Quién pagó, el alquiler, los conceptos y lo que quedaba por pagar se guardan al emitirlo y no cambian con cobros o contratos posteriores. Editar el cobro corrige su recibo con el mismo número. Revertirlo lo deja anulado. La nota del cobro es interna y no sale.

El nombre, los datos de contacto y el logo son los actuales de la inmobiliaria. Sin logo, o si no se puede leer, sale el de Cubiko. Un logo cargado como dirección externa se descarga sin seguir redirecciones ni acceder a la red interna.

### Contratos en curso

`situacion` se envía en `POST /rental-contracts` o al activar un borrador, si el contrato empezó en un mes anterior: `{ pagado_hasta, pendientes: [{ period, amount }], saldo_a_favor? }`. `pagado_hasta` nulo es que no pagó ningún mes. Cada mes entre el último pagado y el actual va en `pendientes`; con importe 0 se toma como pagado. `monthly_rent` es el alquiler actual y `first_adjustment_period`, el próximo ajuste. Al activar se cargan la deuda y el mes actual. El saldo a favor se descuenta de los próximos meses con un cobro "Saldo a favor".

### Personas y propiedades repetidas

`POST /rental-matches` recibe `{ personas: [{ nombre, dni, cuit, telefono }], direccion, ciudad }` y devuelve las coincidencias. `reason: "documento"` es la misma persona; `telefono` y `nombre` son posibles. En propiedades, `exact` es la misma unidad. El alta responde 409 si el documento o la dirección completa ya existen. El vendedor solo compara contra lo que cargó.

### Importar contratos en PDF

| Método | Ruta | Descripción |
|---|---|---|
| POST | `/rental-imports/upload-ticket` | `{ name, size }`. Autorización de un solo uso para subir el PDF directo, hasta 10 MB. Si el mismo archivo está sin confirmar, la subida devuelve esa lectura y no gasta otra |
| GET | `/rental-imports` | Lecturas sin confirmar, con dirección e inquilino, y las que quedan en el mes |
| GET | `/rental-imports/:id` | Datos leídos, alquiler estimado de hoy y coincidencias: `matches.people` (una lista por cada parte leída) y `matches.properties`, con el contrato vigente de cada propiedad |
| GET | `/rental-imports/:id/file` | El PDF |
| POST | `/rental-imports/:id/retry` | Vuelve a leerlo. Consume otra lectura |
| POST | `/rental-imports/:id/attach` | `{ contract_id }`. Agrega el PDF a los documentos de un contrato ya registrado, sin cambiarlo, y borra la lectura |
| DELETE | `/rental-imports/:id` | Borra el archivo y lo leído. Queda quién y cuándo |

Estados: `pendiente`, `leyendo`, `listo`, `sin_leer` (con el motivo en `problem`), `cargado`, `descartado`. La lectura la hace `agent-ia` en `POST /contrato`, en segundo plano y hasta tres a la vez. Si no se puede, queda en `sin_leer` con el motivo en `problem`: se completa a mano o se pide otra con `retry`. Cuando el archivo no tiene la culpa, el motivo lleva un código y no descuenta una lectura: `AGENTE-APAGADO` (no responde), `AGENTE-404` (versión anterior), `AGENTE-401` (`AGENT_SERVICE_SECRET` distinto) o `IA-…` con la respuesta de OpenAI, como `IA-invalid_api_key`, `IA-insufficient_quota` o `IA-model_not_found`. Requiere `AGENT_SERVICE_URL` y `AGENT_SERVICE_SECRET`, no que Martina esté habilitada. Sin ellas los contratos quedan en `sin_leer` y se cargan a mano.

`POST /rental-contracts` con `importacion: <id>` crea el contrato, guarda el PDF en sus documentos solo para la inmobiliaria y borra la lectura, todo junto. `completar: [{ person_id, dni?, telefono? }]` agrega a una ficha existente los datos que le faltan; los que ya tiene no cambian. Un PDF ya confirmado no se vuelve a cargar en la misma inmobiliaria.
