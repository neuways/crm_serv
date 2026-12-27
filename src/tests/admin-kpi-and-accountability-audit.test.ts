/**
 * Neuways CRM - Admin Dashboard KPI & Team Accountability Audit Regression Test
 *
 * Isolated in-memory test covering verified bugs fixed in getTeamActivityReport:
 * 1. Overdue counts exclude CLOSED / Deal Done / Rejected / Deal Lost / DNC enquiries.
 * 2. Multiple pending/retry FollowUpTask records on the same active lead count ONCE.
 * 3. Reassigned leads credit overdue tasks to the CURRENT owner (enquiry.assignedTo),
 *    never the stale task.assignedTo owner.
 * 4. Historical calls remain credited to the actual performer (performedBy) after reassignment.
 * 5. System-generated activities (isSystem: true) are excluded from call/activity counts & lastActiveAt.
 * 6. assignedLeadsCount counts unique active non-terminal leads without Manager+TL+Sales double counting.
 * 7. Zero-activity employees appear with accurate zero counts and INACTIVE status.
 * 8. Legacy workflow stage aliases (FOLLOW_UP, Follow-up, 01. Follow-up, 01. FOLLOW-UP, Meeting Plan, Site Visit Plan, Deal Done) are recognized.
 */

import mongoose, { Types } from "mongoose";
import { User } from "../models/user.model.js";
import { Enquiry } from "../models/enquiry.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import {
  enquiryService,
  resolveAuthoritativeJourneyStageForDoc,
  resolveWorkflowStageFilter,
} from "../services/enquiry.service.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
import type { AuthUser } from "../types/auth.types.js";

let passed = 0;
let failed = 0;

function check(cond: boolean, label: string, detail?: string): void {
  if (cond) {
    passed += 1;
    console.log(`[PASS] ${label}`);
  } else {
    failed += 1;
    console.error(`[FAIL] ${label}${detail ? ` -> ${detail}` : ""}`);
  }
}

