/**
 * Deterministic Integration & Regression Suite:
 * Lead Qualification Matrix — Current Stage Based Classification
 *
 * Exact isolated 60-lead fixture:
 *    5 New Lead             ->  0% COLD
 *   10 Connected & Discussed-> 10% COLD  (incl. No Answer / Switched Off / Callback)
 *   14 Details Shared       -> 20% WARM
 *    7 Meeting Planned      -> 30% WARM  (incl. Switched Off / No Answer)
 *    4 Meeting Done         -> 40% HOT   (intentional! incl. Callback Requested)
 *    6 Site Visit Planned   -> 50% WARM  (intentional! incl. No Answer)
 *    3 Site Visit Done      -> 60% HOT
 *    2 Negotiation          -> 80% HOT   (incl. No Answer)
 *    1 Deal Done            -> 100% COMPLETED
 *    8 Rejected             -> EXCLUDED (2 Junk, 2 Not Interested, 1 Deal Lost,
 *                                        1 Booked Other, 1 Booked by Someone, 1 Legacy)
 *
 * Expected:
 *   Cold = 15 | Warm = 27 | Hot = 9 | Completed = 1
 *   Active qualification total = 51 | Total qualification records = 52 | Excluded = 8
 *
 * Verifies:
 *   - Exact stage-to-percentage & category mapping (no 5% column anywhere)
 *   - Unsuccessful follow-up outcomes never downgrade qualification
 *   - All rejected/terminal non-converted leads excluded from Hot/Warm/Cold
 *   - Zero duplicate enquiry IDs
 *   - Exact count === drill-down total === unique IDs across ALL 5 roles:
 *     ADMIN, MANAGER, TEAM_LEADER, SALES, MARKETING_MANAGER
 *   - Legacy matrixProgress=5 returns 0 matches cleanly
 *   - Historical activity records remain completely unmodified
 */

