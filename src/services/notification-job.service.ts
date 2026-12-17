import mongoose, { Types } from 'mongoose';
import crypto from 'node:crypto';
import {
  IScheduledNotificationJob,
  ScheduledJobCategory,
  ScheduledJobTimingPhase,
  ScheduledNotificationJob
} from '../models/scheduled-notification-job.model.js';
import { FollowUpTask, IFollowUpTask } from '../models/follow-up-task.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import {
  IPersonalReminder,
  PersonalReminder,
  PersonalReminderRepeat
} from '../models/personal-reminder.model.js';
import { User } from '../models/user.model.js';
import { DailyWorkReport } from '../models/daily-work-report.model.js';
import { NotificationPreference } from '../models/notification-preference.model.js';
import { NotificationType } from '../types/notification.types.js';
import {
  buildDailyWorkReportRoute,
  buildLeadDetailRoute
} from '../utils/notification-routes.js';
import { zonedDateTimeToUtcDate, getZonedDateTimeParts } from '../utils/followUpSchedule.js';
import { getIstDateKey } from '../utils/istDate.js';
import { sanitizeErrorMessage } from '../config/db.js';
import { notificationService } from './notification.service.js';

export const CRM_BUSINESS_TIMEZONE = 'Asia/Kolkata';
export const DEFAULT_REMINDER_OFFSET_MINUTES = 5;
export const OVERDUE_GRACE_MINUTES = 15;
const LOCK_DURATION_MS = 120_000;
const RETRY_BACKOFF_SECONDS = [30, 60, 180, 600];
const TERMINAL_JOB_RETENTION_DAYS = 30;

const CLOSED_ENQUIRY_STATUSES = new Set([
  'COMPLETED',
  'DEAL_DONE',
  'LOST',
  'DEAL_LOST',
  'REJECTED',
  'DNC',
  'DO_NOT_CONTACT',
  'BOOKED_OUTSIDE',
  'INACTIVE'
]);

const isDbOrMockAvailable = (model: unknown): boolean => {
  const isMocked = Boolean((model as { _isMocked?: boolean } | null)?._isMocked);
  const db = (mongoose.connection as { db?: { mock?: unknown } }).db;
  const hasNativeDb = mongoose.connection.readyState === 1 && Boolean(db) && !Boolean(db?.mock);
  return isMocked || hasNativeDb;
};

export const formatIstTimeLabel = (utcDate: Date): string => {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: CRM_BUSINESS_TIMEZONE,
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).format(utcDate);
  } catch {
    return '';
  }
};

export const formatIstDateTimeLabel = (utcDate: Date): string => {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: CRM_BUSINESS_TIMEZONE,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).format(utcDate);
  } catch {
    return utcDate.toISOString();
  }
};

export interface ScheduleTaskJobsInput {
  task: Pick<
    IFollowUpTask,
    '_id' | 'enquiryId' | 'assignedTo' | 'purpose' | 'followUpDate' | 'followUpTime' | 'status'
  > & { _id: Types.ObjectId | string };
  customerName?: string;
  now?: Date;
  scheduleVersion?: number;
  overrideOffsetMinutes?: number;
}

export interface ScheduleReminderJobsInput {
  reminder: Pick<
    IPersonalReminder,
    | '_id'
    | 'ownerId'
    | 'title'
    | 'description'
    | 'reminderDate'
    | 'reminderTime'
    | 'reminderAt'
    | 'relatedEnquiryId'
    | 'relatedCustomerName'
    | 'reminderType'
    | 'notifyBeforeMinutes'
    | 'priority'
    | 'status'
    | 'scheduleVersion'
  > & { _id: Types.ObjectId | string };
  now?: Date;
}

export const resolveCategoryFromTaskPurpose = (purpose?: string): ScheduledJobCategory => {
  const upper = String(purpose || '').toUpperCase();
  if (upper === 'MEETING') return 'MEETING';
  if (upper === 'SITE_VISIT') return 'SITE_VISIT';
  if (upper === 'CALL' || upper === 'CALLBACK') return 'CALLBACK';
  return 'FOLLOW_UP';
};

export const resolveNotificationTypeForPhase = (
  category: ScheduledJobCategory,
  phase: ScheduledJobTimingPhase
): NotificationType => {
  if (category === 'TEST_REMINDER') return 'TEST_NOTIFICATION';
  if (category === 'PERSONAL_REMINDER') {
    return phase === 'DUE' ? 'PERSONAL_REMINDER_DUE' : 'PERSONAL_REMINDER';
  }
  if (category === 'MEETING') {
    if (phase === 'DUE') return 'MEETING_DUE';
    if (phase === 'OVERDUE') return 'FOLLOW_UP_OVERDUE';
    return 'FOLLOW_UP_REMINDER';
  }
  if (category === 'SITE_VISIT') {
    if (phase === 'DUE') return 'SITE_VISIT_DUE';
    if (phase === 'OVERDUE') return 'FOLLOW_UP_OVERDUE';
    return 'SITE_VISIT_CONFIRMED';
  }
  if (phase === 'DUE') return category === 'CALLBACK' ? 'CALLBACK_REMINDER' : 'FOLLOW_UP_DUE';
  if (phase === 'OVERDUE') return 'FOLLOW_UP_OVERDUE';
  return category === 'CALLBACK' ? 'CALLBACK_REMINDER' : 'FOLLOW_UP_REMINDER';
};

/**
 * Pure schedule plan calculator in canonical UTC from IST business date/time inputs.
 */
