import { Router } from 'express';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';
import { calendarController } from '../controllers/calendar.controller.js';

export const calendarRouter = Router();

calendarRouter.use(
  requireAuth,
  requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES', 'MARKETING_MANAGER'),
);

calendarRouter.get('/summary', calendarController.getSummary);
calendarRouter.get('/schedule', calendarController.getSchedule);
calendarRouter.get('/employees', calendarController.getEmployees);
calendarRouter.get('/leads', calendarController.getLeads);
calendarRouter.get('/stages', calendarController.getStages);
calendarRouter.get('/completed', calendarController.getCompleted);
calendarRouter.get('/export', calendarController.exportExcel);
