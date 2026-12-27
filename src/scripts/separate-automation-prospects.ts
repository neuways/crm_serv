/**
 * Safe, Idempotent Migration Script: Separate Unconfirmed Automation Contacts from CRM Enquiries
 *
 * MODES:
 *   --mode=audit                                      (Read-only classification report)
 *   --mode=dry-run                                    (Default! Zero writes; full reconciliation)
 *   --mode=backup  --backup-file=<path>               (Exports SHA-256 checksummed JSON backup)
 *   --mode=apply   --confirm=SEPARATE_AUTOMATION_PROSPECTS --backup-file=<path>
 *   --mode=verify                                     (Post-migration invariant verification)
 *   --mode=rollback --backup-file=<path> --confirm=ROLLBACK_AUTOMATION_SEPARATION
 *
 * SAFETY GUARANTEES:
 * - Never runs automatically on server startup.
 * - Never connects to production unless explicitly invoked with approved MONGODB_URI.
 * - Default mode is DRY-RUN (zero mutations).
 * - Requires explicit confirmation phrase AND verified SHA-256 backup for APPLY & ROLLBACK.
 * - Reuses existing AutomationProspect documents (never creates duplicate prospects).
 * - Preserves ALL genuine assigned, interacted, progressed, converted, or manually edited CRM leads.
 * - Excludes ambiguous records and reports them for manual Admin review.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import mongoose, { Types } from "mongoose";
import dotenv from "dotenv";

dotenv.config();

const APPLY_CONFIRM_TOKEN = "SEPARATE_AUTOMATION_PROSPECTS";
const ROLLBACK_CONFIRM_TOKEN = "ROLLBACK_AUTOMATION_SEPARATION";
const BATCH_SIZE = 50;

const AUTOMATION_PROVIDER_REGEX = /^(serpapi|outscraper|apify)$/i;

export interface MigrationEligibilityInput {
  enquiry: Record<string, any>;
  assignmentHistoryCount: number;
  genuineActivityCount: number;
  nonInitialTaskCount: number;
}

export interface MigrationEligibilityResult {
  eligible: boolean;
  category:
    | "ELIGIBLE_UNCONFIRMED_AUTOMATION"
    | "PROTECTED_ASSIGNED"
    | "PROTECTED_HISTORY_ASSIGNED"
    | "PROTECTED_INTERACTION"
    | "PROTECTED_WORKFLOW_PROGRESS"
    | "PROTECTED_DEAL_OR_CLOSURE"
    | "PROTECTED_MANUAL_EDIT"
    | "AMBIGUOUS_NON_AUTOMATION"
    | "AMBIGUOUS_MISSING_PHONE";
  reasons: string[];
}

export function isAutomationOriginRecord(doc: Record<string, any>): boolean {
  if (!doc || typeof doc !== "object") return false;
  if (doc.leadOrigin === "AUTOMATION") return true;
  if (
    (typeof doc.automationMetadata?.provider === "string" &&
      doc.automationMetadata.provider.trim()) ||
    (typeof doc.automationMetadata?.prospectId === "string" &&
      doc.automationMetadata.prospectId.trim()) ||
    (typeof doc.automationMetadata?.automationProspectId === "string" &&
      doc.automationMetadata.automationProspectId.trim())
  ) {
    return true;
  }
  if (
    typeof doc.source === "string" &&
    AUTOMATION_PROVIDER_REGEX.test(doc.source.trim())
  ) {
    return true;
  }
  if (
    typeof doc.unassignedReason === "string" &&
    /^lead automation/i.test(doc.unassignedReason.trim())
  ) {
    return true;
  }
  return false;
}

/**
 * Pure Phase B eligibility evaluator — reused identically by dry-run, apply, and isolated tests.
 * ONLY migrates records strictly confirmed to be unconfirmed, unassigned, untouched automation contacts.
 */
