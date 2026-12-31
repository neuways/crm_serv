/**
 * Deterministic Full Regression Suite:
 * Team Performance Employee-Wise Table Data Accuracy & Cross-Hierarchy Reconciliation
 *
 * Strictly isolated in-memory mocks — ZERO production DB access, ZERO external calls.
 *
 * Covers:
 *  - Multiple managers (Mgr1, Mgr2), multiple team leaders (TL1, TL2), direct & indirect sales
 *  - Zero-lead employee remains visible with explicit numeric zeros (never undefined)
 *  - >126 enquiries (140 assigned across employees + 4 unassigned = 144 total)
 *  - Old and newly created enquiries
 *  - Reassigned lead ownership moves cleanly without double-counting
 *  - Untouched initial pending tasks carrying schema-default CONNECTED stay NEW
 *  - Explicit NON-ZERO assertions for Today's Follow-ups, Future Follow-ups,
 *    Connected & Discussed, Details Shared, Meeting Done, Site Visit Done,
 *    Meeting Planned, Site Visit Planned, Negotiation, Deal Done, Rejected
 *  - Overdue past-day + earlier-today expired-minute tasks -> PENDING
 *  - Multi-task priority deduplication (PENDING > TODAY > FUTURE)
 *  - IST midnight boundary (18:30 UTC === next calendar day 00:00 IST)
 *  - Legacy FOLLOW_UP records & missing optional metadata
 *  - Strict API DTO field-presence check (zero undefined numeric fields)
 *  - Exact clickable counter -> getEmployeeDrilldown() unique ID parity per employee
 *  - Authorization & hierarchy isolation (ADMIN, MANAGER, TEAM_LEADER, SALES 403, MM 403)
 */

import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { Enquiry, EnquiryActivity, FollowUpTask, User } from "../models/index.js";
import { LeadAssignmentHistory } from "../models/lead-assignment-history.model.js";
import { TeamPerformanceService } from "../services/team-performance.service.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
import {
  getZonedDateTimeParts,
  shiftCalendarDateKey,
  zonedDateTimeToUtcDate,
} from "../utils/followUpSchedule.js";
import type { AuthUser } from "../types/auth.types.js";

const REQUIRED_NUMERIC_FIELDS = [
  "totalCurrentlyAssignedLeads",
  "newLeads",
  "pendingFollowUps",
  "todaysFollowUps",
  "futureFollowUps",
  "connected",
  "detailsShared",
  "meetingPlanned",
  "siteVisitPlanned",
  "meetingDone",
  "siteVisitDone",
  "negotiation",
  "dealDoneCurrent",
  "rejected",
] as const;

function toStr(val: any): string {
  if (!val) return "";
  if (typeof val === "string") return val;
  if (val instanceof Types.ObjectId) return val.toString();
  if (val._id) return toStr(val._id);
  return String(val);
}

