import mongoose, { Types } from 'mongoose';
import { MulticastMessage } from 'firebase-admin/messaging';
import {
  getFirebaseMessagingAdapter,
  isFirebasePushConfigured
} from '../config/firebase.js';
import { env } from '../config/env.js';
import { isDatabaseError, sanitizeErrorMessage } from '../config/db.js';
import {
  DeviceToken,
  DevicePlatform,
  DeviceTokenEnvironment,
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
  dueTimeReminder: true,
  callbackReminder: true,
  taskReminder: true,
  taskOverdue: true,
  siteVisit: true,
  personalReminder: true,
  dealUpdates: true,
  slaEscalation: true,
  defaultReminderOffsetMinutes: 5
};

const VALID_REMINDER_OFFSETS = new Set<number>([0, 5, 10, 15, 30, 60, 1440]);

const sanitizeTextForPush = (raw: string, maxLen: number): string => {
  const withoutControls = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  // Redact phone numbers, email addresses, and currency values so customer PII never appears on lock screens
  const redacted = withoutControls
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[protected]')
    .replace(/(?:\+?\d[\d\s\-()]{6,}\d)/g, '[protected]')
    .replace(/[₹$€£]\s?[\d,]+(?:\.\d+)?(?:\s*(?:lakhs?|cr|crores?|k|m))?/gi, '[amount]');
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 3)}...` : redacted;
};

const isLocalhostOrigin = (origin?: string | null): boolean => {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local')
    );
  } catch {
    return /localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?/i.test(origin);
  }
};

const resolveEffectiveTokenEnvironment = (row: {
  origin?: string | null;
  environment?: DeviceTokenEnvironment;
}): DeviceTokenEnvironment => {
  const derivedEnv = row.origin ? normalizeOriginAndEnv(row.origin).environment : 'unknown';
  return row.environment && row.environment !== 'unknown' ? row.environment : derivedEnv;
};

const maskDeviceIdForLog = (deviceId?: string | null): string => {
  const clean = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!clean) return 'none';
  if (clean.length <= 8) return `***${clean.slice(-4)}`;
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
};

const formatDiagFields = (
  fields: Record<string, string | number | boolean | null | undefined>
): string => {
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${value === undefined || value === null ? 'null' : String(value)}`)
    .join(' ');
};

const logPushDiagnostic = (
  phase: 'ELIGIBILITY' | 'RESULT',
  fields: Record<string, string | number | boolean | null | undefined>
): void => {
  if (env.NODE_ENV === 'test') return;
  console.log(`[FCM_DISPATCH][${phase}] ${formatDiagFields(fields)}`);
};

const normalizeOriginAndEnv = (
  rawOrigin?: string | null
): { origin: string | null; environment: DeviceTokenEnvironment } => {
  if (!rawOrigin || typeof rawOrigin !== 'string') {
    return { origin: null, environment: 'unknown' };
  }
  try {
    const parsed = new URL(rawOrigin.trim());
    const cleanOrigin = parsed.origin.slice(0, 255);
    if (isLocalhostOrigin(cleanOrigin)) {
      return { origin: cleanOrigin, environment: 'development' };
    }
    if (parsed.protocol === 'https:') {
      return { origin: cleanOrigin, environment: 'production' };
    }
    return { origin: cleanOrigin, environment: 'unknown' };
  } catch {
    return { origin: null, environment: 'unknown' };
  }
};

const resolveHttpsPublicOrigin = (): string | null => {
  const candidates = String(env.CLIENT_ORIGIN || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  for (const candidate of candidates) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' && !isLocalhostOrigin(parsed.origin)) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed origin entries
    }
  }
  return null;
};

const formatLeadRefTag = (rawId: unknown): string => {
  const idStr = rawId ? String(rawId).trim() : '';
  if (!idStr || idStr.length < 4) return '';
  return ` · #${idStr.slice(-6).toUpperCase()}`;
};

const formatDisplayTimeIst = (raw?: unknown): string => {
  if (typeof raw === 'string' && raw.trim()) {
    const clean = raw.trim();
    return /\bIST\b/i.test(clean) ? clean : `${clean} IST`;
  }
  return '';
};

const resolveSafePushWebTtlSeconds = (type: NotificationType): number => {
  if (
    type === 'FOLLOW_UP_REMINDER' ||
    type === 'TASK_DEADLINE_APPROACHING' ||
    type === 'CALLBACK_REMINDER' ||
    type === 'PERSONAL_REMINDER'
  ) {
    return 900;
  }
  if (
    type === 'FOLLOW_UP_DUE' ||
    type === 'MEETING_DUE' ||
    type === 'SITE_VISIT_DUE' ||
    type === 'PERSONAL_REMINDER_DUE'
  ) {
    return 3600;
  }
  if (type === 'TEST_NOTIFICATION') {
    return 300;
  }
  return 86400;
};

