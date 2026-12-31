/**
 * STRICTLY READ-ONLY Lead Qualification Matrix Reconciliation Diagnostic Script
 *
 * ZERO writes, ZERO updates, ZERO deletes, ZERO migrations, ZERO customer PII printed.
 * Uses the existing backend MongoDB configuration (.env -> MONGODB_URI).
 *
 * Run locally after `npm run build`:
 *   cd /d "D:\DigiVation Company\Neuways\server"
 *   node dist/scripts/audit-qualification-reconciliation.js
 */

import dotenv from "dotenv";
import mongoose, { Types } from "mongoose";
import { Enquiry, EnquiryActivity, FollowUpTask } from "../models/index.js";
import { EnquiryService, isUnconfirmedAutomationEnquiryDoc } from "../services/enquiry.service.js";
import {
  buildStageTaskStateMap,
  resolveCurrentOperationalStage,
} from "../utils/currentStageResolver.js";
import {
  findHistoricallyProcessedEnquiryIds,
  isEnquiryDocEligibleForNewLeads,
} from "../utils/newLeadEligibility.js";
import { resolveQualificationFromStage } from "../utils/stageQualification.js";
import type { AuthUser } from "../types/auth.types.js";

dotenv.config();

function maskEnquiryId(rawId: string, leadCode?: string | null): string {
  const code = typeof leadCode === "string" && leadCode.trim() ? leadCode.trim() : rawId;
  if (code.length <= 6) return `***${code.slice(-2)}`;
  return `${code.slice(0, 3)}***${code.slice(-4)}`;
}

