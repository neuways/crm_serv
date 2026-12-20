import assert from 'node:assert';
import http from 'node:http';
import { Types } from 'mongoose';
import { MulticastMessage } from 'firebase-admin/messaging';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import {
  setFirebaseMessagingAdapterForTests,
  setFirebaseUnconfiguredForTests
} from '../config/firebase.js';
import { DeviceToken } from '../models/device-token.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { Notification } from '../models/notification.model.js';
import { NotificationPreference } from '../models/notification-preference.model.js';
import { PersonalReminder } from '../models/personal-reminder.model.js';
import { ScheduledNotificationJob } from '../models/scheduled-notification-job.model.js';
import { User } from '../models/user.model.js';
import { authService } from '../services/auth.service.js';
import { enquiryService } from '../services/enquiry.service.js';
import { fcmDispatchService } from '../services/fcm-dispatch.service.js';
import { CRM_BUSINESS_TIMEZONE, notificationJobService } from '../services/notification-job.service.js';
import { notificationSchedulerService } from '../services/notification-scheduler.service.js';
import { notificationService } from '../services/notification.service.js';
import { zonedDateTimeToUtcDate } from '../utils/followUpSchedule.js';

type Doc = Record<string, any>;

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
    const op = cond as Record<string, unknown>;
    if ('$ne' in op) return toComp(val) !== toComp(op.$ne);
    if ('$in' in op && Array.isArray(op.$in)) {
      const target = toComp(val);
      return op.$in.some((item) => toComp(item) === target);
    }
    if ('$lt' in op) return val !== null && val !== undefined && Number(toComp(val)) < Number(toComp(op.$lt));
    if ('$lte' in op) return val !== null && val !== undefined && Number(toComp(val)) <= Number(toComp(op.$lte));
    if ('$gt' in op) return val !== null && val !== undefined && Number(toComp(val)) > Number(toComp(op.$gt));
    if ('$gte' in op) return val !== null && val !== undefined && Number(toComp(val)) >= Number(toComp(op.$gte));
  }
  return toComp(val) === toComp(cond);
};

const matchFilter = (doc: Doc, filter: Doc = {}): boolean => {
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchFilter(doc, sub))) return false;
      continue;
    }
    if (!matchCond(doc[k], cond)) return false;
  }
  return true;
};

const applyPatch = (target: Doc, patch: Doc) => {
  if (patch.$set) {
    for (const [k, v] of Object.entries(patch.$set)) target[k] = v;
  }
  if (patch.$addToSet) {
    for (const [k, v] of Object.entries(patch.$addToSet)) {
      const arr = Array.isArray(target[k]) ? target[k] : [];
      const items = v && typeof v === 'object' && '$each' in (v as Doc) ? (v as Doc).$each : [v];
      for (const item of items) arr.push(item);
      target[k] = arr;
    }
  }
  if (!patch.$set && !patch.$addToSet) {
    for (const [k, v] of Object.entries(patch)) {
      if (!k.startsWith('$')) target[k] = v;
    }
  }
  target.updatedAt = new Date();
};