function getNested(obj: any, dotPath: string): any {
  return dotPath.split(".").reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

function toIdStr(val: any): string {
  if (!val) return "";
  if (val instanceof Types.ObjectId) return val.toString();
  if (typeof val === "object" && val._id) return toIdStr(val._id);
  return String(val);
}

function matchesCond(docVal: any, cond: any): boolean {
  if (cond === null) return docVal === null || docVal === undefined;
  if (
    typeof cond === "object" &&
    !(cond instanceof Types.ObjectId) &&
    !(cond instanceof Date) &&
    !Array.isArray(cond)
  ) {
    if ("$exists" in cond) {
      const exists = docVal !== undefined && docVal !== null;
      if (Boolean(cond.$exists) !== exists) return false;
    }
    if ("$ne" in cond) {
      if (toIdStr(docVal) === toIdStr(cond.$ne) && docVal !== undefined) return false;
      if (cond.$ne === true && docVal === true) return false;
      if (cond.$ne === false && docVal === false) return false;
      if (cond.$ne === "CLOSED" && docVal === "CLOSED") return false;
    }
    if ("$in" in cond && Array.isArray(cond.$in)) {
      const s = toIdStr(docVal);
      if (!cond.$in.some((item: any) => toIdStr(item) === s)) return false;
    }
    if ("$nin" in cond && Array.isArray(cond.$nin)) {
      const s = toIdStr(docVal);
      if (cond.$nin.some((item: any) => toIdStr(item) === s)) return false;
    }
    if ("$gte" in cond || "$lte" in cond) {
      const ts = docVal instanceof Date ? docVal.getTime() : new Date(docVal).getTime();
      if (Number.isNaN(ts)) return false;
      if ("$gte" in cond && ts < new Date(cond.$gte).getTime()) return false;
      if ("$lte" in cond && ts > new Date(cond.$lte).getTime()) return false;
    }
    return true;
  }
  return toIdStr(docVal) === toIdStr(cond);
}

function matchesFilter(doc: any, filter: Record<string, any> = {}): boolean {
  for (const [k, v] of Object.entries(filter)) {
    if (k === "$and" && Array.isArray(v)) {
      if (!v.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (k === "$or" && Array.isArray(v)) {
      if (!v.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (!matchesCond(getNested(doc, k), v)) return false;
  }
  return true;
}

function makeChain(rows: any[]) {
  const chain: any = {
    select: () => chain,
    sort: () => chain,
    lean: async () => rows.map((r) => ({ ...r })),
    then: (res: any, rej?: any) => Promise.resolve(rows.map((r) => ({ ...r }))).then(res, rej),
  };
  return chain;
}

async function run(): Promise<void> {
  console.log("==============================================================");
  console.log("Admin KPI & Team Accountability Audit Regression Test Suite");
  console.log("==============================================================");

  // Stage compatibility checks
  for (const variant of ["FOLLOW_UP", "Follow-up", "FOLLOW-UP", "01. Follow-up", "01. FOLLOW-UP"]) {
    check(
      resolveWorkflowStageFilter(variant)?.canonical === "FOLLOW_UP",
      `Legacy FOLLOW_UP alias recognized: "${variant}"`,
    );
  }
  check(
    resolveWorkflowStageFilter("Meeting Plan")?.canonical === "MEETING_PLAN",
    "Mixed-case Meeting Plan alias recognized",
  );
  check(
    resolveWorkflowStageFilter("Site Visit Plan")?.canonical === "SITE_VISIT_PLAN",
    "Mixed-case Site Visit Plan alias recognized",
  );
  check(
    resolveWorkflowStageFilter("Deal Done")?.canonical === "DEAL_DONE",
    "Mixed-case Deal Done alias recognized",
  );

  const origReady = mongoose.connection.readyState;
  const origDb = (mongoose.connection as any).db;
  const origUserFind = (User as any).find;
  const origEnqFind = (Enquiry as any).find;
  const origActFind = (EnquiryActivity as any).find;
  const origTaskFind = (FollowUpTask as any).find;

  try {
    (mongoose.connection as any).readyState = 1;
    (mongoose.connection as any).db = { mock: true };
    invalidateUserDirectoryCache();

    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const twoDaysAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);

    const adminActor: AuthUser = {
      id: new Types.ObjectId().toString(),
      name: "Admin Root",
      email: "admin@test.local",
      role: "ADMIN",
    };

    const mgrId = new Types.ObjectId();
    const tlId = new Types.ObjectId();
    const agent1Id = new Types.ObjectId();
    const agent2Id = new Types.ObjectId();
    const zeroAgentId = new Types.ObjectId();

    const users = [
      { _id: mgrId, name: "Manager A", email: "m@test.local", role: "MANAGER", isActive: true, managerId: null },
      { _id: tlId, name: "TL A", email: "tl@test.local", role: "TEAM_LEADER", isActive: true, managerId: mgrId },
      { _id: agent1Id, name: "Agent 1", email: "a1@test.local", role: "SALES", isActive: true, managerId: tlId },
      { _id: agent2Id, name: "Agent 2", email: "a2@test.local", role: "SALES", isActive: true, managerId: mgrId },
      { _id: zeroAgentId, name: "Zero Agent", email: "z@test.local", role: "SALES", isActive: true, managerId: mgrId },
    ];

    const activeLeadAgent1 = new Types.ObjectId();
    const activeLeadReassignedToAgent2 = new Types.ObjectId();
    const closedDealLead = new Types.ObjectId();
    const rejectedLead = new Types.ObjectId();
    const dncLead = new Types.ObjectId();
    const mgrPersonalLead = new Types.ObjectId();

    const enquiries = [
      { _id: activeLeadAgent1, assignedTo: agent1Id, status: "ACTIVE", isActive: true, currentStage: "01. Follow-up", createdAt: twoDaysAgo },
      { _id: activeLeadReassignedToAgent2, assignedTo: agent2Id, status: "ACTIVE", isActive: true, currentStage: "FOLLOW_UP", createdAt: twoDaysAgo },
      { _id: closedDealLead, assignedTo: agent1Id, status: "CLOSED", isActive: true, currentStage: "DEAL_DONE", dealDone: { isConfirmed: true, confirmedAt: now, price: 2500000 } },
      { _id: rejectedLead, assignedTo: agent1Id, status: "CLOSED", isActive: true, currentStage: "FOLLOW_UP", rejection: { reason: "Budget", closureType: "REJECTED" } },
      { _id: dncLead, assignedTo: agent1Id, status: "ACTIVE", isActive: true, currentStage: "FOLLOW_UP", isDoNotContact: true },
      { _id: mgrPersonalLead, assignedTo: mgrId, status: "ACTIVE", isActive: true, currentStage: "FOLLOW_UP", createdAt: yesterday },
    ];

    const tasks = [
      // Two duplicate/retry PENDING tasks on the same active lead -> must count ONCE for Agent 1
      { _id: new Types.ObjectId(), enquiryId: activeLeadAgent1, assignedTo: agent1Id, status: "PENDING", followUpDate: yesterday, followUpTime: "10:00 AM" },
      { _id: new Types.ObjectId(), enquiryId: activeLeadAgent1, assignedTo: agent1Id, status: "RESCHEDULED", followUpDate: twoDaysAgo, followUpTime: "11:00 AM" },
      // Task on reassigned lead still pointing at stale Agent 1 -> must credit Agent 2 (current owner), NOT Agent 1
      { _id: new Types.ObjectId(), enquiryId: activeLeadReassignedToAgent2, assignedTo: agent1Id, status: "PENDING", followUpDate: yesterday, followUpTime: "09:30 AM" },
      // Tasks on terminal enquiries -> must be EXCLUDED from overdue count
      { _id: new Types.ObjectId(), enquiryId: closedDealLead, assignedTo: agent1Id, status: "PENDING", followUpDate: yesterday },
      { _id: new Types.ObjectId(), enquiryId: rejectedLead, assignedTo: agent1Id, status: "PENDING", followUpDate: yesterday },
      { _id: new Types.ObjectId(), enquiryId: dncLead, assignedTo: agent1Id, status: "PENDING", followUpDate: yesterday },
    ];

    const activities = [
      // Agent 1 made 2 legitimate calls on the lead BEFORE it was reassigned to Agent 2 -> stays credited to Agent 1
      { _id: new Types.ObjectId(), enquiryId: activeLeadReassignedToAgent2, performedBy: agent1Id, type: "CALL_ATTEMPT", outcome: "CONNECTED", isSystem: false, createdAt: now },
      { _id: new Types.ObjectId(), enquiryId: activeLeadReassignedToAgent2, performedBy: agent1Id, type: "CALL_ATTEMPT", outcome: "NO_ANSWER", isSystem: false, createdAt: now },
      // System event on Zero Agent -> MUST be ignored (remains 0 calls, 0 activities, INACTIVE)
      { _id: new Types.ObjectId(), enquiryId: activeLeadAgent1, performedBy: zeroAgentId, type: "LEAD_UPDATED", isSystem: true, createdAt: now },
    ];

    (User as any).find = (filter: any = {}) => makeChain(users.filter((u) => matchesFilter(u, filter)));
    (Enquiry as any).find = (filter: any = {}) => makeChain(enquiries.filter((e) => matchesFilter(e, filter)));
    (EnquiryActivity as any).find = (filter: any = {}) => makeChain(activities.filter((a) => matchesFilter(a, filter)));
    (FollowUpTask as any).find = (filter: any = {}) => makeChain(tasks.filter((t) => matchesFilter(t, filter)));

    const report = await enquiryService.getTeamActivityReport({ period: "today" }, adminActor);
    check(report.success === true, "getTeamActivityReport succeeds");

    const byId = new Map((report.employees || []).map((e) => [e.employeeId, e]));
    const a1 = byId.get(agent1Id.toString());
    const a2 = byId.get(agent2Id.toString());
    const mgr = byId.get(mgrId.toString());
    const zero = byId.get(zeroAgentId.toString());

    check(Boolean(a1 && a2 && mgr && zero), "All active Managers, TLs, and Sales Agents are returned");
    check(a1?.assignedLeadsCount === 1, "Agent 1 assignedLeadsCount excludes closed/rejected/DNC/reassigned leads", `got ${a1?.assignedLeadsCount}`);
    check(a2?.assignedLeadsCount === 1, "Agent 2 assignedLeadsCount includes reassigned active lead", `got ${a2?.assignedLeadsCount}`);
    check(mgr?.assignedLeadsCount === 1, "Manager personal assignedLeadsCount counts only own lead", `got ${mgr?.assignedLeadsCount}`);
    check(
      report.summary?.totalAssignedLeads === 3,
      "Organization totalAssignedLeads is 3 (no Manager+TL+Sales double counting)",
      `got ${report.summary?.totalAssignedLeads}`,
    );
    check(
      a1?.totalCallsLogged === 2 && a1?.connectedCount === 1 && a1?.noAnswerBusyCount === 1,
      "Historical calls stay credited to actual performer (Agent 1) after lead reassignment",
      `got calls=${a1?.totalCallsLogged} conn=${a1?.connectedCount} na=${a1?.noAnswerBusyCount}`,
    );
    check(
      a2?.totalCallsLogged === 0,
      "Reassignment does not transfer historical calls to new owner (Agent 2)",
      `got ${a2?.totalCallsLogged}`,
    );
    check(
      a1?.pendingOverdueCount === 1,
      "Agent 1 overdue deduplicates retry tasks and excludes closed/rejected/DNC/reassigned leads",
      `got ${a1?.pendingOverdueCount}`,
    );
    check(
      a2?.pendingOverdueCount === 1,
      "Agent 2 receives overdue credit for reassigned lead even when task.assignedTo was stale",
      `got ${a2?.pendingOverdueCount}`,
    );
    check(
      report.summary?.pendingOverdueCount === 2,
      "Organization summary pendingOverdueCount is 2 unique active overdue leads",
      `got ${report.summary?.pendingOverdueCount}`,
    );
    check(
      zero?.totalActivitiesCount === 0 && zero?.lastActiveAt === null && zero?.activityStatus === "INACTIVE",
      "System activity is excluded from employee activity totals, lastActiveAt, and active status",
      `got acts=${zero?.totalActivitiesCount} last=${zero?.lastActiveAt} status=${zero?.activityStatus}`,
    );

    // Canonical journey stage progression & non-regression checks
    check(
      resolveAuthoritativeJourneyStageForDoc({
        currentStage: "FOLLOW_UP",
        lastFollowUpOutcome: "CONNECTED",
        journeyMilestones: [
          { key: "CONNECTED", label: "Connected & Discussed", percentage: 10 },
        ],
      }) === "CONNECTED",
      "Connected lead is classified as CONNECTED (not absorbed into generic FOLLOW_UP)",
    );
    check(
      resolveAuthoritativeJourneyStageForDoc({
        currentStage: "FOLLOW_UP",
        lastFollowUpOutcome: "NO_ANSWER",
        journeyProgress: 20,
        journeyMilestones: [
          { key: "CONNECTED", label: "Connected & Discussed", percentage: 10 },
          { key: "DETAILS_SHARED", label: "Details Shared", percentage: 20 },
        ],
      }) === "DETAILS_SHARED",
      "Details Shared lead stays DETAILS_SHARED even after temporary NO_ANSWER (no downgrade)",
    );
    check(
      resolveAuthoritativeJourneyStageForDoc({
        currentStage: "MEETING_PLAN",
        lastFollowUpOutcome: "SWITCHED_OFF",
        journeyProgress: 30,
        meetingPlan: { status: "SCHEDULED", meetingDate: "2026-12-30" },
      }) === "MEETING_SCHEDULED",
      "Advanced MEETING_PLAN stage is preserved after temporary SWITCHED_OFF",
    );
  } finally {
    (mongoose.connection as any).readyState = origReady;
    (mongoose.connection as any).db = origDb;
    (User as any).find = origUserFind;
    (Enquiry as any).find = origEnqFind;
    (EnquiryActivity as any).find = origActFind;
    (FollowUpTask as any).find = origTaskFind;
    invalidateUserDirectoryCache();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
