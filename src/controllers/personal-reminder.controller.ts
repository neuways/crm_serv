import { Request, Response } from 'express';
import { z } from 'zod';
import { AuthUser } from '../types/auth.types.js';
import { personalReminderService } from '../services/personal-reminder.service.js';

const reminderSchema = z.object({
  title: z.string().trim().min(1, 'Reminder title is required').max(200),
  description: z.string().trim().max(1500).optional(),
  reminderDate: z.string().trim().min(1, 'Reminder date is required'),
  reminderTime: z.string().trim().min(1, 'Reminder time is required'),
  relatedEnquiryId: z.string().trim().nullable().optional(),
  reminderType: z
    .enum(['GENERAL', 'CALLBACK', 'MEETING', 'SITE_VISIT', 'FOLLOW_UP'])
    .optional(),
  notifyBeforeMinutes: z.coerce
    .number()
    .refine((v) => [0, 5, 10, 15, 30, 60, 1440].includes(v), {
      message: 'notifyBeforeMinutes must be 0, 5, 10, 15, 30, 60, or 1440'
    })
    .optional(),
  repeatFrequency: z.enum(['ONCE', 'DAILY', 'WEEKLY', 'MONTHLY']).optional(),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional()
});

const updateReminderSchema = reminderSchema.partial();

export class PersonalReminderController {
  async list(req: Request, res: Response): Promise<Response> {
    const actor = req.user as AuthUser;
    const statusRaw = req.query.status ? String(req.query.status).toUpperCase() : undefined;
    const allowedStatuses = ['PENDING', 'COMPLETED', 'CANCELLED', 'MISSED', 'ALL'];
    const result = await personalReminderService.listReminders(actor, {
      status: allowedStatuses.includes(statusRaw || '')
        ? (statusRaw as 'PENDING' | 'COMPLETED' | 'CANCELLED' | 'MISSED' | 'ALL')
        : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
      fromDate: req.query.fromDate ? String(req.query.fromDate) : undefined,
      toDate: req.query.toDate ? String(req.query.toDate) : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 20
    });

    if (!result.success) {
      return res.status(result.statusCode || 500).json({
        success: false,
        message: result.message || 'Failed to load reminders'
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        reminders: result.reminders,
        pendingCount: result.pendingCount,
        pagination: result.pagination
      }
    });
  }

  async create(req: Request, res: Response): Promise<Response> {
    const actor = req.user as AuthUser;
    const parsed = reminderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message || 'Invalid reminder payload'
      });
    }

    const result = await personalReminderService.createReminder(actor, parsed.data);
    if (!result.success) {
      return res.status(result.statusCode || 500).json({
        success: false,
        message: result.message || 'Failed to create reminder'
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Personal reminder scheduled with 5-minute advance notification.',
      data: { reminder: result.reminder }
    });
  }

  async update(req: Request, res: Response): Promise<Response> {
    const actor = req.user as AuthUser;
    const parsed = updateReminderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message || 'Invalid reminder update payload'
      });
    }

    const result = await personalReminderService.updateReminder(req.params.id, actor, parsed.data);
    if (!result.success) {
      return res.status(result.statusCode || 500).json({
        success: false,
        message: result.message || 'Failed to update reminder'
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Reminder updated and notification jobs rescheduled.',
      data: { reminder: result.reminder }
    });
  }

  async complete(req: Request, res: Response): Promise<Response> {
    const actor = req.user as AuthUser;
    const result = await personalReminderService.completeReminder(req.params.id, actor);
    if (!result.success) {
      return res.status(result.statusCode || 500).json({
        success: false,
        message: result.message || 'Failed to complete reminder'
      });
    }
    return res.status(200).json({
      success: true,
      message: 'Reminder marked as completed.',
      data: { reminder: result.reminder }
    });
  }

  async cancel(req: Request, res: Response): Promise<Response> {
    const actor = req.user as AuthUser;
    const result = await personalReminderService.cancelReminder(req.params.id, actor);
    if (!result.success) {
      return res.status(result.statusCode || 500).json({
        success: false,
        message: result.message || 'Failed to cancel reminder'
      });
    }
    return res.status(200).json({
      success: true,
      message: 'Reminder cancelled.',
      data: { reminder: result.reminder }
    });
  }

  async remove(req: Request, res: Response): Promise<Response> {
    const actor = req.user as AuthUser;
    const result = await personalReminderService.deleteReminder(req.params.id, actor);
    if (!result.success) {
      return res.status(result.statusCode || 500).json({
        success: false,
        message: result.message || 'Failed to delete reminder'
      });
    }
    return res.status(200).json({
      success: true,
      message: result.message
    });
  }
}

export const personalReminderController = new PersonalReminderController();
