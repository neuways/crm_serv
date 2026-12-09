import assert from 'node:assert/strict';
import mongoose, { Types } from 'mongoose';
import { Request, Response } from 'express';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { EnquiryController } from '../controllers/enquiry.controller.js';
import { AuthUser } from '../types/auth.types.js';
import {
  normalizeDashboardDatePeriod,
  parseCrmDateBoundary,
  resolveCrmCalendarPeriodBounds
} from '../utils/followUpSchedule.js';

let passed = 0;
function check(cond: boolean, label: string) {
  if (!cond) {
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`[PASS] ${label}`);
}

function makeQueryChain(rowsPromise: Promise<any[]>) {
  const chain: any = {
    select: () => chain,
    populate: () => chain,
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: () => chain,
    then: (onFulfilled: any, onRejected: any) => rowsPromise.then(onFulfilled, onRejected),
    catch: (onRejected: any) => rowsPromise.catch(onRejected)
  };
  return chain;
}

function makeMockRes() {
  const res: any = {
    statusCode: 200,
    payload: null as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: any) {
      this.payload = body;
      return this;
    }
  };
  return res as Response & { statusCode: number; payload: any };
}

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Admin, Manager & TL Dashboard Date Filter Tests (Asia/Kolkata)');
  console.log('========================================================================\n');

  // 1. Asia/Kolkata Date Boundaries (Wed Dec 9, 2026)
  {
    const refWedAfternoonIst = new Date('2026-12-09T11:30:00.000Z'); // 2026-12-09 17:00 IST
    const todayBounds = resolveCrmCalendarPeriodBounds('today', {
      referenceNow: refWedAfternoonIst,
      timeZone: 'Asia/Kolkata'
    });
    assert.equal(todayBounds.todayKey, '2026-12-09');
    assert.equal(todayBounds.startDateKey, '2026-12-09');
    assert.equal(todayBounds.endDateKey, '2026-12-09');
    assert.equal(todayBounds.rangeStart?.toISOString(), '2026-12-08T18:30:00.000Z');
    assert.equal(todayBounds.rangeEnd?.toISOString(), '2026-12-09T18:29:59.999Z');
    check(true, 'resolveCrmCalendarPeriodBounds computes exact Asia/Kolkata Today boundaries');

    const weekBounds = resolveCrmCalendarPeriodBounds('week', {
      referenceNow: refWedAfternoonIst,
      timeZone: 'Asia/Kolkata'
    });
    assert.equal(weekBounds.startDateKey, '2026-12-07'); // Monday
    assert.equal(weekBounds.endDateKey, '2026-12-13'); // Sunday
    assert.equal(weekBounds.rangeStart?.toISOString(), '2026-12-06T18:30:00.000Z');
    assert.equal(weekBounds.rangeEnd?.toISOString(), '2026-12-13T18:29:59.999Z');
    check(true, 'resolveCrmCalendarPeriodBounds computes exact Mon-Sun calendar week in Asia/Kolkata');

    const monthBounds = resolveCrmCalendarPeriodBounds('month', {
      referenceNow: refWedAfternoonIst,
      timeZone: 'Asia/Kolkata'
    });
    assert.equal(monthBounds.startDateKey, '2026-12-01');
    assert.equal(monthBounds.endDateKey, '2026-12-31');
    assert.equal(monthBounds.rangeStart?.toISOString(), '2026-11-30T18:30:00.000Z');
    assert.equal(monthBounds.rangeEnd?.toISOString(), '2026-12-31T18:29:59.999Z');
    check(true, 'resolveCrmCalendarPeriodBounds computes exact 1st-last calendar month in Asia/Kolkata');

    // Early morning IST (01:30 AM IST on Dec 9 is still Dec 8 in UTC)
    const earlyMorningIst = new Date('2026-12-08T20:00:00.000Z');
    const earlyBounds = resolveCrmCalendarPeriodBounds('today', {
      referenceNow: earlyMorningIst,
      timeZone: 'Asia/Kolkata'
    });
    assert.equal(earlyBounds.todayKey, '2026-12-09');
    assert.equal(earlyBounds.startDateKey, '2026-12-09');
    check(true, 'Asia/Kolkata midnight boundary treats 01:30 AM IST (Dec 8 UTC) as Dec 9 CRM day');

    const parsedDateOnlyStart = parseCrmDateBoundary('2026-12-09', false, 'Asia/Kolkata');
    const parsedDateOnlyEnd = parseCrmDateBoundary('2026-12-09', true, 'Asia/Kolkata');
    assert.equal(parsedDateOnlyStart?.toISOString(), '2026-12-08T18:30:00.000Z');
    assert.equal(parsedDateOnlyEnd?.toISOString(), '2026-12-09T18:29:59.999Z');
    assert.equal(normalizeDashboardDatePeriod('WEEK'), 'week');
    assert.equal(normalizeDashboardDatePeriod('invalid'), undefined);
    check(true, 'parseCrmDateBoundary & normalizeDashboardDatePeriod handle IST dates cleanly');
  }

  // 2. Service & RBAC Period Tests (Admin, Manager, Team Leader)
  const prevReadyState = mongoose.connection.readyState;
  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryCountDocuments = (Enquiry as any).countDocuments;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskCountDocuments = (FollowUpTask as any).countDocuments;
  const origActivityFind = (EnquiryActivity as any).find;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origUserFindOne = (User as any).findOne;

  try {
    (mongoose.connection as any).readyState = 1;

    const adminId = new Types.ObjectId();
    const mgrAId = new Types.ObjectId();
    const tlA1Id = new Types.ObjectId();
    const salesA1Id = new Types.ObjectId(); // under tlA1 (which is under mgrA)
    const salesA2Id = new Types.ObjectId(); // direct under mgrA (outside tlA1!)
    const mgrBId = new Types.ObjectId();
    const salesB1Id = new Types.ObjectId(); // under mgrB (other team!)

    const adminActor: AuthUser = { id: adminId.toString(), email: 'admin@crm.local', role: 'ADMIN', name: 'Org Admin' };
    const mgrActor: AuthUser = { id: mgrAId.toString(), email: 'mgr.a@crm.local', role: 'MANAGER', name: 'Manager Alpha' };
    const tlActor: AuthUser = { id: tlA1Id.toString(), email: 'tl.a1@crm.local', role: 'TEAM_LEADER', name: 'Team Leader A1' };

    const usersStore: any[] = [
      { _id: adminId, name: 'Org Admin', email: 'admin@crm.local', role: 'ADMIN', isActive: true },
      { _id: mgrAId, name: 'Manager Alpha', email: 'mgr.a@crm.local', role: 'MANAGER', isActive: true, isTeamActive: true },
      { _id: tlA1Id, name: 'Team Leader A1', email: 'tl.a1@crm.local', role: 'TEAM_LEADER', managerId: mgrAId, isActive: true, isTeamActive: true },
      { _id: salesA1Id, name: 'Sales A1', email: 'sales.a1@crm.local', role: 'SALES', managerId: tlA1Id, isActive: true, isTeamActive: true },
      { _id: salesA2Id, name: 'Sales A2', email: 'sales.a2@crm.local', role: 'SALES', managerId: mgrAId, isActive: true, isTeamActive: true },
      { _id: mgrBId, name: 'Manager Beta', email: 'mgr.b@crm.local', role: 'MANAGER', isActive: true, isTeamActive: true },
      { _id: salesB1Id, name: 'Sales B1', email: 'sales.b1@crm.local', role: 'SALES', managerId: mgrBId, isActive: true, isTeamActive: true }
    ];

    // Fixed timestamps in IST (today = Wed Dec 9, 2026)
    const dtToday = new Date('2026-12-09T04:30:00.000Z'); // Dec 9 10:00 AM IST
    const dtThisWeek = new Date('2026-12-07T08:30:00.000Z'); // Mon Dec 7 14:00 IST
    const dtThisMonth = new Date('2026-12-02T06:30:00.000Z'); // Dec 2 12:00 IST
    const dtLastMonth = new Date('2026-11-25T05:30:00.000Z'); // Nov 25 11:00 IST
    const dtYesterdayPending = new Date('2026-12-08T00:00:00.000Z'); // Dec 8
    const dtFutureTomorrow = new Date('2026-12-10T00:00:00.000Z'); // Dec 10

    const enqTodayA1Id = new Types.ObjectId();
    const enqWeekA2Id = new Types.ObjectId();
    const enqMonthA1DealId = new Types.ObjectId();
    const enqLastMonthA1Id = new Types.ObjectId();
    const enqTodayB1Id = new Types.ObjectId();
    const enqWeekLostB1Id = new Types.ObjectId();
    const enqMonthPendingId = new Types.ObjectId();
    const enqNextMonthFutureId = new Types.ObjectId();

    const enquiryStore: any[] = [
      // Team A (under TL A1 -> Sales A1): Created Today (active stage FOLLOW_UP + pending task overdue since yesterday)
      {
        _id: enqTodayA1Id,
        name: 'Today Prospect A1',
        mobile: '+919876500001',
        assignedTo: salesA1Id,
        managerId: mgrAId,
        createdById: salesA1Id,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        lastFollowUpAt: dtToday,
        journeyProgress: 10,
        journeyProgressStage: 'Connected & Discussed',
        journeyProgressUpdatedAt: dtToday,
        createdAt: dtToday,
        updatedAt: dtToday
      },
      // Team A (direct under Mgr A -> Sales A2, outside TL A1): Updated This Week (active NEGOTIATION)
      {
        _id: enqWeekA2Id,
        name: 'Week Prospect A2',
        mobile: '+919876500002',
        assignedTo: salesA2Id,
        managerId: mgrAId,
        createdById: salesA2Id,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'SITE_VISIT_PLAN',
        lastFollowUpOutcome: 'NEGOTIATION',
        lastFollowUpAt: dtThisWeek,
        journeyProgress: 80,
        journeyProgressStage: 'Negotiation',
        journeyProgressUpdatedAt: dtThisWeek,
        createdAt: dtThisWeek,
        updatedAt: dtThisWeek
      },
      // Team A (under TL A1 -> Sales A1): Confirmed Deal Done Earlier This Month (Dec 2)
      {
        _id: enqMonthA1DealId,
        name: 'Month Deal A1',
        mobile: '+919876500003',
        assignedTo: salesA1Id,
        managerId: mgrAId,
        createdById: salesA1Id,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'DEAL_DONE',
        lastFollowUpOutcome: 'DEAL_DONE',
        lastFollowUpAt: dtThisMonth,
        journeyProgress: 100,
        journeyProgressStage: 'Deal Done',
        dealDone: { isConfirmed: true, confirmedAt: dtThisMonth, project: 'Skyline', price: 7500000 },
        createdAt: dtLastMonth,
        updatedAt: dtThisMonth
      },
      // Team A (under Sales A2): Overdue earlier this month (Dec 3), untouched since Dec 2
      {
        _id: enqMonthPendingId,
        name: 'Month Overdue A2',
        mobile: '+919876500007',
        assignedTo: salesA2Id,
        managerId: mgrAId,
        createdById: salesA2Id,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        lastFollowUpAt: dtThisMonth,
        journeyProgress: 10,
        journeyProgressStage: 'Connected & Discussed',
        journeyProgressUpdatedAt: dtThisMonth,
        createdAt: dtThisMonth,
        updatedAt: dtThisMonth
      },
      // Team A (under TL A1 -> Sales A1): Follow-up scheduled Next Month (Jan 5)
      {
        _id: enqNextMonthFutureId,
        name: 'Next Month Future A1',
        mobile: '+919876500008',
        assignedTo: salesA1Id,
        managerId: mgrAId,
        createdById: salesA1Id,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        lastFollowUpAt: dtToday,
        journeyProgress: 10,
        journeyProgressStage: 'Connected & Discussed',
        journeyProgressUpdatedAt: dtToday,
        createdAt: dtToday,
        updatedAt: dtToday
      },
      // Team A (under TL A1 -> Sales A1): Untouched Last Month (Nov 25) with overdue task from yesterday
      {
        _id: enqLastMonthA1Id,
        name: 'Last Month Old A1',
        mobile: '+919876500004',
        assignedTo: salesA1Id,
        managerId: mgrAId,
        createdById: salesA1Id,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        lastFollowUpOutcome: 'MEETING_SCHEDULED',
        lastFollowUpAt: dtLastMonth,
        journeyProgress: 30,
        journeyProgressStage: 'Meeting Planned',
        journeyProgressUpdatedAt: dtLastMonth,
        createdAt: dtLastMonth,
        updatedAt: dtLastMonth
      },
      // Team B (under Mgr B -> Sales B1): Created Today (must show for Admin only, NEVER Mgr A or TL A1!)
      {
        _id: enqTodayB1Id,
        name: 'Today Prospect B1',
        mobile: '+919876500005',
        assignedTo: salesB1Id,
        managerId: mgrBId,
        createdById: salesB1Id,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'DETAILS_SHARED',
        lastFollowUpAt: dtToday,
        journeyProgress: 20,
        journeyProgressStage: 'Details Shared',
        journeyProgressUpdatedAt: dtToday,
        createdAt: dtToday,
        updatedAt: dtToday
      },
      // Team B: Closed DEAL_LOST This Week (Dec 7)
      {
        _id: enqWeekLostB1Id,
        name: 'Week Lost B1',
        mobile: '+919876500006',
        assignedTo: salesB1Id,
        managerId: mgrBId,
        createdById: salesB1Id,
        status: 'CLOSED',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        rejection: { closureType: 'DEAL_LOST', reason: 'Budget mismatch', rejectedAt: dtThisWeek },
        createdAt: dtLastMonth,
        updatedAt: dtThisWeek
      }
    ];

    const taskStore: any[] = [
      {
        _id: new Types.ObjectId(),
        enquiryId: enqTodayA1Id,
        assignedTo: salesA1Id,
        purpose: 'CALL',
        followUpDate: dtFutureTomorrow,
        followUpTime: '11:00 AM',
        status: 'PENDING',
        isInitialTask: false,
        createdAt: dtToday,
        updatedAt: dtToday
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: enqLastMonthA1Id,
        assignedTo: salesA1Id,
        purpose: 'MEETING',
        followUpDate: dtYesterdayPending,
        followUpTime: '10:00 AM',
        status: 'PENDING',
        isInitialTask: false,
        createdAt: dtLastMonth,
        updatedAt: dtLastMonth
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: enqMonthPendingId,
        assignedTo: salesA2Id,
        purpose: 'CALL',
        followUpDate: new Date('2026-12-03T00:00:00.000Z'), // Dec 3 (This Month only)
        followUpTime: '11:00 AM',
        status: 'PENDING',
        isInitialTask: false,
        createdAt: dtThisMonth,
        updatedAt: dtThisMonth
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: enqNextMonthFutureId,
        assignedTo: salesA1Id,
        purpose: 'CALL',
        followUpDate: new Date('2027-01-05T00:00:00.000Z'), // Jan 5 next month (outside Dec)
        followUpTime: '11:00 AM',
        status: 'PENDING',
        isInitialTask: false,
        createdAt: dtToday,
        updatedAt: dtToday
      }
    ];

    const activityStore: any[] = [
      {
        _id: new Types.ObjectId(),
        enquiryId: enqTodayA1Id,
        performedBy: salesA1Id,
        type: 'CALL_ATTEMPT',
        outcome: 'CONNECTED',
        purpose: 'CALL',
        note: 'Spoke today',
        createdAt: dtToday
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: enqWeekA2Id,
        performedBy: salesA2Id,
        type: 'SITE_VISIT_COMPLETED',
        outcome: 'NEGOTIATION',
        purpose: 'SITE_VISIT',
        note: 'Negotiated Mon',
        createdAt: dtThisWeek
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: enqTodayB1Id,
        performedBy: salesB1Id,
        type: 'CALL_ATTEMPT',
        outcome: 'DETAILS_SHARED',
        purpose: 'EMAIL',
        note: 'Sent brochure today',
        createdAt: dtToday
      }
    ];

    const matchesFilter = (doc: any, filter: any): boolean => {
      if (!filter || typeof filter !== 'object') return true;
      for (const [key, cond] of Object.entries(filter)) {
        if (key === '$and' && Array.isArray(cond)) {
          if (!cond.every((sub) => matchesFilter(doc, sub))) return false;
          continue;
        }
        if (key === '$or' && Array.isArray(cond)) {
          if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
          continue;
        }
        const getVal = (obj: any, path: string): any =>
          path.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
        const val = getVal(doc, key);
        if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof Date) && !(cond instanceof RegExp)) {
          if ('$in' in cond) {
            const arr = (cond as any).$in.map((x: any) => (x instanceof Types.ObjectId ? x.toString() : x));
            const vStr = val instanceof Types.ObjectId ? val.toString() : val;
            if (!arr.includes(vStr)) return false;
          }
          if ('$nin' in cond) {
            const arr = (cond as any).$nin.map((x: any) => (x instanceof Types.ObjectId ? x.toString() : x));
            const vStr = val instanceof Types.ObjectId ? val.toString() : val;
            if (arr.includes(vStr)) return false;
          }
          if ('$ne' in cond) {
            const target = (cond as any).$ne;
            if (val === target) return false;
          }
          if ('$exists' in cond) {
            const exists = val !== undefined;
            if (Boolean((cond as any).$exists) !== exists) return false;
          }
          if ('$gte' in cond || '$lte' in cond || '$gt' in cond || '$lt' in cond) {
            if (!val) return false;
            const ms = new Date(val).getTime();
            if (isNaN(ms)) return false;
            if ('$gte' in cond && ms < new Date((cond as any).$gte).getTime()) return false;
            if ('$lte' in cond && ms > new Date((cond as any).$lte).getTime()) return false;
            if ('$gt' in cond && ms <= new Date((cond as any).$gt).getTime()) return false;
            if ('$lt' in cond && ms >= new Date((cond as any).$lt).getTime()) return false;
          }
        } else {
          const condStr = cond instanceof Types.ObjectId ? cond.toString() : cond;
          const valStr = val instanceof Types.ObjectId ? val.toString() : val;
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (valStr !== condStr) {
            return false;
          }
        }
      }
      return true;
    };

    (User as any).find = (filter: any) => makeQueryChain(Promise.resolve(usersStore.filter((u) => matchesFilter(u, filter))));
    (User as any).findById = (id: any) => {
      const target = id ? id.toString() : '';
      const found = usersStore.find((u) => u._id.toString() === target) || null;
      const chain: any = {
        select: () => chain,
        lean: () => chain,
        then: (res: any, rej: any) => Promise.resolve(found).then(res, rej),
        catch: (rej: any) => Promise.resolve(found).catch(rej)
      };
      return chain;
    };
    (User as any).findOne = (filter: any) => {
      const found = usersStore.find((u) => matchesFilter(u, filter)) || null;
      const chain: any = {
        select: () => chain,
        lean: () => chain,
        then: (res: any, rej: any) => Promise.resolve(found).then(res, rej),
        catch: (rej: any) => Promise.resolve(found).catch(rej)
      };
      return chain;
    };
    (Enquiry as any).find = (filter: any) => makeQueryChain(Promise.resolve(enquiryStore.filter((e) => matchesFilter(e, filter))));
    (Enquiry as any).countDocuments = async (filter: any) => enquiryStore.filter((e) => matchesFilter(e, filter)).length;
    (FollowUpTask as any).find = (filter: any) => makeQueryChain(Promise.resolve(taskStore.filter((t) => matchesFilter(t, filter))));
    (FollowUpTask as any).countDocuments = async (filter: any) => taskStore.filter((t) => matchesFilter(t, filter)).length;
    (EnquiryActivity as any).find = (filter: any) => makeQueryChain(Promise.resolve(activityStore.filter((a) => matchesFilter(a, filter))));

    const service = new EnquiryService();
    const refNow = new Date('2026-12-09T11:30:00.000Z'); // Wed Dec 9, 2026 17:00 IST

    // Admin Dashboard Summary across Today / Week / Month
    const adminToday = await service.getDashboardSummary(adminActor, { period: 'today', referenceNow: refNow });
    const adminWeek = await service.getDashboardSummary(adminActor, { period: 'week', referenceNow: refNow });
    const adminMonth = await service.getDashboardSummary(adminActor, { period: 'month', referenceNow: refNow });

    assert.equal(adminToday.data?.dailyVelocity, 3, 'Admin Today new leads = 3 (A1 + NextMonthFuture + B1)');
    assert.equal(adminToday.data?.activePipelineCount, 3, 'Admin Today active pipeline = 3');
    assert.equal(adminToday.data?.completedDealsCount, 0, 'Admin Today deals = 0');
    assert.equal(adminToday.data?.pendingFollowUpsCount, 0, 'Today period has 0 overdue follow-ups scheduled for today');
    assert.equal(adminToday.data?.futureFollowUpsCount, 0, 'Today period has 0 future-day follow-ups');

    assert.equal(adminWeek.data?.dailyVelocity, 4, 'Admin This Week new leads = 4');
    assert.equal(adminWeek.data?.activePipelineCount, 4, 'Admin This Week active pipeline = 4');
    assert.equal(adminWeek.data?.negotiationCount, 1, 'Admin This Week negotiation = 1 (A2)');
    assert.equal(adminWeek.data?.dealLostCount, 1, 'Admin This Week Deal Lost = 1 (B1 lost Dec 7)');
    assert.equal(adminWeek.data?.pendingFollowUpsCount, 1, 'This Week pending overdue = 1 (Dec 8 only, excludes Dec 3)');
    assert.equal(adminWeek.data?.futureFollowUpsCount, 1, 'This Week future = 1 (Dec 10 only, excludes Jan 5 next month)');

    assert.equal(adminMonth.data?.completedDealsCount, 1, 'Admin This Month deals = 1 (A1 deal confirmed Dec 2 even with rejection.reason=null)');
    assert.equal(adminMonth.data?.activePipelineCount, 5, 'Admin This Month active non-deal pipeline includes Dec 2 MonthOverdue');
    assert.equal(adminMonth.data?.pendingFollowUpsCount, 2, 'This Month pending overdue = 2 (Dec 3 + Dec 8)');
    assert.equal(adminMonth.data?.futureFollowUpsCount, 1, 'This Month future = 1 (Dec 10 only, excludes Jan 5 next month)');
    check(true, 'Admin getDashboardSummary filters pipeline, deals, closures, new leads, Pending & Future across Today/Week/Month');

    // Manager Scoping & Unfiltered Staffing
    const mgrToday = await service.getDashboardSummary(mgrActor, { period: 'today', referenceNow: refNow });
    const mgrWeek = await service.getDashboardSummary(mgrActor, { period: 'week', referenceNow: refNow });
    const mgrMonth = await service.getDashboardSummary(mgrActor, { period: 'month', referenceNow: refNow });

    assert.equal(mgrToday.data?.teamMembersCount, mgrWeek.data?.teamMembersCount);
    assert.equal(mgrWeek.data?.teamMembersCount, mgrMonth.data?.teamMembersCount);
    assert.equal(mgrToday.data?.dailyVelocity, 2, 'Manager Today new leads scoped to Team A (excludes B1)');
    assert.equal(mgrWeek.data?.dailyVelocity, 3, 'Manager This Week new leads = 3');
    assert.equal(mgrWeek.data?.dealLostCount, 0, 'Manager This Week excludes Team B lost deal');
    assert.equal(mgrMonth.data?.completedDealsCount, 1, 'Manager This Month sees A1 deal closed Dec 2');
    assert.equal(mgrMonth.data?.pendingFollowUpsCount, 2, 'Manager This Month pending = 2 (Dec 3 + Dec 8)');
    check(true, 'Manager getDashboardSummary maintains strict team isolation & preserves static teamMembersCount');

    // Team Leader Scoping (TL A1 sees salesA1 only, NEVER salesA2 or salesB1)
    const tlWeek = await service.getDashboardSummary(tlActor, { period: 'week', referenceNow: refNow });
    assert.equal(tlWeek.data?.dailyVelocity, 2, 'TL This Week sees only TL subtree (A1), excludes A2 & B1');
    assert.equal(tlWeek.data?.negotiationCount, 0, 'TL This Week excludes A2 negotiation');
    const tlMonth = await service.getDashboardSummary(tlActor, { period: 'month', referenceNow: refNow });
    assert.equal(tlMonth.data?.completedDealsCount, 1, 'TL This Month sees A1 deal confirmed Dec 2');
    assert.equal(tlMonth.data?.pendingFollowUpsCount, 1, 'TL This Month pending excludes Sales A2 Dec 3 overdue');
    check(true, 'Team Leader getDashboardSummary filters strictly within supervised subtree');

    // Follow-up Schedule (`Pending`, `Today's Leads`, `Future`, & `outcomesSummary` across Today/Week/Month)
    const schedAdminToday = await service.getFollowUpSchedule(adminActor, {
      countsOnly: true,
      classificationMode: 'manager_activity',
      period: 'today',
      referenceNow: refNow
    });
    const schedAdminWeek = await service.getFollowUpSchedule(adminActor, {
      countsOnly: true,
      classificationMode: 'manager_activity',
      period: 'week',
      referenceNow: refNow
    });
    const schedAdminMonth = await service.getFollowUpSchedule(adminActor, {
      countsOnly: true,
      classificationMode: 'manager_activity',
      period: 'month',
      referenceNow: refNow
    });
    assert.equal(schedAdminToday.data?.counts.today, 2, 'Schedule Today interactions = 2 (A1 + B1)');
    assert.equal(schedAdminToday.data?.counts.pending, 0, 'Schedule Today overdue scheduled today = 0');
    assert.equal(schedAdminToday.data?.counts.future, 0, 'Schedule Today future-day = 0');
    assert.equal(schedAdminWeek.data?.counts.today, 3, 'Schedule Week interactions = 3 (A1 + A2 + B1)');
    assert.equal(schedAdminWeek.data?.counts.pending, 1, 'Schedule Week overdue scheduled this week = 1 (Dec 8)');
    assert.equal(schedAdminWeek.data?.counts.future, 1, 'Schedule Week future scheduled this week = 1 (Dec 10)');
    assert.equal(schedAdminMonth.data?.counts.today, 4, 'Schedule Month includes Dec 2 Deal Done (4 total)');
    assert.equal(schedAdminMonth.data?.counts.pending, 2, 'Schedule Month overdue scheduled this month = 2 (Dec 3 + Dec 8)');
    assert.equal(schedAdminMonth.data?.counts.future, 1, 'Schedule Month excludes Jan 5 next month');
    assert.equal(schedAdminToday.data?.outcomesSummary?.dealLost, 0);
    assert.equal(schedAdminWeek.data?.outcomesSummary?.dealLost, 1);
    check(true, 'getFollowUpSchedule filters Pending, Today activity, Future & outcomesSummary across Today/Week/Month');

    // Team Performance & Drilldown (`period` propagation including Pending/Future tasks)
    const perfMgrToday = await service.getTeamPerformance(mgrActor, { period: 'today', referenceNow: refNow });
    const perfMgrWeek = await service.getTeamPerformance(mgrActor, { period: 'week', referenceNow: refNow });
    const perfMgrMonth = await service.getTeamPerformance(mgrActor, { period: 'month', referenceNow: refNow });

    const a1Today = perfMgrToday.team?.find((m) => m.id === salesA1Id.toString());
    const a2Today = perfMgrToday.team?.find((m) => m.id === salesA2Id.toString());
    const a1Week = perfMgrWeek.team?.find((m) => m.id === salesA1Id.toString());
    const a2Week = perfMgrWeek.team?.find((m) => m.id === salesA2Id.toString());
    const a1Month = perfMgrMonth.team?.find((m) => m.id === salesA1Id.toString());
    const a2Month = perfMgrMonth.team?.find((m) => m.id === salesA2Id.toString());

    assert.equal(a1Today?.todayLeadsCount, 1);
    assert.equal(a1Today?.pendingFollowUpsCount, 0);
    assert.equal(a1Today?.futureFollowUpsCount, 0);
    assert.equal(a2Today?.todayLeadsCount, 0);
    assert.equal(a2Week?.todayLeadsCount, 1, 'Agent A2 activity on Monday Dec 7 appears when This Week selected');
    assert.equal(a1Week?.pendingFollowUpsCount, 1, 'Agent A1 Dec 8 pending appears in This Week');
    assert.equal(a1Week?.futureFollowUpsCount, 1, 'Agent A1 Dec 10 future appears in This Week (excludes Jan 5)');
    assert.equal(a2Week?.pendingFollowUpsCount, 0, 'Agent A2 Dec 3 overdue excluded on This Week');
    assert.equal(a2Month?.pendingFollowUpsCount, 1, 'Agent A2 Dec 3 overdue appears in This Month');
    assert.equal(a1Month?.completedDealsCount, 1, 'Agent A1 Dec 2 deal appears when This Month selected');
    assert.equal(a1Today?.completedDealsCount, 0);

    const drillA2WeekPending = await service.getTeamMemberWorkloadRecords(mgrActor, salesA2Id.toString(), {
      category: 'PENDING_TASKS',
      period: 'week',
      referenceNow: refNow
    });
    const drillA2MonthPending = await service.getTeamMemberWorkloadRecords(mgrActor, salesA2Id.toString(), {
      category: 'PENDING_TASKS',
      period: 'month',
      referenceNow: refNow
    });
    assert.equal(drillA2WeekPending.data?.items.length, 0);
    assert.equal(drillA2MonthPending.data?.items.length, 1);

    const drillA1MonthDeals = await service.getTeamMemberWorkloadRecords(mgrActor, salesA1Id.toString(), {
      category: 'COMPLETED_DEALS',
      period: 'month',
      referenceNow: refNow
    });
    const drillA1TodayDeals = await service.getTeamMemberWorkloadRecords(mgrActor, salesA1Id.toString(), {
      category: 'COMPLETED_DEALS',
      period: 'today',
      referenceNow: refNow
    });
    assert.equal(drillA1TodayDeals.data?.items.length, 0);
    assert.equal(drillA1MonthDeals.data?.items.length, 1);
    check(true, 'getTeamPerformance & Workload Drilldown stay synchronized across Today/Week/Month including Pending/Future tasks');

    // Lead Qualification Overview period filtering
    const qualMgrToday = await service.getLeadQualificationOverview(mgrActor, { period: 'today' });
    const qualMgrWeek = await service.getLeadQualificationOverview(mgrActor, { period: 'week' });
    assert.ok(
      (qualMgrWeek.data?.totalActiveLeads ?? 0) >= (qualMgrToday.data?.totalActiveLeads ?? 0),
      'Manager Lead Qualification respects period monotonically'
    );
    check(true, 'getLeadQualificationOverview supports role-scoped period filtering');

    // Controller Forwarding Check
    const capturedQueries: any[] = [];
    const stubService: any = {
      getDashboardSummary: async (_u: AuthUser, opts?: any) => {
        capturedQueries.push(['summary', opts]);
        return { success: true, data: {} };
      },
      getTeamPerformance: async (_u: AuthUser, opts?: any) => {
        capturedQueries.push(['team', opts]);
        return { success: true, team: [] };
      },
      getFollowUpSchedule: async (_u: AuthUser, opts?: any) => {
        capturedQueries.push(['schedule', opts]);
        return { success: true, data: {} };
      },
      getLeadQualificationOverview: async (_u: AuthUser, q?: any) => {
        capturedQueries.push(['qual', q]);
        return { success: true, data: {} };
      },
      getTeamMemberWorkloadRecords: async (_u: AuthUser, _aid: string, q?: any) => {
        capturedQueries.push(['workloadMember', q]);
        return { success: true, statusCode: 200, data: {} };
      }
    };
    const ctrl = new EnquiryController(stubService);
    const reqSummary = { user: tlActor, query: { period: 'week' } } as unknown as Request;
    const reqInvalid = { user: tlActor, query: { period: 'hack_period' } } as unknown as Request;
    const res1 = makeMockRes();
    const res2 = makeMockRes();
    await ctrl.getDashboardSummary(reqSummary, res1);
    await ctrl.getTeam(reqSummary, res2);
    await ctrl.getDashboardSummary(reqInvalid, makeMockRes());
    assert.deepEqual(capturedQueries[0], ['summary', { period: 'week' }]);
    assert.deepEqual(capturedQueries[1], ['team', { period: 'week' }]);
    assert.deepEqual(capturedQueries[2], ['summary', undefined]);
    check(true, 'EnquiryController validates & forwards period=today|week|month safely');

    console.log(`\nALL BACKEND PERIOD FILTER TESTS PASSED (${passed} checks).`);
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).countDocuments = origEnquiryCountDocuments;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).countDocuments = origTaskCountDocuments;
    (EnquiryActivity as any).find = origActivityFind;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (User as any).findOne = origUserFindOne;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
