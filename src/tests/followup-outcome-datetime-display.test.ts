/**
 * Neuways CRM - Follow-up Outcome & Next Follow-up Date/Time Backend Test Suite
 *
 * Verifies all 3 verification cases across Sales Agent, Manager, and Admin + page refresh consistency:
 * 1. New Lead Creation: persists real createdAt timestamp from DB, sets no fake interaction outcome
 *    or lastFollowUpAt, and getEnquiries suppresses system bootstrap initial task time (06:00 PM / 11:59 PM)
 *    so New Lead tables display `New Lead` + real creation date/time with zero fake follow-up date.
 * 2. Updating Existing Lead Today: persists lastFollowUpOutcome, journeyProgress, and actual save timestamp
 *    in lastFollowUpAt (across logQuickActivity & createFollowUp, never UTC midnight 05:30 AM or createdAt);
 *    when no callback is scheduled, getEnquiries returns undefined nextFollowUpDate/nextFollowUpTime.
 * 3. Scheduling Future Next Follow-up: persists separate future nextFollowUpDate/nextFollowUpTime alongside
 *    distinct actual lastFollowUpAt timestamp; refreshing (re-querying getEnquiries across all 3 roles)
 *    returns identical persisted timestamps without mutation.
 */

import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { DoNotContact } from '../models/index.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { notificationService } from '../services/notification.service.js';
import { AuthUser } from '../types/auth.types.js';
import { getZonedDateTimeParts } from '../utils/followUpSchedule.js';

let passed = 0;

function check(cond: boolean, label: string) {
  if (!cond) {
    console.error(`[FAIL] ${label}`);
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`[PASS] ${label}`);
}

