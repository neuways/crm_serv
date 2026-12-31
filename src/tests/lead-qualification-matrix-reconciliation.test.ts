/**
 * Comprehensive 145-Lead Data Reconciliation Regression Suite
 * Lead Qualification Matrix vs Dashboard Total Leads vs Lead Pipeline Overview
 *
 * Fixture Breakdown (145 total MongoDB Enquiry documents — > 126):
 *   ACTIVE ELIGIBLE & CLASSIFIED:
 *     10 New Lead (1 created today + 4 older updated today + 5 older untouched, NO tasks/activities) ->  0% COLD
 *     25 Connected & Discussed (incl. 30-90d old, legacy FOLLOW_UP, No Answer, no task)              -> 10% COLD
 *     26 Details Shared (incl. 30-90d old, reassigned, no journey milestones)                         -> 20% WARM
 *     14 Meeting Planned (incl. older, Switched Off latest outcome)                                   -> 30% WARM
 *      8 Meeting Done (incl. older, Callback Requested latest outcome)                                -> 40% HOT
 *     12 Site Visit Planned (incl. older, No Answer latest outcome)                                   -> 50% WARM
 *      6 Site Visit Done (incl. older)                                                                -> 60% HOT
 *      5 Negotiation (incl. older, No Answer latest outcome)                                          -> 80% HOT
 *      4 Deal Done (incl. status=CLOSED with dealDone.isConfirmed=true)                               -> 100% COMPLETED
 *     -----------------------------------------------------------------------------------------------
 *     Total Cold = 35 | Total Warm = 52 | Total Hot = 19 | Total Completed = 4
 *     Total Active Classified = 106 | Total Classified = 110
 *
 *   LEGITIMATE MUTUALLY EXCLUSIVE EXCLUSIONS (35 total):
 *     20 Rejected (4 Junk, 6 Not Interested, 4 Deal Lost, 2 Booked Other, 2 Booked by Someone, 2 Legacy Rejected)
 *      5 DNC (isDoNotContact: true)
 *      4 Inactive (isActive: false)
 *      6 Unconfirmed Automation (legacy unassigned, unconfirmed SerpApi records)
 *
 *   TOTAL EXAMINED = 110 + 35 = 145
 *   TOTAL ELIGIBLE CRM LEADS (excl. inactive + unconfirmed automation) = 135
 *   UNEXPLAINED DIFFERENCE = 0 | DUPLICATE IDS = 0 | UNRESOLVED = 0
 */