export function evaluateMigrationEligibility(
  input: MigrationEligibilityInput,
): MigrationEligibilityResult {
  const { enquiry, assignmentHistoryCount, genuineActivityCount, nonInitialTaskCount } = input;
  const reasons: string[] = [];

  if (!isAutomationOriginRecord(enquiry)) {
    return {
      eligible: false,
      category: "AMBIGUOUS_NON_AUTOMATION",
      reasons: ["Record does not have unambiguous automation origin markers."],
    };
  }

  if (enquiry.assignedTo) {
    return {
      eligible: false,
      category: "PROTECTED_ASSIGNED",
      reasons: ["Record is currently assigned to a CRM employee."],
    };
  }

  if (assignmentHistoryCount > 0 || enquiry.assignedAt || enquiry.assignedBy) {
    return {
      eligible: false,
      category: "PROTECTED_HISTORY_ASSIGNED",
      reasons: [
        `Record has assignment history (events=${assignmentHistoryCount}) and must be preserved.`,
      ],
    };
  }

  if (enquiry.dealDone?.isConfirmed === true || enquiry.status === "CLOSED" || enquiry.rejection?.reason) {
    return {
      eligible: false,
      category: "PROTECTED_DEAL_OR_CLOSURE",
      reasons: ["Record has deal confirmation or closure/rejection status."],
    };
  }

  if (
    genuineActivityCount > 0 ||
    nonInitialTaskCount > 0 ||
    enquiry.lastFollowUpAt ||
    enquiry.lastFollowUpOutcome
  ) {
    return {
      eligible: false,
      category: "PROTECTED_INTERACTION",
      reasons: [
        `Record has genuine CRM interaction/task history (activities=${genuineActivityCount}, tasks=${nonInitialTaskCount}).`,
      ],
    };
  }

  const stageUpper = String(enquiry.currentStage || "FOLLOW_UP").toUpperCase();
  const hasAdvancedStage =
    stageUpper !== "FOLLOW_UP" &&
    stageUpper !== "01. FOLLOW-UP" &&
    stageUpper !== "FOLLOW-UP";
  if (
    hasAdvancedStage ||
    Number(enquiry.journeyProgress || 0) > 0 ||
    enquiry.qualification?.isQualified === true ||
    enquiry.meetingPlan?.meetingDate ||
    enquiry.siteVisitPlan?.siteVisitDate ||
    enquiry.negotiation?.updatedAt
  ) {
    return {
      eligible: false,
      category: "PROTECTED_WORKFLOW_PROGRESS",
      reasons: ["Record has workflow progression beyond initial untouched state."],
    };
  }

  // Check for meaningful manual edits (CRM customer details populated after creation)
  if (
    (typeof enquiry.projectName === "string" && enquiry.projectName.trim()) ||
    (typeof enquiry.requirement === "string" && enquiry.requirement.trim()) ||
    (typeof enquiry.remark === "string" && enquiry.remark.trim()) ||
    (typeof enquiry.preferredLocation === "string" && enquiry.preferredLocation.trim()) ||
    typeof enquiry.budgetMin === "number" ||
    typeof enquiry.budgetMax === "number"
  ) {
    return {
      eligible: false,
      category: "PROTECTED_MANUAL_EDIT",
      reasons: ["Record contains manually populated CRM requirement/project/budget/remark fields."],
    };
  }

  const phone = String(enquiry.normalizedMobile || enquiry.mobile || "").trim();
  if (!phone) {
    return {
      eligible: false,
      category: "AMBIGUOUS_MISSING_PHONE",
      reasons: ["Record lacks a normalized mobile number for safe AutomationProspect linkage."],
    };
  }

  reasons.push("Unassigned, never assigned, zero genuine interactions, zero manual CRM edits.");
  return {
    eligible: true,
    category: "ELIGIBLE_UNCONFIRMED_AUTOMATION",
    reasons,
  };
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function parseArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : undefined;
}

const SYSTEM_ACTIVITY_TYPES = new Set([
  "BULK_IMPORTED",
  "ENQUIRY_CREATED",
  "DUPLICATE_DETECTED",
]);

