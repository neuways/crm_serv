import { Router } from 'express';
import multer from 'multer';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';
import { marketingManagerController } from '../controllers/marketing-manager.controller.js';
import { bulkImportController } from '../controllers/bulk-import.controller.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
  },
});

export const marketingManagerRouter = Router();

// Deny-by-default: EVERY endpoint under /api/v1/marketing-manager is strictly MARKETING_MANAGER only
marketingManagerRouter.use(requireAuth, requireRole('MARKETING_MANAGER'));

marketingManagerRouter.get('/dashboard', marketingManagerController.getDashboard);
marketingManagerRouter.get('/dashboard/overview', marketingManagerController.getDashboardOverview);
marketingManagerRouter.get('/dashboard/sections', marketingManagerController.getDashboardSections);
marketingManagerRouter.get('/dashboard/workload/summary', marketingManagerController.getDashboardWorkloadSummary);
marketingManagerRouter.get('/dashboard/workload', marketingManagerController.getDashboardWorkloadDetails);
marketingManagerRouter.get('/dashboard/new-leads/summary', marketingManagerController.getDashboardNewLeadsSummary);
marketingManagerRouter.get('/dashboard/new-leads', marketingManagerController.getDashboardNewLeads);
marketingManagerRouter.get('/dashboard/todays-follow-ups/summary', marketingManagerController.getDashboardTodaysFollowUpsSummary);
marketingManagerRouter.get('/dashboard/todays-follow-ups', marketingManagerController.getDashboardTodaysFollowUps);
marketingManagerRouter.get('/dashboard/breakdown', marketingManagerController.getDashboardBreakdown);
marketingManagerRouter.get('/dashboard/leads', marketingManagerController.getDashboardLeads);
marketingManagerRouter.get('/property-options', marketingManagerController.getPropertyOptions);
marketingManagerRouter.get('/hierarchy-options', marketingManagerController.getHierarchyOptions);
marketingManagerRouter.get('/team-performance', marketingManagerController.getTeamPerformance);
marketingManagerRouter.get('/team-performance/export', marketingManagerController.exportTeamPerformance);
marketingManagerRouter.get('/team-performance/stage', marketingManagerController.getStageDetails);

marketingManagerRouter.post('/leads', marketingManagerController.createLead);

marketingManagerRouter.get('/unassigned-leads', marketingManagerController.listUnassignedLeads);
marketingManagerRouter.post('/assignments/single', marketingManagerController.assignSingle);
marketingManagerRouter.post('/assignments/selected', marketingManagerController.assignSelected);
marketingManagerRouter.post('/assignments/quantity', marketingManagerController.assignByQuantity);

marketingManagerRouter.get('/bulk-import/template', (req, res) => bulkImportController.downloadTemplate(req, res));
marketingManagerRouter.post('/bulk-import/upload', upload.single('file'), marketingManagerController.uploadBulkFile);
marketingManagerRouter.post('/bulk-import/preview', marketingManagerController.previewBulkImport);
marketingManagerRouter.post('/bulk-import/confirm', marketingManagerController.confirmBulkImport);
marketingManagerRouter.get('/bulk-import/status/:importId', marketingManagerController.getBulkImportStatus);
marketingManagerRouter.post('/bulk-import/cancel/:importId', marketingManagerController.cancelBulkImport);
marketingManagerRouter.get('/bulk-import/history', marketingManagerController.listBulkImportHistory);