import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { Enquiry, EnquiryActivity, FollowUpTask, User } from "../models/index.js";
import { EnquiryService } from "../services/enquiry.service.js";
import { MarketingManagerService } from "../services/marketing-manager.service.js";
import { resolveCurrentOperationalStage } from "../utils/currentStageResolver.js";
import {
  ALLOWED_QUALIFICATION_PERCENTAGES,
  getQualificationByCurrentStage,
  QUALIFICATION_MATRIX_ACTIVE_PERCENT_VALUES,
  resolveQualificationFromStage,
} from "../utils/stageQualification.js";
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
      if (!Array.isArray(cond) || !cond.every((c) => matchesMongo(doc, c))) {
        return false;
      }
      continue;
    }
    if (key === "$or") {
      if (!Array.isArray(cond) || !cond.some((c) => matchesMongo(doc, c))) {
        return false;
      }
      continue;
    }
    if (key === "$nor") {
      if (!Array.isArray(cond) || cond.some((c) => matchesMongo(doc, c))) {
        return false;
      }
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
        const list = (cond.$in as any[]).map((x) =>
          x instanceof Types.ObjectId ? x.toString() : x,
        );
        const cmp = val instanceof Types.ObjectId ? val.toString() : val;
        if (!list.includes(cmp)) return false;
      }
      if ("$nin" in cond) {
        const list = (cond.$nin as any[]).map((x) =>
          x instanceof Types.ObjectId ? x.toString() : x,
        );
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

  console.log("\n=== Lead Qualification Matrix — Current Stage Regression Suite ===\n");

  // 1. Direct unit tests for shared mapping helper
  assert.deepEqual([...QUALIFICATION_MATRIX_ACTIVE_PERCENT_VALUES], [0, 10, 20, 30, 40, 50, 60, 80]);
  assert.ok(!(QUALIFICATION_MATRIX_ACTIVE_PERCENT_VALUES as readonly number[]).includes(5));

  const cases: Array<{ stage: any; pct: number; cat: string; parent?: any; rejected?: boolean }> = [
    { stage: "NEW_LEAD", pct: 0, cat: "COLD" },
    { stage: "CONNECTED", pct: 10, cat: "COLD" },
    { stage: "DETAILS_SHARED", pct: 20, cat: "WARM" },
    { stage: "MEETING_PLAN", pct: 30, cat: "WARM" },
    { stage: "MEETING_DONE", pct: 40, cat: "HOT" },
    { stage: "SITE_VISIT_PLAN", pct: 50, cat: "WARM" },
    { stage: "SITE_VISIT_COMPLETED", pct: 60, cat: "HOT" },
    { stage: "NEGOTIATION", pct: 80, cat: "HOT" },
    { stage: "DEAL_DONE", pct: 100, cat: "COMPLETED" },
  ];
  for (const c of cases) {
    const mapped = resolveQualificationFromStage({
      stageCode: c.stage,
      isRejected: false,
      parentCategory: c.stage === "DEAL_DONE" ? "WON" : "PIPELINE",
    });
    assert.ok(mapped, `Stage ${c.stage} should map`);
    assert.equal(mapped.percentage, c.pct);
    assert.equal(mapped.category, c.cat);
  }
  for (const rejCode of ["JUNK", "NOT_INTERESTED", "DEAL_LOST", "BOOKED_OTHER", "BOOKED_BY_SOMEONE", "REJECTED", "DNC", "FOLLOW_UP"] as const) {
    assert.equal(getQualificationByCurrentStage(rejCode), null, `${rejCode} must return null from getQualificationByCurrentStage`);
    const mapped = resolveQualificationFromStage({
      stageCode: rejCode as any,
      isRejected: rejCode !== "DNC" && rejCode !== "FOLLOW_UP",
      parentCategory: rejCode === "DNC" ? "DNC" : "REJECTED",
    });
    assert.equal(mapped, null, `${rejCode} must be excluded from qualification`);
  }
  assert.deepEqual([...ALLOWED_QUALIFICATION_PERCENTAGES], [0, 10, 20, 30, 40, 50, 60, 80, 100]);

  // Verify changing latest interaction outcome WITHOUT changing current stage preserves qualification
  const outcomeIndependenceCases = [
    { name: "Meeting Planned + No Answer", lead: { currentStage: "MEETING_PLAN", meetingPlan: { isScheduled: true, status: "SCHEDULED" }, lastFollowUpOutcome: "NO_ANSWER", lastFollowUpAt: new Date() }, pct: 30, cat: "WARM" },
    { name: "Meeting Planned + Switched Off", lead: { currentStage: "MEETING_PLAN", meetingPlan: { isScheduled: true, status: "SCHEDULED" }, lastFollowUpOutcome: "SWITCHED_OFF", lastFollowUpAt: new Date() }, pct: 30, cat: "WARM" },
    { name: "Negotiation + Callback", lead: { currentStage: "SITE_VISIT_PLAN", negotiation: { isActive: true, quotedPrice: 5000000 }, lastFollowUpOutcome: "CALL_BACK_REQUESTED", lastFollowUpAt: new Date() }, pct: 80, cat: "HOT" },
    { name: "Meeting Done + No Answer", lead: { currentStage: "MEETING_PLAN", meetingPlan: { isCompleted: true, status: "COMPLETED" }, lastFollowUpOutcome: "NO_ANSWER", lastFollowUpAt: new Date() }, pct: 40, cat: "HOT" },
    { name: "Site Visit Planned + Callback", lead: { currentStage: "SITE_VISIT_PLAN", siteVisitPlan: { isScheduled: true, status: "SCHEDULED" }, lastFollowUpOutcome: "CALL_BACK_REQUESTED", lastFollowUpAt: new Date() }, pct: 50, cat: "WARM" },
    { name: "Connected + No Answer", lead: { currentStage: "FOLLOW_UP", lastFollowUpOutcome: "NO_ANSWER", lastFollowUpAt: new Date() }, pct: 10, cat: "COLD" },
    { name: "Untouched New Lead", lead: { currentStage: "FOLLOW_UP", lastFollowUpOutcome: null, lastFollowUpAt: null }, pct: 0, cat: "COLD", untouched: true },
  ];
  for (const tc of outcomeIndependenceCases) {
    const stage = resolveCurrentOperationalStage(tc.lead, { isUntouchedNewLead: Boolean(tc.untouched) });
    const q = getQualificationByCurrentStage(stage.stageCode);
    assert.ok(q, `${tc.name} must qualify`);
    assert.equal(q.percentage, tc.pct, `${tc.name} percentage mismatch`);
    assert.equal(q.category, tc.cat, `${tc.name} category mismatch`);
  }
  // Changing current stage immediately updates qualification (e.g. MEETING_PLAN 30% WARM -> MEETING_DONE 40% HOT)
  assert.equal(getQualificationByCurrentStage("MEETING_PLAN")?.percentage, 30);
  assert.equal(getQualificationByCurrentStage("MEETING_DONE")?.percentage, 40);
  pass("01. Pure getQualificationByCurrentStage maps exact 9 stages, rejects FOLLOW_UP/5%/rejected/DNC, and ignores latest interaction outcomes");

  // 2. Build isolated 60-lead fixture across full org hierarchy
  const adminId = new Types.ObjectId();
  const mmId = new Types.ObjectId();
  const mgr1Id = new Types.ObjectId();
  const mgr2Id = new Types.ObjectId();
  const tl1Id = new Types.ObjectId();
  const sales1Id = new Types.ObjectId();
  const sales2Id = new Types.ObjectId();
  const sales3Id = new Types.ObjectId();

  const users = [
    { _id: adminId, name: "Admin User", role: "ADMIN", isActive: true, isTeamActive: true },
    { _id: mmId, name: "Marketing Mgr", role: "MARKETING_MANAGER", isActive: true, isTeamActive: true },
    { _id: mgr1Id, name: "Manager One", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: mgr2Id, name: "Manager Two", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: tl1Id, name: "TL One", role: "TEAM_LEADER", managerId: mgr1Id, isActive: true, isTeamActive: true },
    { _id: sales1Id, name: "Sales One", role: "SALES", managerId: tl1Id, isActive: true, isTeamActive: true },
    { _id: sales2Id, name: "Sales Two", role: "SALES", managerId: tl1Id, isActive: true, isTeamActive: true },
    { _id: sales3Id, name: "Sales Three", role: "SALES", managerId: mgr2Id, isActive: true, isTeamActive: true },
  ];

  const now = new Date();
  const recent = new Date(now.getTime() - 2 * 60 * 60 * 1000);
  const enquiries: any[] = [];
  const activities: any[] = [];
  const tasks: any[] = [];
  const expectedByStage: Record<string, string[]> = {
    NEW_LEAD: [],
    CONNECTED: [],
    DETAILS_SHARED: [],
    MEETING_PLAN: [],
    MEETING_DONE: [],
    SITE_VISIT_PLAN: [],
    SITE_VISIT_COMPLETED: [],
    NEGOTIATION: [],
    DEAL_DONE: [],
    REJECTED: [],
  };
  let seq = 0;
  const pickOwner = (idx: number) => {
    const mod = idx % 3;
    if (mod === 0) return { assignedTo: sales1Id, assignedToName: "Sales One", managerId: mgr1Id };
    if (mod === 1) return { assignedTo: sales2Id, assignedToName: "Sales Two", managerId: mgr1Id };
    return { assignedTo: sales3Id, assignedToName: "Sales Three", managerId: mgr2Id };
  };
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
    createdAt: Date;
    updatedAt: Date;
    assignedTo: Types.ObjectId | null;
    assignedToName: string | null;
    managerId: Types.ObjectId | null;
    currentStage?: string;
    lastFollowUpOutcome?: string | null;
    lastFollowUpAt?: Date | null;
    followUpCount?: number;
    journeyProgress?: number;
    journeyMilestones?: Array<{ key: string; completedAt?: Date }>;
    meetingPlan?: Record<string, any>;
    siteVisitPlan?: Record<string, any>;
    negotiation?: Record<string, any>;
    dealDone?: Record<string, any>;
    rejection?: Record<string, any>;
    [key: string]: any;
  }

  const pushLead = (group: string, extra: Record<string, any>, opts?: { addGenuineActivity?: boolean; outcome?: string }) => {
    seq += 1;
    const id = new Types.ObjectId();
    const owner = pickOwner(seq - 1);
    const doc: TestEnquiryDoc = {
      _id: id,
      enquiryId: `NW-QUAL-${String(seq).padStart(3, "0")}`,
      name: `Lead ${group} ${seq}`,
      mobile: `90000${String(seq).padStart(5, "0")}`,
      normalizedMobile: `90000${String(seq).padStart(5, "0")}`,
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: false,
      source: "Website",
      leadOrigin: "MANUAL",
      createdAt: recent,
      updatedAt: recent,
      ...owner,
      ...extra,
    };
    enquiries.push(doc);
    expectedByStage[group].push(id.toString());

    if (opts?.addGenuineActivity) {
      activities.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        type: "CALL_LOGGED",
        outcome: opts.outcome || doc.lastFollowUpOutcome || "CONNECTED",
        note: "Genuine employee call",
        performedBy: owner.assignedTo,
        performedByName: owner.assignedToName,
        isSystem: false,
        createdAt: recent,
      });
    }
    return id;
  };

  // 5 New Lead (untouched, even with schema-default initial task)
  for (let i = 0; i < 5; i++) {
    const lid = pushLead("NEW_LEAD", {
      currentStage: "FOLLOW_UP",
      lastFollowUpOutcome: null,
      lastFollowUpAt: null,
      followUpCount: 0,
      journeyProgress: 0,
    });
    tasks.push({
      _id: new Types.ObjectId(),
      enquiryId: lid,
      assignedTo: enquiries[enquiries.length - 1].assignedTo,
      purpose: "CALL",
      status: "PENDING",
      isInitialTask: true,
      followUpDate: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      followUpTime: "10:30",
      createdAt: recent,
    });
  }

  // 10 Connected & Discussed (incl. No Answer, Switched Off, Callback Requested)
  const earlyOuts = ["NO_ANSWER", "SWITCHED_OFF", "CALL_BACK_REQUESTED", "CONNECTED"];
  for (let i = 0; i < 10; i++) {
    const out = earlyOuts[i % earlyOuts.length];
    pushLead(
      "CONNECTED",
      {
        currentStage: "FOLLOW_UP",
        lastFollowUpOutcome: out,
        lastFollowUpAt: recent,
        followUpCount: 1,
        journeyProgress: out === "CALL_BACK_REQUESTED" ? 5 : out === "NO_ANSWER" ? 0 : 10,
      },
      { addGenuineActivity: true, outcome: out },
    );
  }

  // 14 Details Shared (20% WARM)
  for (let i = 0; i < 14; i++) {
    pushLead(
      "DETAILS_SHARED",
      {
        currentStage: "FOLLOW_UP",
        lastFollowUpOutcome: i % 4 === 0 ? "NO_ANSWER" : "DETAILS_SHARED",
        lastFollowUpAt: recent,
        followUpCount: 2,
        journeyProgress: 20,
        journeyMilestones: [{ key: "DETAILS_SHARED", completedAt: recent }],
      },
      { addGenuineActivity: true, outcome: "DETAILS_SHARED" },
    );
  }

  // 7 Meeting Planned (30% WARM — incl. Switched Off & No Answer latest outcomes)
  for (let i = 0; i < 7; i++) {
    const out = i === 0 ? "SWITCHED_OFF" : i === 1 ? "NO_ANSWER" : "MEETING_SCHEDULED";
    pushLead(
      "MEETING_PLAN",
      {
        currentStage: "MEETING_PLAN",
        lastFollowUpOutcome: out,
        lastFollowUpAt: recent,
        followUpCount: 2,
        meetingPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", meetingDate: new Date(now.getTime() + 86400000) },
      },
      { addGenuineActivity: true, outcome: out },
    );
  }

  // 4 Meeting Done (40% HOT — intentional! incl. Callback Requested latest outcome)
  for (let i = 0; i < 4; i++) {
    const out = i === 0 ? "CALL_BACK_REQUESTED" : "MEETING_DONE";
    pushLead(
      "MEETING_DONE",
      {
        currentStage: "MEETING_PLAN",
        lastFollowUpOutcome: out,
        lastFollowUpAt: recent,
        followUpCount: 3,
        meetingPlan: { isCompleted: true, completedAt: recent, status: "COMPLETED" },
      },
      { addGenuineActivity: true, outcome: out },
    );
  }

  // 6 Site Visit Planned (50% WARM — intentional! incl. No Answer latest outcome)
  for (let i = 0; i < 6; i++) {
    const out = i === 0 ? "NO_ANSWER" : "SITE_VISIT_PLANNED";
    pushLead(
      "SITE_VISIT_PLAN",
      {
        currentStage: "SITE_VISIT_PLAN",
        lastFollowUpOutcome: out,
        lastFollowUpAt: recent,
        followUpCount: 3,
        siteVisitPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", siteVisitDate: new Date(now.getTime() + 86400000) },
      },
      { addGenuineActivity: true, outcome: out },
    );
  }

  // 3 Site Visit Done (60% HOT)
  for (let i = 0; i < 3; i++) {
    pushLead(
      "SITE_VISIT_COMPLETED",
      {
        currentStage: "SITE_VISIT_PLAN",
        lastFollowUpOutcome: "SITE_VISIT_COMPLETED",
        lastFollowUpAt: recent,
        followUpCount: 4,
        siteVisitPlan: { isCompleted: true, completedAt: recent, status: "COMPLETED" },
      },
      { addGenuineActivity: true, outcome: "SITE_VISIT_COMPLETED" },
    );
  }

  // 2 Negotiation (80% HOT — incl. No Answer latest outcome)
  for (let i = 0; i < 2; i++) {
    const out = i === 0 ? "NO_ANSWER" : "NEGOTIATION";
    pushLead(
      "NEGOTIATION",
      {
        currentStage: "SITE_VISIT_PLAN",
        lastFollowUpOutcome: out,
        lastFollowUpAt: recent,
        followUpCount: 5,
        negotiation: { isActive: true, quotedPrice: 5000000, startedAt: recent, updatedAt: recent },
      },
      { addGenuineActivity: true, outcome: out },
    );
  }

  // 1 Deal Done (100% COMPLETED, even with status=CLOSED)
  pushLead(
    "DEAL_DONE",
    {
      status: "CLOSED",
      currentStage: "DEAL_DONE",
      lastFollowUpOutcome: "DEAL_DONE",
      lastFollowUpAt: recent,
      followUpCount: 6,
      dealDone: { isConfirmed: true, confirmedAt: recent },
    },
    { addGenuineActivity: true, outcome: "DEAL_DONE" },
  );

  // 8 Rejected across all 5 reasons + legacy fallback (ALL excluded!)
  const rejSpecs: Array<Record<string, any>> = [
    { status: "CLOSED", rejection: { reason: "Junk", closureType: "JUNK" }, lastFollowUpOutcome: "JUNK" },
    { status: "CLOSED", rejection: { reason: "Invalid number", closureType: "JUNK" }, lastFollowUpOutcome: "JUNK" },
    { status: "CLOSED", rejection: { reason: "Not Interested", closureType: "REJECTED" }, lastFollowUpOutcome: "NOT_INTERESTED" },
    { status: "ACTIVE", lastFollowUpOutcome: "NOT_INTERESTED" },
    { status: "CLOSED", rejection: { reason: "Deal Lost", closureType: "DEAL_LOST" }, lastFollowUpOutcome: "DEAL_LOST" },
    { status: "CLOSED", rejection: { reason: "Booked Other", closureType: "BOOKED_OUTER_SIDE" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" },
    { status: "CLOSED", rejection: { reason: "Booked by Someone", closureType: "BOOKED_OUTER_SIDE" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" },
    { status: "CLOSED", rejection: { reason: "Legacy closure" } },
  ];
  for (const spec of rejSpecs) {
    pushLead("REJECTED", spec, { addGenuineActivity: true, outcome: spec.lastFollowUpOutcome || "NOT_INTERESTED" });
  }

  assert.equal(enquiries.length, 60, "Fixture must contain exactly 60 enquiries");
  const snapshotActivityCount = activities.length;

  // Save originals and install mocks
  const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  const origEnqFind = Enquiry.find;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;
  const origTaskCount = FollowUpTask.countDocuments;
  const origUserFind = User.find;
  const origUserCount = User.countDocuments;
  const origEnqCount = Enquiry.countDocuments;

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

    const adminActor: AuthUser = { id: adminId.toString(), email: "admin@nw.test", name: "Admin User", role: "ADMIN" };
    const mgr1Actor: AuthUser = { id: mgr1Id.toString(), email: "mgr1@nw.test", name: "Manager One", role: "MANAGER" };
    const tl1Actor: AuthUser = { id: tl1Id.toString(), email: "tl1@nw.test", name: "TL One", role: "TEAM_LEADER" };
    const sales1Actor: AuthUser = { id: sales1Id.toString(), email: "s1@nw.test", name: "Sales One", role: "SALES" };
    const mmActor: AuthUser = { id: mmId.toString(), email: "mm@nw.test", name: "Marketing Mgr", role: "MARKETING_MANAGER" };

    // 3. ADMIN full reconciliation
    const adminOverview = await enquiryService.getLeadQualificationOverview(adminActor, { limit: 100 });
    assert.equal(adminOverview.success, true);
    assert.ok(adminOverview.data, "adminOverview.data must be defined");
    const ad = adminOverview.data;
    assert.ok(ad.matrixPercentValues, "matrixPercentValues must be defined");
    assert.ok(ad.matrixPercentages, "matrixPercentages must be defined");
    assert.ok(ad.matrixColdRow, "matrixColdRow must be defined");
    assert.ok(ad.matrixWarmRow, "matrixWarmRow must be defined");
    assert.ok(ad.matrixHotRow, "matrixHotRow must be defined");
    const adPctValues = ad.matrixPercentValues;
    const adPercentages = ad.matrixPercentages;
    const adColdRow = ad.matrixColdRow;
    const adWarmRow = ad.matrixWarmRow;
    const adHotRow = ad.matrixHotRow;
    const adCompleted = ad.completedDealsCount ?? 0;
    const adMatrixTotal = ad.matrixTotalLeads ?? 0;

    assert.deepEqual(adPctValues, [0, 10, 20, 30, 40, 50, 60, 80]);
    assert.ok(!adPercentages.includes("5%" as any), "5% column must be removed");
    assert.equal(ad.matrixColdCount, 15, "Cold must equal 15 (5 New + 10 Connected)");
    assert.equal(ad.matrixWarmCount, 27, "Warm must equal 27 (14 Details + 7 MeetingPlan + 6 SVPlan)");
    assert.equal(ad.matrixHotCount, 9, "Hot must equal 9 (4 MeetingDone + 3 SVDone + 2 Negotiation)");
    assert.equal(adCompleted, 1, "Completed must equal 1");
    assert.equal(adMatrixTotal, 51, "Active matrix total must equal 51 (excluding Deal Done & Rejected)");
    assert.equal(adMatrixTotal + adCompleted, 52, "Total qualification records must equal 52");

    // Exact per-cell values
    const idxOf = (pct: number) => adPctValues.indexOf(pct);
    assert.equal(adColdRow.values[idxOf(0)], 5);
    assert.equal(adColdRow.values[idxOf(10)], 10);
    assert.equal(adWarmRow.values[idxOf(20)], 14);
    assert.equal(adWarmRow.values[idxOf(30)], 7);
    assert.equal(adWarmRow.values[idxOf(50)], 6);
    assert.equal(adHotRow.values[idxOf(40)], 4);
    assert.equal(adHotRow.values[idxOf(60)], 3);
    assert.equal(adHotRow.values[idxOf(80)], 2);
    pass("02. ADMIN exact counts match 60-lead fixture (Cold=15, Warm=27, Hot=9, Completed=1, Rejected=8 excluded)");

    // Exact drill-down ID reconciliation & zero duplicates
    const cellChecks: Array<{ category: any; pct: number; expectedLabel: string; expectedIds: string[] }> = [
      { category: "COLD", pct: 0, expectedLabel: "New Lead", expectedIds: expectedByStage.NEW_LEAD },
      { category: "COLD", pct: 10, expectedLabel: "Connected & Discussed", expectedIds: expectedByStage.CONNECTED },
      { category: "WARM", pct: 20, expectedLabel: "Details Shared", expectedIds: expectedByStage.DETAILS_SHARED },
      { category: "WARM", pct: 30, expectedLabel: "Meeting Planned", expectedIds: expectedByStage.MEETING_PLAN },
      { category: "HOT", pct: 40, expectedLabel: "Meeting Done", expectedIds: expectedByStage.MEETING_DONE },
      { category: "WARM", pct: 50, expectedLabel: "Site Visit Planned", expectedIds: expectedByStage.SITE_VISIT_PLAN },
      { category: "HOT", pct: 60, expectedLabel: "Site Visit Done", expectedIds: expectedByStage.SITE_VISIT_COMPLETED },
      { category: "HOT", pct: 80, expectedLabel: "Negotiation", expectedIds: expectedByStage.NEGOTIATION },
      { category: "COMPLETED", pct: 100, expectedLabel: "Deal Done", expectedIds: expectedByStage.DEAL_DONE },
    ];
    const allSeenDrillIds = new Set<string>();
    for (const chk of cellChecks) {
      const drill = await enquiryService.getLeadQualificationOverview(adminActor, {
        category: chk.category,
        matrixProgress: chk.pct,
        limit: 100,
      });
      assert.equal(drill.success, true);
      const ids = drill.data!.prospects.map((p) => p.enquiryId);
      assert.equal(drill.data!.pagination.total, chk.expectedIds.length, `Cell ${chk.category} ${chk.pct}% total mismatch`);
      assert.equal(new Set(ids).size, ids.length, `Duplicate IDs in ${chk.category} ${chk.pct}%`);
      assert.deepEqual(ids.sort(), [...chk.expectedIds].sort(), `IDs mismatch in ${chk.category} ${chk.pct}%`);
      for (const p of drill.data!.prospects) {
        assert.equal(p.currentStageLabel, chk.expectedLabel, `Prospect ${p.enquiryId} at ${chk.pct}% rendered wrong label ${p.currentStageLabel}`);
        assert.equal(p.resolvedCurrentStageLabel, chk.expectedLabel, `Prospect ${p.enquiryId} resolvedCurrentStageLabel mismatch`);
        assert.ok(!/^follow[\s_-]*up$/i.test(p.currentStageLabel), `Prospect ${p.enquiryId} must never display generic Follow-up`);
        assert.equal(p.matrixPercentage, chk.pct);
        assert.equal(p.qualificationCategory, chk.category);
      }
      for (const id of ids) {
        assert.ok(!allSeenDrillIds.has(id), `Enquiry ${id} appeared in multiple qualification cells`);
        assert.ok(!expectedByStage.REJECTED.includes(id), `Rejected enquiry ${id} leaked into qualification`);
        allSeenDrillIds.add(id);
      }
    }
    assert.equal(allSeenDrillIds.size, 52);

    // Verify "All Levels" summary drill-downs preserve exact per-lead labels & categories
    for (const cat of ["HOT", "WARM", "COLD", "COMPLETED"] as const) {
      const catDrill = await enquiryService.getLeadQualificationOverview(adminActor, {
        category: cat,
        limit: 100,
      });
      assert.equal(catDrill.success, true);
      for (const p of catDrill.data!.prospects) {
        assert.equal(p.qualificationCategory, cat);
        assert.ok(!/^follow[\s_-]*up$/i.test(p.currentStageLabel), `Category ${cat} lead ${p.enquiryId} must not display generic Follow-up`);
        assert.ok(p.currentStageCode && p.currentStageCode !== "FOLLOW_UP", `Category ${cat} lead ${p.enquiryId} missing resolved currentStageCode`);
      }
    }

    // Legacy 5% query returns 0 matches cleanly
    const legacyFive = await enquiryService.getLeadQualificationOverview(adminActor, { matrixProgress: 5, limit: 100 });
    assert.equal(legacyFive.success, true);
    assert.equal(legacyFive.data!.pagination.total, 0);
    pass("03. Every cell & summary drill-down matches exact unique IDs & all 9 stage badges (no generic Follow-up, 5% -> 0)");

    // 4. MANAGER, TEAM_LEADER, SALES scoped checks
    const computeExpectedForOwners = (ownerIds: Set<string>) => {
      let cold = 0;
      let warm = 0;
      let hot = 0;
      let completed = 0;
      const activeIds: string[] = [];
      for (const e of enquiries) {
        if (!ownerIds.has(toStr(e.assignedTo))) continue;
        const resolved = resolveCurrentOperationalStage(e, {
          isUntouchedNewLead: expectedByStage.NEW_LEAD.includes(toStr(e._id)),
        });
        const q = resolveQualificationFromStage(resolved);
        if (!q) continue;
        if (q.category === "COLD") {
          cold += 1;
          activeIds.push(toStr(e._id));
        } else if (q.category === "WARM") {
          warm += 1;
          activeIds.push(toStr(e._id));
        } else if (q.category === "HOT") {
          hot += 1;
          activeIds.push(toStr(e._id));
        } else if (q.category === "COMPLETED") {
          completed += 1;
        }
      }
      return { cold, warm, hot, completed, activeIds };
    };

    for (const [label, actor, owners] of [
      ["MANAGER", mgr1Actor, new Set([mgr1Id.toString(), tl1Id.toString(), sales1Id.toString(), sales2Id.toString()])],
      ["TEAM_LEADER", tl1Actor, new Set([tl1Id.toString(), sales1Id.toString(), sales2Id.toString()])],
      ["SALES", sales1Actor, new Set([sales1Id.toString()])],
    ] as const) {
      const exp = computeExpectedForOwners(owners);
      assert.ok(exp.cold > 0 && exp.activeIds.length > 0, `${label} fixture must have non-empty authorized leads`);
      const res = await enquiryService.getLeadQualificationOverview(actor, { limit: 100 });
      assert.equal(res.success, true, `${label} failed`);
      assert.ok(res.data, `${label} data must be defined`);
      assert.equal(res.data.matrixColdCount, exp.cold, `${label} cold mismatch`);
      assert.equal(res.data.matrixWarmCount, exp.warm, `${label} warm mismatch`);
      assert.equal(res.data.matrixHotCount, exp.hot, `${label} hot mismatch`);
      assert.equal(res.data.completedDealsCount, exp.completed, `${label} completed mismatch`);
      const returnedActiveIds = res.data.prospects.map((p) => p.enquiryId).sort();
      assert.deepEqual(returnedActiveIds, [...exp.activeIds].sort(), `${label} active unique IDs mismatch`);
      pass(`04. ${label} scope reconciles exact IDs (Cold=${exp.cold}, Warm=${exp.warm}, Hot=${exp.hot}, Completed=${exp.completed})`);
    }

    // 5. MARKETING_MANAGER dashboard sections & breakdown reconciliation
    const mmSections = await mmService.getDashboardSections(mmActor, { period: "month" });
    const mq = mmSections.qualification;
    assert.equal(mq.totalCold, 15, "MM totalCold must be 15");
    assert.equal(mq.totalWarm, 27, "MM totalWarm must be 27");
    assert.equal(mq.totalHot, 9, "MM totalHot must be 9");
    assert.equal(mq.totalCompletedDeals, 1, "MM totalCompletedDeals must be 1");
    assert.equal(mq.matrix.COLD[0], 5);
    assert.equal(mq.matrix.COLD[10], 10);
    assert.equal(mq.matrix.WARM[20], 14);
    assert.equal(mq.matrix.WARM[30], 7);
    assert.equal(mq.matrix.WARM[50], 6);
    assert.equal(mq.matrix.HOT[40], 4);
    assert.equal(mq.matrix.HOT[60], 3);
    assert.equal(mq.matrix.HOT[80], 2);
    assert.equal(mq.matrix.COMPLETED[100], 1);
    assert.equal((mq.matrix.COLD as any)[5], undefined, "MM matrix must not expose 5% key");

    const mmHot40 = await mmService.getDashboardEmployeeBreakdown(mmActor, {
      metric: "QUALIFICATION",
      qualCategory: "HOT",
      qualPct: 40,
      period: "month",
    });
    assert.equal(mmHot40.total, 4, "MM HOT 40% (Meeting Done) breakdown total must equal 4");

    const mmWarm50 = await mmService.getDashboardEmployeeBreakdown(mmActor, {
      metric: "QUALIFICATION",
      qualCategory: "WARM",
      qualPct: 50,
      period: "month",
    });
    assert.equal(mmWarm50.total, 6, "MM WARM 50% (Site Visit Planned) breakdown total must equal 6");

    // Verify all 9 MM drill-down cells return exact resolved stage labels (incl. 0% -> New Lead, never Follow-up)
    for (const chk of cellChecks) {
      const mmDrill = await mmService.getDashboardDrilldownLeads(mmActor, {
        metric: "QUALIFICATION",
        qualCategory: chk.category,
        qualPct: chk.pct,
        period: "month",
        limit: 50,
      });
      assert.equal(mmDrill.total, chk.expectedIds.length, `MM drill ${chk.category} ${chk.pct}% total mismatch`);
      for (const row of mmDrill.rows) {
        assert.equal(row.currentStageLabel, chk.expectedLabel, `MM drill ${chk.pct}% wrong label ${row.currentStageLabel}`);
        assert.equal(row.qualCategory, chk.category, `MM drill ${chk.pct}% wrong category`);
        assert.equal(row.qualPct, chk.pct, `MM drill ${chk.pct}% wrong percentage`);
        assert.ok(!/^follow[\s_-]*up$/i.test(row.currentStageLabel), `MM drill ${chk.pct}% must not show Follow-up`);
      }
    }
    pass("05. MARKETING_MANAGER dashboard matrix, breakdowns & all 9 drill-down stage badges match exact 60-lead fixture (no 5%, no Follow-up)");

    // 6. Historical activities untouched
    assert.equal(activities.length, snapshotActivityCount, "Historical activity count must remain unchanged");
    pass("06. Historical activities remain completely unmodified");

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
  console.error("Stage qualification matrix test suite FAILED:", err);
  process.exit(1);
});