import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { Enquiry, EnquiryActivity, FollowUpTask, User } from "../models/index.js";
import { EnquiryService } from "../services/enquiry.service.js";
import { MarketingManagerService } from "../services/marketing-manager.service.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
import type { AuthUser } from "../types/auth.types.js";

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
      if ("$type" in cond && cond.$type === "string") {
        if (typeof val !== "string") return false;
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
    if (cond instanceof RegExp) {
      if (typeof val !== "string" || !cond.test(val)) return false;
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

  console.log("\n=== 145-Lead Qualification Matrix Reconciliation Suite ===\n");

  const adminId = new Types.ObjectId();
  const mmId = new Types.ObjectId();
  const mgr1Id = new Types.ObjectId();
  const tl1Id = new Types.ObjectId();
  const sales1Id = new Types.ObjectId();
  const sales2Id = new Types.ObjectId();

  const users = [
    { _id: adminId, name: "Admin User", role: "ADMIN", isActive: true, isTeamActive: true },
    { _id: mmId, name: "Marketing Mgr", role: "MARKETING_MANAGER", isActive: true, isTeamActive: true },
    { _id: mgr1Id, name: "Manager One", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: tl1Id, name: "TL One", role: "TEAM_LEADER", managerId: mgr1Id, isActive: true, isTeamActive: true },
    { _id: sales1Id, name: "Sales One", role: "SALES", managerId: tl1Id, isActive: true, isTeamActive: true },
    { _id: sales2Id, name: "Sales Two", role: "SALES", managerId: tl1Id, isActive: true, isTeamActive: true },
  ];

  const now = new Date();
  const todayRecent = new Date(now.getTime() - 10 * 60 * 1000);
  const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60 * 1000);

  const enquiries: any[] = [];
  const activities: any[] = [];
  const tasks: any[] = [];
  let seq = 0;

  interface TestEnquiryDoc {
    _id: Types.ObjectId;
    enquiryId: string;
    name: string;
    mobile: string;
    normalizedMobile: string;
    status: string;
    isActive: boolean;
    isDoNotContact: boolean;
    source: string;
    leadOrigin: string;
    assignedTo: Types.ObjectId | null;
    assignedToName: string | null;
    managerId: Types.ObjectId | null;
    createdAt: Date;
    updatedAt: Date;
    currentStage?: string;
    lastFollowUpOutcome?: string | null;
    lastFollowUpAt?: Date | null;
    journeyProgress?: number;
    journeyMilestones?: Array<{ key: string; completedAt?: Date }>;
    meetingPlan?: Record<string, any>;
    siteVisitPlan?: Record<string, any>;
    negotiation?: Record<string, any>;
    dealDone?: Record<string, any>;
    rejection?: Record<string, any>;
    automationMetadata?: Record<string, any>;
    [key: string]: any;
  }

  const pushLead = (
    overrides: Record<string, any>,
    opts?: { addActivity?: boolean; addStaleTaskFor?: Types.ObjectId; outcome?: string },
  ) => {
    seq += 1;
    const id = new Types.ObjectId();
    const ownerId = seq % 2 === 0 ? sales1Id : sales2Id;
    const ownerName = seq % 2 === 0 ? "Sales One" : "Sales Two";
    const doc: TestEnquiryDoc = {
      _id: id,
      enquiryId: `NW-REC-${String(seq).padStart(3, "0")}`,
      name: `Lead ${seq}`,
      mobile: `91000${String(seq).padStart(5, "0")}`,
      normalizedMobile: `91000${String(seq).padStart(5, "0")}`,
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: false,
      source: "Website",
      leadOrigin: "MANUAL",
      assignedTo: ownerId,
      assignedToName: ownerName,
      managerId: mgr1Id,
      createdAt: daysAgo(45),
      updatedAt: daysAgo(40),
      ...overrides,
    };
    enquiries.push(doc);

    if (opts?.addActivity) {
      activities.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        type: "CALL_ATTEMPT",
        outcome: opts.outcome || doc.lastFollowUpOutcome || "CONNECTED",
        note: "Older call",
        performedBy: ownerId,
        performedByName: ownerName,
        isSystem: false,
        createdAt: doc.lastFollowUpAt || daysAgo(40),
      });
    }
    if (opts?.addStaleTaskFor) {
      tasks.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        assignedTo: opts.addStaleTaskFor,
        purpose: "CALL",
        status: "COMPLETED",
        isInitialTask: false,
        followUpDate: daysAgo(35),
        followUpTime: "10:00",
        createdAt: daysAgo(36),
      });
    }
    return id;
  };

  // 10 New Lead (1 created today + 4 older updated/reassigned today + 5 older untouched, NO tasks/activities)
  const expectedNewIds: string[] = [];
  expectedNewIds.push(
    pushLead({ currentStage: "FOLLOW_UP", lastFollowUpOutcome: null, lastFollowUpAt: null, createdAt: todayRecent, updatedAt: todayRecent }).toString(),
  );
  for (let i = 0; i < 4; i++) {
    expectedNewIds.push(
      pushLead({ currentStage: "FOLLOW_UP", lastFollowUpOutcome: null, lastFollowUpAt: null, createdAt: daysAgo(20 + i), updatedAt: todayRecent }).toString(),
    );
  }
  for (let i = 0; i < 5; i++) {
    expectedNewIds.push(
      pushLead({ currentStage: "FOLLOW_UP", lastFollowUpOutcome: null, lastFollowUpAt: null, createdAt: daysAgo(50 + i), updatedAt: daysAgo(50 + i) }).toString(),
    );
  }

  // 25 Connected (3 updated today, 22 older with NO tasks/journey milestones)
  for (let i = 0; i < 25; i++) {
    const out = i % 3 === 0 ? "NO_ANSWER" : i % 3 === 1 ? "CALL_BACK_REQUESTED" : "CONNECTED";
    pushLead({
      currentStage: "FOLLOW_UP",
      lastFollowUpOutcome: out,
      lastFollowUpAt: i < 3 ? todayRecent : daysAgo(30 + i),
      updatedAt: i < 3 ? todayRecent : daysAgo(30 + i),
      journeyProgress: 0,
    });
  }

  // 26 Details Shared (4 updated today, 22 older — reassigned with stale task owner)
  for (let i = 0; i < 26; i++) {
    pushLead(
      {
        currentStage: "FOLLOW_UP",
        lastFollowUpOutcome: i % 5 === 0 ? "NO_ANSWER" : "DETAILS_SHARED",
        lastFollowUpAt: i < 4 ? todayRecent : daysAgo(32 + i),
        updatedAt: i < 4 ? todayRecent : daysAgo(32 + i),
        journeyMilestones: [{ key: "DETAILS_SHARED", completedAt: daysAgo(32 + i) }],
      },
      { addStaleTaskFor: i < 5 ? sales1Id : undefined },
    );
  }

  // 14 Meeting Planned (2 updated today, 12 older)
  for (let i = 0; i < 14; i++) {
    pushLead({
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: i === 0 ? "SWITCHED_OFF" : "MEETING_SCHEDULED",
      lastFollowUpAt: i < 2 ? todayRecent : daysAgo(25 + i),
      updatedAt: i < 2 ? todayRecent : daysAgo(25 + i),
      meetingPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", meetingDate: daysAgo(1) },
    });
  }

  // 8 Meeting Done (1 updated today, 7 older)
  for (let i = 0; i < 8; i++) {
    pushLead({
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: i === 0 ? "CALL_BACK_REQUESTED" : "MEETING_DONE",
      lastFollowUpAt: i < 1 ? todayRecent : daysAgo(30 + i),
      updatedAt: i < 1 ? todayRecent : daysAgo(30 + i),
      meetingPlan: { isCompleted: true, completedAt: daysAgo(25 + i), status: "COMPLETED" },
    });
  }

  // 12 Site Visit Planned (1 updated today, 11 older)
  for (let i = 0; i < 12; i++) {
    pushLead({
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: i === 0 ? "NO_ANSWER" : "SITE_VISIT_PLANNED",
      lastFollowUpAt: i < 1 ? todayRecent : daysAgo(20 + i),
      updatedAt: i < 1 ? todayRecent : daysAgo(20 + i),
      siteVisitPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", siteVisitDate: daysAgo(2) },
    });
  }

  // 6 Site Visit Done (all older)
  for (let i = 0; i < 6; i++) {
    pushLead({
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: "SITE_VISIT_COMPLETED",
      lastFollowUpAt: daysAgo(28 + i),
      updatedAt: daysAgo(28 + i),
      siteVisitPlan: { isCompleted: true, completedAt: daysAgo(28 + i), status: "COMPLETED" },
    });
  }

  // 5 Negotiation (all older, incl. No Answer)
  for (let i = 0; i < 5; i++) {
    pushLead({
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: i === 0 ? "NO_ANSWER" : "NEGOTIATION",
      lastFollowUpAt: daysAgo(15 + i),
      updatedAt: daysAgo(15 + i),
      negotiation: { isActive: true, quotedPrice: 8500000, startedAt: daysAgo(15 + i) },
    });
  }

  // 4 Deal Done (2 ACTIVE + 2 CLOSED confirmed)
  for (let i = 0; i < 4; i++) {
    pushLead({
      status: i < 2 ? "ACTIVE" : "CLOSED",
      currentStage: "DEAL_DONE",
      lastFollowUpOutcome: "DEAL_DONE",
      lastFollowUpAt: daysAgo(10 + i),
      updatedAt: daysAgo(10 + i),
      dealDone: { isConfirmed: true, confirmedAt: daysAgo(10 + i) },
    });
  }

  // 20 Rejected (4 Junk, 6 Not Interested, 4 Deal Lost, 2 Booked Other, 2 Booked by Someone, 2 Legacy Rejected)
  const rejSpecs: Array<Record<string, any>> = [
    ...Array.from({ length: 4 }, () => ({ status: "CLOSED", rejection: { reason: "Junk", closureType: "JUNK" }, lastFollowUpOutcome: "JUNK" })),
    ...Array.from({ length: 4 }, () => ({ status: "CLOSED", rejection: { reason: "Not Interested", closureType: "REJECTED" }, lastFollowUpOutcome: "NOT_INTERESTED" })),
    ...Array.from({ length: 2 }, () => ({ status: "ACTIVE", lastFollowUpOutcome: "NOT_INTERESTED" })),
    ...Array.from({ length: 4 }, () => ({ status: "CLOSED", rejection: { reason: "Deal Lost", closureType: "DEAL_LOST" }, lastFollowUpOutcome: "DEAL_LOST" })),
    ...Array.from({ length: 2 }, () => ({ status: "CLOSED", rejection: { reason: "Booked Other", closureType: "BOOKED_OUTER_SIDE" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" })),
    ...Array.from({ length: 2 }, () => ({ status: "CLOSED", rejection: { reason: "Booked by Someone", closureType: "BOOKED_OUTER_SIDE" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" })),
    ...Array.from({ length: 2 }, () => ({ status: "CLOSED", rejection: { reason: "Legacy closure" } })),
  ];
  for (const spec of rejSpecs) pushLead(spec);

  // 5 DNC
  for (let i = 0; i < 5; i++) pushLead({ isDoNotContact: true });

  // 4 Inactive
  for (let i = 0; i < 4; i++) pushLead({ isActive: false });

  // 6 Unconfirmed Automation (unassigned legacy SerpApi records)
  for (let i = 0; i < 6; i++) {
    pushLead({
      assignedTo: null,
      assignedToName: null,
      leadOrigin: "AUTOMATION",
      source: "SerpApi",
      automationMetadata: { provider: "serpapi", prospectId: `auto-${i}` },
      lastFollowUpAt: null,
      lastFollowUpOutcome: null,
    });
  }

  assert.equal(enquiries.length, 145, "Fixture must contain exactly 145 Enquiry documents");

  const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  const origEnqFind = Enquiry.find;
  const origEnqCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;
  const origTaskCount = FollowUpTask.countDocuments;
  const origUserFind = User.find;
  const origUserCount = User.countDocuments;

  try {
    Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
    invalidateUserDirectoryCache();

    (Enquiry as any).find = (filter: any) => makeQueryChain(enquiries.filter((d) => matchesMongo(d, filter)));
    (Enquiry as any).countDocuments = async (filter: any) => enquiries.filter((d) => matchesMongo(d, filter)).length;
    (EnquiryActivity as any).find = (filter: any) => makeQueryChain(activities.filter((d) => matchesMongo(d, filter)));
    (FollowUpTask as any).find = (filter: any) => makeQueryChain(tasks.filter((d) => matchesMongo(d, filter)));
    (FollowUpTask as any).countDocuments = async (filter: any) => tasks.filter((d) => matchesMongo(d, filter)).length;
    (User as any).find = (filter: any) => makeQueryChain(users.filter((d) => matchesMongo(d, filter)));
    (User as any).countDocuments = async (filter: any) => users.filter((d) => matchesMongo(d, filter)).length;

    const enquiryService = new EnquiryService();
    const mmService = new MarketingManagerService();

    const adminActor: AuthUser = { id: adminId.toString(), email: "admin@nw.test", name: "Admin", role: "ADMIN" };
    const mgr1Actor: AuthUser = { id: mgr1Id.toString(), email: "mgr1@nw.test", name: "Manager One", role: "MANAGER" };
    const tl1Actor: AuthUser = { id: tl1Id.toString(), email: "tl1@nw.test", name: "TL One", role: "TEAM_LEADER" };
    const sales1Actor: AuthUser = { id: sales1Id.toString(), email: "s1@nw.test", name: "Sales One", role: "SALES" };
    const mmActor: AuthUser = { id: mmId.toString(), email: "mm@nw.test", name: "Marketing Mgr", role: "MARKETING_MANAGER" };

    // 1. Reproduce the EXACT root cause of 126 vs 36 and 1 vs 5 when period="today" is passed
    const todayScoped = await enquiryService.getLeadQualificationOverview(adminActor, { period: "today", limit: 100 });
    assert.equal(todayScoped.success, true);
    assert.ok(todayScoped.data, "todayScoped.data must be defined");
    assert.ok(todayScoped.data.matrixColdRow, "todayScoped.data.matrixColdRow must be defined");
    assert.ok(
      (todayScoped.data.matrixTotalLeads ?? 0) < 30,
      "Passing period='today' reproduces dropping older leads from Qualification Matrix",
    );
    const todayNewCreatedOnly = enquiries.filter(
      (e) =>
        e.isActive &&
        !e.isDoNotContact &&
        e.leadOrigin === "MANUAL" &&
        !e.lastFollowUpOutcome &&
        e.createdAt >= new Date(now.getTime() - 60 * 60 * 1000),
    );
    assert.equal(todayNewCreatedOnly.length, 1, "Only 1 untouched lead was created today");
    assert.equal(
      todayScoped.data.matrixColdRow.values[0],
      5,
      "With period='today', candidateDates matched updatedAt=today (1 created + 4 updated today = 5)",
    );
    pass("01. Reproduces exact root cause: period='today' drops older inventory and yields 1 vs 5 New Leads mismatch");

    // 2. Full live inventory (no period filter — fixed Admin & Manager Dashboard behavior)
    const full = await enquiryService.getLeadQualificationOverview(adminActor, { page: 1, limit: 10 });
    assert.equal(full.success, true);
    assert.ok(full.data, "full.data must be defined");
    const fd = full.data;
    assert.ok(fd.matrixPercentValues, "fd.matrixPercentValues must be defined");
    assert.ok(fd.matrixColdRow, "fd.matrixColdRow must be defined");
    assert.ok(fd.matrixWarmRow, "fd.matrixWarmRow must be defined");
    assert.ok(fd.matrixHotRow, "fd.matrixHotRow must be defined");
    const fdPctValues = fd.matrixPercentValues;
    const fdColdRow = fd.matrixColdRow;
    const fdWarmRow = fd.matrixWarmRow;
    const fdHotRow = fd.matrixHotRow;
    assert.equal(fd.matrixColdCount, 35, "Cold must equal 35 (10 New + 25 Connected)");
    assert.equal(fd.matrixWarmCount, 52, "Warm must equal 52 (26 Details + 14 MtgPlan + 12 SVPlan)");
    assert.equal(fd.matrixHotCount, 19, "Hot must equal 19 (8 MtgDone + 6 SVDone + 5 Negotiation)");
    assert.equal(fd.completedDealsCount, 4, "Completed must equal 4");
    assert.equal(fd.matrixTotalLeads, 106, "Active matrix total must equal 106");

    // Exact reconciliation invariant
    const rec = fd.reconciliation!;
    assert.equal(rec.totalExaminedLeads, 145);
    assert.equal(rec.totalEligibleCrmLeads, 135);
    assert.equal(rec.classified.hot, 19);
    assert.equal(rec.classified.warm, 52);
    assert.equal(rec.classified.cold, 35);
    assert.equal(rec.classified.completed, 4);
    assert.equal(rec.classified.totalActive, 106);
    assert.equal(rec.classified.totalClassified, 110);
    assert.equal(rec.excluded.rejected, 20);
    assert.equal(rec.excluded.rejectionBreakdown.junk, 4);
    assert.equal(rec.excluded.rejectionBreakdown.notInterested, 6);
    assert.equal(rec.excluded.rejectionBreakdown.dealLost, 4);
    assert.equal(rec.excluded.rejectionBreakdown.bookedOther, 2);
    assert.equal(rec.excluded.rejectionBreakdown.bookedBySomeone, 2);
    assert.equal(rec.excluded.rejectionBreakdown.legacyRejected, 2);
    assert.equal(rec.excluded.dnc, 5);
    assert.equal(rec.excluded.inactive, 4);
    assert.equal(rec.excluded.unconfirmedAutomation, 6);
    assert.equal(rec.unresolved, 0);
    assert.equal(rec.duplicateIdsCount, 0);
    assert.equal(rec.unexplainedDifference, 0);
    pass("02. Full 145-lead inventory reconciles 100% (110 classified + 20 rejected + 5 DNC + 4 inactive + 6 auto = 145, diff=0)");

    // 3. Pagination independence (page 1 & page 2 distinct, totals unchanged across ALL 145 leads)
    const p2 = await enquiryService.getLeadQualificationOverview(adminActor, { page: 2, limit: 10 });
    assert.equal(p2.success, true);
    assert.equal(p2.data!.matrixTotalLeads, 106);
    assert.equal(p2.data!.pagination.total, 106);
    const p1Ids = new Set(fd.prospects.map((p) => p.enquiryId));
    for (const row of p2.data!.prospects) {
      assert.ok(!p1Ids.has(row.enquiryId), "Page 1 and Page 2 must not overlap");
    }
    pass("03. Classification runs across all 145 leads BEFORE pagination (distinct page 1/2, totals=106)");

    // 4. All-time New Leads 0% exact enquiry ID equality
    const cold0 = await enquiryService.getLeadQualificationOverview(adminActor, { category: "COLD", matrixProgress: 0, limit: 100 });
    assert.equal(cold0.success, true);
    assert.deepEqual(
      cold0.data!.prospects.map((p) => p.enquiryId).sort(),
      [...expectedNewIds].sort(),
    );
    pass("04. Qualification 0% New Lead matches all 10 untouched eligible enquiry IDs (incl. older leads w/o tasks)");

    // 4B. Cold 0% / 10% split rule with newLeadsPeriod="today":
    //   - Total Cold stays 35 (NO leads dropped!), Warm=52, Hot=19, Completed=4
    //   - 0% = 1 (EXACT match to Dashboard New Leads KPI created today)
    //   - 10% = 34 (25 Connected + 9 older untouched New Leads with truthful "New Lead" label)
    //   - Zero overlap, zero fake activities created
    const activityCountBeforeSplit = activities.length;
    const splitToday = await enquiryService.getLeadQualificationOverview(adminActor, {
      newLeadsPeriod: "today",
      limit: 100,
    });
    assert.equal(splitToday.success, true);
    assert.ok(splitToday.data && splitToday.data.matrixColdRow && splitToday.data.matrixPercentValues);
    const spIdx = (pct: number) => splitToday.data!.matrixPercentValues!.indexOf(pct);
    assert.equal(splitToday.data.matrixColdCount, 35, "Total Cold must stay 35 under newLeadsPeriod='today'");
    assert.equal(splitToday.data.matrixWarmCount, 52, "Warm must remain unchanged at 52");
    assert.equal(splitToday.data.matrixHotCount, 19, "Hot must remain unchanged at 19");
    assert.equal(splitToday.data.completedDealsCount, 4, "Completed must remain unchanged at 4");
    assert.equal(splitToday.data.matrixColdRow.values[spIdx(0)], 1, "Cold 0% must match today's 1 New Lead");
    assert.equal(splitToday.data.matrixColdRow.values[spIdx(10)], 34, "Cold 10% must hold 25 Connected + 9 older untouched");
    const split0 = await enquiryService.getLeadQualificationOverview(adminActor, {
      newLeadsPeriod: "today",
      category: "COLD",
      matrixProgress: 0,
      limit: 100,
    });
    const split10 = await enquiryService.getLeadQualificationOverview(adminActor, {
      newLeadsPeriod: "today",
      category: "COLD",
      matrixProgress: 10,
      limit: 100,
    });
    const s0Ids = new Set((split0.data?.prospects || []).map((p) => p.enquiryId));
    const s10Ids = new Set((split10.data?.prospects || []).map((p) => p.enquiryId));
    assert.equal(s0Ids.size, 1);
    assert.equal(s10Ids.size, 34);
    for (const id of s0Ids) assert.ok(!s10Ids.has(id), "0% and 10% must not overlap");
    const olderUntouchedIn10 = (split10.data?.prospects || []).filter((p) => p.currentStageCode === "NEW_LEAD");
    assert.equal(olderUntouchedIn10.length, 9, "All 9 older untouched leads appear in 10% with truthful New Lead stage");
    for (const p of olderUntouchedIn10) {
      assert.equal(p.currentStageLabel, "New Lead");
      assert.equal(p.matrixPercentage, 10);
    }
    assert.equal(activities.length, activityCountBeforeSplit, "No fake activities may be generated");
    pass("04B. newLeadsPeriod='today' splits Cold cleanly (0%=1, 10%=34, Total=35), preserves Warm/Hot/truthful New Lead label");

    // 5. Pipeline <-> Matrix 1:1 stage count parity
    const summary = await enquiryService.getDashboardSummary(adminActor);
    assert.equal(summary.success, true);
    const cp = (summary.data as any).currentPipeline;
    const idxOf = (pct: number) => fdPctValues.indexOf(pct);
    assert.equal(cp.connected, fdColdRow.values[idxOf(10)], "Connected must match Cold 10%");
    assert.equal(cp.detailsShared, fdWarmRow.values[idxOf(20)], "Details Shared must match Warm 20%");
    assert.equal(cp.meetingPlanned, fdWarmRow.values[idxOf(30)], "Meeting Planned must match Warm 30%");
    assert.equal(cp.meetingDone, fdHotRow.values[idxOf(40)], "Meeting Done must match Hot 40%");
    assert.equal(cp.siteVisitPlanned, fdWarmRow.values[idxOf(50)], "Site Visit Planned must match Warm 50%");
    assert.equal(cp.siteVisitDone, fdHotRow.values[idxOf(60)], "Site Visit Done must match Hot 60%");
    assert.equal(cp.negotiation, fdHotRow.values[idxOf(80)], "Negotiation must match Hot 80%");
    assert.equal(cp.dealDone, fd.completedDealsCount, "Deal Done must match Completed 100%");
    pass("05. Pipeline Overview and Qualification Matrix match 1:1 across all 8 shared stages");

    // 6. All 5 roles reconcile with non-empty explicit expected IDs & zero unexplained difference
    for (const [roleLabel, actor, expectedOwners] of [
      ["MANAGER", mgr1Actor, new Set([mgr1Id.toString(), tl1Id.toString(), sales1Id.toString(), sales2Id.toString()])],
      ["TEAM_LEADER", tl1Actor, new Set([tl1Id.toString(), sales1Id.toString(), sales2Id.toString()])],
      ["SALES", sales1Actor, new Set([sales1Id.toString()])],
    ] as const) {
      const expectedTotal = enquiries.filter((e) => expectedOwners.has(toStr(e.assignedTo))).length;
      assert.ok(expectedTotal > 0, `${roleLabel} fixture must own > 0 enquiries`);
      const r = await enquiryService.getLeadQualificationOverview(actor, { limit: 200 });
      assert.equal(r.success, true, `${roleLabel} failed`);
      assert.ok(r.data && r.data.reconciliation, `${roleLabel} reconciliation missing`);
      assert.equal(
        r.data.reconciliation.totalExaminedLeads,
        expectedTotal,
        `${roleLabel} examined count must equal exact owned enquiries (never silently 0)`,
      );
      assert.equal(r.data.reconciliation.unexplainedDifference, 0, `${roleLabel} unexplainedDifference must be 0`);
      assert.equal(r.data.reconciliation.duplicateIdsCount, 0, `${roleLabel} duplicateIdsCount must be 0`);
      pass(`06. ${roleLabel} role reconciles cleanly (total=${r.data.reconciliation.totalExaminedLeads}, diff=0)`);
    }

    const mmSections = await mmService.getDashboardSections(mmActor, { period: "today" });
    assert.equal(mmSections.qualification.totalCold, 35, "MM preserves full Cold=35");
    assert.equal(mmSections.qualification.matrix.COLD[0], 1, "MM Cold 0% matches today's 1 New Lead");
    assert.equal(mmSections.qualification.matrix.COLD[10], 34, "MM Cold 10% includes 25 Connected + 9 older untouched");
    assert.equal(mmSections.qualification.totalWarm, 52, "MM ignores period='today' and returns full Warm=52");
    assert.equal(mmSections.qualification.totalHot, 19, "MM ignores period='today' and returns full Hot=19");
    assert.equal(mmSections.qualification.totalCompletedDeals, 4, "MM ignores period='today' and returns full Completed=4");
    pass("07. MARKETING_MANAGER splits Cold (0%=1, 10%=34, Total=35) and preserves Warm=52, Hot=19, Completed=4");

    console.log(`\nSummary: ${passed} passed, 0 failed\n`);
  } finally {
    if (origReadyDesc) {
      Object.defineProperty(mongoose.connection, "readyState", origReadyDesc);
    }
    invalidateUserDirectoryCache();
    (Enquiry as any).find = origEnqFind;
    (Enquiry as any).countDocuments = origEnqCount;
    (EnquiryActivity as any).find = origActFind;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).countDocuments = origTaskCount;
    (User as any).find = origUserFind;
    (User as any).countDocuments = origUserCount;
  }
}

runTests().catch((err) => {
  console.error("145-lead reconciliation suite FAILED:", err);
  process.exit(1);
});
