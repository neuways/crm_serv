import { Types } from "mongoose";
import { Enquiry } from "../../../models/enquiry.model.js";
import { enquiryService } from "../../../services/enquiry.service.js";
import { sanitizeErrorMessage } from "../../../config/db.js";
import {
  AutomationProspect,
  IAutomationProspect,
} from "../models/automation-prospect.model.js";

export interface ImportSingleResult {
  prospectId: string;
  outcome: "IMPORTED" | "DUPLICATE" | "DNC_BLOCKED" | "REVIEW_REQUIRED" | "FAILED" | "SKIPPED";
  crmLeadId?: string;
  addedToPool?: boolean;
  reason?: string;
}

export interface ImportBatchResult {
  attempted: number;
  imported: number;
  addedToPool?: number;
  duplicates: number;
  dncBlocked: number;
  reviewRequired: number;
  failed: number;
  skipped: number;
  stoppedEarly?: boolean;
  results: ImportSingleResult[];
}

export class LeadImportService {
  /**
   * Promotes a single eligible AutomationProspect into the separate Automation Leads calling pool.
   *
   * APPROVED SEPARATION RULE:
   * - NEVER creates a CRM Enquiry document.
   * - NEVER assigns contacts to CRM employees.
   * - NEVER generates FollowUpTask, EnquiryActivity, or FCM lead-assignment notifications.
   * - Enforces DNC checks, verification gates, and active CRM duplicate awareness.
   * - A genuine CRM Enquiry is created ONLY after a Sales Agent calls the contact, confirms
   *   property interest, and submits the New Lead Enquiry form manually.
   */
  async importProspectById(prospectId: string): Promise<ImportSingleResult> {
    if (!Types.ObjectId.isValid(prospectId)) {
      return {
        prospectId,
        outcome: "FAILED",
        reason: "Invalid prospect identifier.",
      };
    }

    const existing = await AutomationProspect.findById(prospectId);
    if (!existing) {
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: "Prospect record not found.",
      };
    }

    if (existing.conversionStatus === "CONVERTED" && existing.convertedEnquiryId) {
      return {
        prospectId,
        outcome: "SKIPPED",
        crmLeadId: existing.convertedEnquiryId.toString(),
        reason: "Prospect already converted into a genuine CRM enquiry.",
      };
    }

    if (existing.inAutomationPool === true) {
      return {
        prospectId,
        outcome: "SKIPPED",
        addedToPool: false,
        reason: "Prospect is already in the Automation Leads pool.",
      };
    }

