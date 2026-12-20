/**
 * End-to-End Automated Test Suite: FCM Push Notifications, Deterministic Fake-Clock
 * 5-Minute IST Scheduler, Multi-Worker Locking, Personal Reminders, Security & APIs.
 */
import assert from 'node:assert';
import http from 'node:http';
import mongoose, { Types } from 'mongoose';
import { FirebaseError } from 'firebase-admin/app';
import type { BatchResponse, SendResponse } from 'firebase-admin/messaging';
import { createApp } from '../app.js';
import {
  advanceRecurringIstSchedule,
  computeReminderJobTimestamps,
  CRM_BUSINESS_TIMEZONE,
  notificationJobService,
  NotificationJobService
} from '../services/notification-job.service.js';
import { NotificationSchedulerService } from '../services/notification-scheduler.service.js';
import { fcmDispatchService } from '../services/fcm-dispatch.service.js';
import { notificationService } from '../services/notification.service.js';
import { personalReminderService } from '../services/personal-reminder.service.js';
import { authService } from '../services/auth.service.js';
import { env } from '../config/env.js';
import {
  getFirebaseHealthStatus,
  setFirebaseMessagingAdapterForTests,
  setFirebaseUnconfiguredForTests
} from '../config/firebase.js';
import { DeviceToken } from '../models/device-token.model.js';
import { NotificationPreference } from '../models/notification-preference.model.js';
import { Notification } from '../models/notification.model.js';
import { ScheduledNotificationJob } from '../models/scheduled-notification-job.model.js';
import { PersonalReminder } from '../models/personal-reminder.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { User } from '../models/user.model.js';
import { zonedDateTimeToUtcDate } from '../utils/followUpSchedule.js';

type Doc = Record<string, any>;

let passed = 0;
function pass(label: string) {
  passed += 1;
  console.log(`[PASS] ${label}`);
}

const toComp = (v: unknown): unknown => {
  if (v instanceof Types.ObjectId) return v.toString();
  if (v instanceof Date) return v.getTime();
  return v;
};

const matchCond = (val: unknown, cond: unknown): boolean => {
  if (
    cond &&
    typeof cond === 'object' &&
    !(cond instanceof Types.ObjectId) &&
    !(cond instanceof Date) &&
    !Array.isArray(cond)
  ) {
    const op = cond as Record<string, any>;
    if ('$ne' in op) return toComp(val) !== toComp(op.$ne);
    if ('$in' in op) return op.$in.some((x: unknown) => toComp(x) === toComp(val));
    if ('$nin' in op) return !op.$nin.some((x: unknown) => toComp(x) === toComp(val));
    if ('$lt' in op) return val !== null && val !== undefined && Number(toComp(val)) < Number(toComp(op.$lt));
    if ('$lte' in op) return val !== null && val !== undefined && Number(toComp(val)) <= Number(toComp(op.$lte));
    if ('$gt' in op) return val !== null && val !== undefined && Number(toComp(val)) > Number(toComp(op.$gt));
    if ('$gte' in op) return val !== null && val !== undefined && Number(toComp(val)) >= Number(toComp(op.$gte));
  }
  return toComp(val) === toComp(cond);
};

const matchFilter = (doc: Doc, filter: Record<string, any> = {}): boolean => {
  for (const [k, v] of Object.entries(filter)) {
    if (v === undefined) continue;
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((branch) => matchFilter(doc, branch))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(v)) {
      if (!v.every((branch) => matchFilter(doc, branch))) return false;
      continue;
    }
    if (v instanceof RegExp) {
      if (!v.test(String(doc[k] ?? ''))) return false;
      continue;
    }
    if (!matchCond(doc[k], v)) return false;
  }
  return true;
};

const applyPatch = (doc: Doc, update: Record<string, any>): void => {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      doc[k] = v;
    }
  }
  if (update.$addToSet) {
    for (const [k, v] of Object.entries(update.$addToSet)) {
      const arr = Array.isArray(doc[k]) ? [...doc[k]] : [];
      const vals = v && typeof v === 'object' && Array.isArray((v as any).$each) ? (v as any).$each : [v];
      for (const item of vals) arr.push(item);
      doc[k] = arr;
    }
  }
  doc.updatedAt = new Date();
};

const makeChain = (resolver: () => any | Promise<any>) => {
  let limitN: number | null = null;
  let skipN = 0;
  let sortObj: Record<string, number> | null = null;
  const run = async () => {
    const res = await resolver();
    if (!Array.isArray(res)) return res;
    const out = [...res];
    if (sortObj) {
      const entries = Object.entries(sortObj);
      out.sort((a, b) => {
        for (const [k, dir] of entries) {
          const av = toComp(a[k]) as any;
          const bv = toComp(b[k]) as any;
          if (av < bv) return dir >= 0 ? -1 : 1;
          if (av > bv) return dir >= 0 ? 1 : -1;
        }
        return 0;
      });
    }
    const sliced = skipN ? out.slice(skipN) : out;
    return limitN ? sliced.slice(0, limitN) : sliced;
  };
  const q: any = {
    select: () => q,
    lean: () => q,
    populate: () => q,
    sort: (s: Record<string, number>) => {
      sortObj = s;
      return q;
    },
    skip: (n: number) => {
      skipN = n;
      return q;
    },
    limit: (n: number) => {
      limitN = n;
      return q;
    },
    exec: () => run(),
    then: (res: any, rej?: any) => run().then(res, rej),
    catch: (rej?: any) => run().catch(rej),
    finally: (cb?: any) => run().finally(cb)
  };
  return q;
};

