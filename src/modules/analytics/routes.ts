import { Router } from "express";
import { parseFilters } from "./filters.js";
export { previousPeriod } from "./filters.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import * as analytics from "./service.js";
import { propertyCopyUsage } from "./property-copy-usage.js";

export const analyticsRoutes = Router();

analyticsRoutes.use("/analytics", requireAuth, requireRole("admin"));

analyticsRoutes.get("/analytics/overview", async (req, res) => {
  res.json(await analytics.overview(req.auth!, parseFilters(req.query)));
});

analyticsRoutes.get("/analytics/leads", async (req, res) => {
  res.json(await analytics.leads(req.auth!, parseFilters(req.query)));
});

analyticsRoutes.get("/analytics/sofia", async (req, res) => {
  res.json(await analytics.sofia(req.auth!, parseFilters(req.query)));
});

analyticsRoutes.get("/analytics/properties", async (req, res) => {
  res.json(await analytics.properties(req.auth!, parseFilters(req.query)));
});

analyticsRoutes.get("/analytics/property-copy-usage", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.json(await propertyCopyUsage(req.auth!));
});