function matchesMockFilter(doc: any, filter: any): boolean {
  if (!filter || typeof filter !== 'object') return true;
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchesMockFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(v)) {
      if (!v.every((sub) => matchesMockFilter(doc, sub))) return false;
      continue;
    }
    const rawVal = k.includes('.')
      ? k.split('.').reduce((acc: any, part) => (acc ? acc[part] : undefined), doc)
      : doc[k];
    if (v && typeof v === 'object' && !(v instanceof Types.ObjectId) && !(v instanceof Date)) {
      if ('$in' in v && Array.isArray((v as any).$in)) {
        const s = rawVal?.toString?.() ?? rawVal;
        if (!(v as any).$in.some((item: any) => (item?.toString?.() ?? item) === s)) return false;
      }
      if ('$nin' in v && Array.isArray((v as any).$nin)) {
        const s = rawVal?.toString?.() ?? rawVal;
        if ((v as any).$nin.some((item: any) => (item?.toString?.() ?? item) === s)) return false;
      }
      if ('$ne' in v) {
        const s = rawVal?.toString?.() ?? rawVal;
        const cmp = (v as any).$ne?.toString?.() ?? (v as any).$ne;
        if (s === cmp) return false;
      }
      if ('$exists' in v) {
        const exists = rawVal !== undefined;
        if (exists !== Boolean((v as any).$exists)) return false;
      }
      continue;
    }
    const s = rawVal?.toString?.() ?? rawVal;
    const target = (v as any)?.toString?.() ?? v;
    if (s !== target) return false;
  }
  return true;
}

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Follow-up Outcome & Next Follow-up Date/Time Tests');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnvTz = process.env.CRM_TIMEZONE;
  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindOne = (Enquiry as any).findOne;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquiryCount = (Enquiry as any).countDocuments;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = (Enquiry.prototype as any).populate;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskFindOne = (FollowUpTask as any).findOne;
  const origTaskFindById = (FollowUpTask as any).findById;
  const origTaskFindByIdAndUpdate = (FollowUpTask as any).findByIdAndUpdate;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origPropFind = (PropertyMapping as any).find;
  const origDispatch = (notificationService as any).dispatchCrmEvent;
  const origNextNotif = (notificationService as any).notifyNextFollowUpScheduled;

  try {
    process.env.CRM_TIMEZONE = 'Asia/Kolkata';
    (mongoose.connection as any).readyState = 1;
    (notificationService as any).dispatchCrmEvent = async () => {};
    (notificationService as any).notifyNextFollowUpScheduled = async () => {};

    const mgrId = new Types.ObjectId();
    const aliceId = new Types.ObjectId();
    const adminId = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: 'Admin User', email: 'admin@neuways.local', role: 'ADMIN' };
    const mgrActor: AuthUser = { id: mgrId.toString(), name: 'Manager Alpha', email: 'mgr@neuways.local', role: 'MANAGER' };
    const aliceActor: AuthUser = { id: aliceId.toString(), name: 'Alice Sales', email: 'alice@neuways.local', role: 'SALES' };

    const users = [
      { _id: adminId, id: adminId.toString(), name: adminActor.name, email: adminActor.email, role: 'ADMIN', isActive: true },
      { _id: mgrId, id: mgrId.toString(), name: mgrActor.name, email: mgrActor.email, role: 'MANAGER', isActive: true },
      { _id: aliceId, id: aliceId.toString(), name: aliceActor.name, email: aliceActor.email, role: 'SALES', managerId: mgrId, isActive: true },
    ];

    const enquiryStore: any[] = [];
    const taskStore: any[] = [];
    const activityStore: any[] = [];

    const wrapSaveEnquiry = (obj: any) => {
      obj.populate = async function () {
        return this;
      };
      obj.save = async function () {
        const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
        if (idx >= 0) enquiryStore[idx] = this;
        else enquiryStore.push(this);
        return this;
      };
      obj.toObject = function () {
        return { ...this };
      };
      return obj;
    };

    const wrapTask = (obj: any) => {
      obj.save = async function () {
        if (!this._id) this._id = new Types.ObjectId();
        const idx = taskStore.findIndex((t) => t._id.toString() === this._id.toString());
        if (idx >= 0) taskStore[idx] = this;
        else taskStore.push(this);
        return this;
      };
      return obj;
    };

    (User as any).find = (filter: any = {}) => {
      const matched = users.filter((u) => matchesMockFilter(u, filter));
      const chain: any = {
        select: () => chain,
        sort: () => chain,
        lean: async () => matched,
        exec: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn),
      };
      return chain;
    };
    (User as any).findById = (id: any) => {
      const u = users.find((x) => x._id.toString() === id?.toString()) || null;
      const chain: any = {
        select: () => chain,
        lean: async () => u,
        exec: async () => u,
        then: (fn: any) => Promise.resolve(u).then(fn),
      };
      return chain;
    };
    (DoNotContact as any).findOne = () => ({
      lean: async () => null,
      exec: async () => null,
      then: (fn: any) => Promise.resolve(null).then(fn),
    });
    (PropertyMapping as any).find = () => ({
      select: () => ({
        lean: async () => [],
        then: (fn: any) => Promise.resolve([]).then(fn),
      }),
      lean: async () => [],
      then: (fn: any) => Promise.resolve([]).then(fn),
    });

    (Enquiry as any).find = (filter: any = {}) => {
      const matched = enquiryStore.filter((e) => matchesMockFilter(e, filter)).map(wrapSaveEnquiry);
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        sort: () => chain,
        skip: () => chain,
        limit: () => chain,
        lean: async () => matched.map((m) => ({ ...m })),
        exec: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn),
      };
      return chain;
    };
    (Enquiry as any).findOne = (filter: any = {}) => {
      const found = enquiryStore.find((e) => matchesMockFilter(e, filter)) || null;
      const wrapped = found ? wrapSaveEnquiry(found) : null;
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        sort: () => chain,
        lean: async () => (wrapped ? { ...wrapped } : null),
        exec: async () => wrapped,
        then: (fn: any) => Promise.resolve(wrapped).then(fn),
      };
      return chain;
    };
    (Enquiry as any).findById = (id: any) => {
      const doc = enquiryStore.find((e) => e._id.toString() === id?.toString());
      const wrapped = doc ? wrapSaveEnquiry(doc) : null;
      const chain: any = {
        populate: () => chain,
        select: () => chain,
        lean: async () => (wrapped ? { ...wrapped } : null),
        exec: async () => wrapped,
        then: (fn: any) => Promise.resolve(wrapped).then(fn),
      };
      return chain;
    };
    (Enquiry as any).countDocuments = async (filter: any = {}) =>
      enquiryStore.filter((e) => matchesMockFilter(e, filter)).length;
    (Enquiry.prototype as any).populate = async function () {
      return this;
    };
    Enquiry.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      if (!this.createdAt) this.createdAt = new Date();
      if (!this.updatedAt) this.updatedAt = new Date();
      const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
      const plain = this.toObject ? this.toObject() : { ...this };
      wrapSaveEnquiry(plain);
      if (idx >= 0) enquiryStore[idx] = plain;
      else enquiryStore.push(plain);
      return this;
    };

    const makeTaskChain = (matchedFn: () => any[]) => {
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        sort: () => chain,
        lean: async () => matchedFn().map((m) => ({ ...m })),
        exec: async () => matchedFn(),
        then: (fn: any) => Promise.resolve(matchedFn()).then(fn),
      };
      return chain;
    };

    (FollowUpTask as any).find = (filter: any = {}) =>
      makeTaskChain(() => taskStore.filter((t) => matchesMockFilter(t, filter)).map(wrapTask));
    (FollowUpTask as any).findOne = (filter: any = {}) => {
      const chain: any = {
        sort: () => chain,
        select: () => chain,
        lean: async () => {
          const found = taskStore.find((t) => matchesMockFilter(t, filter)) || null;
          return found ? { ...found } : null;
        },
        exec: async () => {
          const found = taskStore.find((t) => matchesMockFilter(t, filter)) || null;
          return found ? wrapTask(found) : null;
        },
        then: (fn: any) => {
          const found = taskStore.find((t) => matchesMockFilter(t, filter)) || null;
          return Promise.resolve(found ? wrapTask(found) : null).then(fn);
        },
      };
      return chain;
    };
    (FollowUpTask as any).findById = (id: any) => {
      const found = taskStore.find((t) => t._id.toString() === id?.toString());
      return Promise.resolve(found ? wrapTask(found) : null);
    };
    (FollowUpTask as any).findByIdAndUpdate = async (id: any, update: any) => {
      const found = taskStore.find((t) => t._id.toString() === id?.toString());
      if (found) Object.assign(found, update);
      return found || null;
    };
    FollowUpTask.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      if (!this.createdAt) this.createdAt = new Date();
      const plain = this.toObject ? this.toObject() : { ...this };
      wrapTask(plain);
      const idx = taskStore.findIndex((t) => t._id.toString() === plain._id.toString());
      if (idx >= 0) taskStore[idx] = plain;
      else taskStore.push(plain);
      return this;
    };

    (EnquiryActivity as any).find = (filter: any = {}) => {
      const matched = activityStore.filter((a) => matchesMockFilter(a, filter));
      const chain: any = {
        select: () => chain,
        sort: () => chain,
        lean: async () => matched,
        exec: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn),
      };
      return chain;
    };
    EnquiryActivity.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      if (!this.createdAt) this.createdAt = new Date();
      const plain = this.toObject ? this.toObject() : { ...this };
      const idx = activityStore.findIndex((a) => a._id.toString() === plain._id.toString());
      if (idx >= 0) activityStore[idx] = plain;
      else activityStore.push(plain);
      return this;
    };

    const service = new EnquiryService();

    // =========================================================================
    // CASE 1: New Lead Creation today -> real createdAt, NO fake Next date
    // =========================================================================
    const createRes = await service.createEnquiry(
      {
        name: 'Amit Verma',
        mobile: '9876543210',
        projectName: 'Skyline Towers',
        assignedToId: aliceId.toString(),
      },
      mgrActor
    );
    check(createRes.success === true && Boolean((createRes as any).enquiry), 'Case 1: New Lead created successfully');
    const createdEnq = (createRes as any).enquiry;
    const createdId = createdEnq._id.toString();

    for (const [roleName, actor] of [
      ['Sales Agent', aliceActor],
      ['Manager', mgrActor],
      ['Admin', adminActor],
    ] as const) {
      const listRes = await service.listEnquiries({ status: 'ACTIVE' }, actor);
      check(listRes.success === true, `Case 1 (${roleName}): getEnquiries succeeds`);
      const row = (listRes.enquiries || []).find((e: any) => (e._id || e.id).toString() === createdId);
      check(Boolean(row), `Case 1 (${roleName}): New Lead present in listing`);
      check(!row!.lastFollowUpOutcome, `Case 1 (${roleName}): New Lead has no fake interaction outcome`);
      check(!row!.lastFollowUpAt, `Case 1 (${roleName}): New Lead has no lastFollowUpAt activity date`);
      check(Boolean(row!.createdAt), `Case 1 (${roleName}): New Lead retains real createdAt from DB`);
      check(
        row!.nextFollowUpDate === undefined && row!.nextFollowUpTime === undefined,
        `Case 1 (${roleName}): listEnquiries suppresses fake 06:00 PM / 11:59 PM initial task schedule`
      );
    }

    // =========================================================================
    // CASE 2: Update Existing Lead today WITHOUT scheduling next follow-up
    // =========================================================================
    const updateNoScheduleAtStart = Date.now();
    const quickConnected = await service.logQuickActivity(
      createdId,
      {
        purpose: 'CALL',
        outcome: 'CONNECTED',
        notes: 'Spoke with Amit regarding 3BHK requirements',
      },
      aliceActor
    );
    check(quickConnected.success === true, 'Case 2a: logQuickActivity CONNECTED without schedule succeeds');

    const storedAfterUpdate = enquiryStore.find((e) => e._id.toString() === createdId);
    check(storedAfterUpdate.lastFollowUpOutcome === 'CONNECTED', 'Case 2a: Persists CONNECTED outcome');
    check(storedAfterUpdate.journeyProgress === 10, 'Case 2a: Updates Journey Progress to 10%');
    check(
      storedAfterUpdate.lastFollowUpAt &&
        new Date(storedAfterUpdate.lastFollowUpAt).getTime() >= updateNoScheduleAtStart - 1000,
      'Case 2a: Persists actual interaction timestamp in lastFollowUpAt'
    );

    const noSchedSales = await service.listEnquiries({ status: 'ACTIVE' }, aliceActor);
    const noSchedRow = (noSchedSales.enquiries || []).find((e: any) => (e._id || e.id).toString() === createdId);
    check(
      Boolean(noSchedRow) &&
        noSchedRow!.lastFollowUpOutcome === 'CONNECTED' &&
        Boolean(noSchedRow!.lastFollowUpAt) &&
        noSchedRow!.nextFollowUpDate === undefined &&
        noSchedRow!.nextFollowUpTime === undefined,
      'Case 2a: Updated lead shows CONNECTED + lastFollowUpAt with NO fake Next follow-up'
    );

    // Also verify NO_ANSWER retry doesn't surface fake 06:00 PM schedule when an unscheduled initial task existed
    const leadRetryId = new Types.ObjectId();
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    enquiryStore.push(
      wrapSaveEnquiry({
        _id: leadRetryId,
        name: 'Retry Lead',
        mobile: '9876543211',
        normalizedMobile: '+919876543211',
        assignedTo: aliceId,
        managerId: mgrId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        nextFollowUpDate: new Date(),
        nextFollowUpTime: '06:00 PM',
        createdAt: yesterday,
        updatedAt: yesterday,
      })
    );
    taskStore.push(
      wrapTask({
        _id: new Types.ObjectId(),
        enquiryId: leadRetryId,
        assignedTo: aliceId,
        purpose: 'CALL',
        followUpDate: new Date(),
        followUpTime: '06:00 PM',
        status: 'PENDING',
        isInitialTask: true,
        createdAt: yesterday,
      })
    );
    await service.logQuickActivity(
      leadRetryId.toString(),
      { purpose: 'CALL', outcome: 'NO_ANSWER', notes: 'Rang no answer today' },
      aliceActor
    );
    const retryCheck = await service.listEnquiries({ status: 'ACTIVE' }, aliceActor);
    const retryRow = (retryCheck.enquiries || []).find((e: any) => (e._id || e.id).toString() === leadRetryId.toString());
    check(
      Boolean(retryRow) &&
        retryRow!.lastFollowUpOutcome === 'NO_ANSWER' &&
        Boolean(retryRow!.lastFollowUpAt) &&
        retryRow!.nextFollowUpDate === undefined,
      'Case 2b: NO_ANSWER without callback suppresses system initial 06:00 PM task while showing actual Last activity'
    );

    // Verify createFollowUp (with future followUpDate or date-only string) saves actual interaction timestamp
    // in lastFollowUpAt instead of midnight UTC (05:30 AM IST) or tomorrow's scheduled date!
    const createFuLeadId = new Types.ObjectId();
    enquiryStore.push(
      wrapSaveEnquiry({
        _id: createFuLeadId,
        name: 'FollowUp Endpoint Lead',
        mobile: '9876543212',
        normalizedMobile: '+919876543212',
        assignedTo: aliceId,
        managerId: mgrId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        createdAt: yesterday,
        updatedAt: yesterday,
      })
    );
    const futureDateKey = getZonedDateTimeParts(new Date(Date.now() + 86400000), 'Asia/Kolkata').dateKey;
    const beforeCreateFu = Date.now();
    const createFuRes = await service.createFollowUp(
      createFuLeadId.toString(),
      {
        purpose: 'CALL',
        outcome: 'CONNECTED',
        followUpDate: getZonedDateTimeParts(new Date(), 'Asia/Kolkata').dateKey, // Date-only string (00:00 UTC!)
        followUpTime: '11:00',
        notes: 'Connected via direct follow-up API',
        nextFollowUpDate: futureDateKey,
        nextFollowUpTime: '10:30',
        markCompleted: true,
      },
      aliceActor
    );
    check(createFuRes.success === true, 'Case 2c: createFollowUp succeeds');
    const savedCreateFuEnq = enquiryStore.find((e) => e._id.toString() === createFuLeadId.toString());
    const lastFuMs = new Date(savedCreateFuEnq.lastFollowUpAt).getTime();
    check(
      lastFuMs >= beforeCreateFu - 1000 && lastFuMs <= Date.now() + 2000,
      'Case 2c: createFollowUp records exact current save time in lastFollowUpAt (never 05:30 AM UTC midnight or future date)'
    );

    // =========================================================================
    // CASE 3: Schedule Future Follow-up -> Separate Next & Last activity
    //         Identical on Refresh & across Sales, Manager, and Admin
    // =========================================================================
    const beforeScheduledUpdate = Date.now();
    const scheduleRes = await service.logQuickActivity(
      createdId,
      {
        purpose: 'WHATSAPP',
        outcome: 'DETAILS_SHARED',
        notes: 'Shared 3BHK brochure & scheduled callback tomorrow 10:30 AM',
        nextFollowUpDate: futureDateKey,
        nextFollowUpTime: '10:30',
      },
      aliceActor
    );
    check(scheduleRes.success === true, 'Case 3: DETAILS_SHARED with future follow-up saves cleanly');

    const storedScheduled = enquiryStore.find((e) => e._id.toString() === createdId);
    const savedActivityTimeMs = new Date(storedScheduled.lastFollowUpAt).getTime();
    const savedNextDateKey = getZonedDateTimeParts(new Date(storedScheduled.nextFollowUpDate), 'Asia/Kolkata').dateKey;
    check(savedNextDateKey === futureDateKey, 'Case 3: Stored nextFollowUpDate matches tomorrow in Asia/Kolkata');
    check(
      savedActivityTimeMs >= beforeScheduledUpdate - 1000 &&
        savedActivityTimeMs < new Date(storedScheduled.nextFollowUpAt).getTime(),
      'Case 3: Actual interaction lastFollowUpAt stays strictly separate from future nextFollowUpAt'
    );

    // Re-query (simulates page reload) across all 3 authorized roles
    const snapshots: Array<{ role: string; outcome: string; lastAt: string; nextDate: string; nextTime: string; progress: number }> = [];
    for (const [roleName, actor] of [
      ['Sales Agent', aliceActor],
      ['Manager', mgrActor],
      ['Admin', adminActor],
    ] as const) {
      const refreshRes = await service.listEnquiries({ status: 'ACTIVE' }, actor);
      const row = (refreshRes.enquiries || []).find((e: any) => (e._id || e.id).toString() === createdId);
      check(Boolean(row), `Case 3 (${roleName}): Refreshed lead present`);
      check(row!.lastFollowUpOutcome === 'DETAILS_SHARED', `Case 3 (${roleName}): Outcome persisted after refresh`);
      check(row!.journeyProgress === 20, `Case 3 (${roleName}): Journey Progress 20% persisted after refresh`);
      check(row!.nextFollowUpTime === '10:30', `Case 3 (${roleName}): Exact nextFollowUpTime 10:30 preserved`);
      check(
        Boolean(row!.nextFollowUpDate) &&
          getZonedDateTimeParts(new Date(row!.nextFollowUpDate!), 'Asia/Kolkata').dateKey === futureDateKey,
        `Case 3 (${roleName}): Exact future nextFollowUpDate preserved after refresh`
      );
      check(
        Boolean(row!.lastFollowUpAt) &&
          new Date(row!.lastFollowUpAt!).getTime() === savedActivityTimeMs &&
          new Date(row!.createdAt).getTime() === new Date(storedScheduled.createdAt).getTime(),
        `Case 3 (${roleName}): Exact lastFollowUpAt and createdAt remain unchanged after refresh`
      );
      snapshots.push({
        role: roleName,
        outcome: row!.lastFollowUpOutcome || '',
        lastAt: new Date(row!.lastFollowUpAt!).toISOString(),
        nextDate: getZonedDateTimeParts(new Date(row!.nextFollowUpDate!), 'Asia/Kolkata').dateKey,
        nextTime: row!.nextFollowUpTime || '',
        progress: row!.journeyProgress || 0,
      });
    }

    check(
      snapshots[0].lastAt === snapshots[1].lastAt &&
        snapshots[1].lastAt === snapshots[2].lastAt &&
        snapshots[0].nextDate === snapshots[1].nextDate &&
        snapshots[1].nextDate === snapshots[2].nextDate &&
        snapshots[0].nextTime === snapshots[2].nextTime,
      'Case 3: Sales Agent, Manager, and Admin see identical persisted dates/times'
    );

    console.log('\n========================================================================');
    console.log(`Follow-up Outcome & Date/Time Backend Tests: ${passed} Passed, 0 Failed`);
    console.log('========================================================================');
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    if (origEnvTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = origEnvTz;

    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findOne = origEnquiryFindOne;
    (Enquiry as any).findById = origEnquiryFindById;
    (Enquiry as any).countDocuments = origEnquiryCount;
    Enquiry.prototype.save = origEnquirySave;
    (Enquiry.prototype as any).populate = origEnquiryPopulate;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).findOne = origTaskFindOne;
    (FollowUpTask as any).findById = origTaskFindById;
    (FollowUpTask as any).findByIdAndUpdate = origTaskFindByIdAndUpdate;
    FollowUpTask.prototype.save = origTaskSave;
    (EnquiryActivity as any).find = origActivityFind;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (DoNotContact as any).findOne = origDncFindOne;
    (PropertyMapping as any).find = origPropFind;
    (notificationService as any).dispatchCrmEvent = origDispatch;
    (notificationService as any).notifyNextFollowUpScheduled = origNextNotif;
  }
}

runTests().catch((err) => {
  console.error('Test suite aborted with error:', err);
  process.exit(1);
});
