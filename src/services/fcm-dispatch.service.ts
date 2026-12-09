import mongoose, { Types } from 'mongoose';
import { MulticastMessage } from 'firebase-admin/messaging';
import {
  getFirebaseMessagingAdapter,
  isFirebasePushConfigured
} from '../config/firebase.js';
import { isDatabaseError, sanitizeErrorMessage } from '../config/db.js';
import {
  DeviceToken,
  DevicePlatform,
  IDeviceToken
} from '../models/device-token.model.js';
import {
  INotificationPreference,
  NotificationPreference,
  NotificationPreferenceKey
} from '../models/notification-preference.model.js';
import { INotification, Notification } from '../models/notification.model.js';
import { User } from '../models/user.model.js';
import {
  NotificationDeliveryStatus,
  NotificationPreferenceData,
  NotificationPriority,
  NotificationType,
  RegisterDeviceInput,
  RegisterDeviceResult,
  UnregisterDeviceInput,
  UpdateNotificationPreferenceInput
} from '../types/notification.types.js';

const FCM_MULTICAST_BATCH_SIZE = 500;
const MAX_CONCURRENT_DISPATCH_JOBS = 10;
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [2_000, 6_000, 18_000];
const MAX_PUSH_TITLE_LEN = 120;
const MAX_PUSH_BODY_LEN = 240;

const PERMANENT_TOKEN_ERROR_CODES = new Set<string>([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-recipient',
  'messaging/mismatched-credential',
  'messaging/invalid-package-name'
]);

const QUOTA_ERROR_CODES = new Set<string>([
  'messaging/quota-exceeded',
  'messaging/message-rate-exceeded',
  'messaging/device-message-rate-exceeded',
  'messaging/too-many-topics'
]);

const TRANSIENT_ERROR_CODES = new Set<string>([
  'messaging/internal-error',
  'messaging/server-unavailable',
  'messaging/unavailable',
  'messaging/unknown-error'
]);

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferenceData = {
  pushEnabled: true,
  leadAssigned: true,
  leadReassigned: true,
  followUpReminder: true,
  taskReminder: true,
  taskOverdue: true,
  siteVisit: true,
  dealUpdates: true,
  slaEscalation: true
};