const makeChain = <T>(resolver: () => T) => {
  const c: any = {
    select: () => c,
    sort: () => c,
    skip: () => c,
    limit: () => c,
    populate: () => c,
    lean: async () => resolver(),
    exec: async () => resolver(),
    then: (res: (v: T) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(resolver()).then(res, rej),
    catch: (rej?: (e: unknown) => unknown) =>
      Promise.resolve(resolver()).catch(rej),
    finally: (cb?: () => void) =>
      Promise.resolve(resolver()).finally(cb)
  };
  return c;
};

async function runPhase8Tests() {
  console.log('\n============================================================');
  console.log('Phase 8 Verification: Schema, Scheduler, Events, Origin & Copy');
  console.log('============================================================\n');

  let passed = 0;
  const pass = (label: string) => {
    passed += 1;
    console.log(`[PASS] ${label}`);
  };

  const orig = {
    envNode: env.NODE_ENV,
    envAllowLocalhostPush: env.ALLOW_LOCALHOST_PUSH,
    envAllowProdFromDev: env.ALLOW_PROD_PUSH_FROM_DEV,
    procNodeEnv: process.env.NODE_ENV,
    procAllowLocalhostPush: process.env.ALLOW_LOCALHOST_PUSH,
    procAllowProdFromDev: process.env.ALLOW_PROD_PUSH_FROM_DEV,
    userFind: User.find,
    userFindById: User.findById,
    userFindOne: User.findOne,
    userMockFlag: (User as any)._isMocked,
    notifSave: Notification.prototype.save,
    notifFind: Notification.find,
    notifFindOne: Notification.findOne,
    notifFindById: Notification.findById,
    notifUpdateOne: Notification.updateOne,
    notifUpdateMany: Notification.updateMany,
    notifCount: Notification.countDocuments,
    notifMockFlag: (Notification as any)._isMocked,
    devFind: DeviceToken.find,
    devFindOne: DeviceToken.findOne,
    devFindOneAndUpdate: DeviceToken.findOneAndUpdate,
    devUpdateMany: DeviceToken.updateMany,
    devMockFlag: (DeviceToken as any)._isMocked,
    prefFindOne: NotificationPreference.findOne,
    prefMockFlag: (NotificationPreference as any)._isMocked,
    jobFind: ScheduledNotificationJob.find,
    jobFindOne: ScheduledNotificationJob.findOne,
    jobFindOneAndUpdate: ScheduledNotificationJob.findOneAndUpdate,
    jobUpdateMany: ScheduledNotificationJob.updateMany,
    jobUpdateOne: ScheduledNotificationJob.updateOne,
    jobCount: ScheduledNotificationJob.countDocuments,
    jobSave: ScheduledNotificationJob.prototype.save,
    jobMockFlag: (ScheduledNotificationJob as any)._isMocked,
    remFindById: PersonalReminder.findById,
    enqFindById: Enquiry.findById,
    enqFind: Enquiry.find,
    enqFindOne: Enquiry.findOne,
    enqSave: Enquiry.prototype.save,
    actSave: EnquiryActivity.prototype.save,
    taskFind: FollowUpTask.find,
    taskFindOne: FollowUpTask.findOne,
    taskFindById: FollowUpTask.findById,
    taskCount: FollowUpTask.countDocuments,
    taskSave: FollowUpTask.prototype.save
  };

  const stores = {
    users: new Map<string, Doc>(),
    notifications: [] as Doc[],
    devices: [] as Doc[],
    jobs: [] as Doc[],
    reminders: [] as Doc[],
    enquiries: [] as Doc[],
    activities: [] as Doc[],
    tasks: [] as Doc[],
    prefs: [] as Doc[]
  };

  const attachSave = (arr: Doc[]) =>
    async function (this: Doc) {
      if (!this._id) this._id = new Types.ObjectId();
      if (!this.createdAt) this.createdAt = new Date();
      this.updatedAt = new Date();
      const idx = arr.findIndex((x) => x._id?.toString() === this._id.toString());
      if (idx >= 0) arr[idx] = this;
      else arr.push(this);
      return this;
    };

  let forceNullNotifCreate = false;
  let server: http.Server | undefined;

  const setPushRuntimeEnv = (mode: 'production' | 'development') => {
    const allowLocalhost = mode === 'development' ? 'true' : 'false';
    const allowProdFromDev = 'false';
    env.NODE_ENV = mode;
    env.ALLOW_LOCALHOST_PUSH = allowLocalhost;
    env.ALLOW_PROD_PUSH_FROM_DEV = allowProdFromDev;
    process.env.NODE_ENV = mode;
    process.env.ALLOW_LOCALHOST_PUSH = allowLocalhost;
    process.env.ALLOW_PROD_PUSH_FROM_DEV = allowProdFromDev;
  };

  const restorePushRuntimeEnv = () => {
    env.NODE_ENV = orig.envNode;
    env.ALLOW_LOCALHOST_PUSH = orig.envAllowLocalhostPush;
    env.ALLOW_PROD_PUSH_FROM_DEV = orig.envAllowProdFromDev;
    if (orig.procNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = orig.procNodeEnv;
    if (orig.procAllowLocalhostPush === undefined) delete process.env.ALLOW_LOCALHOST_PUSH;
    else process.env.ALLOW_LOCALHOST_PUSH = orig.procAllowLocalhostPush;
    if (orig.procAllowProdFromDev === undefined) delete process.env.ALLOW_PROD_PUSH_FROM_DEV;
    else process.env.ALLOW_PROD_PUSH_FROM_DEV = orig.procAllowProdFromDev;
  };

  try {
    // 1. REAL MONGOOSE SCHEMA VALIDATION CHECKS (no mocking of validateSync!)
    {
      const personalNotif = new Notification({
        recipient: new Types.ObjectId(),
        senderName: 'System',
        type: 'PERSONAL_REMINDER',
        title: 'Personal Reminder',
        message: 'Reminder check',
        entityType: 'PERSONAL_REMINDER',
        entityId: new Types.ObjectId(),
        deliveryStage: 'SCHEDULED'
      });
      const validationErr = personalNotif.validateSync();
      assert.strictEqual(
        validationErr,
        undefined,
        `Notification schema must accept entityType='PERSONAL_REMINDER' and deliveryStage='SCHEDULED': ${validationErr?.message || ''}`
      );

      const devTokenDoc = new DeviceToken({
        userId: new Types.ObjectId(),
        token: 'real-schema-valid-token-123456',
        platform: 'web',
        origin: 'https://neuwayscrm.vercel.app',
        environment: 'production'
      });
      assert.strictEqual(devTokenDoc.validateSync(), undefined, 'DeviceToken accepts additive origin and environment fields');
      pass('1. Real Mongoose Notification (PERSONAL_REMINDER + deliveryStage) & DeviceToken schema validations pass');
    }

    // Install in-memory harnesses for integration scenarios
    (User as any)._isMocked = true;
    (Notification as any)._isMocked = true;
    (DeviceToken as any)._isMocked = true;
    (NotificationPreference as any)._isMocked = true;
    (ScheduledNotificationJob as any)._isMocked = true;

    (User as any).findById = (id: unknown) => makeChain(() => stores.users.get(String(id)) || null);
    (User as any).find = (f: Doc = {}) =>
      makeChain(() => Array.from(stores.users.values()).filter((u) => matchFilter(u, f)));
    (User as any).findOne = (f: Doc = {}) =>
      makeChain(() => Array.from(stores.users.values()).find((u) => matchFilter(u, f)) || null);

    Notification.prototype.save = async function (this: Doc) {
      if (forceNullNotifCreate) {
        throw new Error('Simulated DB write failure for notification creation');
      }
      const err = typeof this.validateSync === 'function' ? this.validateSync() : undefined;
      if (err) throw err;
      return attachSave(stores.notifications).call(this);
    };
    (Notification as any).findOne = (f: Doc) =>
      makeChain(() => stores.notifications.find((n) => matchFilter(n, f)) || null);
    (Notification as any).findById = (id: unknown) =>
      makeChain(() => {
        const doc = stores.notifications.find((n) => n._id?.toString() === String(id)) || null;
        if (doc) doc.save = attachSave(stores.notifications);
        return doc;
      });
    (Notification as any).find = (f: Doc = {}) =>
      makeChain(() => stores.notifications.filter((n) => matchFilter(n, f)));
    (Notification as any).countDocuments = async (f: Doc = {}) =>
      stores.notifications.filter((n) => matchFilter(n, f)).length;
    (Notification as any).updateOne = async (f: Doc, u: Doc) => {
      const d = stores.notifications.find((n) => matchFilter(n, f));
      if (!d) return { modifiedCount: 0 };
      applyPatch(d, u);
      return { modifiedCount: 1 };
    };
    (Notification as any).updateMany = async (f: Doc, u: Doc) => {
      let c = 0;
      for (const n of stores.notifications) {
        if (matchFilter(n, f)) {
          applyPatch(n, u);
          c += 1;
        }
      }
      return { modifiedCount: c };
    };

    (DeviceToken as any).find = (f: Doc = {}) =>
      makeChain(() => stores.devices.filter((d) => matchFilter(d, f)));
    (DeviceToken as any).findOne = (f: Doc = {}) =>
      makeChain(() => stores.devices.find((d) => matchFilter(d, f)) || null);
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
      let c = 0;
      for (const d of stores.devices) {
        if (matchFilter(d, f)) {
          applyPatch(d, u);
          c += 1;
        }
      }
      return { modifiedCount: c };
    };

    (NotificationPreference as any).findOne = (f: Doc = {}) =>
      makeChain(() => stores.prefs.find((p) => matchFilter(p, f)) || null);

    ScheduledNotificationJob.prototype.save = attachSave(stores.jobs) as any;
    (ScheduledNotificationJob as any).find = (f: Doc = {}) =>
      makeChain(() => stores.jobs.filter((j) => matchFilter(j, f)));
    (ScheduledNotificationJob as any).findOne = (f: Doc = {}) =>
      makeChain(() => stores.jobs.find((j) => matchFilter(j, f)) || null);
    (ScheduledNotificationJob as any).countDocuments = async (f: Doc = {}) =>
      stores.jobs.filter((j) => matchFilter(j, f)).length;
    (ScheduledNotificationJob as any).updateOne = async (f: Doc, u: Doc) => {
      const j = stores.jobs.find((x) => matchFilter(x, f));
      if (!j) return { modifiedCount: 0 };
      applyPatch(j, u);
      return { modifiedCount: 1 };
    };
    (ScheduledNotificationJob as any).updateMany = async (f: Doc, u: Doc) => {
      let c = 0;
      for (const j of stores.jobs) {
        if (matchFilter(j, f)) {
          applyPatch(j, u);
          c += 1;
        }
      }
      return { modifiedCount: c };
    };
    (ScheduledNotificationJob as any).findOneAndUpdate = async (f: Doc, u: Doc, opts: Doc = {}) => {
      const matches = stores.jobs.filter((j) => matchFilter(j, f));
      if (opts.upsert && matches.length === 0) {
        const created = { _id: new Types.ObjectId(), ...f, createdAt: new Date(), updatedAt: new Date() };
        applyPatch(created, u);
        stores.jobs.push(created);
        return created;
      }
      if (matches.length === 0) return null;
      applyPatch(matches[0], u);
      return matches[0];
    };

    (PersonalReminder as any).findById = (id: unknown) =>
      makeChain(() => stores.reminders.find((r) => r._id?.toString() === String(id)) || null);

    Enquiry.prototype.save = attachSave(stores.enquiries) as any;
    (Enquiry as any).findById = (id: unknown) =>
      makeChain(() => {
        const e = stores.enquiries.find((x) => x._id?.toString() === String(id)) || null;
        if (e) e.save = attachSave(stores.enquiries);
        return e;
      });
    (Enquiry as any).find = (f: Doc = {}) =>
      makeChain(() => stores.enquiries.filter((e) => matchFilter(e, f)));
    (Enquiry as any).findOne = (f: Doc = {}) =>
      makeChain(() => stores.enquiries.find((e) => matchFilter(e, f)) || null);

    EnquiryActivity.prototype.save = attachSave(stores.activities) as any;

    FollowUpTask.prototype.save = attachSave(stores.tasks) as any;
    (FollowUpTask as any).find = (f: Doc = {}) =>
      makeChain(() =>
        stores.tasks
          .filter((t) => matchFilter(t, f))
          .map((t) => Object.assign(t, { save: attachSave(stores.tasks) }))
      );
    (FollowUpTask as any).findOne = (f: Doc = {}) =>
      makeChain(() => {
        const t = stores.tasks.find((x) => matchFilter(x, f)) || null;
        if (t) t.save = attachSave(stores.tasks);
        return t;
      });
    (FollowUpTask as any).findById = (id: unknown) =>
      makeChain(() => stores.tasks.find((t) => t._id?.toString() === String(id)) || null);
    (FollowUpTask as any).countDocuments = async (f: Doc = {}) =>
      stores.tasks.filter((t) => matchFilter(t, f)).length;

    const adminId = new Types.ObjectId();
    const managerId = new Types.ObjectId();
    const tlId = new Types.ObjectId();
    const agentId = new Types.ObjectId();
    const otherAgentId = new Types.ObjectId();

    stores.users.set(adminId.toString(), { _id: adminId, name: 'Admin Root', role: 'ADMIN', isActive: true });
    stores.users.set(managerId.toString(), { _id: managerId, name: 'Ravi Manager', role: 'MANAGER', isActive: true });
    stores.users.set(tlId.toString(), { _id: tlId, name: 'Neha TL', role: 'TEAM_LEADER', managerId, isActive: true, isTeamActive: true });
    stores.users.set(agentId.toString(), { _id: agentId, name: 'Mohit Shah', role: 'SALES', managerId: tlId, isActive: true, isTeamActive: true });
    stores.users.set(otherAgentId.toString(), { _id: otherAgentId, name: 'Karan Sales', role: 'SALES', isActive: true });

    const dispatchedPayloads: MulticastMessage[] = [];
    let simulateInvalidArgument = false;
    setFirebaseUnconfiguredForTests(false);
    setFirebaseMessagingAdapterForTests({
      send: async () => 'mock-single',
      sendEachForMulticast: async (msg) => {
        dispatchedPayloads.push(msg);
        if (simulateInvalidArgument) {
          return {
            successCount: 0,
            failureCount: msg.tokens.length,
            responses: msg.tokens.map(() => ({
              success: false,
              error: { code: 'messaging/invalid-argument', message: 'Invalid link URL' } as any
            }))
          };
        }
        return {
          successCount: msg.tokens.length,
          failureCount: 0,
          responses: msg.tokens.map((_, i) => ({ success: true, messageId: `fcm-ok-${i}` }))
        };
      }
    });

    // 2. Test HTTP routes (/test-push single dispatch & deviceId ownership + /ack telemetry)
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const reqJson = async (method: string, route: string, token: string, body?: unknown): Promise<{ status: number; json: any }> => {
      const resp = await fetch(`${baseUrl}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      return { status: resp.status, json: await resp.json().catch(() => null) };
    };

    const agentJwt = authService.generateToken({ id: agentId.toString(), email: 'mohit@test.local', role: 'SALES' });
    const otherJwt = authService.generateToken({ id: otherAgentId.toString(), email: 'karan@test.local', role: 'SALES' });

    await fcmDispatchService.registerDeviceToken(agentId.toString(), {
      token: 'prod-web-token-mohit-123456',
      platform: 'web',
      deviceId: 'mohit-prod-win',
      origin: 'https://neuwayscrm.vercel.app'
    });
    await fcmDispatchService.registerDeviceToken(otherAgentId.toString(), {
      token: 'other-web-token-karan-123456',
      platform: 'web',
      deviceId: 'karan-prod-win',
      origin: 'https://neuwayscrm.vercel.app'
    });

    setPushRuntimeEnv('production');
    dispatchedPayloads.length = 0;
    const ownTestPush = await reqJson('POST', '/api/v1/notifications/test-push', agentJwt, { deviceId: 'mohit-prod-win' });
    await fcmDispatchService.waitForIdle();
    assert.strictEqual(ownTestPush.status, 200);
    assert.strictEqual(dispatchedPayloads.length, 1, 'sendTestPush dispatches EXACTLY once (zero double-enqueue)');

    const crossTestPush = await reqJson('POST', '/api/v1/notifications/test-push', agentJwt, { deviceId: 'karan-prod-win' });
    assert.strictEqual(crossTestPush.status, 403, 'Employee cannot send test push to another employee deviceId');

    const sentNotifId = ownTestPush.json?.data?.notificationId;
    const ackRes = await reqJson('POST', `/api/v1/notifications/${sentNotifId}/ack`, agentJwt, {
      deliveryStage: 'DISPLAY_REQUESTED'
    });
    assert.strictEqual(ackRes.status, 200);
    const ackedDoc = stores.notifications.find((n) => n._id.toString() === sentNotifId);
    assert.strictEqual(ackedDoc?.deliveryStage, 'DISPLAY_REQUESTED');
    assert.strictEqual(ackedDoc?.isRead, false, 'Device display ack NEVER marks notification as read');
    const crossAck = await reqJson('POST', `/api/v1/notifications/${sentNotifId}/ack`, otherJwt, {
      deliveryStage: 'DISPLAY_REQUESTED'
    });
    assert.strictEqual(crossAck.status, 403);
    pass('2. sendTestPush single dispatch, own-device check, and /ack delivery telemetry verified');

    // 3. Production vs localhost token separation & messaging/invalid-argument non-deactivation
    await fcmDispatchService.registerDeviceToken(agentId.toString(), {
      token: 'local-dev-token-mohit-999999',
      platform: 'web',
      deviceId: 'mohit-local-5173',
      origin: 'http://localhost:5173'
    });
    await fcmDispatchService.registerDeviceToken(agentId.toString(), {
      token: 'legacy-unknown-token-mohit-888888',
      platform: 'android',
      deviceId: 'mohit-legacy-android'
    });

    setPushRuntimeEnv('production');
    dispatchedPayloads.length = 0;
    const prodOnlyNotif = await notificationService.createNotification({
      recipient: agentId.toString(),
      senderName: 'Admin Root',
      type: 'NEW_LEAD_ASSIGNED',
      title: 'New Lead Assigned',
      message: 'A new lead has been assigned to you.',
      relatedEnquiryId: new Types.ObjectId('650000000000000000d0aa80')
    });
    await fcmDispatchService.waitForIdle();
    const sentProdTokens = dispatchedPayloads[0]?.tokens || [];
    assert.ok(sentProdTokens.includes('prod-web-token-mohit-123456'), 'Production pushes go to https production token');
    assert.ok(sentProdTokens.includes('legacy-unknown-token-mohit-888888'), 'Legacy unknown-origin tokens stay preserved');
    assert.ok(!sentProdTokens.includes('local-dev-token-mohit-999999'), 'Production skips http://localhost:5173 registrations cleanly');
    assert.strictEqual(prodOnlyNotif?.deliveryStatus, 'SENT');
    const updatedProdNotif = stores.notifications.find((n) => n._id.toString() === prodOnlyNotif?._id.toString());
    assert.strictEqual(updatedProdNotif?.deliveryStage, 'FCM_ACCEPTED', 'FCM acceptance sets deliveryStage=FCM_ACCEPTED, NOT UI display');
    assert.ok(dispatchedPayloads[0]?.data?.title.includes('#D0AA80'), 'Push copy includes #XXXXXX lead reference');

    // messaging/invalid-argument must NOT deactivate token
    simulateInvalidArgument = true;
    await fcmDispatchService.dispatchNotificationById(prodOnlyNotif!._id.toString());
    const prodDevRow = stores.devices.find((d) => d.token === 'prod-web-token-mohit-123456');
    assert.strictEqual(prodDevRow?.isActive, true, 'messaging/invalid-argument does NOT destroy healthy token');
    simulateInvalidArgument = false;
    restorePushRuntimeEnv();
    pass('3. Production/localhost origin separation, legacy safety, deliveryStage=FCM_ACCEPTED, and token error safety verified');

    // 4. executeClaimedJob retry when createNotification fails (never falsely marks SENT) + Overdue hierarchy escalation
    const failEnqId = new Types.ObjectId('650000000000000000d0aa81');
    const failTaskId = new Types.ObjectId();
    const t1000 = zonedDateTimeToUtcDate('2026-12-17', '10:00 AM', CRM_BUSINESS_TIMEZONE)!;
    const t1030 = zonedDateTimeToUtcDate('2026-12-17', '10:30 AM', CRM_BUSINESS_TIMEZONE)!;
    const t1045 = zonedDateTimeToUtcDate('2026-12-17', '10:45 AM', CRM_BUSINESS_TIMEZONE)!;
    stores.enquiries.push({
      _id: failEnqId,
      name: 'Alpha Estates',
      status: 'ACTIVE',
      isDoNotContact: false,
      assignedTo: agentId,
      managerId
    });
    const retryTask: any = {
      _id: failTaskId,
      enquiryId: failEnqId,
      assignedTo: agentId,
      purpose: 'CALL',
      followUpDate: t1030,
      followUpTime: '10:30 AM',
      status: 'PENDING'
    };
    stores.tasks.push(retryTask);

    await notificationJobService.scheduleJobsForTask({ task: retryTask, customerName: 'Alpha Estates', now: t1000 });
    const overdueJob = stores.jobs.find((j) => j.taskId?.toString() === failTaskId.toString() && j.timingPhase === 'OVERDUE');
    assert.ok(overdueJob, 'OVERDUE job created');

    forceNullNotifCreate = true;
    const retryRun = await notificationJobService.processDueJobs({ now: t1045 });
    forceNullNotifCreate = false;
    assert.strictEqual(retryRun.retried, 3, 'Failed createNotification triggers retry instead of falsely marking SENT');
    assert.strictEqual(overdueJob.status, 'PENDING');
    assert.strictEqual(overdueJob.attemptCount, 1);

    // Let backoff pass and verify OVERDUE triggers owner + hierarchy + Admins!
    const afterBackoff = new Date(t1045.getTime() + 60_000);
    await notificationJobService.processDueJobs({ now: afterBackoff });
    const overdueNotifs = stores.notifications.filter(
      (n) => n.relatedEnquiryId?.toString() === failEnqId.toString() && n.type === 'FOLLOW_UP_OVERDUE'
    );
    const overdueRecipientIds = new Set(overdueNotifs.map((n) => n.recipient.toString()));
    assert.ok(overdueRecipientIds.has(agentId.toString()), 'Overdue alerts task owner');
    assert.ok(overdueRecipientIds.has(tlId.toString()), 'Overdue escalates to Team Leader');
    assert.ok(overdueRecipientIds.has(managerId.toString()), 'Overdue escalates to Manager');
    assert.ok(overdueRecipientIds.has(adminId.toString()), 'Overdue escalates to active Admin');
    assert.ok(!overdueRecipientIds.has(otherAgentId.toString()), 'Overdue never leaks to unrelated peer agent');
    pass('4. Job retry on null createNotification + Overdue hierarchy escalation verified');

    // 5. Phase 7 push copy privacy check on Personal Reminder & saveWorkflowStep / logQuickActivity event gaps
    const privNotif = await notificationService.createNotification({
      recipient: agentId.toString(),
      type: 'PERSONAL_REMINDER_DUE',
      title: 'Reminder Due: Call +919876543210 for 90L flat',
      message: 'Personal reminder "Call +919876543210 for secret deal @gmail.com" is due now.',
      entityType: 'PERSONAL_REMINDER',
      entityId: new Types.ObjectId(),
      metadata: { reminderTimeIst: '10:30 AM', timingPhase: 'DUE' }
    });
    await fcmDispatchService.waitForIdle();
    const privPush = dispatchedPayloads[dispatchedPayloads.length - 1];
    assert.ok(privPush?.data?.title === 'Personal Reminder Due', 'Personal reminder lock-screen title hides sensitive content');
    assert.ok(!privPush?.data?.body.includes('9876543210') && !privPush?.data?.body.includes('@gmail.com'), 'Personal reminder body never exposes PII on lock screen');

    // logQuickActivity: NO_ANSWER, DEAL_DONE, two separate interactions generate distinct notifications + tags
    const quickEnqId = new Types.ObjectId('650000000000000000d0aa82');
    stores.enquiries.push({
      _id: quickEnqId,
      name: 'Beta Villa',
      mobile: '9988776655',
      status: 'ACTIVE',
      isActive: true,
      assignedTo: agentId,
      managerId,
      currentStage: 'FOLLOW_UP'
    });
    const agentActor = { id: agentId.toString(), email: 'mohit@test.local', role: 'SALES' as const, name: 'Mohit Shah' };

    const q1 = await enquiryService.logQuickActivity(quickEnqId.toString(), { outcome: 'NO_ANSWER', purpose: 'CALL', notes: 'Rang twice' }, agentActor);
    const q2 = await enquiryService.logQuickActivity(quickEnqId.toString(), { outcome: 'DETAILS_SHARED', purpose: 'WHATSAPP', notes: 'Brochure sent' }, agentActor);
    assert.strictEqual(q1.success, true);
    assert.strictEqual(q2.success, true);
    const actNotifs = stores.notifications.filter(
      (n) => n.relatedEnquiryId?.toString() === quickEnqId.toString() && n.recipient.toString() === adminId.toString()
    );
    assert.strictEqual(actNotifs.length, 2, 'Two separate interactions including NO_ANSWER generate two distinct notifications');
    assert.notStrictEqual(actNotifs[0]._id.toString(), actNotifs[1]._id.toString(), 'Each interaction gets a unique event ID / notification tag');

    const dealDoneRes = await enquiryService.logQuickActivity(quickEnqId.toString(), { outcome: 'DEAL_DONE', purpose: 'CALL', notes: 'Signed token', dealDoneDetails: { isConfirmed: true } }, agentActor);
    assert.strictEqual(dealDoneRes.success, true);
    const dealNotif = stores.notifications.find(
      (n) => n.relatedEnquiryId?.toString() === quickEnqId.toString() && n.metadata?.eventType === 'DEAL_DONE'
    );
    assert.ok(dealNotif, 'logQuickActivity DEAL_DONE dispatches DEAL_DONE event');

    // Read-only missing job reconciliation check
    const orphanTaskId = new Types.ObjectId();
    stores.tasks.push({
      _id: orphanTaskId,
      enquiryId: quickEnqId,
      assignedTo: agentId,
      purpose: 'CALL',
      followUpDate: new Date(Date.now() + 2 * 3600_000),
      followUpTime: '08:00 PM',
      status: 'PENDING'
    });
    const report = await notificationSchedulerService.getMissingJobReconciliationReport();
    assert.strictEqual(report.readOnly, true);
    assert.ok(report.tasksMissingJobs >= 1 && report.sampleMissingTaskIds.includes(orphanTaskId.toString()));
    pass('5. Privacy-safe copy, full quick-log outcome coverage, unique event IDs, and read-only reconciliation report verified');

    console.log(`\nPhase 8 Backend Recovery Suite Summary: ${passed} / ${passed} passed\n`);
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    setFirebaseMessagingAdapterForTests(null);
    setFirebaseUnconfiguredForTests(false);
    restorePushRuntimeEnv();
    User.find = orig.userFind;
    User.findById = orig.userFindById;
    User.findOne = orig.userFindOne;
    (User as any)._isMocked = orig.userMockFlag;
    Notification.prototype.save = orig.notifSave;
    Notification.find = orig.notifFind;
    Notification.findOne = orig.notifFindOne;
    Notification.findById = orig.notifFindById;
    Notification.updateOne = orig.notifUpdateOne;
    Notification.updateMany = orig.notifUpdateMany;
    Notification.countDocuments = orig.notifCount;
    (Notification as any)._isMocked = orig.notifMockFlag;
    DeviceToken.find = orig.devFind;
    DeviceToken.findOne = orig.devFindOne;
    DeviceToken.findOneAndUpdate = orig.devFindOneAndUpdate;
    DeviceToken.updateMany = orig.devUpdateMany;
    (DeviceToken as any)._isMocked = orig.devMockFlag;
    NotificationPreference.findOne = orig.prefFindOne;
    (NotificationPreference as any)._isMocked = orig.prefMockFlag;
    ScheduledNotificationJob.find = orig.jobFind;
    ScheduledNotificationJob.findOne = orig.jobFindOne;
    ScheduledNotificationJob.findOneAndUpdate = orig.jobFindOneAndUpdate;
    ScheduledNotificationJob.updateMany = orig.jobUpdateMany;
    ScheduledNotificationJob.updateOne = orig.jobUpdateOne;
    ScheduledNotificationJob.countDocuments = orig.jobCount;
    ScheduledNotificationJob.prototype.save = orig.jobSave;
    (ScheduledNotificationJob as any)._isMocked = orig.jobMockFlag;
    PersonalReminder.findById = orig.remFindById;
    Enquiry.findById = orig.enqFindById;
    Enquiry.find = orig.enqFind;
    Enquiry.findOne = orig.enqFindOne;
    Enquiry.prototype.save = orig.enqSave;
    EnquiryActivity.prototype.save = orig.actSave;
    FollowUpTask.find = orig.taskFind;
    FollowUpTask.findOne = orig.taskFindOne;
    FollowUpTask.findById = orig.taskFindById;
    FollowUpTask.countDocuments = orig.taskCount;
    FollowUpTask.prototype.save = orig.taskSave;
  }
}

runPhase8Tests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[FAIL] Phase 8 Recovery Test Suite error:', err);
    process.exit(1);
  });
