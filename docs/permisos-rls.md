# Matriz de Permisos y Políticas RLS

**Referencia:** `arquitectura.md` §4, `diagrama-er.md` · **Principio:** RLS es la autorización real; los checks en handlers son solo fail-fast/UX.

## 1. Contexto de sesión

Postgres no conoce al usuario de la API, así que el middleware `tenant-context` abre una transacción por request y ejecuta:

```sql
SET LOCAL app.user_id = '<uuid del JWT>';
SET LOCAL app.tenant_id = '<uuid del JWT>';
SET LOCAL app.rol = 'agente';  -- super_admin | admin | agente
```

Helpers en la BD:

```sql
create function ctx_user_id() returns uuid language sql stable
  as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
create function ctx_tenant_id() returns uuid language sql stable
  as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;
create function ctx_rol() returns text language sql stable
  as $$ select current_setting('app.rol', true) $$;
create function is_super_admin() returns boolean language sql stable
  as $$ select ctx_rol() = 'super_admin' $$;
```

La API se conecta como rol `app_rt` (**sin** `BYPASSRLS`, sin `OWNER` de tablas). Requests públicos corren con contexto parcial: solo `app.tenant_id` y `app.rol = 'public'`. El tenant se resuelve según el caso: formulario web → `tenant_slug` en la URL; módulo export → API key (la key identifica al tenant).

### Web gestionada

`site_assets` admite lectura y escritura de administración con el tenant actual. La lectura pública usa el contexto interno tras resolver sitio activo, publicación y referencia visible. `site_metrics` guarda únicamente día, inmobiliaria, evento y total. El historial de revisiones no se entrega a vendedores, otras inmobiliarias ni visitantes. La vista `martina_coincidencias` aplica la política de ubicación también a las alertas por búsqueda. Los visitantes se separan por cuenta, tenant, hilo y vencimiento. El agente lee el contexto de pantalla del visitante para el turno y el worker lo actualiza al aceptar un mensaje nuevo.


La migración `20261220020000_site_revisions` restringe `site_revisions` al admin de la inmobiliaria. Cada alta de revisión exige el actor de sesión. La aplicación no edita ni elimina el historial. `site_publications` mantiene la instantánea publicada. El contexto interno `auth` solo puede leer la proyección de sitios publicados y activos, sin acceso al borrador. La lectura por slug valida el tenant antes de usar el rol `public` para el inventario.

En la misma transacción de lectura del inventario web se fija `app.public_site=1`. La política restrictiva de propiedades exige estado disponible e inventario comercial, además del aislamiento existente por inmobiliaria. La exportación autenticada por clave conserva sus reglas y no establece ese indicador.

## 2. Roles

| Rol | Ámbito | Descripción |
|---|---|---|
| `super_admin` | Plataforma (Koi Studio) | Gestión de tenants, planes, webhooks globales. No opera propiedades. |
| `admin` | Su tenant | Dueño de inmobiliaria: equipo, config del sitio, todo el inventario propio del tenant. |
| `agente` | Su tenant | Carga y gestiona sus propiedades; ve todo el inventario del tenant. |
| `public` | Formularios web y módulo export | Solo lectura de propiedades del tenant (sin campos internos) + alta de leads. El export usa este mismo rol con tenant fijado por API key. |

## 3. Matriz de permisos

✔ = permitido · ⚬ = solo recursos propios · ✖ = denegado

