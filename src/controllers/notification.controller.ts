import { Request, Response } from 'express';
import { z } from 'zod';
import { isDatabaseError } from '../config/db.js';
import { NOTIFICATION_TYPES } from '../models/notification.model.js';
import { fcmDispatchService } from '../services/fcm-dispatch.service.js';
import { notificationService } from '../services/notification.service.js';
import { AuthUser } from '../types/auth.types.js';
import { NotificationEntityType, NotificationType } from '../types/notification.types.js';

const ENTITY_TYPES: readonly NotificationEntityType[] = [
  'ENQUIRY',
  'FOLLOW_UP_TASK',
  'BULK_IMPORT',
  'USER',
  'SYSTEM'
];

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  unreadOnly: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((v) => v === true || v === 'true'),
  type: z.enum(NOTIFICATION_TYPES as unknown as [NotificationType, ...NotificationType[]]).optional(),
  entityType: z
    .enum(ENTITY_TYPES as unknown as [NotificationEntityType, ...NotificationEntityType[]])
    .optional()
});

const registerDeviceSchema = z.object({
  token: z.string().trim().min(10, 'A valid FCM registration token is required.').max(4096),
  platform: z.enum(['web', 'android', 'ios']).default('web'),
  deviceId: z.string().trim().min(1).max(255).optional(),
  deviceName: z.string().trim().min(1).max(255).optional()
});

const unregisterDeviceSchema = z
  .object({
    token: z.string().trim().min(1).max(4096).optional(),
    deviceId: z.string().trim().min(1).max(255).optional()
  })
  .refine((val) => Boolean(val.token || val.deviceId), {
    message: 'Either token or deviceId is required to unregister a device.'
  });

const updatePreferencesSchema = z
  .object({
    pushEnabled: z.boolean().optional(),
    leadAssigned: z.boolean().optional(),
    leadReassigned: z.boolean().optional(),
    followUpReminder: z.boolean().optional(),
    taskReminder: z.boolean().optional(),
    taskOverdue: z.boolean().optional(),
    siteVisit: z.boolean().optional(),
    dealUpdates: z.boolean().optional(),
    slaEscalation: z.boolean().optional()
  })
  .refine((val) => Object.values(val).some((entry) => typeof entry === 'boolean'), {
    message: 'At least one boolean notification preference field is required.'
  });

function getErrorLabel(statusCode?: number): string {
  switch (statusCode) {
    case 400:
      return 'BadRequest';
    case 403:
      return 'Forbidden';
    case 404:
      return 'Not Found';
    case 503:
      return 'ServiceUnavailable';
    default:
      return 'NotificationError';
  }
}

