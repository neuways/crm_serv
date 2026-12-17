import mongoose from 'mongoose';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { Notification } from '../models/notification.model.js';
import { ScheduledNotificationJob } from '../models/scheduled-notification-job.model.js';
import { User } from '../models/user.model.js';
import { env } from '../config/env.js';
import { getFirebaseHealthStatus } from '../config/firebase.js';
import { sanitizeErrorMessage } from '../config/db.js';
import { buildLeadDetailRoute } from '../utils/notification-routes.js';
import { notificationService } from './notification.service.js';
import { fcmDispatchService } from './fcm-dispatch.service.js';
import { notificationJobService } from './notification-job.service.js';
import { dailyWorkReportService } from './daily-work-report.service.js';

const DEFAULT_SCHEDULER_INTERVAL_MS = 20_000;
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

export interface SchedulerCycleSummary {
  jobsClaimed: number;
  jobsSent: number;
  jobsSkipped: number;
  jobsRetried: number;
  jobsFailed: number;
  recoveredLocks: number;
  remindersDispatched: number;
  overdueDispatched: number;
  escalationsDispatched: number;
  retriesProcessed: number;
}

export class NotificationSchedulerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private isTickRunning = false;
  private lastHeartbeatAt: Date | null = null;
  private lastCycleDurationMs = 0;
  private cyclesCompleted = 0;
  private lastCycleError: string | null = null;
  private lastCycleSummary: SchedulerCycleSummary | null = null;
  private lastObservedLagMs = 0;
  private maxObservedLagMs = 0;
  private lastSleepDetectedAt: Date | null = null;

  getPollIntervalMs(): number {
    return env.SCHEDULER_POLL_INTERVAL_MS || DEFAULT_SCHEDULER_INTERVAL_MS;
  }

  start(): void {
    const explicitlyDisabled = env.NOTIFICATION_SCHEDULER_ENABLED === 'false';
    if (explicitlyDisabled || (env.NODE_ENV === 'test' && env.NOTIFICATION_SCHEDULER_ENABLED !== 'true')) {
      return;
    }
    if (this.timer) {
      return;
    }

    const intervalMs = this.getPollIntervalMs();
    this.timer = setInterval(() => {
      void this.runCycle();
    }, intervalMs);

    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }

    // Perform an initial non-blocking catch-up sweep shortly after boot
    const bootTimer = setTimeout(() => {
      void this.runCycle();
    }, 3_000);
    if (typeof bootTimer.unref === 'function') {
      bootTimer.unref();
    }

    console.log(
      `[NotificationScheduler] Durable reminder/overdue/retry scheduler active (${Math.round(
        intervalMs / 1000
      )}s interval).`
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    fcmDispatchService.clearPendingTimers();
  }

  /**
   * Executes one bounded due-job claim pass, overdue/SLA escalation reconciliation, and retry sweep.
   * Safe for concurrent multi-instance servers thanks to atomic findOneAndUpdate locks & idempotencyKeys.
   */
  async runCycle(referenceNow: Date = new Date()): Promise<SchedulerCycleSummary> {
    if (this.isTickRunning) {
      return {
        jobsClaimed: 0,
        jobsSent: 0,
        jobsSkipped: 0,
        jobsRetried: 0,
        jobsFailed: 0,
        recoveredLocks: 0,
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
        jobsClaimed: 0,
        jobsSent: 0,
        jobsSkipped: 0,
        jobsRetried: 0,
        jobsFailed: 0,
        recoveredLocks: 0,
        remindersDispatched: 0,
        overdueDispatched: 0,
        escalationsDispatched: 0,
        retriesProcessed: 0
      };
    }

    this.isTickRunning = true;
    const startedMs = Date.now();
    try {
      await Promise.allSettled([
        notificationJobService.ensureDailyWorkReportReminderJobs(referenceNow),
        dailyWorkReportService.finalizePastUnfinalizedReports(referenceNow)
      ]);

      const [jobStats, overdueStats, retriesProcessed] = await Promise.all([
        notificationJobService.processDueJobs({
          now: referenceNow,
          batchSize: env.SCHEDULER_BATCH_SIZE || 50
        }),
        this.scanOverdueAndSlaEscalations(referenceNow),
        this.retryDueFailedNotifications(referenceNow)
      ]);

      const summary: SchedulerCycleSummary = {
        jobsClaimed: jobStats.claimed,
        jobsSent: jobStats.sent,
        jobsSkipped: jobStats.skipped,
        jobsRetried: jobStats.retried,
        jobsFailed: jobStats.failed,
        recoveredLocks: jobStats.recoveredLocks,
        remindersDispatched: jobStats.sent,
        overdueDispatched: overdueStats.overdueDispatched,
        escalationsDispatched: overdueStats.escalationsDispatched,
        retriesProcessed
      };

      const prevHeartbeat = this.lastHeartbeatAt;
      const pollMs = this.getPollIntervalMs();
      const nowWall = new Date();
      const gapMs = prevHeartbeat ? nowWall.getTime() - prevHeartbeat.getTime() : 0;
      const lagMs = Math.max(0, gapMs - pollMs);
      this.lastObservedLagMs = lagMs;
      if (lagMs > this.maxObservedLagMs) {
        this.maxObservedLagMs = lagMs;
      }
      if (prevHeartbeat && gapMs > Math.max(120_000, pollMs * 4)) {
        this.lastSleepDetectedAt = nowWall;
        console.warn(
          `[NotificationScheduler] Delayed scheduler wakeup detected (${Math.round(
            gapMs / 1000
          )}s since previous heartbeat; possible instance sleep or event-loop stall).`
        );
      }

      this.lastHeartbeatAt = nowWall;
      this.lastCycleDurationMs = Date.now() - startedMs;
      this.cyclesCompleted += 1;
      this.lastCycleError = null;
      this.lastCycleSummary = summary;

      return summary;
    } catch (err: unknown) {
      const prevHeartbeat = this.lastHeartbeatAt;
      const pollMs = this.getPollIntervalMs();
      const nowWall = new Date();
      const gapMs = prevHeartbeat ? nowWall.getTime() - prevHeartbeat.getTime() : 0;
      const lagMs = Math.max(0, gapMs - pollMs);
      this.lastObservedLagMs = lagMs;
      if (lagMs > this.maxObservedLagMs) {
        this.maxObservedLagMs = lagMs;
      }
      if (prevHeartbeat && gapMs > Math.max(120_000, pollMs * 4)) {
        this.lastSleepDetectedAt = nowWall;
        console.warn(
          `[NotificationScheduler] Delayed scheduler wakeup detected (${Math.round(
            gapMs / 1000
          )}s since previous heartbeat; possible instance sleep or event-loop stall).`
        );
      }

      this.lastHeartbeatAt = nowWall;
      this.lastCycleDurationMs = Date.now() - startedMs;
      this.lastCycleError = sanitizeErrorMessage(err);
      console.warn('[NotificationScheduler] Cycle warning:', this.lastCycleError);
      return {
        jobsClaimed: 0,
        jobsSent: 0,
        jobsSkipped: 0,
        jobsRetried: 0,
        jobsFailed: 0,
        recoveredLocks: 0,
        remindersDispatched: 0,
        overdueDispatched: 0,
        escalationsDispatched: 0,
        retriesProcessed: 0
      };
    } finally {
      this.isTickRunning = false;
    }
  }

  async getDiagnostics(): Promise<Record<string, unknown>> {
    const [queueStats, firebaseHealth, reconciliation] = await Promise.all([
      notificationJobService.getJobQueueStats(),
      Promise.resolve(getFirebaseHealthStatus()),
      this.getMissingJobReconciliationReport()
    ]);
    return {
      schedulerRunning: Boolean(this.timer),
      pollIntervalMs: this.getPollIntervalMs(),
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastCycleDurationMs: this.lastCycleDurationMs,
      cyclesCompleted: this.cyclesCompleted,
      lastObservedLagMs: this.lastObservedLagMs,
      maxObservedLagMs: this.maxObservedLagMs,
      lastSleepDetectedAt: this.lastSleepDetectedAt,
      hostSleepDetected: Boolean(this.lastSleepDetectedAt),
      lastCycleError: this.lastCycleError,
      lastCycleSummary: this.lastCycleSummary,
      queueStats,
      reconciliation,
      dispatchMetrics: fcmDispatchService.getMetrics(),
      firebase: firebaseHealth
    };
  }

  /**
   * Read-only diagnostic report detecting active pending FollowUpTasks or PersonalReminders
   * missing active scheduled reminder jobs. Never modifies records or replays jobs automatically.
   */
  async getMissingJobReconciliationReport(): Promise<{
    readOnly: true;
    checkedTasks: number;
    tasksMissingJobs: number;
    sampleMissingTaskIds: string[];
    overdueOrStalePendingJobs: number;
  }> {
    try {
      const isConnected =
        Boolean((ScheduledNotificationJob as unknown as { _isMocked?: boolean })._isMocked) ||
        (mongoose.connection.readyState === 1 && Boolean((mongoose.connection as { db?: unknown }).db));
      if (!isConnected) {
        return {
          readOnly: true,
          checkedTasks: 0,
          tasksMissingJobs: 0,
          sampleMissingTaskIds: [],
          overdueOrStalePendingJobs: 0
        };
      }

      const now = new Date();
      const pendingTasks = await FollowUpTask.find({
        status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] },
        followUpDate: { $gte: new Date(now.getTime() - 24 * 60 * 60_000) }
      })
        .select('_id')
        .limit(200)
        .lean();

      const taskIds = (pendingTasks || []).map((t: any) => t._id);
      const jobsForTasks =
        taskIds.length > 0
          ? await ScheduledNotificationJob.find({
              taskId: { $in: taskIds },
              status: { $in: ['PENDING', 'PROCESSING', 'SENT'] }
            })
              .select('taskId')
              .lean()
          : [];

      const coveredTaskIds = new Set(
        (jobsForTasks || []).map((j: any) => j.taskId?.toString()).filter(Boolean)
      );
      const missingIds = taskIds
        .map((id: any) => id.toString())
        .filter((id: string) => !coveredTaskIds.has(id));

      const stalePendingCount = await ScheduledNotificationJob.countDocuments({
        status: 'PENDING',
        scheduledAt: { $lte: new Date(now.getTime() - 120_000) }
      });

      return {
        readOnly: true,
        checkedTasks: taskIds.length,
        tasksMissingJobs: missingIds.length,
        sampleMissingTaskIds: missingIds.slice(0, 20),
        overdueOrStalePendingJobs: stalePendingCount || 0
      };
    } catch {
      return {
        readOnly: true,
        checkedTasks: 0,
        tasksMissingJobs: 0,
        sampleMissingTaskIds: [],
        overdueOrStalePendingJobs: 0
      };
    }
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
    const ownerIds = Array.from(
      new Set(overdueTasks.map((t) => t.assignedTo?.toString()).filter(Boolean))
    ).map((id) => new mongoose.Types.ObjectId(id));

    const hasJobModel =
      Boolean((ScheduledNotificationJob as unknown as { _isMocked?: boolean })._isMocked) ||
      (mongoose.connection.readyState === 1 &&
        Boolean((mongoose.connection as { db?: { mock?: unknown } }).db) &&
        !Boolean((mongoose.connection as { db?: { mock?: unknown } }).db?.mock));

    const [activeEnquiries, owners, existingOverdueJobs] = await Promise.all([
      Enquiry.find({
        _id: { $in: enquiryIds },
        status: 'ACTIVE',
        isDoNotContact: { $ne: true },
        'dealDone.isConfirmed': { $ne: true }
      })
        .select('_id name projectName currentStage assignedTo managerId')
        .lean(),
      User.find({ _id: { $in: ownerIds } }).select('_id role isActive').lean(),
      hasJobModel
        ? ScheduledNotificationJob.find({
            taskId: { $in: overdueTasks.map((t) => t._id) },
            timingPhase: 'OVERDUE',
            status: { $in: ['PENDING', 'PROCESSING', 'SENT'] }
          })
            .select('taskId')
            .lean()
        : Promise.resolve([])
    ]);

    const enqMap = new Map(activeEnquiries.map((e) => [e._id.toString(), e]));
    const ownerRoleMap = new Map(
      owners.filter((u) => u.isActive !== false).map((u) => [u._id.toString(), u.role])
    );
    const tasksWithOverdueJob = new Set(
      existingOverdueJobs.map((j) => (j.taskId ? j.taskId.toString() : '')).filter(Boolean)
    );

    const dayKey = now.toISOString().slice(0, 10);
    let overdueDispatched = 0;
    let escalationsDispatched = 0;

    for (const task of overdueTasks) {
      const enq = enqMap.get(task.enquiryId.toString());
      if (!enq) continue;

      const ownerId = task.assignedTo?.toString() || enq.assignedTo?.toString();
      if (!ownerId) continue;
      const ownerRole = ownerRoleMap.get(ownerId) || 'SALES';

      // Only send fallback overdue alert if durable OVERDUE job wasn't already scheduled/sent
      if (!tasksWithOverdueJob.has(task._id.toString())) {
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
          link: buildLeadDetailRoute(ownerRole, enq._id),
          idempotencyKey: `task_overdue_${task._id.toString()}_${ownerId}_${dayKey}`
        });
        overdueDispatched += 1;
      }

      if (new Date(task.followUpDate) < slaCutoff) {
        const supervisors = await this.resolveTeamSupervisors(ownerId, enq.managerId?.toString());
        for (const sup of supervisors) {
          await notificationService.createNotification({
            recipient: sup.id,
            type: 'SLA_BREACH',
            title: 'SLA Escalation: Overdue Follow-up',
            message: `High-priority escalation: Lead "${enq.name}" has an overdue follow-up exceeding 24 hours.`,
            relatedEnquiryId: enq._id,
            relatedCustomerName: enq.name,
            relatedStage: enq.currentStage || 'FOLLOW_UP',
            entityType: 'ENQUIRY',
            entityId: enq._id,
            priority: 'URGENT',
            link: buildLeadDetailRoute(sup.role, enq._id),
            idempotencyKey: `sla_breach_${enq._id.toString()}_${sup.id}_${dayKey}`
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
  ): Promise<Array<{ id: string; role: string }>> {
    const supervisors = new Map<string, string>();
    const agent = await User.findById(agentId).select('managerId isActive').lean();
    let supId = agent?.managerId ? agent.managerId.toString() : fallbackManagerId;
    let hops = 0;

    while (supId && hops < 2) {
      if (supervisors.has(supId)) break;
      const sup = await User.findById(supId).select('_id role isActive managerId').lean();
      if (!sup || sup.isActive === false) break;
      if (sup.role === 'TEAM_LEADER' || sup.role === 'MANAGER' || sup.role === 'ADMIN') {
        supervisors.set(sup._id.toString(), sup.role);
      }
      supId = sup.managerId ? sup.managerId.toString() : undefined;
      hops += 1;
    }

    return Array.from(supervisors.entries()).map(([id, role]) => ({ id, role }));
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