export function computeReminderJobTimestamps(params: {
  eventAt: Date;
  notifyBeforeMinutes: number;
  now?: Date;
  includeOverdue?: boolean;
}): Array<{
  phase: ScheduledJobTimingPhase;
  scheduledAt: Date;
  reminderOffsetMinutes: number;
  isImmediateCatchup?: boolean;
}> {
  const now = params.now ?? new Date();
  const offset = Math.max(0, Math.floor(params.notifyBeforeMinutes));
  const results: Array<{
    phase: ScheduledJobTimingPhase;
    scheduledAt: Date;
    reminderOffsetMinutes: number;
    isImmediateCatchup?: boolean;
  }> = [];

  const eventMs = params.eventAt.getTime();
  const nowMs = now.getTime();
  const advanceMs = eventMs - offset * 60_000;
  const overdueMs = eventMs + OVERDUE_GRACE_MINUTES * 60_000;

  // 1. Advance reminder (e.g. exact 5 min before scheduled event)
  if (offset > 0) {
    if (advanceMs > nowMs) {
      results.push({
        phase: 'ADVANCE',
        scheduledAt: new Date(advanceMs),
        reminderOffsetMinutes: offset
      });
    } else if (eventMs > nowMs) {
      // Scheduled inside the <5 min window and still upcoming: send one useful immediate advance alert
      results.push({
        phase: 'ADVANCE',
        scheduledAt: new Date(nowMs),
        reminderOffsetMinutes: offset,
        isImmediateCatchup: true
      });
    }
    // If eventMs <= nowMs, NEVER schedule a past advance notification
  }

  // 2. Due-time reminder (at exact scheduled timestamp, or immediate if already due < 15m overdue)
  if (eventMs > nowMs) {
    results.push({
      phase: 'DUE',
      scheduledAt: new Date(eventMs),
      reminderOffsetMinutes: 0
    });
  } else if (nowMs < overdueMs) {
    results.push({
      phase: 'DUE',
      scheduledAt: new Date(nowMs),
      reminderOffsetMinutes: 0,
      isImmediateCatchup: true
    });
  }

  // 3. Overdue alert (only for actionable CRM tasks 15 minutes past scheduled time if still pending)
  if (params.includeOverdue) {
    results.push({
      phase: 'OVERDUE',
      scheduledAt: new Date(Math.max(overdueMs, nowMs)),
      reminderOffsetMinutes: -OVERDUE_GRACE_MINUTES
    });
  }

  return results;
}

export function advanceRecurringIstSchedule(
  currentDateKey: string,
  currentTimeStr: string,
  repeatFrequency: PersonalReminderRepeat
): { reminderDate: string; reminderTime: string; reminderAt: Date } | null {
  if (repeatFrequency === 'ONCE') return null;

  const baseUtc = zonedDateTimeToUtcDate(currentDateKey, currentTimeStr, CRM_BUSINESS_TIMEZONE);
  if (!baseUtc) return null;
  const parts = getZonedDateTimeParts(baseUtc, CRM_BUSINESS_TIMEZONE);

  const calendar = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 12, 0, 0));
  if (repeatFrequency === 'DAILY') {
    calendar.setUTCDate(calendar.getUTCDate() + 1);
  } else if (repeatFrequency === 'WEEKLY') {
    calendar.setUTCDate(calendar.getUTCDate() + 7);
  } else if (repeatFrequency === 'MONTHLY') {
    calendar.setUTCMonth(calendar.getUTCMonth() + 1);
  }

  const nextDateStr = `${calendar.getUTCFullYear()}-${String(calendar.getUTCMonth() + 1).padStart(
    2,
    '0'
  )}-${String(calendar.getUTCDate()).padStart(2, '0')}`;
  const nextUtc = zonedDateTimeToUtcDate(nextDateStr, currentTimeStr, CRM_BUSINESS_TIMEZONE);
  if (!nextUtc) return null;

  return {
    reminderDate: nextDateStr,
    reminderTime: currentTimeStr,
    reminderAt: nextUtc
  };
}

