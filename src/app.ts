import { ficRoutes } from "./modules/rentals/fic.js";
import { captationRoutes } from "./modules/captations/routes.js";
import { fileTransferRoutes } from "./modules/rentals/file-transfers.js";
import { rentalDossierRoutes } from "./modules/rentals/dossiers.js";
import { rentalTermsRoutes } from "./modules/rentals/terms.js";
import { managedPropertyRoutes } from "./modules/rentals/properties.js";
import { taskRoutes } from "./modules/tasks/routes.js";
import { localStorageRouter } from "./lib/local-storage.js";
import { notificationRoutes } from "./modules/notifications/routes.js";
import { pushRoutes } from "./modules/push/routes.js";
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { config, corsOrigins } from "./config.js";
import { errorHandler, notFoundHandler } from "./middleware/error.js";
import { requestLogger } from "./middleware/logging.js";
import { simulacionesRoutes } from "./modules/agent/simulaciones.js";
import { chatWebRoutes } from "./modules/agent/chat-web.js";
import { oportunidadesRoutes } from "./modules/agent/oportunidades.routes.js";
import { agentRoutes, conversationRoutes } from "./modules/agent/routes.js";
import { analyticsRoutes } from "./modules/analytics/routes.js";
import { platformRoutes } from "./modules/platform/routes.js";
import { suscripcionRoutes } from "./modules/suscripcion/routes.js";
import { authRoutes } from "./modules/auth/routes.js";
import { gestionRoutes } from "./modules/crm/gestion.routes.js";
import { crmRoutes } from "./modules/crm/routes.js";
import { feedbackRoutes } from "./modules/feedback/routes.js";
import { exportRoutes } from "./modules/export/routes.js";
import { healthRoutes } from "./modules/health/routes.js";
import { imageRoutes } from "./modules/images/routes.js";
import { channelRoutes } from "./modules/integrations/channels.routes.js";
import { integrationRoutes } from "./modules/integrations/routes.js";
import { zernioWebhookRoutes } from "./modules/integrations/zernioWebhook.routes.js";
import { propertyRoutes } from "./modules/properties/routes.js";
import { rentalPeopleRoutes } from "./modules/rentals/people.js";
import { rentalContractRoutes } from "./modules/rentals/contracts.js";
import { rentalServiceRoutes } from "./modules/rentals/services.js";
import { maintenanceRoutes } from "./modules/rentals/maintenance.js";
import { rentalChargeRoutes } from "./modules/rentals/charges.js";
import { rentalFinancialRoutes } from "./modules/rentals/financials.js";
import { rentalAdjustmentRoutes } from "./modules/rentals/adjustments.js";
import { rentalImportRoutes } from "./modules/rentals/imports.js";
import { rentalMatchRoutes } from "./modules/rentals/matches.js";
import { portfolioRoutes } from "./modules/rentals/portfolio.js";
import { requestRoutes } from "./modules/rentals/requests.js";
import { rentalPortalRoutes } from "./modules/rentals/portal.js";
import { rentalInquiryRoutes } from "./modules/rentals/inquiries.js";
import { vaultRoutes } from "./modules/rentals/vault.js";
import { rentalDocumentRoutes } from "./modules/rentals/documents.js";
import { rentalActivityRoutes } from "./modules/rentals/activity.js";
import { rentalSummaryRoutes } from "./modules/rentals/summary.js";
import { rentalPaymentRoutes } from "./modules/rentals/payments.js";
import { rentalReceiptRoutes } from "./modules/rentals/receipts.js";
import { templateRoutes } from "./modules/integrations/templates.js";
import { publicSiteRoutes } from "./modules/public-site/routes.js";
import { tenantRoutes } from "./modules/tenants/routes.js";
import { userRoutes } from "./modules/users/routes.js";
import { webhookRoutes } from "./modules/webhooks/routes.js";
import { avisosRoutes } from "./modules/avisos/routes.js";
import { resendWebhookRoutes } from "./modules/avisos/webhook.js";
import { respaldoRoutes, saludRoutes } from "./modules/salud/routes.js";
import { soporteRoutes } from "./modules/soporte/routes.js";

