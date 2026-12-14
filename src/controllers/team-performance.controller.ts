import { Request, Response } from 'express';
import { z } from 'zod';
import {
  TeamPerformanceHttpError,
  teamPerformanceService,
} from '../services/team-performance.service.js';
import { sanitizeErrorMessage } from '../config/db.js';

const periodQuerySchema = z
  .enum([
    'today',
    'yesterday',
    'week',
    'last_week',
    'month',
    'last_month',
    'custom',
    'all',
    '7d',
  ])
  .optional();

const listEmployeesQuerySchema = z.object({
  period: periodQuerySchema,
  startDate: z.string().trim().optional(),
  endDate: z.string().trim().optional(),
  role: z.string().trim().optional(),
  employeeId: z.string().trim().optional(),
  search: z.string().trim().max(120).optional(),
  sortBy: z.string().trim().optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const employeeDetailsQuerySchema = z.object({
  period: periodQuerySchema,
  startDate: z.string().trim().optional(),
  endDate: z.string().trim().optional(),
  viewMode: z.enum(['personal', 'team']).optional(),
});

const drilldownQuerySchema = z.object({
  period: periodQuerySchema,
  startDate: z.string().trim().optional(),
  endDate: z.string().trim().optional(),
  viewMode: z.enum(['personal', 'team']).optional(),
  metricType: z.string().trim().min(1),
  filterValue: z.string().trim().optional(),
  search: z.string().trim().max(120).optional(),
  stage: z.string().trim().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const historyQuerySchema = z.object({
  period: periodQuerySchema,
  startDate: z.string().trim().optional(),
  endDate: z.string().trim().optional(),
  viewMode: z.enum(['personal', 'team']).optional(),
  type: z.enum(['ALL', 'ASSIGNMENT', 'ACTIVITY']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

function handleControllerError(
  res: Response,
  err: unknown,
  fallbackMessage: string
): Response {
  if (err instanceof TeamPerformanceHttpError) {
    return res.status(err.statusCode).json({
      success: false,
      message: err.message,
    });
  }
  return res.status(500).json({
    success: false,
    message: sanitizeErrorMessage(err) || fallbackMessage,
  });
}

export class TeamPerformanceController {
  listEmployees = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }

      const parsed = listEmployeesQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid team performance query parameters',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const data = await teamPerformanceService.getTeamPerformanceList(
        req.user,
        parsed.data
      );
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(
        res,
        err,
        'Failed to retrieve team performance data'
      );
    }
  };

  getEmployeeDetails = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }

      const employeeId = String(req.params.employeeId || '').trim();
      const parsed = employeeDetailsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid employee performance query parameters',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const data = await teamPerformanceService.getEmployeePerformanceDetails(
        req.user,
        employeeId,
        parsed.data
      );
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(
        res,
        err,
        'Failed to retrieve employee performance details'
      );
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

      const data = await teamPerformanceService.getEmployeeDrilldown(
        req.user,
        employeeId,
        parsed.data
      );
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(
        res,
        err,
        'Failed to retrieve employee drilldown leads'
      );
    }
  };

  getEmployeeHistory = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }

      const employeeId = String(req.params.employeeId || '').trim();
      const parsed = historyQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid history query parameters',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const data = await teamPerformanceService.getEmployeeHistory(
        req.user,
        employeeId,
        parsed.data
      );
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleControllerError(
        res,
        err,
        'Failed to retrieve employee assignment and activity history'
      );
    }
  };
}

export const teamPerformanceController = new TeamPerformanceController();
