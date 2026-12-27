import { Router } from "express";
import { requireAuth, requireRole } from "../../../middlewares/auth.middleware.js";
import { leadAutomationController } from "../controllers/lead-automation.controller.js";

export const leadAutomationRouter = Router();

// Strictly ADMIN only — MANAGER, TEAM_LEADER, and SALES are denied on every endpoint
leadAutomationRouter.use(requireAuth, requireRole("ADMIN"));

leadAutomationRouter.get("/summary", (req, res) => leadAutomationController.getSummary(req, res));
leadAutomationRouter.get("/transparency", (req, res) =>
  leadAutomationController.getTransparency(req, res),
);
leadAutomationRouter.get("/live-status", (req, res) =>
  leadAutomationController.getLiveStatus(req, res),
);
leadAutomationRouter.post("/fetch-multi", (req, res) =>
  leadAutomationController.fetchMultiLocations(req, res),
);
leadAutomationRouter.get("/provider-status", (req, res) =>
  leadAutomationController.getProviderStatus(req, res),
);
leadAutomationRouter.post("/test-connection", (req, res) =>
  leadAutomationController.testConnection(req, res),
);
leadAutomationRouter.get("/config", (req, res) => leadAutomationController.getConfig(req, res));
leadAutomationRouter.patch("/config", (req, res) => leadAutomationController.updateConfig(req, res));
leadAutomationRouter.post("/auto-import", (req, res) =>
  leadAutomationController.toggleAutoImport(req, res),
);
leadAutomationRouter.get("/auto-import/status", (req, res) =>
  leadAutomationController.getAutoImportStatus(req, res),
);
leadAutomationRouter.post("/preview", (req, res) =>
  leadAutomationController.previewLeads(req, res),
);
leadAutomationRouter.post("/fetch-now", (req, res) =>
  leadAutomationController.fetchNow(req, res),
);
leadAutomationRouter.post("/import-selected", (req, res) =>
  leadAutomationController.importSelected(req, res),
);
leadAutomationRouter.post("/start", (req, res) =>
  leadAutomationController.startAutomation(req, res),
);
leadAutomationRouter.post("/pause", (req, res) =>
  leadAutomationController.pauseAutomation(req, res),
);
leadAutomationRouter.post("/resume", (req, res) =>
  leadAutomationController.resumeAutomation(req, res),
);
leadAutomationRouter.get("/prospects", (req, res) =>
  leadAutomationController.listProspects(req, res),
);
leadAutomationRouter.get("/prospects/:id", (req, res) =>
  leadAutomationController.getProspectById(req, res),
);
leadAutomationRouter.patch("/prospects/:id/verification", (req, res) =>
  leadAutomationController.verifyProspect(req, res),
);
leadAutomationRouter.get("/runs", (req, res) => leadAutomationController.listRuns(req, res));

// Separate Automation Calling Pool endpoints (strictly ADMIN only — zero CRM enquiries created)
leadAutomationRouter.get("/pool", (req, res) =>
  leadAutomationController.listCallingPool(req, res),
);
leadAutomationRouter.get("/pool/count", (req, res) =>
  leadAutomationController.getCallingPoolCount(req, res),
);
leadAutomationRouter.get("/pool/export", (req, res) =>
  leadAutomationController.exportCallingPoolExcel(req, res),
);
leadAutomationRouter.post("/pool/export", (req, res) =>
  leadAutomationController.exportCallingPoolExcel(req, res),
);
leadAutomationRouter.post("/pool/print", (req, res) =>
  leadAutomationController.getCallingPoolPrintData(req, res),
);