const getSafePushCopy = (notification: {
  type: NotificationType;
  title: string;
  message: string;
  relatedEnquiryId?: unknown;
  entityId?: unknown;
  senderName?: string;
  metadata?: Record<string, unknown>;
}): { title: string; body: string } => {
  const meta = (notification.metadata || {}) as Record<string, unknown>;
  const refSuffix = formatLeadRefTag(
    meta.leadId || notification.relatedEnquiryId || notification.entityId
  );
  const msgLower = String(notification.message || '').toLowerCase();
  const titleLower = String(notification.title || '').toLowerCase();
  const actorRaw = String(meta.actorName || meta.scheduledBy || notification.senderName || 'Team member');
  const actorSafe = sanitizeTextForPush(actorRaw, 48) || 'Team member';
  const assigneeRaw = String(meta.assigneeName || meta.assignedToName || '');
  const assigneeSafe = sanitizeTextForPush(assigneeRaw, 48);
  const ownerSafe = sanitizeTextForPush(String(meta.ownerName || ''), 48) || 'Team member';
  const timeIst = formatDisplayTimeIst(
    meta.eventTimeIst || meta.reminderTimeIst || meta.nextFollowUpTime || meta.displayMeetingTime || meta.displaySiteVisitTime
  );
  const dateLabel = sanitizeTextForPush(
    String(meta.nextFollowUpDate || meta.displayMeetingDate || meta.displaySiteVisitDate || ''),
    32
  );

  switch (notification.type) {
    case 'NEW_LEAD_ASSIGNED':
    case 'LEAD_ASSIGNED': {
      const isSupervisor =
        Boolean(meta.isSupervisorSummary) ||
        (!msgLower.includes('to you') && (Boolean(assigneeSafe) || titleLower.includes('created')));
      if (!isSupervisor) {
        return {
          title: sanitizeTextForPush(`New Lead Assigned${refSuffix}`, MAX_PUSH_TITLE_LEN),
          body: 'A new lead has been assigned to you. Tap to open the workflow.'
        };
      }
      if (meta.eventType === 'NEW_LEAD_CREATED' && (!assigneeSafe || titleLower === 'new lead created')) {
        return {
          title: sanitizeTextForPush(`New Lead Created${refSuffix}`, MAX_PUSH_TITLE_LEN),
          body: sanitizeTextForPush(
            `${actorSafe} created a new lead. Tap to view details.`,
            MAX_PUSH_BODY_LEN
          )
        };
      }
      return {
        title: sanitizeTextForPush(`Lead Assigned${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          `${assigneeSafe || 'An employee'} received a new lead. Tap to view assignment details.`,
          MAX_PUSH_BODY_LEN
        )
      };
    }
    case 'LEAD_REASSIGNED': {
      const isTargetAssignee = !meta.isSupervisorSummary && msgLower.includes('to you');
      return {
        title: sanitizeTextForPush(`Lead Reassigned${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: isTargetAssignee
          ? 'A lead has been reassigned to you. Tap to open the workflow.'
          : sanitizeTextForPush(
              `${actorSafe} reassigned a lead${assigneeSafe ? ` to ${assigneeSafe}` : ''}. Tap to view details.`,
              MAX_PUSH_BODY_LEN
            )
      };
    }
    case 'NEW_ACTIVITY': {
      const outcomeSafe = sanitizeTextForPush(String(meta.outcomeLabel || 'Interaction Update'), 60) || 'Interaction Update';
      const nextTime = formatDisplayTimeIst(meta.nextFollowUpTime);
      return {
        title: sanitizeTextForPush(`${outcomeSafe}${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          nextTime
            ? `${actorSafe} updated the lead. Next follow-up at ${nextTime}.`
            : `${actorSafe} updated the lead. Tap to view the interaction.`,
          MAX_PUSH_BODY_LEN
        )
      };
    }
    case 'RETURNING_CUSTOMER_RE_ENQUIRY':
    case 'DUPLICATE_ENQUIRY':
      return {
        title: sanitizeTextForPush(
          notification.type === 'DUPLICATE_ENQUIRY'
            ? `Duplicate Enquiry${refSuffix}`
            : `Returning Lead Alert${refSuffix}`,
          MAX_PUSH_TITLE_LEN
        ),
        body: 'A returning customer enquiry update requires review in Neuways CRM.'
      };
    case 'NEW_FOLLOW_UP': {
      const purposeRaw = String(meta.purpose || 'follow-up').toLowerCase();
      const purposeNoun =
        purposeRaw === 'call' ? 'callback' : purposeRaw === 'meeting' ? 'meeting' : purposeRaw === 'site_visit' ? 'site visit' : 'follow-up';
      const scheduleSuffix = dateLabel && timeIst ? ` for ${dateLabel} at ${timeIst}` : timeIst ? ` at ${timeIst}` : '';
      return {
        title: sanitizeTextForPush(`Next Follow-up Scheduled${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          `${actorSafe} scheduled a ${purposeNoun}${scheduleSuffix}.`,
          MAX_PUSH_BODY_LEN
        )
      };
    }
    case 'FOLLOW_UP_REMINDER':
    case 'CALLBACK_REMINDER':
    case 'TASK_DEADLINE_APPROACHING': {
      const sourceCat = String(meta.sourceCategory || (notification.type === 'CALLBACK_REMINDER' ? 'CALLBACK' : 'FOLLOW_UP'));
      const noun = sourceCat === 'MEETING' ? 'Meeting' : sourceCat === 'SITE_VISIT' ? 'Site visit' : sourceCat === 'CALLBACK' ? 'Callback' : 'Follow-up';
      const offsetMin = Number(meta.reminderOffsetMinutes || 5);
      const offsetLabel = offsetMin >= 60 ? `${Math.round(offsetMin / 60)} Hour` : `${Math.max(1, offsetMin)} Minutes`;
      return {
        title: sanitizeTextForPush(`${noun} in ${offsetLabel}${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          timeIst ? `Your ${noun.toLowerCase()} is scheduled for ${timeIst}.` : `Your ${noun.toLowerCase()} is coming up soon.`,
          MAX_PUSH_BODY_LEN
        )
      };
    }
    case 'FOLLOW_UP_DUE':
    case 'MEETING_DUE':
    case 'SITE_VISIT_DUE': {
      const noun = notification.type === 'MEETING_DUE' ? 'Meeting' : notification.type === 'SITE_VISIT_DUE' ? 'Site Visit' : 'Follow-up';
      return {
        title: sanitizeTextForPush(`${noun} Due Now${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          timeIst ? `Your scheduled ${noun.toLowerCase()} at ${timeIst} is due now.` : `Your scheduled ${noun.toLowerCase()} is due now. Tap to open workflow.`,
          MAX_PUSH_BODY_LEN
        )
      };
    }
    case 'FOLLOW_UP_OVERDUE':
    case 'TASK_OVERDUE': {
      const sourceCat = String(meta.sourceCategory || '');
      const noun = sourceCat === 'MEETING' ? 'meeting' : sourceCat === 'SITE_VISIT' ? 'site visit' : sourceCat === 'CALLBACK' ? 'callback' : 'follow-up';
      const isSup = Boolean(meta.isSupervisorSummary);
      return {
        title: sanitizeTextForPush(`Follow-up Overdue${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          isSup
            ? `${ownerSafe}'s scheduled ${noun}${timeIst ? ` at ${timeIst}` : ''} is overdue.`
            : `Your scheduled ${noun}${timeIst ? ` at ${timeIst}` : ''} is still pending.`,
          MAX_PUSH_BODY_LEN
        )
      };
    }
    case 'TASK_ASSIGNED':
      return {
        title: sanitizeTextForPush(`Task Assigned${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(`${actorSafe} assigned a follow-up task. Tap to open.`, MAX_PUSH_BODY_LEN)
      };
    case 'TASK_COMPLETED':
      return {
        title: sanitizeTextForPush(`Task Completed${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(`${actorSafe} completed a CRM follow-up task.`, MAX_PUSH_BODY_LEN)
      };
    case 'PERSONAL_REMINDER':
    case 'PERSONAL_REMINDER_DUE': {
      const isDue = notification.type === 'PERSONAL_REMINDER_DUE' || meta.timingPhase === 'DUE';
      return {
        title: isDue ? 'Personal Reminder Due' : 'Personal Reminder',
        body: sanitizeTextForPush(
          timeIst
            ? `Your personal reminder is due at ${timeIst}. Open CRM to view.`
            : 'Your personal reminder requires attention. Open CRM to view.',
          MAX_PUSH_BODY_LEN
        )
      };
    }
    case 'SITE_VISIT_REQUESTED':
    case 'SITE_VISIT_APPROVAL_REQUIRED':
    case 'SITE_VISIT_CONFIRMED':
    case 'SITE_VISIT_SCHEDULED':
    case 'SITE_VISIT_CANCELLED':
    case 'SITE_VISIT_COMPLETED':
    case 'MEETING_SCHEDULED':
    case 'MEETING_CANCELLED': {
      const isSite = notification.type.startsWith('SITE_VISIT');
      const isCancel = notification.type.endsWith('CANCELLED');
      const noun = isSite ? 'Site Visit' : 'Meeting';
      const label = isCancel ? `${noun} Cancelled` : `${noun} Scheduled`;
      const whenPart = dateLabel && timeIst ? ` for ${dateLabel} at ${timeIst}` : timeIst ? ` at ${timeIst}` : '';
      return {
        title: sanitizeTextForPush(`${label}${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          isCancel
            ? `${actorSafe} cancelled the ${noun.toLowerCase()}${whenPart}.`
            : `${actorSafe} scheduled a ${noun.toLowerCase()}${whenPart}.`,
          MAX_PUSH_BODY_LEN
        )
      };
    }
    case 'DAILY_WORK_REPORT_REMINDER':
      return {
        title: sanitizeTextForPush(notification.title || 'Daily Work Report Pending', MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          notification.message ||
            'Please submit your daily work report for today before the end of the day.',
          MAX_PUSH_BODY_LEN
        )
      };
    case 'WORK_REPORT_SUBMITTED':
      return {
        title: sanitizeTextForPush(notification.title || 'Daily Work Report Submitted', MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          notification.message || `${actorSafe} submitted the daily work report.`,
          MAX_PUSH_BODY_LEN
        )
      };
    case 'DEAL_COMPLETED':
    case 'DEAL_LOST':
    case 'LEAD_REJECTED':
    case 'WORKFLOW_UPDATE': {
      const evType = String(meta.eventType || '');
      if (evType === 'DEAL_DONE' || notification.type === 'DEAL_COMPLETED') {
        return {
          title: sanitizeTextForPush(`Deal Closed${refSuffix}`, MAX_PUSH_TITLE_LEN),
          body: sanitizeTextForPush(
            `${assigneeSafe || actorSafe} closed a deal. Tap to view completed details.`,
            MAX_PUSH_BODY_LEN
          )
        };
      }
      if (evType === 'DEAL_LOST' || notification.type === 'DEAL_LOST') {
        return {
          title: sanitizeTextForPush(`Deal Lost${refSuffix}`, MAX_PUSH_TITLE_LEN),
          body: sanitizeTextForPush(`${actorSafe} marked this lead as Deal Lost.`, MAX_PUSH_BODY_LEN)
        };
      }
      if (evType === 'LEAD_REJECTED' || notification.type === 'LEAD_REJECTED') {
        return {
          title: sanitizeTextForPush(`Lead Closed${refSuffix}`, MAX_PUSH_TITLE_LEN),
          body: sanitizeTextForPush(`${actorSafe} updated the lead closure status.`, MAX_PUSH_BODY_LEN)
        };
      }
      if (evType === 'WORK_REPORT_SUBMITTED') {
        return {
          title: 'Daily Work Summary',
          body: sanitizeTextForPush(`${actorSafe} submitted a work summary report.`, MAX_PUSH_BODY_LEN)
        };
      }
      return {
        title: sanitizeTextForPush(`Workflow Updated${refSuffix}`, MAX_PUSH_TITLE_LEN),
        body: sanitizeTextForPush(
          `${actorSafe} updated the lead workflow. Tap to open details.`,
          MAX_PUSH_BODY_LEN
        )
      };
    }
    case 'TEST_NOTIFICATION':
      return {
        title: sanitizeTextForPush(notification.title || 'Neuways CRM Test Push', MAX_PUSH_TITLE_LEN),
        body: 'Push notifications are active and delivering cleanly on this device.'
      };
    case 'SLA_BREACH':
    case 'MANAGER_ESCALATION':
    case 'SYSTEM_ALERT':
      return {
        title: sanitizeTextForPush(
          notification.type === 'SYSTEM_ALERT' ? `CRM Alert${refSuffix}` : `Escalation Alert${refSuffix}`,
          MAX_PUSH_TITLE_LEN
        ),
        body: 'High-priority CRM update requires supervisor attention.'
      };
    default:
      return {
        title: sanitizeTextForPush(`${notification.title || 'Neuways CRM'}${refSuffix}`, MAX_PUSH_TITLE_LEN),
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
    case 'DUPLICATE_ENQUIRY':
      return 'leadAssigned';
    case 'LEAD_REASSIGNED':
      return 'leadReassigned';
    case 'NEW_FOLLOW_UP':
    case 'FOLLOW_UP_REMINDER':
    case 'NEW_ACTIVITY':
      return 'followUpReminder';
    case 'FOLLOW_UP_DUE':
    case 'MEETING_DUE':
    case 'SITE_VISIT_DUE':
    case 'PERSONAL_REMINDER_DUE':
      return 'dueTimeReminder';
    case 'CALLBACK_REMINDER':
      return 'callbackReminder';
    case 'PERSONAL_REMINDER':
      return 'personalReminder';
    case 'TASK_ASSIGNED':
    case 'TASK_DEADLINE_APPROACHING':
    case 'TASK_COMPLETED':
    case 'DAILY_WORK_REPORT_REMINDER':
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
    case 'WORK_REPORT_SUBMITTED':
    case 'DEAL_COMPLETED':
    case 'DEAL_LOST':
    case 'LEAD_REJECTED':
      return 'dealUpdates';
    case 'SLA_BREACH':
    case 'MANAGER_ESCALATION':
    case 'SYSTEM_ALERT':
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
    const browser = input.browser?.trim().slice(0, 120) || null;
    const userAgent = input.userAgent?.trim().slice(0, 300) || null;
    const { origin, environment } = normalizeOriginAndEnv(input.origin);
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

      // Refresh missing origin metadata when supplied, without erasing existing valid origin metadata
      const existingTokenDoc = !origin
        ? ((await DeviceToken.findOne({ token }).select('origin environment').lean()) as {
            origin?: string | null;
            environment?: DeviceTokenEnvironment;
          } | null)
        : null;
      const effectiveOrigin = origin ?? existingTokenDoc?.origin ?? null;
      const effectiveEnvironment: DeviceTokenEnvironment =
        origin !== null
          ? environment
          : existingTokenDoc?.environment && existingTokenDoc.environment !== 'unknown'
            ? existingTokenDoc.environment
            : 'unknown';

      const saved = (await DeviceToken.findOneAndUpdate(
        { token },
        {
          $set: {
            userId: userObjId,
            token,
            platform,
            deviceId,
            deviceName,
            browser,
            userAgent,
            origin: effectiveOrigin,
            environment: effectiveEnvironment,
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
              browser: saved.browser ?? null,
              origin: saved.origin ?? effectiveOrigin,
              environment: saved.environment ?? effectiveEnvironment,
              isActive: saved.isActive,
              lastSeenAt: saved.lastSeenAt,
              lastSuccessfulDeliveryAt: saved.lastSuccessfulDeliveryAt ?? null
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
   * Lists safe summaries of registered devices for the authenticated user (never exposes raw FCM tokens).
   */
  async getUserDevices(userId: string): Promise<{
    success: boolean;
    statusCode: number;
    devices: Array<{
      id: string;
      platform: DevicePlatform;
      deviceId: string | null;
      deviceName: string | null;
      browser: string | null;
      origin: string | null;
      environment: DeviceTokenEnvironment;
      isActive: boolean;
      lastSeenAt: Date;
      lastSuccessfulDeliveryAt: Date | null;
    }>;
    message?: string;
  }> {
    if (!userId || !Types.ObjectId.isValid(userId)) {
      return { success: false, statusCode: 400, devices: [], message: 'Invalid user ID.' };
    }
    if (!isDeviceModelAvailable()) {
      return { success: true, statusCode: 200, devices: [] };
    }

    try {
      const rows = (await DeviceToken.find({ userId: new Types.ObjectId(userId) })
        .select('_id platform deviceId deviceName browser origin environment isActive lastSeenAt lastSuccessfulDeliveryAt')
        .sort({ isActive: -1, lastSeenAt: -1 })
        .limit(20)) as IDeviceToken[];

      return {
        success: true,
        statusCode: 200,
        devices: (rows || []).map((row) => ({
          id: row._id ? row._id.toString() : '',
          platform: row.platform,
          deviceId: row.deviceId ?? null,
          deviceName: row.deviceName ?? null,
          browser: row.browser ?? null,
          origin: row.origin ?? null,
          environment: row.environment || 'unknown',
          isActive: Boolean(row.isActive),
          lastSeenAt: row.lastSeenAt,
          lastSuccessfulDeliveryAt: row.lastSuccessfulDeliveryAt ?? null
        }))
      };
    } catch (err: unknown) {
      console.warn('[FcmDispatch] getUserDevices warning:', sanitizeErrorMessage(err));
      return { success: false, statusCode: 500, devices: [], message: 'Failed to retrieve devices.' };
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
              dueTimeReminder: doc.dueTimeReminder ?? true,
              callbackReminder: doc.callbackReminder ?? true,
              taskReminder: doc.taskReminder,
              taskOverdue: doc.taskOverdue,
              siteVisit: doc.siteVisit,
              personalReminder: doc.personalReminder ?? true,
              dealUpdates: doc.dealUpdates,
              slaEscalation: doc.slaEscalation,
              defaultReminderOffsetMinutes: doc.defaultReminderOffsetMinutes ?? 5,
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

    const sanitizedSet: Record<string, boolean | number> = {};
    const allowedBooleanKeys: Array<keyof UpdateNotificationPreferenceInput> = [
      'pushEnabled',
      'leadAssigned',
      'leadReassigned',
      'followUpReminder',
      'dueTimeReminder',
      'callbackReminder',
      'taskReminder',
      'taskOverdue',
      'siteVisit',
      'personalReminder',
      'dealUpdates',
      'slaEscalation'
    ];
    for (const key of allowedBooleanKeys) {
      const val = updates[key];
      if (typeof val === 'boolean') {
        sanitizedSet[key] = val;
      }
    }

    if (
      typeof updates.defaultReminderOffsetMinutes === 'number' &&
      VALID_REMINDER_OFFSETS.has(updates.defaultReminderOffsetMinutes)
    ) {
      sanitizedSet.defaultReminderOffsetMinutes = updates.defaultReminderOffsetMinutes;
    }

    if (Object.keys(sanitizedSet).length === 0) {
      return {
        success: false,
        statusCode: 400,
        message: 'At least one valid notification preference field is required.'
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
          dueTimeReminder: updated.dueTimeReminder ?? true,
          callbackReminder: updated.callbackReminder ?? true,
          taskReminder: updated.taskReminder,
          taskOverdue: updated.taskOverdue,
          siteVisit: updated.siteVisit,
          personalReminder: updated.personalReminder ?? true,
          dealUpdates: updated.dealUpdates,
          slaEscalation: updated.slaEscalation,
          defaultReminderOffsetMinutes: updated.defaultReminderOffsetMinutes ?? 5,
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
      dispatchedAt?: Date | null;
      fcmAcceptedAt?: Date | null;
      deviceResults?: Array<{
        deviceId?: string | null;
        platform?: string | null;
        tokenSuffix: string;
        accepted: boolean;
        messageId?: string | null;
        errorCode?: string | null;
        errorMessage?: string | null;
        attemptedAt: Date;
      }>;
    }
  ): Promise<void> {
    try {
      const deliveryStage =
        status === 'SENT' || status === 'PARTIAL'
          ? 'FCM_ACCEPTED'
          : status === 'FAILED'
            ? options?.nextRetryAt
              ? 'RETRY_PENDING'
              : 'FAILED'
            : 'SKIPPED';

      const setPayload: Record<string, unknown> = {
        deliveryStatus: status,
        deliveryStage,
        deliveryAttempts: attempts,
        nextRetryAt: options?.nextRetryAt ?? null,
        lastDeliveryError: options?.lastError ?? null
      };
      if (options?.dispatchedAt) {
        setPayload.dispatchedAt = options.dispatchedAt;
      }
      if (options?.fcmAcceptedAt) {
        setPayload.fcmAcceptedAt = options.fcmAcceptedAt;
      }

      const updateQuery: Record<string, unknown> = { $set: setPayload };
      const addToSet: Record<string, unknown> = {};
      if (options?.messageIds && options.messageIds.length > 0) {
        addToSet.fcmMessageIds = { $each: options.messageIds };
      }
      if (options?.deviceResults && options.deviceResults.length > 0) {
        addToSet.deviceResults = { $each: options.deviceResults };
      }
      if (Object.keys(addToSet).length > 0) {
        updateQuery.$addToSet = addToSet;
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
        if (notif.type !== 'TEST_NOTIFICATION') {
          const categoryKey = mapNotificationTypeToPreferenceKey(notif.type);
          if (prefDoc[categoryKey] === false) {
            await this.updateDeliveryRecord(notificationId, 'SKIPPED_PREF', attempt);
            return 'SKIPPED_PREF';
          }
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
    const notifMeta = (notif.metadata || {}) as Record<string, unknown>;
    const requestedDeviceId =
      typeof notifMeta.targetDeviceId === 'string' ? notifMeta.targetDeviceId.trim() : '';
    const requestedDeviceRecordId =
      typeof notifMeta.targetDeviceRecordId === 'string'
        ? notifMeta.targetDeviceRecordId.trim()
        : '';
    if (
      requestedDeviceId &&
      requestedDeviceRecordId &&
      Types.ObjectId.isValid(requestedDeviceRecordId)
    ) {
      tokenFilter.$or = [
        { deviceId: requestedDeviceId },
        { _id: new Types.ObjectId(requestedDeviceRecordId) }
      ];
    } else if (requestedDeviceId) {
      tokenFilter.deviceId = requestedDeviceId;
    } else if (requestedDeviceRecordId && Types.ObjectId.isValid(requestedDeviceRecordId)) {
      tokenFilter._id = new Types.ObjectId(requestedDeviceRecordId);
    }
    if (targetTokens && targetTokens.length > 0) {
      tokenFilter.token = { $in: targetTokens };
    }

    const tokenRows = (await DeviceToken.find(tokenFilter).select(
      'token platform deviceId browser origin environment'
    )) as Array<{
      token: string;
      platform: DevicePlatform;
      deviceId?: string | null;
      browser?: string | null;
      origin?: string | null;
      environment?: DeviceTokenEnvironment;
    }>;

    const alreadyAcceptedSuffixes = new Set(
      (notif.deviceResults || []).filter((r) => r.accepted).map((r) => r.tokenSuffix)
    );

    const isProdRuntime = env.NODE_ENV === 'production';
    const allowLocalhostPush = env.ALLOW_LOCALHOST_PUSH === 'true';
    const allowProdFromDev = env.ALLOW_PROD_PUSH_FROM_DEV === 'true';
    const isDevRuntime = env.NODE_ENV === 'development';
    const notifIdForLog = notif._id ? notif._id.toString() : notificationId;

    const tokenMetaMap = new Map<
      string,
      {
        platform: DevicePlatform;
        deviceId: string | null;
        browser: string | null;
        origin: string | null;
        environment: DeviceTokenEnvironment;
      }
    >();
    for (const row of tokenRows || []) {
      if (!row.token) continue;
      const tokenEnv = resolveEffectiveTokenEnvironment(row);
      const tokenSuffix = row.token.slice(-6);
      let exclusionReason: string | null = null;

      if (isProdRuntime && !allowLocalhostPush && (tokenEnv === 'development' || isLocalhostOrigin(row.origin))) {
        exclusionReason = 'EXCLUDED_LOCALHOST_IN_PROD';
      } else if (isDevRuntime && !allowProdFromDev && tokenEnv === 'production') {
        exclusionReason = 'EXCLUDED_PROD_IN_DEV';
      } else if (!(targetTokens && targetTokens.length > 0) && attempt > 1 && alreadyAcceptedSuffixes.has(tokenSuffix)) {
        exclusionReason = 'SKIPPED_RETRY_ALREADY_ACCEPTED';
      }

      const eligible = exclusionReason === null;
      logPushDiagnostic('ELIGIBILITY', {
        notificationId: notifIdForLog,
        type: notif.type,
        nodeEnv: env.NODE_ENV,
        allowLocalhostPush,
        allowProdFromDev,
        deviceId: maskDeviceIdForLog(row.deviceId),
        platform: row.platform,
        browser: row.browser || 'unknown',
        origin: row.origin || 'null',
        tokenEnv,
        tokenSuffix,
        eligible,
        exclusionReason: exclusionReason || (tokenEnv === 'unknown' ? 'NONE_LEGACY_UNKNOWN_ORIGIN' : 'NONE')
      });

      if (!eligible) {
        continue;
      }

      if (!tokenMetaMap.has(row.token)) {
        tokenMetaMap.set(row.token, {
          platform: row.platform,
          deviceId: row.deviceId ?? null,
          browser: row.browser ?? null,
          origin: row.origin ?? null,
          environment: tokenEnv
        });
      }
    }

    const uniqueTokens = Array.from(tokenMetaMap.keys());

    if (uniqueTokens.length === 0) {
      await this.updateDeliveryRecord(
        notificationId,
        alreadyAcceptedSuffixes.size > 0 ? 'SENT' : 'NO_ACTIVE_TOKENS',
        attempt
      );
      return alreadyAcceptedSuffixes.size > 0 ? 'SENT' : 'NO_ACTIVE_TOKENS';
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
      message: notif.message || notif.body || '',
      relatedEnquiryId: notif.relatedEnquiryId,
      entityId: notif.entityId,
      senderName: notif.senderName,
      metadata: (notif.metadata || {}) as Record<string, unknown>
    });

    const entityIdStr = notif.entityId?.toString() || notif.relatedEnquiryId?.toString() || '';
    const linkPath = notif.link || '/notifications';
    const notifIdStr = notif._id ? notif._id.toString() : notificationId;
    const notificationTag = `crm_${notifIdStr}`;
    const timestampIso = new Date().toISOString();
    const webPushTtlSeconds = resolveSafePushWebTtlSeconds(notif.type);
    const httpsPublicOrigin = resolveHttpsPublicOrigin();
    const webPushFcmLink =
      httpsPublicOrigin && linkPath.startsWith('/') ? `${httpsPublicOrigin}${linkPath}` : undefined;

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
    const succeededTokens: string[] = [];
    const deliveredMessageIds: string[] = [];
    const deviceResults: Array<{
      deviceId?: string | null;
      platform?: string | null;
      tokenSuffix: string;
      accepted: boolean;
      messageId?: string | null;
      errorCode?: string | null;
      errorMessage?: string | null;
      attemptedAt: Date;
    }> = [];
    const dispatchedAt = notif.dispatchedAt || new Date();
    let fcmAcceptedAt: Date | null = notif.fcmAcceptedAt || null;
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
            Urgency: priority === 'LOW' ? 'normal' : 'high',
            TTL: String(webPushTtlSeconds)
          },
          ...(webPushFcmLink ? { fcmOptions: { link: webPushFcmLink } } : {})
        }
      };

      try {
        const batchResponse = await messaging.sendEachForMulticast(multicastPayload);
        const attemptTime = new Date();
        batchResponse.responses.forEach((resp, idx) => {
          const tok = tokenChunk[idx];
          const tokMeta = tokenMetaMap.get(tok);
          const tokenSuffix = tok.slice(-6);
          if (resp.success) {
            successCount += 1;
            this.metrics.deliveredTokens += 1;
            succeededTokens.push(tok);
            if (!fcmAcceptedAt) fcmAcceptedAt = attemptTime;
            if (resp.messageId) {
              deliveredMessageIds.push(resp.messageId);
            }
            deviceResults.push({
              deviceId: tokMeta?.deviceId ?? null,
              platform: tokMeta?.platform ?? null,
              tokenSuffix,
              accepted: true,
              messageId: resp.messageId || null,
              attemptedAt: attemptTime
            });
            logPushDiagnostic('RESULT', {
              notificationId: notifIdStr,
              nodeEnv: env.NODE_ENV,
              deviceId: maskDeviceIdForLog(tokMeta?.deviceId),
              platform: tokMeta?.platform || 'unknown',
              browser: tokMeta?.browser || 'unknown',
              origin: tokMeta?.origin || 'null',
              tokenEnv: tokMeta?.environment || 'unknown',
              tokenSuffix,
              fcmStatus: 'FCM_ACCEPTED',
              firebaseErrorCode: 'none',
              messageId: resp.messageId || 'none'
            });
          } else {
            const errCode = resp.error?.code || '';
            const errMsg = resp.error?.message || errCode || 'Unknown FCM delivery error';
            lastErrorMessage = `${errCode}: ${errMsg}`.slice(0, 300);

            deviceResults.push({
              deviceId: tokMeta?.deviceId ?? null,
              platform: tokMeta?.platform ?? null,
              tokenSuffix,
              accepted: false,
              errorCode: errCode || null,
              errorMessage: errMsg.slice(0, 180),
              attemptedAt: attemptTime
            });
            logPushDiagnostic('RESULT', {
              notificationId: notifIdStr,
              nodeEnv: env.NODE_ENV,
              deviceId: maskDeviceIdForLog(tokMeta?.deviceId),
              platform: tokMeta?.platform || 'unknown',
              browser: tokMeta?.browser || 'unknown',
              origin: tokMeta?.origin || 'null',
              tokenEnv: tokMeta?.environment || 'unknown',
              tokenSuffix,
              fcmStatus: 'FCM_REJECTED',
              firebaseErrorCode: errCode || 'unknown',
              messageId: 'none'
            });

            if (PERMANENT_TOKEN_ERROR_CODES.has(errCode)) {
              permanentBadTokens.push(tok);
            } else if (QUOTA_ERROR_CODES.has(errCode)) {
              sawQuotaError = true;
              this.metrics.quotaExceededEvents += 1;
              this.metrics.transientFailures += 1;
              transientFailedTokens.push(tok);
            } else if (errCode === 'messaging/invalid-argument') {
              // Payload error (never deactivate valid push tokens on invalid-argument)
              this.metrics.transientFailures += 1;
            } else if (TRANSIENT_ERROR_CODES.has(errCode) || !errCode.startsWith('messaging/invalid-')) {
              this.metrics.transientFailures += 1;
              transientFailedTokens.push(tok);
            } else {
              permanentBadTokens.push(tok);
            }
          }
        });
      } catch (batchErr: unknown) {
        const attemptTime = new Date();
        const errObj = batchErr as { code?: string; message?: string };
        const code = errObj?.code || 'messaging/internal-error';
        lastErrorMessage = sanitizeErrorMessage(batchErr);
        if (QUOTA_ERROR_CODES.has(code)) {
          sawQuotaError = true;
          this.metrics.quotaExceededEvents += 1;
        }
        this.metrics.transientFailures += tokenChunk.length;
        transientFailedTokens.push(...tokenChunk);
        for (const tok of tokenChunk) {
          const tokMeta = tokenMetaMap.get(tok);
          const tokenSuffix = tok.slice(-6);
          deviceResults.push({
            deviceId: tokMeta?.deviceId ?? null,
            platform: tokMeta?.platform ?? null,
            tokenSuffix,
            accepted: false,
            errorCode: code,
            errorMessage: lastErrorMessage.slice(0, 180),
            attemptedAt: attemptTime
          });
          logPushDiagnostic('RESULT', {
            notificationId: notifIdStr,
            nodeEnv: env.NODE_ENV,
            deviceId: maskDeviceIdForLog(tokMeta?.deviceId),
            platform: tokMeta?.platform || 'unknown',
            browser: tokMeta?.browser || 'unknown',
            origin: tokMeta?.origin || 'null',
            tokenEnv: tokMeta?.environment || 'unknown',
            tokenSuffix,
            fcmStatus: 'FCM_REJECTED',
            firebaseErrorCode: code,
            messageId: 'none'
          });
        }
      }
    }

    // Record last successful delivery timestamp on active tokens
    if (succeededTokens.length > 0) {
      const successNow = new Date();
      await DeviceToken.updateMany(
        { token: { $in: succeededTokens } },
        { $set: { lastSuccessfulDeliveryAt: successNow, lastSeenAt: successNow } }
      ).catch(() => {
        // Non-blocking telemetry update
      });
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
      messageIds: deliveredMessageIds,
      dispatchedAt,
      fcmAcceptedAt,
      deviceResults
    });

    return finalStatus;
  }
}

export const fcmDispatchService = new FcmDispatchService();