async function runTests() {
  console.log('============================================================');
  console.log('Running Full FCM, Deterministic Scheduler & API Tests');
  console.log('============================================================\n');

  // Preserve originals
  const origReady = mongoose.connection.readyState;
  const origDb = (mongoose.connection as any).db;
  const stores = {
    jobs: [] as Doc[],
    reminders: [] as Doc[],
    notifications: [] as Doc[],
    devices: [] as Doc[],
    prefs: [] as Doc[],
    tasks: [] as Doc[],
    enquiries: [] as Doc[],
    users: new Map<string, Doc>()
  };

  (mongoose.connection as any).readyState = 1;
  (mongoose.connection as any).db = { mock: true };
  for (const M of [
    ScheduledNotificationJob,
    PersonalReminder,
    Notification,
    DeviceToken,
    NotificationPreference,
    FollowUpTask,
    Enquiry,
    User
  ]) {
    (M as any)._isMocked = true;
  }

  const attachSave = (doc: Doc | null, arr: Doc[]): Doc | null => {
    if (!doc) return null;
    if (typeof doc.save !== 'function') {
      Object.defineProperty(doc, 'save', {
        value: async function (this: any) {
          if (!this._id) this._id = new Types.ObjectId();
          const target = arr.find((r) => r._id.toString() === this._id.toString());
          const now = new Date();
          this.createdAt = this.createdAt || now;
          this.updatedAt = now;
          if (target && target !== this) {
            Object.assign(target, this);
          } else if (!target) {
            arr.push(this);
          }
          return this;
        },
        enumerable: false,
        configurable: true,
        writable: true
      });
    }
    return doc;
  };

  // Mock persistence layers cleanly
  const wrapSave = (arr: Doc[]) =>
    async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      const plain = typeof this.toObject === 'function' ? this.toObject() : { ...this };
      plain.createdAt = plain.createdAt || new Date();
      plain.updatedAt = new Date();
      attachSave(plain, arr);
      const idx = arr.findIndex((r) => r._id.toString() === plain._id.toString());
      if (idx >= 0) Object.assign(arr[idx], plain);
      else arr.push(plain);
      return Object.assign(this, plain);
    };

  const origJobSave = ScheduledNotificationJob.prototype.save;
  const origJobFindOne = ScheduledNotificationJob.findOne;
  const origJobFindOneAndUpdate = ScheduledNotificationJob.findOneAndUpdate;
  const origJobUpdateMany = ScheduledNotificationJob.updateMany;
  const origJobUpdateOne = ScheduledNotificationJob.updateOne;
  const origJobFind = ScheduledNotificationJob.find;
  const origJobCount = ScheduledNotificationJob.countDocuments;

  (ScheduledNotificationJob as any).prototype.save = wrapSave(stores.jobs);
  (ScheduledNotificationJob as any).findOne = (f: Doc) =>
    makeChain(() => stores.jobs.find((j) => matchFilter(j, f)) || null);
  (ScheduledNotificationJob as any).find = (f: Doc = {}) =>
    makeChain(() => stores.jobs.filter((j) => matchFilter(j, f)));
  (ScheduledNotificationJob as any).countDocuments = async (f: Doc = {}) =>
    stores.jobs.filter((j) => matchFilter(j, f)).length;
  (ScheduledNotificationJob as any).updateOne = async (f: Doc, u: Doc) => {
    const doc = stores.jobs.find((j) => matchFilter(j, f));
    if (!doc) return { modifiedCount: 0 };
    applyPatch(doc, u);
    return { modifiedCount: 1 };
  };
  (ScheduledNotificationJob as any).updateMany = async (f: Doc, u: Doc) => {
    let n = 0;
    for (const j of stores.jobs) {
      if (matchFilter(j, f)) {
        applyPatch(j, u);
        n += 1;
      }
    }
    return { modifiedCount: n };
  };
  (ScheduledNotificationJob as any).findOneAndUpdate = async (f: Doc, u: Doc, opts: Doc = {}) => {
    const matches = stores.jobs.filter((j) => matchFilter(j, f));
    if (matches.length === 0) return null;
    if (opts.sort) {
      const entries = Object.entries(opts.sort);
      matches.sort((a, b) => {
        for (const [k, dir] of entries) {
          const av = toComp(a[k]) as any;
          const bv = toComp(b[k]) as any;
          if (av < bv) return (dir as number) >= 0 ? -1 : 1;
          if (av > bv) return (dir as number) >= 0 ? 1 : -1;
        }
        return 0;
      });
    }
    const target = matches[0];
    applyPatch(target, u);
    return target;
  };

  const origRemSave = PersonalReminder.prototype.save;
  const origRemFindOne = PersonalReminder.findOne;
  const origRemFindById = PersonalReminder.findById;
  const origRemFind = PersonalReminder.find;
  const origRemCount = PersonalReminder.countDocuments;

  (PersonalReminder as any).prototype.save = wrapSave(stores.reminders);
  (PersonalReminder as any).findOne = (f: Doc) =>
    makeChain(() => attachSave(stores.reminders.find((r) => matchFilter(r, f)) || null, stores.reminders));
  (PersonalReminder as any).findById = (id: unknown) =>
    makeChain(() =>
      attachSave(stores.reminders.find((r) => r._id.toString() === String(id)) || null, stores.reminders)
    );
  (PersonalReminder as any).find = (f: Doc = {}) =>
    makeChain(() =>
      stores.reminders
        .filter((r) => matchFilter(r, f))
        .map((r) => attachSave(r, stores.reminders)!)
    );
  (PersonalReminder as any).countDocuments = async (f: Doc = {}) =>
    stores.reminders.filter((r) => matchFilter(r, f)).length;

  const origNotifSave = Notification.prototype.save;
  const origNotifFindOne = Notification.findOne;
  const origNotifFindById = Notification.findById;
  const origNotifFind = Notification.find;
  const origNotifUpdateOne = Notification.updateOne;
  const origNotifCount = Notification.countDocuments;

  (Notification as any).prototype.save = wrapSave(stores.notifications);
  (Notification as any).findOne = (f: Doc) =>
    makeChain(() => stores.notifications.find((n) => matchFilter(n, f)) || null);
  (Notification as any).findById = (id: unknown) =>
    makeChain(() => {
      const row = stores.notifications.find((n) => n._id.toString() === String(id));
      return row ? Object.assign(row, { save: wrapSave(stores.notifications) }) : null;
    });
  (Notification as any).find = (f: Doc = {}) =>
    makeChain(() => stores.notifications.filter((n) => matchFilter(n, f)));
  (Notification as any).countDocuments = async (f: Doc = {}) =>
    stores.notifications.filter((n) => matchFilter(n, f)).length;
  (Notification as any).updateOne = async (f: Doc, u: Doc) => {
    const doc = stores.notifications.find((n) => matchFilter(n, f));
    if (!doc) return { modifiedCount: 0 };
    applyPatch(doc, u);
    return { modifiedCount: 1 };
  };

  const origDevFindOneAndUpdate = DeviceToken.findOneAndUpdate;
  const origDevUpdateMany = DeviceToken.updateMany;
  const origDevFind = DeviceToken.find;
  const origDevFindOne = DeviceToken.findOne;

  (DeviceToken as any).findOneAndUpdate = async (f: Doc, u: Doc) => {
    let doc = stores.devices.find((d) => matchFilter(d, f));
    if (!doc) {
      doc = { _id: new Types.ObjectId(), createdAt: new Date(), updatedAt: new Date() };
      stores.devices.push(doc);
    }
    applyPatch(doc, u);
    return doc;
  };
  (DeviceToken as any).updateMany = async (f: Doc, u: Doc) => {
    let n = 0;
    for (const d of stores.devices) {
      if (matchFilter(d, f)) {
        applyPatch(d, u);
        n += 1;
      }
    }
    return { modifiedCount: n };
  };
  (DeviceToken as any).find = (f: Doc = {}) =>
    makeChain(() => stores.devices.filter((d) => matchFilter(d, f)));
  (DeviceToken as any).findOne = (f: Doc = {}) =>
    makeChain(() => stores.devices.find((d) => matchFilter(d, f)) || null);

  const origPrefFindOne = NotificationPreference.findOne;
  const origPrefFindOneAndUpdate = NotificationPreference.findOneAndUpdate;
  (NotificationPreference as any).findOne = (f: Doc) =>
    makeChain(() => stores.prefs.find((p) => matchFilter(p, f)) || null);
  (NotificationPreference as any).findOneAndUpdate = async (f: Doc, u: Doc) => {
    let doc = stores.prefs.find((p) => matchFilter(p, f));
    if (!doc) {
      const created: Doc = {
        _id: new Types.ObjectId(),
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
        defaultReminderOffsetMinutes: 5,
        ...(u.$setOnInsert || {})
      };
      stores.prefs.push(created);
      doc = created;
    }
    applyPatch(doc, u);
    return doc;
  };

  const origTaskFindById = FollowUpTask.findById;
  const origTaskFind = FollowUpTask.find;
  (FollowUpTask as any).findById = (id: unknown) =>
    makeChain(() => stores.tasks.find((t) => t._id.toString() === String(id)) || null);
  (FollowUpTask as any).find = (f: Doc = {}) =>
    makeChain(() => stores.tasks.filter((t) => matchFilter(t, f)));

  const origEnqFindById = Enquiry.findById;
  const origEnqFind = Enquiry.find;
  (Enquiry as any).findById = (id: unknown) =>
    makeChain(() => stores.enquiries.find((e) => e._id.toString() === String(id)) || null);
  (Enquiry as any).find = (f: Doc = {}) =>
    makeChain(() => stores.enquiries.filter((e) => matchFilter(e, f)));

  const origUserFindById = User.findById;
  const origUserFind = User.find;
  const origUserFindOne = User.findOne;
  (User as any).findById = (id: unknown) =>
    makeChain(() => stores.users.get(String(id)) || null);
  (User as any).find = (f: Doc = {}) =>
    makeChain(() => Array.from(stores.users.values()).filter((u) => matchFilter(u, f)));
  (User as any).findOne = (f: Doc = {}) =>
    makeChain(() => Array.from(stores.users.values()).find((u) => matchFilter(u, f)) || null);

  let server: http.Server | undefined;

  try {
    const adminId = new Types.ObjectId();
    const agentAId = new Types.ObjectId();
    const agentBId = new Types.ObjectId();
    stores.users.set(adminId.toString(), {
      _id: adminId,
      name: 'Admin User',
      email: 'admin@test.local',
      role: 'ADMIN',
      isActive: true
    });
    stores.users.set(agentAId.toString(), {
      _id: agentAId,
      name: 'Agent Alpha',
      email: 'alpha@test.local',
      role: 'SALES',
      isActive: true
    });
    stores.users.set(agentBId.toString(), {
      _id: agentBId,
      name: 'Agent Beta',
      email: 'beta@test.local',
      role: 'SALES',
      isActive: true
    });

    const pushedPayloads: any[] = [];
    setFirebaseUnconfiguredForTests(false);
    setFirebaseMessagingAdapterForTests({
      send: async () => 'single-id',
      sendEachForMulticast: async (msg) => {
        pushedPayloads.push(msg);
        return {
          successCount: msg.tokens.length,
          failureCount: 0,
          responses: msg.tokens.map((_, i) => ({ success: true, messageId: `msg-${i}` }))
        };
      }
    });

    await fcmDispatchService.registerDeviceToken(agentAId.toString(), {
      token: 'agentA-valid-device-token-1234567890',
      platform: 'android',
      deviceId: 'android-a',
      deviceName: 'Pixel on Android',
      browser: 'Google Chrome'
    });
    await fcmDispatchService.registerDeviceToken(agentBId.toString(), {
      token: 'agentB-valid-device-token-1234567890',
      platform: 'web',
      deviceId: 'web-b',
      deviceName: 'Edge on Windows',
      browser: 'Microsoft Edge'
    });

    // STEP 3.1: Deterministic fake clock - 10:30 AM IST -> 10:25 ADVANCE, 10:30 DUE, 10:45 OVERDUE
    {
      const enqId = new Types.ObjectId();
      const taskId = new Types.ObjectId();
      const eventDate = zonedDateTimeToUtcDate('2026-12-15', '10:30 AM', CRM_BUSINESS_TIMEZONE)!;
      stores.enquiries.push({
        _id: enqId,
        name: 'Sharma Holdings',
        projectName: 'Skyline',
        currentStage: 'FOLLOW_UP',
        status: 'ACTIVE',
        isDoNotContact: false,
        assignedTo: agentAId
      });
      const taskDoc: any = {
        _id: taskId,
        enquiryId: enqId,
        assignedTo: agentAId,
        purpose: 'CALL',
        followUpDate: eventDate,
        followUpTime: '10:30 AM',
        status: 'PENDING',
        save: wrapSave(stores.tasks)
      };
      stores.tasks.push(taskDoc);

      const t1000 = zonedDateTimeToUtcDate('2026-12-15', '10:00 AM', CRM_BUSINESS_TIMEZONE)!;
      const t1025 = zonedDateTimeToUtcDate('2026-12-15', '10:25 AM', CRM_BUSINESS_TIMEZONE)!;
      const t1030 = zonedDateTimeToUtcDate('2026-12-15', '10:30 AM', CRM_BUSINESS_TIMEZONE)!;
      const t1045 = zonedDateTimeToUtcDate('2026-12-15', '10:45 AM', CRM_BUSINESS_TIMEZONE)!;

      const created = await notificationJobService.scheduleJobsForTask({
        task: taskDoc,
        customerName: 'Sharma Holdings',
        now: t1000
      });
      assert.strictEqual(created, 3);

      const scheduler = new NotificationSchedulerService();
      // At 10:24 AM -> 0 fired
      const beforeAdvance = await scheduler.runCycle(new Date(t1025.getTime() - 60_000));
      assert.strictEqual(beforeAdvance.jobsSent, 0);

      // At 10:25 AM -> exact ADVANCE fired
      const at1025 = await scheduler.runCycle(t1025);
      assert.strictEqual(at1025.jobsSent, 1);
      assert.strictEqual(
        stores.notifications[stores.notifications.length - 1].type,
        'CALLBACK_REMINDER'
      );

      // At 10:30 AM -> DUE fired
      const at1030 = await scheduler.runCycle(t1030);
      assert.strictEqual(at1030.jobsSent, 1);

      // At 10:45 AM while still PENDING -> OVERDUE fired
      const at1045 = await scheduler.runCycle(t1045);
      assert.strictEqual(at1045.jobsSent, 1);
      assert.strictEqual(
        stores.notifications[stores.notifications.length - 1].type,
        'FOLLOW_UP_OVERDUE'
      );
      await fcmDispatchService.waitForIdle();
      pass('1. Fake clock: 10:30 AM IST fires advance (10:25), due (10:30), overdue (10:45)');
    }

    // STEP 3.2: Midnight rollover check + <5m immediate catch-up + already-due rules
    {
      const dec15Midnight = zonedDateTimeToUtcDate('2026-12-15', '12:03 AM', CRM_BUSINESS_TIMEZONE)!;
      const dec14_2330 = zonedDateTimeToUtcDate('2026-12-14', '11:30 PM', CRM_BUSINESS_TIMEZONE)!;
      const dec14_2358 = zonedDateTimeToUtcDate('2026-12-14', '11:58 PM', CRM_BUSINESS_TIMEZONE)!;
      const midnightPlan = computeReminderJobTimestamps({
        eventAt: dec15Midnight,
        notifyBeforeMinutes: 5,
        now: dec14_2330,
        includeOverdue: true
      });
      assert.strictEqual(
        midnightPlan.find((p) => p.phase === 'ADVANCE')!.scheduledAt.toISOString(),
        dec14_2358.toISOString()
      );

      const t1027 = zonedDateTimeToUtcDate('2026-12-15', '10:27 AM', CRM_BUSINESS_TIMEZONE)!;
      const t1030 = zonedDateTimeToUtcDate('2026-12-15', '10:30 AM', CRM_BUSINESS_TIMEZONE)!;
      const under5Plan = computeReminderJobTimestamps({
        eventAt: t1030,
        notifyBeforeMinutes: 5,
        now: t1027,
        includeOverdue: true
      });
      assert.strictEqual(under5Plan.find((p) => p.phase === 'ADVANCE')!.isImmediateCatchup, true);

      const daily = advanceRecurringIstSchedule('2026-12-31', '10:30', 'DAILY')!;
      assert.strictEqual(daily.reminderDate, '2027-01-01');
      pass('2. Midnight IST transition, <5m catch-up, and recurring IST rollovers');
    }

    // STEP 3.3: Reschedule cancels old jobs; Completion cancels future jobs
    {
      stores.jobs.length = 0;
      stores.notifications.length = 0;
      const enqId = new Types.ObjectId();
      const taskId = new Types.ObjectId();
      const t1000 = zonedDateTimeToUtcDate('2026-12-16', '10:00 AM', CRM_BUSINESS_TIMEZONE)!;
      const t1030 = zonedDateTimeToUtcDate('2026-12-16', '10:30 AM', CRM_BUSINESS_TIMEZONE)!;
      const t1025 = zonedDateTimeToUtcDate('2026-12-16', '10:25 AM', CRM_BUSINESS_TIMEZONE)!;
      const t1400 = zonedDateTimeToUtcDate('2026-12-16', '02:00 PM', CRM_BUSINESS_TIMEZONE)!;

      stores.enquiries.push({
        _id: enqId,
        name: 'Reschedule Lead',
        status: 'ACTIVE',
        isDoNotContact: false,
        assignedTo: agentAId
      });
      const task: any = {
        _id: taskId,
        enquiryId: enqId,
        assignedTo: agentAId,
        purpose: 'MEETING',
        followUpDate: t1030,
        followUpTime: '10:30 AM',
        status: 'PENDING',
        save: wrapSave(stores.tasks)
      };
      stores.tasks.push(task);

      await notificationJobService.scheduleJobsForTask({ task, customerName: 'Reschedule Lead', now: t1000 });
      // Reschedule to 2:00 PM
      task.followUpDate = t1400;
      task.followUpTime = '02:00 PM';
      await notificationJobService.rescheduleJobsForTask({ task, customerName: 'Reschedule Lead', now: t1000 });

      const cancelledOld = stores.jobs.filter((j) => j.taskId?.toString() === taskId.toString() && j.status === 'CANCELLED');
      assert.strictEqual(cancelledOld.length, 3, 'All 3 old 10:30 AM jobs must be CANCELLED');

      const scheduler = new NotificationSchedulerService();
      const runAt1025 = await scheduler.runCycle(t1025);
      assert.strictEqual(runAt1025.jobsSent, 0, 'Obsolete 10:25 AM job must NOT fire');

      // Now complete the task -> remaining 2:00 PM jobs cancelled
      task.status = 'COMPLETED';
      await notificationJobService.cancelJobsForTask(taskId.toString(), 'TASK_COMPLETED', t1025);
      const pendingLeft = stores.jobs.filter((j) => j.taskId?.toString() === taskId.toString() && j.status === 'PENDING');
      assert.strictEqual(pendingLeft.length, 0, 'Completing task cancels all future pending jobs');
      pass('3. Rescheduling cancels 10:25 AM jobs; completion cancels remaining future notifications');
    }

    // STEP 3.4: Reassignment transfers scheduled reminders to new owner only
    {
      stores.jobs.length = 0;
      stores.notifications.length = 0;
      const enqId = new Types.ObjectId();
      const taskId = new Types.ObjectId();
      const t1100 = zonedDateTimeToUtcDate('2026-12-17', '11:00 AM', CRM_BUSINESS_TIMEZONE)!;
      const t1200 = zonedDateTimeToUtcDate('2026-12-17', '12:00 PM', CRM_BUSINESS_TIMEZONE)!;
      const t1155 = zonedDateTimeToUtcDate('2026-12-17', '11:55 AM', CRM_BUSINESS_TIMEZONE)!;

      stores.enquiries.push({
        _id: enqId,
        name: 'Transferred Lead',
        status: 'ACTIVE',
        isDoNotContact: false,
        assignedTo: agentAId
      });
      const task: any = {
        _id: taskId,
        enquiryId: enqId,
        assignedTo: agentAId,
        purpose: 'SITE_VISIT',
        followUpDate: t1200,
        followUpTime: '12:00 PM',
        status: 'PENDING',
        save: wrapSave(stores.tasks)
      };
      stores.tasks.push(task);

      await notificationJobService.scheduleJobsForTask({ task, customerName: 'Transferred Lead', now: t1100 });
      // Reassign enquiry & task from Agent A -> Agent B
      await notificationJobService.onLeadOwnershipChanged({
        enquiryId: enqId.toString(),
        previousOwnerId: agentAId.toString(),
        newOwnerId: agentBId.toString(),
        customerName: 'Transferred Lead',
        now: t1100
      });

      const runAt1155 = await notificationJobService.processDueJobs({ now: t1155 });
      assert.strictEqual(runAt1155.sent, 1);
      assert.strictEqual(stores.notifications.length, 1);
      assert.strictEqual(
        stores.notifications[0].recipient.toString(),
        agentBId.toString(),
        'Only new assignee Agent B should receive reminder after reassignment'
      );
      pass('4. Reassignment cancels old owner jobs and routes notifications strictly to new owner');
    }

    // STEP 3.5: Server restart persistence + Multi-worker race safety (zero duplicates)
    {
      stores.jobs.length = 0;
      stores.notifications.length = 0;
      const tStart = zonedDateTimeToUtcDate('2026-12-18', '09:00 AM', CRM_BUSINESS_TIMEZONE)!;
      const tDue = zonedDateTimeToUtcDate('2026-12-18', '09:10 AM', CRM_BUSINESS_TIMEZONE)!;

      const enqId = new Types.ObjectId();
      const taskId = new Types.ObjectId();
      stores.enquiries.push({ _id: enqId, name: 'Restart Client', status: 'ACTIVE', assignedTo: agentAId });
      const task: any = {
        _id: taskId,
        enquiryId: enqId,
        assignedTo: agentAId,
        purpose: 'CALL',
        followUpDate: tDue,
        followUpTime: '09:10 AM',
        status: 'PENDING',
        save: wrapSave(stores.tasks)
      };
      stores.tasks.push(task);

      const workerBeforeRestart = new NotificationJobService();
      await workerBeforeRestart.scheduleJobsForTask({ task, customerName: 'Restart Client', now: tStart });

      // Simulate server restart + two concurrent workers racing for the due 09:05 AM job
      const t0905 = zonedDateTimeToUtcDate('2026-12-18', '09:05 AM', CRM_BUSINESS_TIMEZONE)!;
      const worker1 = new NotificationJobService();
      const worker2 = new NotificationJobService();
      const [r1, r2] = await Promise.all([
        worker1.processDueJobs({ now: t0905, workerId: 'worker-1' }),
        worker2.processDueJobs({ now: t0905, workerId: 'worker-2' })
      ]);

      assert.strictEqual(r1.sent + r2.sent, 1, 'Exactly 1 worker claims and dispatches the due job');
      assert.strictEqual(stores.notifications.length, 1, 'Zero duplicate notifications created across workers');
      pass('5. Server restart persistence and multi-worker atomic claim produce zero duplicates');
    }

    // STEP 3.6: Personal Reminders + 1-Minute Test Reminder + Recurring + No Legacy 30m Flooding
    {
      stores.jobs.length = 0;
      stores.notifications.length = 0;
      stores.tasks.length = 0;
      stores.enquiries.length = 0;
      stores.reminders.length = 0;
      const actorA = { id: agentAId.toString(), email: 'alpha@test.local', name: 'Agent Alpha', role: 'SALES' as const };
      const actorB = { id: agentBId.toString(), email: 'beta@test.local', name: 'Agent Beta', role: 'SALES' as const };

      const futureDateKey = new Intl.DateTimeFormat('en-CA', {
        timeZone: CRM_BUSINESS_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(new Date(Date.now() + 2 * 24 * 60 * 60_000));

      const createRes = await personalReminderService.createReminder(actorA, {
        title: 'Call NRI Buyer',
        description: 'Confirm floor plan options',
        reminderDate: futureDateKey,
        reminderTime: '11:00 AM',
        notifyBeforeMinutes: 5,
        priority: 'HIGH'
      });
      assert.strictEqual(createRes.success, true);
      const remId = createRes.reminder!.id;

      // Cross-user isolation
      const forbidden = await personalReminderService.completeReminder(remId, actorB);
      assert.strictEqual(forbidden.statusCode, 403, 'Personal reminder is private to owner');

      // Reschedule personal reminder from 11:00 AM -> 03:00 PM IST
      const t1500 = zonedDateTimeToUtcDate(futureDateKey, '03:00 PM', CRM_BUSINESS_TIMEZONE)!;
      const updateRes = await personalReminderService.updateReminder(remId, actorA, {
        reminderDate: futureDateKey,
        reminderTime: '03:00 PM'
      });
      assert.strictEqual(updateRes.success, true, 'Personal reminder update must persist cleanly');
      assert.strictEqual(updateRes.reminder?.scheduleVersion, 2);

      // Verify v1 jobs cancelled & v2 ADVANCE job scheduled for 2:55 PM IST
      const cancelledV1 = stores.jobs.filter(
        (j) => j.reminderId?.toString() === remId && j.scheduleVersion === 1 && j.status === 'CANCELLED'
      );
      const v2Advance = stores.jobs.find(
        (j) =>
          j.reminderId?.toString() === remId &&
          j.scheduleVersion === 2 &&
          j.timingPhase === 'ADVANCE' &&
          j.status === 'PENDING'
      );
      assert.strictEqual(cancelledV1.length, 2, 'Old 11:00 AM reminder jobs must be CANCELLED');
      assert.ok(v2Advance, 'Rescheduled 2:55 PM IST ADVANCE job must exist');

      const t1435 = new Date(t1500.getTime() - 25 * 60_000); // 2:35 PM (inside legacy 30m window, outside 5m)
      const scheduler = new NotificationSchedulerService();
      const legacyCheck = await scheduler.runCycle(t1435);
      assert.strictEqual(legacyCheck.jobsSent, 0, 'Must NOT trigger legacy 30-min flood before 5-min window');
      const diagAfterLegacy = await scheduler.getDiagnostics();
      assert.strictEqual(diagAfterLegacy.lastCycleError, null, 'Scheduler cycle must produce zero errors');

      const t1455 = new Date(t1500.getTime() - 5 * 60_000); // 2:55 PM IST
      assert.strictEqual(
        new Date(v2Advance!.scheduledAt).toISOString(),
        t1455.toISOString(),
        'Advance job scheduledAt must equal exact 2:55 PM IST'
      );
      const fiveMinCheck = await scheduler.runCycle(t1455);
      const diagAfter5Min = await scheduler.getDiagnostics();
      assert.strictEqual(diagAfter5Min.lastCycleError, null, '5-min cycle must complete with zero errors');
      assert.strictEqual(fiveMinCheck.jobsSent, 1, 'Exact 5-min personal reminder fires at 2:55 PM IST');
      assert.strictEqual(stores.notifications[0]?.type, 'PERSONAL_REMINDER');
      assert.strictEqual(stores.notifications[0]?.recipient?.toString(), agentAId.toString());

      const completeRes = await personalReminderService.completeReminder(remId, actorA);
      assert.strictEqual(completeRes.success, true);
      const atDue = await scheduler.runCycle(t1500);
      assert.strictEqual(atDue.jobsSent, 0, 'Completed personal reminder skips DUE push');

      // Recurring DAILY personal reminder CRUD & next-day rollover on DUE fire
      const recRes = await personalReminderService.createReminder(actorA, {
        title: 'Daily Pipeline Check',
        reminderDate: '2026-12-22',
        reminderTime: '10:00 AM',
        notifyBeforeMinutes: 5,
        repeatFrequency: 'DAILY'
      });
      assert.strictEqual(recRes.success, true);
      const recDueAt = zonedDateTimeToUtcDate('2026-12-22', '10:00 AM', CRM_BUSINESS_TIMEZONE)!;
      const recFire = await scheduler.runCycle(recDueAt);
      assert.ok(recFire.jobsSent >= 1);
      const listAfterRec = await personalReminderService.listReminders(actorA, { status: 'PENDING' });
      const advancedRec = listAfterRec.reminders.find((r) => r.id === recRes.reminder!.id);
      assert.strictEqual(advancedRec?.reminderDate, '2026-12-23', 'DAILY reminder rolls forward cleanly');

      assert.strictEqual((await personalReminderService.cancelReminder(recRes.reminder!.id, actorA)).success, true);
      assert.strictEqual((await personalReminderService.deleteReminder(recRes.reminder!.id, actorA)).success, true);

      // 1-Minute test reminder
      const nowTest = new Date('2026-12-21T06:00:00.000Z');
      const testJob = await notificationJobService.scheduleOneMinuteTestReminder(agentAId.toString(), nowTest);
      assert.ok(testJob);
      const before60s = await notificationJobService.processDueJobs({ now: new Date(nowTest.getTime() + 50_000) });
      assert.strictEqual(before60s.sent, 0);
      const at60s = await notificationJobService.processDueJobs({ now: new Date(nowTest.getTime() + 61_000) });
      assert.strictEqual(at60s.sent, 1);
      pass('6. Personal reminders (CRUD/privacy/reschedule/complete/cancel/delete/daily), 1-min test reminder & no 30m flood');
    }

    // STEP 4: API routes (/api/v1/reminders, /devices, /test-push, /test-reminder, /diagnostics) & Firebase status
    {
      const app = createApp();
      let baseUrl = '';
      await new Promise<void>((resolve) => {
        server = app.listen(0, () => {
          const addr = server?.address();
          if (addr && typeof addr !== 'string') baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });

      const reqJson = async (method: string, routePath: string, token: string, body?: unknown) => {
        const res = await fetch(`${baseUrl}${routePath}`, {
          method,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: body !== undefined ? JSON.stringify(body) : undefined
        });
        return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
      };

      const adminJwt = authService.generateToken({ id: adminId.toString(), email: 'admin@test.local', role: 'ADMIN' });
      const salesJwt = authService.generateToken({ id: agentAId.toString(), email: 'alpha@test.local', role: 'SALES' });

      const diagDenied = await reqJson('GET', '/api/v1/notifications/diagnostics', salesJwt);
      assert.strictEqual(diagDenied.status, 403);
      const diagOk = await reqJson('GET', '/api/v1/notifications/diagnostics', adminJwt);
      assert.strictEqual(diagOk.status, 200);
      assert.strictEqual(diagOk.json?.data?.firebase?.messagingReady, true);

      const devList = await reqJson('GET', '/api/v1/notifications/devices', salesJwt);
      assert.strictEqual(devList.status, 200);
      assert.ok(Array.isArray(devList.json?.data?.devices));
      assert.ok(!JSON.stringify(devList.json).includes('agentA-valid-device-token'));

      const testPush = await reqJson('POST', '/api/v1/notifications/test-push', salesJwt, {});
      assert.strictEqual(testPush.status, 200);
      assert.strictEqual(testPush.json?.data?.deliveryStatus, 'SENT');

      const testRem = await reqJson('POST', '/api/v1/notifications/test-reminder', salesJwt, {});
      assert.strictEqual(testRem.status, 201);

      const remApi = await reqJson('POST', '/api/v1/reminders', salesJwt, {
        title: 'API Reminder Check',
        reminderDate: '2026-12-22',
        reminderTime: '09:30'
      });
      assert.strictEqual(remApi.status, 201);

      const health = getFirebaseHealthStatus();
      assert.strictEqual(health.messagingReady, true);
      pass('7. New API routes (/reminders, /devices, /test-push, /test-reminder, /diagnostics) verified');
    }

    // STEP 5: Push Delivery Regression Suite (Origin Isolation, Android Chrome, Targeted Test Push, Rotation, Legacy, Rejections, Dedup)
    {
      const origNodeEnv = env.NODE_ENV;
      const origAllowLocalhost = env.ALLOW_LOCALHOST_PUSH;
      const origAllowProdFromDev = env.ALLOW_PROD_PUSH_FROM_DEV;
      const origProcNodeEnv = process.env.NODE_ENV;
      const origProcAllowLocalhost = process.env.ALLOW_LOCALHOST_PUSH;
      const origProcAllowProdFromDev = process.env.ALLOW_PROD_PUSH_FROM_DEV;
      const applyPushEnv = (mode: 'production' | 'development') => {
        const allowLocalhost = mode === 'development' ? 'true' : 'false';
        env.NODE_ENV = mode;
        env.ALLOW_LOCALHOST_PUSH = allowLocalhost;
        env.ALLOW_PROD_PUSH_FROM_DEV = 'false';
        process.env.NODE_ENV = mode;
        process.env.ALLOW_LOCALHOST_PUSH = allowLocalhost;
        process.env.ALLOW_PROD_PUSH_FROM_DEV = 'false';
      };
      let regressionServer: http.Server | undefined;

      try {
        stores.devices.length = 0;
        stores.notifications.length = 0;
        stores.jobs.length = 0;
        stores.tasks.length = 0;
        stores.enquiries.length = 0;
        stores.reminders.length = 0;
        pushedPayloads.length = 0;

        // Register mixed localhost + production Android Chrome + production Desktop Chrome for Agent A, plus Agent B device
        await fcmDispatchService.registerDeviceToken(agentAId.toString(), {
          token: 'localhost-desktop-token-1234567890',
          platform: 'web',
          deviceId: 'dev-localhost-desktop',
          deviceName: 'Google Chrome on Windows',
          browser: 'Google Chrome',
          origin: 'http://localhost:5173'
        });
        await fcmDispatchService.registerDeviceToken(agentAId.toString(), {
          token: 'prod-android-chrome-token-1234567890',
          platform: 'web',
          deviceId: 'prod-android-chrome',
          deviceName: 'Google Chrome on Android',
          browser: 'Google Chrome',
          origin: 'https://neuwayscrm.vercel.app'
        });
        await fcmDispatchService.registerDeviceToken(agentAId.toString(), {
          token: 'prod-desktop-chrome-token-1234567890',
          platform: 'web',
          deviceId: 'prod-desktop-chrome',
          deviceName: 'Google Chrome on Windows',
          browser: 'Google Chrome',
          origin: 'https://neuwayscrm.vercel.app'
        });
        await fcmDispatchService.registerDeviceToken(agentBId.toString(), {
          token: 'agentB-prod-device-token-1234567890',
          platform: 'web',
          deviceId: 'agentB-prod-device',
          deviceName: 'Google Chrome on Android',
          browser: 'Google Chrome',
          origin: 'https://neuwayscrm.vercel.app'
        });

        // 5.1 Production excludes localhost tokens & includes valid Android Chrome + desktop prod tokens with high urgency
        applyPushEnv('production');

        const prodNotif = await notificationService.createNotification({
          recipient: agentAId,
          type: 'NEW_FOLLOW_UP',
          title: 'Follow-up Scheduled',
          message: 'Follow-up scheduled for today.',
          priority: 'NORMAL',
          skipAutoEnqueue: true
        });
        assert.ok(prodNotif);
        const prodStatus = await fcmDispatchService.dispatchNotificationById(prodNotif!._id.toString());
        assert.strictEqual(prodStatus, 'SENT');
        const lastProdPayload = pushedPayloads[pushedPayloads.length - 1];
        assert.strictEqual(lastProdPayload.tokens.length, 2, 'Production must dispatch to both prod Android and prod Desktop');
        assert.ok(lastProdPayload.tokens.includes('prod-android-chrome-token-1234567890'), 'Android Chrome prod token included');
        assert.ok(lastProdPayload.tokens.includes('prod-desktop-chrome-token-1234567890'), 'Desktop prod token included');
        assert.ok(!lastProdPayload.tokens.includes('localhost-desktop-token-1234567890'), 'Localhost token excluded in production');
        assert.strictEqual(lastProdPayload.webpush?.headers?.Urgency, 'high', 'CRM alerts wake locked Android Chrome with high urgency');
        pass('8. Production excludes localhost tokens and delivers high-urgency webpush to Android Chrome & Desktop');

        // 5.2 Development excludes production tokens when ALLOW_PROD_PUSH_FROM_DEV=false
        applyPushEnv('development');
        pushedPayloads.length = 0;

        const devNotif = await notificationService.createNotification({
          recipient: agentAId,
          type: 'NEW_ACTIVITY',
          title: 'Local Dev Activity',
          message: 'Local activity test.',
          skipAutoEnqueue: true
        });
        assert.strictEqual(await fcmDispatchService.dispatchNotificationById(devNotif!._id.toString()), 'SENT');
        assert.deepStrictEqual(
          pushedPayloads[0].tokens,
          ['localhost-desktop-token-1234567890'],
          'Local dev must never send pushes to production tokens when ALLOW_PROD_PUSH_FROM_DEV=false'
        );
        pass('9. Mixed prod/dev isolation: local dev excludes production devices');

        // 5.3 Current-device-only test push & ownership authorization
        applyPushEnv('production');
        pushedPayloads.length = 0;

        const app2 = createApp();
        let baseUrl2 = '';
        await new Promise<void>((resolve) => {
          regressionServer = app2.listen(0, () => {
            const addr = regressionServer?.address();
            if (addr && typeof addr !== 'string') baseUrl2 = `http://127.0.0.1:${addr.port}`;
            resolve();
          });
        });

        const reqJson2 = async (method: string, routePath: string, token: string, body?: unknown) => {
          const res = await fetch(`${baseUrl2}${routePath}`, {
            method,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: body !== undefined ? JSON.stringify(body) : undefined
          });
          return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
        };

        const agentAJwt = authService.generateToken({
          id: agentAId.toString(),
          email: 'alpha@test.local',
          role: 'SALES'
        });

        const targetedRes = await reqJson2('POST', '/api/v1/notifications/test-push', agentAJwt, {
          deviceId: 'prod-android-chrome'
        });
        assert.strictEqual(targetedRes.status, 200);
        assert.strictEqual(targetedRes.json?.data?.targetedCurrentDevice, true);
        assert.strictEqual(targetedRes.json?.data?.activeDevicesCount, 1);
        assert.deepStrictEqual(
          pushedPayloads[pushedPayloads.length - 1].tokens,
          ['prod-android-chrome-token-1234567890'],
          'Targeted test push must only target the current deviceId'
        );

        const forbiddenForeign = await reqJson2('POST', '/api/v1/notifications/test-push', agentAJwt, {
          deviceId: 'agentB-prod-device'
        });
        assert.strictEqual(forbiddenForeign.status, 403, 'Cannot target another employee deviceId');

        const missingCurrent = await reqJson2('POST', '/api/v1/notifications/test-push', agentAJwt, {
          deviceId: 'unregistered-device-xyz'
        });
        assert.strictEqual(missingCurrent.status, 400, 'Unregistered current device returns clear 400 guidance');
        pass('10. Current-device-only test push & cross-user device ownership authorization enforced');

        // 5.4 Token rotation, legacy unknown origin handling, and origin metadata refresh
        await fcmDispatchService.registerDeviceToken(agentAId.toString(), {
          token: 'prod-android-chrome-rotated-token-9999',
          platform: 'web',
          deviceId: 'prod-android-chrome',
          deviceName: 'Google Chrome on Android',
          browser: 'Google Chrome',
          origin: 'https://neuwayscrm.vercel.app'
        });
        const oldRotated = stores.devices.find((d) => d.token === 'prod-android-chrome-token-1234567890');
        const newRotated = stores.devices.find((d) => d.token === 'prod-android-chrome-rotated-token-9999');
        assert.strictEqual(oldRotated?.isActive, false);
        assert.strictEqual(oldRotated?.invalidationReason, 'TOKEN_ROTATED');
        assert.strictEqual(newRotated?.isActive, true);

        // Legacy token without origin -> preserved as unknown for prod safety, then refreshed on re-registration
        await fcmDispatchService.registerDeviceToken(agentAId.toString(), {
          token: 'legacy-unknown-origin-token-123456',
          platform: 'web',
          deviceId: 'legacy-web-device',
          browser: 'Google Chrome'
        });
        const legacyDoc = stores.devices.find((d) => d.token === 'legacy-unknown-origin-token-123456');
        assert.strictEqual(legacyDoc?.environment, 'unknown');

        // Token with origin='http://localhost:5173' even if environment field was stale 'unknown' must still be excluded in prod
        stores.devices.push({
          _id: new Types.ObjectId(),
          userId: agentAId,
          token: 'stale-env-localhost-token-123456789',
          platform: 'web',
          deviceId: 'stale-env-localhost',
          browser: 'Google Chrome',
          origin: 'http://localhost:5173',
          environment: 'unknown',
          isActive: true,
          lastSeenAt: new Date()
        });

        pushedPayloads.length = 0;
        const legacyCheckNotif = await notificationService.createNotification({
          recipient: agentAId,
          type: 'SYSTEM_ALERT',
          title: 'Legacy Origin Check',
          message: 'Checking legacy handling.',
          skipAutoEnqueue: true
        });
        await fcmDispatchService.dispatchNotificationById(legacyCheckNotif!._id.toString());
        const legacySentTokens = pushedPayloads[pushedPayloads.length - 1].tokens;
        assert.ok(legacySentTokens.includes('legacy-unknown-origin-token-123456'), 'Legacy unknown origin safely allowed in prod');
        assert.ok(!legacySentTokens.includes('stale-env-localhost-token-123456789'), 'Localhost origin with stale unknown env excluded in prod');

        // Refresh missing origin metadata during registration
        await fcmDispatchService.registerDeviceToken(agentAId.toString(), {
          token: 'legacy-unknown-origin-token-123456',
          platform: 'web',
          deviceId: 'legacy-web-device',
          browser: 'Google Chrome',
          origin: 'https://neuwayscrm.vercel.app'
        });
        assert.strictEqual(legacyDoc?.origin, 'https://neuwayscrm.vercel.app');
        assert.strictEqual(legacyDoc?.environment, 'production');
        pass('11. Token rotation, legacy unknown-origin safety, and origin metadata refresh verified');

        // 5.5 Firebase rejection/invalid token deactivation, retry dedup, and SW ack stage transition
        setFirebaseMessagingAdapterForTests({
          send: async () => 'single-id',
          sendEachForMulticast: async (msg): Promise<BatchResponse> => {
            pushedPayloads.push(msg);
            const responses: SendResponse[] = msg.tokens.map((t, idx): SendResponse =>
              t.includes('legacy-unknown')
                ? {
                    success: false,
                    error: new FirebaseError({
                      code: 'messaging/registration-token-not-registered',
                      message: 'Requested entity was not found.'
                    })
                  }
                : { success: true, messageId: `ok-${idx}` }
            );
            return {
              successCount: msg.tokens.filter((t) => !t.includes('legacy-unknown')).length,
              failureCount: msg.tokens.filter((t) => t.includes('legacy-unknown')).length,
              responses
            };
          }
        });

        const partialNotif = await notificationService.createNotification({
          recipient: agentAId,
          type: 'PERSONAL_REMINDER',
          title: 'Call Client',
          message: 'Reminder test.',
          idempotencyKey: 'dedup_regression_key_1',
          skipAutoEnqueue: true
        });
        const dupNotif = await notificationService.createNotification({
          recipient: agentAId,
          type: 'PERSONAL_REMINDER',
          title: 'Call Client',
          message: 'Reminder test.',
          idempotencyKey: 'dedup_regression_key_1',
          skipAutoEnqueue: true
        });
        assert.strictEqual(partialNotif!._id.toString(), dupNotif!._id.toString(), 'Duplicate idempotencyKey returns single notification');

        const partialStatus = await fcmDispatchService.dispatchNotificationById(partialNotif!._id.toString());
        assert.strictEqual(partialStatus, 'SENT', 'All healthy devices accepted while permanently invalid token deactivated');
        assert.strictEqual(legacyDoc?.isActive, false, 'Permanent FCM rejection deactivates invalid token');
        assert.strictEqual(legacyDoc?.invalidationReason, 'FCM_INVALID_OR_UNREGISTERED');
        const persistedPartial = stores.notifications.find(
          (n) => n._id.toString() === partialNotif!._id.toString()
        );
        assert.strictEqual(persistedPartial?.deliveryStage, 'FCM_ACCEPTED', 'Stage stays FCM_ACCEPTED before device ack');

        // Retry must not re-send to already-accepted devices
        pushedPayloads.length = 0;
        const retryStatus = await fcmDispatchService.dispatchNotificationById(partialNotif!._id.toString(), {
          attempt: 2
        });
        assert.strictEqual(retryStatus, 'SENT');
        assert.strictEqual(pushedPayloads.length, 0, 'Retry skips already-accepted devices to prevent duplicates');

        // Simulate Service Worker ack endpoint
        const ackRes = await reqJson2(
          'POST',
          `/api/v1/notifications/${partialNotif!._id.toString()}/ack`,
          agentAJwt,
          { deliveryStage: 'DISPLAY_REQUESTED', deviceId: 'prod-android-chrome', platform: 'web' }
        );
        assert.strictEqual(ackRes.status, 200);
        const persistedAfterAck = stores.notifications.find(
          (n) => n._id.toString() === partialNotif!._id.toString()
        );
        assert.strictEqual(persistedAfterAck?.deliveryStage, 'DISPLAY_REQUESTED', 'SW ack transitions stage from FCM_ACCEPTED to DISPLAY_REQUESTED');
        pass('12. Firebase rejection cleanup, duplicate prevention, and FCM_ACCEPTED vs SW ack verified');
      } finally {
        if (regressionServer) {
          await new Promise<void>((resolve) => regressionServer!.close(() => resolve()));
        }
        env.NODE_ENV = origNodeEnv;
        env.ALLOW_LOCALHOST_PUSH = origAllowLocalhost;
        env.ALLOW_PROD_PUSH_FROM_DEV = origAllowProdFromDev;
        if (origProcNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = origProcNodeEnv;
        if (origProcAllowLocalhost === undefined) delete process.env.ALLOW_LOCALHOST_PUSH;
        else process.env.ALLOW_LOCALHOST_PUSH = origProcAllowLocalhost;
        if (origProcAllowProdFromDev === undefined) delete process.env.ALLOW_PROD_PUSH_FROM_DEV;
        else process.env.ALLOW_PROD_PUSH_FROM_DEV = origProcAllowProdFromDev;
      }
    }

    console.log(`\nAll ${passed} FCM & deterministic scheduler tests passed.`);
  } finally {
    await fcmDispatchService.waitForIdle();
    fcmDispatchService.clearPendingTimers();
    setFirebaseMessagingAdapterForTests(null);
    setFirebaseUnconfiguredForTests(false);

    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }

    (mongoose.connection as any).readyState = origReady;
    (mongoose.connection as any).db = origDb;
    ScheduledNotificationJob.prototype.save = origJobSave;
    ScheduledNotificationJob.findOne = origJobFindOne;
    ScheduledNotificationJob.findOneAndUpdate = origJobFindOneAndUpdate;
    ScheduledNotificationJob.updateMany = origJobUpdateMany;
    ScheduledNotificationJob.updateOne = origJobUpdateOne;
    ScheduledNotificationJob.find = origJobFind;
    ScheduledNotificationJob.countDocuments = origJobCount;
    PersonalReminder.prototype.save = origRemSave;
    PersonalReminder.findOne = origRemFindOne;
    PersonalReminder.findById = origRemFindById;
    PersonalReminder.find = origRemFind;
    PersonalReminder.countDocuments = origRemCount;
    Notification.prototype.save = origNotifSave;
    Notification.findOne = origNotifFindOne;
    Notification.findById = origNotifFindById;
    Notification.find = origNotifFind;
    Notification.updateOne = origNotifUpdateOne;
    Notification.countDocuments = origNotifCount;
    DeviceToken.findOneAndUpdate = origDevFindOneAndUpdate;
    DeviceToken.updateMany = origDevUpdateMany;
    DeviceToken.find = origDevFind;
    DeviceToken.findOne = origDevFindOne;
    NotificationPreference.findOne = origPrefFindOne;
    NotificationPreference.findOneAndUpdate = origPrefFindOneAndUpdate;
    FollowUpTask.findById = origTaskFindById;
    FollowUpTask.find = origTaskFind;
    Enquiry.findById = origEnqFindById;
    Enquiry.find = origEnqFind;
    User.findById = origUserFindById;
    User.find = origUserFind;
    User.findOne = origUserFindOne;

    for (const M of [
      ScheduledNotificationJob,
      PersonalReminder,
      Notification,
      DeviceToken,
      NotificationPreference,
      FollowUpTask,
      Enquiry,
      User
    ]) {
      delete (M as any)._isMocked;
    }
  }
}

void runTests().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
