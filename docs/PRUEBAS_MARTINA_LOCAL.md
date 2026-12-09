# Probar Martina y la bandeja en tu máquina

Desde el directorio que contiene `backend`, `agent-ia` y `app-dashboard`, usá las [tres revisiones probadas de la rama `agente`](PLAN_MARTINA_BANDEJA.md#1-estado-para-pruebas-manuales). Necesitás Node 22 o superior, npm, OpenSSL y las herramientas de PostgreSQL 16 o superior (`initdb`, `pg_ctl` y `createdb` en el PATH). El ensayo usa datos ficticios en una base temporal. No requiere una API key ni una cuenta de mensajería.

```sh
(cd agent-ia && npm ci)
(cd backend && npm ci && npm run db:generate)
(cd app-dashboard && npm ci && npm run build -- --webpack)
cd backend
bash scripts/martina-local.sh manual
```

Abrí el [simulador de canales](http://127.0.0.1:56382) y el [dashboard](http://127.0.0.1:56381/ingresar). El simulador muestra los usuarios de esa ejecución y su clave de ensayo. Abrí un perfil o ventana privada por usuario. Cada inicio crea una base nueva. Ctrl+C detiene los servicios. El puerto 56379 corresponde a PostgreSQL, 56380 a la API, 56381 al dashboard, 56382 al simulador y 34600 al motor.

## Un recorrido de diez minutos

1. Elegí WhatsApp o Instagram en el simulador y pulsá **Registrar búsqueda**. Entrá como administrador, abrí la consulta y su ficha. La cita del lead respalda el tope de USD 95.000 y el requisito de patio. Los vendedores todavía no tienen el chat.
2. Pulsá **Autorizar novedades** y **Publicar casa con patio**. En la conversación debe aparecer el enlace ofrecido por Martina. Probá también **Dar de baja avisos**, publicá otra casa y comprobá el historial.
3. Pulsá **Pedir vendedor**. En el simulador figurará el responsable. Abrí el dashboard con ese usuario y leé el chat. El entorno manual usa 15 minutos hábiles. **Vencer asignación pendiente** adelanta el reloj de ese intento. La consulta pasa al segundo vendedor y desaparece de la primera sesión.
4. Respondé desde el dashboard del nuevo responsable. El simulador muestra el texto en el hilo original. Volvé a **Vencer asignación pendiente**. El chat tomado continúa a cargo del mismo vendedor. Mandá texto libre desde el simulador con un borrador abierto en el dashboard.
5. En la ficha, registrá una visita, reserva o próximo paso. Cerrá la consulta. Como administrador, abrí las analíticas de Martina y revisá las asignaciones y el resultado.
6. Repetí por el otro canal. Para web, seguí el enlace **Abrir el chat web como visitante**, escribí y recargá la página. Una ventana con almacenamiento independiente debe iniciar una conversación distinta. En **Probar agente** del dashboard también podés ensayar sin crear leads ni enviar mensajes.
7. Después de cerrar un chat, volvé a escribir desde el mismo contacto simulado. El CRM abre una operación nueva y conserva preferencias anteriores del mismo contacto y cuenta.

Los botones del simulador representan turnos guionados del modelo. El mensaje libre sirve para probar el transporte y la bandeja. Este entorno verifica el CRM, los permisos, la memoria y el despacho. La calidad del diálogo del modelo contratado y la entrega al teléfono se miden durante el [piloto con cuentas reales](PRUEBAS_MARTINA_CUENTAS_REALES.md).

## Regresión automática

Detené el entorno manual antes de ejecutar el ensayo de navegador. Desde el backend:

```sh
npx playwright install chromium
bash scripts/martina-local.sh e2e
bash scripts/martina-local.sh test
(cd ../agent-ia && npm test)
```

Si Chromium ya está instalado fuera del directorio que usa Playwright, exportá `CHROMIUM_PATH` con la ruta al ejecutable. Para una prueba más corta, `bash scripts/martina-local.sh test test/bandeja-comercial.test.ts test/handoff-worker.test.ts` comprueba entre otros casos el vencimiento, la espera sin vendedores, la entrega incierta, el aislamiento, los permisos de novedades y los resultados de la reactivación.