async function main() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) {
    console.error("ERROR: MONGODB_URI is not set in environment or .env file.");
    process.exit(1);
  }

  await mongoose.connect(uri);
  try {
    const enquiryService = new EnquiryService();
    const adminActor: AuthUser = {
      id: new Types.ObjectId().toString(),
      email: "readonly-audit@local",
      name: "Read-Only Audit",
      role: "ADMIN",
    };

    const [summaryRes, qualRes, qualZeroRes, dashNewTodayRes, dashNewAllTimeRes, allEnquiries] = await Promise.all([
      enquiryService.getDashboardSummary(adminActor),
      enquiryService.getLeadQualificationOverview(adminActor, {
        newLeadsPeriod: "today",
        limit: 100,
      }),
      enquiryService.getLeadQualificationOverview(adminActor, {
        newLeadsPeriod: "today",
        category: "COLD",
        matrixProgress: 0,
        limit: 100,
      }),
      enquiryService.listEnquiries(
        {
          newLeadsOnly: true,
          status: "ACTIVE",
          excludeCompletedDeals: true,
          period: "today",
          dateField: "createdAt",
          limit: 100,
        } as any,
        adminActor,
      ),
      enquiryService.listEnquiries(
        {
          newLeadsOnly: true,
          status: "ACTIVE",
          excludeCompletedDeals: true,
          limit: 100,
        } as any,
        adminActor,
      ),
      Enquiry.find({})
        .select(
          "_id enquiryId status isActive isDoNotContact currentStage lastFollowUpOutcome lastFollowUpAt journeyProgress journeyMilestones meetingPlan siteVisitPlan negotiation dealDone rejection leadOrigin automationMetadata source unassignedReason assignedTo createdAt updatedAt",
        )
        .lean(),
    ]);

    const seenIds = new Set<string>();
    let duplicateIds = 0;
    const uniqueDocs: any[] = [];
    for (const d of allEnquiries || []) {
      const id = String(d._id);
      if (seenIds.has(id)) {
        duplicateIds += 1;
        continue;
      }
      seenIds.add(id);
      uniqueDocs.push(d);
    }

    const objIds = uniqueDocs
      .map((d) => String(d._id))
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));

    const stageTasks = objIds.length
      ? await FollowUpTask.find({
          enquiryId: { $in: objIds },
          purpose: { $in: ["MEETING", "SITE_VISIT"] },
        })
          .select("_id enquiryId assignedTo purpose status followUpDate followUpTime createdAt")
          .lean()
      : [];

    const docMap = new Map(uniqueDocs.map((d) => [String(d._id), d]));
    const taskStateMap = buildStageTaskStateMap(stageTasks, docMap);

    const newCandidates = uniqueDocs
      .filter((d) => !isUnconfirmedAutomationEnquiryDoc(d) && isEnquiryDocEligibleForNewLeads(d))
      .map((d) => String(d._id));
    const processedNewIds = newCandidates.length
      ? await findHistoricallyProcessedEnquiryIds(newCandidates, { EnquiryActivity, FollowUpTask })
      : new Set<string>();
    const untouchedNewIds = new Set(newCandidates.filter((id) => !processedNewIds.has(id)));

    const cellCounts: Record<string, number> = {
      "COLD:0": 0,
      "COLD:10": 0,
      "WARM:20": 0,
      "WARM:30": 0,
      "HOT:40": 0,
      "WARM:50": 0,
      "HOT:60": 0,
      "HOT:80": 0,
      "COMPLETED:100": 0,
    };
    const exclusions = {
      rejected: 0,
      dnc: 0,
      inactive: 0,
      unconfirmedAutomation: 0,
      other: 0,
      unresolved: 0,
    };
    const legacyFivePercentRows: Array<Record<string, string | number>> = [];
    const discrepancyRows: Array<Record<string, string | number>> = [];

    for (const d of uniqueDocs) {
      const id = String(d._id);
      const masked = maskEnquiryId(id, d.enquiryId);
      const storedPct = typeof d.journeyProgress === "number" ? d.journeyProgress : null;
      const latestOut = String(d.lastFollowUpOutcome || "NONE");

      if (isUnconfirmedAutomationEnquiryDoc(d)) {
        exclusions.unconfirmedAutomation += 1;
        continue;
      }
      if (d.isActive === false) {
        exclusions.inactive += 1;
        continue;
      }
      if (d.isDoNotContact === true) {
        exclusions.dnc += 1;
        continue;
      }
      const isDealDoneCandidate =
        Boolean(d.dealDone?.isConfirmed) ||
        String(d.currentStage || "").trim().toUpperCase() === "DEAL_DONE";
      if (d.status === "CLOSED" && !isDealDoneCandidate) {
        const closedStage = resolveCurrentOperationalStage(d, { taskState: taskStateMap.get(id) });
        if (closedStage.isRejected || closedStage.parentCategory === "REJECTED") {
          exclusions.rejected += 1;
          discrepancyRows.push({
            maskedEnquiryId: masked,
            currentStage: closedStage.displayLabel,
            latestInteraction: latestOut,
            previousQualification: storedPct !== null ? `${storedPct}%` : "N/A",
            correctQualification: "EXCLUDED",
            exclusionReason: `REJECTED:${closedStage.rejectionReasonCode || "LEGACY"}`,
          });
        } else {
          exclusions.other += 1;
          discrepancyRows.push({
            maskedEnquiryId: masked,
            currentStage: closedStage.displayLabel,
            latestInteraction: latestOut,
            previousQualification: storedPct !== null ? `${storedPct}%` : "N/A",
            correctQualification: "EXCLUDED",
            exclusionReason: "CLOSED_OTHER",
          });
        }
        continue;
      }

      const resolved = resolveCurrentOperationalStage(d, {
        isUntouchedNewLead: untouchedNewIds.has(id),
        taskState: taskStateMap.get(id),
      });
      const qual = resolveQualificationFromStage(resolved);
      if (!qual) {
        if (resolved.isRejected || resolved.parentCategory === "REJECTED") exclusions.rejected += 1;
        else if (resolved.parentCategory === "DNC") exclusions.dnc += 1;
        else exclusions.unresolved += 1;
        continue;
      }

      const key = `${qual.category}:${qual.percentage}`;
      cellCounts[key] = (cellCounts[key] || 0) + 1;

      if (storedPct === 5 || latestOut === "CALL_BACK_REQUESTED") {
        legacyFivePercentRows.push({
          maskedEnquiryId: masked,
          currentStage: resolved.displayLabel,
          latestInteraction: latestOut,
          previousQualification: storedPct !== null ? `${storedPct}%` : "N/A",
          correctQualification: `${qual.category} ${qual.percentage}%`,
          exclusionReason: "NONE (reclassified from legacy 5% / callback)",
        });
      }
    }

    const totalCold = cellCounts["COLD:0"] + cellCounts["COLD:10"];
    const totalWarm = cellCounts["WARM:20"] + cellCounts["WARM:30"] + cellCounts["WARM:50"];
    const totalHot = cellCounts["HOT:40"] + cellCounts["HOT:60"] + cellCounts["HOT:80"];
    const totalCompleted = cellCounts["COMPLETED:100"];
    const totalClassified = totalCold + totalWarm + totalHot + totalCompleted;

    const apiData = qualRes.data;
    const summaryData: any = summaryRes.data || {};
    const cp: any = summaryData.currentPipeline || {};

    // Compare Dashboard New Leads (today createdAt vs all-time) against Qualification 0% New Lead
    const dashTodayList: any[] = dashNewTodayRes?.enquiries || [];
    const dashAllTimeList: any[] = dashNewAllTimeRes?.enquiries || [];
    const qualZeroList: any[] = qualZeroRes?.data?.prospects || [];
    const getEid = (item: any) => String(item?.enquiryId || item?._id || item?.id || "");
    const dashTodayIds = new Set(dashTodayList.map((e) => String(e?._id || e?.id || "")).filter(Boolean));
    const dashAllTimeIds = new Set(dashAllTimeList.map((e) => String(e?._id || e?.id || "")).filter(Boolean));
    const qualZeroIds = new Set(qualZeroList.map(getEid).filter(Boolean));
    const commonIdsCount = [...qualZeroIds].filter((id) => dashTodayIds.has(id)).length;
    const dashboardOnlyIds = [...dashTodayIds].filter((id) => !qualZeroIds.has(id));
    const qualificationOnlyIds = [...qualZeroIds].filter((id) => !dashTodayIds.has(id));
    const allTimeCommonCount = [...qualZeroIds].filter((id) => dashAllTimeIds.has(id)).length;
    const allTimeQualOnly = [...qualZeroIds].filter((id) => !dashAllTimeIds.has(id));
    const allTimeDashOnly = [...dashAllTimeIds].filter((id) => !qualZeroIds.has(id));

    const istTodayKey = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const differenceReasons: Record<string, number> = {};
    for (const id of qualificationOnlyIds) {
      const doc = docMap.get(id);
      const createdKey = doc?.createdAt
        ? new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Kolkata",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).format(new Date(doc.createdAt))
        : "MISSING_CREATED_AT";
      const reason =
        createdKey !== istTodayKey
          ? `CREATED_BEFORE_TODAY_PERIOD (${createdKey})`
          : !doc?.assignedTo
            ? "UNASSIGNED_NEW_LEAD"
            : "ELIGIBILITY_DIFFERENCE";
      differenceReasons[reason] = (differenceReasons[reason] || 0) + 1;
    }

    console.log(
      JSON.stringify(
        {
          mode: "READ_ONLY_AUDIT",
          totalDashboardLeads: summaryData.totalLeadsCount ?? summaryData.activePipelineCount ?? null,
          totalUniqueIdsExamined: uniqueDocs.length,
          duplicateIds,
          totalClassified,
          headerSums: {
            cold: totalCold,
            warm: totalWarm,
            hot: totalHot,
            completed: totalCompleted,
          },
          cells: cellCounts,
          newLeadReconciliation: {
            dashboardNewLeadCount: dashTodayIds.size,
            dashboardNewLeadAllTimeCount: dashAllTimeIds.size,
            qualificationZeroCount: qualZeroIds.size,
            commonIdsCount,
            dashboardOnlyMaskedIds: dashboardOnlyIds.map((id) => maskEnquiryId(id, docMap.get(id)?.enquiryId)),
            qualificationOnlyMaskedIds: qualificationOnlyIds.map((id) => maskEnquiryId(id, docMap.get(id)?.enquiryId)),
            allTimeParity: {
              commonIdsCount: allTimeCommonCount,
              dashboardOnlyCount: allTimeDashOnly.length,
              qualificationOnlyCount: allTimeQualOnly.length,
            },
            differenceReasons,
            effectiveDateFilters: {
              dashboardNewLeadsKpi: { period: "today", dateField: "createdAt", todayIst: istTodayKey },
              dashboardNewLeadsAllTime: { period: "ALL_TIME", dateField: "none" },
              qualificationMatrix: { period: "ALL_TIME_LIVE_INVENTORY", newLeadsPeriod: "today" },
            },
            effectiveOwnershipScope: "ADMIN_ORG_WIDE (excludes inactive & unconfirmed automation)",
          },
          apiReportedHeaders: apiData
            ? {
                cold: apiData.matrixColdCount,
                warm: apiData.matrixWarmCount,
                hot: apiData.matrixHotCount,
                completed: apiData.completedDealsCount,
                matrixPercentValues: apiData.matrixPercentValues,
                reconciliation: apiData.reconciliation,
              }
            : null,
          pipelineVsMatrix: {
            connected: { pipeline: cp.connected, matrix10: cellCounts["COLD:10"] },
            detailsShared: { pipeline: cp.detailsShared, matrix20: cellCounts["WARM:20"] },
            meetingPlanned: { pipeline: cp.meetingPlanned, matrix30: cellCounts["WARM:30"] },
            meetingDone: { pipeline: cp.meetingDone, matrix40: cellCounts["HOT:40"] },
            siteVisitPlanned: { pipeline: cp.siteVisitPlanned, matrix50: cellCounts["WARM:50"] },
            siteVisitDone: { pipeline: cp.siteVisitDone, matrix60: cellCounts["HOT:60"] },
            negotiation: { pipeline: cp.negotiation, matrix80: cellCounts["HOT:80"] },
            dealDone: { pipeline: cp.dealDone, matrix100: cellCounts["COMPLETED:100"] },
          },
          exclusions,
          legacy5PercentOrCallbackCount: legacyFivePercentRows.length,
          legacy5PercentOrCallbackSample: legacyFivePercentRows.slice(0, 25),
          excludedSample: discrepancyRows.slice(0, 25),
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
  console.error("Read-only audit failed:", err);
  process.exit(1);
});