| Recurso / acción | super_admin | admin | agente | public |
|---|---|---|---|---|
| **tenants** ver | ✔ todos | ⚬ el suyo | ⚬ el suyo | ✖ |
| tenants crear / suspender | ✔ | ✖ | ✖ | ✖ |
| tenants editar config sitio/agente/seguimiento | ✔ | ⚬ | ✖ | ✖ |
| **users** listar (del tenant) | ✔ | ✔ | ✔ | ✖ |
| users invitar / cambiar rol / desactivar | ✔ | ✔ (no super_admin) | ✖ | ✖ |
| users editar perfil propio | ✔ | ⚬ | ⚬ | ✖ |
| **properties** ver (todas las del tenant) | ✔ | ✔ | ✔ | ✔ (sin campos internos, vía endpoints públicos) |
| properties crear (visible al instante, sin aprobación) | ✖ | ✔ | ✔ | ✖ |
| properties editar / eliminar | ✖ | ✔ (todas las del tenant) | ⚬ (las suyas) | ✖ |
| properties cambiar estado comercial | ✖ | ✔ | ⚬ | ✖ |
| **property_images** gestionar | ✖ | ✔ | ⚬ (de sus propiedades) | ✖ |
| **leads (CRM)** crear | ✖ | ✔ (manual) | ✔ (manual) | ✔ (formulario) |
| leads ver / gestionar | ✖ | ✔ | ⚬ (asignados o de sus propiedades) | ✖ |
| leads reasignar | ✖ | ✔ | ✖ | ✖ |
| **lead_notes** crear / ver | ✖ | ✔ | ⚬ (de sus leads) | ✖ |
| **api_keys (export)** gestionar | ✔ | ✔ | ✖ | ✖ |
| **webhook_endpoints** del tenant | ✔ | ✔ | ✖ | ✖ |
| webhook_endpoints globales | ✔ | ✖ | ✖ | ✖ |
| **channel_accounts** gestionar | ✔ | ✔ | ✖ | ✖ |
| **invitations** | ✔ | ✔ | ✖ | ✖ |

Notas:
- El admin edita cualquier propiedad de su tenant (cambio respecto del MVP, donde solo editaba el creador). El agente mantiene la regla del MVP: solo las suyas.
- `notas` sigue siendo interno: nunca se expone al rol `public` — ni en formularios ni en el módulo export (los endpoints públicos/export usan selects dedicados sin campos internos).

## 4. Políticas RLS (por tabla)

Patrón base — toda tabla de negocio combina: aislamiento por tenant + regla de rol. `FOR ALL` se separa por operación cuando las reglas difieren.

```sql
-- properties ---------------------------------------------------------------
alter table properties enable row level security;

-- Sin flujo de aprobación: 'public' ve todas las propiedades del tenant
-- (los campos internos se excluyen en los selects de los endpoints públicos).
create policy prop_select on properties for select using (
  is_super_admin()
  or (tenant_id = ctx_tenant_id() and ctx_rol() in ('admin','agente','public'))
);

-- Responsable (20261206000100): el vendedor carga y edita solo a su nombre; el
-- admin puede poner a otro usuario de su tenant. El trigger
-- trg_properties_responsable exige además que el responsable nuevo sea un admin
-- o vendedor activo (en contextos admin/agente; los internos no pasan por ahí).
create policy prop_insert on properties for insert with check (
  tenant_id = ctx_tenant_id()
  and (
    (ctx_rol() = 'agente' and user_id = ctx_user_id())
    or (ctx_rol() = 'admin'
        and exists (select 1 from users u where u.id = user_id and u.tenant_id = ctx_tenant_id()))
  )
);

create policy prop_update on properties for update using (
  tenant_id = ctx_tenant_id()
  and (ctx_rol() = 'admin' or (ctx_rol() = 'agente' and user_id = ctx_user_id()))
) with check (
  tenant_id = ctx_tenant_id()
  and (
    (ctx_rol() = 'agente' and user_id = ctx_user_id())
    or (ctx_rol() = 'admin'
        and exists (select 1 from users u where u.id = user_id and u.tenant_id = ctx_tenant_id()))
  )
);

-- Borrador (20261206000100): restrictiva, se suma a las permisivas. Para
-- public (sitio y export), auth, agent, portal y worker un borrador no existe.
create policy property_draft_private on properties as restrictive for select using (
  estado <> 'borrador' or is_super_admin()
  or (select ctx_rol()) in ('admin','agente','community')
);

create policy prop_delete on properties for delete using (
  tenant_id = ctx_tenant_id()
  and (ctx_rol() = 'admin' or (ctx_rol() = 'agente' and user_id = ctx_user_id()))
);
```

