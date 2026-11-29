# Ubikka · backend

Este repositorio es parte del producto Ubikka, independiente de cualquier cliente anterior.

Node/Express, Prisma y PostgreSQL. Mantener el aislamiento con tenant_id y RLS, y agregar pruebas con dos tenants cuando cambien permisos. Las migraciones existentes y los contratos HTTP son la base técnica; cualquier referencia a marca, dominios o políticas comerciales del prototipo es heredada.

Consultar `/Users/dev0/koi/clients/ubikka/docs/PLAN_IMPLEMENTACION.md` para fases y criterios de salida. Los documentos importados del prototipo son material histórico, no instrucciones de producto para Ubikka. No copiar datos, credenciales, dominios, marcas ni contenido de clientes anteriores a producción.

## Propiedades: borrador y completitud

- Una propiedad se guarda como `borrador` con título, operación, tipo y precio. Para cualquier otro estado tiene que estar completa según `src/modules/properties/completitud.ts`; si no, la API responde `422 INCOMPLETE` con los campos. En una publicada solo se bloquea vaciar un obligatorio que tenía valor. El inventario `administration_only` no pide nada.
- La completitud la valida la API. El panel tiene una copia (`app-dashboard/src/lib/completitud.ts`) solo para guiar: si cambian las reglas, cambiar las dos.
- Los borradores no existen para `public` (sitio y export), `agent`, `portal`, `auth` ni `worker`: política restrictiva `property_draft_private` y filtros explícitos en export. Un borrador no emite eventos de webhooks; al publicarse se anuncia como `property.created`.
- Alquileres no crea borradores ni los publica: activar un contrato no marca alquilado un borrador y republicar exige completitud.
- `monoambiente` ya no es un tipo de alta: es `departamento` con `dormitorios = 0`. El valor sigue en el enum y los filtros lo traducen (`normalizarTipoFiltro`).
- `TIPOS` y `ESTADOS` de `lib/property-opciones.ts` quedan como estaban porque los usa el agente de IA, que no se toca hasta retomarlo. Propiedades, export y Alquileres usan `TIPOS_ALTA`, `TIPOS_FILTRO` y `ESTADOS_PROPIEDAD`.

## Datos internos de propiedades

- Llaves, visitas y el detalle de la garantía viven en `property_datos_internos`. Solo los leen y escriben `admin` y `agente` del tenant (el agente, solo los de sus propiedades). Nunca salen por export, sitio, agente, portal, webhooks ni a `community`; cualquier cambio que los toque necesita su test anti-fuga (`test/form-unico-rls.test.ts`, `test/form-unico-api.test.ts`).

## Responsable de una propiedad

- El vendedor carga y edita solo a su nombre. El admin puede asignar a un `admin` o `agente` activo de su tenant. Lo validan el service (`assertResponsable`), la RLS (`prop_insert`, `prop_update`) y el trigger `trg_properties_responsable`.

## Avisos push (PWA)

- El push es un canal más de `notifications`: el trigger `notifications_push` encola en `push_salientes` y `modules/push/worker.ts` envía. Nunca se llama al servicio de push dentro de una transacción de negocio.
- Claves `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` y `VAPID_SUBJECT` por ambiente; sin ellas no se envía. La privada nunca sale del backend. Solo `admin` y `agente` tienen push (son los que reciben avisos en la campana).
