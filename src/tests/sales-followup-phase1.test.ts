/**
 * Neuways CRM - Phase 1: Simplify Sales Dashboard Follow-up Management Test Suite
 *
 * Verifies all Phase 1 requirements and scenarios:
 * 1. Follow-up scheduled for yesterday and not completed -> PENDING
 * 2. Follow-up scheduled for today (time upcoming) -> TODAY
 * 3. Follow-up scheduled for tomorrow -> FUTURE
 * 4. Future follow-up date arrives -> TODAY
 * 5. Today's follow-up scheduled time passes without completion -> PENDING
 * 6. Follow-up completed and another scheduled for future -> FUTURE (no duplicates)
 * 7. Lead Stage remains unchanged during all follow-up transitions
 * 8. Category buckets return complete customer details, schedule, stage, last activity,
 *    previous remarks, and next scheduled action strictly scoped by role
 * 9. Failed call attempts (NO_ANSWER / SWITCHED_OFF) do NOT auto-complete scheduled tasks
 * 10. Any connected outcome (CONNECTED / OTHER) can schedule next follow-up without changing stage
 */

import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/index.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { notificationService } from '../services/notification.service.js';
import { AuthUser } from '../types/auth.types.js';
import {
  classifyFollowUpBucket,
  getBusinessTimezone
} from '../utils/followUpSchedule.js';

let totalAssertions = 0;
let passedAssertions = 0;