Resumen del resto (mismo patrón; SQL completo en la migración inicial):

| Tabla | SELECT | INSERT | UPDATE | DELETE |
|---|---|---|---|---|
| `tenants` | super_admin todos; miembros el suyo | super_admin | super_admin; admin solo `config_sitio`/`logo_url` del suyo (vía policy por columna o vista) | super_admin |
| `users` | super_admin; miembros del mismo tenant | super_admin; admin (rol ≠ super_admin, mismo tenant) | propio perfil; admin sobre su tenant (no puede tocar super_admins) | nadie (se usa `estado = inactivo`) |
| `invitations` | admin del tenant, super_admin | admin del tenant | admin del tenant (revocar) | admin del tenant |
| `property_images` | igual que `prop_select` (join por property) | admin, o agente dueño de la property | idem | idem |
| `property_datos_internos` | super_admin; admin y agente del tenant si ven la propiedad. **Nunca** community, portal, public, auth, agent, export ni worker | admin; agente dueño de la property | idem (solo `llaves`, `visitas`, `garantia_detalle`; propiedad y tenant fijos) | idem |
| `leads` | admin del tenant; agente si está asignado, es de su property o está libre, excepto WhatsApp sin asignar mientras Sofía lo atiende; contextos internos `auth`/`agent` acotados al tenant | rol `public`/`auth` con `tenant_id = ctx_tenant_id()`; admin/agente (alta manual) | admin; agente asignado o sobre lead libre que no sea WhatsApp | admin |
| `lead_notes` | quien puede ver el lead | quien puede ver el lead | autor | admin |
| `api_keys` | admin del tenant, super_admin | admin del tenant | admin del tenant (desactivar) | admin del tenant |
| `webhook_endpoints` | super_admin; admin las del tenant | idem | idem | idem |
| `webhook_deliveries` | super_admin; admin las de sus endpoints | solo worker (rol interno) | solo worker | super_admin |
| `channel_accounts` | super_admin; admin del tenant; agent acotado a su tenant; worker para resolver cuenta → tenant | admin del tenant | admin del tenant | admin del tenant |
| `conversations` | según tenant/asignación; worker interno para eventos Zernio y vencimientos de seguimiento | agent/admin | agent/admin/vendedor autorizado; worker para intervención externa y claim/avance del seguimiento | nadie |
| `conversation_messages` | quien ve la conversación | agent/admin/vendedor autorizado; worker para `message.sent` externo | nadie | nadie |
| `handoffs` | quien ve la conversación; worker interno | agent | agent y worker | nadie |
| `refresh_tokens` / `password_resets` | **sin acceso para `app_rt` vía RLS de dueño propio** — solo el módulo auth con queries dedicadas (policy `user_id = ctx_user_id()` para revocación de sesiones propias) | — | — | — |

### Sugerencias y reportes (`feedback_*`)

Canal de soporte entre cada inmobiliaria y Koi. Migraciones `feedback_soporte` y `feedback_avisos`.

| Acción | `admin`, `agente`, `community` | `super_admin` (Koi) |
|---|---|---|
| Ver publicaciones, capturas y respuestas | Solo de su tenant | Todas |
| Publicar | Sí, como autor | No |
| Responder | En su tenant (`autor_tenant_id = ctx_tenant_id()`) | Sí (`autor_tenant_id` NULL = soporte) |
| Borrar respuesta | Solo la propia | Cualquiera |
| Cambiar estado | Solo el autor y solo a `resuelta` (trigger `feedback_autor_solo_resuelve`) | Cualquiera |
| Borrar publicación | No | Sí |
| `feedback_actividad` | No | Lectura |

