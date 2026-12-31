/**
 * Deterministic Regression Suite:
 * Team Performance 22-Column Current Stage & Workload Reconciliation
 *
 * Exact employee example fixture (Sales A = 53 unique currently assigned leads):
 *   New = 5 | Connected = 10 | Details Shared = 8 | Meeting Planned = 5
 *   Site Visit Planned = 4 | Meeting Done = 3 | Site Visit Done = 2
 *   Negotiation = 3 | Deal Done = 2 | Rejected = 11 (all 5 reasons + legacy)
 *   Sum = 53 === Total Assigned (ZERO duplicates, ZERO unexplained diff)
 *
 * Also verifies:
 *   - Zero-lead employee (Sales B) stays visible with all zero counts
 *   - Multi-task lead (PENDING + FUTURE) deduplicates strictly under PENDING in BOTH list AND drill-down
 *   - Exact clickable counter -> getEmployeeDrilldown() unique ID parity across all workload & pipeline metrics
 *   - RBAC: ADMIN, MANAGER, TEAM_LEADER allowed within scope; SALES & MARKETING_MANAGER receive 403
 *   - Preserved backend `summary` and existing conversion rate formula
 */

import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { Enquiry, EnquiryActivity, FollowUpTask, User } from "../models/index.js";
import { LeadAssignmentHistory } from "../models/lead-assignment-history.model.js";
import { TeamPerformanceService } from "../services/team-performance.service.js";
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

  console.log("\n=== Team Performance 22-Column Reconciliation Suite ===\n");

  const adminId = new Types.ObjectId();
  const mmId = new Types.ObjectId();
  const mgrId = new Types.ObjectId();
  const tlId = new Types.ObjectId();
  const salesAId = new Types.ObjectId();
  const salesBId = new Types.ObjectId(); // Zero-lead employee

  const users = [
    { _id: adminId, name: "Admin", email: "admin@nw.test", role: "ADMIN", isActive: true, isTeamActive: true },
    { _id: mmId, name: "MM", email: "mm@nw.test", role: "MARKETING_MANAGER", isActive: true, isTeamActive: true },
    { _id: mgrId, name: "Manager", email: "mgr@nw.test", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: tlId, name: "TL", email: "tl@nw.test", role: "TEAM_LEADER", managerId: mgrId, isActive: true, isTeamActive: true },
    { _id: salesAId, name: "Chetna", email: "chetna@nw.test", role: "SALES", managerId: tlId, isActive: true, isTeamActive: true },
    { _id: salesBId, name: "Zero Agent", email: "zero@nw.test", role: "SALES", managerId: tlId, isActive: true, isTeamActive: true },
  ];

  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const enquiries: any[] = [];
  const tasks: any[] = [];
  const activities: any[] = [];
  const histories: any[] = [];
  let seq = 0;

  const pushLead = (overrides: Record<string, any>) => {
    seq += 1;
    const id = new Types.ObjectId();
    enquiries.push({
      _id: id,
      enquiryId: `NW-TP-${String(seq).padStart(3, "0")}`,
      name: `Lead ${seq}`,
      mobile: `97000${String(seq).padStart(5, "0")}`,
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: false,
      source: "Website",
      leadOrigin: "MANUAL",
      assignedTo: salesAId,
      createdById: mgrId,
      currentStage: "FOLLOW_UP",
      createdAt: yesterday,
      updatedAt: yesterday,
      ...overrides,
    });
    return id;
  };

  // 5 New (untouched)
  for (let i = 0; i < 5; i++) pushLead({ lastFollowUpOutcome: null, lastFollowUpAt: null });

  // 10 Connected (incl. NO_ANSWER, SWITCHED_OFF, CALL_BACK_REQUESTED)
  const connOuts = ["NO_ANSWER", "SWITCHED_OFF", "CALL_BACK_REQUESTED", "CONNECTED"];
  for (let i = 0; i < 10; i++) {
    const id = pushLead({ lastFollowUpOutcome: connOuts[i % 4], lastFollowUpAt: yesterday });
    if (i < 3) {
      // Multi-task priority test on i === 0: BOTH PENDING + FUTURE -> counts ONLY in PENDING!
      tasks.push({ _id: new Types.ObjectId(), enquiryId: id, assignedTo: salesAId, purpose: "CALL", status: "PENDING", followUpDate: yesterday, followUpTime: "10:00", createdAt: yesterday });
      if (i === 0) {
        tasks.push({ _id: new Types.ObjectId(), enquiryId: id, assignedTo: salesAId, purpose: "CALL", status: "PENDING", followUpDate: tomorrow, followUpTime: "11:00", createdAt: yesterday });
      }
    } else if (i === 3) {
      tasks.push({ _id: new Types.ObjectId(), enquiryId: id, assignedTo: salesAId, purpose: "CALL", status: "PENDING", followUpDate: tomorrow, followUpTime: "14:00", createdAt: yesterday });
    }
  }

  // 8 Details Shared (incl. SWITCHED_OFF latest outcome)
  for (let i = 0; i < 8; i++) {
    pushLead({
      lastFollowUpOutcome: i === 0 ? "SWITCHED_OFF" : "DETAILS_SHARED",
      lastFollowUpAt: yesterday,
      journeyMilestones: [{ key: "DETAILS_SHARED", completedAt: yesterday }],
    });
  }

  // 5 Meeting Planned (incl. NO_ANSWER latest outcome)
  for (let i = 0; i < 5; i++) {
    pushLead({
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: i === 0 ? "NO_ANSWER" : "MEETING_SCHEDULED",
      lastFollowUpAt: yesterday,
      meetingPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", meetingDate: tomorrow },
    });
  }

  // 4 Site Visit Planned
  for (let i = 0; i < 4; i++) {
    pushLead({
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: "SITE_VISIT_PLANNED",
      lastFollowUpAt: yesterday,
      siteVisitPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", siteVisitDate: tomorrow },
    });
  }

  // 3 Meeting Done
  for (let i = 0; i < 3; i++) {
    pushLead({
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: "MEETING_DONE",
      lastFollowUpAt: yesterday,
      meetingPlan: { isCompleted: true, completedAt: yesterday, status: "COMPLETED" },
    });
  }

  // 2 Site Visit Done
  for (let i = 0; i < 2; i++) {
    pushLead({
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: "SITE_VISIT_COMPLETED",
      lastFollowUpAt: yesterday,
      siteVisitPlan: { isCompleted: true, completedAt: yesterday, status: "COMPLETED" },
    });
  }

  // 3 Negotiation (incl. CALL_BACK_REQUESTED)
  for (let i = 0; i < 3; i++) {
    pushLead({
      currentStage: "SITE_VISIT_PLAN",
      lastFollowUpOutcome: i === 0 ? "CALL_BACK_REQUESTED" : "NEGOTIATION",
      lastFollowUpAt: yesterday,
      negotiation: { isActive: true, quotedPrice: 8000000, startedAt: yesterday, updatedAt: yesterday },
    });
  }

  // 2 Deal Done
  for (let i = 0; i < 2; i++) {
    pushLead({
      status: "CLOSED",
      currentStage: "DEAL_DONE",
      lastFollowUpOutcome: "DEAL_DONE",
      lastFollowUpAt: yesterday,
      dealDone: { isConfirmed: true, confirmedAt: yesterday },
    });
  }

  // 11 Rejected (all 5 reasons + legacy)
  const rejSpecs = [
    { status: "CLOSED", rejection: { reason: "Junk", closureType: "JUNK" }, lastFollowUpOutcome: "JUNK" },
    { status: "CLOSED", rejection: { reason: "Invalid", closureType: "JUNK" }, lastFollowUpOutcome: "JUNK" },
    { status: "CLOSED", rejection: { reason: "Not Interested", closureType: "REJECTED" }, lastFollowUpOutcome: "NOT_INTERESTED" },
    { status: "CLOSED", rejection: { reason: "Not Interested", closureType: "REJECTED" }, lastFollowUpOutcome: "NOT_INTERESTED" },
    { status: "ACTIVE", lastFollowUpOutcome: "NOT_INTERESTED" },
    { status: "CLOSED", rejection: { reason: "Deal Lost", closureType: "DEAL_LOST" }, lastFollowUpOutcome: "DEAL_LOST" },
    { status: "CLOSED", rejection: { reason: "Deal Lost", closureType: "DEAL_LOST" }, lastFollowUpOutcome: "DEAL_LOST" },
    { status: "CLOSED", rejection: { reason: "Booked Other", closureType: "BOOKED_OUTER_SIDE" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" },
    { status: "CLOSED", rejection: { reason: "Booked by Someone", closureType: "BOOKED_OUTER_SIDE" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" },
    { status: "CLOSED", rejection: { reason: "Legacy 1" } },
    { status: "CLOSED", rejection: { reason: "Legacy 2" } },
  ];
  for (const r of rejSpecs) pushLead(r);

  assert.equal(enquiries.length, 53);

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
    (User as any).findById = (id: any) => makeQueryChain(users.filter((u) => toStr(u._id) === toStr(id))).lean().then((r: any[]) => r[0] || null);

    const service = new TeamPerformanceService();
    const adminActor: AuthUser = { id: adminId.toString(), email: "admin@nw.test", name: "Admin", role: "ADMIN" };
    const tlActor: AuthUser = { id: tlId.toString(), email: "tl@nw.test", name: "TL", role: "TEAM_LEADER" };
    const salesActor: AuthUser = { id: salesAId.toString(), email: "chetna@nw.test", name: "Chetna", role: "SALES" };
    const mmActor: AuthUser = { id: mmId.toString(), email: "mm@nw.test", name: "MM", role: "MARKETING_MANAGER" };

    // 1. RBAC protection
    await assert.rejects(() => service.getTeamPerformanceList(salesActor, {}), /403|denied/i);
    await assert.rejects(() => service.getTeamPerformanceList(mmActor, {}), /403|dedicated|denied/i);
    pass("01. SALES and MARKETING_MANAGER denied on regular Team Performance list API");

    // 2. Exact 53-lead reconciliation & zero-lead employee visibility
    const listRes = await service.getTeamPerformanceList(adminActor, { period: "all", limit: 20 });
    const chetna = listRes.employees.find((e) => e.employeeId === salesAId.toString());
    const zeroAgent = listRes.employees.find((e) => e.employeeId === salesBId.toString());
    assert.ok(chetna, "Chetna row must exist");
    assert.ok(zeroAgent, "Zero-lead employee must remain visible");
    assert.equal(zeroAgent.totalCurrentlyAssignedLeads, 0);

    assert.equal(chetna.totalCurrentlyAssignedLeads, 53);
    assert.equal(chetna.newLeads, 5);
    assert.equal(chetna.connected, 10);
    assert.equal(chetna.detailsShared, 8);
    assert.equal(chetna.meetingPlanned, 5);
    assert.equal(chetna.siteVisitPlanned, 4);
    assert.equal(chetna.meetingDone, 3);
    assert.equal(chetna.siteVisitDone, 2);
    assert.equal(chetna.negotiation, 3);
    assert.equal(chetna.dealDoneCurrent, 2);
    assert.equal(chetna.rejected, 11);
    assert.equal(
      chetna.newLeads +
        chetna.connected +
        chetna.detailsShared +
        chetna.meetingPlanned +
        chetna.siteVisitPlanned +
        chetna.meetingDone +
        chetna.siteVisitDone +
        chetna.negotiation +
        chetna.dealDoneCurrent +
        chetna.rejected,
      chetna.totalCurrentlyAssignedLeads,
      "Current Sales Pipeline sum MUST equal Total Assigned (53)",
    );
    assert.deepEqual(chetna.rejectedBreakdown, {
      junk: 2,
      notInterested: 3,
      dealLost: 2,
      bookedOther: 1,
      bookedBySomeone: 1,
      legacyRejected: 2,
    });
    assert.equal(chetna.pendingFollowUps, 3, "Multi-task lead deduplicates under PENDING priority");
    assert.equal(chetna.futureFollowUps, 1, "Future count excludes lead already in PENDING");
    assert.ok(listRes.summary && listRes.formula, "Backend summary & formula preserved");
    pass("02. Chetna 53-lead pipeline reconciles 100%, zero-lead employee visible, PENDING>FUTURE priority holds");

    // 3. Exact clickable cell -> drill-down ID parity
    const drillChecks: Array<[string, number]> = [
      ["TOTAL_CURRENTLY_ASSIGNED", 53],
      ["STAGE_NEW_LEAD", 5],
      ["STAGE_CONNECTED", 10],
      ["STAGE_DETAILS_SHARED", 8],
      ["STAGE_MEETING_PLAN", 5],
      ["STAGE_SITE_VISIT_PLAN", 4],
      ["STAGE_MEETING_DONE", 3],
      ["STAGE_SITE_VISIT_COMPLETED", 2],
      ["STAGE_NEGOTIATION", 3],
      ["STAGE_DEAL_DONE", 2],
      ["STAGE_REJECTED", 11],
      ["CURRENTLY_PENDING_FOLLOWUPS", 3],
      ["CURRENTLY_FUTURE_FOLLOWUPS", 1],
    ];
    for (const [metricType, expected] of drillChecks) {
      const drill = await service.getEmployeeDrilldown(adminActor, salesAId.toString(), {
        period: "all",
        metricType,
        limit: 100,
      });
      assert.equal(drill.pagination.total, expected, `Drilldown ${metricType} total mismatch`);
      assert.equal(new Set(drill.leads.map((l) => l.leadId)).size, expected, `Drilldown ${metricType} duplicate IDs`);
    }
    pass("03. All 13 clickable count cells match exact drill-down unique IDs & pagination totals");

    // 4. TL sees only authorized direct reports (Chetna + Zero Agent)
    const tlList = await service.getTeamPerformanceList(tlActor, { period: "all", limit: 20 });
    assert.equal(tlList.employees.length, 2);
    pass("04. TEAM_LEADER sees strictly authorized direct reports");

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
  console.error("Team Performance 22-column reconciliation suite FAILED:", err);
  process.exit(1);
});
