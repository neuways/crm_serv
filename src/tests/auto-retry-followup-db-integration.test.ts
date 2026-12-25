/**
 * Neuways CRM - Isolated Real-MongoDB Integration Suite:
 * Automatic +1 Hour (+60 Minutes) Retry Follow-up & 5-Minute Advance FCM Reminder
 * for NO_ANSWER and SWITCHED_OFF.
 *
 * Uses a private temporary mongod instance + fresh temp dbpath (never connects to
 * production MONGODB_URI), exercising real Mongoose schemas, EnquiryService
 * (logQuickActivity, createFollowUp, saveWorkflowStep), NotificationJobService,
 * NotificationSchedulerService, and Zod createFollowUpSchema end-to-end.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import mongoose, { Types } from "mongoose";
import { User } from "../models/user.model.js";
import { Enquiry } from "../models/enquiry.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { ScheduledNotificationJob } from "../models/scheduled-notification-job.model.js";
import { Notification } from "../models/notification.model.js";
import { EnquiryService } from "../services/enquiry.service.js";
import {
  notificationJobService,
  computeReminderJobTimestamps,
  CRM_BUSINESS_TIMEZONE,
} from "../services/notification-job.service.js";
import { NotificationSchedulerService } from "../services/notification-scheduler.service.js";
import { fcmDispatchService } from "../services/fcm-dispatch.service.js";
import { createFollowUpSchema } from "../controllers/enquiry.controller.js";
import {
  computeAutoRetrySchedule,
  validateOutcomeSchedulePolicy,
} from "../utils/followUpValidation.js";
import { getZonedDateTimeParts, zonedDateTimeToUtcDate } from "../utils/followUpSchedule.js";
import type { AuthUser } from "../types/auth.types.js";
import type { FollowUpOutcome } from "../models/enquiry.model.js";

let passed = 0;
function check(cond: boolean, label: string): void {
  assert.ok(cond, label);
  passed += 1;
  console.log(`[PASS] ${label}`);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not acquire free port")));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

function resolveMongodExecutable(): string {
  const candidates = [
    process.env.MONGOD_BIN,
    "C:\\Program Files\\MongoDB\\Server\\8.0\\bin\\mongod.exe",
    "C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongod.exe",
    "mongod",
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (c === "mongod" || fs.existsSync(c)) return c;
  }
  throw new Error("mongod executable not found for isolated integration test");
}

async function waitForPortReady(port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port });
        sock.once("connect", () => {
          sock.destroy();
          resolve();
        });
        sock.once("error", (err) => {
          sock.destroy();
          reject(err);
        });
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`Timed out waiting for isolated mongod on port ${port}`);
}

async function runTests(): Promise<void> {
  console.log("========================================================================");
  console.log("Neuways CRM - +1 Hour Retry Follow-up Isolated MongoDB Integration Suite");
  console.log("========================================================================");

  const origCrmTz = process.env.CRM_TIMEZONE;
  process.env.CRM_TIMEZONE = "Asia/Kolkata";

  // -------------------------------------------------------------------------
  // 1. Unit / Date Math Verification: 24/7 Rollover (Midnight, Month, Year)
  // -------------------------------------------------------------------------
  {
    // Standard daytime IST: 2026-12-24 14:30 IST = 2026-12-24T09:00:00.000Z
    const baseDay = new Date("2026-12-24T09:00:00.000Z");
    const dayRetry = computeAutoRetrySchedule(baseDay, 60, CRM_BUSINESS_TIMEZONE);
    check(
      dayRetry.dateKey === "2026-12-24" &&
        dayRetry.time24 === "15:30" &&
        dayRetry.utcDate.getTime() === baseDay.getTime() + 60 * 60_000,
      "1a. Standard daytime IST: 14:30 -> 15:30 same day (+60m)",
    );
    const dayEventUtc = zonedDateTimeToUtcDate(dayRetry.dateKey, dayRetry.time24, CRM_BUSINESS_TIMEZONE)!;
    const dayJobs = computeReminderJobTimestamps({
      eventAt: dayEventUtc,
      notifyBeforeMinutes: 5,
      now: baseDay,
      includeOverdue: true,
    });
    const dayAdvance = dayJobs.find((j) => j.phase === "ADVANCE");
    const dayDue = dayJobs.find((j) => j.phase === "DUE");
    check(
      Boolean(dayAdvance && dayDue) &&
        dayDue!.scheduledAt.getTime() === dayRetry.utcDate.getTime() &&
        dayAdvance!.scheduledAt.getTime() === dayRetry.utcDate.getTime() - 5 * 60_000,
      "1b. Advance reminder computes exact -5m offset (interaction + 55m = 15:25 IST)",
    );

    // Midnight rollover (24/7 no business-hour clamping): 23:30 IST -> 00:30 IST next day
    const baseMidnight = new Date("2026-12-24T18:00:00.000Z");
    const midnightRetry = computeAutoRetrySchedule(baseMidnight, 60, CRM_BUSINESS_TIMEZONE);
    check(
      midnightRetry.dateKey === "2026-12-25" &&
        midnightRetry.time24 === "00:30" &&
        midnightRetry.utcDate.getTime() === baseMidnight.getTime() + 60 * 60_000,
      "1c. Midnight rollover 24/7: 2026-12-24 23:30 IST -> 2026-12-25 00:30 IST",
    );
    const midnightEventUtc = zonedDateTimeToUtcDate(midnightRetry.dateKey, midnightRetry.time24, CRM_BUSINESS_TIMEZONE)!;
    const midnightJobs = computeReminderJobTimestamps({
      eventAt: midnightEventUtc,
      notifyBeforeMinutes: 5,
      now: baseMidnight,
      includeOverdue: true,
    });
    const midnightAdvance = midnightJobs.find((j) => j.phase === "ADVANCE");
    check(
      Boolean(midnightAdvance) &&
        getZonedDateTimeParts(midnightAdvance!.scheduledAt, "Asia/Kolkata").dateKey === "2026-12-25" &&
        getZonedDateTimeParts(midnightAdvance!.scheduledAt, "Asia/Kolkata").hour === 0 &&
        getZonedDateTimeParts(midnightAdvance!.scheduledAt, "Asia/Kolkata").minute === 25,
      "1d. Midnight rollover reminder fires at 2026-12-25 00:25 IST",
    );

    // Month rollover: 2026-01-31 23:45 IST (18:15Z) -> 2026-02-01 00:45 IST
    const baseMonth = new Date("2026-01-31T18:15:00.000Z");
    const monthRetry = computeAutoRetrySchedule(baseMonth, 60, CRM_BUSINESS_TIMEZONE);
    check(
      monthRetry.dateKey === "2026-02-01" && monthRetry.time24 === "00:45",
      "1e. Month rollover: 2026-01-31 23:45 IST -> 2026-02-01 00:45 IST",
    );

    // Year rollover: 2026-12-31 23:30 IST (18:00Z) -> 2027-01-01 00:30 IST
    const baseYear = new Date("2026-12-31T18:00:00.000Z");
    const yearRetry = computeAutoRetrySchedule(baseYear, 60, CRM_BUSINESS_TIMEZONE);
    check(
      yearRetry.dateKey === "2027-01-01" && yearRetry.time24 === "00:30",
      "1f. Year rollover: 2026-12-31 23:30 IST -> 2027-01-01 00:30 IST",
    );
    const yearEventUtc = zonedDateTimeToUtcDate(yearRetry.dateKey, yearRetry.time24, CRM_BUSINESS_TIMEZONE)!;
    const yearJobs = computeReminderJobTimestamps({
      eventAt: yearEventUtc,
      notifyBeforeMinutes: 5,
      now: baseYear,
      includeOverdue: true,
    });
    const yearAdvance = yearJobs.find((j) => j.phase === "ADVANCE");
    check(
      Boolean(yearAdvance) &&
        getZonedDateTimeParts(yearAdvance!.scheduledAt, "Asia/Kolkata").dateKey === "2027-01-01" &&
        getZonedDateTimeParts(yearAdvance!.scheduledAt, "Asia/Kolkata").hour === 0 &&
        getZonedDateTimeParts(yearAdvance!.scheduledAt, "Asia/Kolkata").minute === 25,
      "1g. Year rollover reminder schedules cleanly on 2027-01-01 00:25 IST",
    );

    // Timestamp manipulation defense on policy & Zod schema
    const tampered = validateOutcomeSchedulePolicy({
      outcome: "SWITCHED_OFF",
      nextFollowUpDate: "2020-01-01",
      nextFollowUpTime: "04:00",
      now: baseDay,
    });
    check(
      tampered.ok &&
        tampered.nextFollowUpDateKey === "2026-12-24" &&
        tampered.nextFollowUpTime === "15:30" &&
        tampered.nextFollowUpUtc?.getTime() === baseDay.getTime() + 60 * 60_000,
      "1h. Backend ignores manipulated past timestamps for SWITCHED_OFF",
    );

    const parsedSchema = createFollowUpSchema.safeParse({
      purpose: "CALL",
      followUpDate: "2020-01-01",
      followUpTime: "03:00",
      nextFollowUpDate: "2020-01-02",
      nextFollowUpTime: "04:00",
      outcome: "NO_ANSWER",
      notes: "Client tampered timestamps must be ignored safely",
    });
    check(parsedSchema.success, "1i. createFollowUpSchema allows NO_ANSWER regardless of omitted/tampered client timestamps");
  }

  // -------------------------------------------------------------------------
  // 2. Real Isolated MongoDB Setup (Temporary mongod + temp dbPath)
  // -------------------------------------------------------------------------
  const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), "neuways-auto-retry-mongo-"));
  const port = await getFreePort();
  const mongodExe = resolveMongodExecutable();
  let mongodProc: ChildProcess | null = null;

  try {
    mongodProc = spawn(
      mongodExe,
      ["--dbpath", tempDbDir, "--port", String(port), "--bind_ip", "127.0.0.1"],
      { stdio: "ignore", windowsHide: true },
    );
    await waitForPortReady(port);
    await mongoose.connect(`mongodb://127.0.0.1:${port}/neuways_auto_retry_test`);

    await Promise.all([
      User.init(),
      Enquiry.init(),
      FollowUpTask.init(),
      EnquiryActivity.init(),
      ScheduledNotificationJob.init(),
      Notification.init(),
    ]);

    const adminUser = await User.create({
      name: "Admin Test",
      email: "admin.retry@neuways.local",
      passwordHash: "hash",
      role: "ADMIN",
      isActive: true,
    });
    const managerUser = await User.create({
      name: "Manager Test",
      email: "manager.retry@neuways.local",
      passwordHash: "hash",
      role: "MANAGER",
      isActive: true,
    });
    const tlUser = await User.create({
      name: "TL Test",
      email: "tl.retry@neuways.local",
      passwordHash: "hash",
      role: "TEAM_LEADER",
      managerId: managerUser._id,
      isActive: true,
    });
    const salesUser = await User.create({
      name: "Sales Retry",
      email: "sales.retry@neuways.local",
      passwordHash: "hash",
      role: "SALES",
      managerId: tlUser._id,
      teamLeaderId: tlUser._id,
      isActive: true,
    });

    const adminActor: AuthUser = { id: adminUser._id.toString(), name: adminUser.name, email: adminUser.email, role: "ADMIN" };
    const mgrActor: AuthUser = { id: managerUser._id.toString(), name: managerUser.name, email: managerUser.email, role: "MANAGER" };
    const tlActor: AuthUser = { id: tlUser._id.toString(), name: tlUser.name, email: tlUser.email, role: "TEAM_LEADER" };
    const salesActor: AuthUser = { id: salesUser._id.toString(), name: salesUser.name, email: salesUser.email, role: "SALES" };

    const service = new EnquiryService();

    const seedLead = async (name: string) => {
      const enq = await Enquiry.create({
        name,
        mobile: String(9000000000 + Math.floor(Math.random() * 900000000)),
        normalizedMobile: `+91${Math.floor(9000000000 + Math.random() * 900000000)}`,
        projectName: "Neuways Heights",
        status: "ACTIVE",
        isActive: true,
        currentStage: "FOLLOW_UP",
        journeyProgress: 0,
        assignedTo: salesUser._id,
        managerId: managerUser._id,
        teamLeaderId: tlUser._id,
        createdById: adminUser._id,
        createdByName: adminUser.name,
      });
      return enq;
    };

    // -----------------------------------------------------------------------
    // Case A: logQuickActivity (NO_ANSWER) schedules +60m Task + 5m-before Job
    // -----------------------------------------------------------------------
    {
      const lead = await seedLead("Lead A - No Answer");
      // Delayed form submission simulation (user kept form open 1.2s)
      await new Promise((r) => setTimeout(r, 1200));
      const beforeSubmit = Date.now();
      const res = await service.logQuickActivity(
        lead._id.toString(),
        {
          purpose: "CALL",
          outcome: "NO_ANSWER",
          notes: "Customer did not answer",
          // Attempted client manipulation (past date) -> must be ignored!
          nextFollowUpDate: "2020-01-01",
          nextFollowUpTime: "08:00",
        },
        salesActor,
      );
      const afterSubmit = Date.now();
      check(res.success, "2a. Real DB logQuickActivity NO_ANSWER succeeds with tampered client date ignored");

      const freshLead = await Enquiry.findById(lead._id).lean();
      check(Boolean(freshLead) && freshLead!.status === "ACTIVE", "2b. Lead remains ACTIVE");
      check(freshLead!.lastFollowUpOutcome === "NO_ANSWER", "2c. Enquiry.lastFollowUpOutcome persisted as NO_ANSWER");

      const interactionAt = new Date(freshLead!.lastFollowUpAt!).getTime();
      check(
        interactionAt >= beforeSubmit - 500 && interactionAt <= afterSubmit + 500,
        "2d. Delayed submission uses authoritative server submission time",
      );

      const activeTasks = await FollowUpTask.find({
        enquiryId: lead._id,
        status: { $in: ["PENDING", "IN_PROGRESS", "RESCHEDULED"] },
      }).lean();
      check(activeTasks.length === 1, `2e. Exactly 1 active retry task created in MongoDB (got ${activeTasks.length})`);

      const retryTask = activeTasks[0];
      const expectedParts = getZonedDateTimeParts(new Date(interactionAt + 60 * 60_000), "Asia/Kolkata");
      const expectedTime24 = `${pad2(expectedParts.hour)}:${pad2(expectedParts.minute)}`;
      const actualTaskDateParts = getZonedDateTimeParts(new Date(retryTask.followUpDate), "UTC");
      check(
        actualTaskDateParts.dateKey === expectedParts.dateKey && retryTask.followUpTime === expectedTime24,
        `2f. Task followUpDate/Time matches +60m IST (${expectedParts.dateKey} ${expectedTime24})`,
      );
      const nextFollowUpUtcMs = new Date(freshLead!.nextFollowUpAt!).getTime();
      // Stored HH:mm truncates seconds, so difference from exact (interactionAt + 60m) is within [ -60s, +60s ]
      check(
        Math.abs(nextFollowUpUtcMs - (interactionAt + 60 * 60_000)) <= 65_000,
        "2g. Enquiry.nextFollowUpAt matches +60 minutes in UTC",
      );

      const jobs = await ScheduledNotificationJob.find({ taskId: retryTask._id, status: "PENDING" }).lean();
      const reminderJob = jobs.find((j) => j.timingPhase === "ADVANCE");
      const dueJob = jobs.find((j) => j.timingPhase === "DUE");
      check(Boolean(reminderJob) && Boolean(dueJob), "2h. Pending FCM ADVANCE and DUE jobs persisted in MongoDB");
      check(
        reminderJob!.recipientId.toString() === salesUser._id.toString() &&
          new Date(reminderJob!.eventAt).getTime() - new Date(reminderJob!.scheduledAt).getTime() === 5 * 60_000,
        "2i. Advance reminder scheduled exactly 5 minutes before +60m follow-up for assigned Sales user",
      );

      // Genuine 2nd attempt (SWITCHED_OFF) reschedules & cancels obsolete jobs
      await new Promise((r) => setTimeout(r, 100));
      const res2 = await service.logQuickActivity(
        lead._id.toString(),
        { purpose: "CALL", outcome: "SWITCHED_OFF", notes: "Phone switched off on retry" },
        salesActor,
      );
      check(res2.success, "2j. Subsequent genuine SWITCHED_OFF interaction succeeds");

      const activeTasksAfter = await FollowUpTask.find({
        enquiryId: lead._id,
        status: { $in: ["PENDING", "IN_PROGRESS", "RESCHEDULED"] },
      }).lean();
      check(
        activeTasksAfter.length === 1 && activeTasksAfter[0].status === "RESCHEDULED",
        "2k. Consecutive attempt reschedules existing task in place with zero duplicate active tasks",
      );

      const cancelledReminders = await ScheduledNotificationJob.find({
        taskId: retryTask._id,
        timingPhase: "ADVANCE",
        status: "CANCELLED",
      }).lean();
      const activeReminders = await ScheduledNotificationJob.find({
        taskId: retryTask._id,
        timingPhase: "ADVANCE",
        status: "PENDING",
      }).lean();
      check(
        cancelledReminders.length >= 1 && activeReminders.length === 1,
        `2l. Previous reminder job cancelled (cancelled=${cancelledReminders.length}, active=${activeReminders.length})`,
      );

      const acts = await EnquiryActivity.find({ enquiryId: lead._id }).lean();
      check(
        acts.some((a) => a.outcome === "NO_ANSWER") && acts.some((a) => a.outcome === "SWITCHED_OFF"),
        "2m. Original NO_ANSWER and SWITCHED_OFF interaction history preserved cleanly",
      );
    }

    // -----------------------------------------------------------------------
    // Case B: Completion Checkbox (markCompleted: true) cannot complete new retry task
    // -----------------------------------------------------------------------
    {
      const lead = await seedLead("Lead B - Completion Checkbox Guard");
      // Prior active task
      const priorDate = new Date();
      const priorTask = await FollowUpTask.create({
        enquiryId: lead._id,
        assignedTo: salesUser._id,
        purpose: "CALL",
        followUpDate: priorDate,
        followUpTime: "10:00",
        status: "PENDING",
        notes: "Morning scheduled call",
      });
      await notificationJobService.scheduleJobsForTask({ task: priorTask, customerName: lead.name });

      const cbRes = await service.logQuickActivity(
        lead._id.toString(),
        {
          purpose: "CALL",
          outcome: "NO_ANSWER",
          notes: "Checked completion on old morning task, expects fresh pending +1h retry",
          taskId: priorTask._id.toString(),
          markCompleted: true,
        },
        salesActor,
      );
      check(cbRes.success, "3a. NO_ANSWER with markCompleted=true succeeds");

      const updatedPrior = await FollowUpTask.findById(priorTask._id).lean();
      check(updatedPrior?.status === "COMPLETED", "3b. Prior task marked COMPLETED cleanly");
      const cancelledPriorJobs = await ScheduledNotificationJob.find({
        taskId: priorTask._id,
        status: "CANCELLED",
      }).lean();
      check(cancelledPriorJobs.length >= 1, "3c. Completed prior task reminders cancelled");

      const pendingRetryTasks = await FollowUpTask.find({
        enquiryId: lead._id,
        status: "PENDING",
      }).lean();
      check(
        pendingRetryTasks.length === 1 &&
          pendingRetryTasks[0]._id.toString() !== priorTask._id.toString(),
        "3d. Newly created +60m retry task stays PENDING (never marked completed by checkbox)",
      );
      const retryReminder = await ScheduledNotificationJob.findOne({
        taskId: pendingRetryTasks[0]._id,
        timingPhase: "ADVANCE",
        status: "PENDING",
      }).lean();
      check(Boolean(retryReminder), "3e. Fresh REMINDER job created for new PENDING retry task");
    }

    // -----------------------------------------------------------------------
    // Case C: Duplicate active tasks guard + markCompleted=true with NO prior task
    // -----------------------------------------------------------------------
    {
      const leadNoPrior = await seedLead("Lead C1 - Checkbox No Prior Task");
      const noPriorRes = await service.logQuickActivity(
        leadNoPrior._id.toString(),
        {
          purpose: "CALL",
          outcome: "SWITCHED_OFF",
          notes: "No prior task + checkbox true",
          markCompleted: true,
        },
        tlActor,
      );
      check(noPriorRes.success, "4a. SWITCHED_OFF with markCompleted=true and no prior task succeeds");
      const allTasks = await FollowUpTask.find({ enquiryId: leadNoPrior._id }).lean();
      check(
        allTasks.length === 1 && allTasks[0].status === "PENDING",
        `4b. Creates strictly 1 PENDING retry task even when markCompleted=true with no prior task (got ${allTasks.length}, status=${allTasks[0]?.status})`,
      );

      // Seed 2 duplicate active tasks artificially and ensure logQuickActivity collapses them to 1
      const leadDup = await seedLead("Lead C2 - Duplicate Active Guard");
      await FollowUpTask.create({
        enquiryId: leadDup._id,
        assignedTo: salesUser._id,
        purpose: "CALL",
        followUpDate: new Date(),
        followUpTime: "09:00",
        status: "PENDING",
      });
      await FollowUpTask.create({
        enquiryId: leadDup._id,
        assignedTo: salesUser._id,
        purpose: "CALL",
        followUpDate: new Date(),
        followUpTime: "09:30",
        status: "PENDING",
      });
      await service.logQuickActivity(
        leadDup._id.toString(),
        { purpose: "CALL", outcome: "NO_ANSWER", notes: "Deduplicate check" },
        mgrActor,
      );
      const remainingActive = await FollowUpTask.find({
        enquiryId: leadDup._id,
        status: { $in: ["PENDING", "IN_PROGRESS", "RESCHEDULED"] },
      }).lean();
      check(remainingActive.length === 1, `4c. Duplicate active tasks collapsed to 1 (got ${remainingActive.length})`);
    }

    // -----------------------------------------------------------------------
    // Case D: createFollowUp & saveWorkflowStep Step 1 (across roles) + Schedule Sync
    // -----------------------------------------------------------------------
    {
      const leadCf = await seedLead("Lead D1 - createFollowUp");
      const cfRes = await service.createFollowUp(
        leadCf._id.toString(),
        {
          purpose: "CALL",
          followUpDate: "2020-01-01",
          followUpTime: "01:00",
          outcome: "SWITCHED_OFF",
          notes: "Direct createFollowUp endpoint check",
          nextFollowUpDate: "2020-01-01",
          nextFollowUpTime: "02:00",
        },
        adminActor,
      );
      check(cfRes.success, "5a. createFollowUp SWITCHED_OFF succeeds for ADMIN with manipulated dates overridden");
      const cfTask = await FollowUpTask.findOne({ enquiryId: leadCf._id, status: "PENDING" }).lean();
      check(Boolean(cfTask), "5b. createFollowUp persisted PENDING +60m retry task");
      const cfJob = await ScheduledNotificationJob.findOne({
        taskId: cfTask!._id,
        timingPhase: "ADVANCE",
        status: "PENDING",
      }).lean();
      check(Boolean(cfJob), "5c. createFollowUp scheduled advance REMINDER job");

      const leadWf = await seedLead("Lead D2 - saveWorkflowStep");
      const wfRes = await service.saveWorkflowStep(
        leadWf._id.toString(),
        {
          step: "FOLLOW_UP",
          purpose: "CALL",
          outcome: "NO_ANSWER",
          notes: "FollowUpModal Step 1 NO_ANSWER check",
        },
        salesActor,
      );
      check(wfRes.success, "5d. saveWorkflowStep Step 1 NO_ANSWER succeeds");
      const wfTask = await FollowUpTask.findOne({ enquiryId: leadWf._id, status: "PENDING" }).lean();
      check(Boolean(wfTask), "5e. saveWorkflowStep persisted PENDING +60m retry task");
      const wfEnq = await Enquiry.findById(leadWf._id).lean();
      check(
        Boolean(wfEnq?.nextFollowUpAt) && wfEnq!.lastFollowUpOutcome === "NO_ANSWER",
        "5f. Enquiry nextFollowUpAt & lastFollowUpOutcome synced for FollowUpModal flow",
      );

      // Dashboard bucket sync verification using getFollowUpSchedule at interactionTime + 10m
      const checkNow = new Date(Date.now() + 10 * 60_000);
      const schedRes = await service.getFollowUpSchedule(salesActor, { referenceNow: checkNow });
      const inPending = schedRes.data!.pending.some((item) => item.enquiryId === leadWf._id.toString());
      const inTodayOrFuture =
        schedRes.data!.today.some((item) => item.enquiryId === leadWf._id.toString()) ||
        schedRes.data!.future.some((item) => item.enquiryId === leadWf._id.toString());
      check(!inPending && inTodayOrFuture, "5g. Newly scheduled +60m retry task appears in Today/Future (not immediately Overdue Pending)");
    }

    // -----------------------------------------------------------------------
    // Case E: Server Restart Persistence & Advance Reminder Trigger via Scheduler
    // -----------------------------------------------------------------------
    {
      const leadSched = await seedLead("Lead E - Scheduler Persistence & Dispatch");
      const rRes = await service.logQuickActivity(
        leadSched._id.toString(),
        { purpose: "CALL", outcome: "NO_ANSWER", notes: "Verify scheduler survives restart" },
        salesActor,
      );
      check(rRes.success, "6a. Setup NO_ANSWER task for scheduler fire verification");

      const retryJob = await ScheduledNotificationJob.findOne({
        enquiryId: leadSched._id,
        timingPhase: "ADVANCE",
        status: "PENDING",
      }).lean();
      check(Boolean(retryJob), "6b. Reminder job persisted in real MongoDB before restart");

      // Instantiate fresh NotificationSchedulerService (simulating worker/server restart)
      const restartedWorker = new NotificationSchedulerService();
      const fireAt = new Date(new Date(retryJob!.scheduledAt).getTime() + 1000);
      const tickRes = await restartedWorker.runCycle(fireAt);
      check(tickRes.jobsClaimed >= 1, "6c. Restarted worker claims persisted MongoDB reminder job at scheduledAt");

      const afterJob = await ScheduledNotificationJob.findById(retryJob!._id).lean();
      check(afterJob?.status === "SENT", `6d. Reminder job transitioned to SENT in MongoDB (got ${afterJob?.status})`);

      const createdNotif = await Notification.findOne({
        recipient: salesUser._id,
        relatedEnquiryId: leadSched._id,
      }).lean();
      check(Boolean(createdNotif), "6e. Notification record saved for assigned Sales user in MongoDB");

      // Second tick at same time must NOT create duplicate notifications
      const tickAgain = await restartedWorker.runCycle(new Date(fireAt.getTime() + 1000));
      const notifCount = await Notification.countDocuments({
        _id: createdNotif!._id,
      });
      check(notifCount === 1 && tickAgain.jobsSent === 0, "6f. Re-running scheduler produces zero duplicate notifications");
      await fcmDispatchService.waitForIdle();
      fcmDispatchService.clearPendingTimers();
    }

    // -----------------------------------------------------------------------
    // Case F: Other Interaction Outcomes Unchanged
    // -----------------------------------------------------------------------
    {
      const leadOther = await seedLead("Lead F - Other Outcomes Unchanged");
      const missingConnected = await service.logQuickActivity(
        leadOther._id.toString(),
        { purpose: "CALL", outcome: "CONNECTED", notes: "Missing manual schedule" },
        salesActor,
      );
      check(
        !missingConnected.success && missingConnected.statusCode === 400,
        "7a. CONNECTED still enforces manual future next follow-up date/time",
      );

      for (const closureOutcome of ["NOT_INTERESTED", "JUNK", "DEAL_LOST", "BOOKED_OUTER_SIDE"] as FollowUpOutcome[]) {
        const cLead = await seedLead(`Lead F - ${closureOutcome}`);
        const cRes = await service.logQuickActivity(
          cLead._id.toString(),
          { purpose: "CALL", outcome: closureOutcome, notes: "Closed", closureReason: "Other" },
          salesActor,
        );
        const activeCount = await FollowUpTask.countDocuments({
          enquiryId: cLead._id,
          status: { $in: ["PENDING", "IN_PROGRESS", "RESCHEDULED"] },
        });
        check(
          cRes.success && activeCount === 0,
          `7b. Closure outcome ${closureOutcome} still creates zero retry tasks`,
        );
      }
    }

    console.log(`\nALL ${passed} ISOLATED REAL-MONGODB INTEGRATION ASSERTIONS PASSED.`);
  } finally {
    await fcmDispatchService.waitForIdle().catch(() => {});
    fcmDispatchService.clearPendingTimers();
    await mongoose.disconnect().catch(() => {});
    if (mongodProc && !mongodProc.killed) {
      mongodProc.kill();
      await new Promise((r) => setTimeout(r, 500));
    }
    fs.rmSync(tempDbDir, { recursive: true, force: true });
    if (origCrmTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = origCrmTz;
  }
}

runTests().catch((err) => {
  console.error("Isolated MongoDB integration suite failed:", err);
  process.exit(1);
});