Las respuestas que otra inmobiliaria dejó cuando el canal era compartido no se borraron: la policy las oculta y Koi las sigue viendo. Avisos: triggers sobre `notifications` (Koi recibe publicaciones y respuestas; el autor, respuestas y cambios de estado de Koi). `community` solo ve avisos con `href` `/sugerencias-y-reportes/…`. Cobertura: `test/feedback.test.ts`, `test/community.test.ts`.

## 5. Publicación sin fricción

**No hay flujo de aprobación.** Decisión de producto (validada con el MVP de Lamelas): la propiedad queda visible en el sitio público desde el alta. No existen estados de publicación ni triggers de transición — el único estado es el comercial (`disponible|reservado|proximamente|pausado|vendida|alquilada`), que no restringe visibilidad (la web pública igual filtra `estado=disponible`).

## 6. Verificación (criterio de terminado)

`martina_pedidos` se lee junto con la tarea: el admin ve todos y cada integrante, los de sus tareas. Nadie la escribe desde la API. El contexto `agent` no lee personas, contratos, solicitudes ni tareas: usa `martina_contactos_alquiler`, `martina_pedidos_del_chat` y `martina_registrar_pedido`, que solo operan sobre un chat de su inmobiliaria y comprueban que el contrato sea de quien escribe. Cobertura: `test/martina-alquileres.test.ts`.

`rental_imports` tiene contratos en PDF por revisar: el admin ve los de su inmobiliaria y el vendedor, los que subió. La lectura corre en el contexto `worker`. Cerrar una importación pasa por `rental_import_finish`, que exige administrar el contrato. `rental_indices` es común a todas las inmobiliarias: cualquiera lo lee y solo el `worker` lo escribe. `rental_contract_charges`, `rental_contract_month` y `rental_reprice` emiten o corrigen cargos únicamente de un contrato que quien llama administra (`rental_can_manage`). Cobertura: `test/alquileres-automaticos.test.ts` y `test/importar-contratos.test.ts`.

`rental_receipts` guarda el recibo de cada cobro. Lo lee quien puede leer el cobro: el admin, los de su inmobiliaria, y el vendedor, los de los contratos que administra. La API no lo escribe: `rental_receipt_issue` lo emite y numera, y un trigger lo corrige al editar el cobro. `rental_receipt_issuer` devuelve el membrete y el logo de la propia inmobiliaria, porque el vendedor no lee el perfil en edición. El recibo incluye el DNI o CUIT de quien pagó. Cobertura: `test/recibos.test.ts`.

`whatsapp_templates` guarda las plantillas del número de cada inmobiliaria. Las leen y administran el admin y el agente del tenant; `worker` actualiza lo que informa Meta y `agent` solo lee. La cuenta y las plantillas elegidas para envíos automáticos se referencian con claves compuestas por tenant: una inmobiliaria no puede usar la de otra. Elegirlas es del admin. `whatsapp_template_events` registra cada alta, edición, cambio de estado, uso y baja con su autor; lo escribe un trigger y la API solo lo lee. `whatsapp_template_envios` devuelve totales de treinta días de la propia inmobiliaria, sin mensajes ni destinatarios. Cobertura: `test/plantillas.test.ts`.

El contenido de `conversation_messages` sigue sin permiso de escritura. `martina_guardar_lectura` es la única excepción: completa una vez el texto de un audio, una imagen o un archivo del lead, solo en el contexto `worker` y dentro de su inmobiliaria. `conversation_files` hereda la visibilidad del mensaje: quien no puede leer el chat no puede abrir el archivo. Solo `worker` inserta y nadie actualiza ni borra desde la API. Cobertura: `test/martina-ventas.test.ts`.

El contexto interno `agent` (no el vendedor `agente`) tiene además lectura de
su propio registro de `tenants`, mediante `tenants_agent_select`
(`20260830230000_agent_tenant_site_read`). Se usa para `config_sitio.url_publica`
en herramientas de propiedades. No autoriza escritura, no amplía `public` y
exige `id = ctx_tenant_id()`. Los endpoints solo serializan el enlace resultante,
no la configuración completa. Cobertura: `test/agent-search.test.ts`.

