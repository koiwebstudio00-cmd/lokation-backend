# Operación del piloto comercial

Guía de la [fase 7](plan-crm-comercial.md#fase-7--pruebas-despliegue-y-reversión). El ensayo local usa datos sintéticos. La activación de una inmobiliaria real queda a cargo del responsable del despliegue.

## Antes de habilitar accesos

1. Registrar versión de los tres repositorios, migraciones, cantidad de consultas por canal y estado, asignaciones, permisos y mediana de listado y detalle. Tomar una muestra equivalente tras la migración. Distinguir las importaciones de la actividad nueva al comparar métricas.
2. Ejecutar `npm run crm:ensayo` en backend. Requiere `DATABASE_URL_TEST` en localhost con sufijo `_test`, permisos para crear bases y asumir el rol `app_rt`, y clientes compatibles de PostgreSQL en PATH. Se crean dos bases efímeras. La primera reproduce el esquema previo con ocho consultas. Se restaura su respaldo en la segunda en una transacción y se aplican las migraciones restantes. Se verifican identidades, asignación, estados, fechas, avisos, importaciones, permisos y dos conciliaciones sin trabajo pendiente.
3. Para cada entorno de despliegue hacer su propio respaldo antes de migrar. Guardarlo cifrado junto con la referencia al respaldo de archivos y la hora de corte. Probar una restauración en una base vacía aislada, con roles preparados, sin workers ni proveedores conectados. Por ejemplo, con perfiles de servicio independientes y credenciales fuera de la línea de comandos, usar los siguientes comandos y comprobar los conteos originales.

```sh
umask 077
pg_dump --dbname="service=$ORIGEN" --format=custom --file="$RESPALDO"
pg_restore --dbname="service=$RESTAURACION_AISLADA" --exit-on-error --single-transaction "$RESPALDO"
```

4. Con el rol de migración en `DATABASE_URL_MIGRATE`, aplicar `npm run db:migrate:deploy`. Desplegar primero la API compatible con las cinco opciones apagadas para los nuevos participantes. Ejecutar `npm run crm:conciliar` y repetir hasta procesar cero filas y obtener cero diferencias. **Esta importación es global** y trabaja en lotes de 500. Revisar bloqueos o discrepancias antes de continuar. Desplegar el agente compatible y luego el dashboard. Confirmar que los clientes anteriores pueden leer y cerrar consultas.

## Una inmobiliaria por vez

La herramienta de operación usa `DATABASE_URL_MIGRATE` y el UUID de una sola inmobiliaria. Reservar su uso al operador. Cada cambio es transaccional, bloquea la fila de la inmobiliaria y requiere `--aplicar`. Si una operación falla, consultar el estado antes de reintentar. Cada paso fija el conjunto de opciones indicado, de modo que volver a lectura o edición desde una fase posterior también suspende avisos y automatizaciones.

| Paso | Comando desde backend | Control antes de avanzar |
| --- | --- | --- |
| Diagnóstico | `npm run crm:piloto -- estado "$TENANT"` | Confirmar entorno, opciones y conciliación. |
| Lectura | `npm run crm:piloto -- lectura "$TENANT" --aplicar` | Empezar con una inmobiliaria interna. Revisar las tres vistas, conteos, latencias y permisos. La opción afecta a todos sus usuarios habilitados. |
| Edición | `npm run crm:piloto -- edicion "$TENANT" --aplicar` | Habilita movimientos y ficha. Probar concurrencia, cierre, reasignación y acceso desde el vendedor anterior. |
| Simulación | `npm run crm:piloto -- simular "$TENANT"` | Revisar zona, vencimientos de ejemplo y cantidad de responsables elegibles por rol, regla y canal. Confirmar las preferencias en Equipo y Mi perfil. |
| Activación | `npm run crm:piloto -- activar "$TENANT" --aplicar` | Solo tras revisar la simulación. Habilita automatizaciones y avisos juntos. Confirmar el primer ciclo y los resultados con los proveedores antes de incorporar otra inmobiliaria. |

Estado y simulación son de solo lectura. La simulación proyecta un ciclo nuevo y cuenta usuarios con canales disponibles. No materializa trabajos ni identifica destinatarios individuales. El operador debe revisar el resultado antes de activar. El comando de activación verifica edición y conciliación, sin guardar constancia de esa revisión.

## Seguimiento y reversión

- Agrupar eventos `crm.operacion` por inmobiliaria, acción y resultado. Comparar duración, conflictos, errores y reintentos entre intervalos. Un resultado `repetida` corresponde a una operación reconocida por idempotencia. El contador `repetidos` del diagnóstico busca duplicados persistidos. Registrar solo agregados técnicos, sin nombres, teléfonos, mensajes, citas ni credenciales.
- Repetir `estado`. Comparar `vencidos`, `demora_segundos`, `errores`, `envios_fallidos`, `inciertos` y `correos_sin_confirmar` con la medición previa. Son conteos actuales, pueden incluir casos anteriores. Detener la ampliación ante pérdida de aislamiento, diferencias, duplicados, envíos inciertos o demoras crecientes.
- Para suspender reglas y avisos manteniendo las capacidades de lectura y edición actuales, ejecutar `npm run crm:piloto -- pausar "$TENANT" --aplicar`. Se cancelan los plazos pendientes o avisados y sus entregas pendientes. Los formularios, derivaciones y envíos manuales siguen su circuito.
- Para desactivar también tablero, movimientos y edición de la ficha, ejecutar `npm run crm:piloto -- revertir "$TENANT" --aplicar`. Puede ejecutarse directamente. Refrescar el panel y comprobar el enlace guardado al tablero, la tabla, las tarjetas y el detalle clásico. Verificar que un movimiento falla con 403 y que un cierre compatible conserva el historial.
- Un envío ya reclamado puede haber llegado al proveedor. Conciliarlo antes de cualquier reintento. Mantener la API compatible, el esquema y los eventos confirmados. Reservar la restauración completa para recuperación ante desastre con revisión del tráfico posterior al respaldo.
- Antes de reactivar, revisar cambios de clientes anteriores, conciliar, confirmar cero diferencias con `estado` y repetir el recorrido gradual. Los plazos cancelados permanecen cancelados.

## Reproducción de las pruebas

En una base local de prueba descartable y migrada, ejecutar en serie. Vitest limpia las tablas de prueba. El E2E usa el dashboard compilado, los repositorios hermanos y Chromium de Playwright o `CHROMIUM_PATH`. Para repetir capturas, definir `CRM_CAPTURAS` con una carpeta existente y vacía.

```sh
npm run test:prepare
npm run lint && npm run build && npm test
npm run crm:ensayo
(cd ../agent-ia && npm test)
(cd ../app-dashboard && npm run lint && npm run test:google && npm run build -- --webpack)
npm run test:bandeja:e2e
npm run test:pipeline:e2e
```

En desarrollo local, con las demos A/B preparadas y las variables locales del seed, ejecutar `npm run seed:verify` antes y después. Con `DEMO_INMOBILIARIA_FECHA=2026-12-01` exportada, repetir dos veces la carga `npm run seed:inmobiliaria-demo` seguida de `npm run seed:inmobiliaria-demo:verify`. Para la copia con actividad previa usar `npm run seed:inmobiliaria-demo:verify -- --usada`. Comparar las dos huellas dentro del mismo entorno y revisar que no haya intentos de envío. Para comparar las nueve etapas, incluir los cierres fuera de la ventana de 30 días con `/consultas?vista=pipeline&cierres=todos`.
