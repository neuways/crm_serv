import { Request, Response } from 'express';
import { z } from 'zod';
import {
  DailyWorkReportHttpError,
  dailyWorkReportService,
  DrilldownMetricKey,
} from '../services/daily-work-report.service.js';
import { sanitizeErrorMessage } from '../config/db.js';

const dateQuerySchema = z.object({
  date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
    .optional(),
});

const historyQuerySchema = z.object({
  preset: z
    .enum(['today', 'yesterday', 'week', 'this_week', 'last_week', 'month', 'this_month', 'last_month', 'custom'])
    .optional(),
  startDate: z.string().trim().optional(),
  endDate: z.string().trim().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const teamReportsQuerySchema = z.object({
  preset: z
    .enum(['today', 'yesterday', 'week', 'this_week', 'last_week', 'month', 'this_month', 'last_month', 'custom'])
    .optional(),
  startDate: z.string().trim().optional(),
  endDate: z.string().trim().optional(),
  search: z.string().trim().max(120).optional(),
  role: z.string().trim().optional(),
  managerId: z.string().trim().optional(),
  teamLeaderId: z.string().trim().optional(),
  status: z.enum(['ALL', 'SUBMITTED', 'DRAFT', 'PENDING']).optional(),
  employeeId: z.string().trim().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const drilldownQuerySchema = z.object({
  date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
    .optional(),
  metric: z.enum(['freshLeads', 'siteVisitsDone', 'meetingsDone', 'closuresDone']),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const writeReportBodySchema = z.object({
  date: z.string().trim().optional(),
  totalCallsDone: z.union([z.number(), z.string(), z.null()]).optional(),
  callsConnected: z.union([z.number(), z.string(), z.null()]).optional(),
  remarks: z.string().optional(),
});

function handleControllerError(
  res: Response,
  err: unknown,
  fallbackMessage: string,
): Response {
  if (err instanceof DailyWorkReportHttpError) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      message: err.message,
    });
  }
  return res.status(500).json({
    success: false,
    message: sanitizeErrorMessage(err) || fallbackMessage,
  });
}

export class DailyWorkReportController {
  getMyReport = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = dateQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid query parameters',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await dailyWorkReportService.getMyReport(req.user, {
        date: parsed.data.date,
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(res, err, 'Failed to load Daily Work Report.');
    }
  };

  refreshMyMetrics = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = dateQuerySchema.safeParse(req.body || req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid date parameter',
        });
        return;
      }
      const data = await dailyWorkReportService.refreshMyReportMetrics(req.user, {
        date: parsed.data.date,
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(res, err, 'Failed to refresh CRM activity metrics.');
    }
  };

  saveDraft = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = writeReportBodySchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid report payload',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await dailyWorkReportService.saveDraft(req.user, parsed.data);
      res.status(200).json({
        success: true,
        message: 'Daily work report draft saved.',
        data,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to save draft report.');
    }
  };

  submitReport = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = writeReportBodySchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid report payload',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const result = await dailyWorkReportService.submitReport(req.user, parsed.data);
      res.status(result.isFirstSubmission ? 201 : 200).json({
        success: true,
        message: result.isFirstSubmission
          ? 'Daily work report submitted successfully.'
          : 'Daily work report updated successfully.',
        data: result.report,
        isFirstSubmission: result.isFirstSubmission,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to submit Daily Work Report.');
    }
  };

  updateReport = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = writeReportBodySchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid report payload',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await dailyWorkReportService.updateReport(req.user, parsed.data);
      res.status(200).json({
        success: true,
        message: 'Daily work report updated successfully.',
        data,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to update Daily Work Report.');
    }
  };

  getMyHistory = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = historyQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid history query parameters',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await dailyWorkReportService.getMyReportHistory(req.user, parsed.data);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(res, err, 'Failed to retrieve report history.');
    }
  };

  getTeamReports = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = teamReportsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid team report query parameters',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await dailyWorkReportService.getTeamReports(req.user, parsed.data);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(res, err, 'Failed to load team work reports.');
    }
  };

  exportTeamReportsExcel = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = teamReportsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid export query parameters',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const { buffer, filename } = await dailyWorkReportService.exportTeamReportsExcel(
        req.user,
        parsed.data,
      );
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.status(200).send(buffer);
    } catch (err) {
      handleControllerError(res, err, 'Failed to export Daily Work Reports.');
    }
  };

  getEmployeeReportDetails = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const employeeId = String(req.params.employeeId || '').trim();
      const parsed = dateQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid query parameters',
        });
        return;
      }
      const data = await dailyWorkReportService.getEmployeeReportDetails(
        req.user,
        employeeId,
        { date: parsed.data.date },
      );
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(res, err, 'Failed to load employee work report details.');
    }
  };

  getEmployeeDrilldown = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const employeeId = String(req.params.employeeId || '').trim();
      const parsed = drilldownQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid drilldown query parameters',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await dailyWorkReportService.getEmployeeMetricDrilldown(
        req.user,
        employeeId,
        {
          date: parsed.data.date,
          metric: parsed.data.metric as DrilldownMetricKey,
          page: parsed.data.page,
          limit: parsed.data.limit,
        },
      );
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(res, err, 'Failed to load metric drilldown records.');
    }
  };
}

export const dailyWorkReportController = new DailyWorkReportController();
