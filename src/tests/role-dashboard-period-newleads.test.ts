import assert from 'node:assert/strict';
import mongoose, { Types } from 'mongoose';
import { Request, Response } from 'express';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { EnquiryController } from '../controllers/enquiry.controller.js';
import { invalidateUserDirectoryCache } from '../utils/user-directory-cache.js';
import { AuthUser } from '../types/auth.types.js';

function matchesFilter(doc: any, filter: Record<string, any>): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$and' && Array.isArray(v)) {
      if (!v.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }

    const parts = k.split('.');
    let actual: any = doc;
    for (const p of parts) {
      actual = actual != null ? actual[p] : undefined;
    }
    const actualNorm = actual?._id ? actual._id.toString() : actual instanceof Types.ObjectId ? actual.toString() : actual;

    if (v && typeof v === 'object' && !(v instanceof Types.ObjectId) && !(v instanceof Date)) {
      if ('$in' in v && Array.isArray(v.$in)) {
        const set = new Set(v.$in.map((x: any) => (x instanceof Types.ObjectId ? x.toString() : String(x))));
        if (!set.has(String(actualNorm))) return false;
      }
      if ('$nin' in v && Array.isArray(v.$nin)) {
        const set = new Set(v.$nin.map((x: any) => (x instanceof Types.ObjectId ? x.toString() : String(x))));
        if (set.has(String(actualNorm))) return false;
      }
      if ('$ne' in v) {
        const target = v.$ne instanceof Types.ObjectId ? v.$ne.toString() : v.$ne;
        if (actualNorm === target) return false;
      }
      if ('$exists' in v) {
        const exists = actual !== undefined;
        if (Boolean(v.$exists) !== exists) return false;
      }
      if ('$gte' in v || '$lte' in v) {
        const actualMs = actual ? new Date(actual).getTime() : NaN;
        if (isNaN(actualMs)) return false;
        if ('$gte' in v && actualMs < new Date(v.$gte).getTime()) return false;
        if ('$lte' in v && actualMs > new Date(v.$lte).getTime()) return false;
      }
    } else if (v === null) {
      if (actual !== null && actual !== undefined) return false;
    } else {
      const target = v instanceof Types.ObjectId ? v.toString() : v;
      if (String(actualNorm) !== String(target)) return false;
    }
  }
  return true;
}

