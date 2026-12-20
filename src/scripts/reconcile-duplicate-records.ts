/**
 * Non-destructive reconciliation utility for migrating historical
 * EnquiryActivity (type: "DUPLICATE_MATCH_DETECTED") records into the
 * grouped DuplicateRecord collection and safely synchronizing the partial
 * unique index `unique_pending_manual_duplicate_lock`.
 *
 * Usage:
 *   Dry run (default, zero writes):
 *     npx tsx src/scripts/reconcile-duplicate-records.ts
 *   Apply reconciliation & sync indexes:
 *     npx tsx src/scripts/reconcile-duplicate-records.ts --apply
 *
 * Guarantee:
 *   - Preserves all historical EnquiryActivity records (append-only, never deleted).
 *   - Preserves all Enquiry lead documents and customer history.
 *   - Excludes bulk upload duplicate logs (isBulkUpload === true / bulk source).
 */

import dotenv from "dotenv";
import mongoose, { Types } from "mongoose";
import {
  DuplicateRecord,
  Enquiry,
  EnquiryActivity,
  DoNotContact,
} from "../models/index.js";
import { isValidMobile, normalizeEmail, normalizeMobile } from "../utils/normalization.js";

dotenv.config();

interface ReconcileSummary {
  dryRun: boolean;
  scannedActivities: number;
  groupedPendingCandidates: number;
  createdRecords: number;
  markedReopened: number;
  markedResolvedByActive: number;
  skippedBulk: number;
  skippedMissingEnquiry: number;
  indexesSynced: boolean;
}

function isOpenActiveLead(doc: any): boolean {
  if (!doc) return false;
  if (doc.status === "CLOSED") return false;
  if (doc.dealDone?.isConfirmed || doc.currentStage === "DEAL_DONE") return false;
  if (doc.rejection?.reason || doc.currentStage === "REJECTED") return false;
  return doc.status === "ACTIVE" || doc.isActive === true;
}