interface ReconciliationReport {
  mode: string;
  executedAt: string;
  totalCrmEnquiriesBefore: number;
  assignedCrmLeads: number;
  manualUnassignedLeads: number;
  bulkUploadedUnassignedLeads: number;
  automationOriginTotal: number;
  eligibleForSeparation: number;
  migratedCount: number;
  reusedExistingProspects: number;
  createdProspectRecords: number;
  protectedRecords: Record<string, number>;
  ambiguousRecordIds: Array<{ id: string; category: string; reasons: string[] }>;
  automationProspectPoolCount: number;
  convertedProspectCount: number;
  totalCrmEnquiriesAfter: number;
}

async function main() {
  const mode = (parseArg("mode") || "dry-run").toLowerCase();
  const backupFileArg = parseArg("backup-file");
  const confirmArg = parseArg("confirm");

  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    console.error("ERROR: MONGODB_URI is required.");
    process.exit(1);
  }

  await mongoose.connect(mongoUri);
  const db = mongoose.connection.db!;
  const enquiriesCol = db.collection("enquiries");
  const prospectsCol = db.collection("lead_automation_prospects");
  const activitiesCol = db.collection("enquiryactivities");
  const tasksCol = db.collection("followuptasks");
  const assignHistoryCol = db.collection("leadassignmenthistories");
  const configCol = db.collection("lead_automation_configs");

  try {
    if (mode === "rollback") {
      if (confirmArg !== ROLLBACK_CONFIRM_TOKEN) {
        console.error(`ERROR: Rollback requires --confirm=${ROLLBACK_CONFIRM_TOKEN}`);
        process.exit(1);
      }
      if (!backupFileArg || !fs.existsSync(backupFileArg)) {
        console.error("ERROR: Valid --backup-file path is required for rollback.");
        process.exit(1);
      }
      const raw = fs.readFileSync(backupFileArg, "utf8");
      const parsed = JSON.parse(raw);
      const expectedChecksum = parsed.checksum;
      const bodyJson = JSON.stringify(parsed.payload);
      if (sha256(bodyJson) !== expectedChecksum) {
        console.error("ERROR: Backup file SHA-256 checksum mismatch! Aborting rollback.");
        process.exit(1);
      }
      const restoredEnquiries = parsed.payload.enquiries || [];
      const restoredProspectStates = parsed.payload.prospectSnapshots || [];

      for (const doc of restoredEnquiries) {
        const restored = { ...doc, _id: new Types.ObjectId(String(doc._id)) };
        if (restored.createdAt) restored.createdAt = new Date(restored.createdAt);
        if (restored.updatedAt) restored.updatedAt = new Date(restored.updatedAt);
        await enquiriesCol.replaceOne({ _id: restored._id }, restored, { upsert: true });
      }
      for (const snap of restoredProspectStates) {
        const pid = new Types.ObjectId(String(snap._id));
        if (snap.existedBefore) {
          await prospectsCol.updateOne(
            { _id: pid },
            {
              $set: {
                inAutomationPool: snap.previous.inAutomationPool ?? false,
                legacyEnquiryId: snap.previous.legacyEnquiryId ?? null,
                crmLeadId: snap.previous.crmLeadId
                  ? new Types.ObjectId(String(snap.previous.crmLeadId))
                  : null,
              },
            },
          );
        } else {
          await prospectsCol.deleteOne({ _id: pid, legacyEnquiryId: { $ne: null } });
        }
      }
      console.log(
        JSON.stringify(
          {
            success: true,
            mode: "rollback",
            restoredEnquiries: restoredEnquiries.length,
            revertedProspects: restoredProspectStates.length,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (mode === "verify") {
      const allAutoDocs = await enquiriesCol
        .find({
          $or: [
            { leadOrigin: "AUTOMATION" },
            { "automationMetadata.provider": { $type: "string", $ne: "" } },
            { source: AUTOMATION_PROVIDER_REGEX },
            { unassignedReason: /^lead automation/i },
          ],
        })
        .toArray();
      const remainingUnconfirmed = allAutoDocs.filter((d) =>
        evaluateMigrationEligibility({
          enquiry: d,
          assignmentHistoryCount: 0,
          genuineActivityCount: 0,
          nonInitialTaskCount: 0,
        }).eligible,
      );
      const poolCount = await prospectsCol.countDocuments({
        $or: [{ inAutomationPool: true }, { importStatus: "IMPORTED" }],
      });
      console.log(
        JSON.stringify(
          {
            mode: "verify",
            remainingEligibleUnconfirmedInEnquiries: remainingUnconfirmed.length,
            remainingAutomationOriginInEnquiries: allAutoDocs.length,
            automationPoolCount: poolCount,
            totalCrmEnquiries: await enquiriesCol.countDocuments({}),
            status: remainingUnconfirmed.length === 0 ? "VERIFIED_CLEAN" : "NEEDS_REVIEW",
          },
          null,
          2,
        ),
      );
      return;
    }

    // audit / dry-run / backup / apply
    const [totalCrmEnquiries, allEnquiries] = await Promise.all([
      enquiriesCol.countDocuments({}),
      enquiriesCol.find({}).toArray(),
    ]);

    const autoCandidates = allEnquiries.filter(isAutomationOriginRecord);
    const assignedCrmLeads = allEnquiries.filter((e) => Boolean(e.assignedTo)).length;
    const manualUnassignedLeads = allEnquiries.filter(
      (e) => !e.assignedTo && !isAutomationOriginRecord(e) && !e.importId,
    ).length;
    const bulkUploadedUnassignedLeads = allEnquiries.filter(
      (e) => !e.assignedTo && !isAutomationOriginRecord(e) && Boolean(e.importId),
    ).length;

    const candidateIds = autoCandidates.map((e) => e._id);
    const [activities, tasks, assignHistory] = candidateIds.length
      ? await Promise.all([
          activitiesCol.find({ enquiryId: { $in: candidateIds } }).toArray(),
          tasksCol.find({ enquiryId: { $in: candidateIds } }).toArray(),
          assignHistoryCol.find({ enquiryId: { $in: candidateIds } }).toArray(),
        ])
      : [[], [], []];

    const actCountById = new Map<string, number>();
    for (const a of activities) {
      if (a.isSystem === true || SYSTEM_ACTIVITY_TYPES.has(String(a.type || ""))) continue;
      const k = String(a.enquiryId);
      actCountById.set(k, (actCountById.get(k) || 0) + 1);
    }
    const taskCountById = new Map<string, number>();
    for (const t of tasks) {
      if (t.isInitialTask === true) continue;
      const k = String(t.enquiryId);
      taskCountById.set(k, (taskCountById.get(k) || 0) + 1);
    }
    const assignHistById = new Map<string, number>();
    for (const h of assignHistory) {
      const k = String(h.enquiryId);
      assignHistById.set(k, (assignHistById.get(k) || 0) + 1);
    }

    const eligibleDocs: Record<string, any>[] = [];
    const protectedRecords: Record<string, number> = {};
    const ambiguousRecordIds: Array<{ id: string; category: string; reasons: string[] }> = [];

    for (const enq of autoCandidates) {
      const idStr = String(enq._id);
      const verdict = evaluateMigrationEligibility({
        enquiry: enq,
        assignmentHistoryCount: assignHistById.get(idStr) || 0,
        genuineActivityCount: actCountById.get(idStr) || 0,
        nonInitialTaskCount: taskCountById.get(idStr) || 0,
      });
      if (verdict.eligible) {
        eligibleDocs.push(enq);
      } else {
        protectedRecords[verdict.category] = (protectedRecords[verdict.category] || 0) + 1;
        if (verdict.category.startsWith("AMBIGUOUS_")) {
          ambiguousRecordIds.push({
            id: idStr,
            category: verdict.category,
            reasons: verdict.reasons,
          });
        }
      }
    }

    if (mode === "backup") {
      const targetPath =
        backupFileArg ||
        path.resolve(process.cwd(), `automation-separation-backup-${Date.now()}.json`);
      const prospectSnapshots: Array<Record<string, any>> = [];
      for (const enq of eligibleDocs) {
        const pid = enq.automationMetadata?.prospectId || enq.automationMetadata?.automationProspectId;
        const phone = String(enq.normalizedMobile || enq.mobile || "").trim();
        const existingProspect =
          (pid && Types.ObjectId.isValid(String(pid))
            ? await prospectsCol.findOne({ _id: new Types.ObjectId(String(pid)) })
            : null) || (phone ? await prospectsCol.findOne({ normalizedPhone: phone }) : null);
        if (existingProspect) {
          prospectSnapshots.push({
            _id: String(existingProspect._id),
            existedBefore: true,
            previous: {
              inAutomationPool: existingProspect.inAutomationPool,
              legacyEnquiryId: existingProspect.legacyEnquiryId,
              crmLeadId: existingProspect.crmLeadId ? String(existingProspect.crmLeadId) : null,
            },
          });
        }
      }
      const payload = {
        createdAt: new Date().toISOString(),
        totalEligible: eligibleDocs.length,
        enquiries: eligibleDocs,
        prospectSnapshots,
      };
      const checksum = sha256(JSON.stringify(payload));
      fs.writeFileSync(targetPath, JSON.stringify({ checksum, payload }, null, 2), "utf8");
      console.log(
        JSON.stringify(
          {
            success: true,
            mode: "backup",
            backupFile: targetPath,
            checksum,
            eligibleEnquiriesBackedUp: eligibleDocs.length,
            prospectSnapshotsBackedUp: prospectSnapshots.length,
          },
          null,
          2,
        ),
      );
      return;
    }

    let migratedCount = 0;
    let reusedExistingProspects = 0;
    let createdProspectRecords = 0;

    if (mode === "apply") {
      if (confirmArg !== APPLY_CONFIRM_TOKEN) {
        console.error(`ERROR: Apply requires --confirm=${APPLY_CONFIRM_TOKEN}`);
        process.exit(1);
      }
      if (!backupFileArg || !fs.existsSync(backupFileArg)) {
        console.error("ERROR: Valid --backup-file path is required before apply.");
        process.exit(1);
      }
      const rawBackup = fs.readFileSync(backupFileArg, "utf8");
      const parsedBackup = JSON.parse(rawBackup);
      if (sha256(JSON.stringify(parsedBackup.payload)) !== parsedBackup.checksum) {
        console.error("ERROR: Backup SHA-256 verification failed! Aborting apply.");
        process.exit(1);
      }

      // Pause scheduler lock briefly to prevent race conditions during migration
      const lockOwner = `migration_${Date.now()}`;
      await configCol.updateOne(
        { configKey: "default" },
        { $set: { lockOwner, lockUntil: new Date(Date.now() + 15 * 60 * 1000) } },
      );

      try {
        for (let i = 0; i < eligibleDocs.length; i += BATCH_SIZE) {
          const batch = eligibleDocs.slice(i, i + BATCH_SIZE);
          for (const doc of batch) {
            // Re-fetch and revalidate immediately before mutation
            const fresh = await enquiriesCol.findOne({ _id: doc._id });
            if (!fresh) continue;
            const [freshHist, freshAct, freshTask] = await Promise.all([
              assignHistoryCol.countDocuments({ enquiryId: doc._id }),
              activitiesCol.countDocuments({
                enquiryId: doc._id,
                isSystem: { $ne: true },
                type: { $nin: Array.from(SYSTEM_ACTIVITY_TYPES) },
              }),
              tasksCol.countDocuments({ enquiryId: doc._id, isInitialTask: { $ne: true } }),
            ]);
            const recheck = evaluateMigrationEligibility({
              enquiry: fresh,
              assignmentHistoryCount: freshHist,
              genuineActivityCount: freshAct,
              nonInitialTaskCount: freshTask,
            });
            if (!recheck.eligible) continue;

            const pid =
              fresh.automationMetadata?.prospectId ||
              fresh.automationMetadata?.automationProspectId;
            const phone = String(fresh.normalizedMobile || fresh.mobile || "").trim();
            const existingProspect =
              (pid && Types.ObjectId.isValid(String(pid))
                ? await prospectsCol.findOne({ _id: new Types.ObjectId(String(pid)) })
                : null) ||
              (phone ? await prospectsCol.findOne({ normalizedPhone: phone }) : null);

            if (existingProspect) {
              await prospectsCol.updateOne(
                { _id: existingProspect._id },
                {
                  $set: {
                    inAutomationPool: true,
                    addedToPoolAt:
                      existingProspect.addedToPoolAt ||
                      fresh.automationMetadata?.importedAt ||
                      fresh.createdAt ||
                      new Date(),
                    legacyEnquiryId: fresh._id,
                    conversionStatus: existingProspect.conversionStatus || "UNCONVERTED",
                    crmLeadId: null,
                  },
                },
              );
              reusedExistingProspects++;
            } else {
              const meta = fresh.automationMetadata || {};
              await prospectsCol.insertOne({
                provider: meta.provider || "serpapi",
                searchEngine:
                  meta.searchEngine === "Google Search" ? "google" : "google_maps",
                searchEngineLabel: meta.searchEngine || "Google Maps",
                runId: meta.runId || meta.automationRunId || "migrated_legacy",
                businessName: meta.businessName || fresh.name,
                originalPhone: meta.originalPhone || fresh.mobile,
                normalizedPhone: phone,
                email: meta.email || fresh.email || undefined,
                website: meta.website || undefined,
                businessAddress: meta.businessAddress || undefined,
                city: meta.city || undefined,
                state: meta.state || undefined,
                businessLocality: meta.businessLocality || undefined,
                businessCategory: meta.businessCategory || undefined,
                searchKeyword: meta.searchKeyword || "Migrated Legacy Automation",
                searchLocation: meta.searchLocation || meta.requestedLocation || "Unknown",
                fetchedAt: meta.fetchedAt ? new Date(meta.fetchedAt) : fresh.createdAt || new Date(),
                fetchedDayKey: new Date(fresh.createdAt || Date.now())
                  .toISOString()
                  .slice(0, 10),
                importStatus: "ELIGIBLE",
                inAutomationPool: true,
                addedToPoolAt: meta.importedAt
                  ? new Date(meta.importedAt)
                  : fresh.createdAt || new Date(),
                conversionStatus: "UNCONVERTED",
                legacyEnquiryId: fresh._id,
                crmLeadId: null,
                createdAt: fresh.createdAt || new Date(),
                updatedAt: new Date(),
              });
              createdProspectRecords++;
            }

            // Archive system-generated initial task (if any) and remove unconfirmed doc from CRM enquiries
            await tasksCol.deleteMany({ enquiryId: fresh._id, isInitialTask: true });
            await enquiriesCol.deleteOne({ _id: fresh._id });
            migratedCount++;
          }
        }
      } finally {
        await configCol.updateOne(
          { configKey: "default", lockOwner },
          { $set: { lockOwner: null, lockUntil: null } },
        );
      }
    }

    const [poolAfter, convertedAfter, totalAfter] = await Promise.all([
      prospectsCol.countDocuments({
        $or: [{ inAutomationPool: true }, { importStatus: "IMPORTED" }],
      }),
      prospectsCol.countDocuments({ conversionStatus: "CONVERTED" }),
      enquiriesCol.countDocuments({}),
    ]);

    const report: ReconciliationReport = {
      mode,
      executedAt: new Date().toISOString(),
      totalCrmEnquiriesBefore: totalCrmEnquiries,
      assignedCrmLeads,
      manualUnassignedLeads,
      bulkUploadedUnassignedLeads,
      automationOriginTotal: autoCandidates.length,
      eligibleForSeparation: eligibleDocs.length,
      migratedCount,
      reusedExistingProspects,
      createdProspectRecords,
      protectedRecords,
      ambiguousRecordIds,
      automationProspectPoolCount: poolAfter,
      convertedProspectCount: convertedAfter,
      totalCrmEnquiriesAfter: totalAfter,
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

const isDirectExecution =
  typeof process !== "undefined" &&
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith("separate-automation-prospects.js");

if (isDirectExecution) {
  main().catch((err) => {
    console.error("Migration script failed:", err);
    process.exit(1);
  });
}
