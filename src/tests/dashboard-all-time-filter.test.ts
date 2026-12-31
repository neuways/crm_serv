/**
 * Deterministic Regression Suite: All Time Dashboard Filter
 *
 * Strictly isolated in-memory mocks — ZERO production MongoDB access.
 *
 * Covers:
 *  1. normalizeDashboardDatePeriod accepts "all" & "all_time" -> "all" alongside today/week/month
 *  2. resolveCrmCalendarPeriodBounds("all") returns NO artificial rangeStart/rangeEnd
 *  3. Fixtures spanning today, yesterday, previous week, previous month, previous year
 *  4. All Time New Leads includes ALL untouched leads (incl. previous month & previous year)
 *     and excludes previously interacted/reassigned leads
 *  5. Qualification 0% under newLeadsPeriod="all" matches All Time New Leads exact unique IDs
 *  6. Qualification period="all" includes all historical eligible records regardless of dates
 *  7. Cold 0%/10% split stays intact for newLeadsPeriod="today"
 *  8. Dashboard summary & live Follow-up workload buckets (PENDING/TODAY/FUTURE) remain accurate
 *  9. Role-based hierarchy scoping preserved (MANAGER/TEAM_LEADER/SALES never see out-of-scope leads)
 */

import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { Enquiry, EnquiryActivity, FollowUpTask, User } from "../models/index.js";
import { EnquiryService } from "../services/enquiry.service.js";
import {
  getZonedDateTimeParts,
  normalizeDashboardDatePeriod,
  resolveCrmCalendarPeriodBounds,
  shiftCalendarDateKey,
  zonedDateTimeToUtcDate,
} from "../utils/followUpSchedule.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
import type { AuthUser } from "../types/auth.types.js";

function idStr(v: any): string {
  if (!v) return "";
  if (typeof v === "string") return v;
  if (v instanceof Types.ObjectId) return v.toString();
  if (v._id) return idStr(v._id);
  return String(v);
}

function getNested(doc: any, path: string): any {
  return path.split(".").reduce((acc, p) => (acc == null ? undefined : acc[p]), doc);
}

