/**
 * Isolated Deterministic Regression Suite:
 * Marketing Manager Unified Team Performance Matrix (21 Columns + All Time + Export + RBAC)
 *
 * ZERO production MongoDB access, ZERO external calls.
 * All Mongoose statics restored cleanly in `finally`.
 */

import assert from "node:assert/strict";
import { Types } from "mongoose";
import * as xlsx from "xlsx";
import { Enquiry, EnquiryActivity, FollowUpTask, User } from "../models/index.js";
import {
  marketingManagerService,
  MarketingManagerHttpError,
  MM_UNIFIED_PIPELINE_COLUMNS,
  MM_UNIFIED_REJECTION_COLUMNS,
  MASKED_EMAIL,
  MASKED_MOBILE,
  resolveMmPeriodBounds,
} from "../services/marketing-manager.service.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
import { zonedDateTimeToUtcDate } from "../utils/followUpSchedule.js";
import { getIstDateKey } from "../utils/istDate.js";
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
      if ("$ne" in cond && idStr(val) === idStr(cond.$ne)) return false;
      if ("$gte" in cond && !(val && new Date(val).getTime() >= new Date(cond.$gte).getTime())) return false;
      if ("$lt" in cond && !(val && new Date(val).getTime() < new Date(cond.$lt).getTime())) return false;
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
  const chain: any = {
    select: () => chain,
    sort: () => chain,
    populate: () => chain,
    lean: () => Promise.resolve(factory()),
    exec: () => Promise.resolve(factory()),
    then: (onFulfilled: any, onRejected: any) => Promise.resolve(factory()).then(onFulfilled, onRejected),
  };
  return chain;
}