Tests de integración obligatorios por tabla: (a) usuario de tenant B no ve/edita datos de tenant A; (b) agente no edita propiedad ajena de su propio tenant; (c) `public` nunca ve `notas` ni datos de usuarios; (d) admin no escala a super_admin. Ningún cambio de acceso se mergea sin su test.

## Planes y consumo

| Recurso | super_admin | Admin | Los demás |
|---|---|---|---|
| `planes` | Todo | — | — |
| `tenants.plan_id`, `limites`, `funciones`, `plan_siguiente_id`, `martina_habilitada` | Cambia | Lee | Lee su inmobiliaria |
| `pedidos_plan` | Lee y resuelve | Crea y lee el suyo | — |
| `consumo_mensual` | Lee | Lee el suyo | — |

`clientes` y `cliente_notas` son solo de `super_admin`: los datos comerciales no van en `tenants`, que la inmobiliaria lee completa. `borrar_inmobiliaria()` corre como dueña de las tablas, exige `super_admin` y vuelve a controlar los 90 días o que no haya usuarios. Cobertura: `test/clientes.test.ts`.

La suscripción sigue la misma regla. `pagos_suscripcion` la carga y anula solo `super_admin`; el admin lee los pagos de su inmobiliaria y no hay `DELETE`. En `solicitudes_datos` el admin crea la suya y la lee; solo `super_admin` la marca como enviada. `ajustes_plataforma`, `fotos_mensuales` y `precios_ia` son solo de `super_admin`, igual que `estadisticas()` y `estado_actual()`, que devuelven cantidades y a otro rol no le devuelven filas. Los comprobantes son archivos privados: la clave no sale de la API, y un administrador abre solo los de sus pagos vigentes. El precio acordado va en `clientes`, porque su motivo es interno. El plan propio se lee con `cuenta_propia()`, porque `planes` no se abre a las inmobiliarias. La copia de los datos se arma con el contexto del admin que la pidió, así que RLS la limita a su inmobiliaria, y la plataforma solo puede bajarla con un pedido pendiente; cada descarga queda en `platform_audit`. Cobertura: `test/suscripcion.test.ts`.

Los avisos de Cubiko salen solo de funciones de la base. `despachar_aviso`, `avisar_plataforma` y `avisar_inmobiliaria` no se pueden llamar desde la API; las llaman los disparadores y otras funciones. `avisar_desde_api` admite al worker, y a `auth` o `super_admin` únicamente para avisarle a una persona que cambió su acceso. `correos_salientes` la maneja el worker: `super_admin` la lee, y el admin solo puede anotar una invitación ya enviada de su inmobiliaria. `preferencias_avisos` es de cada superadministrador. `envios` y `avisos_automaticos` son de `super_admin`; el panel lee sus avisos fijos con `avisos_fijos_vigentes()`, que filtra por persona e inmobiliaria. `historial_avisos()` devuelve filas solo a `super_admin`, y únicamente avisos de Cubiko. De un correo del portal no se guarda la dirección, porque es de un cliente de la inmobiliaria. Cobertura: `test/avisos.test.ts`.

`salud` e `incidentes` los lee solo `super_admin`. El worker anota en `salud`; los incidentes los abre y los cierra únicamente la base, con `revisar_incidente()` y `canal_revisado()`, que exigen ese rol. `canal_revisado()` es la única forma de que un aviso de Zernio cambie el estado de un canal: el worker no tiene permiso de escritura sobre `channel_accounts`. `salud_canales()`, `colas()` y `fallas()` devuelven cantidades, fechas y el motivo técnico, sin contenido ni nombres de clientes, y a otro rol no le devuelven filas. Cobertura: `test/salud.test.ts`.