const sanitizeTextForPush = (raw: string, maxLen: number): string => {
  const withoutControls = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  // Redact phone numbers, email addresses, and currency values so customer PII never appears on lock screens
  const redacted = withoutControls
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[protected]')
    .replace(/(?:\+?\d[\d\s\-()]{6,}\d)/g, '[protected]')
    .replace(/[₹$€£]\s?[\d,]+(?:\.\d+)?(?:\s*(?:lakhs?|cr|crores?|k|m))?/gi, '[amount]');
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 3)}...` : redacted;
};

const getSafePushCopy = (notification: {
  type: NotificationType;
  title: string;
  message: string;
}): { title: string; body: string } => {
  switch (notification.type) {
    case 'NEW_LEAD_ASSIGNED':
    case 'LEAD_ASSIGNED':
      return {
        title: 'New Lead Assigned',
        body: 'You have a new lead assignment in Neuways CRM. Tap to view workflow.'
      };
    case 'LEAD_REASSIGNED':
      return {
        title: 'Lead Reassigned',
        body: 'A lead assignment has been updated for your queue. Tap to open.'
      };
    case 'RETURNING_CUSTOMER_RE_ENQUIRY':
    case 'DUPLICATE_ENQUIRY':
      return {
        title: 'Returning Lead Alert',
        body: 'A returning customer enquiry update requires review in Neuways CRM.'
      };
    case 'NEW_FOLLOW_UP':
    case 'FOLLOW_UP_REMINDER':
      return {
        title: 'Follow-up Reminder',
        body: 'A scheduled customer follow-up requires your attention in Neuways CRM.'
      };
    case 'FOLLOW_UP_OVERDUE':
      return {
        title: 'Overdue Follow-up Alert',
        body: 'A scheduled follow-up is overdue. Open Neuways CRM to take action.'
      };
    case 'TASK_ASSIGNED':
    case 'TASK_DEADLINE_APPROACHING':
      return {
        title: 'Task Reminder',
        body: 'You have an upcoming follow-up task due soon in Neuways CRM.'
      };
    case 'TASK_OVERDUE':
      return {
        title: 'Task Overdue',
        body: 'A follow-up task has passed its scheduled deadline. Tap to update.'
      };
    case 'TASK_COMPLETED':
      return {
        title: 'Task Completed',
        body: 'A CRM follow-up task was marked completed.'
      };
    case 'SITE_VISIT_REQUESTED':
    case 'SITE_VISIT_APPROVAL_REQUIRED':
    case 'SITE_VISIT_CONFIRMED':
    case 'SITE_VISIT_SCHEDULED':
    case 'SITE_VISIT_CANCELLED':
    case 'SITE_VISIT_COMPLETED':
    case 'MEETING_SCHEDULED':
    case 'MEETING_CANCELLED':
      return {
        title: sanitizeTextForPush(notification.title || 'Schedule Update', MAX_PUSH_TITLE_LEN),
        body: 'A meeting or site visit schedule was updated in Neuways CRM. Tap to view.'
      };
    case 'DEAL_COMPLETED':
    case 'DEAL_LOST':
    case 'WORKFLOW_UPDATE':
      return {
        title: sanitizeTextForPush(notification.title || 'Deal & Workflow Update', MAX_PUSH_TITLE_LEN),
        body: 'Lead workflow progress was updated in Neuways CRM. Tap to open details.'
      };
    case 'SLA_BREACH':
    case 'MANAGER_ESCALATION':
    case 'SYSTEM_ALERT':
      return {
        title: sanitizeTextForPush(notification.title || 'Escalation Alert', MAX_PUSH_TITLE_LEN),
        body: 'High-priority CRM escalation requires supervisor attention.'
      };
    default:
      return {
        title: sanitizeTextForPush(notification.title || 'Neuways CRM', MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(notification.message || 'You have a new update in Neuways CRM.', MAX_PUSH_BODY_LEN)
      };
  }
};

export const mapNotificationTypeToPreferenceKey = (
  type: NotificationType
): NotificationPreferenceKey => {
  switch (type) {
    case 'NEW_LEAD_ASSIGNED':
    case 'LEAD_ASSIGNED':
    case 'RETURNING_CUSTOMER_RE_ENQUIRY':
      return 'leadAssigned';
    case 'LEAD_REASSIGNED':
      return 'leadReassigned';
    case 'NEW_FOLLOW_UP':
    case 'FOLLOW_UP_REMINDER':
      return 'followUpReminder';
    case 'TASK_ASSIGNED':
    case 'TASK_DEADLINE_APPROACHING':
    case 'TASK_COMPLETED':
      return 'taskReminder';
    case 'TASK_OVERDUE':
    case 'FOLLOW_UP_OVERDUE':
      return 'taskOverdue';
    case 'MEETING_SCHEDULED':
    case 'MEETING_CANCELLED':
    case 'SITE_VISIT_SCHEDULED':
    case 'SITE_VISIT_CANCELLED':
    case 'SITE_VISIT_REQUESTED':
    case 'SITE_VISIT_APPROVAL_REQUIRED':
    case 'SITE_VISIT_CONFIRMED':
    case 'SITE_VISIT_COMPLETED':
      return 'siteVisit';
    case 'WORKFLOW_UPDATE':
    case 'DEAL_COMPLETED':
    case 'DEAL_LOST':
      return 'dealUpdates';
    case 'SLA_BREACH':
    case 'MANAGER_ESCALATION':
    case 'SYSTEM_ALERT':
    case 'DUPLICATE_ENQUIRY':
    case 'NEW_ACTIVITY':
    default:
      return 'slaEscalation';
  }
};

const isDeviceModelAvailable = (): boolean => {
  return (
    (mongoose.connection.readyState === 1 && Boolean((mongoose.connection as { db?: unknown }).db)) ||
    Boolean((DeviceToken as unknown as { _isMocked?: boolean })._isMocked)
  );
};

const isPreferenceModelAvailable = (): boolean => {
  return (
    (mongoose.connection.readyState === 1 && Boolean((mongoose.connection as { db?: unknown }).db)) ||
    Boolean((NotificationPreference as unknown as { _isMocked?: boolean })._isMocked)
  );
};

interface DispatchTask {
  notificationId: string;
  attempt: number;
  targetTokens?: string[];
}

export interface FcmMetricsSnapshot {
  enqueued: number;
  sentBatches: number;
  deliveredTokens: number;
  invalidTokensDeactivated: number;
  transientFailures: number;
  quotaExceededEvents: number;
  retriesScheduled: number;
}

export class FcmDispatchService {
  private activeCount = 0;
  private queue: DispatchTask[] = [];
  private activeDrainWaiters: Array<() => void> = [];
  private pendingRetryTimers = new Set<ReturnType<typeof setTimeout>>();

  private metrics: FcmMetricsSnapshot = {
    enqueued: 0,
    sentBatches: 0,
    deliveredTokens: 0,
    invalidTokensDeactivated: 0,
    transientFailures: 0,
    quotaExceededEvents: 0,
    retriesScheduled: 0
  };

  getMetrics(): FcmMetricsSnapshot {
    return { ...this.metrics };
  }

  /**
   * Registers or updates an FCM device token for the authenticated user,
   * claiming token ownership and deactivating rotated tokens on the same deviceId.
   */
  async registerDeviceToken(
    userId: string,
    input: RegisterDeviceInput
  ): Promise<RegisterDeviceResult> {
    if (!userId || !Types.ObjectId.isValid(userId)) {
      return { success: false, statusCode: 400, message: 'Invalid authenticated user ID.' };
    }

    const token = typeof input.token === 'string' ? input.token.trim() : '';
    if (!token || token.length < 10) {
      return { success: false, statusCode: 400, message: 'A valid FCM token is required.' };
    }

    if (!isDeviceModelAvailable()) {
      return {
        success: false,
        statusCode: 503,
        message: 'Database service is temporarily unavailable. Please retry shortly.'
      };
    }

    const userObjId = new Types.ObjectId(userId);
    const platform: DevicePlatform = input.platform;
    const deviceId = input.deviceId?.trim() || null;
    const deviceName = input.deviceName?.trim() || null;
    const userAgent = input.userAgent?.trim().slice(0, 300) || null;
    const now = new Date();

    try {
      // Deactivate any previous rotated token belonging to the same user + deviceId + platform
      if (deviceId) {
        await DeviceToken.updateMany(
          {
            userId: userObjId,
            platform,
            deviceId,
            token: { $ne: token },
            isActive: true
          },
          {
            $set: {
              isActive: false,
              invalidatedAt: now,
              invalidationReason: 'TOKEN_ROTATED'
            }
          }
        );
      }

      const saved = (await DeviceToken.findOneAndUpdate(
        { token },
        {
          $set: {
            userId: userObjId,
            token,
            platform,
            deviceId,
            deviceName,
            userAgent,
            isActive: true,
            lastSeenAt: now,
            invalidatedAt: null,
            invalidationReason: null
          }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )) as IDeviceToken | null;

      return {
        success: true,
        statusCode: 200,
        message: 'Device registered for push notifications.',
        device: saved
          ? {
              id: saved._id ? saved._id.toString() : token,
              platform: saved.platform,
              deviceId: saved.deviceId ?? null,
              deviceName: saved.deviceName ?? null,
              isActive: saved.isActive,
              lastSeenAt: saved.lastSeenAt
            }
          : undefined
      };
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return {
          success: false,
          statusCode: 503,
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        };
      }
      console.error('[FcmDispatch] registerDeviceToken error:', sanitizeErrorMessage(err));
      return { success: false, statusCode: 500, message: 'Failed to register device token.' };
    }
  }

  /**
   * Unregisters device token(s) strictly owned by the authenticated user.
   */
  async unregisterDeviceToken(
    userId: string,
    input: UnregisterDeviceInput
  ): Promise<{ success: boolean; statusCode: number; message: string; deactivatedCount: number }> {
    if (!userId || !Types.ObjectId.isValid(userId)) {
      return { success: false, statusCode: 400, message: 'Invalid user ID.', deactivatedCount: 0 };
    }

    const token = typeof input.token === 'string' ? input.token.trim() : '';
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';

    if (!token && !deviceId) {
      return {
        success: false,
        statusCode: 400,
        message: 'Either token or deviceId is required to unregister a device.',
        deactivatedCount: 0
      };
    }

    if (!isDeviceModelAvailable()) {
      return {
        success: false,
        statusCode: 503,
        message: 'Database service is temporarily unavailable. Please retry shortly.',
        deactivatedCount: 0
      };
    }

    try {
      const filter: Record<string, unknown> = {
        userId: new Types.ObjectId(userId),
        isActive: true
      };
      if (token && deviceId) {
        filter.$or = [{ token }, { deviceId }];
      } else if (token) {
        filter.token = token;
      } else {
        filter.deviceId = deviceId;
      }

      const result = await DeviceToken.updateMany(filter, {
        $set: {
          isActive: false,
          invalidatedAt: new Date(),
          invalidationReason: 'USER_UNREGISTERED'
        }
      });

      return {
        success: true,
        statusCode: 200,
        message: 'Device unregistered from push notifications.',
        deactivatedCount: result.modifiedCount || 0
      };
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return {
          success: false,
          statusCode: 503,
          message: 'Database service is temporarily unavailable. Please retry shortly.',
          deactivatedCount: 0
        };
      }
      console.error('[FcmDispatch] unregisterDeviceToken error:', sanitizeErrorMessage(err));
      return {
        success: false,
        statusCode: 500,
        message: 'Failed to unregister device token.',
        deactivatedCount: 0
      };
    }
  }

  /**
   * Deactivates all device tokens belonging to a user (e.g. employee deactivation).
   */
  async deactivateAllUserTokens(
    userId: string,
    reason = 'USER_DEACTIVATED'
  ): Promise<number> {
    if (!userId || !Types.ObjectId.isValid(userId) || !isDeviceModelAvailable()) {
      return 0;
    }

    try {
      const res = await DeviceToken.updateMany(
        { userId: new Types.ObjectId(userId), isActive: true },
        {
          $set: {
            isActive: false,
            invalidatedAt: new Date(),
            invalidationReason: reason
          }
        }
      );
      return res.modifiedCount || 0;
    } catch (err: unknown) {
      console.warn('[FcmDispatch] deactivateAllUserTokens warning:', sanitizeErrorMessage(err));
      return 0;
    }
  }

  /**
   * Retrieves push/category preferences for the authenticated user.
   */
  async getPreferences(
    userId: string
  ): Promise<{ success: boolean; statusCode: number; preferences?: NotificationPreferenceData; message?: string }> {
    if (!userId || !Types.ObjectId.isValid(userId)) {
      return { success: false, statusCode: 400, message: 'Invalid user ID.' };
    }

    if (!isPreferenceModelAvailable()) {
      return {
        success: false,
        statusCode: 503,
        message: 'Database service is temporarily unavailable. Please retry shortly.'
      };
    }

    try {
      const doc = (await NotificationPreference.findOne({
        userId: new Types.ObjectId(userId)
      })) as INotificationPreference | null;

      return {
        success: true,
        statusCode: 200,
        preferences: doc
          ? {
              pushEnabled: doc.pushEnabled,
              leadAssigned: doc.leadAssigned,
              leadReassigned: doc.leadReassigned,
              followUpReminder: doc.followUpReminder,
              taskReminder: doc.taskReminder,
              taskOverdue: doc.taskOverdue,
              siteVisit: doc.siteVisit,
              dealUpdates: doc.dealUpdates,
              slaEscalation: doc.slaEscalation,
              updatedAt: doc.updatedAt
            }
          : { ...DEFAULT_NOTIFICATION_PREFERENCES }
      };
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return {
          success: false,
          statusCode: 503,
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        };
      }
      console.error('[FcmDispatch] getPreferences error:', sanitizeErrorMessage(err));
      return { success: false, statusCode: 500, message: 'Failed to retrieve notification preferences.' };
    }
  }

  /**
   * Updates notification delivery preferences strictly for the authenticated user.
   */
  async updatePreferences(
    userId: string,
    updates: UpdateNotificationPreferenceInput
  ): Promise<{ success: boolean; statusCode: number; preferences?: NotificationPreferenceData; message?: string }> {
    if (!userId || !Types.ObjectId.isValid(userId)) {
      return { success: false, statusCode: 400, message: 'Invalid user ID.' };
    }

    if (!isPreferenceModelAvailable()) {
      return {
        success: false,
        statusCode: 503,
        message: 'Database service is temporarily unavailable. Please retry shortly.'
      };
    }

    const sanitizedSet: Record<string, boolean> = {};
    const allowedKeys: Array<keyof UpdateNotificationPreferenceInput> = [
      'pushEnabled',
      'leadAssigned',
      'leadReassigned',
      'followUpReminder',
      'taskReminder',
      'taskOverdue',
      'siteVisit',
      'dealUpdates',
      'slaEscalation'
    ];
    for (const key of allowedKeys) {
      const val = updates[key];
      if (typeof val === 'boolean') {
        sanitizedSet[key] = val;
      }
    }

    if (Object.keys(sanitizedSet).length === 0) {
      return {
        success: false,
        statusCode: 400,
        message: 'At least one boolean notification preference field is required.'
      };
    }

    try {
      const updated = (await NotificationPreference.findOneAndUpdate(
        { userId: new Types.ObjectId(userId) },
        {
          $set: sanitizedSet,
          $setOnInsert: { userId: new Types.ObjectId(userId) }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )) as INotificationPreference;

      return {
        success: true,
        statusCode: 200,
        preferences: {
          pushEnabled: updated.pushEnabled,
          leadAssigned: updated.leadAssigned,
          leadReassigned: updated.leadReassigned,
          followUpReminder: updated.followUpReminder,
          taskReminder: updated.taskReminder,
          taskOverdue: updated.taskOverdue,
          siteVisit: updated.siteVisit,
          dealUpdates: updated.dealUpdates,
          slaEscalation: updated.slaEscalation,
          updatedAt: updated.updatedAt
        }
      };
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return {
          success: false,
          statusCode: 503,
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        };
      }
      console.error('[FcmDispatch] updatePreferences error:', sanitizeErrorMessage(err));
      return { success: false, statusCode: 500, message: 'Failed to update notification preferences.' };
    }
  }

  /**
   * Enqueues asynchronous non-blocking FCM delivery for a persisted notification record.
   */
  enqueueNotification(notification: INotification | { _id?: unknown }): void {
    const idStr = notification?._id ? String(notification._id) : '';
    if (!idStr || !Types.ObjectId.isValid(idStr)) {
      return;
    }

    if (!isDeviceModelAvailable()) {
      return;
    }

    this.metrics.enqueued += 1;
    this.queue.push({ notificationId: idStr, attempt: 1 });
    queueMicrotask(() => {
      this.pumpQueue();
    });
  }

  /**
   * Waits until all queued dispatch tasks currently in-flight settle (useful for graceful shutdown & tests).
   */
  async waitForIdle(): Promise<void> {
    if (this.activeCount === 0 && this.queue.length === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.activeDrainWaiters.push(resolve);
    });
  }

  clearPendingTimers(): void {
    for (const timer of this.pendingRetryTimers) {
      clearTimeout(timer);
    }
    this.pendingRetryTimers.clear();
  }

  private pumpQueue(): void {
    while (this.activeCount < MAX_CONCURRENT_DISPATCH_JOBS && this.queue.length > 0) {
      const task = this.queue.shift();
      if (!task) break;
      this.activeCount += 1;
      void this.dispatchNotificationTask(task)
        .catch((err) => {
          console.error('[FcmDispatch] Worker error:', sanitizeErrorMessage(err));
        })
        .finally(() => {
          this.activeCount = Math.max(0, this.activeCount - 1);
          if (this.queue.length > 0) {
            this.pumpQueue();
          } else if (this.activeCount === 0 && this.activeDrainWaiters.length > 0) {
            const waiters = this.activeDrainWaiters.splice(0, this.activeDrainWaiters.length);
            for (const w of waiters) w();
          }
        });
    }
  }

  /**
   * Executes push delivery for one persisted Notification, respecting employee active state,
   * preferences, PII sanitization, 500-token batching, invalid token cleanup, and retries.
   */
  async dispatchNotificationById(
    notificationId: string,
    options?: { attempt?: number; targetTokens?: string[] }
  ): Promise<NotificationDeliveryStatus> {
    return this.dispatchNotificationTask({
      notificationId,
      attempt: options?.attempt ?? 1,
      targetTokens: options?.targetTokens
    });
  }

  private async updateDeliveryRecord(
    notificationId: string,
    status: NotificationDeliveryStatus,
    attempts: number,
    options?: {
      lastError?: string | null;
      nextRetryAt?: Date | null;
      messageIds?: string[];
    }
  ): Promise<void> {
    try {
      const setPayload: Record<string, unknown> = {
        deliveryStatus: status,
        deliveryAttempts: attempts,
        nextRetryAt: options?.nextRetryAt ?? null,
        lastDeliveryError: options?.lastError ?? null
      };

      const updateQuery: Record<string, unknown> = { $set: setPayload };
      if (options?.messageIds && options.messageIds.length > 0) {
        updateQuery.$addToSet = { fcmMessageIds: { $each: options.messageIds } };
      }

      await Notification.updateOne({ _id: new Types.ObjectId(notificationId) }, updateQuery);
    } catch (err: unknown) {
      console.warn('[FcmDispatch] Failed updating delivery state:', sanitizeErrorMessage(err));
    }
  }

  private async dispatchNotificationTask(task: DispatchTask): Promise<NotificationDeliveryStatus> {
    const { notificationId, attempt, targetTokens } = task;
    const notif = (await Notification.findById(notificationId)) as INotification | null;
    if (!notif) {
      return 'FAILED';
    }

    const recipientIdStr = notif.recipient?.toString() || notif.userId?.toString() || '';
    if (!recipientIdStr || !Types.ObjectId.isValid(recipientIdStr)) {
      await this.updateDeliveryRecord(notificationId, 'FAILED', attempt, {
        lastError: 'Invalid recipient userId'
      });
      return 'FAILED';
    }

    // 1. Verify employee account is still active before pushing
    const recipientUser = await User.findById(recipientIdStr).select('_id isActive role');
    if (!recipientUser || recipientUser.isActive === false) {
      await this.deactivateAllUserTokens(recipientIdStr, 'USER_DEACTIVATED');
      await this.updateDeliveryRecord(notificationId, 'SKIPPED_PREF', attempt, {
        lastError: 'Recipient account inactive or missing'
      });
      return 'SKIPPED_PREF';
    }

    // 2. Enforce user notification preference settings
    if (isPreferenceModelAvailable()) {
      const prefDoc = (await NotificationPreference.findOne({
        userId: new Types.ObjectId(recipientIdStr)
      })) as INotificationPreference | null;

      if (prefDoc) {
        if (!prefDoc.pushEnabled) {
          await this.updateDeliveryRecord(notificationId, 'SKIPPED_PREF', attempt);
          return 'SKIPPED_PREF';
        }
        const categoryKey = mapNotificationTypeToPreferenceKey(notif.type);
        if (prefDoc[categoryKey] === false) {
          await this.updateDeliveryRecord(notificationId, 'SKIPPED_PREF', attempt);
          return 'SKIPPED_PREF';
        }
      }
    }

    // 3. Query active registered device tokens for this user
    if (!isDeviceModelAvailable()) {
      await this.updateDeliveryRecord(notificationId, 'UNCONFIGURED', attempt);
      return 'UNCONFIGURED';
    }

    const tokenFilter: Record<string, unknown> = {
      userId: new Types.ObjectId(recipientIdStr),
      isActive: true
    };
    if (targetTokens && targetTokens.length > 0) {
      tokenFilter.token = { $in: targetTokens };
    }

    const tokenRows = (await DeviceToken.find(tokenFilter).select('token platform')) as Array<{
      token: string;
      platform: DevicePlatform;
    }>;

    const uniqueTokens = Array.from(
      new Set((tokenRows || []).map((row) => row.token).filter(Boolean))
    );

    if (uniqueTokens.length === 0) {
      await this.updateDeliveryRecord(notificationId, 'NO_ACTIVE_TOKENS', attempt);
      return 'NO_ACTIVE_TOKENS';
    }

    const messaging = getFirebaseMessagingAdapter();
    if (!messaging) {
      await this.updateDeliveryRecord(notificationId, 'UNCONFIGURED', attempt, {
        lastError: 'Firebase Admin SDK credentials not configured'
      });
      return 'UNCONFIGURED';
    }

    // 4. Construct PII-safe push payload (< 4KB)
    const priority: NotificationPriority = notif.priority || 'NORMAL';
    const isUrgentOrHigh = priority === 'HIGH' || priority === 'URGENT';
    const pushCopy = getSafePushCopy({
      type: notif.type,
      title: notif.title,
      message: notif.message || notif.body || ''
    });

    const entityIdStr = notif.entityId?.toString() || notif.relatedEnquiryId?.toString() || '';
    const linkPath = notif.link || '/notifications';
    const notifIdStr = notif._id ? notif._id.toString() : notificationId;
    const notificationTag = `${notif.type}_${entityIdStr || notifIdStr}`;
    const timestampIso = new Date().toISOString();

    const stringDataPayload: Record<string, string> = {
      notificationId: notifIdStr,
      type: String(notif.type),
      entityType: String(notif.entityType || (entityIdStr ? 'ENQUIRY' : 'SYSTEM')),
      entityId: entityIdStr,
      link: linkPath,
      priority,
      title: pushCopy.title,
      body: pushCopy.body,
      icon: '/pwa-192x192.png',
      badge: '/notification-badge.png',
      tag: notificationTag,
      timestamp: timestampIso
    };

    const permanentBadTokens: string[] = [];
    const transientFailedTokens: string[] = [];
    const deliveredMessageIds: string[] = [];
    let successCount = 0;
    let lastErrorMessage: string | null = null;
    let sawQuotaError = false;

    // 5. Controlled multicast in batches of max 500 tokens
    for (let i = 0; i < uniqueTokens.length; i += FCM_MULTICAST_BATCH_SIZE) {
      const tokenChunk = uniqueTokens.slice(i, i + FCM_MULTICAST_BATCH_SIZE);
      this.metrics.sentBatches += 1;

      const multicastPayload: MulticastMessage = {
        tokens: tokenChunk,
        data: stringDataPayload,
        android: {
          priority: isUrgentOrHigh ? 'high' : 'normal',
          ttl: 86_400 * 1000,
          notification: {
            title: pushCopy.title,
            body: pushCopy.body,
            channelId: isUrgentOrHigh ? 'neuways_urgent_alerts' : 'neuways_crm_updates',
            tag: notificationTag,
            sound: 'default'
          }
        },
        apns: {
          headers: {
            'apns-priority': isUrgentOrHigh ? '10' : '5'
          },
          payload: {
            aps: {
              alert: {
                title: pushCopy.title,
                body: pushCopy.body
              },
              sound: 'default',
              'mutable-content': 1,
              category: notif.type
            }
          }
        },
        webpush: {
          headers: {
            Urgency: isUrgentOrHigh ? 'high' : 'normal',
            TTL: '86400'
          },
          fcmOptions: {
            link: linkPath
          }
        }
      };

      try {
        const batchResponse = await messaging.sendEachForMulticast(multicastPayload);
        batchResponse.responses.forEach((resp, idx) => {
          const tok = tokenChunk[idx];
          if (resp.success) {
            successCount += 1;
            this.metrics.deliveredTokens += 1;
            if (resp.messageId) {
              deliveredMessageIds.push(resp.messageId);
            }
          } else {
            const errCode = resp.error?.code || '';
            const errMsg = resp.error?.message || errCode || 'Unknown FCM delivery error';
            lastErrorMessage = `${errCode}: ${errMsg}`.slice(0, 300);

            if (PERMANENT_TOKEN_ERROR_CODES.has(errCode)) {
              permanentBadTokens.push(tok);
            } else if (QUOTA_ERROR_CODES.has(errCode)) {
              sawQuotaError = true;
              this.metrics.quotaExceededEvents += 1;
              this.metrics.transientFailures += 1;
              transientFailedTokens.push(tok);
            } else if (TRANSIENT_ERROR_CODES.has(errCode) || !errCode.startsWith('messaging/invalid-')) {
              this.metrics.transientFailures += 1;
              transientFailedTokens.push(tok);
            } else {
              permanentBadTokens.push(tok);
            }
          }
        });
      } catch (batchErr: unknown) {
        const errObj = batchErr as { code?: string; message?: string };
        const code = errObj?.code || 'messaging/internal-error';
        lastErrorMessage = sanitizeErrorMessage(batchErr);
        if (QUOTA_ERROR_CODES.has(code)) {
          sawQuotaError = true;
          this.metrics.quotaExceededEvents += 1;
        }
        this.metrics.transientFailures += tokenChunk.length;
        transientFailedTokens.push(...tokenChunk);
      }
    }

    // 6. Immediately deactivate permanently invalid or unregistered tokens (never retry them)
    if (permanentBadTokens.length > 0) {
      this.metrics.invalidTokensDeactivated += permanentBadTokens.length;
      await DeviceToken.updateMany(
        { token: { $in: permanentBadTokens } },
        {
          $set: {
            isActive: false,
            invalidatedAt: new Date(),
            invalidationReason: 'FCM_INVALID_OR_UNREGISTERED'
          }
        }
      ).catch((err) => {
        console.warn('[FcmDispatch] Failed deactivating invalid tokens:', sanitizeErrorMessage(err));
      });
    }

    if (sawQuotaError) {
      console.warn(
        `[FCM][QUOTA_ALERT] Quota/rate limit hit for notification=${notificationId}, user=${recipientIdStr}, retryTokens=${transientFailedTokens.length}`
      );
    }

    // 7. Determine deliveryStatus and schedule exponential backoff retry ONLY for transient failures
    let finalStatus: NotificationDeliveryStatus = 'SENT';
    let nextRetryAt: Date | null = null;

    if (transientFailedTokens.length > 0) {
      finalStatus = successCount > 0 ? 'PARTIAL' : 'FAILED';
      if (attempt < MAX_RETRY_ATTEMPTS) {
        const baseDelay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
        const backoffMs = sawQuotaError ? baseDelay * 2 : baseDelay;
        nextRetryAt = new Date(Date.now() + backoffMs);
        this.metrics.retriesScheduled += 1;

        const retryTimer = setTimeout(() => {
          this.pendingRetryTimers.delete(retryTimer);
          this.queue.push({
            notificationId,
            attempt: attempt + 1,
            targetTokens: transientFailedTokens
          });
          this.pumpQueue();
        }, backoffMs);
        if (typeof retryTimer.unref === 'function') {
          retryTimer.unref();
        }
        this.pendingRetryTimers.add(retryTimer);
      }
    } else if (successCount === 0 && permanentBadTokens.length > 0) {
      finalStatus = 'NO_ACTIVE_TOKENS';
    }

    await this.updateDeliveryRecord(notificationId, finalStatus, attempt, {
      lastError: lastErrorMessage,
      nextRetryAt,
      messageIds: deliveredMessageIds
    });

    return finalStatus;
  }
}

export const fcmDispatchService = new FcmDispatchService();
