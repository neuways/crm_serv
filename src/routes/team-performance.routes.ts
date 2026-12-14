import { Router } from 'express';
import { teamPerformanceController } from '../controllers/team-performance.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const teamPerformanceRouter = Router();

// GET /api/v1/team-performance/employees - Hierarchy-scoped Team Performance table
teamPerformanceRouter.get(
  '/employees',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER'),
  teamPerformanceController.listEmployees
);

// GET /api/v1/team-performance/employees/:employeeId - Sections A-E Employee Performance Details
// (SALES allowed only for req.user.id === employeeId, enforced strictly inside service)
teamPerformanceRouter.get(
  '/employees/:employeeId',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  teamPerformanceController.getEmployeeDetails
);

// GET /api/v1/team-performance/employees/:employeeId/drilldown - Section F Clickable Metric Drill-down
teamPerformanceRouter.get(
  '/employees/:employeeId/drilldown',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  teamPerformanceController.getEmployeeDrilldown
);

// GET /api/v1/team-performance/employees/:employeeId/history - Section G Unified Assignment & Activity History
teamPerformanceRouter.get(
  '/employees/:employeeId/history',
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'),
  teamPerformanceController.getEmployeeHistory
);

export { teamPerformanceRouter };
