import { Router } from 'express';
import { dailyWorkReportController } from '../controllers/daily-work-report.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const dailyWorkReportRouter = Router();

// Personal report endpoints (available to ADMIN, MANAGER, TEAM_LEADER, SALES)
dailyWorkReportRouter.get(
  '/me',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.getMyReport,
);

dailyWorkReportRouter.post(
  '/me/refresh',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.refreshMyMetrics,
);

dailyWorkReportRouter.put(
  '/me/draft',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.saveDraft,
);

dailyWorkReportRouter.post(
  '/me/draft',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.saveDraft,
);

dailyWorkReportRouter.post(
  '/me/submit',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.submitReport,
);

dailyWorkReportRouter.patch(
  '/me/update',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.updateReport,
);

dailyWorkReportRouter.put(
  '/me/update',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.updateReport,
);

dailyWorkReportRouter.get(
  '/me/history',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.getMyHistory,
);

// Team reports & Excel export (ADMIN, MANAGER, TEAM_LEADER only — SALES strictly blocked)
dailyWorkReportRouter.get(
  '/team',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER'),
  dailyWorkReportController.getTeamReports,
);

dailyWorkReportRouter.get(
  '/team/export',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER'),
  dailyWorkReportController.exportTeamReportsExcel,
);

// Employee report detail & drill-down (strict server-side hierarchy authorization inside service)
dailyWorkReportRouter.get(
  '/employees/:employeeId',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.getEmployeeReportDetails,
);

dailyWorkReportRouter.get(
  '/employees/:employeeId/drilldown',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  dailyWorkReportController.getEmployeeDrilldown,
);

export { dailyWorkReportRouter };
