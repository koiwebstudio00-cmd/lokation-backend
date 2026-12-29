# Cubiko AI · backend

API y procesos en segundo plano para inmobiliarias. El CRM comercial está disponible para todas las inmobiliarias y conserva la bandeja y los cierres anteriores. La validación de las fases 0 a 7 se hizo en desarrollo local.

## Web pública

Ver el [plan y registro de validación](docs/plan-web-publica.md), el [contrato de publicación](docs/api-spec.md) y la [demo opcional](docs/plan-seed-inmobiliaria-demo.md). Aplicar migraciones y regenerar Prisma antes de arrancar. `WEB_PUBLICA_URL` define el origen usado por Martina para los enlaces gestionados. Con los clientes compilados, `npm run test:web:e2e -- --panel` usa PostgreSQL de prueba y Chromium.

## CRM comercial

- Para integrar el panel, consultar el [contrato HTTP](docs/api-spec.md) y la [matriz de permisos](docs/permisos-rls.md).
- Para preparar la demo de 26 consultas, seguir la [guía de Mirador](docs/plan-seed-inmobiliaria-demo.md). Usar `/consultas?vista=pipeline&cierres=todos` para incluir cierres históricos.
- Para repetir las pruebas, migrar u operar el CRM, seguir la [guía operativa](docs/operacion-crm.md). El [registro por fase](docs/plan-crm-comercial.md) incluye las mediciones, las huellas del seed y las capturas.

## Martina y la bandeja de consultas

La [propuesta de Martina](docs/PROPUESTA_MARTINA.md) define la atención y la derivación al vendedor. El [plan de implementación](docs/PLAN_MARTINA_BANDEJA.md) detalla los cambios por repositorio y las pruebas del flujo completo.

Node/Express, Prisma y PostgreSQL. Mantener el aislamiento con tenant_id y RLS, y agregar pruebas con dos tenants cuando cambien permisos. Las migraciones existentes y los contratos HTTP son la base técnica; cualquier referencia a marca, dominios o políticas comerciales del prototipo es heredada.

El `docker-compose.yml` usa el nombre de proyecto `ubikka` y publica PostgreSQL en `localhost:5433`, separado de otros proyectos llamados `backend`. Para preparar datos ficticios locales: `docker compose up -d --wait db`, `npm run db:migrate:deploy` y `npm run seed`.

## Evolución local de alquileres · 2026-10-13

La API incluye personas de alquiler, borradores y ciclo de vida de contratos, cuentas de servicios, mantenimiento, cargos mensuales, cobros parciales con reversos y resumen de cartera. El aislamiento por inmobiliaria usa RLS; los perfiles externos aún no tienen acceso a estas rutas. `npm run seed:verify` comprueba los escenarios ficticios de `demo-a` y `demo-b` y el aislamiento en `localhost:5433/ubikka_dev`.

También se incorporaron borradores revisables de texto de propiedades con IA y medición de uso, orden estable de listados, y cierre de consultas con historial. La configuración de IA está en `.env.example`; la clave se guarda sólo en el backend. Consultar el [plan de evolución](../docs/PLAN_EVOLUCION_LOKATION_2026-10.md) y el [recorrido local](../docs/RECORRIDO_DOS_TENANTS.md). No hay transferencias bancarias ni liquidaciones al propietario persistidas.

El documento [README.legacy.md](README.legacy.md) y los documentos importados describen el prototipo original y se conservan solo como referencia técnica. Plan vigente: [PLAN_IMPLEMENTACION.md](../docs/PLAN_IMPLEMENTACION.md).

## Dashboard: contratos nuevos · 2026-10-01

- `GET /v1/properties/locations`: devuelve `{ zonas, ciudades }` del inventario visible del tenant (hasta 200 valores por campo), bajo autenticación y RLS.
- `PATCH /v1/properties/:id`: acepta `punto_referencia` nullable, máximo 200 caracteres; Prisma lo representa como `puntoReferencia`.
- Listados de propiedades: `zona_revisar=true` filtra zona nula o vacía; combina con búsqueda y los filtros existentes.
- `GET /v1/leads?atencion=true`: filtra derivaciones pendientes. Lista/detalle exponen `derivacion` con `motivo`, `pendiente` y `asignado_at`, o null. La búsqueda de pendientes no se pierde si existe una conversación posterior.
- Analíticas admin-only por tenant: `overview`, `leads`, `sofia` (nombre histórico del contrato) y `properties` bajo `/v1/analytics`. Se agregaron comparación anterior, distribuciones y métricas de inventario. El dashboard muestra “Agente IA”.
- Las fechas deben ser válidas; rangos de 1 a 366 días. Un mes completo se compara con el mes calendario anterior; otros rangos, con igual cantidad de días inmediatamente anteriores.

### Migración y pruebas

Migración aditiva `20261002010000_property_reference`: agrega `properties.punto_referencia`. Aplicada localmente a desarrollo y test. En otro entorno, ejecutar `npm run db:generate` y el procedimiento de migraciones correspondiente antes de publicar el dashboard.

Local: `npm run db:migrate:deploy`; test: `npm run test:prepare` y `npm test`. La suite general pasó con 263 pruebas durante la integración; después se ampliaron y verificaron propiedades (17), CRM (27) y analíticas (10). Ubicaciones y atención incluyen comprobaciones con dos tenants. Build y lint también pasaron.

## Actualización: correos, notificaciones y web pública

Ver [guía de implementación y pruebas](../docs/CORREOS_NOTIFICACIONES_WEB.md).
Resend opcional con `RESEND_API_KEY` y `EMAIL_FROM`; notificaciones personales con RLS y migración `20261003000000_notifications`.

## Almacenamiento de archivos

Todos los archivos viven en el disco del VPS; el proyecto no usa Cloudflare R2 ni Supabase. Las imágenes (fotos y adjuntos de reportes) siguen el flujo presign → PUT a `/media/upload` firmado con HMAC → confirm, y se sirven en `/media`. Los documentos privados se guardan en `LOCAL_STORAGE_DIR/private` y sólo se leen por rutas autenticadas. Configurar `LOCAL_STORAGE_DIR` (absoluto en producción, sobre un volumen persistente incluido en las copias) y `LOCAL_STORAGE_URL` (URL pública HTTPS del backend terminada en `/media`). En desarrollo se usa `./storage`, ignorado por git. Ver [despliegue VPS](../docs/DESPLIEGUE_VPS.md) para volumen, proxy, copias y prueba del piloto.

La clave de cada archivo se guarda en la columna `storage_key` (antes `r2_key`; migración `20261126020000_storage_key`). El contrato de presign devuelve `storage_key` en lugar de `r2_key`: publicar backend y panel juntos.

La imagen de PostgreSQL de `compose.production.yml` se construye desde `deploy/postgres.Dockerfile` e incluye el script de inicialización. No requiere montajes de scripts en la interfaz de Dokploy.
