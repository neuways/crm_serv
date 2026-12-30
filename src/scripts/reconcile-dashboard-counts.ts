/**
 * STRICTLY READ-ONLY Production Dashboard Count Reconciliation Script
 *
 * Guarantees:
 * - ZERO database writes, ZERO migrations, ZERO notifications, ZERO PII printed.
 * - Uses only .find(), .countDocuments(), and read-only service methods.
 * - Connects using MONGODB_URI from .env (or explicit env var).
 *
 * Usage (Windows CMD inside D:\DigiVation Company\Neuways\server):
 *   npm run build
 *   node dist/scripts/reconcile-dashboard-counts.js
 */

import dotenv from "dotenv";
import mongoose from "mongoose";
import { User } from "../models/user.model.js";
import { Enquiry } from "../models/enquiry.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import {
  EnquiryService,
  isUnconfirmedAutomationEnquiryDoc,
  UNCONFIRMED_AUTOMATION_ENQUIRY_MATCH,
} from "../services/enquiry.service.js";
import {
  classifyFollowUpBucket,
  getBusinessTimezone,
} from "../utils/followUpSchedule.js";
import { findHistoricallyProcessedEnquiryIds } from "../utils/newLeadEligibility.js";
import type { AuthUser } from "../types/auth.types.js";

dotenv.config();

