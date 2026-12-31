/**
 * Strictly READ-ONLY Production Audit Script:
 * Marketing Manager Unified Team Performance Matrix (21 Columns + Reconciliation)
 *
 * Usage (from D:\DigiVation Company\Neuways\server):
 *   npm run build
 *   node dist/scripts/audit-mm-unified-performance.js --period=all
 *   node dist/scripts/audit-mm-unified-performance.js --period=month
 *
 * Safety guarantees:
 *  - ZERO database writes, migrations, updates, or deletes.
 *  - ZERO raw customer PII (names, phones, emails) printed.
 *  - Masked employee IDs only in console output.
 */

import dotenv from "dotenv";
import mongoose from "mongoose";
import {
  marketingManagerService,
  MmDatePreset,
} from "../services/marketing-manager.service.js";
import type { AuthUser } from "../types/auth.types.js";

dotenv.config();

function parseArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : undefined;
}

function maskId(raw: string): string {
  if (!raw || raw.length <= 6) return raw || "—";
  return `…${raw.slice(-6)}`;
}

async function main() {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    console.error("ERROR: MONGODB_URI is not set in environment.");
    process.exit(1);
  }

  const periodArg = (parseArg("period") || "all").toLowerCase() as MmDatePreset;
  const startDate = parseArg("startDate");
  const endDate = parseArg("endDate");

  await mongoose.connect(mongoUri, { readPreference: "secondaryPreferred" });

  try {
    // Synthetic read-only caller token representing authorized MM scope (never writes to DB)
    const auditCaller: AuthUser = {
      id: "000000000000000000000000",
      name: "Read-Only Audit",
      email: "audit@internal.local",
      role: "MARKETING_MANAGER",
    };

    const matrix = await marketingManagerService.getTeamPerformanceMatrix(
      auditCaller,
      { period: periodArg, startDate, endDate },
    );

    const empRows = matrix.rows.filter((r) => r.rowType === "EMPLOYEE");
    const reportRows = empRows.map((r) => {
      const cs = r.currentStages;
      const rec = r.reconciliation;
      return {
        EmployeeId: maskId(r.employeeId),
        Role: r.role,
        Assigned: r.totalAssignedLeads,
        New: r.newLeads,
        OlderUntouchedNew: rec?.olderUntouchedNewLeads ?? 0,
        Pending: r.pendingFollowUps,
        Today: r.todaysFollowUps,
        Future: r.futureFollowUps,
        Connected: cs.connected,
        DetailsShared: cs.detailsShared,
        MeetingPlanned: cs.meetingPlan,
        SiteVisitPlanned: cs.siteVisitPlan,
        MeetingDone: cs.meetingDone,
        SiteVisitDone: cs.siteVisitCompleted,
        Negotiation: cs.negotiation,
        DealDone: cs.dealDone,
        NotInterested: cs.notInterested,
        DealLost: cs.dealLost,
        Junk: cs.junk,
        BookedOther: cs.bookedOther,
        BookedBySomeone: cs.bookedBySomeone,
        LegacyRejected: rec?.legacyRejected ?? 0,
        DNC: rec?.dnc ?? 0,
        UnexplainedDiff: rec?.unexplainedDifference ?? 0,
      };
    });

    const gt = matrix.grandTotal;
    const gtRec = gt.reconciliation;

    console.log(
      JSON.stringify(
        {
          mode: "READ_ONLY_AUDIT",
          period: matrix.period,
          employeesAudited: empRows.length,
          organizationTotal: {
            Assigned: gt.totalAssignedLeads,
            New: gt.newLeads,
            OlderUntouchedNew: gtRec?.olderUntouchedNewLeads ?? 0,
            Pending: gt.pendingFollowUps,
            Today: gt.todaysFollowUps,
            Future: gt.futureFollowUps,
            Connected: gt.currentStages.connected,
            DetailsShared: gt.currentStages.detailsShared,
            MeetingPlanned: gt.currentStages.meetingPlan,
            SiteVisitPlanned: gt.currentStages.siteVisitPlan,
            MeetingDone: gt.currentStages.meetingDone,
            SiteVisitDone: gt.currentStages.siteVisitCompleted,
            Negotiation: gt.currentStages.negotiation,
            DealDone: gt.currentStages.dealDone,
            NotInterested: gt.currentStages.notInterested,
            DealLost: gt.currentStages.dealLost,
            Junk: gt.currentStages.junk,
            BookedOther: gt.currentStages.bookedOther,
            BookedBySomeone: gt.currentStages.bookedBySomeone,
            RejectedParentTotal: gt.currentStages.rejected,
            LegacyRejected: gtRec?.legacyRejected ?? 0,
            DNC: gtRec?.dnc ?? 0,
            UnexplainedDifference: gtRec?.unexplainedDifference ?? 0,
          },
          employees: reportRows,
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
  console.error("Read-only audit failed:", err?.message || err);
  process.exit(1);
});
