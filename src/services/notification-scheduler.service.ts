import mongoose from 'mongoose';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { Notification } from '../models/notification.model.js';
import { User } from '../models/user.model.js';
import { env } from '../config/env.js';
import { sanitizeErrorMessage } from '../config/db.js';
import { notificationService } from './notification.service.js';
import { fcmDispatchService } from './fcm-dispatch.service.js';

const SCHEDULER_INTERVAL_MS = 60_000;
const UPCOMING_REMINDER_WINDOW_MS = 30 * 60_000; // Next 30 minutes
const OVERDUE_GRACE_MS = 15 * 60_000; // Trigger overdue after 15m past due
const SLA_ESCALATION_AGE_MS = 24 * 60 * 60_000; // 24 hours unattended escalation

interface ActiveTaskCandidate {
  _id: mongoose.Types.ObjectId;
  enquiryId: mongoose.Types.ObjectId;
  assignedTo: mongoose.Types.ObjectId;
  purpose?: string;
  followUpDate: Date;
  followUpTime?: string;
  status: string;
}

export class NotificationSchedulerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private isTickRunning = false;

  start(): void {
    const explicitlyDisabled = env.NOTIFICATION_SCHEDULER_ENABLED === 'false';
    if (explicitlyDisabled || (env.NODE_ENV === 'test' && env.NOTIFICATION_SCHEDULER_ENABLED !== 'true')) {
      return;
    }
    if (this.timer) {
      return;
    }

    this.timer = setInterval(() => {
      void this.runCycle();
    }, SCHEDULER_INTERVAL_MS);

    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }

    console.log('[NotificationScheduler] Background reminder/overdue/retry scheduler active (60s interval).');
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    fcmDispatchService.clearPendingTimers();
  }

  /**
   * Executes one bounded reminder, overdue/SLA scan, and failed-push retry sweep.
   * Safe for concurrent multi-instance servers thanks to deterministic idempotencyKeys.
   */
  async runCycle(referenceNow: Date = new Date()): Promise<{
    remindersDispatched: number;
    overdueDispatched: number;
    escalationsDispatched: number;
    retriesProcessed: number;
  }> {
    if (this.isTickRunning) {
      return {
        remindersDispatched: 0,
        overdueDispatched: 0,
        escalationsDispatched: 0,
        retriesProcessed: 0
      };
    }

    const isConnected =
      mongoose.connection.readyState === 1 &&
      Boolean((mongoose.connection as { db?: unknown }).db);
    if (!isConnected) {
      return {
        remindersDispatched: 0,
        overdueDispatched: 0,
        escalationsDispatched: 0,
        retriesProcessed: 0
      };
    }

    this.isTickRunning = true;
    try {
      const [remindersDispatched, overdueStats, retriesProcessed] = await Promise.all([
        this.scanUpcomingReminders(referenceNow),
        this.scanOverdueAndSlaEscalations(referenceNow),
        this.retryDueFailedNotifications(referenceNow)
      ]);

      return {
        remindersDispatched,
        overdueDispatched: overdueStats.overdueDispatched,
        escalationsDispatched: overdueStats.escalationsDispatched,
        retriesProcessed
      };
    } catch (err: unknown) {
      console.warn('[NotificationScheduler] Cycle warning:', sanitizeErrorMessage(err));
      return {
        remindersDispatched: 0,
        overdueDispatched: 0,
        escalationsDispatched: 0,
        retriesProcessed: 0
      };
    } finally {
      this.isTickRunning = false;
    }
  }

  private async scanUpcomingReminders(now: Date): Promise<number> {
    const windowEnd = new Date(now.getTime() + UPCOMING_REMINDER_WINDOW_MS);
    const dueTasks = (await FollowUpTask.find({
      status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] },
      followUpDate: { $gte: now, $lte: windowEnd }
    })
      .select('_id enquiryId assignedTo purpose followUpDate followUpTime status')
      .limit(100)
      .lean()) as unknown as ActiveTaskCandidate[];

    if (!dueTasks || dueTasks.length === 0) return 0;

    const enquiryIds = Array.from(new Set(dueTasks.map((t) => t.enquiryId.toString()))).map(
      (id) => new mongoose.Types.ObjectId(id)
    );
    const activeEnquiries = await Enquiry.find({
      _id: { $in: enquiryIds },
      status: 'ACTIVE',
      isDoNotContact: { $ne: true }
    })
      .select('_id name projectName currentStage assignedTo')
      .lean();
    const enqMap = new Map(activeEnquiries.map((e) => [e._id.toString(), e]));

    let dispatched = 0;
    const slotKey = now.toISOString().slice(0, 13); // hourly bucket prevents repeat floods

    for (const task of dueTasks) {
      const enq = enqMap.get(task.enquiryId.toString());
      if (!enq) continue;

      const targetUserId = task.assignedTo?.toString() || enq.assignedTo?.toString();
      if (!targetUserId) continue;

      const isSiteOrMeeting = task.purpose === 'MEETING' || task.purpose === 'SITE_VISIT';
      await notificationService.createNotification({
        recipient: targetUserId,
        type: isSiteOrMeeting ? 'FOLLOW_UP_REMINDER' : 'TASK_DEADLINE_APPROACHING',
        title: isSiteOrMeeting ? 'Upcoming Follow-up Reminder' : 'Task Deadline Approaching',
        message: `Reminder: ${task.purpose || 'Follow-up'} with "${enq.name}" is scheduled shortly${task.followUpTime ? ` (${task.followUpTime})` : ''}.`,
        relatedEnquiryId: enq._id,
        relatedCustomerName: enq.name,
        relatedStage: enq.currentStage || 'FOLLOW_UP',
        entityType: 'FOLLOW_UP_TASK',
        entityId: task._id,
        priority: 'HIGH',
        link: `/sales/leads/${enq._id.toString()}/workflow`,
        idempotencyKey: `upcoming_${task._id.toString()}_${targetUserId}_${slotKey}`
      });
      dispatched += 1;
    }

    return dispatched;
  }

  private async scanOverdueAndSlaEscalations(
    now: Date
  ): Promise<{ overdueDispatched: number; escalationsDispatched: number }> {
    const overdueCutoff = new Date(now.getTime() - OVERDUE_GRACE_MS);
    const slaCutoff = new Date(now.getTime() - SLA_ESCALATION_AGE_MS);

    const overdueTasks = (await FollowUpTask.find({
      status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] },
      followUpDate: { $lt: overdueCutoff }
    })
      .select('_id enquiryId assignedTo purpose followUpDate followUpTime status')
      .sort({ followUpDate: 1 })
      .limit(100)
      .lean()) as unknown as ActiveTaskCandidate[];

    if (!overdueTasks || overdueTasks.length === 0) {
      return { overdueDispatched: 0, escalationsDispatched: 0 };
    }

    const enquiryIds = Array.from(new Set(overdueTasks.map((t) => t.enquiryId.toString()))).map(
      (id) => new mongoose.Types.ObjectId(id)
    );
    const activeEnquiries = await Enquiry.find({
      _id: { $in: enquiryIds },
      status: 'ACTIVE',
      isDoNotContact: { $ne: true },
      'dealDone.isConfirmed': { $ne: true }
    })
      .select('_id name projectName currentStage assignedTo managerId')
      .lean();
    const enqMap = new Map(activeEnquiries.map((e) => [e._id.toString(), e]));

    const dayKey = now.toISOString().slice(0, 10);
    let overdueDispatched = 0;
    let escalationsDispatched = 0;

    for (const task of overdueTasks) {
      const enq = enqMap.get(task.enquiryId.toString());
      if (!enq) continue;

      const ownerId = task.assignedTo?.toString() || enq.assignedTo?.toString();
      if (!ownerId) continue;

      await notificationService.createNotification({
        recipient: ownerId,
        type: 'TASK_OVERDUE',
        title: 'Task Overdue',
        message: `Action required: Follow-up task (${task.purpose || 'CALL'}) for "${enq.name}" is overdue.`,
        relatedEnquiryId: enq._id,
        relatedCustomerName: enq.name,
        relatedStage: enq.currentStage || 'FOLLOW_UP',
        entityType: 'FOLLOW_UP_TASK',
        entityId: task._id,
        priority: 'URGENT',
        link: `/sales/leads/${enq._id.toString()}/workflow`,
        idempotencyKey: `task_overdue_${task._id.toString()}_${ownerId}_${dayKey}`
      });
      overdueDispatched += 1;

      if (new Date(task.followUpDate) < slaCutoff) {
        const supervisorIds = await this.resolveTeamSupervisors(ownerId, enq.managerId?.toString());
        for (const supId of supervisorIds) {
          await notificationService.createNotification({
            recipient: supId,
            type: 'SLA_BREACH',
            title: 'SLA Escalation: Overdue Follow-up',
            message: `High-priority escalation: Lead "${enq.name}" has an overdue follow-up exceeding 24 hours.`,
            relatedEnquiryId: enq._id,
            relatedCustomerName: enq.name,
            relatedStage: enq.currentStage || 'FOLLOW_UP',
            entityType: 'ENQUIRY',
            entityId: enq._id,
            priority: 'URGENT',
            link: `/sales/leads/${enq._id.toString()}/workflow`,
            idempotencyKey: `sla_breach_${enq._id.toString()}_${supId}_${dayKey}`
          });
          escalationsDispatched += 1;
        }
      }
    }

    return { overdueDispatched, escalationsDispatched };
  }

  private async resolveTeamSupervisors(
    agentId: string,
    fallbackManagerId?: string
  ): Promise<string[]> {
    const ids = new Set<string>();
    const agent = await User.findById(agentId).select('managerId isActive').lean();
    let supId = agent?.managerId ? agent.managerId.toString() : fallbackManagerId;
    let hops = 0;

    while (supId && hops < 2) {
      if (ids.has(supId)) break;
      const sup = await User.findById(supId).select('_id role isActive managerId').lean();
      if (!sup || sup.isActive === false) break;
      if (sup.role === 'TEAM_LEADER' || sup.role === 'MANAGER' || sup.role === 'ADMIN') {
        ids.add(sup._id.toString());
      }
      supId = sup.managerId ? sup.managerId.toString() : undefined;
      hops += 1;
    }

    return Array.from(ids);
  }

  private async retryDueFailedNotifications(now: Date): Promise<number> {
    const due = await Notification.find({
      deliveryStatus: { $in: ['FAILED', 'PARTIAL'] },
      nextRetryAt: { $lte: now },
      deliveryAttempts: { $lt: 3 }
    })
      .select('_id deliveryAttempts')
      .limit(50)
      .lean();

    if (!due || due.length === 0) return 0;

    let count = 0;
    for (const row of due) {
      await fcmDispatchService.dispatchNotificationById(row._id.toString(), {
        attempt: (row.deliveryAttempts || 0) + 1
      });
      count += 1;
    }
    return count;
  }
}

export const notificationSchedulerService = new NotificationSchedulerService();