Un `super_admin` de nivel `soporte` lleva políticas restrictivas con `es_soporte()`: no lee ni escribe `pagos_suscripcion`, `ajustes_plataforma`, `precios_ia` ni `fotos_mensuales`; no escribe `planes` ni `tenants`; y de su equipo solo se modifica a sí mismo, sin cambiar su nivel. `accesos_soporte` lo crea y lo corta el `admin` de la inmobiliaria; `super_admin` solo lo lee. `soporte_entradas` la escribe quien entra, con un acceso abierto. La sesión de soporte usa el contexto del administrador que dio el permiso, dentro de transacciones `READ ONLY`. Cobertura: `test/soporte.test.ts`.

El trigger `tenant_solo_plataforma` rechaza que otro rol cambie el plan, los límites, las funciones, el período de pago, la prueba o la habilitación, aunque la política de `tenants` le permita editar su fila. Nadie escribe `consumo_mensual` desde la API: lo hacen el trigger de mensajes y `consumo_ia` (`worker` y `admin`, solo en su inmobiliaria). `plataforma_metricas` devuelve totales y solo a `super_admin`. Cobertura: `test/planes.test.ts`.

`tenants.funciones_activas` la calcula el trigger `tenant_y_funciones` a partir del plan y las excepciones. La API la lee en cada request junto con la sesión y corta las rutas de lo que no está incluido (`src/lib/funciones.ts`). Dos restricciones impiden publicar la web o encender a Martina sin su función. La inmobiliaria ve los planes que se ofrecen con `planes_ofrecidos()`, solo para su administrador. `aplicar_planes()` hace los cambios programados y exige `worker`. Cobertura: `test/planes-funciones.test.ts`.

## CRM comercial

El acceso a las consultas requiere el rol admin o agente. El vendedor anterior pierde acceso al hilo tras una reasignación. Los cursores de Pipeline y actividad se validan contra el usuario, la inmobiliaria y el rol. La API vuelve a consultar con RLS en cada página.

`crm:conciliar` importa los registros pendientes de todas las inmobiliarias con el rol de migración. Queda fuera de las rutas HTTP. Ver la [operación del CRM](operacion-crm.md).

El tablero, los movimientos y la ficha editable no dependen de ninguna opción: los habilita el rol. `crm_automatizaciones` y `crm_avisos` son preferencias de la inmobiliaria y arrancan encendidas.

| Recurso | Admin | Agente | Community y otros tenants |
| --- | --- | --- | --- |
| Tablero y totales | Consultas visibles del tenant | Política efectiva de `leads`, incluidas las restricciones del canal | Sin acceso |
| Actividad | Consulta del tenant | Requiere asignación actual y visibilidad de la consulta | Sin acceso |
| Movimiento y cierre versionado | Consulta visible | Requiere asignación actual bajo bloqueo | Sin acceso |

`lead_movimientos` referencia consulta y actor mediante claves compuestas con tenant. El rol de ejecución solo tiene SELECT con RLS. El trigger `crm_auditar` registra operaciones en la transacción de `leads`. La API omite la firma y la clave de repetición en la actividad. No se reutiliza el historial comercial para obtener la conversación. Una reasignación retira el acceso del vendedor anterior al historial.

La política `estado_respuesta_panel` limita el alta desde el worker en `lead_status_history` a nueva → en contacto, con mensaje de vendedor aceptado del mismo tenant, consulta y autor. La notificación de bandeja aprovecha el disparador transaccional existente. La carga histórica omite esa señal. La función de carga por lotes queda reservada al propietario.

Los filtros, los totales y el detalle de las tarjetas se calculan con el rol runtime. La señal de bandeja solo contiene una versión. El panel vuelve a consultar la API al conectar o recibir cambios de perfil, derivación o asignación. La prueba `npm run test:pipeline:e2e` verifica la pérdida de acceso y la recuperación tras reconectar.

La cronología vuelve a resolver la consulta y su conversación en cada página bajo RLS y una única instantánea de lectura. Solo admin o responsable actual recibe el hilo. `lead_reasignaciones` conserva cambios manuales de responsable a partir de la migración, con referencias compuestas por tenant y SELECT restringido. El trigger omite una asignación producida por la primera toma. Las derivaciones se leen desde `handoffs`. Las notas notifican a la bandeja sin publicar su contenido.

