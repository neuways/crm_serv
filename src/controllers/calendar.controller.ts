import { Request, Response } from 'express';
import { z } from 'zod';
import {
  CalendarHttpError,
  calendarService,
} from '../services/calendar.service.js';
import { sanitizeErrorMessage } from '../config/db.js';

const calendarQuerySchema = z.object({
  scope: z.string().trim().optional(),
  stageMode: z.string().trim().optional(),
  startDate: z.string().trim().optional(),
  endDate: z.string().trim().optional(),
  selectedDate: z.string().trim().optional(),
  managerId: z.string().trim().optional(),
  teamLeaderId: z.string().trim().optional(),
  employeeId: z.string().trim().optional(),
  currentStage: z.string().trim().optional(),
  rejectionReason: z.string().trim().optional(),
  status: z.string().trim().optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

function handleCalendarError(res: Response, err: unknown, fallback: string): Response {
  if (err instanceof CalendarHttpError) {
    return res.status(err.statusCode).json({
      success: false,
      error: err.code || 'CalendarError',
      message: err.message,
    });
  }
  return res.status(500).json({
    success: false,
    error: 'InternalServerError',
    message: sanitizeErrorMessage(err) || fallback,
  });
}

export class CalendarController {
  getSummary = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = calendarQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid calendar summary query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await calendarService.getSummary(req.user, parsed.data);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCalendarError(res, err, 'Failed to load calendar summary.');
    }
  };

  getSchedule = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = calendarQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid calendar schedule query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await calendarService.getSchedule(req.user, parsed.data);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCalendarError(res, err, 'Failed to load calendar schedule.');
    }
  };

  getEmployees = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = calendarQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid calendar employee breakdown query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await calendarService.getEmployees(req.user, parsed.data);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCalendarError(res, err, 'Failed to load calendar employee breakdown.');
    }
  };

  getLeads = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = calendarQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid calendar leads query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await calendarService.getLeads(req.user, parsed.data);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCalendarError(res, err, 'Failed to load calendar leads.');
    }
  };

  getCompleted = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = calendarQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid calendar completed history query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await calendarService.getCompletedHistory(req.user, parsed.data);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCalendarError(res, err, 'Failed to load calendar completed history.');
    }
  };

  getStages = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = calendarQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid calendar stage breakdown query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const data = await calendarService.getStageBreakdown(req.user, parsed.data);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCalendarError(res, err, 'Failed to load calendar stage breakdown.');
    }
  };

  exportExcel = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      const parsed = calendarQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid calendar export query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }
      const { buffer, filename, count } = await calendarService.exportExcel(
        req.user,
        parsed.data,
      );
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('X-Export-Count', String(count));
      res.setHeader('X-Export-Filename', filename);
      res.status(200).send(buffer);
    } catch (err) {
      handleCalendarError(res, err, 'Failed to export calendar Excel report.');
    }
  };
}

export const calendarController = new CalendarController();