async function runTests() {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  };

  const mmActor: AuthUser = { id: new Types.ObjectId().toString(), name: "MM User", email: "mm@nw.test", role: "MARKETING_MANAGER" };
  const adminActor: AuthUser = { id: new Types.ObjectId().toString(), name: "Admin", email: "a@nw.test", role: "ADMIN" };
  const salesActor: AuthUser = { id: new Types.ObjectId().toString(), name: "Sales", email: "s@nw.test", role: "SALES" };

  // Hierarchy:
  //   Manager A (owns personal lead)
  //     TL A (owns personal lead)
  //       Agent 1 (nested)
  //       Agent 2 (nested, zero leads!)
  //     Direct Agent 3
  //   Manager B
  //     Agent 4
  const mgrAId = new Types.ObjectId();
  const mgrBId = new Types.ObjectId();
  const tlAId = new Types.ObjectId();
  const agent1Id = new Types.ObjectId();
  const agent2Id = new Types.ObjectId(); // Zero-lead employee
  const agent3Id = new Types.ObjectId(); // Direct sales under Manager A
  const agent4Id = new Types.ObjectId(); // Under Manager B

  const users = [
    { _id: mgrAId, id: mgrAId.toString(), name: "Manager Alpha", email: "ma@nw.test", role: "MANAGER", managerId: null, isActive: true, isTeamActive: true },
    { _id: mgrBId, id: mgrBId.toString(), name: "Manager Beta", email: "mb@nw.test", role: "MANAGER", managerId: null, isActive: true, isTeamActive: true },
    { _id: tlAId, id: tlAId.toString(), name: "TL Alpha", email: "tla@nw.test", role: "TEAM_LEADER", managerId: mgrAId, isActive: true, isTeamActive: true },
    { _id: agent1Id, id: agent1Id.toString(), name: "Agent One", email: "a1@nw.test", role: "SALES", managerId: tlAId, isActive: true, isTeamActive: true },
    { _id: agent2Id, id: agent2Id.toString(), name: "Agent Two Zero", email: "a2@nw.test", role: "SALES", managerId: tlAId, isActive: true, isTeamActive: true },
    { _id: agent3Id, id: agent3Id.toString(), name: "Agent Three Direct", email: "a3@nw.test", role: "SALES", managerId: mgrAId, isActive: true, isTeamActive: true },
    { _id: agent4Id, id: agent4Id.toString(), name: "Agent Four Beta", email: "a4@nw.test", role: "SALES", managerId: mgrBId, isActive: true, isTeamActive: true },
  ];

  const now = new Date();
  const todayKey = getIstDateKey(now);
  const oldDate = new Date("2025-01-15T06:00:00.000Z"); // Older than current month!
  const yesterday = new Date(now.getTime() - 24 * 3600 * 1000);
  const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
  const remainingTodayUtc = zonedDateTimeToUtcDate(todayKey, "23:55") || now;

  const mkLead = (overrides: Record<string, any>) => ({
    _id: new Types.ObjectId(),
    enquiryId: `NW-${Math.floor(100000 + Math.random() * 899999)}`,
    name: "Masked Customer",
    mobile: "9876500000",
    email: "secret@customer.test",
    status: "ACTIVE",
    isActive: true,
    isDoNotContact: false,
    leadOrigin: "MANUAL",
    currentStage: "FOLLOW_UP",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });

  // Agent 1 leads covering EVERY stage, rejection reason, older untouched, DNC, legacy rejected!
  const a1NewToday = mkLead({ name: "A1 New Today", assignedTo: agent1Id, createdAt: now });
  const a1NewOld = mkLead({ name: "A1 Older Untouched", assignedTo: agent1Id, createdAt: oldDate });
  const a1Connected = mkLead({ name: "A1 NoAnswer->Connected", assignedTo: agent1Id, lastFollowUpOutcome: "NO_ANSWER", lastFollowUpAt: now });
  const a1Details = mkLead({ name: "A1 Details", assignedTo: agent1Id, lastFollowUpOutcome: "DETAILS_SHARED", lastFollowUpAt: now });
  const a1MeetingPlanCancelled = mkLead({ name: "A1 MeetingPlan Cancelled", assignedTo: agent1Id, currentStage: "MEETING_PLAN", meetingPlan: { meetingDate: todayKey, status: "CANCELLED", isCancelled: true } });
  const a1SvPlan = mkLead({ name: "A1 SVPlan", assignedTo: agent1Id, currentStage: "SITE_VISIT_PLAN", siteVisitPlan: { siteVisitDate: getIstDateKey(tomorrow), status: "SCHEDULED" } });
  const a1MeetingDone = mkLead({ name: "A1 MeetingDone", assignedTo: agent1Id, meetingPlan: { isCompleted: true, status: "COMPLETED" }, lastFollowUpOutcome: "NO_ANSWER", lastFollowUpAt: now });
  const a1SvDone = mkLead({ name: "A1 SVDone", assignedTo: agent1Id, siteVisitPlan: { isCompleted: true, status: "COMPLETED" } });
  const a1Neg = mkLead({ name: "A1 Neg", assignedTo: agent1Id, negotiation: { quotedPrice: 9000000, updatedAt: now }, lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: now });
  const a1DealDone = mkLead({ name: "A1 DealDone", assignedTo: agent1Id, currentStage: "DEAL_DONE", dealDone: { isConfirmed: true, confirmedAt: now } });
  const a1NotInt = mkLead({ name: "A1 NotInt", assignedTo: agent1Id, status: "CLOSED", rejection: { closureType: "NOT_INTERESTED", reason: "Not interested" } });
  const a1DealLost = mkLead({ name: "A1 DealLost", assignedTo: agent1Id, status: "CLOSED", rejection: { closureType: "DEAL_LOST", reason: "Budget" } });
  const a1Junk = mkLead({ name: "A1 Junk", assignedTo: agent1Id, status: "CLOSED", rejection: { closureType: "JUNK", reason: "Wrong number" } });
  const a1BookedOther = mkLead({ name: "A1 BookedOther", assignedTo: agent1Id, status: "CLOSED", rejection: { closureType: "BOOKED_OTHER", reason: "Other project" } });
  const a1BookedSomeone = mkLead({ name: "A1 BookedSomeone", assignedTo: agent1Id, status: "CLOSED", rejection: { closureType: "BOOKED_BY_SOMEONE", reason: "External broker" } });
  const a1LegacyRej = mkLead({ name: "A1 LegacyRej", assignedTo: agent1Id, status: "CLOSED", rejection: { closureType: "REJECTED" } });
  const a1Dnc = mkLead({ name: "A1 DNC", assignedTo: agent1Id, isDoNotContact: true });

  // Personal leads for Manager A, TL A, Direct Agent 3, Agent 4
  const mgrAPersonal = mkLead({ name: "MgrA Personal", assignedTo: mgrAId, lastFollowUpOutcome: "DETAILS_SHARED", lastFollowUpAt: now });
  const tlAPersonal = mkLead({ name: "TLA Personal", assignedTo: tlAId, lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: now });
  const a3Transferred = mkLead({ name: "A3 Reassigned Lead", assignedTo: agent3Id, lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: now }); // Was owned by Agent 1 previously
  const a4Lead = mkLead({ name: "A4 Beta Lead", assignedTo: agent4Id, createdAt: oldDate });

  // Unconfirmed automation contact -> MUST BE EXCLUDED!
  const unconfirmedAuto = mkLead({ name: "Auto Contact", assignedTo: agent1Id, leadOrigin: "AUTOMATION", source: "SerpApi - Google Maps", unassignedReason: "AUTOMATION_POOL" });

  const leads = [
    a1NewToday, a1NewOld, a1Connected, a1Details, a1MeetingPlanCancelled,
    a1SvPlan, a1MeetingDone, a1SvDone, a1Neg, a1DealDone,
    a1NotInt, a1DealLost, a1Junk, a1BookedOther, a1BookedSomeone,
    a1LegacyRej, a1Dnc,
    mgrAPersonal, tlAPersonal, a3Transferred, a4Lead,
    unconfirmedAuto,
  ];

  // Duplicate tasks on a1Connected (PENDING + FUTURE) -> priority PENDING > TODAY > FUTURE!
  const tasks = [
    { _id: new Types.ObjectId(), enquiryId: a1Connected._id, assignedTo: agent1Id, purpose: "CALL", status: "PENDING", followUpDate: yesterday, followUpTime: "10:00 AM", isInitialTask: false },
    { _id: new Types.ObjectId(), enquiryId: a1Connected._id, assignedTo: agent1Id, purpose: "CALL", status: "PENDING", followUpDate: tomorrow, followUpTime: "11:00 AM", isInitialTask: false },
    // Remaining today task on a1Details
    { _id: new Types.ObjectId(), enquiryId: a1Details._id, assignedTo: agent1Id, purpose: "CALL", status: "PENDING", followUpDate: remainingTodayUtc, followUpTime: "11:55 PM", isInitialTask: false },
    // Future task on a1SvPlan
    { _id: new Types.ObjectId(), enquiryId: a1SvPlan._id, assignedTo: agent1Id, purpose: "SITE_VISIT", status: "PENDING", followUpDate: tomorrow, followUpTime: "04:00 PM", isInitialTask: false },
    // Cancelled meeting task on a1MeetingPlanCancelled -> stage stays MEETING_PLAN, NOT counted in live pending/today/future!
    { _id: new Types.ObjectId(), enquiryId: a1MeetingPlanCancelled._id, assignedTo: agent1Id, purpose: "MEETING", status: "CANCELLED", followUpDate: todayKey, followUpTime: "12:00 PM", isInitialTask: false },
    // Automatic initial task on a1NewToday -> MUST remain untouched NEW_LEAD!
    { _id: new Types.ObjectId(), enquiryId: a1NewToday._id, assignedTo: agent1Id, purpose: "CALL", status: "PENDING", followUpDate: remainingTodayUtc, followUpTime: "11:55 PM", isInitialTask: true },
    // Stale task still referencing agent1Id on transferred a3Transferred -> counts under agent3Id!
    { _id: new Types.ObjectId(), enquiryId: a3Transferred._id, assignedTo: agent1Id, purpose: "CALL", status: "PENDING", followUpDate: yesterday, followUpTime: "09:00 AM", isInitialTask: false },
  ];

  // Historical meeting activity on a1Connected (must NOT inflate Meeting Planned!)
  const activities = [
    { _id: new Types.ObjectId(), enquiryId: a1Connected._id, performedBy: agent1Id, actorRole: "SALES", isSystem: false, type: "CALL_ATTEMPT", outcome: "NO_ANSWER", createdAt: now },
    { _id: new Types.ObjectId(), enquiryId: a1Connected._id, performedBy: agent1Id, actorRole: "SALES", isSystem: false, type: "MEETING_PLANNED", outcome: "MEETING_SCHEDULED", createdAt: oldDate },
  ];

  const origUserFind = User.find;
  const origEnquiryFind = Enquiry.find;
  const origTaskFind = FollowUpTask.find;
  const origActFind = EnquiryActivity.find;

  try {
    invalidateUserDirectoryCache();
    (User as any).find = (f: any) => makeChain(() => users.filter((u) => matchesMongo(u, f)));
    (Enquiry as any).find = (f: any) => makeChain(() => leads.filter((l) => matchesMongo(l, f)));
    (FollowUpTask as any).find = (f: any) => makeChain(() => tasks.filter((t) => matchesMongo(t, f)));
    (EnquiryActivity as any).find = (f: any) => makeChain(() => activities.filter((a) => matchesMongo(a, f)));

    await check("01. resolveMmPeriodBounds supports 'all' and 'all_time' without falling back to month", () => {
      const b1 = resolveMmPeriodBounds({ period: "all" });
      const b2 = resolveMmPeriodBounds({ period: "all_time" });
      assert.equal(b1.preset, "all");
      assert.equal(b1.isAllTime, true);
      assert.equal(b1.startDateKey, "ALL");
      assert.equal(b2.preset, "all");
      assert.equal(b2.isAllTime, true);
    });

    await check("02. Unified matrix separates older untouched New Leads from Connected (Month vs All Time)", async () => {
      const monthRes = await marketingManagerService.getTeamPerformanceMatrix(mmActor, { period: "month" });
      const a1Month = monthRes.rows.find((r) => r.employeeId === agent1Id.toString())!;
      assert.equal(a1Month.totalAssignedLeads, 17, "Agent 1 owns 17 eligible leads (automation excluded)");
      assert.equal(a1Month.newLeads, 1, "Only today's untouched lead in Month New Leads");
      assert.equal(a1Month.reconciliation?.olderUntouchedNewLeads, 1, "Older untouched tracked separately, NOT misclassified as Connected");
      assert.equal(a1Month.currentStages.connected, 1, "ONLY a1Connected is Connected (not older untouched)");
      assert.equal(a1Month.reconciliation?.unexplainedDifference, 0, "Exact reconciliation = 0");

      const allRes = await marketingManagerService.getTeamPerformanceMatrix(mmActor, { period: "all" });
      const a1All = allRes.rows.find((r) => r.employeeId === agent1Id.toString())!;
      assert.equal(a1All.newLeads, 2, "All Time includes both today and older untouched New Leads");
      assert.equal(a1All.reconciliation?.olderUntouchedNewLeads, 0);
      assert.equal(a1All.reconciliation?.unexplainedDifference, 0);
      assert.equal(a1All.outcomes.MEETING_SCHEDULED, 1, "Historical activity preserved under All Time");
      assert.equal(a1All.currentStages.meetingPlan, 1, "Current Meeting Planned = ONLY a1MeetingPlanCancelled (not historical meeting activity)");
    });

    await check("03. All 9 current stages, all 5 rejection reasons, legacy rejected, DNC, workload priority, transferred lead, and zero-lead employee reconcile cleanly", async () => {
      const res = await marketingManagerService.getTeamPerformanceMatrix(mmActor, { period: "all" });
      const a1 = res.rows.find((r) => r.employeeId === agent1Id.toString())!;
      const a2 = res.rows.find((r) => r.employeeId === agent2Id.toString())!;
      const a3 = res.rows.find((r) => r.employeeId === agent3Id.toString())!;

      // All 5 rejection reasons + legacy rejected
      assert.equal(a1.currentStages.notInterested, 1);
      assert.equal(a1.currentStages.dealLost, 1);
      assert.equal(a1.currentStages.junk, 1);
      assert.equal(a1.currentStages.bookedOther, 1);
      assert.equal(a1.currentStages.bookedBySomeone, 1);
      assert.equal(a1.reconciliation?.legacyRejected, 1);
      assert.equal(a1.currentStages.rejected, 6, "Rejected parent = 5 reasons + 1 legacy");
      assert.equal(a1.reconciliation?.dnc, 1);

      // Workload priority: PENDING > TODAY > FUTURE (a1Connected counts ONLY once in PENDING)
      assert.equal(a1.pendingFollowUps, 1);
      assert.equal(a1.futureFollowUps, 1);

      // Transferred lead counts under a3, NOT a1
      assert.equal(a3.totalAssignedLeads, 1);
      assert.equal(a3.pendingFollowUps, 1, "Stale task.assignedTo follows current owner Agent 3");

      // Zero-lead employee preserved
      assert.equal(a2.totalAssignedLeads, 0);
      assert.equal(a2.reconciliation?.unexplainedDifference, 0);

      // Team Totals & Organization Total (unique union, no double-counting)
      const mgrATotal = res.rows.find((r) => r.employeeId === `${mgrAId.toString()}::TEAM_TOTAL`)!;
      assert.equal(mgrATotal.totalAssignedLeads, 17 + 1 + 1 + 1, "Manager A Team = A1 + TL A + MgrA + A3");
      assert.equal(res.grandTotal.totalAssignedLeads, 21, "Org Total = 20 (Team A) + 1 (Team B)");
      assert.equal(res.grandTotal.reconciliation?.unexplainedDifference, 0);
    });

    await check("04. Drill-down matches counts 1:1 with masked customer PII", async () => {
      const matrix = await marketingManagerService.getTeamPerformanceMatrix(mmActor, { period: "all" });
      const a1 = matrix.rows.find((r) => r.employeeId === agent1Id.toString())!;

      const checks: Array<[string, number]> = [
        ["TOTAL_ASSIGNED", a1.totalAssignedLeads],
        ["NEW_LEADS", a1.newLeads],
        ["PENDING_FOLLOW_UPS", a1.pendingFollowUps],
        ["CURRENT_MEETING_PLAN", a1.currentStages.meetingPlan],
        ["CURRENT_DEAL_LOST", a1.currentStages.dealLost],
        ["CURRENT_REJECTED", a1.currentStages.rejected],
      ];
      for (const [metric, expected] of checks) {
        const drill = await marketingManagerService.getStageDrilldown(mmActor, {
          employeeId: agent1Id.toString(),
          metric,
          period: "all",
          page: 1,
          limit: 50,
        });
        assert.equal(drill.total, expected, `Drill-down mismatch for ${metric}`);
        for (const row of drill.rows) {
          assert.equal(row.mobile, MASKED_MOBILE);
          assert.equal(row.email, MASKED_EMAIL);
        }
      }
    });

    await check("05. Excel export contains 21-column Unified Sheet 1 + preserved Historical Activity Sheet 2", async () => {
      const { buffer, filename } = await marketingManagerService.exportTeamPerformanceExcel(mmActor, { period: "all" });
      assert.equal(filename, "neuways-team-performance-all-time.xlsx");
      const wb = xlsx.read(buffer, { type: "buffer" });
      assert.deepEqual(wb.SheetNames, ["Team Performance", "Historical Activity"]);

      const ws1 = xlsx.utils.sheet_to_json<string[]>(wb.Sheets["Team Performance"], { header: 1, defval: "" });
      const expectedHeaders = [
        "Sr. No.", "Employee Name", "Role",
        "Assigned Leads", "New Leads", "Pending Leads", "Today's Leads", "Future Leads",
        ...MM_UNIFIED_PIPELINE_COLUMNS.map((c) => c.label),
        ...MM_UNIFIED_REJECTION_COLUMNS.map((c) => c.label),
      ];
      assert.equal(expectedHeaders.length, 21);
      assert.deepEqual(ws1[3], expectedHeaders);
    });

    await check("06. Unauthorized roles strictly denied (HTTP 403)", async () => {
      for (const badActor of [adminActor, salesActor]) {
        await assert.rejects(
          () => marketingManagerService.getTeamPerformanceMatrix(badActor, { period: "all" }),
          (err: any) => err instanceof MarketingManagerHttpError && err.statusCode === 403,
        );
      }
    });

    console.log(`\nALL ${passed} MM UNIFIED PERFORMANCE MATRIX TESTS PASSED.`);
  } finally {
    invalidateUserDirectoryCache();
    (User as any).find = origUserFind;
    (Enquiry as any).find = origEnquiryFind;
    (FollowUpTask as any).find = origTaskFind;
    (EnquiryActivity as any).find = origActFind;
  }
}

runTests().catch((err) => {
  console.error("Test suite failed:", err);
  process.exit(1);
});
