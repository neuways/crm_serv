import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { isDatabaseError } from '../config/db.js';
import { extractRefererOrigin } from '../middlewares/auth.middleware.js';
import { DeviceToken } from '../models/device-token.model.js';
import { NOTIFICATION_TYPES, Notification } from '../models/notification.model.js';
import { fcmDispatchService } from '../services/fcm-dispatch.service.js';
import { notificationService } from '../services/notification.service.js';
import { notificationJobService } from '../services/notification-job.service.js';
import { notificationSchedulerService } from '../services/notification-scheduler.service.js';
import { getFirebaseHealthStatus } from '../config/firebase.js';
import { AuthUser } from '../types/auth.types.js';
import { NotificationEntityType, NotificationType } from '../types/notification.types.js';

const ENTITY_TYPES: readonly NotificationEntityType[] = [
  'ENQUIRY',
  'FOLLOW_UP_TASK',
  'PERSONAL_REMINDER',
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
  deviceName: z.string().trim().min(1).max(255).optional(),
  browser: z.string().trim().min(1).max(120).optional(),
  origin: z.string().trim().min(1).max(255).optional()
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
    dueTimeReminder: z.boolean().optional(),
    callbackReminder: z.boolean().optional(),
    taskReminder: z.boolean().optional(),
    taskOverdue: z.boolean().optional(),
    siteVisit: z.boolean().optional(),
    personalReminder: z.boolean().optional(),
    dealUpdates: z.boolean().optional(),
    slaEscalation: z.boolean().optional(),
    defaultReminderOffsetMinutes: z.coerce
      .number()
      .refine((v) => [0, 5, 10, 15, 30, 60, 1440].includes(v), {
        message: 'defaultReminderOffsetMinutes must be 0, 5, 10, 15, 30, 60, or 1440'
      })
      .optional()
  })
  .refine(
    (val) =>
      Object.values(val).some(
        (entry) => typeof entry === 'boolean' || typeof entry === 'number'
      ),
    {
      message: 'At least one valid notification preference field is required.'
    }
  );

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

      const requestOrigin =
        parsed.data.origin ||
        req.get('origin') ||
        extractRefererOrigin(req.get('referer')) ||
        null;
      const result = await fcmDispatchService.registerDeviceToken(actor.id, {
        ...parsed.data,
        origin: requestOrigin,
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

  /**
   * GET /api/v1/notifications/devices
   * Returns safe summaries of active/inactive push devices for the authenticated user (no raw tokens).
   */
  async listDevices(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const result = await fcmDispatchService.getUserDevices(actor.id);
      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: getErrorLabel(result.statusCode),
          message: result.message || 'Failed to retrieve registered devices.'
        });
      }
      return res.status(200).json({
        success: true,
        data: {
          devices: result.devices,
          firebaseConfigured: getFirebaseHealthStatus().messagingReady
        }
      });
    } catch (err: unknown) {
      console.error('[NotificationController] listDevices error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to retrieve registered devices.'
      });
    }
  }

  /**
   * PATCH /api/v1/notifications/:id/clicked
   * Records click-through engagement timestamp strictly for the notification recipient.
   */
  async markClicked(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const result = await notificationService.markAsClicked(req.params.id, actor);
      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: getErrorLabel(result.statusCode),
          message: result.message || 'Failed to record notification click.'
        });
      }
      return res.status(200).json({
        success: true,
        data: {
          notification: result.notification
        }
      });
    } catch (err: unknown) {
      console.error('[NotificationController] markClicked error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to record notification click.'
      });
    }
  }

  /**
   * POST /api/v1/notifications/:id/ack
   * Records genuine client/service-worker delivery or display-request acknowledgement without marking read.
   */
  async acknowledgeDelivery(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const rawStage = String(req.body?.deliveryStage || 'DEVICE_RECEIVED').toUpperCase();
      const stage: 'DEVICE_RECEIVED' | 'DISPLAY_REQUESTED' =
        rawStage === 'DISPLAY_REQUESTED' ? 'DISPLAY_REQUESTED' : 'DEVICE_RECEIVED';

      const result = await notificationService.acknowledgeDelivery(req.params.id, actor, stage, {
        deviceId: typeof req.body?.deviceId === 'string' ? req.body.deviceId : null,
        platform: typeof req.body?.platform === 'string' ? req.body.platform : null,
        origin: req.get('origin') || extractRefererOrigin(req.get('referer')) || null
      });
      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: getErrorLabel(result.statusCode),
          message: result.message || 'Failed to record notification acknowledgement.'
        });
      }
      return res.status(200).json({
        success: true,
        data: { notification: result.notification }
      });
    } catch (err: unknown) {
      console.error('[NotificationController] acknowledgeDelivery error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to record notification acknowledgement.'
      });
    }
  }

  /**
   * POST /api/v1/notifications/test-push
   * Sends a real push notification strictly to the authenticated user's own active devices.
   */
  async sendTestPush(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const firebaseHealth = getFirebaseHealthStatus();
      if (!firebaseHealth.messagingReady) {
        return res.status(503).json({
          success: false,
          error: 'ServiceUnavailable',
          message:
            firebaseHealth.configError ||
            'Firebase Cloud Messaging is not configured cleanly on the server.'
        });
      }

      const requestedDeviceId =
        typeof req.body?.deviceId === 'string' && req.body.deviceId.trim()
          ? req.body.deviceId.trim()
          : undefined;
      const deviceSummary = await fcmDispatchService.getUserDevices(actor.id);
      const activeDevices = deviceSummary.devices.filter((d) => d.isActive);
      const activeCount = activeDevices.length;
      if (activeCount === 0) {
        return res.status(400).json({
          success: false,
          error: 'BadRequest',
          message: 'No active push device is registered for your account on this browser/device.'
        });
      }

      let matchedDevice: (typeof activeDevices)[number] | undefined;
      if (requestedDeviceId) {
        matchedDevice = activeDevices.find(
          (d) => d.deviceId === requestedDeviceId || d.id === requestedDeviceId
        );
        if (!matchedDevice) {
          const existingForeignOrInactive = await DeviceToken.findOne({
            $or: [
              { deviceId: requestedDeviceId },
              ...(Types.ObjectId.isValid(requestedDeviceId)
                ? [{ _id: new Types.ObjectId(requestedDeviceId) }]
                : [])
            ]
          })
            .select('userId isActive')
            .lean();

          if (
            existingForeignOrInactive &&
            existingForeignOrInactive.userId?.toString() !== actor.id
          ) {
            return res.status(403).json({
              success: false,
              error: 'Forbidden',
              message: 'Access denied: You can only send a test push to your own active registered device.'
            });
          }

          return res.status(400).json({
            success: false,
            error: 'BadRequest',
            message:
              'This device is not actively registered for push notifications yet. Tap Retry Registration first.'
          });
        }
      }

      const notif = await notificationService.createNotification({
        recipient: actor.id,
        sender: actor.id,
        senderName: actor.name || 'System',
        type: 'TEST_NOTIFICATION',
        title: 'Neuways CRM Test Push',
        message: 'Push notifications are connected and working cleanly on your device.',
        entityType: 'SYSTEM',
        priority: 'HIGH',
        link: '/notifications',
        scheduledAt: new Date(),
        skipAutoEnqueue: true,
        metadata: {
          isTestPush: true,
          requestedBy: actor.id,
          targetDeviceId: matchedDevice?.deviceId || undefined,
          targetDeviceRecordId: matchedDevice?.id || undefined,
          triggeredAt: new Date().toISOString()
        }
      });

      if (!notif) {
        return res.status(500).json({
          success: false,
          error: 'NotificationError',
          message: 'Failed to create test notification record.'
        });
      }

      const deliveryStatus = await fcmDispatchService.dispatchNotificationById(
        notif._id.toString()
      );
      const updatedNotif = await Notification.findById(notif._id)
        .select('deliveryStage deviceResults lastDeliveryError')
        .lean()
        .catch(() => null);
      const safeDeviceResults = Array.isArray((updatedNotif as any)?.deviceResults)
        ? ((updatedNotif as any).deviceResults as Array<Record<string, unknown>>).map((r) => ({
            platform: r.platform ?? null,
            tokenSuffix: r.tokenSuffix ?? null,
            accepted: Boolean(r.accepted),
            errorCode: r.errorCode ?? null
          }))
        : [];

      return res.status(200).json({
        success: deliveryStatus === 'SENT' || deliveryStatus === 'PARTIAL',
        message:
          deliveryStatus === 'SENT'
            ? matchedDevice
              ? 'Test push accepted by FCM for this device.'
              : 'Test push notification dispatched to your registered device(s).'
            : deliveryStatus === 'PARTIAL'
              ? 'Test push partially delivered to some active devices.'
              : `Test notification logged (${deliveryStatus}). Check device registration or browser permission.`,
        data: {
          notificationId: notif._id.toString(),
          deliveryStatus,
          deliveryStage: (updatedNotif as any)?.deliveryStage || (deliveryStatus === 'SENT' ? 'FCM_ACCEPTED' : deliveryStatus),
          activeDevicesCount: matchedDevice ? 1 : activeCount,
          targetedCurrentDevice: Boolean(matchedDevice),
          deviceResults: safeDeviceResults
        }
      });
    } catch (err: unknown) {
      console.error('[NotificationController] sendTestPush error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to dispatch test push notification.'
      });
    }
  }

  /**
   * POST /api/v1/notifications/test-reminder
   * Schedules a durable ScheduledNotificationJob 60 seconds from now to verify the background scheduler end-to-end.
   */
  async scheduleTestReminder(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      const job = await notificationJobService.scheduleOneMinuteTestReminder(actor.id);
      if (!job) {
        return res.status(503).json({
          success: false,
          error: 'ServiceUnavailable',
          message: 'Could not schedule 1-minute test reminder job.'
        });
      }
      return res.status(201).json({
        success: true,
        message: '1-minute durable test reminder scheduled cleanly.',
        data: {
          jobId: job._id.toString(),
          scheduledAt: job.scheduledAt
        }
      });
    } catch (err: unknown) {
      console.error('[NotificationController] scheduleTestReminder error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to schedule 1-minute test reminder.'
      });
    }
  }

  /**
   * GET /api/v1/notifications/diagnostics
   * Admin-only scheduler heartbeat, queue backlog, and Firebase health telemetry.
   */
  async getDiagnostics(req: Request, res: Response): Promise<Response> {
    try {
      const actor = req.user as AuthUser;
      if (actor.role !== 'ADMIN') {
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Admin privileges required for push scheduler diagnostics.'
        });
      }

      const diagnostics = await notificationSchedulerService.getDiagnostics();
      return res.status(200).json({
        success: true,
        data: diagnostics
      });
    } catch (err: unknown) {
      console.error('[NotificationController] getDiagnostics error:', err);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to retrieve notification diagnostics.'
      });
    }
  }
}

export const notificationController = new NotificationController();
