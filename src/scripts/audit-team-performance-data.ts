/**
 * STRICTLY READ-ONLY Team Performance Employee-Wise Data Reconciliation Script
 *
 * ZERO writes, ZERO updates, ZERO deletes, ZERO migrations, ZERO customer PII printed.
 * Uses the existing backend MongoDB configuration (.env -> MONGODB_URI).
 *
 * Independently loads raw User, Enquiry, FollowUpTask, and EnquiryActivity records
 * (batched, no N+1) and compares per-employee calculations directly against:
 *   - TeamPerformanceService.getTeamPerformanceList()
 *   - EnquiryService.getDashboardSummary()
 *
 * Run locally after `npm run build`:
 *   cd /d "D:\DigiVation Company\Neuways\server"
 *   node dist/scripts/audit-team-performance-data.js
 */

import dotenv from "dotenv";
import mongoose, { Types } from "mongoose";
import { Enquiry, EnquiryActivity, FollowUpTask, User } from "../models/index.js";
import { TeamPerformanceService } from "../services/team-performance.service.js";
import { EnquiryService, isUnconfirmedAutomationEnquiryDoc } from "../services/enquiry.service.js";
import {
  buildStageTaskStateMap,
  isTerminalOrRejectedLead,
  resolveCurrentOperationalStage,
} from "../utils/currentStageResolver.js";
import {
  findHistoricallyProcessedEnquiryIds,
  isEnquiryDocEligibleForNewLeads,
} from "../utils/newLeadEligibility.js";
import {
  classifyFollowUpBucket,
  getBusinessTimezone,
} from "../utils/followUpSchedule.js";
import type { AuthUser } from "../types/auth.types.js";

dotenv.config();

const REQUIRED_API_NUMERIC_FIELDS = [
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

function toIdStr(raw: unknown): string | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (raw instanceof Types.ObjectId) return raw.toString();
  const obj = raw as { _id?: unknown; id?: unknown; toString?: () => string };
  if (obj._id) return toIdStr(obj._id);
  if (obj.id) return toIdStr(obj.id);
  if (typeof obj.toString === "function") {
    const str = obj.toString();
    return str && str !== "[object Object]" ? str : null;
  }
  return null;
}

function maskEnquiryId(rawId: string, leadCode?: string | null): string {
  const code = typeof leadCode === "string" && leadCode.trim() ? leadCode.trim() : rawId;
  if (code.length <= 6) return `***${code.slice(-2)}`;
  return `${code.slice(0, 3)}***${code.slice(-4)}`;
}

function formatEmployeeCode(id: string): string {
  return `EMP-${id.slice(-6).toUpperCase()}`;
}

interface DiscrepancyEntry {
  maskedEnquiryId: string;
  employeeCode: string;
  expectedMetric: string;
  actualMetric: string;
  reason: string;
}

