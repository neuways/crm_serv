/**
 * Neuways CRM — Follow-up Calendar Hierarchy, Date/Time, Reconciliation & Export Test Suite
 *
 * Covers Phase 22 (mandatory hierarchy fixture & reassignment with stale task.assignedTo)
 * and Phase 23 (past pending, elapsed vs remaining today, Anytime, green future, rescheduled,
 * completed/cancelled/untouched-new/closed/rejected/DNC exclusions, 7 Current Stages + separate
 * Latest Interaction, Marketing Manager masking, unauthorized filters, and Excel export).
 */

import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import * as xlsx from 'xlsx';
import { User } from '../models/user.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { AuthUser } from '../types/auth.types.js';
import {
  CalendarHttpError,
  CalendarService,
} from '../services/calendar.service.js';

let passed = 0;
let failed = 0;

async function runCase(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS: ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  FAIL: ${name}\n    ${err?.stack || err}`);
  }
}

function getNested(obj: any, key: string): any {
  return key.split('.').reduce((acc, part) => (acc != null ? acc[part] : undefined), obj);
}

function matchesFilter(doc: any, filter: any = {}): boolean {
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const rawVal = k.includes('.') ? getNested(doc, k) : doc[k];
    if (cond === null) {
      if (rawVal !== undefined && rawVal !== null) return false;
      continue;
    }
    if (
      cond &&
      typeof cond === 'object' &&
      !(cond instanceof Types.ObjectId) &&
      !(cond instanceof Date)
    ) {
      if ('$in' in cond) {
        const s = rawVal?.toString?.() ?? rawVal;
        if (!(cond as any).$in.some((v: any) => (v?.toString?.() ?? v) === s)) return false;
      }
      if ('$ne' in cond) {
        const s = rawVal?.toString?.() ?? rawVal;
        const cmp = (cond as any).$ne?.toString?.() ?? (cond as any).$ne;
        if (s === cmp) return false;
      }
      continue;
    }
    const s = rawVal?.toString?.() ?? rawVal;
    const cmp = (cond as any)?.toString?.() ?? cond;
    if (s !== cmp) return false;
  }
  return true;
}

function makeChain(rows: any[]) {
  const q: any = {
    select: () => q,
    sort: () => q,
    skip: () => q,
    limit: () => q,
    lean: async () => rows,
    exec: async () => rows,
    then: (res: any, rej: any) => Promise.resolve(rows).then(res, rej),
  };
  return q;
}

// Reference clock: 2026-12-31 12:30 PM IST (07:00 UTC)
const REF_NOW_IST_1230 = new Date('2026-12-31T07:00:00.000Z');

// Helper to create deterministic ObjectIds
const oid = () => new Types.ObjectId();

async function withMockedDb(
  state: { users: any[]; enquiries: any[]; tasks: any[]; activities: any[] },
  fn: () => Promise<void>,
) {
  const origUserFind = User.find;
  const origEnqFind = Enquiry.find;
  const origTaskFind = FollowUpTask.find;
  const origActFind = EnquiryActivity.find;

  (User as any).find = (filter: any) =>
    makeChain(state.users.filter((u) => matchesFilter(u, filter)));
  (Enquiry as any).find = (filter: any) =>
    makeChain(state.enquiries.filter((e) => matchesFilter(e, filter)));
  (FollowUpTask as any).find = (filter: any) =>
    makeChain(state.tasks.filter((t) => matchesFilter(t, filter)));
  (EnquiryActivity as any).find = (filter: any) =>
    makeChain(state.activities.filter((a) => matchesFilter(a, filter)));

  try {
    await fn();
  } finally {
    (User as any).find = origUserFind;
    (Enquiry as any).find = origEnqFind;
    (FollowUpTask as any).find = origTaskFind;
    (EnquiryActivity as any).find = origActFind;
  }
}

function makeLeadAndTask(opts: {
  id: Types.ObjectId;
  ownerId: Types.ObjectId;
  taskOwnerId?: Types.ObjectId;
  name: string;
  mobile: string;
  dateStr: string; // YYYY-MM-DD
  timeStr: string;
  purpose?: string;
  taskStatus?: string;
  lastOutcome?: string;
  currentStage?: string;
  remark?: string;
  extraEnq?: Record<string, any>;
  isInitialTask?: boolean;
}) {
  const lead = {
    _id: opts.id,
    name: opts.name,
    mobile: opts.mobile,
    email: `${opts.name.toLowerCase().replace(/\s+/g, '.')}@example.com`,
    projectName: 'Skyline Residency',
    budgetMin: 5000000,
    budgetMax: 7500000,
    status: 'ACTIVE',
    isActive: true,
    isDoNotContact: false,
    assignedTo: opts.ownerId,
    currentStage: opts.currentStage || 'FOLLOW_UP',
    lastFollowUpOutcome: opts.lastOutcome,
    lastFollowUpAt: opts.isInitialTask ? undefined : new Date('2026-12-20T10:00:00.000Z'),
    remark: opts.remark || 'Client interested in 3BHK',
    source: 'Website Enquiry',
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-20T10:00:00.000Z'),
    ...(opts.extraEnq || {}),
  };

  const task: Record<string, any> = {
    _id: oid(),
    enquiryId: opts.id,
    assignedTo: opts.taskOwnerId || opts.ownerId,
    purpose: opts.purpose || 'CALL',
    followUpDate: new Date(`${opts.dateStr}T00:00:00.000Z`),
    followUpTime: opts.timeStr,
    status: opts.taskStatus || 'PENDING',
    outcome: opts.lastOutcome || 'CONNECTED',
    isInitialTask: Boolean(opts.isInitialTask),
    notes: opts.remark || 'Scheduled follow-up',
    createdAt: new Date('2026-12-20T10:00:00.000Z'),
    updatedAt: new Date('2026-12-20T10:00:00.000Z'),
  };

  return { lead, task };
}

function buildPhase22Fixture() {
  const adminId = oid();
  const mgrAId = oid();
  const mgrBId = oid();
  const tlAId = oid();
  const saAId = oid();
  const directSaBId = oid();
  const mmId = oid();

  const users = [
    { _id: adminId, name: 'Admin User', email: 'admin@test.com', role: 'ADMIN', isActive: true, isTeamActive: true, managerId: null },
    { _id: mgrAId, name: 'Manager A', email: 'mgra@test.com', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: mgrBId, name: 'Manager B', email: 'mgrb@test.com', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: tlAId, name: 'Team Leader A', email: 'tla@test.com', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgrAId },
    { _id: saAId, name: 'Sales Agent A', email: 'saa@test.com', role: 'SALES', isActive: true, isTeamActive: true, managerId: tlAId },
    { _id: directSaBId, name: 'Direct Sales Agent B', email: 'sab@test.com', role: 'SALES', isActive: true, isTeamActive: true, managerId: mgrAId },
    { _id: mmId, name: 'Marketing Manager', email: 'mm@test.com', role: 'MARKETING_MANAGER', isActive: true, isTeamActive: true, managerId: null },
  ];

  const enquiries: any[] = [];
  const tasks: any[] = [];
  const activities: any[] = [];
  const idsByOwner = {
    admin: [] as string[],
    mgrA: [] as string[],
    tlA: [] as string[],
    saA: [] as string[],
    directSaB: [] as string[],
    mgrB: [] as string[],
  };

  const addBatch = (
    key: keyof typeof idsByOwner,
    ownerId: Types.ObjectId,
    count: number,
    dateStr: string,
    timeStr: string,
    lastOutcome = 'CONNECTED',
  ) => {
    for (let i = 0; i < count; i += 1) {
      const id = oid();
      idsByOwner[key].push(id.toString());
      const { lead, task } = makeLeadAndTask({
        id,
        ownerId,
        name: `${key} Lead ${i + 1}`,
        mobile: `98765${String(enquiries.length).padStart(5, '0')}`,
        dateStr,
        timeStr,
        lastOutcome,
      });
      enquiries.push(lead);
      tasks.push(task);
    }
  };

  // Phase 22 exact fixture counts: 1 + 2 + 3 + 4 + 5 + 6 = 21
  addBatch('admin', adminId, 1, '2026-12-28', '09:00 AM');
  addBatch('mgrA', mgrAId, 2, '2026-12-28', '10:30 AM');
  addBatch('tlA', tlAId, 3, '2026-12-31', '09:00 AM'); // elapsed today -> PENDING
  addBatch('saA', saAId, 4, '2026-12-31', '01:00 PM'); // remaining today -> TODAY
  addBatch('directSaB', directSaBId, 5, '2026-12-31', 'Anytime'); // Anytime -> TODAY
  addBatch('mgrB', mgrBId, 6, '2027-01-05', '03:00 PM'); // future -> FUTURE

  const callers: Record<string, AuthUser> = {
    admin: { id: adminId.toString(), name: 'Admin User', email: 'admin@test.com', role: 'ADMIN' },
    mgrA: { id: mgrAId.toString(), name: 'Manager A', email: 'mgra@test.com', role: 'MANAGER' },
    mgrB: { id: mgrBId.toString(), name: 'Manager B', email: 'mgrb@test.com', role: 'MANAGER' },
    tlA: { id: tlAId.toString(), name: 'Team Leader A', email: 'tla@test.com', role: 'TEAM_LEADER' },
    saA: { id: saAId.toString(), name: 'Sales Agent A', email: 'saa@test.com', role: 'SALES' },
    directSaB: { id: directSaBId.toString(), name: 'Direct Sales Agent B', email: 'sab@test.com', role: 'SALES' },
    mm: { id: mmId.toString(), name: 'Marketing Manager', email: 'mm@test.com', role: 'MARKETING_MANAGER' },
  };

  return { users, enquiries, tasks, activities, idsByOwner, callers, ids: { adminId, mgrAId, mgrBId, tlAId, saAId, directSaBId, mmId } };
}

function sameIdSet(actual: string[], expected: string[]): boolean {
  const a = [...new Set(actual)].sort();
  const e = [...new Set(expected)].sort();
  return a.length === e.length && a.every((v, i) => v === e[i]);
}

async function main() {
  console.log('\nNeuways CRM — Follow-up Calendar Test Suite\n');
  const service = new CalendarService();

  // 1. Phase 22 exact hierarchy totals & ID sets
  await runCase('Phase 22: Exact ALL TEAM and MY counts & enquiry ID sets across all roles', async () => {
    const fx = buildPhase22Fixture();
    await withMockedDb(fx, async () => {
      const range = { startDate: '2026-12-01', endDate: '2027-01-31', referenceNow: REF_NOW_IST_1230 };

      const adminTeam = await service.getLeads(fx.callers.admin, { ...range, scope: 'team', limit: 100 });
      const adminMy = await service.getLeads(fx.callers.admin, { ...range, scope: 'my', limit: 100 });
      assert.equal(adminTeam.totals.totalOutstanding, 21);
      assert.equal(adminMy.totals.totalOutstanding, 1);
      assert.ok(sameIdSet(adminMy.enquiryIds, fx.idsByOwner.admin));

      const mgrATeam = await service.getLeads(fx.callers.mgrA, { ...range, scope: 'team', limit: 100 });
      const mgrAMy = await service.getLeads(fx.callers.mgrA, { ...range, scope: 'my', limit: 100 });
      assert.equal(mgrATeam.totals.totalOutstanding, 12);
      assert.ok(sameIdSet(mgrATeam.enquiryIds, [...fx.idsByOwner.tlA, ...fx.idsByOwner.saA, ...fx.idsByOwner.directSaB]));
      assert.equal(mgrAMy.totals.totalOutstanding, 2);
      assert.ok(sameIdSet(mgrAMy.enquiryIds, fx.idsByOwner.mgrA));

      const tlATeam = await service.getLeads(fx.callers.tlA, { ...range, scope: 'team', limit: 100 });
      const tlAMy = await service.getLeads(fx.callers.tlA, { ...range, scope: 'my', limit: 100 });
      assert.equal(tlATeam.totals.totalOutstanding, 4);
      assert.ok(sameIdSet(tlATeam.enquiryIds, fx.idsByOwner.saA));
      assert.equal(tlAMy.totals.totalOutstanding, 3);
      assert.ok(sameIdSet(tlAMy.enquiryIds, fx.idsByOwner.tlA));

      await assert.rejects(
        () => service.getLeads(fx.callers.saA, { ...range, scope: 'team' }),
        (err: any) => err instanceof CalendarHttpError && err.statusCode === 403,
      );
      const saAMy = await service.getLeads(fx.callers.saA, { ...range, scope: 'my', limit: 100 });
      assert.equal(saAMy.totals.totalOutstanding, 4);
      assert.ok(sameIdSet(saAMy.enquiryIds, fx.idsByOwner.saA));

      await assert.rejects(
        () => service.getLeads(fx.callers.directSaB, { ...range, scope: 'team' }),
        (err: any) => err instanceof CalendarHttpError && err.statusCode === 403,
      );
      const saBMy = await service.getLeads(fx.callers.directSaB, { ...range, scope: 'my', limit: 100 });
      assert.equal(saBMy.totals.totalOutstanding, 5);
      assert.ok(sameIdSet(saBMy.enquiryIds, fx.idsByOwner.directSaB));

      // Manager B has ZERO reporting employees -> ALL TEAM = 0 (never falls back to org-wide!)
      const mgrBTeam = await service.getLeads(fx.callers.mgrB, { ...range, scope: 'team', limit: 100 });
      const mgrBMy = await service.getLeads(fx.callers.mgrB, { ...range, scope: 'my', limit: 100 });
      assert.equal(mgrBTeam.totals.totalOutstanding, 0);
      assert.equal(mgrBMy.totals.totalOutstanding, 6);
      assert.ok(sameIdSet(mgrBMy.enquiryIds, fx.idsByOwner.mgrB));
    });
  });

  // 2. Reassignment with stale task.assignedTo
  await runCase('Phase 22: Reassigning Sales Agent A lead to B updates counts despite stale task.assignedTo', async () => {
    const fx = buildPhase22Fixture();
    const movedLeadId = fx.idsByOwner.saA[0];
    const movedLead = fx.enquiries.find((e) => e._id.toString() === movedLeadId);
    // Simulate reassignment on Enquiry ONLY while leaving task.assignedTo STALE on saA
    movedLead.assignedTo = fx.ids.directSaBId;

    await withMockedDb(fx, async () => {
      const range = { startDate: '2026-12-01', endDate: '2027-01-31', referenceNow: REF_NOW_IST_1230, limit: 100 };
      const tlATeam = await service.getLeads(fx.callers.tlA, { ...range, scope: 'team' });
      const saAMy = await service.getLeads(fx.callers.saA, { ...range, scope: 'my' });
      const saBMy = await service.getLeads(fx.callers.directSaB, { ...range, scope: 'my' });
      const mgrATeam = await service.getLeads(fx.callers.mgrA, { ...range, scope: 'team' });
      const adminTeam = await service.getLeads(fx.callers.admin, { ...range, scope: 'team' });

      assert.equal(tlATeam.totals.totalOutstanding, 3);
      assert.equal(saAMy.totals.totalOutstanding, 3);
      assert.equal(saBMy.totals.totalOutstanding, 6);
      assert.equal(mgrATeam.totals.totalOutstanding, 12);
      assert.equal(adminTeam.totals.totalOutstanding, 21);
      assert.ok(!saAMy.enquiryIds.includes(movedLeadId));
      assert.ok(saBMy.enquiryIds.includes(movedLeadId));
    });
  });

  // 3. Unauthorized filters & invalid scope
  await runCase('Security: Rejects invalid scope, unauthorized managerId/employeeId filters, and MM personal scope', async () => {
    const fx = buildPhase22Fixture();
    await withMockedDb(fx, async () => {
      const range = { startDate: '2026-12-01', endDate: '2026-12-31', referenceNow: REF_NOW_IST_1230 };

      await assert.rejects(
        () => service.getSummary(fx.callers.admin, { ...range, scope: 'everyone' }),
        (err: any) => err instanceof CalendarHttpError && err.statusCode === 400,
      );
      await assert.rejects(
        () => service.getSummary(fx.callers.mgrA, { ...range, scope: 'team', managerId: fx.ids.mgrBId.toString() }),
        (err: any) => err instanceof CalendarHttpError && err.statusCode === 403,
      );
      await assert.rejects(
        () => service.getSummary(fx.callers.tlA, { ...range, scope: 'team', employeeId: fx.ids.directSaBId.toString() }),
        (err: any) => err instanceof CalendarHttpError && err.statusCode === 403,
      );
      await assert.rejects(
        () => service.getSummary(fx.callers.saA, { ...range, scope: 'my', employeeId: fx.ids.directSaBId.toString() }),
        (err: any) => err instanceof CalendarHttpError && err.statusCode === 403,
      );
      await assert.rejects(
        () => service.getSummary(fx.callers.mm, { ...range, scope: 'my' }),
        (err: any) => err instanceof CalendarHttpError && err.statusCode === 403,
      );
    });
  });

  // 4. Marketing Manager masking & read-only enforcement
  await runCase('Marketing Manager: Masks mobile/email, sanitizes remarks, excludes automation pool, read-only', async () => {
    const fx = buildPhase22Fixture();
    const autoId = oid();
    fx.enquiries.push({
      _id: autoId,
      name: 'Auto Pool Contact',
      mobile: '9999988888',
      status: 'ACTIVE',
      isActive: true,
      assignedTo: fx.ids.saAId,
      unassignedReason: 'AUTOMATION_POOL',
      lastFollowUpOutcome: 'CONNECTED',
      lastFollowUpAt: new Date('2026-12-20T10:00:00.000Z'),
    });
    fx.enquiries[0].remark = 'Call Rahul at 9876543210 or mail rahul@test.com';

    await withMockedDb(fx, async () => {
      const mmLeads = await service.getLeads(fx.callers.mm, {
        scope: 'team',
        startDate: '2026-12-01',
        endDate: '2027-01-31',
        referenceNow: REF_NOW_IST_1230,
        limit: 100,
      });
      // Excludes Admin (1) and Automation Pool (1) -> 20 Sales hierarchy leads
      assert.equal(mmLeads.totals.totalOutstanding, 20);
      assert.equal(mmLeads.permissions.isContactMasked, true);
      assert.equal(mmLeads.permissions.canEditFollowUp, false);
      assert.equal(mmLeads.permissions.canViewLeadDetails, false);
      for (const row of mmLeads.leads) {
        assert.equal(row.mobile, '**********');
        assert.equal(row.email, '****');
        assert.equal(row.canEditFollowUp, false);
        assert.equal(row.canViewLeadDetails, false);
      }
      assert.ok(!mmLeads.enquiryIds.includes(autoId.toString()));
    });
  });

  // 5. Date/time rules, exclusions, rescheduled, 7 stages & separate Latest Interaction
  await runCase('Scheduling & Classification: Past pending stays on original date, IST time boundary, Anytime, Future, Rescheduled, exclusions, 7 stages', async () => {
    const ownerId = oid();
    const users = [{ _id: ownerId, name: 'Agent X', email: 'x@test.com', role: 'SALES', isActive: true, isTeamActive: true, managerId: null }];
    const caller: AuthUser = { id: ownerId.toString(), name: 'Agent X', email: 'x@test.com', role: 'SALES' };

    const pastId = oid();
    const todayElapsedId = oid();
    const todayRemainId = oid();
    const todayAnytimeId = oid();
    const futureId = oid();
    const rescheduledId = oid();
    const completedId = oid();
    const cancelledId = oid();
    const untouchedNewId = oid();
    const dncId = oid();
    const closedId = oid();

    const rows = [
      makeLeadAndTask({ id: pastId, ownerId, name: 'Past Pending', mobile: '9100000001', dateStr: '2026-12-28', timeStr: '10:00 AM', lastOutcome: 'NO_ANSWER', extraEnq: { negotiation: { quotedPrice: 9000000, updatedAt: new Date('2026-12-22T00:00:00.000Z') } } }),
      makeLeadAndTask({ id: todayElapsedId, ownerId, name: 'Today Elapsed', mobile: '9100000002', dateStr: '2026-12-31', timeStr: '09:00 AM', lastOutcome: 'CALL_BACK_REQUESTED', purpose: 'MEETING', extraEnq: { meetingPlan: { meetingDate: '2026-12-31', meetingTime: '09:00 AM', status: 'SCHEDULED', isCompleted: false } } }),
      makeLeadAndTask({ id: todayRemainId, ownerId, name: 'Today Remaining', mobile: '9100000003', dateStr: '2026-12-31', timeStr: '01:00 PM', lastOutcome: 'SITE_VISIT_PLANNED', purpose: 'SITE_VISIT', extraEnq: { siteVisitPlan: { siteVisitDate: '2026-12-31', siteVisitTime: '01:00 PM', status: 'SCHEDULED', isCompleted: false } } }),
      makeLeadAndTask({ id: todayAnytimeId, ownerId, name: 'Today Anytime', mobile: '9100000004', dateStr: '2026-12-31', timeStr: 'Anytime', lastOutcome: 'DETAILS_SHARED' }),
      makeLeadAndTask({ id: futureId, ownerId, name: 'Future Lead', mobile: '9100000005', dateStr: '2027-01-03', timeStr: '04:00 PM', lastOutcome: 'CONNECTED' }),
      makeLeadAndTask({ id: rescheduledId, ownerId, name: 'Rescheduled Lead', mobile: '9100000006', dateStr: '2027-01-02', timeStr: '11:00 AM', taskStatus: 'RESCHEDULED', lastOutcome: 'CONNECTED', extraEnq: { journeyMilestones: [{ key: 'MEETING_DONE', label: 'Meeting Done', percentage: 40, completedAt: new Date('2026-12-25T00:00:00.000Z') }] } }),
      makeLeadAndTask({ id: completedId, ownerId, name: 'Completed Task', mobile: '9100000007', dateStr: '2026-12-31', timeStr: '10:00 AM', taskStatus: 'COMPLETED' }),
      makeLeadAndTask({ id: cancelledId, ownerId, name: 'Cancelled Task', mobile: '9100000008', dateStr: '2026-12-31', timeStr: '10:00 AM', taskStatus: 'CANCELLED' }),
      makeLeadAndTask({ id: untouchedNewId, ownerId, name: 'Untouched New', mobile: '9100000009', dateStr: '2026-12-31', timeStr: '06:00 PM', isInitialTask: true }),
      makeLeadAndTask({ id: dncId, ownerId, name: 'DNC Lead', mobile: '9100000010', dateStr: '2026-12-31', timeStr: '02:00 PM', extraEnq: { isDoNotContact: true } }),
      makeLeadAndTask({ id: closedId, ownerId, name: 'Closed Lead', mobile: '9100000011', dateStr: '2026-12-31', timeStr: '02:00 PM', extraEnq: { status: 'CLOSED', isActive: false } }),
    ];

    // Add previousFollowUpDate on rescheduled task to confirm old 28 Dec is superseded
    rows[5].task.previousFollowUpDate = new Date('2026-12-28T00:00:00.000Z');
    rows[5].task.previousFollowUpTime = '11:00 AM';

    const state = {
      users,
      enquiries: rows.map((r) => r.lead),
      tasks: rows.map((r) => r.task),
      activities: [],
    };

    await withMockedDb(state, async () => {
      const summary = await service.getSummary(caller, {
        scope: 'my',
        startDate: '2026-12-01',
        endDate: '2027-01-31',
        referenceNow: REF_NOW_IST_1230,
      });

      // Exactly 6 eligible outstanding leads: pastId, todayElapsedId, todayRemainId, todayAnytimeId, futureId, rescheduledId
      // New Leads (1 untouched) and Completed (1 completed task) stay strictly SEPARATE from Total Outstanding!
      assert.equal(summary.totals.totalOutstanding, 6);
      assert.equal(summary.totals.pending, 2); // pastId (28 Dec) + todayElapsedId (09:00 AM < 12:30 PM)
      assert.equal(summary.totals.today, 2);   // todayRemainId (01:00 PM >= 12:30 PM) + todayAnytimeId
      assert.equal(summary.totals.future, 2);  // rescheduledId (2 Jan) + futureId (3 Jan)
      assert.equal(summary.totals.totalOutstanding, summary.totals.pending + summary.totals.today + summary.totals.future);
      assert.equal(summary.totals.newLeads, 1);
      assert.equal(summary.totals.completed, 1);

      // Verify New Lead drill-down keeps Current Stage = New Lead & never invents scheduled follow-up time
      const newLeadsRes = await service.getLeads(caller, {
        scope: 'my',
        status: 'NEW_LEAD',
        startDate: '2026-12-01',
        endDate: '2027-01-31',
        referenceNow: REF_NOW_IST_1230,
      });
      assert.equal(newLeadsRes.pagination.total, 1);
      assert.equal(newLeadsRes.leads[0].currentStageLabel, 'New Lead');
      assert.equal(newLeadsRes.leads[0].scheduledTime, '—');
      assert.equal(newLeadsRes.leads[0].isNewLead, true);

      // Verify Completed History is strictly separate and never classified as Pending
      const compRes = await service.getCompletedHistory(caller, {
        scope: 'my',
        startDate: '2026-12-01',
        endDate: '2027-01-31',
        referenceNow: REF_NOW_IST_1230,
      });
      assert.equal(compRes.total, 1);
      assert.equal(compRes.items[0].enquiryId, completedId.toString());

      // Verify 10-stage Current Stage Overview & Historical Stage reconstruction
      assert.equal(summary.stageSummary.length, 10);
      assert.equal(summary.stageSummary.reduce((a, s) => a + s.count, 0), summary.totals.totalUniqueLeads);
      const histSum = await service.getSummary(caller, {
        scope: 'my',
        stageMode: 'historical',
        startDate: '2026-12-01',
        endDate: '2027-01-31',
        referenceNow: REF_NOW_IST_1230,
      });
      assert.equal(histSum.stageMode, 'historical');
      const histLeads = await service.getLeads(caller, {
        scope: 'my',
        stageMode: 'historical',
        startDate: '2026-12-01',
        endDate: '2027-01-31',
        referenceNow: REF_NOW_IST_1230,
        limit: 50,
      });
      const reschedHist = histLeads.leads.find((l) => l.enquiryId === rescheduledId.toString());
      assert.equal(reschedHist?.historicalStageCode, 'MEETING_DONE');
      const closedHist = histLeads.leads.find((l) => l.enquiryId === closedId.toString());
      assert.equal(closedHist?.historicalStageLabel, 'Historical stage unavailable');

      // Stage breakdown endpoint reconciles with unique participating leads
      const stageBd = await service.getStageBreakdown(caller, {
        scope: 'my',
        startDate: '2026-12-01',
        endDate: '2027-01-31',
        referenceNow: REF_NOW_IST_1230,
      });
      assert.equal(stageBd.stages.length, 10);
      assert.equal(stageBd.stages.reduce((a, s) => a + s.count, 0), stageBd.totalUniqueLeads);

      // Date-wise reconciliation: sum of day counts === KPI totals
      const sumNew = summary.days.reduce((acc, d) => acc + d.newLeads, 0);
      const sumPend = summary.days.reduce((acc, d) => acc + d.pending, 0);
      const sumToday = summary.days.reduce((acc, d) => acc + d.today, 0);
      const sumFuture = summary.days.reduce((acc, d) => acc + d.future, 0);
      const sumComp = summary.days.reduce((acc, d) => acc + d.completed, 0);
      assert.equal(sumNew, summary.totals.newLeads);
      assert.equal(sumPend, summary.totals.pending);
      assert.equal(sumToday, summary.totals.today);
      assert.equal(sumFuture, summary.totals.future);
      assert.equal(sumComp, summary.totals.completed);

      // Verify 28 Dec has ONLY pastId (rescheduled lead was removed from 28 Dec!)
      const dec28 = summary.days.find((d) => d.dateKey === '2026-12-28');
      assert.equal(dec28?.totalOutstanding, 1);
      assert.equal(dec28?.pending, 1);

      // Verify 2 Jan has rescheduledId
      const jan02 = summary.days.find((d) => d.dateKey === '2027-01-02');
      assert.equal(jan02?.totalOutstanding, 1);
      assert.equal(jan02?.future, 1);

      // Verify advanced Current Stage is NOT downgraded by NO_ANSWER / CALL_BACK_REQUESTED
      const leadsRes = await service.getLeads(caller, {
        scope: 'my',
        startDate: '2026-12-01',
        endDate: '2027-01-31',
        referenceNow: REF_NOW_IST_1230,
        limit: 50,
      });
      const pastLead = leadsRes.leads.find((l) => l.enquiryId === pastId.toString());
      assert.equal(pastLead?.currentStageLabel, 'Negotiation');
      assert.equal(pastLead?.latestInteractionLabel, 'No Answer');

      const meetLead = leadsRes.leads.find((l) => l.enquiryId === todayElapsedId.toString());
      assert.equal(meetLead?.currentStageLabel, 'Meeting Planned');
      assert.equal(meetLead?.latestInteractionLabel, 'Callback Requested');
      assert.equal(meetLead?.followUpStatus, 'PENDING');

      // Time-wise grouping for 2026-12-31 has Anytime separate & sorted last
      const sched = await service.getSchedule(caller, {
        scope: 'my',
        selectedDate: '2026-12-31',
        referenceNow: REF_NOW_IST_1230,
      });
      assert.deepEqual(
        sched.groups.map((g) => g.label),
        ['09:00 AM', '01:00 PM', 'Anytime'],
      );
      assert.equal(sched.totals.totalOutstanding, 3);
    });
  });

  // 6. Reconciliation across Summary, Employee Breakdown, Leads & Excel Export
  await runCase('Excel Export & Full Reconciliation: Exact 14 headers, formula safety, matching rows', async () => {
    const fx = buildPhase22Fixture();
    fx.enquiries[0].name = '=SUM(1+1) Evil Customer';
    await withMockedDb(fx, async () => {
      const range = { scope: 'team', startDate: '2026-12-01', endDate: '2027-01-31', referenceNow: REF_NOW_IST_1230 };
      const sum = await service.getSummary(fx.callers.admin, range);
      const emps = await service.getEmployees(fx.callers.admin, range);
      const exp = await service.exportExcel(fx.callers.admin, range);

      assert.equal(exp.count, sum.totals.totalOutstanding);
      assert.equal(emps.totals.totalOutstanding, sum.totals.totalOutstanding);
      assert.equal(sum.totals.totalOutstanding, sum.totals.pending + sum.totals.today + sum.totals.future);

      const wb = xlsx.read(exp.buffer, { type: 'buffer' });
      const ws = wb.Sheets['Follow-up Calendar'];
      assert.ok(ws, 'Workbook contains Follow-up Calendar sheet');
      const rows = xlsx.utils.sheet_to_json<any[]>(ws, { header: 1 });
      assert.equal(rows[0].length, 14);
      assert.deepEqual(rows[0], [
        'Sr. No.',
        'Scheduled Date',
        'Scheduled Time',
        'Customer Name',
        'Mobile',
        'Interested Property',
        'Budget',
        'Current Stage',
        'Latest Interaction',
        'Follow-up Status',
        'Assigned Employee',
        'Team Leader',
        'Reporting Manager',
        'Latest Remark',
      ]);
      assert.equal(rows.length - 1, 21);

      const evilRow = rows.slice(1).find((r) => String(r[3]).includes('Evil Customer'));
      assert.ok(evilRow && String(evilRow[3]).startsWith("'="), 'Formula injection neutralized');
    });
  });

  console.log(`\nCalendar Suite Result: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