export async function reconcileDuplicateRecords(
  options: { apply?: boolean; mongoUri?: string } = {},
): Promise<ReconcileSummary> {
  const apply = Boolean(options.apply);
  const summary: ReconcileSummary = {
    dryRun: !apply,
    scannedActivities: 0,
    groupedPendingCandidates: 0,
    createdRecords: 0,
    markedReopened: 0,
    markedResolvedByActive: 0,
    skippedBulk: 0,
    skippedMissingEnquiry: 0,
    indexesSynced: false,
  };

  let connectedHere = false;
  if (mongoose.connection.readyState !== 1) {
    const uri = options.mongoUri || process.env.MONGODB_URI;
    if (!uri) {
      throw new Error("MONGODB_URI is required to run duplicate reconciliation.");
    }
    await mongoose.connect(uri);
    connectedHere = true;
  }

  try {
    const [manualActivities, reopenEvents] = await Promise.all([
      EnquiryActivity.find({
        type: "DUPLICATE_MATCH_DETECTED",
        "metadata.isBulkUpload": { $ne: true },
        "metadata.attemptedSource": { $not: /bulk/i },
        note: { $not: /bulk/i },
      })
        .sort({ createdAt: 1 })
        .lean(),
      EnquiryActivity.find({ type: "DUPLICATE_REOPENED" })
        .select("metadata createdAt performedBy performedByName")
        .lean(),
    ]);

    summary.scannedActivities = manualActivities.length;

    const reopenedByActId = new Map<
      string,
      { reopenedEnquiryId: string; reopenedAt?: Date; reopenedBy?: any; reopenedByName?: string }
    >();
    for (const ev of reopenEvents) {
      const m = (ev as any).metadata || {};
      const reopenedEnquiryId = m.reopenedEnquiryId;
      if (!reopenedEnquiryId) continue;
      for (const candidateKey of [
        m.duplicateActivityId,
        m.duplicateRecordId,
        m.sourceDuplicateId,
      ]) {
        if (typeof candidateKey === "string" && candidateKey) {
          reopenedByActId.set(candidateKey, {
            reopenedEnquiryId,
            reopenedAt: m.reopenedAt ? new Date(m.reopenedAt) : (ev as any).createdAt,
            reopenedBy: (ev as any).performedBy,
            reopenedByName: m.reopenedByName || (ev as any).performedByName,
          });
        }
      }
    }

    const enquiryIds = Array.from(
      new Set(
        manualActivities
          .map((a: any) => a.enquiryId?.toString())
          .filter((id): id is string => Boolean(id && Types.ObjectId.isValid(id))),
      ),
    );
    const prevEnquiries = await Enquiry.find({
      _id: { $in: enquiryIds.map((id) => new Types.ObjectId(id)) },
    })
      .select("name mobile email normalizedMobile normalizedEmail status isActive currentStage dealDone rejection isDoNotContact projectName source")
      .lean();
    const prevEnquiryMap = new Map<string, any>();
    for (const enq of prevEnquiries) {
      prevEnquiryMap.set((enq as any)._id.toString(), enq);
    }

    const activeEnquiries = await Enquiry.find({
      status: { $ne: "CLOSED" },
    })
      .select("normalizedMobile normalizedEmail status isActive currentStage dealDone rejection")
      .lean();
    const activeMobileSet = new Set<string>();
    const activeEmailSet = new Set<string>();
    for (const active of activeEnquiries) {
      if (!isOpenActiveLead(active)) continue;
      if ((active as any).normalizedMobile) activeMobileSet.add((active as any).normalizedMobile);
      if ((active as any).normalizedEmail) activeEmailSet.add((active as any).normalizedEmail);
    }

    const dncRows = await DoNotContact.find({ isDoNotContact: true })
      .select("normalizedMobile")
      .lean();
    const dncMobileSet = new Set<string>(
      dncRows.map((d: any) => d.normalizedMobile).filter(Boolean),
    );

    const groupedByKey = new Map<
      string,
      {
        previousEnquiry: any;
        firstActivity: any;
        latestActivity: any;
        attemptCount: number;
        normalizedMobile: string;
        normalizedEmail?: string;
        reopened?: { reopenedEnquiryId: string; reopenedAt?: Date; reopenedBy?: any; reopenedByName?: string };
      }
    >();

    for (const act of manualActivities as any[]) {
      const isBulk = Boolean(
        act.metadata?.isBulkUpload ||
          String(act.metadata?.attemptedSource || "").toLowerCase().includes("bulk"),
      );
      if (isBulk) {
        summary.skippedBulk += 1;
        continue;
      }

      const prevId = act.enquiryId?.toString();
      const prevEnq = prevId ? prevEnquiryMap.get(prevId) : null;
      if (!prevEnq) {
        summary.skippedMissingEnquiry += 1;
        continue;
      }

      const rawMobile = String(act.metadata?.attemptedMobile || prevEnq.mobile || "").trim();
      let normalizedMob = prevEnq.normalizedMobile || "";
      if (!normalizedMob && rawMobile && isValidMobile(rawMobile)) {
        try {
          normalizedMob = normalizeMobile(rawMobile);
        } catch {
          normalizedMob = rawMobile;
        }
      }
      if (!normalizedMob) {
        summary.skippedMissingEnquiry += 1;
        continue;
      }

      const normalizedEm =
        normalizeEmail(act.metadata?.attemptedEmail || prevEnq.email) ||
        prevEnq.normalizedEmail ||
        undefined;

      const actIdStr = act._id.toString();
      const reopenInfo = reopenedByActId.get(actIdStr);
      const pendingLockKey = `prev:${prevId}`;

      const existing = groupedByKey.get(pendingLockKey);
      if (!existing) {
        groupedByKey.set(pendingLockKey, {
          previousEnquiry: prevEnq,
          firstActivity: act,
          latestActivity: act,
          attemptCount: 1,
          normalizedMobile: normalizedMob,
          normalizedEmail: normalizedEm,
          reopened: reopenInfo,
        });
      } else {
        existing.attemptCount += 1;
        existing.latestActivity = act;
        if (reopenInfo && !existing.reopened) {
          existing.reopened = reopenInfo;
        }
      }
    }

    summary.groupedPendingCandidates = groupedByKey.size;

    for (const [pendingLockKey, group] of groupedByKey.entries()) {
      const prevEnq = group.previousEnquiry;
      const firstAct = group.firstActivity;
      const latestAct = group.latestActivity;
      const isDnc = Boolean(
        prevEnq.isDoNotContact ||
          firstAct.metadata?.isDoNotContact ||
          dncMobileSet.has(group.normalizedMobile),
      );
      const hasActiveCollision = Boolean(
        activeMobileSet.has(group.normalizedMobile) ||
          (group.normalizedEmail && activeEmailSet.has(group.normalizedEmail)),
      );

      let targetStatus: "PENDING" | "REOPENED" | "RESOLVED_BY_ACTIVE" = "PENDING";
      if (group.reopened || latestAct.metadata?.reviewStatus === "REOPENED") {
        targetStatus = "REOPENED";
        summary.markedReopened += 1;
      } else if (hasActiveCollision) {
        targetStatus = "RESOLVED_BY_ACTIVE";
        summary.markedResolvedByActive += 1;
      }

      if (!apply) {
        continue;
      }

      const existingDoc = await DuplicateRecord.findOne({
        $or: [
          { sourceActivityId: firstAct._id },
          { pendingLockKey, status: "PENDING" },
        ],
      }).lean();

      if (existingDoc) {
        if (existingDoc.status === "PENDING" && targetStatus !== "PENDING") {
          await DuplicateRecord.updateOne(
            { _id: existingDoc._id },
            {
              $set: {
                status: targetStatus,
                attemptCount: Math.max(existingDoc.attemptCount || 1, group.attemptCount),
                ...(group.reopened && Types.ObjectId.isValid(group.reopened.reopenedEnquiryId)
                  ? {
                      reopenedEnquiryId: new Types.ObjectId(group.reopened.reopenedEnquiryId),
                      reopenedAt: group.reopened.reopenedAt,
                      reopenedByName: group.reopened.reopenedByName,
                    }
                  : {}),
              },
            },
          );
        }
        continue;
      }

      await DuplicateRecord.create({
        previousEnquiryId: prevEnq._id,
        pendingLockKey,
        status: targetStatus,
        matchReason:
          (firstAct.metadata?.matchReason as "MOBILE" | "EMAIL" | "BOTH") || "MOBILE",
        matchedNormalizedMobile: group.normalizedMobile,
        matchedNormalizedEmail: group.normalizedEmail,
        isBulkUpload: false,
        isDoNotContact: isDnc,
        attemptedLead: {
          name: firstAct.metadata?.attemptedName || prevEnq.name || "Unknown",
          mobile: firstAct.metadata?.attemptedMobile || prevEnq.mobile || "",
          normalizedMobile: group.normalizedMobile,
          email: firstAct.metadata?.attemptedEmail || prevEnq.email || undefined,
          normalizedEmail: group.normalizedEmail,
          projectName:
            firstAct.metadata?.attemptedProjectName || prevEnq.projectName || undefined,
          source: firstAct.metadata?.attemptedSource || prevEnq.source || "Direct",
        },
        attemptedBy: firstAct.performedBy || null,
        attemptedByName: firstAct.performedByName || "Submitting Employee",
        attemptedAt: firstAct.createdAt || new Date(),
        firstDetectedAt: firstAct.createdAt || new Date(),
        latestAttemptAt: latestAct.createdAt || firstAct.createdAt || new Date(),
        attemptCount: group.attemptCount,
        duplicateReference: "Direct Lead Submission",
        sourceActivityId: firstAct._id,
        ...(group.reopened && Types.ObjectId.isValid(group.reopened.reopenedEnquiryId)
          ? {
              reopenedEnquiryId: new Types.ObjectId(group.reopened.reopenedEnquiryId),
              reopenedBy: group.reopened.reopenedBy || null,
              reopenedByName: group.reopened.reopenedByName,
              reopenedAt: group.reopened.reopenedAt,
            }
          : {}),
      });
      summary.createdRecords += 1;
    }

    if (apply) {
      await DuplicateRecord.syncIndexes();
      summary.indexesSynced = true;
    }

    return summary;
  } finally {
    if (connectedHere) {
      await mongoose.disconnect();
    }
  }
}

const isDirectCli =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes("reconcile-duplicate-records");

if (isDirectCli) {
  const apply = process.argv.includes("--apply");
  reconcileDuplicateRecords({ apply })
    .then((summary) => {
      console.log("[ReconcileDuplicateRecords] Summary:", JSON.stringify(summary, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error("[ReconcileDuplicateRecords] Failed:", err);
      process.exit(1);
    });
}