export function buildApp() {
  const app = express();

  app.disable("x-powered-by");
  // Detras de Traefik/Dokploy hay un reverse proxy: sin esto express-rate-limit
  // ve el X-Forwarded-For y tira ValidationError, y ademas toma la IP equivocada.
  // 1 = confiar solo en el primer hop (Traefik).
  app.set("trust proxy", 1);
  // Primero de todo: así queda registrada también la request que rebota por
  // CORS o por payload demasiado grande.
  app.use(requestLogger());
  app.use(helmet());
  // En producción, allowlist explícita (config.ts la exige). En desarrollo se
  // refleja el origen para no pelear con localhost:3000 / :3001 / :5173.
  app.use(
    cors({
      origin: corsOrigins.length > 0 ? corsOrigins : config.NODE_ENV !== "production",
      credentials: true
    })
  );
  // Antes del express.json() global: necesita el body crudo para verificar la
  // firma HMAC de Zernio contra los mismos bytes que mandaron, no contra un
  // JSON re-serializado. Fuera de /v1 a propósito (regla 12: /v1 es el
  // contrato versionado; esto es transporte de un proveedor externo).
  app.use("/webhooks/zernio", express.raw({ type: "*/*", limit: "1mb" }), zernioWebhookRoutes);
  app.use("/webhooks/resend", express.raw({ type: "*/*", limit: "1mb" }), resendWebhookRoutes);
  app.use("/media", localStorageRouter());
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.use("/webhooks/respaldo", respaldoRoutes);

  const v1 = express.Router();
  v1.use(healthRoutes);
  v1.use(ficRoutes);
  v1.use(fileTransferRoutes);
  v1.use(taskRoutes);
  v1.use(captationRoutes);
  v1.use(portfolioRoutes);
  v1.use(managedPropertyRoutes);
  v1.use(rentalTermsRoutes);
  v1.use(notificationRoutes);
  v1.use(pushRoutes);
  v1.use(avisosRoutes);
  v1.use(saludRoutes);
  v1.use(soporteRoutes);
  v1.use(authRoutes);
  v1.use(platformRoutes);
  v1.use(suscripcionRoutes);
  v1.use(tenantRoutes);
  v1.use(userRoutes);
  v1.use(propertyRoutes);
  v1.use(rentalPeopleRoutes);
  v1.use(rentalContractRoutes);
  v1.use(rentalServiceRoutes);
  v1.use(maintenanceRoutes);
  v1.use(rentalChargeRoutes);
  // Antes de rentalDocumentRoutes, que exige Admin para todo /rental-contracts/*.
  v1.use(rentalPaymentRoutes);
  v1.use(rentalReceiptRoutes);
  v1.use(rentalFinancialRoutes);
  v1.use(rentalAdjustmentRoutes);
  v1.use(rentalMatchRoutes);
  v1.use(rentalImportRoutes);
  v1.use(rentalPortalRoutes);
  v1.use(requestRoutes);
  v1.use(rentalInquiryRoutes);
  v1.use(vaultRoutes);
  v1.use(rentalDocumentRoutes);
  v1.use(rentalDossierRoutes);
  v1.use(rentalActivityRoutes);
  v1.use(rentalSummaryRoutes);
  v1.use(publicSiteRoutes);
  v1.use(imageRoutes);
  v1.use(chatWebRoutes);
  v1.use(simulacionesRoutes);
  v1.use(oportunidadesRoutes);
  v1.use(gestionRoutes);
  v1.use(crmRoutes);
  v1.use(feedbackRoutes);
  v1.use(webhookRoutes);
  v1.use(conversationRoutes);
  v1.use(agentRoutes);
  v1.use(analyticsRoutes);
  v1.use(integrationRoutes);
  v1.use(channelRoutes);
  v1.use(templateRoutes);
  v1.use(exportRoutes);
  app.use("/v1", v1);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
