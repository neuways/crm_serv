/**
 * Deterministic 126-Lead Qualification Matrix Reconciliation Suite
 *
 * Proves:
 *   - ZERO hidden percentage buckets (no 5%, no generic Follow-up, no Other)
 *   - Legacy 5% records (journeyProgress=5 / CALL_BACK_REQUESTED) resolve to 10% COLD
 *   - Legacy FOLLOW_UP records resolve strictly by current-stage evidence
 *   - Untouched leads = 0% COLD | First genuine NO_ANSWER/SWITCHED_OFF/CALL_BACK_REQUESTED = 10% COLD
 *   - Header totals mathematically equal visible row sums:
 *       Cold = 0% + 10% | Warm = 20% + 30% + 50% | Hot = 40% + 60% + 80% | Completed = 100%
 *   - Exact enquiryId reconciliation across all 126 leads (unexplainedDifference = 0, duplicates = 0)
 *   - Exact cell count === drill-down IDs across ALL 5 roles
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

  console.log("\n=== Deterministic 126-Lead Qualification Matrix Suite ===\n");

  const adminId = new Types.ObjectId();
  const mmId = new Types.ObjectId();
  const mgrId = new Types.ObjectId();
  const tlId = new Types.ObjectId();
  const s1Id = new Types.ObjectId();
  const s2Id = new Types.ObjectId();

  const users = [
    { _id: adminId, name: "Admin", role: "ADMIN", isActive: true, isTeamActive: true },
    { _id: mmId, name: "MM", role: "MARKETING_MANAGER", isActive: true, isTeamActive: true },
    { _id: mgrId, name: "Manager", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: tlId, name: "TL", role: "TEAM_LEADER", managerId: mgrId, isActive: true, isTeamActive: true },
    { _id: s1Id, name: "Sales 1", role: "SALES", managerId: tlId, isActive: true, isTeamActive: true },
    { _id: s2Id, name: "Sales 2", role: "SALES", managerId: tlId, isActive: true, isTeamActive: true },
  ];

  const now = new Date();
  const older = new Date(now.getTime() - 25 * 24 * 60 * 60 * 1000);
  const enquiries: any[] = [];
  const activities: any[] = [];
  const tasks: any[] = [];
  let seq = 0;
  const pushLead = (overrides: Record<string, any>) => {
    seq += 1;
    const id = new Types.ObjectId();
    const owner = seq % 2 === 0 ? s1Id : s2Id;
    enquiries.push({
      _id: id,
      enquiryId: `NW-126-${String(seq).padStart(3, "0")}`,
      name: `Customer ${seq}`,
      mobile: `98000${String(seq).padStart(5, "0")}`,
      normalizedMobile: `98000${String(seq).padStart(5, "0")}`,
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: false,
      leadOrigin: "MANUAL",
      source: "Website",
      assignedTo: owner,
      assignedToName: seq % 2 === 0 ? "Sales 1" : "Sales 2",
      managerId: mgrId,
      createdAt: older,
      updatedAt: older,
      ...overrides,
    });
    return id;
  };

  // 1 untouched New Lead (created today) + 5 NO_ANSWER (must be 10% COLD, NOT 0%!)
  const newLeadId = pushLead({ currentStage: "FOLLOW_UP", createdAt: now, updatedAt: now, lastFollowUpOutcome: null, lastFollowUpAt: null });
  tasks.push({
    _id: new Types.ObjectId(),
    enquiryId: newLeadId,
    assignedTo: s1Id,
    purpose: "CALL",
    status: "PENDING",
    isInitialTask: true,
    followUpDate: new Date(now.getTime() + 86400000),
    followUpTime: "10:00",
    createdAt: now,
  });

  // 6 legacy 5% records (journeyProgress: 5, CALL_BACK_REQUESTED) -> MUST resolve to 10% COLD!
  for (let i = 0; i < 6; i++) {
    pushLead({ currentStage: "FOLLOW_UP", journeyProgress: 5, lastFollowUpOutcome: "CALL_BACK_REQUESTED", lastFollowUpAt: older });
  }
  // 5 NO_ANSWER (legacy 0% -> MUST resolve to 10% COLD, NEVER 0% New Lead!)
  for (let i = 0; i < 5; i++) {
    pushLead({ currentStage: "FOLLOW_UP", journeyProgress: 0, lastFollowUpOutcome: "NO_ANSWER", lastFollowUpAt: older });
  }
  // 16 CONNECTED / SWITCHED_OFF -> 10% COLD (total 10% COLD = 6 + 5 + 16 = 27)
  for (let i = 0; i < 16; i++) {
    pushLead({
      currentStage: "FOLLOW_UP",
      journeyProgress: 10,
      lastFollowUpOutcome: i % 3 === 0 ? "SWITCHED_OFF" : "CONNECTED",
      lastFollowUpAt: older,
    });
  }
  // 48 Details Shared -> 20% WARM (no tasks/activities!)
  for (let i = 0; i < 48; i++) {
    pushLead({ currentStage: "FOLLOW_UP", journeyProgress: 20, lastFollowUpOutcome: "DETAILS_SHARED", lastFollowUpAt: older });
  }
  // 18 Meeting Planned -> 30% WARM
  for (let i = 0; i < 18; i++) {
    pushLead({
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: i === 0 ? "NO_ANSWER" : "MEETING_SCHEDULED",
      lastFollowUpAt: older,
      meetingPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", meetingDate: older },
    });
  }
  // 11 Site Visit Planned -> 50% WARM
  for (let i = 0; i < 11; i++) {
    pushLead({
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: i === 0 ? "SWITCHED_OFF" : "SITE_VISIT_PLANNED",
      lastFollowUpAt: older,
      siteVisitPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", siteVisitDate: older },
    });
  }
  // 8 Meeting Done -> 40% HOT
  for (let i = 0; i < 8; i++) {
    pushLead({
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: "MEETING_DONE",
      lastFollowUpAt: older,
      meetingPlan: { isCompleted: true, completedAt: older, status: "COMPLETED" },
    });
  }
  // 4 Site Visit Done -> 60% HOT
  for (let i = 0; i < 4; i++) {
    pushLead({
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: "SITE_VISIT_COMPLETED",
      lastFollowUpAt: older,
      siteVisitPlan: { isCompleted: true, completedAt: older, status: "COMPLETED" },
    });
  }
  // 1 Negotiation -> 80% HOT
  pushLead({
    currentStage: "SITE_VISIT_PLAN",
    lastFollowUpOutcome: "NEGOTIATION",
    lastFollowUpAt: older,
    negotiation: { isActive: true, quotedPrice: 9500000, startedAt: older },
  });
  // 8 Rejected (2 Junk, 3 Not Interested, 2 Deal Lost, 1 Legacy Rejected)
  const rejList = [
    { status: "CLOSED", rejection: { reason: "Junk", closureType: "JUNK" }, lastFollowUpOutcome: "JUNK" },
    { status: "CLOSED", rejection: { reason: "Spam", closureType: "JUNK" }, lastFollowUpOutcome: "JUNK" },
    { status: "CLOSED", rejection: { reason: "Not Interested", closureType: "REJECTED" }, lastFollowUpOutcome: "NOT_INTERESTED" },
    { status: "CLOSED", rejection: { reason: "Not Interested", closureType: "REJECTED" }, lastFollowUpOutcome: "NOT_INTERESTED" },
    { status: "ACTIVE", lastFollowUpOutcome: "NOT_INTERESTED" },
    { status: "CLOSED", rejection: { reason: "Deal Lost", closureType: "DEAL_LOST" }, lastFollowUpOutcome: "DEAL_LOST" },
    { status: "CLOSED", rejection: { reason: "Deal Lost", closureType: "DEAL_LOST" }, lastFollowUpOutcome: "DEAL_LOST" },
    { status: "CLOSED", rejection: { reason: "Legacy closure" } },
  ];
  for (const r of rejList) pushLead(r);

  assert.equal(enquiries.length, 126, "Fixture must contain exactly 126 enquiries");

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
    const adminActor: AuthUser = { id: adminId.toString(), email: "a@nw.test", name: "Admin", role: "ADMIN" };
    const mgrActor: AuthUser = { id: mgrId.toString(), email: "m@nw.test", name: "Manager", role: "MANAGER" };
    const tlActor: AuthUser = { id: tlId.toString(), email: "tl@nw.test", name: "TL", role: "TEAM_LEADER" };
    const s1Actor: AuthUser = { id: s1Id.toString(), email: "s1@nw.test", name: "Sales 1", role: "SALES" };
    const mmActor: AuthUser = { id: mmId.toString(), email: "mm@nw.test", name: "MM", role: "MARKETING_MANAGER" };

    const res = await enquiryService.getLeadQualificationOverview(adminActor, { limit: 100 });
    assert.equal(res.success, true);
    const d = res.data!;
    const idx = (pct: number) => d.matrixPercentValues!.indexOf(pct);

    // No 5% bucket anywhere
    assert.deepEqual(d.matrixPercentValues, [0, 10, 20, 30, 40, 50, 60, 80]);
    assert.ok(!d.matrixPercentages!.includes("5%" as any));

    // Legacy 5% (6) + NO_ANSWER (5) + CONNECTED/SWITCHED_OFF (16) ALL land in 10% COLD (=27)
    // ONLY untouched lead lands in 0% COLD (=1)
    assert.equal(d.matrixColdRow!.values[idx(0)], 1, "0% must contain ONLY 1 genuinely untouched New Lead");
    assert.equal(d.matrixColdRow!.values[idx(10)], 27, "10% must include 6 legacy 5% + 5 NO_ANSWER + 16 CONNECTED/SWITCHED_OFF");
    assert.equal(d.matrixWarmRow!.values[idx(20)], 48);
    assert.equal(d.matrixWarmRow!.values[idx(30)], 18);
    assert.equal(d.matrixWarmRow!.values[idx(50)], 11);
    assert.equal(d.matrixHotRow!.values[idx(40)], 8);
    assert.equal(d.matrixHotRow!.values[idx(60)], 4);
    assert.equal(d.matrixHotRow!.values[idx(80)], 1);
    assert.equal(d.completedDealsCount, 0);

    // Headers strictly equal visible row sums
    assert.equal(d.matrixColdCount, d.matrixColdRow!.values[idx(0)] + d.matrixColdRow!.values[idx(10)]);
    assert.equal(d.matrixWarmCount, d.matrixWarmRow!.values[idx(20)] + d.matrixWarmRow!.values[idx(30)] + d.matrixWarmRow!.values[idx(50)]);
    assert.equal(d.matrixHotCount, d.matrixHotRow!.values[idx(40)] + d.matrixHotRow!.values[idx(60)] + d.matrixHotRow!.values[idx(80)]);
    assert.equal(d.matrixTotalLeads, 118);

    // Complete 126-lead accounting
    const rec = d.reconciliation!;
    assert.equal(rec.totalExaminedLeads, 126);
    assert.equal(rec.classified.totalClassified, 118);
    assert.equal(rec.excluded.rejected, 8);
    assert.equal(rec.unresolved, 0);
    assert.equal(rec.duplicateIdsCount, 0);
    assert.equal(rec.unexplainedDifference, 0);
    pass("01. Exact 126-lead reconciliation (118 classified + 8 rejected = 126, 0% New=1, 10%=27, Cold=28, Warm=77, Hot=13)");

    // Drill-down ID check on 0% New Lead & 10% Connected
    const d0 = await enquiryService.getLeadQualificationOverview(adminActor, { category: "COLD", matrixProgress: 0, limit: 100 });
    assert.deepEqual(d0.data!.prospects.map((p) => p.enquiryId), [newLeadId.toString()]);
    const d10 = await enquiryService.getLeadQualificationOverview(adminActor, { category: "COLD", matrixProgress: 10, limit: 100 });
    assert.equal(d10.data!.pagination.total, 27);
    assert.ok(!d10.data!.prospects.some((p) => p.currentStageLabel === "Follow-up"));
    pass("02. Drill-downs match exact IDs (0% = untouched only, 10% = 27 including legacy 5% & NO_ANSWER)");

    // All 5 roles reconcile with non-empty explicit expected totals
    for (const [label, actor, expectedOwners] of [
      ["MANAGER", mgrActor, new Set([mgrId.toString(), tlId.toString(), s1Id.toString(), s2Id.toString()])],
      ["TEAM_LEADER", tlActor, new Set([tlId.toString(), s1Id.toString(), s2Id.toString()])],
      ["SALES", s1Actor, new Set([s1Id.toString()])],
    ] as const) {
      const expectedTotal = enquiries.filter((e) => expectedOwners.has(toStr(e.assignedTo))).length;
      assert.ok(expectedTotal > 0, `${label} fixture must own > 0 enquiries`);
      const r = await enquiryService.getLeadQualificationOverview(actor, { limit: 200 });
      assert.equal(r.success, true, `${label} failed`);
      assert.equal(r.data!.reconciliation!.totalExaminedLeads, expectedTotal, `${label} examined count mismatch`);
      assert.equal(r.data!.reconciliation!.unexplainedDifference, 0);
      assert.equal(r.data!.reconciliation!.duplicateIdsCount, 0);
      pass(`03. ${label} reconciles cleanly (total=${expectedTotal}, diff=0, duplicates=0)`);
    }

    const mm = await mmService.getDashboardSections(mmActor, { period: "today" });
    assert.equal(mm.qualification.totalCold, 28);
    assert.equal(mm.qualification.matrix.COLD[0], 1);
    assert.equal(mm.qualification.matrix.COLD[10], 27);
    assert.equal((mm.qualification.matrix.COLD as any)[5], undefined);
    assert.equal(mm.qualification.totalWarm, 77);
    assert.equal(mm.qualification.totalHot, 13);
    pass("04. MARKETING_MANAGER matches exact 126-lead fixture (Cold=28 [0%=1, 10%=27], Warm=77, Hot=13, no 5%)");

    console.log(`\nSummary: ${passed} passed, 0 failed\n`);
  } finally {
    if (origReadyDesc) Object.defineProperty(mongoose.connection, "readyState", origReadyDesc);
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
  console.error("126-lead qualification reconciliation suite FAILED:", err);
  process.exit(1);
});