export class NotificationController {
  /**
   * GET /api/v1/notifications
   * Retrieves paginated notifications for authenticated employee.
   */
  async list(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const parsed = listQuerySchema.safeParse({
        page: req.query.page,
        limit: req.query.limit,
        unreadOnly: req.query.unreadOnly,
        type: req.query.type ? String(req.query.type) : undefined,
        entityType: req.query.entityType ? String(req.query.entityType) : undefined
      });

      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: 'BadRequest',
          message: parsed.error.issues[0]?.message || 'Invalid notification query parameters.'
        });
      }

      const result = await notificationService.getNotifications(actor, parsed.data);

      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: getErrorLabel(result.statusCode),
          message: result.message || 'Failed to retrieve notifications'
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          notifications: result.notifications,
          unreadCount: result.unreadCount,
          pagination: result.pagination
        }
      });
    } catch (err: any) {
      if (isDatabaseError(err)) {
        return res.status(503).json({
          success: false,
          error: 'ServiceUnavailable',
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        });
      }
      console.error('[NotificationController] list error:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'An unexpected error occurred while retrieving notifications'
      });
    }
  }

  /**
   * GET /api/v1/notifications/unread-count
   * Retrieves unread count for fast badge indicator updates.
   */
  async getUnreadCount(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const result = await notificationService.getUnreadCount(actor);

      return res.status(200).json({
        success: true,
        data: {
          unreadCount: result.unreadCount
        }
      });
    } catch (err: any) {
      console.error('[NotificationController] getUnreadCount error:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to retrieve unread notification count'
      });
    }
  }

  /**
   * PATCH /api/v1/notifications/:id/read
   * Marks a single notification as read.
   */
  async markRead(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const { id } = req.params;

      const result = await notificationService.markAsRead(id, actor);

      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: result.statusCode === 403 ? 'Forbidden' : result.statusCode === 404 ? 'Not Found' : 'BadRequest',
          message: result.message || 'Failed to mark notification as read'
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Notification marked as read',
        data: {
          notification: result.notification
        }
      });
    } catch (err: any) {
      console.error('[NotificationController] markRead error:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to mark notification as read'
      });
    }
  }

  /**
   * PATCH /api/v1/notifications/read-all
   * Marks all unread notifications for authenticated user as read.
   */
  async markAllRead(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const result = await notificationService.markAllAsRead(actor);

      return res.status(200).json({
        success: true,
        message: 'All notifications marked as read',
        data: {
          markedCount: result.markedCount
        }
      });
    } catch (err: any) {
      console.error('[NotificationController] markAllRead error:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to mark all notifications as read'
      });
    }
  }

  /**
   * POST /api/v1/notifications/register-device
   * Registers or refreshes an FCM push token for the authenticated employee's device.
   */
  async registerDevice(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const parsed = registerDeviceSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: 'BadRequest',
          message: parsed.error.issues[0]?.message || 'Invalid device registration payload.'
        });
      }

      const result = await fcmDispatchService.registerDeviceToken(actor.id, {
        ...parsed.data,
        userAgent: req.get('user-agent') || null
      });

      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: getErrorLabel(result.statusCode),
          message: result.message
        });
      }

      return res.status(result.statusCode || 200).json({
        success: true,
        message: result.message,
        data: {
          device: result.device
        }
      });
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return res.status(503).json({
          success: false,
          error: 'ServiceUnavailable',
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        });
      }
      console.error('[NotificationController] registerDevice error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to register push device.'
      });
    }
  }

  /**
   * DELETE /api/v1/notifications/unregister-device
   * Deactivates an FCM push token strictly belonging to the authenticated employee.
   */
  async unregisterDevice(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const rawInput = {
        token: req.body?.token ?? req.query?.token,
        deviceId: req.body?.deviceId ?? req.query?.deviceId
      };
      const parsed = unregisterDeviceSchema.safeParse(rawInput);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: 'BadRequest',
          message: parsed.error.issues[0]?.message || 'Invalid device unregistration request.'
        });
      }

      const result = await fcmDispatchService.unregisterDeviceToken(actor.id, parsed.data);
      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: getErrorLabel(result.statusCode),
          message: result.message
        });
      }

      return res.status(200).json({
        success: true,
        message: result.message,
        data: {
          deactivatedCount: result.deactivatedCount
        }
      });
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return res.status(503).json({
          success: false,
          error: 'ServiceUnavailable',
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        });
      }
      console.error('[NotificationController] unregisterDevice error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to unregister push device.'
      });
    }
  }

  /**
   * GET /api/v1/notifications/preferences
   * Returns authenticated user's notification category and push preferences.
   */
  async getPreferences(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const result = await fcmDispatchService.getPreferences(actor.id);

      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: getErrorLabel(result.statusCode),
          message: result.message || 'Failed to load notification preferences.'
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          preferences: result.preferences
        }
      });
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return res.status(503).json({
          success: false,
          error: 'ServiceUnavailable',
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        });
      }
      console.error('[NotificationController] getPreferences error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to load notification preferences.'
      });
    }
  }

  /**
   * PATCH /api/v1/notifications/preferences
   * Updates authenticated user's notification category and push preferences.
   */
  async updatePreferences(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const parsed = updatePreferencesSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: 'BadRequest',
          message: parsed.error.issues[0]?.message || 'Invalid notification preference payload.'
        });
      }

      const result = await fcmDispatchService.updatePreferences(actor.id, parsed.data);
      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: getErrorLabel(result.statusCode),
          message: result.message || 'Failed to update notification preferences.'
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Notification preferences updated.',
        data: {
          preferences: result.preferences
        }
      });
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return res.status(503).json({
          success: false,
          error: 'ServiceUnavailable',
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        });
      }
      console.error('[NotificationController] updatePreferences error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to update notification preferences.'
      });
    }
  }
}

export const notificationController = new NotificationController();