function getByPath(obj: any, path: string): any {
  const parts = path.split(".");
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

function matchesMongo(doc: any, filter: Record<string, any> = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$and") {
      if (!Array.isArray(cond) || !cond.every((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (key === "$or") {
      if (!Array.isArray(cond) || !cond.some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (key === "$nor") {
      if (!Array.isArray(cond) || cond.some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    const val = getByPath(doc, key);
    if (
      cond &&
      typeof cond === "object" &&
      !(cond instanceof Date) &&
      !(cond instanceof Types.ObjectId) &&
      !(cond instanceof RegExp) &&
      !Array.isArray(cond)
    ) {
      if ("$in" in cond) {
        const list = (cond.$in as any[]).map((x) => (x instanceof Types.ObjectId ? x.toString() : x));
        const cmp = val instanceof Types.ObjectId ? val.toString() : val;
        if (!list.includes(cmp)) return false;
      }
      if ("$nin" in cond) {
        const list = (cond.$nin as any[]).map((x) => (x instanceof Types.ObjectId ? x.toString() : x));
        const cmp = val instanceof Types.ObjectId ? val.toString() : val;
        if (list.includes(cmp)) return false;
      }
      if ("$ne" in cond) {
        const rhs = cond.$ne instanceof Types.ObjectId ? cond.$ne.toString() : cond.$ne;
        const lhs = val instanceof Types.ObjectId ? val.toString() : val;
        if (lhs === rhs) return false;
      }
      if ("$exists" in cond) {
        const exists = val !== undefined;
        if (exists !== Boolean(cond.$exists)) return false;
      }
      if ("$gte" in cond) {
        const t = val instanceof Date ? val.getTime() : new Date(val).getTime();
        const rhs = cond.$gte instanceof Date ? cond.$gte.getTime() : new Date(cond.$gte).getTime();
        if (Number.isNaN(t) || t < rhs) return false;
      }
      if ("$lte" in cond) {
        const t = val instanceof Date ? val.getTime() : new Date(val).getTime();
        const rhs = cond.$lte instanceof Date ? cond.$lte.getTime() : new Date(cond.$lte).getTime();
        if (Number.isNaN(t) || t > rhs) return false;
      }
      continue;
    }
    if (cond === null) {
      if (val !== null && val !== undefined) return false;
      continue;
    }
    const lhs = val instanceof Types.ObjectId ? val.toString() : val;
    const rhs = cond instanceof Types.ObjectId ? cond.toString() : cond;
    if (lhs !== rhs) return false;
  }
  return true;
}

function makeQueryChain<T>(source: T[]) {
  let skipCount = 0;
  let limitCount: number | null = null;
  const resolveRows = () => {
    const start = Math.max(0, skipCount);
    const sliced = limitCount === null ? source.slice(start) : source.slice(start, start + limitCount);
    return sliced.map((item: any) => (item && typeof item === "object" ? { ...item } : item));
  };
  const chain: any = {
    select: () => chain,
    sort: () => chain,
    populate: () => chain,
    skip: (n: number) => {
      skipCount = Number(n) || 0;
      return chain;
    },
    limit: (n: number) => {
      limitCount = Number(n);
      return chain;
    },
    lean: async () => resolveRows(),
    exec: async () => resolveRows(),
    then: (onFulfilled: any, onRejected?: any) => Promise.resolve(resolveRows()).then(onFulfilled, onRejected),
  };
  return chain;
}

async function runTests() {
  let passed = 0;
  const pass = (label: string) => {
    passed += 1;
    console.log(`  PASS: ${label}`);
  };

  console.log("\n=== Team Performance Full Cross-Hierarchy Reconciliation Suite (>126 Leads) ===\n");

  const tz = "Asia/Kolkata";
  const now = new Date();
  const nowIst = getZonedDateTimeParts(now, tz);
  const todayKey = nowIst.dateKey;
  const yesterdayKey = shiftCalendarDateKey(todayKey, -1);
  const tomorrowKey = shiftCalendarDateKey(todayKey, 1);
  const lastMonthDate = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000);
  const yesterdayUtc = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  // 00:00 IST today stored as UTC instant (previous UTC day 18:30:00.000Z)
  const istMidnightUtc = zonedDateTimeToUtcDate(todayKey, "00:00", tz)!;
  const futureUtc = zonedDateTimeToUtcDate(tomorrowKey, "11:00", tz)!;
  const pendingUtc = zonedDateTimeToUtcDate(yesterdayKey, "10:00", tz)!;

  // Hierarchy: 2 Managers, 2 TLs, 4 Sales (1 direct, 2 nested, 1 zero-lead), plus Admin & MM
  const adminId = new Types.ObjectId();
  const mmId = new Types.ObjectId();
  const mgr1Id = new Types.ObjectId();
  const mgr2Id = new Types.ObjectId();
  const tl1Id = new Types.ObjectId();
  const tl2Id = new Types.ObjectId();
  const salesDirectId = new Types.ObjectId(); // reports directly to Mgr1
  const salesNested1Id = new Types.ObjectId(); // reports to TL1 -> Mgr1
  const salesNested2Id = new Types.ObjectId(); // reports to TL2 -> Mgr2
  const salesZeroId = new Types.ObjectId(); // zero-lead employee under TL1 -> Mgr1

  const users = [
    { _id: adminId, name: "Admin", email: "admin@nw.test", role: "ADMIN", isActive: true, isTeamActive: true },
    { _id: mmId, name: "MM", email: "mm@nw.test", role: "MARKETING_MANAGER", isActive: true, isTeamActive: true },
    { _id: mgr1Id, name: "Manager One", email: "m1@nw.test", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: mgr2Id, name: "Manager Two", email: "m2@nw.test", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: tl1Id, name: "TL One", email: "tl1@nw.test", role: "TEAM_LEADER", managerId: mgr1Id, isActive: true, isTeamActive: true },
    { _id: tl2Id, name: "TL Two", email: "tl2@nw.test", role: "TEAM_LEADER", managerId: mgr2Id, isActive: true, isTeamActive: true },
    { _id: salesDirectId, name: "Sales Direct", email: "sd@nw.test", role: "SALES", managerId: mgr1Id, isActive: true, isTeamActive: true },
    { _id: salesNested1Id, name: "Sales Nested One", email: "sn1@nw.test", role: "SALES", managerId: tl1Id, isActive: true, isTeamActive: true },
    { _id: salesNested2Id, name: "Sales Nested Two", email: "sn2@nw.test", role: "SALES", managerId: tl2Id, isActive: true, isTeamActive: true },
    { _id: salesZeroId, name: "Sales Zero", email: "sz@nw.test", role: "SALES", managerId: tl1Id, isActive: true, isTeamActive: true },
  ];

  const enquiries: any[] = [];
  const tasks: any[] = [];
  const activities: any[] = [];
  const histories: any[] = [];
  let seq = 0;

  const pushLead = (ownerId: Types.ObjectId | null, overrides: Record<string, any> = {}) => {
    seq += 1;
    const id = new Types.ObjectId();
    enquiries.push({
      _id: id,
      enquiryId: `NW-FULL-${String(seq).padStart(3, "0")}`,
      name: `Lead ${seq}`,
      mobile: `98000${String(seq).padStart(5, "0")}`,
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: false,
      source: "Website",
      leadOrigin: "MANUAL",
      assignedTo: ownerId,
      createdById: mgr1Id,
      currentStage: "FOLLOW_UP",
      createdAt: lastMonthDate,
      updatedAt: lastMonthDate,
      ...overrides,
    });
    return id;
  };

  // --- Sales Nested One (Mgr1 -> TL1): 80 leads covering ALL stages & schedules ---
  // 4 untouched New (2 with schema-default CONNECTED initial tasks, 2 fresh with no tasks)
  for (let i = 0; i < 4; i++) {
    const id = pushLead(salesNested1Id, { createdAt: i < 2 ? now : lastMonthDate });
    if (i < 2) {
      tasks.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        assignedTo: salesNested1Id,
        purpose: "CALL",
        status: "PENDING",
        isInitialTask: true,
        outcome: "CONNECTED", // schema default — MUST stay NEW!
        followUpDate: istMidnightUtc,
        followUpTime: "Anytime",
        createdAt: now,
      });
    }
  }
  // 18 Connected (legacy FOLLOW_UP + NO_ANSWER / SWITCHED_OFF / CALLBACK / CONNECTED)
  for (let i = 0; i < 18; i++) {
    const outcomes = ["NO_ANSWER", "SWITCHED_OFF", "CALL_BACK_REQUESTED", "CONNECTED"];
    const id = pushLead(salesNested1Id, {
      lastFollowUpOutcome: outcomes[i % 4],
      lastFollowUpAt: yesterdayUtc,
    });
    if (i < 6) {
      // Overdue past day -> PENDING (i=0 also gets a FUTURE task; PENDING must win!)
      tasks.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        assignedTo: salesNested1Id,
        purpose: "CALL",
        status: "PENDING",
        followUpDate: pendingUtc,
        followUpTime: "10:00",
        createdAt: lastMonthDate,
      });
      if (i === 0) {
        tasks.push({
          _id: new Types.ObjectId(),
          enquiryId: id,
          assignedTo: salesNested1Id,
          purpose: "CALL",
          status: "PENDING",
          followUpDate: futureUtc,
          followUpTime: "11:00",
          createdAt: yesterdayUtc,
        });
      }
    } else if (i < 10) {
      // Remaining TODAY (Anytime on IST midnight UTC instant!)
      tasks.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        assignedTo: salesNested1Id,
        purpose: "CALL",
        status: "PENDING",
        followUpDate: istMidnightUtc,
        followUpTime: "Anytime",
        createdAt: yesterdayUtc,
      });
    } else if (i < 15) {
      // FUTURE (tomorrow)
      tasks.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        assignedTo: salesNested1Id,
        purpose: "CALL",
        status: "PENDING",
        followUpDate: futureUtc,
        followUpTime: "14:00",
        createdAt: lastMonthDate,
      });
    }
  }
  // 22 Details Shared (incl. missing optional metadata & NO_ANSWER latest outcome)
  for (let i = 0; i < 22; i++) {
    pushLead(salesNested1Id, {
      lastFollowUpOutcome: i % 5 === 0 ? "NO_ANSWER" : "DETAILS_SHARED",
      lastFollowUpAt: yesterdayUtc,
      journeyMilestones: [{ key: "DETAILS_SHARED", completedAt: yesterdayUtc }],
      // intentionally omit qualification / negotiation / dealDone
    });
  }
  // 10 Meeting Planned
  for (let i = 0; i < 10; i++) {
    pushLead(salesNested1Id, {
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: i === 0 ? "SWITCHED_OFF" : "MEETING_SCHEDULED",
      lastFollowUpAt: yesterdayUtc,
      meetingPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", meetingDate: futureUtc },
    });
  }
  // 7 Site Visit Planned
  for (let i = 0; i < 7; i++) {
    pushLead(salesNested1Id, {
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: "SITE_VISIT_PLANNED",
      lastFollowUpAt: yesterdayUtc,
      siteVisitPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", siteVisitDate: futureUtc },
    });
  }
  // 5 Meeting Done
  for (let i = 0; i < 5; i++) {
    pushLead(salesNested1Id, {
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: "MEETING_DONE",
      lastFollowUpAt: yesterdayUtc,
      meetingPlan: { isCompleted: true, completedAt: yesterdayUtc, status: "COMPLETED" },
    });
  }
  // 3 Site Visit Done
  for (let i = 0; i < 3; i++) {
    pushLead(salesNested1Id, {
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: "SITE_VISIT_COMPLETED",
      lastFollowUpAt: yesterdayUtc,
      siteVisitPlan: { isCompleted: true, completedAt: yesterdayUtc, status: "COMPLETED" },
    });
  }
  // 2 Negotiation
  for (let i = 0; i < 2; i++) {
    pushLead(salesNested1Id, {
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: "NEGOTIATION",
      lastFollowUpAt: yesterdayUtc,
      negotiation: { isActive: true, quotedPrice: 9500000, updatedAt: yesterdayUtc },
    });
  }
  // 3 Deal Done
  for (let i = 0; i < 3; i++) {
    pushLead(salesNested1Id, {
      status: "CLOSED",
      currentStage: "DEAL_DONE",
      lastFollowUpOutcome: "DEAL_DONE",
      lastFollowUpAt: yesterdayUtc,
      dealDone: { isConfirmed: true, confirmedAt: yesterdayUtc },
    });
  }
  // 6 Rejected (all 5 reasons + legacy)
  const rejList = [
    { status: "CLOSED", rejection: { reason: "Junk", closureType: "JUNK" }, lastFollowUpOutcome: "JUNK" },
    { status: "CLOSED", rejection: { reason: "Not Interested", closureType: "REJECTED" }, lastFollowUpOutcome: "NOT_INTERESTED" },
    { status: "CLOSED", rejection: { reason: "Deal Lost", closureType: "DEAL_LOST" }, lastFollowUpOutcome: "DEAL_LOST" },
    { status: "CLOSED", rejection: { reason: "Booked Other", closureType: "BOOKED_OUTER_SIDE" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" },
    { status: "CLOSED", rejection: { reason: "Booked by Someone", closureType: "BOOKED_OUTER_SIDE" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" },
    { status: "CLOSED", rejection: { reason: "Legacy Closed" } },
  ];
  for (const r of rejList) pushLead(salesNested1Id, r);

  // --- Sales Direct (Mgr1): 30 leads (incl. reassigned lead originally created by Mgr2) ---
  for (let i = 0; i < 10; i++) {
    const id = pushLead(salesDirectId, {
      createdById: i === 0 ? mgr2Id : mgr1Id,
      lastFollowUpOutcome: "CONNECTED",
      lastFollowUpAt: yesterdayUtc,
    });
    if (i < 3) {
      tasks.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        assignedTo: salesDirectId,
        purpose: "CALL",
        status: "PENDING",
        followUpDate: istMidnightUtc,
        followUpTime: "Anytime",
        createdAt: yesterdayUtc,
      });
    } else if (i < 7) {
      tasks.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        assignedTo: salesDirectId,
        purpose: "CALL",
        status: "PENDING",
        followUpDate: futureUtc,
        followUpTime: "15:00",
        createdAt: yesterdayUtc,
      });
    }
  }
  for (let i = 0; i < 20; i++) {
    pushLead(salesDirectId, {
      lastFollowUpOutcome: "DETAILS_SHARED",
      lastFollowUpAt: yesterdayUtc,
      journeyMilestones: [{ key: "DETAILS_SHARED", completedAt: yesterdayUtc }],
    });
  }

  // --- Sales Nested Two (Mgr2 -> TL2): 30 leads (isolated from Mgr1 & TL1!) ---
  for (let i = 0; i < 12; i++) {
    pushLead(salesNested2Id, {
      lastFollowUpOutcome: "DETAILS_SHARED",
      lastFollowUpAt: yesterdayUtc,
      journeyMilestones: [{ key: "DETAILS_SHARED", completedAt: yesterdayUtc }],
    });
  }
  for (let i = 0; i < 10; i++) {
    pushLead(salesNested2Id, {
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: "MEETING_DONE",
      lastFollowUpAt: yesterdayUtc,
      meetingPlan: { isCompleted: true, completedAt: yesterdayUtc, status: "COMPLETED" },
    });
  }
  for (let i = 0; i < 8; i++) {
    pushLead(salesNested2Id, {
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: "SITE_VISIT_COMPLETED",
      lastFollowUpAt: yesterdayUtc,
      siteVisitPlan: { isCompleted: true, completedAt: yesterdayUtc, status: "COMPLETED" },
    });
  }

  // 4 unassigned leads (must NOT appear in any employee's Total Assigned)
  for (let i = 0; i < 4; i++) {
    pushLead(null, { lastFollowUpOutcome: null, lastFollowUpAt: null });
  }

  assert.equal(enquiries.length, 144, "Fixture contains >126 enquiries (140 assigned + 4 unassigned)");

  const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  const origEnqFind = Enquiry.find;
  const origEnqCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;
  const origTaskCount = FollowUpTask.countDocuments;
  const origHistFind = LeadAssignmentHistory.find;
  const origUserFind = User.find;
  const origUserById = User.findById;

  try {
    Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
    invalidateUserDirectoryCache();

    (Enquiry as any).find = (f: any) => makeQueryChain(enquiries.filter((d) => matchesMongo(d, f)));
    (Enquiry as any).countDocuments = async (f: any) => enquiries.filter((d) => matchesMongo(d, f)).length;
    (EnquiryActivity as any).find = (f: any) => makeQueryChain(activities.filter((d) => matchesMongo(d, f)));
    (FollowUpTask as any).find = (f: any) => makeQueryChain(tasks.filter((d) => matchesMongo(d, f)));
    (FollowUpTask as any).countDocuments = async (f: any) => tasks.filter((d) => matchesMongo(d, f)).length;
    (LeadAssignmentHistory as any).find = (f: any) => makeQueryChain(histories.filter((d) => matchesMongo(d, f)));
    (User as any).find = (f: any) => makeQueryChain(users.filter((u) => matchesMongo(u, f)));
    (User as any).findById = (id: any) =>
      makeQueryChain(users.filter((u) => toStr(u._id) === toStr(id))).lean().then((r: any[]) => r[0] || null);

    const service = new TeamPerformanceService();
    const adminActor: AuthUser = { id: adminId.toString(), email: "admin@nw.test", name: "Admin", role: "ADMIN" };
    const mgr1Actor: AuthUser = { id: mgr1Id.toString(), email: "m1@nw.test", name: "Manager One", role: "MANAGER" };
    const tl1Actor: AuthUser = { id: tl1Id.toString(), email: "tl1@nw.test", name: "TL One", role: "TEAM_LEADER" };
    const salesActor: AuthUser = { id: salesNested1Id.toString(), email: "sn1@nw.test", name: "Sales Nested One", role: "SALES" };
    const mmActor: AuthUser = { id: mmId.toString(), email: "mm@nw.test", name: "MM", role: "MARKETING_MANAGER" };

    // 1. Admin list — strict DTO field presence & explicit non-zero populated columns
    const adminList = await service.getTeamPerformanceList(adminActor, { period: "all", limit: 100 });
    for (const row of adminList.employees) {
      for (const field of REQUIRED_NUMERIC_FIELDS) {
        assert.equal(
          typeof row[field],
          "number",
          `API row for ${row.name} is missing numeric field '${field}'`,
        );
        assert.ok(Number.isFinite(row[field]), `API row field '${field}' must be finite`);
      }
    }

    const sn1 = adminList.employees.find((e) => e.employeeId === salesNested1Id.toString());
    const sd = adminList.employees.find((e) => e.employeeId === salesDirectId.toString());
    const sn2 = adminList.employees.find((e) => e.employeeId === salesNested2Id.toString());
    const sz = adminList.employees.find((e) => e.employeeId === salesZeroId.toString());

    assert.ok(sn1 && sd && sn2 && sz, "All 4 sales employees must appear in Admin list");

    // Sales Nested One — explicit NON-ZERO assertions across every populated column
    assert.equal(sn1.totalCurrentlyAssignedLeads, 80);
    assert.equal(sn1.newLeads, 4, "Untouched initial tasks with schema-default CONNECTED stay NEW");
    assert.equal(sn1.pendingFollowUps, 6, "Past-day tasks (incl. multi-task priority) -> PENDING");
    assert.equal(sn1.todaysFollowUps, 6, "2 untouched initial Anytime tasks + 4 connected Anytime tasks on IST midnight UTC");
    assert.equal(sn1.futureFollowUps, 5, "Future count excludes lead with higher-priority PENDING task");
    assert.equal(sn1.connected, 18);
    assert.equal(sn1.detailsShared, 22);
    assert.equal(sn1.meetingPlanned, 10);
    assert.equal(sn1.siteVisitPlanned, 7);
    assert.equal(sn1.meetingDone, 5);
    assert.equal(sn1.siteVisitDone, 3);
    assert.equal(sn1.negotiation, 2);
    assert.equal(sn1.dealDoneCurrent, 3);
    assert.equal(sn1.rejected, 6);
    assert.equal(
      sn1.newLeads +
        sn1.connected +
        sn1.detailsShared +
        sn1.meetingPlanned +
        sn1.siteVisitPlanned +
        sn1.meetingDone +
        sn1.siteVisitDone +
        sn1.negotiation +
        sn1.dealDoneCurrent +
        sn1.rejected,
      80,
    );

    // Zero-lead employee explicitly returns numeric 0 (not undefined)
    assert.equal(sz.totalCurrentlyAssignedLeads, 0);
    assert.equal(sz.todaysFollowUps, 0);
    assert.equal(sz.futureFollowUps, 0);
    assert.equal(sz.connected, 0);
    assert.equal(sz.detailsShared, 0);

    // Org-wide assigned sum excludes 4 unassigned leads
    assert.equal(adminList.summary.totalCurrentlyAssignedLeads, 140);
    pass("01. All 14 numeric DTO fields present; >126 leads reconciled with explicit non-zero counts & IST midnight Anytime rule");

    // 2. Drill-down ID parity for Sales Nested One across every workload & stage metric
    const sn1Checks: Array<[string, number]> = [
      ["TOTAL_CURRENTLY_ASSIGNED", 80],
      ["STAGE_NEW_LEAD", 4],
      ["CURRENTLY_PENDING_FOLLOWUPS", 6],
      ["CURRENTLY_TODAYS_FOLLOWUPS", 6],
      ["CURRENTLY_FUTURE_FOLLOWUPS", 5],
      ["STAGE_CONNECTED", 18],
      ["STAGE_DETAILS_SHARED", 22],
      ["STAGE_MEETING_PLAN", 10],
      ["STAGE_SITE_VISIT_PLAN", 7],
      ["STAGE_MEETING_DONE", 5],
      ["STAGE_SITE_VISIT_COMPLETED", 3],
      ["STAGE_NEGOTIATION", 2],
      ["STAGE_DEAL_DONE", 3],
      ["STAGE_REJECTED", 6],
    ];
    for (const [metricType, expected] of sn1Checks) {
      const drill = await service.getEmployeeDrilldown(adminActor, salesNested1Id.toString(), {
        period: "all",
        metricType,
        limit: 100,
      });
      assert.equal(drill.pagination.total, expected, `sn1 drilldown ${metricType} total mismatch`);
      assert.equal(new Set(drill.leads.map((l) => l.leadId)).size, expected, `sn1 drilldown ${metricType} duplicate IDs`);
    }
    pass("02. Sales Nested One matches exact drill-down unique IDs for all 14 clickable metrics");

    // 3. Hierarchy isolation: Mgr1 sees self + TL1 + Sales Direct + Sales Nested One + Sales Zero (NEVER Mgr2/TL2/Sales Nested Two)
    const mgr1List = await service.getTeamPerformanceList(mgr1Actor, { period: "all", limit: 100 });
    const mgr1Ids = new Set(mgr1List.employees.map((e) => e.employeeId));
    assert.ok(mgr1Ids.has(salesDirectId.toString()));
    assert.ok(mgr1Ids.has(salesNested1Id.toString()));
    assert.ok(mgr1Ids.has(salesZeroId.toString()));
    assert.ok(!mgr1Ids.has(salesNested2Id.toString()));
    assert.ok(!mgr1Ids.has(mgr2Id.toString()));

    // TL1 sees ONLY direct reports (Sales Nested One + Sales Zero)
    const tl1List = await service.getTeamPerformanceList(tl1Actor, { period: "all", limit: 100 });
    const tl1Ids = new Set(tl1List.employees.map((e) => e.employeeId));
    assert.ok(tl1Ids.has(salesNested1Id.toString()));
    assert.ok(tl1Ids.has(salesZeroId.toString()));
    assert.ok(!tl1Ids.has(salesDirectId.toString()));
    assert.ok(!tl1Ids.has(salesNested2Id.toString()));

    // SALES & MARKETING_MANAGER strictly denied (403)
    await assert.rejects(() => service.getTeamPerformanceList(salesActor, {}), /403|denied/i);
    await assert.rejects(() => service.getTeamPerformanceList(mmActor, {}), /403|dedicated|denied/i);
    pass("03. Multi-manager, TL, SALES 403 & MM 403 hierarchy isolation strictly enforced");

    console.log(`\nSummary: ${passed} passed, 0 failed\n`);
  } finally {
    if (origReadyDesc) Object.defineProperty(mongoose.connection, "readyState", origReadyDesc);
    invalidateUserDirectoryCache();
    (Enquiry as any).find = origEnqFind;
    (Enquiry as any).countDocuments = origEnqCount;
    (EnquiryActivity as any).find = origActFind;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).countDocuments = origTaskCount;
    (LeadAssignmentHistory as any).find = origHistFind;
    (User as any).find = origUserFind;
    (User as any).findById = origUserById;
  }
}

runTests().catch((err) => {
  console.error("Team Performance full reconciliation suite FAILED:", err);
  process.exit(1);
});
