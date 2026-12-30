import { iniciarCorreos } from "./modules/crm/correos.js";
import { iniciarSeguimientos } from "./modules/crm/seguimiento.js";
import { iniciarOportunidades } from "./modules/agent/oportunidades.worker.js";
import { conectarBandeja } from "./modules/bandeja/realtime.js";
import { iniciarDespachoHumano } from "./modules/agent/respuestas-vendedor.js";
import { buildApp } from "./app.js";
import { config } from "./config.js";
import { startZernioEventsWorker } from "./modules/integrations/zernioWebhook.worker.js";
import { startWebhookWorker } from "./modules/webhooks/worker.js";
import { startFollowupWorker } from "./modules/agent/followup.worker.js";
import { startHandoffWorker } from "./modules/agent/handoff.worker.js";
import { startPushWorker } from "./modules/push/worker.js";
import { startAvisosWorker } from "./modules/avisos/service.js";
import { startSaludWorker } from "./modules/salud/service.js";

import {startVaultTrashWorker} from "./modules/rentals/trash.worker.js";

import { startRentalBillingWorker } from "./modules/rentals/billing.worker.js";
import { startContractImportWorker } from "./modules/rentals/imports.js";
import { startTemplateWorker } from "./modules/integrations/templates.js";
import { startSubscriptionWorker } from "./modules/suscripcion/service.js";

const app = buildApp();

const http = app.listen(config.PORT, () => {
  console.log(`API escuchando en http://localhost:${config.PORT} (${config.NODE_ENV})`);
  startWebhookWorker();
  startVaultTrashWorker();
  startRentalBillingWorker();
  startContractImportWorker();
  startZernioEventsWorker();
  startTemplateWorker();
  startSubscriptionWorker();
  startFollowupWorker();
  startHandoffWorker();
  iniciarSeguimientos();
  iniciarCorreos();
  iniciarDespachoHumano();
  iniciarOportunidades();
  startPushWorker();
  startAvisosWorker();
  startSaludWorker();
});

conectarBandeja(http);