    // Verification gate: Buyer Requirements and Expansion Prospects require ADMIN_VERIFIED
    const leadType = existing.leadType || "RAW_BUSINESS_CONTACT";
    const verificationStatus = existing.verificationStatus || "UNVERIFIED";
    if (
      (leadType === "BUYER_REQUIREMENT" || leadType === "EXPANSION_PROSPECT") &&
      verificationStatus !== "ADMIN_VERIFIED"
    ) {
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: `Lead must be marked ADMIN_VERIFIED before adding ${leadType} to the Automation Leads pool.`,
      };
    }

    if (verificationStatus === "REJECTED" || verificationStatus === "EXPIRED") {
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: `Lead marked as ${verificationStatus} cannot be added to the Automation Leads pool.`,
      };
    }

    if (
      existing.importStatus !== "ELIGIBLE" &&
      existing.importStatus !== "FAILED" &&
      existing.importStatus !== "IMPORTED"
    ) {
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: `Prospect status "${existing.importStatus}" is not eligible for the Automation Leads pool.`,
      };
    }

    if (!existing.normalizedPhone) {
      await AutomationProspect.updateOne(
        { _id: existing._id },
        {
          $set: {
            importStatus: "MISSING_PHONE",
            inAutomationPool: false,
            validationReason: "Normalized phone number missing at pool promotion time.",
          },
        },
      );
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: "Normalized phone number is missing.",
      };
    }

    return this.executeAtomicPoolPromotion(existing);
  }

  private async executeAtomicPoolPromotion(prospect: IAutomationProspect): Promise<ImportSingleResult> {
    const prospectId = prospect._id.toString();

    const claimed = await AutomationProspect.findOneAndUpdate(
      {
        _id: prospect._id,
        inAutomationPool: { $ne: true },
        conversionStatus: { $ne: "CONVERTED" },
      },
      {
        $inc: { importAttempts: 1 },
      },
      { new: true },
    );

    if (!claimed) {
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: "Prospect is already in the pool, converted, or claimed by another worker.",
      };
    }

    try {
      const normalizedMobile = claimed.normalizedPhone!;

      // 1. Preserve DNC restriction — blocked contacts must never enter calling export/pool
      const isDnc = await enquiryService.isMobileDncRestricted(normalizedMobile);
      if (isDnc) {
        await AutomationProspect.updateOne(
          { _id: claimed._id },
          {
            $set: {
              importStatus: "DNC_BLOCKED",
              inAutomationPool: false,
              duplicateReason: "Blocked by Do Not Contact restriction.",
              matchedSource: "ENQUIRY_SERVICE_DNC",
              lastError: undefined,
            },
          },
        );
        return {
          prospectId,
          outcome: "DNC_BLOCKED",
          reason: "Blocked by DNC restriction.",
        };
      }

      // 2. Check if this mobile already belongs to an active genuine CRM Enquiry (avoid re-calling active customers)
      const existingActiveCrm = await Enquiry.findOne({
        normalizedMobile,
        status: "ACTIVE",
        isActive: { $ne: false },
        assignedTo: { $ne: null },
      })
        .select("_id")
        .lean();

      if (existingActiveCrm?._id) {
        await AutomationProspect.updateOne(
          { _id: claimed._id },
          {
            $set: {
              importStatus: "DUPLICATE",
              inAutomationPool: false,
              duplicateReason: "Already exists as an active assigned CRM enquiry.",
              matchedLeadId: existingActiveCrm._id,
              matchedSource: "ACTIVE_CRM_ENQUIRY",
              lastError: undefined,
            },
          },
        );
        return {
          prospectId,
          outcome: "DUPLICATE",
          crmLeadId: existingActiveCrm._id.toString(),
          reason: "Already exists as an active assigned CRM enquiry.",
        };
      }

      // 3. Promote to the separate Automation Leads calling pool (ZERO CRM Enquiry created!)
      const poolTimestamp = new Date();
      await AutomationProspect.updateOne(
        { _id: claimed._id },
        {
          $set: {
            inAutomationPool: true,
            addedToPoolAt: poolTimestamp,
            conversionStatus: claimed.conversionStatus || "UNCONVERTED",
            importStatus: "ELIGIBLE",
            lastError: undefined,
          },
        },
      );

      return {
        prospectId,
        outcome: "IMPORTED",
        addedToPool: true,
        reason: "Added to Automation Leads calling pool (no CRM enquiry created).",
      };
    } catch (err: unknown) {
      const safeErr = sanitizeErrorMessage(err);
      await AutomationProspect.updateOne(
        { _id: claimed._id },
        {
          $set: {
            importStatus: "FAILED",
            lastError: safeErr,
          },
        },
      );
      return {
        prospectId,
        outcome: "FAILED",
        reason: safeErr,
      };
    }
  }

  /**
   * Promotes a list of eligible prospect IDs to the separate Automation Leads calling pool.
   * Never creates CRM enquiries. Supports cooperative cancellation at safe record boundaries.
   */
  async importSelectedProspects(
    prospectIds: string[],
    options?: {
      shouldContinue?: () => Promise<boolean> | boolean;
      onProgress?: (progress: {
        processed: number;
        total: number;
        lastResult: ImportSingleResult;
        summary: ImportBatchResult;
      }) => void;
    },
  ): Promise<ImportBatchResult> {
    const uniqueIds = Array.from(new Set(prospectIds.map((id) => String(id).trim()).filter(Boolean)));
    const summary: ImportBatchResult = {
      attempted: uniqueIds.length,
      imported: 0,
      addedToPool: 0,
      duplicates: 0,
      dncBlocked: 0,
      reviewRequired: 0,
      failed: 0,
      skipped: 0,
      stoppedEarly: false,
      results: [],
    };

    let processed = 0;
    for (const id of uniqueIds) {
      if (options?.shouldContinue) {
        const keepGoing = await options.shouldContinue();
        if (!keepGoing) {
          summary.stoppedEarly = true;
          break;
        }
      }

      const res = await this.importProspectById(id);
      summary.results.push(res);
      processed += 1;
      if (res.outcome === "IMPORTED") {
        summary.imported++;
        summary.addedToPool = (summary.addedToPool || 0) + 1;
      } else if (res.outcome === "DUPLICATE") summary.duplicates++;
      else if (res.outcome === "DNC_BLOCKED") summary.dncBlocked++;
      else if (res.outcome === "REVIEW_REQUIRED") summary.reviewRequired++;
      else if (res.outcome === "FAILED") summary.failed++;
      else summary.skipped++;

      options?.onProgress?.({
        processed,
        total: uniqueIds.length,
        lastResult: res,
        summary: { ...summary, results: [...summary.results] },
      });
    }

    return summary;
  }

  /**
   * Deprecated safety no-op: automatic recovery must never recreate CRM Enquiry documents
   * from automation prospects. Existing genuine links are handled by the controlled migration script.
   */
  async recoverOrphanedImports(): Promise<number> {
    return 0;
  }
}

export const leadImportService = new LeadImportService();