export class NotificationJobService {
  private readonly defaultWorkerId = `worker-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

  private buildTerminalExpiresAt(now: Date): Date {
    return new Date(now.getTime() + TERMINAL_JOB_RETENTION_DAYS * 86_400_000);
  }

  async resolveUserOffsetMinutes(userId: string): Promise<number> {
    if (!userId || !Types.ObjectId.isValid(userId) || !isDbOrMockAvailable(NotificationPreference)) {
      return DEFAULT_REMINDER_OFFSET_MINUTES;
    }
    try {
      const pref = await NotificationPreference.findOne({ userId: new Types.ObjectId(userId) })
        .select('defaultReminderOffsetMinutes')
        .lean();
      if (pref && typeof pref.defaultReminderOffsetMinutes === 'number') {
        return pref.defaultReminderOffsetMinutes;
      }
    } catch {
      // Fallback to CRM default 5 minutes
    }
    return DEFAULT_REMINDER_OFFSET_MINUTES;
  }

  private async cancelPendingJobsByFilter(
    filter: Record<string, unknown>,
    reason: string,
    now: Date = new Date()
  ): Promise<number> {
    if (!isDbOrMockAvailable(ScheduledNotificationJob)) return 0;
    try {
      const res = await ScheduledNotificationJob.updateMany(
        {
          ...filter,
          status: { $in: ['PENDING', 'PROCESSING'] }
        },
        {
          $set: {
            status: 'CANCELLED',
            cancelReason: reason,
            processedAt: now,
            lockedAt: null,
            lockExpiresAt: null,
            expiresAt: this.buildTerminalExpiresAt(now)
          }
        }
      );
      return res.modifiedCount || 0;
    } catch (err: unknown) {
      console.warn('[NotificationJobService] cancelPendingJobs warning:', sanitizeErrorMessage(err));
      return 0;
    }
  }

  async cancelJobsForTask(taskId: string, reason = 'TASK_UPDATED_OR_CLOSED', now = new Date()): Promise<number> {
    if (!taskId || !Types.ObjectId.isValid(taskId)) return 0;
    return this.cancelPendingJobsByFilter({ taskId: new Types.ObjectId(taskId) }, reason, now);
  }

  async cancelJobsForReminder(
    reminderId: string,
    reason = 'REMINDER_UPDATED_OR_CLOSED',
    now = new Date()
  ): Promise<number> {
    if (!reminderId || !Types.ObjectId.isValid(reminderId)) return 0;
    return this.cancelPendingJobsByFilter({ reminderId: new Types.ObjectId(reminderId) }, reason, now);
  }

  async cancelJobsForEnquiry(
    enquiryId: string,
    reason = 'LEAD_CLOSED_OR_REASSIGNED',
    now = new Date()
  ): Promise<number> {
    if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) return 0;
    return this.cancelPendingJobsByFilter({ enquiryId: new Types.ObjectId(enquiryId) }, reason, now);
  }

  async cancelJobsForUser(
    userId: string,
    reason = 'USER_DEACTIVATED',
    now = new Date()
  ): Promise<number> {
    if (!userId || !Types.ObjectId.isValid(userId)) return 0;
    return this.cancelPendingJobsByFilter({ recipientId: new Types.ObjectId(userId) }, reason, now);
  }

  /**
   * Cancels any pending 7:00 PM Daily Work Report reminder job once an employee submits.
   */
  async cancelDailyWorkReportReminderJob(
    employeeId: string,
    reportDate: string,
    now: Date = new Date()
  ): Promise<number> {
    if (!employeeId || !Types.ObjectId.isValid(employeeId) || !reportDate) return 0;
    return this.cancelPendingJobsByFilter(
      {
        deduplicationKey: `daily_report_reminder_${employeeId}_${reportDate}`
      },
      'REPORT_SUBMITTED',
      now
    );
  }

  /**
   * Ensures durable 7:00 PM IST Daily Work Report reminder jobs exist for all active
   * required employees whose today report is PENDING or DRAFT.
   * Safe for multi-worker execution, restarts, and same-day catch-up after downtime.
   */
  async ensureDailyWorkReportReminderJobs(
    now: Date = new Date()
  ): Promise<{ scheduled: number; skippedSubmitted: number }> {
    if (!isDbOrMockAvailable(ScheduledNotificationJob) || !isDbOrMockAvailable(User)) {
      return { scheduled: 0, skippedSubmitted: 0 };
    }

    const istParts = getZonedDateTimeParts(now, CRM_BUSINESS_TIMEZONE);
    // Only schedule/trigger from 7:00 PM IST onwards on the current IST reporting day
    if (istParts.hour < 19) {
      return { scheduled: 0, skippedSubmitted: 0 };
    }

    const todayKey = istParts.dateKey;
    const sevenPmUtc = zonedDateTimeToUtcDate(todayKey, '19:00', CRM_BUSINESS_TIMEZONE);
    if (!sevenPmUtc) {
      return { scheduled: 0, skippedSubmitted: 0 };
    }

    const execLean = async (q: any) => {
      if (!q) return [];
      const cur = typeof q.lean === 'function' ? q.lean() : q;
      return (await cur) || [];
    };

    const activeEmployees = await execLean(
      User.find({
        role: { $in: ['MANAGER', 'TEAM_LEADER', 'SALES'] },
        isActive: true
      }).select('_id role name isActive createdAt')
    );

    if (!activeEmployees || activeEmployees.length === 0) {
      return { scheduled: 0, skippedSubmitted: 0 };
    }

    const eligibleEmployees = activeEmployees.filter((emp: any) => {
      if (emp.isActive === false) return false;
      if (emp.createdAt) {
        const joinedKey = getIstDateKey(new Date(emp.createdAt));
        if (joinedKey > todayKey) return false;
      }
      return true;
    });

    if (eligibleEmployees.length === 0) {
      return { scheduled: 0, skippedSubmitted: 0 };
    }

    const empObjectIds = eligibleEmployees
      .map((e: any) => (e._id ? e._id.toString() : e.id))
      .filter((id: string) => Types.ObjectId.isValid(id))
      .map((id: string) => new Types.ObjectId(id));

    const todaysReports = isDbOrMockAvailable(DailyWorkReport)
      ? await execLean(
          DailyWorkReport.find({
            employeeId: { $in: empObjectIds },
            reportDate: todayKey
          }).select('employeeId status')
        )
      : [];

    const submittedSet = new Set<string>();
    for (const rep of todaysReports || []) {
      if (rep.status === 'SUBMITTED') {
        const eid = rep.employeeId ? rep.employeeId.toString() : '';
        if (eid) submittedSet.add(eid);
      }
    }

    let scheduled = 0;
    let skippedSubmitted = 0;

    for (const emp of eligibleEmployees) {
      const empId = (emp._id || emp.id)?.toString();
      if (!empId || !Types.ObjectId.isValid(empId)) continue;

      if (submittedSet.has(empId)) {
        skippedSubmitted += 1;
        await this.cancelDailyWorkReportReminderJob(empId, todayKey, now);
        continue;
      }

      const deduplicationKey = `daily_report_reminder_${empId}_${todayKey}`;
      const job = await this.upsertScheduledJob({
        recipientId: new Types.ObjectId(empId),
        sourceCategory: 'DAILY_WORK_REPORT_REMINDER',
        timingPhase: 'DUE',
        notificationType: 'DAILY_WORK_REPORT_REMINDER',
        scheduledAt: sevenPmUtc,
        eventAt: sevenPmUtc,
        reminderOffsetMinutes: 0,
        scheduleVersion: 1,
        deduplicationKey,
        metadata: {
          reportDate: todayKey,
          employeeId: empId,
          employeeRole: emp.role
        }
      });
      if (job && job.status === 'PENDING') {
        scheduled += 1;
      }
    }

    return { scheduled, skippedSubmitted };
  }

  private async upsertScheduledJob(payload: {
    recipientId: Types.ObjectId;
    enquiryId?: Types.ObjectId | null;
    taskId?: Types.ObjectId | null;
    reminderId?: Types.ObjectId | null;
    sourceCategory: ScheduledJobCategory;
    timingPhase: ScheduledJobTimingPhase;
    notificationType: NotificationType;
    scheduledAt: Date;
    eventAt: Date;
    reminderOffsetMinutes: number;
    scheduleVersion: number;
    deduplicationKey: string;
    metadata?: Record<string, unknown>;
  }): Promise<IScheduledNotificationJob | null> {
    if (!isDbOrMockAvailable(ScheduledNotificationJob)) return null;

    try {
      const existing = (await ScheduledNotificationJob.findOne({
        deduplicationKey: payload.deduplicationKey
      })) as IScheduledNotificationJob | null;
      if (existing) {
        return existing;
      }

      const job = new ScheduledNotificationJob({
        ...payload,
        status: 'PENDING',
        attemptCount: 0,
        maxAttempts: 5
      });
      return await job.save();
    } catch (err: unknown) {
      const e = err as { code?: number; message?: string };
      if (e?.code === 11000 || e?.message?.includes('E11000')) {
        return (await ScheduledNotificationJob.findOne({
          deduplicationKey: payload.deduplicationKey
        })) as IScheduledNotificationJob | null;
      }
      console.warn('[NotificationJobService] upsertScheduledJob warning:', sanitizeErrorMessage(err));
      return null;
    }
  }

  /**
   * Schedules canonical IST->UTC advance (default 5 min before), due-time, and overdue jobs for a FollowUpTask.
   */
  async scheduleJobsForTask(input: ScheduleTaskJobsInput): Promise<number> {
    if (!isDbOrMockAvailable(ScheduledNotificationJob)) return 0;

    const { task, customerName } = input;
    const now = input.now ?? new Date();
    const taskIdStr = task._id.toString();
    const enquiryIdStr = task.enquiryId?.toString() || '';
    const recipientIdStr = task.assignedTo?.toString() || '';

    if (
      !Types.ObjectId.isValid(taskIdStr) ||
      !Types.ObjectId.isValid(enquiryIdStr) ||
      !Types.ObjectId.isValid(recipientIdStr)
    ) {
      return 0;
    }

    if (!['PENDING', 'IN_PROGRESS', 'RESCHEDULED'].includes(String(task.status || 'PENDING'))) {
      return 0;
    }

    const eventAt = zonedDateTimeToUtcDate(
      task.followUpDate,
      task.followUpTime,
      CRM_BUSINESS_TIMEZONE
    );
    if (!eventAt) return 0;

    const offsetMinutes =
      typeof input.overrideOffsetMinutes === 'number'
        ? input.overrideOffsetMinutes
        : await this.resolveUserOffsetMinutes(recipientIdStr);

    const scheduleVersion = input.scheduleVersion ?? 1;
    // Cancel older versions or previous assignee jobs for this task before creating fresh version
    await ScheduledNotificationJob.updateMany(
      {
        taskId: new Types.ObjectId(taskIdStr),
        status: { $in: ['PENDING', 'PROCESSING'] },
        $or: [
          { scheduleVersion: { $lt: scheduleVersion } },
          { recipientId: { $ne: new Types.ObjectId(recipientIdStr) } }
        ]
      },
      {
        $set: {
          status: 'CANCELLED',
          cancelReason: 'SUPERSEDED_SCHEDULE_VERSION',
          processedAt: now,
          lockedAt: null,
          lockExpiresAt: null,
          expiresAt: this.buildTerminalExpiresAt(now)
        }
      }
    ).catch(() => {});

    const category = resolveCategoryFromTaskPurpose(task.purpose);
    const plan = computeReminderJobTimestamps({
      eventAt,
      notifyBeforeMinutes: offsetMinutes,
      now,
      includeOverdue: true
    });

    const eventEpoch = eventAt.getTime();
    let createdCount = 0;

    for (const item of plan) {
      const notificationType = resolveNotificationTypeForPhase(category, item.phase);
      const deduplicationKey = `task_${taskIdStr}_${recipientIdStr}_v${scheduleVersion}_${eventEpoch}_${item.phase}`;
      const saved = await this.upsertScheduledJob({
        recipientId: new Types.ObjectId(recipientIdStr),
        enquiryId: new Types.ObjectId(enquiryIdStr),
        taskId: new Types.ObjectId(taskIdStr),
        sourceCategory: category,
        timingPhase: item.phase,
        notificationType,
        scheduledAt: item.scheduledAt,
        eventAt,
        reminderOffsetMinutes: item.reminderOffsetMinutes,
        scheduleVersion,
        deduplicationKey,
        metadata: {
          purpose: task.purpose || 'CALL',
          customerName: customerName || 'Lead',
          followUpTime: task.followUpTime || formatIstTimeLabel(eventAt)
        }
      });
      if (saved) createdCount += 1;
    }

    return createdCount;
  }

  /**
   * Reschedules a FollowUpTask cleanly: cancels all old jobs and schedules fresh versioned jobs.
   */
  async rescheduleJobsForTask(input: ScheduleTaskJobsInput): Promise<number> {
    const taskIdStr = input.task._id.toString();
    const now = input.now ?? new Date();
    const latestJob = await ScheduledNotificationJob.findOne({ taskId: new Types.ObjectId(taskIdStr) })
      .sort({ scheduleVersion: -1 })
      .select('scheduleVersion')
      .lean();
    const nextVersion = input.scheduleVersion ?? ((latestJob?.scheduleVersion || 1) + 1);
    await this.cancelJobsForTask(taskIdStr, 'TASK_RESCHEDULED', now);
    return this.scheduleJobsForTask({
      ...input,
      scheduleVersion: nextVersion,
      now
    });
  }

  /**
   * Reassigns active scheduled follow-up jobs when lead ownership changes.
   */
  async onLeadOwnershipChanged(params: {
    enquiryId: string;
    previousOwnerId?: string | null;
    newOwnerId?: string | null;
    customerName?: string;
    now?: Date;
  }): Promise<void> {
    if (!isDbOrMockAvailable(ScheduledNotificationJob)) return;
    const now = params.now ?? new Date();
    const enquiryObjId = Types.ObjectId.isValid(params.enquiryId)
      ? new Types.ObjectId(params.enquiryId)
      : null;
    if (!enquiryObjId) return;

    if (params.previousOwnerId && Types.ObjectId.isValid(params.previousOwnerId)) {
      await this.cancelPendingJobsByFilter(
        {
          enquiryId: enquiryObjId,
          recipientId: new Types.ObjectId(params.previousOwnerId)
        },
        'LEAD_REASSIGNED',
        now
      );
    }

    if (params.newOwnerId && Types.ObjectId.isValid(params.newOwnerId)) {
      const pendingTasks = (await FollowUpTask.find({
        enquiryId: enquiryObjId,
        status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] }
      })) as IFollowUpTask[];

      for (const task of pendingTasks) {
        if (task.assignedTo?.toString() !== params.newOwnerId) {
          task.assignedTo = new Types.ObjectId(params.newOwnerId);
          await task.save().catch(() => {});
        }
        await this.rescheduleJobsForTask({
          task,
          customerName: params.customerName,
          now
        });
      }
    }
  }

  /**
   * Schedules advance and due-time durable jobs for a PersonalReminder.
   */
  async scheduleJobsForPersonalReminder(input: ScheduleReminderJobsInput): Promise<number> {
    if (!isDbOrMockAvailable(ScheduledNotificationJob)) return 0;

    const { reminder } = input;
    const now = input.now ?? new Date();
    const reminderIdStr = reminder._id.toString();
    const ownerIdStr = reminder.ownerId.toString();
    if (!Types.ObjectId.isValid(reminderIdStr) || !Types.ObjectId.isValid(ownerIdStr)) return 0;
    if (reminder.status !== 'PENDING') return 0;

    const scheduleVersion = reminder.scheduleVersion || 1;
    await ScheduledNotificationJob.updateMany(
      {
        reminderId: new Types.ObjectId(reminderIdStr),
        status: { $in: ['PENDING', 'PROCESSING'] },
        scheduleVersion: { $lt: scheduleVersion }
      },
      {
        $set: {
          status: 'CANCELLED',
          cancelReason: 'REMINDER_RESCHEDULED',
          processedAt: now,
          lockedAt: null,
          lockExpiresAt: null,
          expiresAt: this.buildTerminalExpiresAt(now)
        }
      }
    ).catch(() => {});

    const plan = computeReminderJobTimestamps({
      eventAt: new Date(reminder.reminderAt),
      notifyBeforeMinutes:
        typeof reminder.notifyBeforeMinutes === 'number'
          ? reminder.notifyBeforeMinutes
          : DEFAULT_REMINDER_OFFSET_MINUTES,
      now,
      includeOverdue: false // Personal reminders follow their own completion rules
    });

    const eventEpoch = new Date(reminder.reminderAt).getTime();
    let createdCount = 0;

    for (const item of plan) {
      const notificationType = resolveNotificationTypeForPhase('PERSONAL_REMINDER', item.phase);
      const deduplicationKey = `rem_${reminderIdStr}_${ownerIdStr}_v${scheduleVersion}_${eventEpoch}_${item.phase}`;
      const saved = await this.upsertScheduledJob({
        recipientId: new Types.ObjectId(ownerIdStr),
        enquiryId: reminder.relatedEnquiryId || null,
        reminderId: new Types.ObjectId(reminderIdStr),
        sourceCategory: 'PERSONAL_REMINDER',
        timingPhase: item.phase,
        notificationType,
        scheduledAt: item.scheduledAt,
        eventAt: new Date(reminder.reminderAt),
        reminderOffsetMinutes: item.reminderOffsetMinutes,
        scheduleVersion,
        deduplicationKey,
        metadata: {
          title: reminder.title,
          description: reminder.description || '',
          reminderType: reminder.reminderType || 'GENERAL',
          priority: reminder.priority || 'NORMAL',
          relatedCustomerName: reminder.relatedCustomerName || null,
          reminderTime: reminder.reminderTime || formatIstTimeLabel(new Date(reminder.reminderAt))
        }
      });
      if (saved) createdCount += 1;
    }

    return createdCount;
  }

  /**
   * Schedules a durable 1-minute test reminder job executed by the real background scheduler.
   */
  async scheduleOneMinuteTestReminder(userId: string, now: Date = new Date()): Promise<IScheduledNotificationJob | null> {
    if (!Types.ObjectId.isValid(userId) || !isDbOrMockAvailable(ScheduledNotificationJob)) {
      return null;
    }
    const scheduledAt = new Date(now.getTime() + 60_000);
    const deduplicationKey = `test_rem_${userId}_${scheduledAt.getTime()}_${crypto.randomBytes(3).toString('hex')}`;

    return this.upsertScheduledJob({
      recipientId: new Types.ObjectId(userId),
      sourceCategory: 'TEST_REMINDER',
      timingPhase: 'DUE',
      notificationType: 'TEST_NOTIFICATION',
      scheduledAt,
      eventAt: scheduledAt,
      reminderOffsetMinutes: 0,
      scheduleVersion: 1,
      deduplicationKey,
      metadata: {
        isTestReminder: true,
        requestedAt: now.toISOString()
      }
    });
  }

  /**
   * Recovers abandoned PROCESSING locks and atomically claims/executes due ScheduledNotificationJobs.
   */
  async processDueJobs(options?: {
    now?: Date;
    workerId?: string;
    batchSize?: number;
  }): Promise<{
    claimed: number;
    sent: number;
    skipped: number;
    failed: number;
    retried: number;
    recoveredLocks: number;
  }> {
    const now = options?.now ?? new Date();
    const workerId = options?.workerId || this.defaultWorkerId;
    const batchSize = Math.max(1, Math.min(200, options?.batchSize || 50));

    if (!isDbOrMockAvailable(ScheduledNotificationJob)) {
      return { claimed: 0, sent: 0, skipped: 0, failed: 0, retried: 0, recoveredLocks: 0 };
    }

    let recoveredLocks = 0;
    try {
      const recovered = await ScheduledNotificationJob.updateMany(
        {
          status: 'PROCESSING',
          lockExpiresAt: { $lte: now }
        },
        {
          $set: {
            status: 'PENDING',
            lockedAt: null,
            lockExpiresAt: null,
            workerId: null
          }
        }
      );
      recoveredLocks = recovered.modifiedCount || 0;
    } catch {
      // Non-fatal recovery check
    }

    let claimed = 0;
    let sent = 0;
    let skipped = 0;
    let failed = 0;
    let retried = 0;

    for (let i = 0; i < batchSize; i++) {
      const lockExpiresAt = new Date(now.getTime() + LOCK_DURATION_MS);
      const job = (await ScheduledNotificationJob.findOneAndUpdate(
        {
          status: 'PENDING',
          scheduledAt: { $lte: now },
          $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }]
        },
        {
          $set: {
            status: 'PROCESSING',
            lockedAt: now,
            lockExpiresAt,
            workerId
          }
        },
        {
          sort: { scheduledAt: 1, createdAt: 1 },
          new: true
        }
      )) as IScheduledNotificationJob | null;

      if (!job) break;
      claimed += 1;

      const outcome = await this.executeClaimedJob(job, now);
      if (outcome === 'SENT') sent += 1;
      else if (outcome === 'SKIPPED') skipped += 1;
      else if (outcome === 'RETRIED') retried += 1;
      else failed += 1;
    }

    return { claimed, sent, skipped, failed, retried, recoveredLocks };
  }

  private async markJobTerminal(
    jobId: Types.ObjectId,
    status: 'SENT' | 'SKIPPED' | 'CANCELLED' | 'FAILED',
    now: Date,
    extra: { cancelReason?: string; lastError?: string; attemptCount?: number } = {}
  ): Promise<void> {
    await ScheduledNotificationJob.updateOne(
      { _id: jobId },
      {
        $set: {
          status,
          processedAt: now,
          ...(status === 'SENT' ? { sentAt: now } : {}),
          ...(extra.cancelReason ? { cancelReason: extra.cancelReason } : {}),
          ...(extra.lastError ? { lastError: extra.lastError } : {}),
          ...(typeof extra.attemptCount === 'number' ? { attemptCount: extra.attemptCount } : {}),
          lockedAt: null,
          lockExpiresAt: null,
          workerId: null,
          nextRetryAt: null,
          expiresAt: this.buildTerminalExpiresAt(now)
        }
      }
    );
  }

  private async executeClaimedJob(
    job: IScheduledNotificationJob,
    now: Date
  ): Promise<'SENT' | 'SKIPPED' | 'RETRIED' | 'FAILED'> {
    try {
      const recipientIdStr = job.recipientId.toString();
      const user = await User.findById(recipientIdStr).select('_id role isActive name').lean();
      if (!user || user.isActive === false) {
        await this.markJobTerminal(job._id as Types.ObjectId, 'SKIPPED', now, {
          cancelReason: 'RECIPIENT_INACTIVE_OR_MISSING'
        });
        return 'SKIPPED';
      }

      if (job.sourceCategory === 'DAILY_WORK_REPORT_REMINDER') {
        const reportDate = String(job.metadata?.reportDate || getIstDateKey(job.eventAt));
        const currentIstDate = getIstDateKey(now);
        // Never send reminders after the applicable reporting day has ended
        if (currentIstDate !== reportDate) {
          await this.markJobTerminal(job._id as Types.ObjectId, 'SKIPPED', now, {
            cancelReason: 'REPORT_DAY_ENDED'
          });
          return 'SKIPPED';
        }

        // Recheck submission status immediately before dispatch
        if (isDbOrMockAvailable(DailyWorkReport)) {
          let reportQuery: any = DailyWorkReport.findOne({
            employeeId: new Types.ObjectId(recipientIdStr),
            reportDate
          });
          if (typeof reportQuery?.select === 'function') {
            reportQuery = reportQuery.select('status');
          }
          if (typeof reportQuery?.lean === 'function') {
            reportQuery = reportQuery.lean();
          }
          const latestReport = await reportQuery;
          if (latestReport?.status === 'SUBMITTED') {
            await this.markJobTerminal(job._id as Types.ObjectId, 'SKIPPED', now, {
              cancelReason: 'REPORT_ALREADY_SUBMITTED'
            });
            return 'SKIPPED';
          }
        }

        const created = await notificationService.createNotification({
          recipient: recipientIdStr,
          type: 'DAILY_WORK_REPORT_REMINDER',
          title: 'Daily Work Report Pending',
          message: 'Please submit your daily work report for today before the end of the day.',
          entityType: 'DAILY_WORK_REPORT',
          priority: 'HIGH',
          link: buildDailyWorkReportRoute(user.role, {
            tab: 'my-report',
            date: reportDate
          }),
          scheduledAt: job.scheduledAt,
          idempotencyKey: `daily_report_reminder_${recipientIdStr}_${reportDate}`,
          metadata: {
            eventType: 'DAILY_WORK_REPORT_REMINDER',
            reportDate,
            employeeId: recipientIdStr
          }
        });
        if (!created) {
          throw new Error('Daily work report reminder notification creation returned null');
        }
        await this.markJobTerminal(job._id as Types.ObjectId, 'SENT', now);
        return 'SENT';
      }

      if (job.sourceCategory === 'TEST_REMINDER') {
        const created = await notificationService.createNotification({
          recipient: recipientIdStr,
          type: 'TEST_NOTIFICATION',
          title: '1-Minute Test Reminder Delivered',
          message: `Scheduled push test completed cleanly at ${formatIstTimeLabel(now)} IST.`,
          entityType: 'SYSTEM',
          priority: 'HIGH',
          link: '/notifications',
          scheduledAt: job.scheduledAt,
          idempotencyKey: `job_${job.deduplicationKey}`,
          metadata: {
            jobId: (job._id as Types.ObjectId).toString(),
            scheduledAt: job.scheduledAt.toISOString(),
            dispatchedAt: now.toISOString()
          }
        });
        if (!created) {
          throw new Error('Test reminder notification creation returned null');
        }
        await this.markJobTerminal(job._id as Types.ObjectId, 'SENT', now);
        return 'SENT';
      }

      if (job.sourceCategory === 'PERSONAL_REMINDER' && job.reminderId) {
        const reminder = (await PersonalReminder.findById(job.reminderId)) as IPersonalReminder | null;
        if (
          !reminder ||
          reminder.isDeleted ||
          reminder.status !== 'PENDING' ||
          reminder.ownerId.toString() !== recipientIdStr ||
          (reminder.scheduleVersion || 1) !== (job.scheduleVersion || 1)
        ) {
          await this.markJobTerminal(job._id as Types.ObjectId, 'SKIPPED', now, {
            cancelReason: 'REMINDER_STALE_COMPLETED_OR_DELETED'
          });
          return 'SKIPPED';
        }

        const timeLabel = reminder.reminderTime || formatIstTimeLabel(reminder.reminderAt);
        const isDue = job.timingPhase === 'DUE';
        const title = isDue
          ? `Reminder Due: ${reminder.title}`
          : `${reminder.title} in ${Math.max(1, job.reminderOffsetMinutes)} Minutes`;
        const message = isDue
          ? `Personal reminder "${reminder.title}" is due now (${timeLabel} IST).${
              reminder.description ? ` ${reminder.description}` : ''
            }`
          : `Upcoming reminder "${reminder.title}" is scheduled at ${timeLabel} IST.${
              reminder.relatedCustomerName ? ` Lead: ${reminder.relatedCustomerName}.` : ''
            }`;

        const link = reminder.relatedEnquiryId
          ? buildLeadDetailRoute(user.role, reminder.relatedEnquiryId)
          : '/reminders';

        const created = await notificationService.createNotification({
          recipient: recipientIdStr,
          type: job.notificationType,
          title,
          message,
          relatedEnquiryId: reminder.relatedEnquiryId || null,
          relatedCustomerName: reminder.relatedCustomerName || null,
          entityType: 'PERSONAL_REMINDER',
          entityId: reminder._id as Types.ObjectId,
          priority: reminder.priority === 'URGENT' ? 'URGENT' : isDue ? 'HIGH' : 'NORMAL',
          link,
          scheduledAt: job.scheduledAt,
          idempotencyKey: `job_${job.deduplicationKey}`,
          metadata: {
            reminderId: (reminder._id as Types.ObjectId).toString(),
            timingPhase: job.timingPhase,
            reminderAt: reminder.reminderAt.toISOString(),
            reminderTimeIst: timeLabel
          }
        });
        if (!created) {
          throw new Error('Personal reminder notification creation returned null');
        }

        // Advance recurring reminders when the DUE phase completes
        if (isDue && reminder.repeatFrequency && reminder.repeatFrequency !== 'ONCE') {
          const nextSchedule = advanceRecurringIstSchedule(
            reminder.reminderDate,
            reminder.reminderTime,
            reminder.repeatFrequency
          );
          if (nextSchedule) {
            reminder.reminderDate = nextSchedule.reminderDate;
            reminder.reminderTime = nextSchedule.reminderTime;
            reminder.reminderAt = nextSchedule.reminderAt;
            reminder.scheduleVersion = (reminder.scheduleVersion || 1) + 1;
            await reminder.save();
            await this.scheduleJobsForPersonalReminder({ reminder, now });
          }
        }

        await this.markJobTerminal(job._id as Types.ObjectId, 'SENT', now);
        return 'SENT';
      }

      // Actionable CRM FollowUpTask / Meeting / Site Visit / Callback
      if (job.taskId) {
        const task = (await FollowUpTask.findById(job.taskId).lean()) as IFollowUpTask | null;
        if (!task || !['PENDING', 'IN_PROGRESS', 'RESCHEDULED'].includes(task.status)) {
          await this.markJobTerminal(job._id as Types.ObjectId, 'SKIPPED', now, {
            cancelReason: `TASK_NOT_PENDING_${task?.status || 'MISSING'}`
          });
          return 'SKIPPED';
        }

        if (task.assignedTo?.toString() !== recipientIdStr) {
          await this.markJobTerminal(job._id as Types.ObjectId, 'SKIPPED', now, {
            cancelReason: 'TASK_OWNER_CHANGED'
          });
          return 'SKIPPED';
        }

        const liveEventAt = zonedDateTimeToUtcDate(
          task.followUpDate,
          task.followUpTime,
          CRM_BUSINESS_TIMEZONE
        );
        if (!liveEventAt || Math.abs(liveEventAt.getTime() - job.eventAt.getTime()) > 60_000) {
          await this.markJobTerminal(job._id as Types.ObjectId, 'SKIPPED', now, {
            cancelReason: 'TASK_TIME_RESCHEDULED'
          });
          return 'SKIPPED';
        }

        const enquiry = await Enquiry.findById(task.enquiryId)
          .select('_id name projectName currentStage status isDoNotContact assignedTo dealDone')
          .lean();

        if (
          !enquiry ||
          CLOSED_ENQUIRY_STATUSES.has(String(enquiry.status || '').toUpperCase()) ||
          enquiry.isDoNotContact ||
          enquiry.dealDone?.isConfirmed
        ) {
          await this.markJobTerminal(job._id as Types.ObjectId, 'SKIPPED', now, {
            cancelReason: 'ENQUIRY_CLOSED_OR_DNC'
          });
          return 'SKIPPED';
        }

        const timeLabel = task.followUpTime || formatIstTimeLabel(job.eventAt);
        const categoryNoun =
          job.sourceCategory === 'MEETING'
            ? 'Meeting'
            : job.sourceCategory === 'SITE_VISIT'
              ? 'Site Visit'
              : job.sourceCategory === 'CALLBACK'
                ? 'Callback'
                : 'Follow-up';

        let title = `${categoryNoun} Reminder`;
        let message = `Scheduled ${categoryNoun.toLowerCase()} with "${enquiry.name}" at ${timeLabel} IST.`;
        let priority: 'HIGH' | 'URGENT' = 'HIGH';

        if (job.timingPhase === 'ADVANCE') {
          const minsLabel =
            job.reminderOffsetMinutes === 1440
              ? '1 Day'
              : job.reminderOffsetMinutes === 60
                ? '1 Hour'
                : `${Math.max(1, job.reminderOffsetMinutes)} Minutes`;
          title = `${categoryNoun} in ${minsLabel}`;
          message = `Your scheduled ${categoryNoun.toLowerCase()} for "${enquiry.name}" is due at ${timeLabel} IST. Tap to open the lead.`;
        } else if (job.timingPhase === 'DUE') {
          title = `${categoryNoun} Due Now`;
          message = `Your scheduled ${categoryNoun.toLowerCase()} for "${enquiry.name}" (${timeLabel} IST) is due now.`;
        } else {
          title = `Overdue ${categoryNoun} Alert`;
          message = `Action needed: Your ${categoryNoun.toLowerCase()} for "${enquiry.name}" (${timeLabel} IST) is overdue.`;
          priority = 'URGENT';
        }

        const taskIdStr = job.taskId.toString();
        const link = buildLeadDetailRoute(user.role, enquiry._id);
        const created = await notificationService.createNotification({
          recipient: recipientIdStr,
          type: job.notificationType,
          title,
          message,
          relatedEnquiryId: enquiry._id,
          relatedCustomerName: enquiry.name,
          relatedStage: enquiry.currentStage || 'FOLLOW_UP',
          entityType: 'FOLLOW_UP_TASK',
          entityId: job.taskId,
          priority,
          link,
          scheduledAt: job.scheduledAt,
          idempotencyKey: `job_${job.deduplicationKey}`,
          metadata: {
            taskId: taskIdStr,
            timingPhase: job.timingPhase,
            sourceCategory: job.sourceCategory,
            eventAt: job.eventAt.toISOString(),
            eventTimeIst: timeLabel,
            reminderOffsetMinutes: job.reminderOffsetMinutes,
            ownerId: recipientIdStr,
            ownerName: user.name
          }
        });
        if (!created) {
          throw new Error('Follow-up reminder notification creation returned null');
        }

        // Phase 1 Rule E: Overdue alerts (+15m) also notify authorized reporting hierarchy and active Admins
        if (job.timingPhase === 'OVERDUE') {
          try {
            const supRecipients = await notificationService.resolveEventRecipients({
              actor: { id: recipientIdStr, name: user.name || 'Employee', role: user.role },
              enquiry: {
                _id: enquiry._id,
                assignedTo: recipientIdStr,
                managerId: (enquiry as any).managerId
              },
              subjectUserId: recipientIdStr,
              includeActorHierarchy: false,
              includeSubjectHierarchy: true,
              includeActiveAdmins: true
            });
            const ownerDisplayName = user.name || 'Assigned Agent';
            await Promise.allSettled(
              supRecipients
                .filter((rec) => rec.id !== recipientIdStr)
                .map((sup) =>
                  notificationService.createNotification({
                    recipient: sup.id,
                    type: job.notificationType,
                    title: `Overdue ${categoryNoun}: ${enquiry.name}`,
                    message: `${ownerDisplayName}'s scheduled ${categoryNoun.toLowerCase()} for "${enquiry.name}" (${timeLabel} IST) is overdue.`,
                    relatedEnquiryId: enquiry._id,
                    relatedCustomerName: enquiry.name,
                    relatedStage: enquiry.currentStage || 'FOLLOW_UP',
                    entityType: 'FOLLOW_UP_TASK',
                    entityId: job.taskId,
                    priority: 'URGENT',
                    link: buildLeadDetailRoute(sup.role, enquiry._id),
                    scheduledAt: job.scheduledAt,
                    idempotencyKey: `job_${job.deduplicationKey}_sup_${sup.id}`,
                    metadata: {
                      taskId: taskIdStr,
                      timingPhase: job.timingPhase,
                      sourceCategory: job.sourceCategory,
                      eventAt: job.eventAt.toISOString(),
                      eventTimeIst: timeLabel,
                      ownerId: recipientIdStr,
                      ownerName: ownerDisplayName,
                      isSupervisorSummary: true
                    }
                  })
                )
            );
          } catch {
            // Non-blocking escalation: primary owner alert succeeded
          }
        }

        await this.markJobTerminal(job._id as Types.ObjectId, 'SENT', now);
        return 'SENT';
      }

      await this.markJobTerminal(job._id as Types.ObjectId, 'SKIPPED', now, {
        cancelReason: 'UNKNOWN_JOB_TARGET'
      });
      return 'SKIPPED';
    } catch (err: unknown) {
      const nextAttempts = (job.attemptCount || 0) + 1;
      const errMessage = sanitizeErrorMessage(err);
      if (nextAttempts >= (job.maxAttempts || 5)) {
        await this.markJobTerminal(job._id as Types.ObjectId, 'FAILED', now, {
          lastError: errMessage,
          attemptCount: nextAttempts
        });
        return 'FAILED';
      }
      const delaySec =
        RETRY_BACKOFF_SECONDS[Math.min(nextAttempts - 1, RETRY_BACKOFF_SECONDS.length - 1)];
      await ScheduledNotificationJob.updateOne(
        { _id: job._id },
        {
          $set: {
            status: 'PENDING',
            attemptCount: nextAttempts,
            nextRetryAt: new Date(now.getTime() + delaySec * 1000),
            lastError: errMessage,
            lockedAt: null,
            lockExpiresAt: null,
            workerId: null
          }
        }
      );
      return 'RETRIED';
    }
  }

  /**
   * Returns live job queue telemetry for Admin diagnostics.
   */
  async getJobQueueStats(now: Date = new Date()): Promise<{
    pendingJobs: number;
    processingJobs: number;
    failedJobs: number;
    delayedJobs: number;
    sentLast24h: number;
  }> {
    if (!isDbOrMockAvailable(ScheduledNotificationJob)) {
      return {
        pendingJobs: 0,
        processingJobs: 0,
        failedJobs: 0,
        delayedJobs: 0,
        sentLast24h: 0
      };
    }

    const delayedCutoff = new Date(now.getTime() - 60_000);
    const last24h = new Date(now.getTime() - 24 * 60 * 60_000);

    const [pendingJobs, processingJobs, failedJobs, delayedJobs, sentLast24h] = await Promise.all([
      ScheduledNotificationJob.countDocuments({ status: 'PENDING' }),
      ScheduledNotificationJob.countDocuments({ status: 'PROCESSING' }),
      ScheduledNotificationJob.countDocuments({ status: 'FAILED' }),
      ScheduledNotificationJob.countDocuments({
        status: 'PENDING',
        scheduledAt: { $lte: delayedCutoff }
      }),
      ScheduledNotificationJob.countDocuments({
        status: 'SENT',
        sentAt: { $gte: last24h }
      })
    ]);

    return { pendingJobs, processingJobs, failedJobs, delayedJobs, sentLast24h };
  }
}

export const notificationJobService = new NotificationJobService();