async function main() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) {
    console.error("ERROR: MONGODB_URI is not set in environment or .env file.");
    process.exit(1);
  }

  await mongoose.connect(uri);
  try {
    const now = new Date();
    const timeZone = getBusinessTimezone();
    const tpService = new TeamPerformanceService();
    const enquiryService = new EnquiryService();

    const adminActor: AuthUser = {
      id: new Types.ObjectId().toString(),
      email: "readonly-audit@local",
      name: "Read-Only Audit",
      role: "ADMIN",
    };

    const [users, rawEnquiries, activeTasks, stageTasks, apiListRes, dashboardRes] = await Promise.all([
      User.find({})
        .select("_id role isActive isTeamActive managerId")
        .lean(),
      Enquiry.find({})
        .select(
          "_id enquiryId assignedTo status isActive isDoNotContact currentStage lastFollowUpOutcome lastFollowUpAt nextFollowUpDate nextFollowUpTime qualification journeyProgress journeyMilestones negotiation dealDone rejection meetingPlan siteVisitPlan leadOrigin automationMetadata source unassignedReason createdAt updatedAt",
        )
        .lean(),
      FollowUpTask.find({
        status: { $in: ["PENDING", "IN_PROGRESS", "RESCHEDULED"] },
      })
        .select("_id enquiryId assignedTo status purpose followUpDate followUpTime createdAt")
        .lean(),
      FollowUpTask.find({
        purpose: { $in: ["MEETING", "SITE_VISIT"] },
      })
        .select("_id enquiryId assignedTo purpose status followUpDate followUpTime createdAt")
        .lean(),
      tpService.getTeamPerformanceList(adminActor, { period: "all", limit: 100 }),
      enquiryService.getDashboardSummary(adminActor),
    ]);

    // Deduplicate raw enquiries by _id
    const seenEnquiryIds = new Set<string>();
    const uniqueEnquiries: any[] = [];
    const enquiryById = new Map<string, any>();
    let globalDuplicateEnquiries = 0;
    let unassignedCount = 0;
    let inactiveTotal = 0;
    let unconfirmedAutomationTotal = 0;

    const discrepancies: DiscrepancyEntry[] = [];

    for (const doc of rawEnquiries || []) {
      const id = toIdStr(doc._id);
      if (!id) continue;
      if (seenEnquiryIds.has(id)) {
        globalDuplicateEnquiries += 1;
        continue;
      }
      seenEnquiryIds.add(id);
      uniqueEnquiries.push(doc);
      enquiryById.set(id, doc);
      if (!toIdStr(doc.assignedTo)) unassignedCount += 1;
      if (doc.isActive === false) inactiveTotal += 1;
      if (isUnconfirmedAutomationEnquiryDoc(doc)) unconfirmedAutomationTotal += 1;
    }

    const stageTaskStateByLead = buildStageTaskStateMap(stageTasks || [], enquiryById);

    const newLeadCandidates = uniqueEnquiries
      .filter((d) => isEnquiryDocEligibleForNewLeads(d, { isUnconfirmedAutomation: isUnconfirmedAutomationEnquiryDoc }))
      .map((d) => toIdStr(d._id) || "")
      .filter(Boolean);
    const processedNewIds = newLeadCandidates.length
      ? await findHistoricallyProcessedEnquiryIds(newLeadCandidates, { EnquiryActivity, FollowUpTask })
      : new Set<string>();
    const untouchedNewIds = new Set(newLeadCandidates.filter((id) => !processedNewIds.has(id)));

    // Flag stale task owner mismatches (task.assignedTo !== lead.assignedTo)
    let staleTaskOwnerMismatches = 0;
    for (const t of activeTasks || []) {
      const eid = toIdStr(t.enquiryId);
      const taskOwner = toIdStr(t.assignedTo);
      if (!eid) continue;
      const lead = enquiryById.get(eid);
      if (!lead || isTerminalOrRejectedLead(lead)) continue;
      const leadOwner = toIdStr(lead.assignedTo);
      if (leadOwner && taskOwner && leadOwner !== taskOwner) {
        staleTaskOwnerMismatches += 1;
        if (discrepancies.length < 50) {
          discrepancies.push({
            maskedEnquiryId: maskEnquiryId(eid, lead.enquiryId),
            employeeCode: formatEmployeeCode(leadOwner),
            expectedMetric: `TASK_OWNER=${formatEmployeeCode(leadOwner)}`,
            actualMetric: `TASK_OWNER=${formatEmployeeCode(taskOwner)}`,
            reason: "STALE_TASK_OWNER_MISMATCH",
          });
        }
      }
    }

    const apiRowByEmpId = new Map<string, any>();
    for (const r of apiListRes.employees || []) {
      apiRowByEmpId.set(r.employeeId, r);
    }

    const targetUsers = (users || []).filter((u: any) =>
      ["MANAGER", "TEAM_LEADER", "SALES"].includes(String(u.role)),
    );

    const leadsByOwner = new Map<string, any[]>();
    for (const doc of uniqueEnquiries) {
      const oid = toIdStr(doc.assignedTo);
      if (!oid) continue;
      const arr = leadsByOwner.get(oid) || [];
      arr.push(doc);
      leadsByOwner.set(oid, arr);
    }

    const tasksByOwner = new Map<string, any[]>();
    for (const t of activeTasks || []) {
      const oid = toIdStr(t.assignedTo);
      if (!oid) continue;
      const arr = tasksByOwner.get(oid) || [];
      arr.push(t);
      tasksByOwner.set(oid, arr);
    }

    const missingApiFieldSummary: Record<string, number> = {};
    const employeeRows: Array<Record<string, string | number | boolean>> = [];

    let orgAssignedSum = 0;
    let orgPendingSum = 0;
    let orgTodaySum = 0;
    let orgFutureSum = 0;
    let orgInactiveAssigned = 0;
    let orgAutomationAssigned = 0;

    for (const u of targetUsers) {
      const empId = toIdStr(u._id);
      if (!empId) continue;
      const empCode = formatEmployeeCode(empId);
      const owned = leadsByOwner.get(empId) || [];
      const seenOwned = new Set<string>();
      let duplicateCount = 0;

      const stageCounts = {
        newLead: 0,
        connected: 0,
        detailsShared: 0,
        meetingPlan: 0,
        siteVisitPlan: 0,
        meetingDone: 0,
        siteVisitCompleted: 0,
        negotiation: 0,
        dealDone: 0,
        rejected: 0,
        excluded: 0,
        unresolved: 0,
      };

      // Deduplicate active tasks by enquiryId with PENDING > TODAY > FUTURE priority
      const bestBucketByLead = new Map<string, "PENDING" | "TODAY" | "FUTURE">();
      for (const t of tasksByOwner.get(empId) || []) {
        const eid = toIdStr(t.enquiryId);
        if (!eid) continue;
        const lead = enquiryById.get(eid);
        if (lead && isTerminalOrRejectedLead(lead)) continue;
        const bucket = classifyFollowUpBucket(t.followUpDate, t.followUpTime, now, timeZone);
        if (!bucket) continue;
        const prev = bestBucketByLead.get(eid);
        if (
          !prev ||
          (prev !== "PENDING" && bucket === "PENDING") ||
          (prev === "FUTURE" && bucket === "TODAY")
        ) {
          bestBucketByLead.set(eid, bucket);
        }
      }

      let pending = 0;
      let today = 0;
      let future = 0;

      for (const doc of owned) {
        const lid = toIdStr(doc._id) || "";
        if (seenOwned.has(lid)) {
          duplicateCount += 1;
          continue;
        }
        seenOwned.add(lid);

        if (doc.isActive === false) {
          orgInactiveAssigned += 1;
          if (discrepancies.length < 50) {
            discrepancies.push({
              maskedEnquiryId: maskEnquiryId(lid, doc.enquiryId),
              employeeCode: empCode,
              expectedMetric: "EXCLUDED_INACTIVE",
              actualMetric: "INCLUDED_IN_ASSIGNED",
              reason: "INACTIVE_ENQUIRY_INCLUDED",
            });
          }
        }
        if (isUnconfirmedAutomationEnquiryDoc(doc)) {
          orgAutomationAssigned += 1;
          if (discrepancies.length < 50) {
            discrepancies.push({
              maskedEnquiryId: maskEnquiryId(lid, doc.enquiryId),
              employeeCode: empCode,
              expectedMetric: "EXCLUDED_AUTOMATION",
              actualMetric: "INCLUDED_IN_ASSIGNED",
              reason: "UNCONFIRMED_AUTOMATION_INCLUDED",
            });
          }
        }

        if (!isTerminalOrRejectedLead(doc)) {
          const b =
            bestBucketByLead.get(lid) ||
            (doc.nextFollowUpDate
              ? classifyFollowUpBucket(doc.nextFollowUpDate, doc.nextFollowUpTime, now, timeZone)
              : null);
          if (b === "PENDING") pending += 1;
          else if (b === "TODAY") today += 1;
          else if (b === "FUTURE") future += 1;
        }

        const resolved = resolveCurrentOperationalStage(doc, {
          isUntouchedNewLead: untouchedNewIds.has(lid),
          taskState: stageTaskStateByLead.get(lid),
        });

        if (resolved.bucket === "newLead") stageCounts.newLead += 1;
        else if (resolved.bucket === "connected") stageCounts.connected += 1;
        else if (resolved.bucket === "detailsShared") stageCounts.detailsShared += 1;
        else if (resolved.bucket === "meetingPlan") stageCounts.meetingPlan += 1;
        else if (resolved.bucket === "siteVisitPlan") stageCounts.siteVisitPlan += 1;
        else if (resolved.bucket === "meetingDone") stageCounts.meetingDone += 1;
        else if (resolved.bucket === "siteVisitCompleted") stageCounts.siteVisitCompleted += 1;
        else if (resolved.bucket === "negotiation") stageCounts.negotiation += 1;
        else if (resolved.bucket === "dealDone") stageCounts.dealDone += 1;
        else if (resolved.isRejected) stageCounts.rejected += 1;
        else if (resolved.bucket === "dnc" || resolved.bucket === "otherOutcomes") stageCounts.excluded += 1;
        else stageCounts.unresolved += 1;
      }

      const stageSum =
        stageCounts.newLead +
        stageCounts.connected +
        stageCounts.detailsShared +
        stageCounts.meetingPlan +
        stageCounts.siteVisitPlan +
        stageCounts.meetingDone +
        stageCounts.siteVisitCompleted +
        stageCounts.negotiation +
        stageCounts.dealDone +
        stageCounts.rejected +
        stageCounts.excluded +
        stageCounts.unresolved;

      const unexplainedDifference = seenOwned.size - stageSum;

      // Compare against TeamPerformanceService API response row
      const apiRow = apiRowByEmpId.get(empId);
      let apiMismatches = 0;
      if (apiRow) {
        for (const field of REQUIRED_API_NUMERIC_FIELDS) {
          if (typeof apiRow[field] !== "number" || !Number.isFinite(apiRow[field])) {
            missingApiFieldSummary[field] = (missingApiFieldSummary[field] || 0) + 1;
            apiMismatches += 1;
          }
        }
        const pairs: Array<[string, number, unknown]> = [
          ["totalCurrentlyAssignedLeads", seenOwned.size, apiRow.totalCurrentlyAssignedLeads],
          ["newLeads", stageCounts.newLead, apiRow.newLeads],
          ["pendingFollowUps", pending, apiRow.pendingFollowUps],
          ["todaysFollowUps", today, apiRow.todaysFollowUps],
          ["futureFollowUps", future, apiRow.futureFollowUps],
          ["connected", stageCounts.connected, apiRow.connected],
          ["detailsShared", stageCounts.detailsShared, apiRow.detailsShared],
          ["meetingPlanned", stageCounts.meetingPlan, apiRow.meetingPlanned],
          ["siteVisitPlanned", stageCounts.siteVisitPlan, apiRow.siteVisitPlanned],
          ["meetingDone", stageCounts.meetingDone, apiRow.meetingDone],
          ["siteVisitDone", stageCounts.siteVisitCompleted, apiRow.siteVisitDone],
          ["negotiation", stageCounts.negotiation, apiRow.negotiation],
          ["dealDoneCurrent", stageCounts.dealDone, apiRow.dealDoneCurrent],
          ["rejected", stageCounts.rejected, apiRow.rejected],
        ];
        for (const [metric, expected, actual] of pairs) {
          if (expected !== actual) {
            apiMismatches += 1;
            if (discrepancies.length < 50) {
              discrepancies.push({
                maskedEnquiryId: "EMP_ROW",
                employeeCode: empCode,
                expectedMetric: `${metric}=${expected}`,
                actualMetric: `${metric}=${String(actual)}`,
                reason: actual === undefined ? "MISSING_API_FIELD" : "SERVICE_VS_INDEPENDENT_MISMATCH",
              });
            }
          }
        }
      }

      orgAssignedSum += seenOwned.size;
      orgPendingSum += pending;
      orgTodaySum += today;
      orgFutureSum += future;

      employeeRows.push({
        employeeCode: empCode,
        role: String(u.role),
        isActive: u.isActive !== false,
        totalAssigned: seenOwned.size,
        new: stageCounts.newLead,
        pending,
        today,
        future,
        connected: stageCounts.connected,
        detailsShared: stageCounts.detailsShared,
        meetingPlanned: stageCounts.meetingPlan,
        siteVisitPlanned: stageCounts.siteVisitPlan,
        meetingDone: stageCounts.meetingDone,
        siteVisitDone: stageCounts.siteVisitCompleted,
        negotiation: stageCounts.negotiation,
        dealDone: stageCounts.dealDone,
        rejected: stageCounts.rejected,
        excluded: stageCounts.excluded,
        unresolved: stageCounts.unresolved,
        duplicateCount,
        unexplainedDifference,
        apiMismatches,
      });
    }

    const dashData: any = dashboardRes?.data || {};

    console.log(
      JSON.stringify(
        {
          mode: "READ_ONLY_TEAM_PERFORMANCE_AUDIT",
          referenceTimestampUtc: now.toISOString(),
          businessTimeZone: timeZone,
          totals: {
            totalRawEnquiries: (rawEnquiries || []).length,
            uniqueEnquiries: uniqueEnquiries.length,
            globalDuplicateEnquiries,
            unassignedCount,
            inactiveTotal,
            unconfirmedAutomationTotal,
            orgAssignedSum,
            orgInactiveAssigned,
            orgAutomationAssigned,
            orgPendingSum,
            orgTodaySum,
            orgFutureSum,
            staleTaskOwnerMismatches,
          },
          dashboardComparison: {
            totalLeads: dashData.totalLeadsCount ?? dashData.activePipelineCount ?? null,
            newLeads: dashData.newLeadsCount ?? null,
            pendingFollowUps: dashData.pendingFollowUpsCount ?? dashData.overdueFollowUpsCount ?? null,
            todaysFollowUps: dashData.todaysFollowUpsCount ?? null,
            futureFollowUps: dashData.futureFollowUpsCount ?? null,
            currentPipeline: dashData.currentPipeline ?? null,
          },
          missingApiFieldSummary,
          employeeReconciliationTable: employeeRows.sort(
            (a, b) => Number(b.totalAssigned) - Number(a.totalAssigned),
          ),
          discrepancySample: discrepancies,
        },
        null,
        2,
      ),
    );
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("Read-only Team Performance audit failed:", err);
  process.exit(1);
});