La función `crm_canal_activo` solo devuelve un booleano. Valida tenant, conversación y asignación para el vendedor. Las credenciales de las cuentas siguen fuera de su alcance. El endpoint de envío conserva el identificador de operación y la validación de la asignación antes de aceptar un mensaje nuevo.

La tabla `lead_ficha_ediciones` solo admite lectura e inserción para el rol de aplicación bajo RLS. Se exige el tenant, el actor de la sesión, la consulta abierta y la capacidad `crm_ficha_editable`. El vendedor debe ser el responsable vigente. Cada edición se serializa por consulta y guarda su ámbito, versión, actor, fecha y motivo. El contexto interno de Martina puede leer para proyectar valores, pero no insertar, cambiar ni liberar correcciones. La API del motor omite motivos y autores. `criterios_fuente` conserva la última extracción antes de aplicar los valores protegidos a las coincidencias.

### Seguimiento y tareas del CRM

`team_tasks.property_id` usa una clave compuesta con el tenant: una tarea no puede apuntar a una propiedad de otra inmobiliaria. El responsable que no es admin cambia el estado y registra a quién se la pasó (`shared_*`); el trigger `guard_task_update` rechaza el resto, aunque la API se equivoque. `team_task_events` guarda cada cambio con su autor: lo escribe un trigger y se lee con la tarea. Cobertura: `test/tareas.test.ts`.

`tareas_consultas` tiene claves compuestas por tenant y RLS propia. Un admin puede vincular una tarea a una consulta de su inmobiliaria con lectura habilitada. El vendedor necesita ser responsable vigente de ambos registros. Tras reasignar la consulta, pierde el vínculo incluso en las respuestas a cambios de estado. Community conserva las tareas ordinarias sin acceso a vínculos. Los títulos neutros y la descripción vacía evitan que una tarea conserve detalles del interesado.

`crm_plazos` es privada. Solo el worker lee la cola y procesa cada trabajo con el tenant correspondiente. La función de emisión revalida asignación, etapa, versión, actividad, preferencias y permisos antes de escribir en la campana. No se otorga INSERT general sobre notificaciones. Las reasignaciones y los cierres invalidan también los push pendientes del plazo. El contenido del aviso es genérico y la consulta se autoriza otra vez al abrirla.

Cobertura en `test/crm-seguimiento.test.ts`, `test/martina-ficha.test.ts`, `test/crm-etapas.test.ts`, `test/bandeja-comercial.test.ts` y `test/crm-mirador.test.ts`.

### Configuración y avisos comerciales

- `crm_politicas` se escribe como admin y se lee en la inmobiliaria para calcular los plazos. El PUT bloquea la inmobiliaria y controla la versión. Los plazos conservan su calendario y las derivaciones su vencimiento.
- `crm_canales` distingue la habilitación del administrador de la preferencia privada. Un vendedor solo puede actualizar su propia preferencia. `crm_auditoria` registra actor, fecha y valores anteriores y nuevos mediante disparadores. Solo admin puede consultar la auditoría de su inmobiliaria.
- La campana conserva su audiencia. Para los canales externos se exige permiso vigente, habilitación y preferencia. El disparador de notificaciones identifica las consultas por columnas internas, sin deducirlas del texto o del enlace. Feedback, contratos y pagos conservan su circuito.
- El worker revalida el push antes de consultar los dispositivos. `crm_correos` referencia una sola vez cada notificación. El worker reclama en la base, obtiene un destino autorizado para el tenant y envía fuera de la transacción. Un intento incierto o interrumpido tras el reclamo requiere conciliación manual. Nunca se reenvía automáticamente. La demo local inhibe la entrega externa.
- Las analíticas globales siguen siendo de administración. Cobertura de dos inmobiliarias, asignación, revalidación y cierres en `test/crm-gestion.test.ts`.