async function main() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) {
    console.error("Missing MONGODB_URI environment variable.");
    process.exit(1);
  }

  await mongoose.connect(uri);
  try {
    const timeZone = getBusinessTimezone();
    const now = new Date();
    const adminDoc = await User.findOne({ role: "ADMIN", isActive: true })
      .select("_id name email role")
      .lean();

    if (!adminDoc) {
      throw new Error("No active ADMIN account found for read-only reconciliation.");
    }

    const adminActor: AuthUser = {
      id: String(adminDoc._id),
      name: String(adminDoc.name || "Admin"),
      email: String(adminDoc.email || ""),
      role: "ADMIN",
    };

    const enquiryService = new EnquiryService();

    const [
      totalEnquiryDocs,
      unconfirmedAutomationDocs,
      activeEligibleEnquiries,
      activeTasks,
      sumToday,
      sumWeek,
      sumMonth,
      schedToday,
      pendingPage,
      futurePage,
      newLeadsToday,
      newLeadsAll,
    ] = await Promise.all([
      Enquiry.countDocuments({}),
      Enquiry.countDocuments(UNCONFIRMED_AUTOMATION_ENQUIRY_MATCH),
      Enquiry.find({
        status: "ACTIVE",
        isActive: { $ne: false },
        isDoNotContact: { $ne: true },
        "dealDone.isConfirmed": { $ne: true },
        $nor: [UNCONFIRMED_AUTOMATION_ENQUIRY_MATCH],
      })
        .select(
          "_id currentStage lastFollowUpOutcome lastFollowUpAt leadOrigin automationMetadata source unassignedReason assignedTo dealDone rejection",
        )
        .lean(),
      FollowUpTask.find({
        status: { $in: ["PENDING", "IN_PROGRESS", "RESCHEDULED"] },
      })
        .select("_id enquiryId followUpDate followUpTime status purpose isInitialTask")
        .lean(),
      enquiryService.getDashboardSummary(adminActor, {
        period: "today",
        referenceNow: now,
      }),
      enquiryService.getDashboardSummary(adminActor, {
        period: "week",
        referenceNow: now,
      }),
      enquiryService.getDashboardSummary(adminActor, {
        period: "month",
        referenceNow: now,
      }),
      enquiryService.getFollowUpSchedule(adminActor, {
        countsOnly: true,
        classificationMode: "manager_activity",
        period: "today",
        referenceNow: now,
      }),
      enquiryService.getPendingOverdueFollowUps(adminActor, {
        page: 1,
        limit: 1,
        referenceNow: now,
      }),
      enquiryService.getFollowUpSchedule(adminActor, {
        bucket: "FUTURE",
        countsOnly: true,
        stageMode: "categories",
        classificationMode: "manager_activity",
        referenceNow: now,
      }),
      enquiryService.listEnquiries(
        {
          newLeadsOnly: true,
          status: "ACTIVE",
          excludeCompletedDeals: true,
          period: "today",
          dateField: "createdAt",
          page: 1,
          limit: 1,
        },
        adminActor,
      ),
      enquiryService.listEnquiries(
        {
          newLeadsOnly: true,
          status: "ACTIVE",
          excludeCompletedDeals: true,
          page: 1,
          limit: 1,
        },
        adminActor,
      ),
    ]);

    const activeEligibleMap = new Map<string, any>();
    for (const e of activeEligibleEnquiries || []) {
      if (isUnconfirmedAutomationEnquiryDoc(e)) continue;
      if (e.rejection?.reason) continue;
      activeEligibleMap.set(String(e._id), e);
    }

    const rawTaskBuckets = { PENDING: 0, TODAY: 0, FUTURE: 0, ORPHAN_OR_EXCLUDED: 0 };
    const uniqueTaskBuckets = {
      PENDING: new Set<string>(),
      TODAY: new Set<string>(),
      FUTURE: new Set<string>(),
    };
    const untouchedInitialFuture = new Set<string>();
    const untouchedInitialPending = new Set<string>();

    for (const t of activeTasks || []) {
      const eid = String(t.enquiryId || "");
      const enq = activeEligibleMap.get(eid);
      if (!enq) {
        rawTaskBuckets.ORPHAN_OR_EXCLUDED++;
        continue;
      }
      const bucket = classifyFollowUpBucket(
        t.followUpDate,
        t.followUpTime,
        now,
        timeZone,
      );
      if (!bucket) {
        rawTaskBuckets.ORPHAN_OR_EXCLUDED++;
        continue;
      }
      rawTaskBuckets[bucket]++;
      uniqueTaskBuckets[bucket].add(eid);
      if (
        t.isInitialTask &&
        !enq.lastFollowUpOutcome &&
        !enq.lastFollowUpAt
      ) {
        if (bucket === "FUTURE") untouchedInitialFuture.add(eid);
        if (bucket === "PENDING") untouchedInitialPending.add(eid);
      }
    }

    const processedIds = await findHistoricallyProcessedEnquiryIds(
      Array.from(activeEligibleMap.keys()),
      { EnquiryActivity, FollowUpTask },
    );

    const summaryStats = {
      mode: "READ_ONLY_RECONCILIATION",
      executedAt: now.toISOString(),
      businessTimezone: timeZone,
      rawDatabase: {
        totalEnquiryDocs,
        unconfirmedAutomationDocs,
        activeEligibleNonAutoEnquiries: activeEligibleMap.size,
        activeEligibleWithHistoricalActivityOrTask: processedIds.size,
        rawActiveTaskCounts: rawTaskBuckets,
        uniqueActiveEnquiryTaskBuckets: {
          pending: uniqueTaskBuckets.PENDING.size,
          today: uniqueTaskBuckets.TODAY.size,
          future: uniqueTaskBuckets.FUTURE.size,
          untouchedInitialPending: untouchedInitialPending.size,
          untouchedInitialFuture: untouchedInitialFuture.size,
        },
      },
      apiServiceOutputs: {
        totalLeadsAllTime: sumToday.data?.totalLeadsCount ?? null,
        newLeadsToday: newLeadsToday.pagination.total,
        newLeadsAllTime: newLeadsAll.pagination.total,
        dashboardSummary: {
          today: {
            pending: sumToday.data?.pendingFollowUpsCount ?? null,
            future: sumToday.data?.futureFollowUpsCount ?? null,
          },
          week: {
            pending: sumWeek.data?.pendingFollowUpsCount ?? null,
            future: sumWeek.data?.futureFollowUpsCount ?? null,
          },
          month: {
            pending: sumMonth.data?.pendingFollowUpsCount ?? null,
            future: sumMonth.data?.futureFollowUpsCount ?? null,
          },
        },
        followUpScheduleToday: {
          pending: schedToday.data?.counts.pending ?? null,
          today: schedToday.data?.counts.today ?? null,
          future: schedToday.data?.counts.future ?? null,
        },
        pendingFollowUpsPageTotal: pendingPage.data?.totalOverdueCount ?? null,
        futureFollowUpsPageTotal:
          futurePage.data?.outcomeStageCounts?.totals.future ?? null,
      },
      reconciliationChecks: {
        pendingPeriodInvariant:
          sumToday.data?.pendingFollowUpsCount ===
            sumWeek.data?.pendingFollowUpsCount &&
          sumWeek.data?.pendingFollowUpsCount ===
            sumMonth.data?.pendingFollowUpsCount,
        futurePeriodInvariant:
          sumToday.data?.futureFollowUpsCount ===
            sumWeek.data?.futureFollowUpsCount &&
          sumWeek.data?.futureFollowUpsCount ===
            sumMonth.data?.futureFollowUpsCount,
        pendingMatchesSchedule:
          sumToday.data?.pendingFollowUpsCount ===
          schedToday.data?.counts.pending,
        pendingMatchesOverduePage:
          sumToday.data?.pendingFollowUpsCount ===
          pendingPage.data?.totalOverdueCount,
        futureMatchesSchedule:
          sumToday.data?.futureFollowUpsCount ===
          schedToday.data?.counts.future,
        futureMatchesFuturePage:
          sumToday.data?.futureFollowUpsCount ===
          futurePage.data?.outcomeStageCounts?.totals.future,
      },
    };

    console.log(JSON.stringify(summaryStats, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("[Reconcile Read-Only Error]", err?.message || err);
  process.exit(1);
});