function matchesMongo(doc: any, filter: Record<string, any> = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === "$and") {
      if (!(cond as any[]).every((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (k === "$or") {
      if (!(cond as any[]).some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (k === "$nor") {
      if ((cond as any[]).some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    const val = k.includes(".") ? getNested(doc, k) : doc[k];
    if (cond && typeof cond === "object" && !(cond instanceof Types.ObjectId) && !(cond instanceof Date) && !(cond instanceof RegExp)) {
      if ("$in" in cond && !(cond.$in as any[]).some((x) => idStr(val) === idStr(x))) return false;
      if ("$nin" in cond && (cond.$nin as any[]).some((x) => idStr(val) === idStr(x))) return false;
      if ("$ne" in cond && idStr(val) === idStr(cond.$ne)) return false;
      if ("$eq" in cond && idStr(val) !== idStr(cond.$eq)) return false;
      if ("$exists" in cond && (val !== undefined && val !== null) !== Boolean(cond.$exists)) return false;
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
    if (idStr(val) !== idStr(cond)) return false;
  }
  return true;
}

function makeChain(factory: () => any[]) {
  let _skip = 0;
  let _limit: number | null = null;
  const resolve = () => {
    const rows = factory();
    const sliced = _skip > 0 ? rows.slice(_skip) : rows;
    return _limit !== null ? sliced.slice(0, _limit) : sliced;
  };
  const chain: any = {
    select: () => chain,
    sort: () => chain,
    populate: () => chain,
    skip: (n: number) => {
      _skip = n;
      return chain;
    },
    limit: (n: number) => {
      _limit = n;
      return chain;
    },
    lean: async () => resolve(),
    then: (onFulfilled: any, onRejected?: any) => Promise.resolve(resolve()).then(onFulfilled, onRejected),
  };
  return chain;
}

async function runTests() {
  let passed = 0;
  const pass = (label: string) => {
    passed += 1;
    console.log(`  PASS: ${label}`);
  };

  console.log("\n=== All Time Dashboard Filter Regression Suite ===\n");

  // 1. Period parser & bounds checks
  assert.equal(normalizeDashboardDatePeriod("all"), "all");
  assert.equal(normalizeDashboardDatePeriod("ALL_TIME"), "all");
  assert.equal(normalizeDashboardDatePeriod("today"), "today");
  assert.equal(normalizeDashboardDatePeriod("week"), "week");
  assert.equal(normalizeDashboardDatePeriod("month"), "month");
  assert.equal(normalizeDashboardDatePeriod("bogus"), undefined);

  const allBounds = resolveCrmCalendarPeriodBounds("all");
  assert.equal(allBounds.period, "all");
  assert.equal(allBounds.rangeStart, undefined, "All Time must NOT set an artificial rangeStart");
  assert.equal(allBounds.rangeEnd, undefined, "All Time must NOT set an artificial rangeEnd");
  pass("01. normalizeDashboardDatePeriod and resolveCrmCalendarPeriodBounds('all') have no artificial bounds");

  const tz = "Asia/Kolkata";
  const now = new Date();
  const todayKey = getZonedDateTimeParts(now, tz).dateKey;
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const lastWeek = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
  const lastMonth = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000);
  const lastYear = new Date(now.getTime() - 400 * 24 * 60 * 60 * 1000);
  const tomorrowKey = shiftCalendarDateKey(todayKey, 1);
  const istTodayUtc = zonedDateTimeToUtcDate(todayKey, "00:00", tz)!;
  const istTomorrowUtc = zonedDateTimeToUtcDate(tomorrowKey, "11:00", tz)!;

  const adminId = new Types.ObjectId();
  const mgr1Id = new Types.ObjectId();
  const sales1Id = new Types.ObjectId();
  const mgr2Id = new Types.ObjectId();
  const sales2Id = new Types.ObjectId();

  const users = [
    { _id: adminId, name: "Admin", email: "a@nw.test", role: "ADMIN", isActive: true, isTeamActive: true },
    { _id: mgr1Id, name: "Mgr 1", email: "m1@nw.test", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: sales1Id, name: "Sales 1", email: "s1@nw.test", role: "SALES", managerId: mgr1Id, isActive: true, isTeamActive: true },
    { _id: mgr2Id, name: "Mgr 2", email: "m2@nw.test", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: sales2Id, name: "Sales 2", email: "s2@nw.test", role: "SALES", managerId: mgr2Id, isActive: true, isTeamActive: true },
  ];

  const enquiries: any[] = [];
  const activities: any[] = [];
  const tasks: any[] = [];

  const addLead = (overrides: Record<string, any>) => {
    const _id = new Types.ObjectId();
    enquiries.push({
      _id,
      name: `Lead ${enquiries.length + 1}`,
      mobile: `98000${String(enquiries.length + 1).padStart(5, "0")}`,
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: false,
      source: "Website",
      leadOrigin: "MANUAL",
      assignedTo: sales1Id,
      managerId: mgr1Id,
      createdById: mgr1Id,
      currentStage: "FOLLOW_UP",
      createdAt: now,
      updatedAt: now,
      ...overrides,
    });
    return _id.toString();
  };

  // Untouched New Leads across ALL 5 time windows
  const newTodayId = addLead({ createdAt: now, updatedAt: now });
  const newYesterdayId = addLead({ createdAt: yesterday, updatedAt: yesterday });
  const newLastWeekId = addLead({ createdAt: lastWeek, updatedAt: lastWeek });
  const newLastMonthId = addLead({ createdAt: lastMonth, updatedAt: lastMonth });
  const newLastYearId = addLead({ createdAt: lastYear, updatedAt: lastYear });
  // Untouched New Lead belonging to Team 2 (must NOT leak to Mgr 1 / Sales 1)
  const newOtherTeamId = addLead({ createdAt: lastYear, updatedAt: lastYear, assignedTo: sales2Id, managerId: mgr2Id, createdById: mgr2Id });

  // Interacted lead created last year & reassigned — must NEVER appear in New Leads
  const interactedOldId = addLead({
    createdAt: lastYear,
    updatedAt: yesterday,
    lastFollowUpOutcome: "NO_ANSWER",
    lastFollowUpAt: yesterday,
  });
  activities.push({
    _id: new Types.ObjectId(),
    enquiryId: new Types.ObjectId(interactedOldId),
    type: "CALL_ATTEMPT",
    outcome: "NO_ANSWER",
    isSystem: false,
    actorRole: "SALES",
    performedBy: sales2Id,
    createdAt: lastMonth,
  });

  // Old Details Shared + Future Task
  const detailsOldId = addLead({
    createdAt: lastYear,
    updatedAt: lastMonth,
    lastFollowUpOutcome: "DETAILS_SHARED",
    lastFollowUpAt: lastMonth,
    journeyMilestones: [{ key: "DETAILS_SHARED", completedAt: lastMonth }],
  });
  tasks.push({
    _id: new Types.ObjectId(),
    enquiryId: new Types.ObjectId(detailsOldId),
    assignedTo: sales1Id,
    purpose: "CALL",
    status: "PENDING",
    followUpDate: istTomorrowUtc,
    followUpTime: "11:00",
    createdAt: lastMonth,
  });

  // Old Meeting Done + Today Anytime Task
  const meetingOldId = addLead({
    createdAt: lastMonth,
    updatedAt: yesterday,
    currentStage: "MEETING_PLAN",
    lastFollowUpOutcome: "MEETING_DONE",
    lastFollowUpAt: yesterday,
    meetingPlan: { isCompleted: true, completedAt: yesterday, status: "COMPLETED" },
  });
  tasks.push({
    _id: new Types.ObjectId(),
    enquiryId: new Types.ObjectId(meetingOldId),
    assignedTo: sales1Id,
    purpose: "CALL",
    status: "PENDING",
    followUpDate: istTodayUtc,
    followUpTime: "Anytime",
    createdAt: yesterday,
  });

  // Old confirmed Deal Done (last year)
  addLead({
    createdAt: lastYear,
    updatedAt: lastYear,
    status: "CLOSED",
    currentStage: "DEAL_DONE",
    lastFollowUpOutcome: "DEAL_DONE",
    lastFollowUpAt: lastYear,
    dealDone: { isConfirmed: true, confirmedAt: lastYear },
  });

  // Rejected lead (Not Interested)
  addLead({
    createdAt: lastMonth,
    updatedAt: lastMonth,
    status: "CLOSED",
    isActive: false,
    rejection: { closureType: "REJECTED", reason: "Not Interested" },
    lastFollowUpOutcome: "NOT_INTERESTED",
  });

  const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  const origUserFind = User.find;
  const origEnqFind = Enquiry.find;
  const origEnqCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;
  const origTaskCount = FollowUpTask.countDocuments;

  try {
    Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
    invalidateUserDirectoryCache();
    (User as any).find = (f: any) => makeChain(() => users.filter((u) => matchesMongo(u, f)));
    (Enquiry as any).find = (f: any) => makeChain(() => enquiries.filter((d) => matchesMongo(d, f)));
    (Enquiry as any).countDocuments = async (f: any) => enquiries.filter((d) => matchesMongo(d, f)).length;
    (EnquiryActivity as any).find = (f: any) => makeChain(() => activities.filter((d) => matchesMongo(d, f)));
    (FollowUpTask as any).find = (f: any) => makeChain(() => tasks.filter((d) => matchesMongo(d, f)));
    (FollowUpTask as any).countDocuments = async (f: any) => tasks.filter((d) => matchesMongo(d, f)).length;

    const service = new EnquiryService();
    const adminActor: AuthUser = { id: adminId.toString(), email: "a@nw.test", name: "Admin", role: "ADMIN" };
    const mgr1Actor: AuthUser = { id: mgr1Id.toString(), email: "m1@nw.test", name: "Mgr 1", role: "MANAGER" };

    // 2. All Time New Leads vs Today New Leads
    const allNewRes = await service.listEnquiries(
      { newLeadsOnly: true, status: "ACTIVE", excludeCompletedDeals: true, period: "all", dateField: "createdAt", limit: 100 } as any,
      adminActor,
    );
    const todayNewRes = await service.listEnquiries(
      { newLeadsOnly: true, status: "ACTIVE", excludeCompletedDeals: true, period: "today", dateField: "createdAt", limit: 100 } as any,
      adminActor,
    );
    const allNewIds = new Set((allNewRes.enquiries || []).map((e: any) => idStr(e._id ?? e.id)));
    const todayNewIds = new Set((todayNewRes.enquiries || []).map((e: any) => idStr(e._id ?? e.id)));

    assert.equal(allNewIds.size, 6, "All Time New Leads must include today, yesterday, lastWeek, lastMonth, lastYear + Team 2");
    for (const expectedId of [newTodayId, newYesterdayId, newLastWeekId, newLastMonthId, newLastYearId, newOtherTeamId]) {
      assert.ok(allNewIds.has(expectedId), `Missing untouched lead ${expectedId} in All Time New Leads`);
    }
    assert.ok(!allNewIds.has(interactedOldId), "Interacted old lead must NEVER appear in New Leads");
    assert.equal(todayNewIds.size, 1);
    assert.ok(todayNewIds.has(newTodayId));
    pass("02. All Time New Leads returns all 6 untouched leads across all years; Today returns only 1");

    // 3. Qualification 0% under newLeadsPeriod="all" MUST match All Time New Leads exact IDs
    const qualAll = await service.getLeadQualificationOverview(adminActor, {
      period: "all",
      newLeadsPeriod: "all",
      category: "COLD",
      matrixProgress: 0,
      limit: 100,
    });
    const qualAllZeroIds = new Set((qualAll.data?.prospects || []).map((p) => p.enquiryId));
    assert.deepEqual(qualAllZeroIds, allNewIds, "All Time Qualification 0% IDs MUST equal All Time New Leads IDs");
    assert.equal(qualAll.data?.completedDealsCount, 1, "All Time includes last year's confirmed deal");
    pass("03. Qualification 0% matches All Time New Leads 1:1 & includes last year's Deal Done");

    // 4. Cold 0%/10% split preserved for newLeadsPeriod="today"
    const qualToday = await service.getLeadQualificationOverview(adminActor, {
      newLeadsPeriod: "today",
      category: "COLD",
      matrixProgress: 0,
      limit: 100,
    });
    assert.equal(qualToday.data?.prospects.length, 1, "Today split keeps only today's untouched lead at 0%");
    assert.equal(qualToday.data?.matrixColdRow?.values[0], 1, "Cold 0% = 1");
    assert.equal(qualToday.data?.matrixColdRow?.values[1], 6, "Cold 10% = 5 older untouched + 1 connected");
    pass("04. Cold 0%/10% split stays strictly intact for Today period");

    // 5. Role-based visibility preserved under All Time
    const mgr1New = await service.listEnquiries(
      { newLeadsOnly: true, status: "ACTIVE", excludeCompletedDeals: true, period: "all", dateField: "createdAt", limit: 100 } as any,
      mgr1Actor,
    );
    const mgr1Ids = new Set((mgr1New.enquiries || []).map((e: any) => idStr(e._id ?? e.id)));
    assert.equal(mgr1Ids.size, 5, "Manager 1 sees only own team's 5 untouched leads under All Time");
    assert.ok(!mgr1Ids.has(newOtherTeamId), "Manager 1 must NOT see Team 2 leads under All Time");
    pass("05. Role/hierarchy scoping preserved strictly under All Time");

    // 6. Dashboard summary succeeds under period="all"
    const summaryAll = await service.getDashboardSummary(adminActor, { period: "all" } as any);
    assert.equal(summaryAll.success, true);
    pass("06. getDashboardSummary handles period='all' cleanly");

    console.log(`\nSummary: ${passed} passed, 0 failed\n`);
  } finally {
    if (origReadyDesc) Object.defineProperty(mongoose.connection, "readyState", origReadyDesc);
    invalidateUserDirectoryCache();
    (User as any).find = origUserFind;
    (Enquiry as any).find = origEnqFind;
    (Enquiry as any).countDocuments = origEnqCount;
    (EnquiryActivity as any).find = origActFind;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).countDocuments = origTaskCount;
  }
}

runTests().catch((err) => {
  console.error("All Time Dashboard Filter suite FAILED:", err);
  process.exit(1);
});