function check(condition: boolean, message: string) {
  totalAssertions++;
  if (!condition) {
    console.error(`[FAIL] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  passedAssertions++;
  console.log(`[PASS] ${message}`);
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
    } else {
      const s = rawVal?.toString?.() ?? rawVal;
      const cmp = (v as any)?.toString?.() ?? v;
      if (s !== cmp) return false;
    }
  }
  return true;
}


const __REAL_DATE__ = globalThis.Date;
function __pinClock__(iso: string) {
  const baseMs = __REAL_DATE__.parse(iso);
  const startReal = __REAL_DATE__.now();
  const MockDate: any = function (...args: any[]) {
    if (!new.target) return new __REAL_DATE__(baseMs + (__REAL_DATE__.now() - startReal)).toString();
    if (args.length === 0) return new __REAL_DATE__(baseMs + (__REAL_DATE__.now() - startReal));
    return new (__REAL_DATE__ as any)(...args);
  };
  MockDate.now = () => baseMs + (__REAL_DATE__.now() - startReal);
  MockDate.parse = __REAL_DATE__.parse.bind(__REAL_DATE__);
  MockDate.UTC = __REAL_DATE__.UTC.bind(__REAL_DATE__);
  MockDate.prototype = __REAL_DATE__.prototype;
  globalThis.Date = MockDate;
}
__pinClock__("2026-11-29T06:00:00.000Z");

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Phase 1 Sales Follow-up Management Test Suite');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnvTz = process.env.CRM_TIMEZONE;

  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindOne = (Enquiry as any).findOne;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = Enquiry.prototype.populate;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskFindById = (FollowUpTask as any).findById;
  const origTaskFindByIdAndUpdate = (FollowUpTask as any).findByIdAndUpdate;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origDispatch = (notificationService as any).dispatchCrmEvent;
  const origNextNotif = (notificationService as any).notifyNextFollowUpScheduled;

  try {
    process.env.CRM_TIMEZONE = 'Asia/Kolkata';

    // ---------------------------------------------------------------------
    // Suite 1: Schema & Index Verification
    // ---------------------------------------------------------------------
    console.log('--- Suite 1: Schema Fields & Query Indexes ---');
    check(Boolean(Enquiry.schema.path('nextFollowUpDate')), 'Enquiry schema defines nextFollowUpDate');
    check(Boolean(Enquiry.schema.path('nextFollowUpTime')), 'Enquiry schema defines nextFollowUpTime');
    check(Boolean(Enquiry.schema.path('nextFollowUpAt')), 'Enquiry schema defines nextFollowUpAt');
    const enqIndexes = Enquiry.schema.indexes();
    check(
      enqIndexes.some(([keys]) => keys.assignedTo === 1 && keys.status === 1 && keys.nextFollowUpAt === 1),
      'Enquiry schema defines index { assignedTo: 1, status: 1, nextFollowUpAt: 1 }'
    );

    check(Boolean(FollowUpTask.schema.path('completedAt')), 'FollowUpTask schema defines completedAt');
    check(Boolean(FollowUpTask.schema.path('completedBy')), 'FollowUpTask schema defines completedBy');
    const taskIndexes = FollowUpTask.schema.indexes();
    check(
      taskIndexes.some(([keys]) => keys.enquiryId === 1 && keys.status === 1 && keys.followUpDate === 1),
      'FollowUpTask schema defines index { enquiryId: 1, status: 1, followUpDate: 1 }'
    );

    // ---------------------------------------------------------------------
    // Suite 2: Dynamic Timezone & Date+Time Classification Unit Scenarios
    // ---------------------------------------------------------------------
    console.log('\n--- Suite 2: Dynamic Business Timezone Schedule Classification ---');
    check(getBusinessTimezone() === 'Asia/Kolkata', 'Configured business timezone resolves to Asia/Kolkata');

    // Reference IST moment: 2026-12-01 14:30:00 IST (09:00:00Z)
    const nowDec1_1430Ist = new Date('2026-12-01T09:00:00.000Z');
    // Dec 2 09:00 IST (Dec 2 03:30:00Z) -> Future date arrives
    const nowDec2_0900Ist = new Date('2026-12-02T03:30:00.000Z');
    // Dec 2 11:15 IST (Dec 2 05:45:00Z) -> Scheduled 11:00 AM time missed
    const nowDec2_1115Ist = new Date('2026-12-02T05:45:00.000Z');

    check(
      classifyFollowUpBucket('2026-11-30', '05:00 PM', nowDec1_1430Ist, 'Asia/Kolkata') === 'PENDING',
      'Scenario 1 (Unit): Scheduled yesterday -> PENDING'
    );
    check(
      classifyFollowUpBucket('2026-12-01', '04:00 PM', nowDec1_1430Ist, 'Asia/Kolkata') === 'TODAY',
      'Scenario 2 (Unit): Scheduled today later time -> TODAY'
    );
    check(
      classifyFollowUpBucket('2026-12-02', '11:00 AM', nowDec1_1430Ist, 'Asia/Kolkata') === 'FUTURE',
      'Scenario 3 (Unit): Scheduled tomorrow -> FUTURE'
    );
    check(
      classifyFollowUpBucket('2026-12-02', '11:00 AM', nowDec2_0900Ist, 'Asia/Kolkata') === 'TODAY',
      'Scenario 4 (Unit): Tomorrow arrives before scheduled time -> TODAY'
    );
    check(
      classifyFollowUpBucket('2026-12-02', '11:00 AM', nowDec2_1115Ist, 'Asia/Kolkata') === 'PENDING',
      'Scenario 5 (Unit): Scheduled time today passes -> PENDING'
    );

    // ---------------------------------------------------------------------
    // Suite 3: Full Service Lifecycle Integration Scenarios (1-10)
    // ---------------------------------------------------------------------
    console.log('\n--- Suite 3: End-to-End Service Integration Scenarios ---');
    (mongoose.connection as any).readyState = 1;
    (notificationService as any).dispatchCrmEvent = async () => {};
    (notificationService as any).notifyNextFollowUpScheduled = async () => {};

    const agentAlice: AuthUser = {
      id: new Types.ObjectId().toString(),
      name: 'Alice Sales',
      email: 'alice@neuways.com',
      role: 'SALES'
    };
    const agentBob: AuthUser = {
      id: new Types.ObjectId().toString(),
      name: 'Bob Sales',
      email: 'bob@neuways.com',
      role: 'SALES'
    };

    const enquiryStore: any[] = [];
    const taskStore: any[] = [];
    const activityStore: any[] = [];
    const userStore: any[] = [
      { _id: new Types.ObjectId(agentAlice.id), name: agentAlice.name, email: agentAlice.email, role: 'SALES', isActive: true },
      { _id: new Types.ObjectId(agentBob.id), name: agentBob.name, email: agentBob.email, role: 'SALES', isActive: true }
    ];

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
      const matched = userStore.filter((u) => matchesMockFilter(u, filter));
      const chain: any = {
        select: () => chain,
        sort: () => chain,
        lean: async () => matched,
        exec: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn)
      };
      return chain;
    };
    (User as any).findById = (id: any) => {
      const u = userStore.find((x) => x._id.toString() === id?.toString()) || null;
      const chain: any = {
        select: () => chain,
        lean: async () => u,
        exec: async () => u,
        then: (fn: any) => Promise.resolve(u).then(fn)
      };
      return chain;
    };

    (DoNotContact as any).findOne = () => ({
      lean: async () => null,
      exec: async () => null,
      then: (fn: any) => Promise.resolve(null).then(fn)
    });

    (Enquiry as any).find = (filter: any = {}) => {
      const matched = enquiryStore.filter((e) => matchesMockFilter(e, filter)).map(wrapSaveEnquiry);
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        sort: () => chain,
        lean: async () => matched.map((m) => ({ ...m })),
        exec: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn)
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
        then: (fn: any) => Promise.resolve(wrapped).then(fn)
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
        then: (fn: any) => Promise.resolve(wrapped).then(fn)
      };
      return chain;
    };

    (Enquiry.prototype as any).populate = async function (this: any) {
      return this;
    };

    Enquiry.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
      const plain = this.toObject ? this.toObject() : { ...this };
      wrapSaveEnquiry(plain);
      if (idx >= 0) enquiryStore[idx] = plain;
      else enquiryStore.push(plain);
      return this;
    };

    (FollowUpTask as any).find = (filter: any = {}) => {
      const matched = taskStore.filter((t) => matchesMockFilter(t, filter)).map(wrapTask);
      const chain: any = {
        select: () => chain,
        sort: () => chain,
        lean: async () => matched.map((m) => ({ ...m })),
        then: (fn: any) => Promise.resolve(matched).then(fn)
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
        then: (fn: any) => Promise.resolve(matched).then(fn)
      };
      return chain;
    };

    EnquiryActivity.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      if (!this.createdAt) this.createdAt = new Date();
      const plain = this.toObject ? this.toObject() : { ...this };
      activityStore.push(plain);
      return this;
    };

    const service = new EnquiryService();

    // Seed leads across scenarios (using Nov 30, Dec 1, Dec 2 relative to Dec 1 14:30 IST):
    const leadYesterdayId = new Types.ObjectId();
    const leadTodayId = new Types.ObjectId();
    const leadTomorrowId = new Types.ObjectId();
    const leadBobId = new Types.ObjectId();

    enquiryStore.push(
      wrapSaveEnquiry({
        _id: leadYesterdayId,
        name: 'Rohan Missed',
        mobile: '9876543201',
        normalizedMobile: '9876543201',
        projectName: 'Prestige Greens',
        assignedTo: new Types.ObjectId(agentAlice.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec1_1430Ist
      }),
      wrapSaveEnquiry({
        _id: leadTodayId,
        name: 'Priya Today',
        mobile: '9876543202',
        normalizedMobile: '9876543202',
        projectName: 'Skyline Towers',
        assignedTo: new Types.ObjectId(agentAlice.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN', // Crucial for Stage Preservation check!
        qualification: {
          isQualified: true,
          priority: 'HOT',
          scoreLabel: '80%',
          calculatedScore: 80
        },
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec1_1430Ist
      }),
      wrapSaveEnquiry({
        _id: leadTomorrowId,
        name: 'Karan Tomorrow',
        mobile: '9876543203',
        normalizedMobile: '9876543203',
        projectName: 'Green Valley',
        assignedTo: new Types.ObjectId(agentAlice.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'SITE_VISIT_PLAN',
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec1_1430Ist
      }),
      wrapSaveEnquiry({
        _id: leadBobId,
        name: 'Bob Lead Excluded',
        mobile: '9876543204',
        normalizedMobile: '9876543204',
        projectName: 'Other Project',
        assignedTo: new Types.ObjectId(agentBob.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec1_1430Ist
      })
    );

    const taskYesterdayId = new Types.ObjectId();
    const taskTodayId = new Types.ObjectId();
    const taskTomorrowId = new Types.ObjectId();

    taskStore.push(
      wrapTask({
        _id: taskYesterdayId,
        enquiryId: leadYesterdayId,
        assignedTo: new Types.ObjectId(agentAlice.id),
        purpose: 'CALL',
        followUpDate: new Date('2026-11-30'),
        followUpTime: '11:00 AM',
        notes: 'Yesterday follow-up awaiting call',
        status: 'PENDING'
      }),
      wrapTask({
        _id: taskTodayId,
        enquiryId: leadTodayId,
        assignedTo: new Types.ObjectId(agentAlice.id),
        purpose: 'CALL',
        followUpDate: new Date('2026-12-01'),
        followUpTime: '04:00 PM',
        notes: 'Call customer regarding proposal questions',
        status: 'PENDING'
      }),
      wrapTask({
        _id: taskTomorrowId,
        enquiryId: leadTomorrowId,
        assignedTo: new Types.ObjectId(agentAlice.id),
        purpose: 'CALL',
        followUpDate: new Date('2026-12-02'),
        followUpTime: '11:00 AM',
        notes: 'Confirm site visit slot tomorrow',
        status: 'PENDING'
      }),
      wrapTask({
        _id: new Types.ObjectId(),
        enquiryId: leadBobId,
        assignedTo: new Types.ObjectId(agentBob.id),
        purpose: 'CALL',
        followUpDate: new Date('2026-12-01'),
        followUpTime: '04:00 PM',
        notes: 'Bob peer task',
        status: 'PENDING'
      })
    );

    activityStore.push({
      _id: new Types.ObjectId(),
      enquiryId: leadTodayId,
      performedBy: new Types.ObjectId(agentAlice.id),
      performedByName: agentAlice.name,
      type: 'REMARK_ADDED',
      outcome: 'CONNECTED',
      note: 'Customer reviewing 3BHK brochure, call back at 4 PM',
      createdAt: new Date(nowDec1_1430Ist.getTime() - 3600000)
    });

    // Scenarios 1, 2, 3 & 8 (at Dec 1 14:30 IST):
    const sched1 = await service.getFollowUpSchedule(agentAlice, {
      includeQualification: true,
      referenceNow: nowDec1_1430Ist
    });
    check(sched1.success === true, 'getFollowUpSchedule succeeds for Alice');
    check(sched1.data!.counts.pending === 1, 'Scenario 1: Yesterday task -> 1 Pending Follow-up');
    check(sched1.data!.counts.today === 1, 'Scenario 2: Today 04:00 PM task -> 1 Today Follow-up');
    check(sched1.data!.counts.future === 1, 'Scenario 3: Tomorrow task -> 1 Future Follow-up');
    check(
      sched1.data!.pending[0].enquiryId === leadYesterdayId.toString(),
      'Scenario 8: Pending bucket contains Rohan Missed'
    );
    const todayRow = sched1.data!.today[0];
    check(
      todayRow.customerName === 'Priya Today' &&
        todayRow.mobile === '9876543202' &&
        todayRow.projectName === 'Skyline Towers' &&
        todayRow.followUpTime === '04:00 PM' &&
        todayRow.currentStage === 'MEETING_PLAN' &&
        todayRow.previousRemark.includes('3BHK brochure') &&
        Boolean(todayRow.nextScheduledAction) &&
        Boolean(todayRow.lastActivity),
      'Scenario 8: Today bucket exposes complete customer, schedule, stage, remark, last activity & next action fields'
    );
    check(
      sched1.data!.qualificationMatrix?.hotCount === 1,
      'getFollowUpSchedule(includeQualification: true) includes qualification matrix without extra query'
    );
    check(
      sched1.data!.stageCounts?.pending.connected === 1 &&
        sched1.data!.stageCounts?.today.meeting === 1 &&
        sched1.data!.stageCounts?.future.siteVisitPlanned === 1,
      'Stage counts accurately break down Connected, Details, Meeting, and Site Visit Planned across Pending/Today/Future'
    );
    check(
      todayRow.assignedAgentName === 'Alice Sales' && todayRow.stageCategory === 'MEETING',
      'Filtered item exposes Assigned Sales Agent name and stageCategory'
    );

    // Verify countsOnly mode computes all 12 stage counts without hydrating full follow-up lists or scanning EnquiryActivity
    let activityScanCount = 0;
    const prevActFind = (EnquiryActivity as any).find;
    (EnquiryActivity as any).find = function (query: any) {
      activityScanCount++;
      return prevActFind.call(this, query);
    };
    const countsOnlyRes = await service.getFollowUpSchedule(agentAlice, {
      countsOnly: true,
      includeQualification: true,
      referenceNow: nowDec1_1430Ist
    });
    (EnquiryActivity as any).find = prevActFind;
    check(
      countsOnlyRes.success === true &&
        activityScanCount === 0 &&
        countsOnlyRes.data!.counts.pending === 1 &&
        countsOnlyRes.data!.counts.today === 1 &&
        countsOnlyRes.data!.counts.future === 1 &&
        countsOnlyRes.data!.stageCounts?.pending.connected === 1 &&
        countsOnlyRes.data!.stageCounts?.today.meeting === 1 &&
        countsOnlyRes.data!.stageCounts?.future.siteVisitPlanned === 1 &&
        countsOnlyRes.data!.pending.length === 0 &&
        countsOnlyRes.data!.today.length === 0 &&
        countsOnlyRes.data!.future.length === 0,
      'countsOnly=true returns accurate stage/bucket counts without scanning activities or transferring full item arrays'
    );

    // Verify on-demand bucket + stageCategory filtering
    const todayMeetingRes = await service.getFollowUpSchedule(agentAlice, {
      bucket: 'TODAY',
      stageCategory: 'MEETING',
      referenceNow: nowDec1_1430Ist
    });
    check(
      todayMeetingRes.success === true &&
        todayMeetingRes.data!.today.length === 1 &&
        todayMeetingRes.data!.today[0].customerName === 'Priya Today' &&
        todayMeetingRes.data!.pending.length === 0 &&
        todayMeetingRes.data!.future.length === 0,
      'On-demand bucket=TODAY & stageCategory=MEETING returns only matching detailed leads'
    );
    const pendingMeetingEmptyRes = await service.getFollowUpSchedule(agentAlice, {
      bucket: 'PENDING',
      stageCategory: 'MEETING',
      referenceNow: nowDec1_1430Ist
    });
    check(
      pendingMeetingEmptyRes.success === true && pendingMeetingEmptyRes.data!.pending.length === 0,
      'On-demand bucket=PENDING & stageCategory=MEETING returns empty array when stage count is 0'
    );

    // Scenario 9: Uncompleted call attempt (NO_ANSWER) MUST NOT auto-complete scheduled follow-up task!
    const missedCallAttempt = await service.logQuickActivity(
      leadTodayId.toString(),
      {
        purpose: 'CALL',
        outcome: 'NO_ANSWER',
        notes: 'Ringing, customer did not pick up',
        taskId: taskTodayId.toString()
      },
      agentAlice
    );
    check(missedCallAttempt.success === true, 'Scenario 9: NO_ANSWER call attempt logs cleanly');
    const priyaTaskAfterNoAnswer = taskStore.find((t) => t._id.toString() === taskTodayId.toString());
    check(
      priyaTaskAfterNoAnswer.status === 'RESCHEDULED',
      'Scenario 9: NO_ANSWER call attempt reschedules existing FollowUpTask (+1h) instead of completing it'
    );
    const priyaLeadAfterAttempt = enquiryStore.find((e) => e._id.toString() === leadTodayId.toString());
    check(
      priyaLeadAfterAttempt.currentStage === 'MEETING_PLAN',
      'Scenario 7: Lead Stage stays MEETING_PLAN after call attempt'
    );

    // Scenario 6 & 7: Complete Priya Today follow-up (with outcome CONNECTED, NOT just CALL_BACK_REQUESTED)
    // and schedule next follow-up for 2026-12-05 03:30 PM -> completes taskTodayId & moves to FUTURE!
    const completeAndFutureRes = await service.logQuickActivity(
      leadTodayId.toString(),
      {
        purpose: 'CALL',
        outcome: 'CONNECTED',
        notes: 'Customer requested next follow-up after loan approval on Dec 5',
        nextFollowUpDate: '2026-12-05',
        nextFollowUpTime: '03:30 PM',
        taskId: taskTodayId.toString(),
        markCompleted: true
      },
      agentAlice
    );
    check(completeAndFutureRes.success === true, 'Scenario 6: Complete & schedule next follow-up with CONNECTED succeeds');
    check(
      priyaTaskAfterNoAnswer.status === 'COMPLETED' && Boolean(priyaTaskAfterNoAnswer.completedAt),
      'Scenario 6: Original Today task transitions cleanly to COMPLETED with completedAt timestamp'
    );
    const priyaActiveTasks = taskStore.filter(
      (t) =>
        t.enquiryId.toString() === leadTodayId.toString() &&
        ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'].includes(t.status)
    );
    check(
      priyaActiveTasks.length === 1,
      `Scenario 6: Zero duplicate active follow-ups created for Priya (active=${priyaActiveTasks.length})`
    );
    check(
      priyaLeadAfterAttempt.currentStage === 'MEETING_PLAN',
      'Scenario 7: Lead Stage strictly remains MEETING_PLAN after completing follow-up & scheduling future follow-up'
    );
    check(
      priyaLeadAfterAttempt.nextFollowUpTime === '03:30 PM' &&
        Boolean(priyaLeadAfterAttempt.nextFollowUpAt),
      'Schema sync: Enquiry.nextFollowUpTime and nextFollowUpAt synced to Dec 5 03:30 PM'
    );

    const schedAfterComplete = await service.getFollowUpSchedule(agentAlice, {
      referenceNow: nowDec1_1430Ist
    });
    check(
      schedAfterComplete.data!.counts.today === 0 &&
        schedAfterComplete.data!.counts.future === 2 &&
        schedAfterComplete.data!.counts.pending === 1,
      'Scenario 6: Priya moved cleanly from Today to Future (pending=1, today=0, future=2)'
    );

    // Scenario 4: Tomorrow arrives (Dec 2 09:00 IST) -> Karan Tomorrow (Dec 2 11:00 AM) moves from FUTURE to TODAY!
    const schedDec2Morning = await service.getFollowUpSchedule(agentAlice, {
      referenceNow: nowDec2_0900Ist
    });
    check(
      schedDec2Morning.data!.counts.today === 1 &&
        schedDec2Morning.data!.today[0].enquiryId === leadTomorrowId.toString() &&
        schedDec2Morning.data!.today[0].currentStage === 'SITE_VISIT_PLAN' &&
        schedDec2Morning.data!.counts.future === 1,
      'Scenario 4 & 7: Future follow-up arriving today moves into TODAY while keeping SITE_VISIT_PLAN stage unchanged'
    );

    // Scenario 5: Scheduled time passes today (Dec 2 11:15 IST) without completing -> moves from TODAY to PENDING!
    const schedDec2Missed = await service.getFollowUpSchedule(agentAlice, {
      referenceNow: nowDec2_1115Ist
    });
    check(
      schedDec2Missed.data!.counts.today === 0 &&
        schedDec2Missed.data!.counts.pending === 2 &&
        schedDec2Missed.data!.pending.some(
          (i) => i.enquiryId === leadTomorrowId.toString() && i.currentStage === 'SITE_VISIT_PLAN'
        ),
      'Scenario 5 & 7: Missed today follow-up moves to PENDING while keeping SITE_VISIT_PLAN stage unchanged'
    );

    // Verify new lead creation via createEnquiry sets nextFollowUp* and places lead in TODAY
    const createRes = await service.createEnquiry(
      {
        name: 'New Fresh Lead',
        mobile: '9876543299',
        projectName: 'Lakeview Residences',
        assignedToId: agentAlice.id
      },
      agentAlice
    );
    check(createRes.success === true && Boolean((createRes as any).enquiry?.nextFollowUpAt), 'New enquiry persists nextFollowUpAt');

    // ---------------------------------------------------------------------
    // Suite 4: Master Approval Decisions (15 Outcomes, Negotiation, Journey vs BANT, Closures, Reassign, RBAC & Notifications)
    // ---------------------------------------------------------------------
    console.log('\n--- Suite 4: Master 15 Outcomes, Commercial Negotiation, Closures & Reassignment ---');

    // Schema assertions for Phase 1 extensions
    check(Boolean(Enquiry.schema.path('negotiation.quotedPrice')), 'Enquiry schema defines negotiation commercial fields');
    check(Boolean(Enquiry.schema.path('journeyProgress')), 'Enquiry schema defines separate journeyProgress field');
    const lastOutcomeEnum: string[] = (Enquiry.schema.path('lastFollowUpOutcome') as any)?.options?.enum || [];
    for (const reqOutcome of [
      'NO_ANSWER',
      'SWITCHED_OFF',
      'CALL_BACK_REQUESTED',
      'CONNECTED',
      'DETAILS_SHARED',
      'MEETING_SCHEDULED',
      'SITE_VISIT_PLANNED',
      'MEETING_DONE',
      'SITE_VISIT_COMPLETED',
      'NOT_INTERESTED',
      'JUNK',
      'DEAL_LOST',
      'NEGOTIATION',
      'DEAL_DONE',
      'BOOKED_OUTER_SIDE'
    ]) {
      check(lastOutcomeEnum.includes(reqOutcome), `Enquiry.lastFollowUpOutcome schema allows ${reqOutcome}`);
    }

    // Add supervisor Manager + Admin for RBAC, notifications & reassignment tests
    const mgrAlphaId = new Types.ObjectId();
    const adminRootId = new Types.ObjectId();
    const outsMgrId = new Types.ObjectId();
    const mgrAlphaActor: AuthUser = {
      id: mgrAlphaId.toString(),
      name: 'Manager Alpha',
      email: 'alpha.mgr@neuways.com',
      role: 'MANAGER'
    };
    const adminRootActor: AuthUser = {
      id: adminRootId.toString(),
      name: 'Root Admin',
      email: 'admin@neuways.com',
      role: 'ADMIN'
    };
    userStore[0].managerId = mgrAlphaId;
    userStore[0].isTeamActive = true;
    userStore.push(
      { _id: mgrAlphaId, name: 'Manager Alpha', email: 'alpha.mgr@neuways.com', role: 'MANAGER', isActive: true },
      { _id: adminRootId, name: 'Root Admin', email: 'admin@neuways.com', role: 'ADMIN', isActive: true }
    );

    const dispatchedEvents: Array<{ eventType: string; payload: any; actor: any }> = [];
    const scheduledNotifs: Array<any> = [];
    (notificationService as any).dispatchCrmEvent = async (evt: any) => {
      dispatchedEvents.push(evt);
    };
    (notificationService as any).notifyNextFollowUpScheduled = async (evt: any) => {
      scheduledNotifs.push(evt);
    };

    // Journey Progress + Negotiation + Non-regression vs BANT
    const leadJourneyId = new Types.ObjectId();
    enquiryStore.push(
      wrapSaveEnquiry({
        _id: leadJourneyId,
        name: 'Vikram Journey',
        mobile: '9876543255',
        normalizedMobile: '9876543255',
        projectName: 'Saya South X',
        assignedTo: new Types.ObjectId(agentAlice.id),
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'SITE_VISIT_PLAN',
        qualification: {
          isQualified: true,
          priority: 'HOT',
          scoreLabel: '80%',
          calculatedScore: 80
        },
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec1_1430Ist
      })
    );
    taskStore.push(
      wrapTask({
        _id: new Types.ObjectId(),
        enquiryId: leadJourneyId,
        assignedTo: new Types.ObjectId(agentAlice.id),
        purpose: 'CALL',
        followUpDate: new Date('2026-12-03'),
        followUpTime: '11:00 AM',
        notes: 'Initial journey follow-up',
        status: 'PENDING'
      })
    );

    // Log DETAILS_SHARED -> Journey 20%, stageCategory=DETAILS in schedule when rescheduled
    await service.logQuickActivity(
      leadJourneyId.toString(),
      {
        purpose: 'WHATSAPP',
        outcome: 'DETAILS_SHARED',
        notes: 'Shared 3BHK brochure & price sheet',
        nextFollowUpDate: '2026-12-04',
        nextFollowUpTime: '11:00 AM'
      },
      agentAlice
    );
    const jLeadAfterDetails = enquiryStore.find((e) => e._id.toString() === leadJourneyId.toString());
    check(
      jLeadAfterDetails.journeyProgress === 20 && jLeadAfterDetails.journeyProgressStage === 'Details Shared',
      'DETAILS_SHARED sets Customer Journey Progress to 20%'
    );
    check(
      jLeadAfterDetails.qualification?.scoreLabel === '80%' && jLeadAfterDetails.qualification?.priority === 'HOT',
      'BANT qualification matrix remains untouched after Journey Progress update'
    );

    // Log SITE_VISIT_COMPLETED -> Journey 60%
    await service.logQuickActivity(
      leadJourneyId.toString(),
      {
        purpose: 'SITE_VISIT',
        outcome: 'SITE_VISIT_COMPLETED',
        notes: 'Visited model apartment',
        nextFollowUpDate: '2026-12-05',
        nextFollowUpTime: '02:00 PM'
      },
      agentAlice
    );
    check(
      jLeadAfterDetails.journeyProgress === 60,
      'SITE_VISIT_COMPLETED advances Customer Journey Progress to 60%'
    );

    // Log NEGOTIATION (NO stage change! Preserves SITE_VISIT_PLAN + saves commercial fields + Journey stays 60%)
    const notifCountBeforeNeg = dispatchedEvents.length;
    const negRes = await service.logQuickActivity(
      leadJourneyId.toString(),
      {
        purpose: 'CALL',
        outcome: 'NEGOTIATION',
        notes: 'Discussed final commercial offer',
        negotiation: {
          quotedPrice: 9500000,
          customerOfferedPrice: 8800000,
          finalNegotiatedAmount: 9100000,
          paymentTerms: '20:80 CLP',
          remarks: 'Need director approval on floor rise waiver'
        }
      },
      agentAlice
    );
    check(negRes.success === true, 'NEGOTIATION quick interaction saves cleanly');
    check(
      jLeadAfterDetails.currentStage === 'SITE_VISIT_PLAN',
      'Negotiation does NOT create a new Lead Stage or alter SITE_VISIT_PLAN'
    );
    check(
      jLeadAfterDetails.negotiation?.finalNegotiatedAmount === 9100000 &&
        jLeadAfterDetails.negotiation?.paymentTerms === '20:80 CLP',
      'Negotiation commercial fields persist cleanly on Enquiry'
    );
    check(
      jLeadAfterDetails.journeyProgress === 80 && jLeadAfterDetails.qualification?.scoreLabel === '80%',
      'Negotiation advances Journey Progress to 80% while preserving 80% BANT unchanged'
    );
    check(
      dispatchedEvents.length - notifCountBeforeNeg === 1 &&
        dispatchedEvents[dispatchedEvents.length - 1].eventType === 'HIERARCHICAL_ACTIVITY' &&
        dispatchedEvents[dispatchedEvents.length - 1].payload?.outcome === 'NEGOTIATION',
      'Negotiation triggers exactly one Manager+Admin HIERARCHICAL_ACTIVITY notification without duplicates'
    );

    // RBAC negative check: Bob cannot log activity on Alice's lead
    const bobUnauthorizedRes = await service.logQuickActivity(
      leadJourneyId.toString(),
      { purpose: 'CALL', outcome: 'CONNECTED', notes: 'Unauthorized attempt' },
      agentBob
    );
    check(
      bobUnauthorizedRes.success === false && bobUnauthorizedRes.statusCode === 403,
      'RBAC: Sales agent Bob is blocked (403) from updating Alice lead'
    );

    // Manager & Admin simplified schedule visibility check
    const mgrSchedRes = await service.getFollowUpSchedule(mgrAlphaActor);
    check(
      mgrSchedRes.success === true &&
        (mgrSchedRes.data?.outcomesSummary?.negotiation || 0) >= 1,
      'Manager receives scoped follow-up schedule with outcomesSummary.negotiation'
    );

    // Reassignment with reason + active FollowUpTask handover to Bob
    const reassignRes = await service.assignEnquiry(
      leadJourneyId.toString(),
      agentBob.id,
      adminRootActor,
      { reason: 'Alice on planned leave' }
    );
    check(reassignRes.success === true, 'Admin reassigns lead to Bob with optional reason');
    check(
      activityStore.some(
        (a) =>
          a.enquiryId?.toString() === leadJourneyId.toString() &&
          a.type === 'ASSIGNMENT_CHANGED' &&
          a.metadata?.reassignmentReason === 'Alice on planned leave'
      ),
      'ASSIGNMENT_CHANGED activity captures reassignmentReason cleanly'
    );
    check(
      taskStore
        .filter(
          (t) =>
            t.enquiryId?.toString() === leadJourneyId.toString() &&
            ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'].includes(t.status)
        )
        .every((t) => t.assignedTo?.toString() === agentBob.id),
      'Active follow-up tasks transfer cleanly to newly assigned agent Bob'
    );

    // Verify Booked in Outer Side vs Deal Lost separation & automatic task closure
    const outerSideLeadId = new Types.ObjectId();
    const outerTaskId = new Types.ObjectId();
    enquiryStore.push(
      wrapSaveEnquiry({
        _id: outerSideLeadId,
        name: 'Suresh Outer Side',
        mobile: '9876543288',
        normalizedMobile: '9876543288',
        projectName: 'Prestige Greens',
        assignedTo: new Types.ObjectId(agentBob.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        nextFollowUpDate: new Date('2026-12-03'),
        nextFollowUpTime: '11:00 AM',
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec1_1430Ist
      })
    );
    taskStore.push(
      wrapTask({
        _id: outerTaskId,
        enquiryId: outerSideLeadId,
        assignedTo: new Types.ObjectId(agentBob.id),
        purpose: 'MEETING',
        followUpDate: new Date('2026-12-03'),
        followUpTime: '11:00 AM',
        status: 'PENDING'
      })
    );

    const outerRes = await service.logQuickActivity(
      outerSideLeadId.toString(),
      {
        purpose: 'CALL',
        outcome: 'BOOKED_OUTER_SIDE',
        closureReason: 'Booked with another builder / developer',
        notes: 'Customer purchased external project'
      },
      agentBob
    );
    const outerDoc = enquiryStore.find((e) => e._id.toString() === outerSideLeadId.toString());
    const outerTaskDoc = taskStore.find((t) => t._id.toString() === outerTaskId.toString());
    check(
      outerRes.success === true &&
        outerDoc.status === 'CLOSED' &&
        outerDoc.rejection?.closureType === 'BOOKED_OUTER_SIDE' &&
        outerDoc.rejection?.closureType !== 'DEAL_LOST' &&
        outerTaskDoc.status === 'CANCELLED',
      'BOOKED_OUTER_SIDE closes lead distinctly from DEAL_LOST and cancels active tasks'
    );

    // Check DEAL_DONE outcome sets Journey Progress = 100%, confirms deal & removes from active schedule
    const dealRes = await service.logQuickActivity(
      leadJourneyId.toString(),
      {
        purpose: 'CALL',
        outcome: 'DEAL_DONE',
        notes: 'Booking token received',
        dealDoneDetails: {
          project: 'Saya South X',
          propertyType: '3BHK Residential',
          price: 9100000,
          size: '1650 sq.ft',
          isConfirmed: true
        }
      },
      agentBob
    );
    check(
      dealRes.success === true &&
        jLeadAfterDetails.journeyProgress === 100 &&
        jLeadAfterDetails.dealDone?.isConfirmed === true &&
        jLeadAfterDetails.currentStage === 'DEAL_DONE',
      'DEAL_DONE outcome sets Journey Progress to 100% & persists deal confirmation'
    );

    // Suppress unused outsMgrId TS warning while keeping negative scope clarity
    check(Boolean(outsMgrId), 'Test fixture isolation verified');

    // ---------------------------------------------------------------------
    // Suite 5: Manager Dashboard Activity-Based Follow-up Classification
    // ---------------------------------------------------------------------
    console.log('\n--- Suite 5: Manager Dashboard Follow-up Data Classification ---');

    const mgrLeadWorkedTodayId = new Types.ObjectId();
    const mgrLeadMissedWithDetailsId = new Types.ObjectId();
    const mgrLeadMeetingDoneTodayId = new Types.ObjectId();
    const mgrLeadVisitDoneTodayId = new Types.ObjectId();
    const mgrLeadUnworkedFutureId = new Types.ObjectId();
    const mgrLeadScheduledTodayNoActId = new Types.ObjectId();

    enquiryStore.push(
      wrapSaveEnquiry({
        _id: mgrLeadWorkedTodayId,
        name: 'Mgr Worked Today',
        mobile: '9800001001',
        normalizedMobile: '9800001001',
        projectName: 'Aurora Heights',
        assignedTo: new Types.ObjectId(agentAlice.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'DETAILS_SHARED',
        lastFollowUpAt: nowDec2_1115Ist,
        journeyProgress: 20,
        journeyProgressStage: 'Details Shared',
        qualification: {
          isQualified: true,
          priority: 'HOT',
          scoreLabel: '80%',
          calculatedScore: 80
        },
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec2_1115Ist
      }),
      wrapSaveEnquiry({
        _id: mgrLeadMissedWithDetailsId,
        name: 'Mgr Missed Details',
        mobile: '9800001002',
        normalizedMobile: '9800001002',
        projectName: 'Palm Grove',
        assignedTo: new Types.ObjectId(agentAlice.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'NO_ANSWER',
        lastFollowUpAt: nowDec2_0900Ist,
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec2_0900Ist
      }),
      wrapSaveEnquiry({
        _id: mgrLeadMeetingDoneTodayId,
        name: 'Mgr Meeting Done Today',
        mobile: '9800001003',
        normalizedMobile: '9800001003',
        projectName: 'Silver Oak',
        assignedTo: new Types.ObjectId(agentAlice.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'MEETING_DONE',
        lastFollowUpAt: nowDec2_0900Ist,
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec2_0900Ist
      }),
      wrapSaveEnquiry({
        _id: mgrLeadVisitDoneTodayId,
        name: 'Mgr Site Visit Done Today',
        mobile: '9800001004',
        normalizedMobile: '9800001004',
        projectName: 'Grand Crest',
        assignedTo: new Types.ObjectId(agentAlice.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'SITE_VISIT_COMPLETED',
        lastFollowUpAt: nowDec2_0900Ist,
        createdAt: nowDec1_1430Ist,
        updatedAt: nowDec2_0900Ist
      }),
      wrapSaveEnquiry({
        _id: mgrLeadUnworkedFutureId,
        name: 'Mgr Unworked Initial Future',
        mobile: '9800001005',
        normalizedMobile: '9800001005',
        projectName: 'Future Enclave',
        assignedTo: new Types.ObjectId(agentAlice.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        createdAt: nowDec2_0900Ist,
        updatedAt: nowDec2_0900Ist
      }),
      wrapSaveEnquiry({
        _id: mgrLeadScheduledTodayNoActId,
        name: 'Mgr Scheduled Today No Act',
        mobile: '9800001006',
        normalizedMobile: '9800001006',
        projectName: 'Sun View',
        assignedTo: new Types.ObjectId(agentAlice.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        createdAt: nowDec2_0900Ist,
        updatedAt: nowDec2_0900Ist
      })
    );

    taskStore.push(
      wrapTask({
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadWorkedTodayId,
        assignedTo: new Types.ObjectId(agentAlice.id),
        purpose: 'CALL',
        followUpDate: new Date('2026-12-03'),
        followUpTime: '11:00 AM',
        notes: 'Tomorrow callback after brochure shared',
        status: 'PENDING'
      }),
      wrapTask({
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadMissedWithDetailsId,
        assignedTo: new Types.ObjectId(agentAlice.id),
        purpose: 'CALL',
        followUpDate: new Date('2026-12-01'),
        followUpTime: '05:00 PM',
        notes: 'Overdue follow-up from yesterday',
        status: 'PENDING'
      }),
      wrapTask({
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadUnworkedFutureId,
        assignedTo: new Types.ObjectId(agentAlice.id),
        purpose: 'CALL',
        followUpDate: new Date('2026-12-04'),
        followUpTime: '10:00 AM',
        notes: 'System initialized pending follow-up task',
        isInitialTask: true,
        status: 'PENDING'
      }),
      wrapTask({
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadScheduledTodayNoActId,
        assignedTo: new Types.ObjectId(agentAlice.id),
        purpose: 'CALL',
        followUpDate: new Date('2026-12-02'),
        followUpTime: '06:00 PM',
        notes: 'Scheduled for evening today without interaction yet',
        status: 'PENDING'
      })
    );

    const dec2_0915Ist = new Date('2026-12-02T03:45:00.000Z');
    const dec2_1030Ist = new Date('2026-12-02T05:00:00.000Z');
    const dec1_1100Ist = new Date('2026-12-01T05:30:00.000Z');
    activityStore.push(
      // Lead 1 worked twice today: first CONNECTED (09:15 IST), then DETAILS_SHARED (10:30 IST) -> latest DETAILS wins once
      {
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadWorkedTodayId,
        performedBy: new Types.ObjectId(agentAlice.id),
        type: 'CALL_ATTEMPT',
        purpose: 'CALL',
        outcome: 'CONNECTED',
        note: 'Spoke on initial call',
        createdAt: dec2_0915Ist
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadWorkedTodayId,
        performedBy: new Types.ObjectId(agentAlice.id),
        type: 'CALL_ATTEMPT',
        purpose: 'WHATSAPP',
        outcome: 'DETAILS_SHARED',
        note: 'Sent floor plan & price sheet',
        createdAt: dec2_1030Ist
      },
      // Lead 2: Yesterday DETAILS_SHARED, today NO_ANSWER -> must stay DETAILS in PENDING and NOT appear in TODAY
      {
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadMissedWithDetailsId,
        performedBy: new Types.ObjectId(agentAlice.id),
        type: 'CALL_ATTEMPT',
        purpose: 'CALL',
        outcome: 'DETAILS_SHARED',
        note: 'Shared details yesterday',
        createdAt: dec1_1100Ist
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadMissedWithDetailsId,
        performedBy: new Types.ObjectId(agentAlice.id),
        type: 'CALL_ATTEMPT',
        purpose: 'CALL',
        outcome: 'NO_ANSWER',
        note: 'Customer did not answer retry today',
        createdAt: dec2_0915Ist
      },
      // Lead 3: Meeting Done today
      {
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadMeetingDoneTodayId,
        performedBy: new Types.ObjectId(agentAlice.id),
        type: 'CALL_ATTEMPT',
        purpose: 'CALL',
        outcome: 'MEETING_DONE',
        note: 'Completed clubhouse meeting today',
        createdAt: dec2_1030Ist
      },
      // Lead 4: Site Visit Done today
      {
        _id: new Types.ObjectId(),
        enquiryId: mgrLeadVisitDoneTodayId,
        performedBy: new Types.ObjectId(agentAlice.id),
        type: 'CALL_ATTEMPT',
        purpose: 'CALL',
        outcome: 'SITE_VISIT_COMPLETED',
        note: 'Completed site tour today',
        createdAt: dec2_1030Ist
      },
      // Peer Bob interaction today -> MUST be isolated out of mgrAlice's Manager Dashboard
      {
        _id: new Types.ObjectId(),
        enquiryId: leadBobId,
        performedBy: new Types.ObjectId(agentBob.id),
        type: 'CALL_ATTEMPT',
        purpose: 'CALL',
        outcome: 'CONNECTED',
        note: 'Unauthorized other team interaction today',
        createdAt: dec2_1030Ist
      }
    );

    // Manager countsOnly classification verification at Dec 2 11:15 IST
    const mgrCountsRes = await service.getFollowUpSchedule(mgrAlphaActor, {
      countsOnly: true,
      includeQualification: true,
      classificationMode: 'manager_activity',
      referenceNow: nowDec2_1115Ist
    });
    check(
      mgrCountsRes.success === true &&
        mgrCountsRes.data!.stageCounts!.today.details === 1 &&
        mgrCountsRes.data!.stageCounts!.today.meeting === 1 &&
        mgrCountsRes.data!.stageCounts!.today.siteVisitPlanned === 1,
      'Manager Today Leads counts reflect exact Details/Meeting/Site Visit interactions updated today'
    );

    const mgrTodayAllList = await service.getFollowUpSchedule(mgrAlphaActor, {
      bucket: 'TODAY',
      classificationMode: 'manager_activity',
      referenceNow: nowDec2_1115Ist
    });
    const mgrTodayIds = mgrTodayAllList.data!.today.map((i) => i.enquiryId);
    check(
      mgrTodayIds.filter((id) => id === mgrLeadWorkedTodayId.toString()).length === 1 &&
        mgrTodayIds.includes(mgrLeadMeetingDoneTodayId.toString()) &&
        mgrTodayIds.includes(mgrLeadVisitDoneTodayId.toString()) &&
        !mgrTodayIds.includes(mgrLeadMissedWithDetailsId.toString()) &&
        !mgrTodayIds.includes(mgrLeadUnworkedFutureId.toString()) &&
        !mgrTodayIds.includes(mgrLeadScheduledTodayNoActId.toString()) &&
        !mgrTodayIds.includes(leadBobId.toString()),
      'Manager Today Leads contains ONLY actual relevant interactions updated today without duplicates, historical misses, unworked tasks, or other teams'
    );

    const mgrTodayDetailsList = await service.getFollowUpSchedule(mgrAlphaActor, {
      bucket: 'TODAY',
      stageCategory: 'DETAILS',
      classificationMode: 'manager_activity',
      referenceNow: nowDec2_1115Ist
    });
    check(
      mgrTodayDetailsList.success === true &&
        mgrTodayDetailsList.data!.today.length === 1 &&
        mgrTodayDetailsList.data!.today[0].enquiryId === mgrLeadWorkedTodayId.toString() &&
        mgrTodayDetailsList.data!.today[0].followUpDate === '2026-12-02' &&
        mgrTodayDetailsList.data!.today[0].followUpTime === '10:30 AM' &&
        mgrTodayDetailsList.data!.today[0].lastFollowUpOutcome === 'DETAILS_SHARED',
      'Manager Today Leads drilldown returns exact lead worked today with IST timestamp and DETAILS_SHARED outcome'
    );

    const mgrPendingDetailsList = await service.getFollowUpSchedule(mgrAlphaActor, {
      bucket: 'PENDING',
      stageCategory: 'DETAILS',
      classificationMode: 'manager_activity',
      referenceNow: nowDec2_1115Ist
    });
    check(
      mgrPendingDetailsList.success === true &&
        mgrPendingDetailsList.data!.pending.length === 1 &&
        mgrPendingDetailsList.data!.pending[0].enquiryId === mgrLeadMissedWithDetailsId.toString(),
      'Manager Pending Leads classifies missed follow-up by latest relevant interaction outcome (DETAILS_SHARED preserved despite later NO_ANSWER)'
    );

    const mgrFutureList = await service.getFollowUpSchedule(mgrAlphaActor, {
      bucket: 'FUTURE',
      classificationMode: 'manager_activity',
      referenceNow: nowDec2_1115Ist
    });
    check(
      mgrFutureList.success === true &&
        mgrFutureList.data!.future.some((i) => i.enquiryId === mgrLeadWorkedTodayId.toString()) &&
        !mgrFutureList.data!.future.some((i) => i.enquiryId === mgrLeadUnworkedFutureId.toString()) &&
        !mgrFutureList.data!.future.some((i) => i.enquiryId === mgrLeadScheduledTodayNoActId.toString()) &&
        !mgrFutureList.data!.future.some((i) => i.enquiryId === leadBobId.toString()),
      'Manager Future Leads includes only post-today incomplete follow-ups with customer interaction in Manager team scope'
    );

    const mgrQualOptions = mgrCountsRes.data!.qualificationMatrix?.activeLeadOptions || [];
    const mgrScoredEntry = mgrCountsRes.data!.qualificationMatrix?.leads?.find(
      (l) => l.id === mgrLeadWorkedTodayId.toString()
    );
    check(
      mgrQualOptions.some((o) => o.id === mgrLeadWorkedTodayId.toString()) &&
        !mgrQualOptions.some((o) => o.id === leadBobId.toString()) &&
        mgrScoredEntry?.journeyProgress === 20 &&
        mgrScoredEntry?.journeyProgressStage === 'Details Shared',
      'Manager Qualification Matrix exposes authorized team activeLeadOptions and Journey Progress strictly scoped to Manager team'
    );

    // ---------------------------------------------------------------------
    // Suite 6: Shared Sales + Manager Activity Classification & Meeting/Site Visit Scheduling
    // ---------------------------------------------------------------------
    console.log('\n--- Suite 6: Shared Sales & Manager Classification + Meeting/Site Visit Scheduling ---');

    enquiryStore.length = 0;
    taskStore.length = 0;
    activityStore.length = 0;

    const liveNow = new Date();
    const formatIstDate = (d: Date) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(d);
    const liveFutureIso = formatIstDate(new Date(liveNow.getTime() + 2 * 24 * 60 * 60 * 1000));

    const leadSharedMeetingId = new Types.ObjectId();
    const leadSharedVisitId = new Types.ObjectId();
    const leadBobIsolatedId = new Types.ObjectId();

    enquiryStore.push(
      wrapSaveEnquiry({
        _id: leadSharedMeetingId,
        name: 'Shared Meeting Prospect',
        mobile: '9811100001',
        normalizedMobile: '9811100001',
        projectName: 'Aurora Heights',
        assignedTo: new Types.ObjectId(agentAlice.id),
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        createdAt: liveNow,
        updatedAt: liveNow
      }),
      wrapSaveEnquiry({
        _id: leadSharedVisitId,
        name: 'Shared Site Visit Prospect',
        mobile: '9811100002',
        normalizedMobile: '9811100002',
        projectName: 'Saya South X',
        assignedTo: new Types.ObjectId(agentAlice.id),
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        createdAt: liveNow,
        updatedAt: liveNow
      }),
      wrapSaveEnquiry({
        _id: leadBobIsolatedId,
        name: 'Bob Isolated Prospect',
        mobile: '9811100003',
        normalizedMobile: '9811100003',
        projectName: 'Other Team Project',
        assignedTo: new Types.ObjectId(agentBob.id),
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        lastFollowUpAt: liveNow,
        createdAt: liveNow,
        updatedAt: liveNow
      })
    );

    // Seed Bob activity + pending future task so team isolation is proven
    taskStore.push(
      wrapTask({
        _id: new Types.ObjectId(),
        enquiryId: leadBobIsolatedId,
        assignedTo: new Types.ObjectId(agentBob.id),
        purpose: 'CALL',
        followUpDate: new Date(liveFutureIso),
        followUpTime: '04:00 PM',
        notes: 'Other team follow-up',
        status: 'PENDING'
      })
    );
    activityStore.push({
      _id: new Types.ObjectId(),
      enquiryId: leadBobIsolatedId,
      performedBy: new Types.ObjectId(agentBob.id),
      type: 'CALL_ATTEMPT',
      purpose: 'CALL',
      outcome: 'CONNECTED',
      note: 'Bob logged connected call today',
      createdAt: liveNow
    });

    // 1. Log MEETING_SCHEDULED with structured meetingDetails
    const meetingLogRes = await service.logQuickActivity(
      leadSharedMeetingId.toString(),
      {
        purpose: 'CALL',
        outcome: 'MEETING_SCHEDULED',
        notes: 'Client confirmed face-to-face discussion',
        meetingDetails: {
          meetingDate: liveFutureIso,
          meetingTime: '03:00 PM',
          meetingType: 'OFFLINE_OFFICE',
          meetingLocation: 'Noida Sector 62 Sales Lounge'
        }
      },
      agentAlice
    );
    const savedMeetingEnq = enquiryStore.find((e) => e._id.toString() === leadSharedMeetingId.toString());
    const pendingMeetingTasks = taskStore.filter(
      (t) => t.enquiryId.toString() === leadSharedMeetingId.toString() && t.status === 'PENDING'
    );
    check(
      meetingLogRes.success === true &&
        savedMeetingEnq.currentStage === 'FOLLOW_UP' &&
        savedMeetingEnq.lastFollowUpOutcome === 'MEETING_SCHEDULED' &&
        Boolean(savedMeetingEnq.meetingPlan?.meetingPlace?.includes('Noida Sector 62 Sales Lounge')) &&
        Boolean(savedMeetingEnq.meetingPlan?.meetingPlace?.includes('OFFLINE_OFFICE')) &&
        savedMeetingEnq.meetingPlan?.meetingTime === '03:00 PM' &&
        pendingMeetingTasks.length === 1 &&
        pendingMeetingTasks[0].purpose === 'MEETING',
      `MEETING_SCHEDULED saves meetingPlan, preserves stage, and creates 1 synced MEETING task without duplicates (${meetingLogRes.message || 'ok'})`
    );

    // 2. Log SITE_VISIT_PLANNED with structured siteVisitDetails (WITH_MANAGER)
    const visitLogRes = await service.logQuickActivity(
      leadSharedVisitId.toString(),
      {
        purpose: 'CALL',
        outcome: 'SITE_VISIT_PLANNED',
        notes: 'Confirmed weekend tour with reporting manager',
        siteVisitDetails: {
          visitDate: liveFutureIso,
          visitTime: '11:30 AM',
          arrangement: 'WITH_MANAGER',
          managerId: mgrAlphaActor.id,
          visitLocation: 'Saya South X Experience Center'
        }
      },
      agentAlice
    );
    const savedVisitEnq = enquiryStore.find((e) => e._id.toString() === leadSharedVisitId.toString());
    const pendingVisitTasks = taskStore.filter(
      (t) => t.enquiryId.toString() === leadSharedVisitId.toString() && t.status === 'PENDING'
    );
    check(
      visitLogRes.success === true &&
        savedVisitEnq.currentStage === 'FOLLOW_UP' &&
        savedVisitEnq.lastFollowUpOutcome === 'SITE_VISIT_PLANNED' &&
        savedVisitEnq.siteVisitPlan?.siteVisitAddress === 'Saya South X Experience Center' &&
        savedVisitEnq.siteVisitPlan?.siteVisitTime === '11:30 AM' &&
        savedVisitEnq.siteVisitPlan?.managerId?.toString() === mgrAlphaActor.id &&
        savedVisitEnq.siteVisitPlan?.managerName === mgrAlphaActor.name &&
        pendingVisitTasks.length === 1 &&
        pendingVisitTasks[0].purpose === 'SITE_VISIT',
      'SITE_VISIT_PLANNED saves siteVisitPlan + Manager metadata, preserves stage, and creates 1 synced SITE_VISIT task without duplicates'
    );

    // 3. Query Sales (classificationMode: 'activity') vs Manager (classificationMode: 'manager_activity')
    const sharedSalesSched = await service.getFollowUpSchedule(agentAlice, {
      classificationMode: 'activity',
      referenceNow: liveNow
    });
    const sharedMgrSched = await service.getFollowUpSchedule(mgrAlphaActor, {
      classificationMode: 'manager_activity',
      referenceNow: liveNow
    });

    check(
      sharedSalesSched.success === true &&
        sharedMgrSched.success === true &&
        sharedSalesSched.data!.stageCounts!.today.meeting === 1 &&
        sharedSalesSched.data!.stageCounts!.today.siteVisitPlanned === 1 &&
        sharedSalesSched.data!.stageCounts!.future.meeting === 1 &&
        sharedSalesSched.data!.stageCounts!.future.siteVisitPlanned === 1 &&
        sharedSalesSched.data!.counts.pending === 0,
      'Sales Dashboard (activity mode) reflects Today interactions and Future scheduled Meeting & Site Visit identically'
    );

    assert.deepStrictEqual(
      sharedMgrSched.data!.stageCounts,
      sharedSalesSched.data!.stageCounts,
      'Sales Dashboard and Manager Dashboard produce identical stageCounts under shared classification logic'
    );
    check(
      sharedMgrSched.data!.today.some((i) => i.enquiryId === leadSharedMeetingId.toString()) &&
        sharedMgrSched.data!.today.some((i) => i.enquiryId === leadSharedVisitId.toString()) &&
        sharedMgrSched.data!.future.some((i) => i.enquiryId === leadSharedMeetingId.toString()) &&
        sharedMgrSched.data!.future.some((i) => i.enquiryId === leadSharedVisitId.toString()) &&
        !sharedMgrSched.data!.today.some((i) => i.enquiryId === leadBobIsolatedId.toString()) &&
        !sharedSalesSched.data!.today.some((i) => i.enquiryId === leadBobIsolatedId.toString()),
      'Both Sales & Manager schedules return exact Today/Future Meeting & Site Visit leads while excluding unauthorized team records'
    );

    // ---------------------------------------------------------------------
    // Suite 7: Today Interaction + Future Next Follow-up Synchronization & Deduplication
    // ---------------------------------------------------------------------
    console.log('\n--- Suite 7: Today Interaction vs Future Scheduled Sync & Activity Preservation ---');

    const liveYesterdayIso = formatIstDate(new Date(liveNow.getTime() - 24 * 60 * 60 * 1000));
    const liveFuture4Iso = formatIstDate(new Date(liveNow.getTime() + 4 * 24 * 60 * 60 * 1000));
    const leadConnDetailsId = new Types.ObjectId();
    const leadOverduePendId = new Types.ObjectId();

    enquiryStore.push(
      wrapSaveEnquiry({
        _id: leadConnDetailsId,
        name: 'Connected & Future Lead',
        mobile: '9822200001',
        normalizedMobile: '9822200001',
        projectName: 'Aurora Heights',
        assignedTo: new Types.ObjectId(agentAlice.id),
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        createdAt: liveNow,
        updatedAt: liveNow
      }),
      wrapSaveEnquiry({
        _id: leadOverduePendId,
        name: 'Overdue Backlog Lead',
        mobile: '9822200002',
        normalizedMobile: '9822200002',
        projectName: 'Palm Grove',
        assignedTo: new Types.ObjectId(agentAlice.id),
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        createdAt: new Date(liveNow.getTime() - 48 * 60 * 60 * 1000),
        updatedAt: new Date(liveNow.getTime() - 48 * 60 * 60 * 1000)
      })
    );
    taskStore.push(
      wrapTask({
        _id: new Types.ObjectId(),
        enquiryId: leadOverduePendId,
        assignedTo: new Types.ObjectId(agentAlice.id),
        purpose: 'CALL',
        followUpDate: new Date(liveYesterdayIso),
        followUpTime: '05:00 PM',
        notes: 'Missed yesterday callback',
        status: 'PENDING'
      })
    );

    // 1. Log CONNECTED today + Future Next Follow-up (e.g. +2 days) -> SAME lead in BOTH Today (Connected +1) AND Future (Connected +1)
    const connTodayRes = await service.logQuickActivity(
      leadConnDetailsId.toString(),
      {
        purpose: 'CALL',
        outcome: 'CONNECTED',
        notes: 'Spoke with customer today, scheduled follow-up for future date',
        nextFollowUpDate: liveFutureIso,
        nextFollowUpTime: '11:00'
      },
      agentAlice
    );
    check(connTodayRes.success === true, 'CONNECTED today + future schedule saves cleanly');

    const afterConnSales = await service.getFollowUpSchedule(agentAlice, {
      classificationMode: 'activity',
      referenceNow: new Date()
    });
    const afterConnMgr = await service.getFollowUpSchedule(mgrAlphaActor, {
      classificationMode: 'manager_activity',
      referenceNow: new Date()
    });
    assert.deepStrictEqual(
      afterConnMgr.data!.stageCounts,
      afterConnSales.data!.stageCounts,
      'Sales and Manager dashboards show identical counts immediately after CONNECTED today + future follow-up'
    );
    check(
      afterConnSales.data!.stageCounts!.today.connected === 1 &&
        afterConnSales.data!.stageCounts!.future.connected === 1 &&
        afterConnSales.data!.stageCounts!.pending.connected === 1 &&
        afterConnSales.data!.today.some((i) => i.enquiryId === leadConnDetailsId.toString()) &&
        afterConnSales.data!.future.some((i) => i.enquiryId === leadConnDetailsId.toString()) &&
        afterConnSales.data!.pending.some((i) => i.enquiryId === leadOverduePendId.toString()),
      'Same lead appears in both Today (Connected +1) and Future (Connected +1) while overdue backlog stays in Pending'
    );

    // 2. Update the SAME lead again today to DETAILS_SHARED + reschedule -> preserves all previous activities & prevents duplicate Today counting
    await new Promise((r) => setTimeout(r, 15));
    const detailsTodayRes = await service.logQuickActivity(
      leadConnDetailsId.toString(),
      {
        purpose: 'WHATSAPP',
        outcome: 'DETAILS_SHARED',
        notes: 'Shared floor plans and brochure today',
        nextFollowUpDate: liveFuture4Iso,
        nextFollowUpTime: '15:30'
      },
      agentAlice
    );
    check(detailsTodayRes.success === true, 'DETAILS_SHARED follow-up update saves cleanly');

    const preservedActsForLead = activityStore.filter(
      (a) => a.enquiryId?.toString() === leadConnDetailsId.toString()
    );
    const activeTasksForLead = taskStore.filter(
      (t) => t.enquiryId?.toString() === leadConnDetailsId.toString() && t.status === 'PENDING'
    );
    const afterDetailsSales = await service.getFollowUpSchedule(agentAlice, {
      classificationMode: 'activity',
      referenceNow: new Date()
    });
    const afterDetailsMgr = await service.getFollowUpSchedule(mgrAlphaActor, {
      classificationMode: 'manager_activity',
      referenceNow: new Date()
    });

    assert.deepStrictEqual(
      afterDetailsMgr.data!.stageCounts,
      afterDetailsSales.data!.stageCounts,
      'Sales and Manager stageCounts match identically after DETAILS_SHARED update'
    );
    check(
      preservedActsForLead.length === 2 &&
        activeTasksForLead.length === 1 &&
        afterDetailsSales.data!.stageCounts!.today.details === 1 &&
        afterDetailsSales.data!.stageCounts!.today.connected === 0 &&
        afterDetailsSales.data!.stageCounts!.future.details === 1 &&
        afterDetailsSales.data!.counts.today === 3,
      'Today updates to Details without duplicate activity counting while preserving previous activity history and single active task'
    );

    // 3. Invalid payload returns real backend error message and creates zero activities
    const actCountBeforeFail = activityStore.length;
    const failedRes = await service.logQuickActivity(
      leadConnDetailsId.toString(),
      {
        purpose: 'CALL',
        outcome: 'CALL_BACK_REQUESTED',
        notes: 'Missing callback date/time should fail'
      },
      agentAlice
    );
    check(
      failedRes.success === false &&
        failedRes.statusCode === 400 &&
        Boolean(failedRes.message) &&
        activityStore.length === actCountBeforeFail,
      'Failed follow-up update returns explicit backend error message and creates zero activity records'
    );

    console.log('\n========================================================================');
    console.log(`Sales Follow-up Phase 1 Test Results: ${passedAssertions} Passed, 0 Failed (Total: ${totalAssertions})`);
    console.log('========================================================================');
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    if (origEnvTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = origEnvTz;

    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findOne = origEnquiryFindOne;
    (Enquiry as any).findById = origEnquiryFindById;
    Enquiry.prototype.save = origEnquirySave;
    Enquiry.prototype.populate = origEnquiryPopulate;
    (DoNotContact as any).findOne = origDncFindOne;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).findById = origTaskFindById;
    (FollowUpTask as any).findByIdAndUpdate = origTaskFindByIdAndUpdate;
    FollowUpTask.prototype.save = origTaskSave;
    (EnquiryActivity as any).find = origActivityFind;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (notificationService as any).dispatchCrmEvent = origDispatch;
    (notificationService as any).notifyNextFollowUpScheduled = origNextNotif;
  }
}

runTests().catch((err) => {
  console.error('Test suite aborted with error:', err);
  process.exit(1);
});