function makeChain(rows: any[], allUsers?: any[]) {
  const state = {
    rows: [...rows],
    sortObj: null as Record<string, 1 | -1> | null,
    skipN: 0,
    limitN: Infinity,
  };
  const chain: any = {
    select() {
      return chain;
    },
    populate(field: string) {
      if (field === 'assignedTo' && allUsers) {
        state.rows = state.rows.map((r) => {
          const aid = r.assignedTo?._id ? r.assignedTo._id.toString() : r.assignedTo?.toString?.();
          const u = aid ? allUsers.find((usr) => usr._id.toString() === aid) : null;
          return {
            ...r,
            assignedTo: u ? { _id: u._id, id: u._id.toString(), name: u.name, email: u.email, role: u.role } : r.assignedTo,
          };
        });
      }
      if (field === 'enquiryId') {
        return chain;
      }
      return chain;
    },
    sort(obj: Record<string, 1 | -1>) {
      state.sortObj = obj;
      return chain;
    },
    skip(n: number) {
      state.skipN = n;
      return chain;
    },
    limit(n: number) {
      state.limitN = n;
      return chain;
    },
    lean() {
      return Promise.resolve(resolveRows());
    },
    then(onFulfilled: any, onRejected: any) {
      return Promise.resolve(resolveRows()).then(onFulfilled, onRejected);
    },
  };

  function resolveRows() {
    let out = [...state.rows];
    if (state.sortObj) {
      const entries = Object.entries(state.sortObj);
      out.sort((a, b) => {
        for (const [k, dir] of entries) {
          const av = a[k] instanceof Date ? a[k].getTime() : a[k];
          const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    if (state.skipN > 0 || Number.isFinite(state.limitN)) {
      out = out.slice(state.skipN, state.skipN + state.limitN);
    }
    return out;
  }

  return chain;
}

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Role Dashboard Period New Leads & Multi-Task Schedule Tests');
  console.log('========================================================================');

  const origReadyStateDescriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origEnquiryFind = Enquiry.find;
  const origEnquiryCount = Enquiry.countDocuments;
  const origEnquiryDistinct = Enquiry.distinct;
  const origTaskFind = FollowUpTask.find;
  const origActivityFind = EnquiryActivity.find;
  const origUserFind = User.find;
  const origRealNow = Date.now;

  // Pin deterministic wall-clock inside Dec 9, 2026 evening IST (21:15 IST = 15:45 UTC)
  // so Dec 9 morning initial tasks, Dec 8 week leads, and Dec 2 month leads are all "before now".
  const RealDate = Date;
  const fixedNowMs = RealDate.parse('2026-12-09T15:45:00.000Z');
  (global as any).Date = class MockDate extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) {
        super(fixedNowMs);
      } else {
        // @ts-ignore
        super(...args);
      }
    }
    static now() {
      return fixedNowMs;
    }
  };

  try {
    invalidateUserDirectoryCache();
    Object.defineProperty(mongoose.connection, 'readyState', {
      configurable: true,
      get: () => 1,
    });

    const adminId = new Types.ObjectId();
    const mgrAId = new Types.ObjectId();
    const tlAId = new Types.ObjectId();
    const salesAId = new Types.ObjectId();
    const mgrBId = new Types.ObjectId();
    const salesBId = new Types.ObjectId();

    const users = [
      { _id: adminId, name: 'Admin User', email: 'admin@test.com', role: 'ADMIN', isActive: true, isTeamActive: true },
      { _id: mgrAId, name: 'Manager Alpha', email: 'mgra@test.com', role: 'MANAGER', isActive: true, isTeamActive: true },
      { _id: tlAId, name: 'TL Santosh', email: 'tla@test.com', role: 'TEAM_LEADER', managerId: mgrAId, isActive: true, isTeamActive: true },
      { _id: salesAId, name: 'Sales Vijay', email: 'salesa@test.com', role: 'SALES', managerId: tlAId, isActive: true, isTeamActive: true },
      { _id: mgrBId, name: 'Manager Beta', email: 'mgrb@test.com', role: 'MANAGER', isActive: true, isTeamActive: true },
      { _id: salesBId, name: 'Sales Monu', email: 'salesb@test.com', role: 'SALES', managerId: mgrBId, isActive: true, isTeamActive: true },
    ];

    const todayLeadId = new Types.ObjectId(); // Created Dec 9 morning IST
    const weekTlOwnLeadId = new Types.ObjectId(); // Created Dec 8, owned directly by TL Santosh
    const weekSalesALeadId = new Types.ObjectId(); // Created Dec 8, owned by Sales Vijay
    const monthMgrBOwnLeadId = new Types.ObjectId(); // Created Dec 2, owned by Sales Monu under Mgr B
    const interactedLeadId = new Types.ObjectId(); // Created Dec 8, already contacted (must be excluded from New Leads)
    const novOldLeadId = new Types.ObjectId(); // Created Nov 25, must be excluded from Dec periods
    const multiTaskLeadId = new Types.ObjectId(); // Created Nov 26 with stale Nov CALL, Dec 3 MEETING (PENDING), Dec 12 SITE_VISIT (FUTURE)

    const enquiries = [
      {
        _id: todayLeadId,
        name: 'Today Unprocessed Lead',
        mobile: '9000000001',
        normalizedMobile: '+919000000001',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: mgrAId,
        managerId: mgrAId,
        createdAt: new RealDate('2026-12-09T04:00:00.000Z'), // 09:30 AM IST Dec 9 (earlier today!)
        updatedAt: new RealDate('2026-12-09T04:00:00.000Z'),
      },
      {
        _id: weekTlOwnLeadId,
        name: 'TL Direct Week Lead',
        mobile: '9000000002',
        normalizedMobile: '+919000000002',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: tlAId,
        managerId: mgrAId,
        createdAt: new RealDate('2026-12-08T06:00:00.000Z'),
        updatedAt: new RealDate('2026-12-08T06:00:00.000Z'),
      },
      {
        _id: weekSalesALeadId,
        name: 'Agent Week Lead',
        mobile: '9000000003',
        normalizedMobile: '+919000000003',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesAId,
        managerId: tlAId,
        createdAt: new RealDate('2026-12-08T08:00:00.000Z'),
        updatedAt: new RealDate('2026-12-08T08:00:00.000Z'),
      },
      {
        _id: monthMgrBOwnLeadId,
        name: 'Other Team Month Lead',
        mobile: '9000000004',
        normalizedMobile: '+919000000004',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesBId,
        managerId: mgrBId,
        createdAt: new RealDate('2026-12-02T05:00:00.000Z'),
        updatedAt: new RealDate('2026-12-02T05:00:00.000Z'),
      },
      {
        _id: interactedLeadId,
        name: 'Already Called Lead',
        mobile: '9000000005',
        normalizedMobile: '+919000000005',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        lastFollowUpAt: new RealDate('2026-12-08T10:00:00.000Z'),
        assignedTo: salesAId,
        managerId: tlAId,
        createdAt: new RealDate('2026-12-08T07:00:00.000Z'),
        updatedAt: new RealDate('2026-12-08T10:00:00.000Z'),
      },
      {
        _id: novOldLeadId,
        name: 'Old Nov Lead',
        mobile: '9000000006',
        normalizedMobile: '+919000000006',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesAId,
        managerId: tlAId,
        createdAt: new RealDate('2026-11-25T07:00:00.000Z'),
        updatedAt: new RealDate('2026-11-25T07:00:00.000Z'),
      },
      {
        _id: multiTaskLeadId,
        name: 'Sneha Das MultiTask',
        mobile: '9000000007',
        normalizedMobile: '+919000000007',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        lastFollowUpOutcome: 'MEETING_SCHEDULED',
        lastFollowUpAt: new RealDate('2026-12-01T10:00:00.000Z'),
        assignedTo: salesAId,
        managerId: tlAId,
        meetingPlan: { meetingDate: new RealDate('2026-12-03T00:00:00.000Z'), meetingTime: '11:00 AM', status: 'PENDING', updatedAt: new RealDate('2026-12-01T10:00:00.000Z') },
        siteVisitPlan: { siteVisitDate: new RealDate('2026-12-12T00:00:00.000Z'), siteVisitTime: '11:00 AM', status: 'PENDING', updatedAt: new RealDate('2026-12-08T10:00:00.000Z') },
        createdAt: new RealDate('2026-11-26T05:00:00.000Z'),
        updatedAt: new RealDate('2026-12-08T10:00:00.000Z'),
      },
    ];

    const tasks = [
      // Initial PENDING tasks whose dates have already passed before Dec 9 21:15 IST
      { _id: new Types.ObjectId(), enquiryId: todayLeadId, assignedTo: mgrAId, purpose: 'CALL', followUpDate: new RealDate('2026-12-09T04:00:00.000Z'), followUpTime: '10:00 AM', status: 'PENDING', isInitialTask: true, createdAt: new RealDate('2026-12-09T04:00:00.000Z') },
      { _id: new Types.ObjectId(), enquiryId: weekTlOwnLeadId, assignedTo: tlAId, purpose: 'CALL', followUpDate: new RealDate('2026-12-08T06:00:00.000Z'), followUpTime: '11:30 AM', status: 'PENDING', isInitialTask: true, createdAt: new RealDate('2026-12-08T06:00:00.000Z') },
      { _id: new Types.ObjectId(), enquiryId: weekSalesALeadId, assignedTo: salesAId, purpose: 'CALL', followUpDate: new RealDate('2026-12-08T08:00:00.000Z'), followUpTime: '01:30 PM', status: 'PENDING', isInitialTask: true, createdAt: new RealDate('2026-12-08T08:00:00.000Z') },
      { _id: new Types.ObjectId(), enquiryId: monthMgrBOwnLeadId, assignedTo: salesBId, purpose: 'CALL', followUpDate: new RealDate('2026-12-02T05:00:00.000Z'), followUpTime: '10:30 AM', status: 'PENDING', isInitialTask: true, createdAt: new RealDate('2026-12-02T05:00:00.000Z') },
      { _id: new Types.ObjectId(), enquiryId: novOldLeadId, assignedTo: salesAId, purpose: 'CALL', followUpDate: new RealDate('2026-11-25T07:00:00.000Z'), followUpTime: '12:00 PM', status: 'PENDING', isInitialTask: true, createdAt: new RealDate('2026-11-25T07:00:00.000Z') },
      // Multi-task lead: stale Nov 26 callback + Dec 3 MEETING (PENDING in Month) + Dec 12 SITE_VISIT (FUTURE in Week/Month)
      { _id: new Types.ObjectId(), enquiryId: multiTaskLeadId, assignedTo: salesAId, purpose: 'CALL', followUpDate: new RealDate('2026-11-26T00:00:00.000Z'), followUpTime: '10:00 AM', status: 'PENDING', isInitialTask: false, createdAt: new RealDate('2026-11-26T05:00:00.000Z') },
      { _id: new Types.ObjectId(), enquiryId: multiTaskLeadId, assignedTo: salesAId, purpose: 'MEETING', followUpDate: new RealDate('2026-12-03T00:00:00.000Z'), followUpTime: '11:00 AM', status: 'PENDING', isInitialTask: false, createdAt: new RealDate('2026-12-01T10:00:00.000Z') },
      { _id: new Types.ObjectId(), enquiryId: multiTaskLeadId, assignedTo: salesAId, purpose: 'SITE_VISIT', followUpDate: new RealDate('2026-12-12T00:00:00.000Z'), followUpTime: '11:00 AM', status: 'PENDING', isInitialTask: false, createdAt: new RealDate('2026-12-08T10:00:00.000Z') },
    ];

    const activities = [
      { _id: new Types.ObjectId(), enquiryId: interactedLeadId, performedBy: salesAId, type: 'FOLLOW_UP', outcome: 'CONNECTED', createdAt: new RealDate('2026-12-08T10:00:00.000Z') },
      { _id: new Types.ObjectId(), enquiryId: multiTaskLeadId, performedBy: salesAId, type: 'MEETING_SCHEDULED', outcome: 'MEETING_SCHEDULED', createdAt: new RealDate('2026-12-01T10:00:00.000Z') },
      { _id: new Types.ObjectId(), enquiryId: multiTaskLeadId, performedBy: salesAId, type: 'SITE_VISIT_SCHEDULED', outcome: 'SITE_VISIT_PLANNED', createdAt: new RealDate('2026-12-08T10:00:00.000Z') },
    ];

    (User as any).find = (filter: any) => makeChain(users.filter((u) => matchesFilter(u, filter)));
    (Enquiry as any).find = (filter: any) => makeChain(enquiries.filter((e) => matchesFilter(e, filter)), users);
    (Enquiry as any).countDocuments = (filter: any) => Promise.resolve(enquiries.filter((e) => matchesFilter(e, filter)).length);
    (Enquiry as any).distinct = async () => [];
    (FollowUpTask as any).find = (filter: any) => makeChain(tasks.filter((t) => matchesFilter(t, filter)));
    (EnquiryActivity as any).find = (filter: any) => makeChain(activities.filter((a) => matchesFilter(a, filter)));

    const service = new EnquiryService();
    const adminActor: AuthUser = { id: adminId.toString(), name: 'Admin User', email: 'admin@test.com', role: 'ADMIN' };
    const mgrAActor: AuthUser = { id: mgrAId.toString(), name: 'Manager Alpha', email: 'mgra@test.com', role: 'MANAGER' };
    const tlAActor: AuthUser = { id: tlAId.toString(), name: 'TL Santosh', email: 'tla@test.com', role: 'TEAM_LEADER' };
    const mgrBActor: AuthUser = { id: mgrBId.toString(), name: 'Manager Beta', email: 'mgrb@test.com', role: 'MANAGER' };
    const salesAActor: AuthUser = { id: salesAId.toString(), name: 'Sales Vijay', email: 'salesa@test.com', role: 'SALES' };

    // 1. Admin New Leads across Today / Week / Month
    const adminToday = await service.listEnquiries({ newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'today', dateField: 'createdAt' }, adminActor);
    const adminWeek = await service.listEnquiries({ newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'week', dateField: 'createdAt' }, adminActor);
    const adminMonth = await service.listEnquiries({ newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'month', dateField: 'createdAt' }, adminActor);

    assert.equal(adminToday.pagination.total, 1, 'Admin Today New Leads includes todayLeadId even after 10 AM initial slot passed');
    assert.equal(adminWeek.pagination.total, 3, 'Admin Week New Leads includes todayLead + weekTlOwnLead + weekSalesALead');
    assert.equal(adminMonth.pagination.total, 4, 'Admin Month New Leads includes all 4 Dec unprocessed leads (excludes Nov & interacted)');
    console.log('[PASS] 1. Admin New Leads returns 1 / 3 / 4 across Today / Week / Month');

    // 2. Manager Alpha New Leads with includeSelf=true vs Manager Beta isolation
    const mgrAToday = await service.listEnquiries({ assignedOnly: true, unassigned: false, includeSelf: true, newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'today', dateField: 'createdAt' }, mgrAActor);
    const mgrAWeek = await service.listEnquiries({ assignedOnly: true, unassigned: false, includeSelf: true, newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'week', dateField: 'createdAt' }, mgrAActor);
    const mgrBWeek = await service.listEnquiries({ assignedOnly: true, unassigned: false, includeSelf: true, newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'week', dateField: 'createdAt' }, mgrBActor);
    const mgrBMonth = await service.listEnquiries({ assignedOnly: true, unassigned: false, includeSelf: true, newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'month', dateField: 'createdAt' }, mgrBActor);

    assert.equal(mgrAToday.pagination.total, 1, 'Manager Alpha Today includes own today lead');
    assert.equal(mgrAWeek.pagination.total, 3, 'Manager Alpha Week includes own + TL + Sales A leads');
    assert.equal(mgrBWeek.pagination.total, 0, 'Manager Beta Week sees 0 (no cross-team leak)');
    assert.equal(mgrBMonth.pagination.total, 1, 'Manager Beta Month includes Sales Monu Dec 2 lead');
    console.log('[PASS] 2. Manager hierarchy New Leads enforces strict team isolation + includes self & subtree');

    // 3. Team Leader New Leads: includeSelf=true vs LeadsPage Assigned tab without includeSelf
    const tlWeekWithSelf = await service.listEnquiries({ assignedOnly: true, unassigned: false, includeSelf: true, newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'week', dateField: 'createdAt' }, tlAActor);
    const tlWeekAssignedTabOnly = await service.listEnquiries({ assignedOnly: true, unassigned: false, newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'week', dateField: 'createdAt' }, tlAActor);

    assert.equal(tlWeekWithSelf.pagination.total, 2, 'TL Dashboard New Leads (includeSelf=true) includes TL own + Sales A');
    assert.equal(tlWeekAssignedTabOnly.pagination.total, 1, 'LeadsPage Assigned tab (without includeSelf) remains subordinate-only');
    console.log('[PASS] 3. TL includeSelf=true shows TL + team while preserving LeadsPage subordinate-only tab');

    // 4. Sales Agent New Leads + legacy no-period PENDING exclusion preserved
    const salesAWeek = await service.listEnquiries({ newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true, period: 'week', dateField: 'createdAt' }, salesAActor);
    assert.equal(salesAWeek.pagination.total, 1, 'Sales Agent Vijay Week New Leads includes only own unprocessed Dec 8 lead');
    const legacyNoPeriod = await service.listEnquiries({ newLeadsOnly: true, status: 'ACTIVE', excludeCompletedDeals: true }, mgrAActor);
    assert.equal(legacyNoPeriod.pagination.total, 1, 'Without period, today initial PENDING lead stays visible while old Dec/Nov overdue initial leads are excluded');
    assert.equal(legacyNoPeriod.enquiries[0]._id.toString(), todayLeadId.toString());
    console.log('[PASS] 4. Sales isolation, today-lead preservation without period, & old overdue exclusion preserved');

    // 5. Controller validates and forwards includeSelf=true + period
    const controller = new EnquiryController(service);
    let capturedStatus = 0;
    let capturedBody: any = null;
    const req = {
      user: tlAActor,
      query: {
        assignedOnly: 'true',
        unassigned: 'false',
        includeSelf: 'true',
        newLeadsOnly: 'true',
        status: 'ACTIVE',
        excludeCompletedDeals: 'true',
        period: 'week',
        dateField: 'createdAt',
      },
    } as unknown as Request;
    const res = {
      status(code: number) {
        capturedStatus = code;
        return res;
      },
      json(body: any) {
        capturedBody = body;
        return res;
      },
    } as unknown as Response;
    await controller.list(req, res);
    assert.equal(capturedStatus, 200);
    assert.equal(capturedBody?.data?.pagination?.total, 2, 'EnquiryController.list forwards includeSelf=true & period=week cleanly');
    console.log('[PASS] 5. EnquiryController.list forwards includeSelf & period accurately');

    // 6. Multi-task getFollowUpSchedule fix (stale Nov callback must not drop Dec Week Future or Dec Month Pending)
    const schedWeek = await service.getFollowUpSchedule(salesAActor, { classificationMode: 'manager_activity', period: 'week' });
    const schedMonth = await service.getFollowUpSchedule(salesAActor, { classificationMode: 'manager_activity', period: 'month' });
    assert.ok(
      (schedWeek.data?.future || []).some((i) => i.enquiryId === multiTaskLeadId.toString()),
      'Week Future includes multi-task lead Dec 12 Site Visit despite Nov 26 stale callback'
    );
    assert.ok(
      (schedMonth.data?.pending || []).some((i) => i.enquiryId === multiTaskLeadId.toString()),
      'Month Pending includes multi-task lead Dec 3 Meeting despite Nov 26 stale callback'
    );
    console.log('[PASS] 6. getFollowUpSchedule multi-task candidate period filter prevents stale task shadowing');
  } finally {
    global.Date = RealDate;
    (global.Date as any).now = origRealNow;
    invalidateUserDirectoryCache();
    Enquiry.find = origEnquiryFind;
    Enquiry.countDocuments = origEnquiryCount;
    Enquiry.distinct = origEnquiryDistinct;
    FollowUpTask.find = origTaskFind;
    EnquiryActivity.find = origActivityFind;
    User.find = origUserFind;
    if (origReadyStateDescriptor) {
      Object.defineProperty(mongoose.connection, 'readyState', origReadyStateDescriptor);
    }
  }
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
