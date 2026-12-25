import { Types } from "mongoose";
import { SERPAPI_LEAD_SOURCE, Enquiry } from "../../../models/enquiry.model.js";
import { enquiryService } from "../../../services/enquiry.service.js";
import { sanitizeErrorMessage } from "../../../config/db.js";
import {
  AutomationProspect,
  IAutomationProspect,
} from "../models/automation-prospect.model.js";
import { resolveBusinessLocationDetails } from "./lead-normalization.service.js";

export interface ImportSingleResult {
  prospectId: string;
  outcome: "IMPORTED" | "DUPLICATE" | "DNC_BLOCKED" | "REVIEW_REQUIRED" | "FAILED" | "SKIPPED";
  crmLeadId?: string;
  reason?: string;
}

export interface ImportBatchResult {
  attempted: number;
  imported: number;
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
   * Imports a single eligible AutomationProspect into the existing CRM Unassigned Leads queue
   * via enquiryService.createAutomationUnassignedEnquiry().
   * Idempotent & recovery-safe: if a previous crash saved the Enquiry before updating the
   * AutomationProspect, it links the existing Enquiry instead of creating a duplicate.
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

    if (existing.importStatus === "IMPORTED" && existing.crmLeadId) {
      return {
        prospectId,
        outcome: "SKIPPED",
        crmLeadId: existing.crmLeadId.toString(),
        reason: "Prospect already imported.",
      };
    }

    // Phase 2 verification gate: Buyer Requirements and Expansion Prospects require ADMIN_VERIFIED
    const leadType = existing.leadType || "RAW_BUSINESS_CONTACT";
    const verificationStatus = existing.verificationStatus || "UNVERIFIED";
    if (
      (leadType === "BUYER_REQUIREMENT" || leadType === "EXPANSION_PROSPECT") &&
      verificationStatus !== "ADMIN_VERIFIED"
    ) {
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: `Lead must be marked ADMIN_VERIFIED before importing ${leadType}.`,
      };
    }

    if (verificationStatus === "REJECTED" || verificationStatus === "EXPIRED") {
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: `Lead marked as ${verificationStatus} cannot be imported.`,
      };
    }

    if (existing.importStatus !== "ELIGIBLE" && existing.importStatus !== "FAILED") {
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: `Prospect status "${existing.importStatus}" is not eligible for automatic import.`,
      };
    }

    if (!existing.normalizedPhone) {
      await AutomationProspect.updateOne(
        { _id: existing._id },
        {
          $set: {
            importStatus: "MISSING_PHONE",
            validationReason: "Normalized phone number missing at import time.",
          },
        },
      );
      return {
        prospectId,
        outcome: "SKIPPED",
        reason: "Normalized phone number is missing.",
      };
    }

    return this.executeAtomicImport(existing);
  }

  private async executeAtomicImport(prospect: IAutomationProspect): Promise<ImportSingleResult> {
    const prospectId = prospect._id.toString();

    // Recovery check: if a prior crashed attempt already persisted an Enquiry for this exact prospectId
    const recoveredEnquiry = await Enquiry.findOne({
      "automationMetadata.prospectId": prospectId,
    })
      .select("_id")
      .lean();
    if (recoveredEnquiry?._id) {
      await AutomationProspect.updateOne(
        { _id: prospect._id },
        {
          $set: {
            importStatus: "IMPORTED",
            crmLeadId: recoveredEnquiry._id,
            importedAt: prospect.importedAt || new Date(),
            lastError: undefined,
          },
        },
      );
      return {
        prospectId,
        outcome: "IMPORTED",
        crmLeadId: recoveredEnquiry._id.toString(),
        reason: "Recovered linkage to previously created CRM lead.",
      };
    }

    // Atomic attempt increment prevents double-execution across overlapping workers
    const claimed = await AutomationProspect.findOneAndUpdate(
      {
        _id: prospect._id,
        importStatus: { $in: ["ELIGIBLE", "FAILED"] },
        crmLeadId: null,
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
        reason: "Prospect is already imported or claimed by another operation.",
      };
    }

    try {
      const importTimestamp = new Date();
      const locInfo = resolveBusinessLocationDetails({
        businessAddress: claimed.businessAddress,
        city: claimed.city,
        state: claimed.state,
        businessLocality: claimed.businessLocality,
        interestedLocation: claimed.interestedLocation,
        searchLocation: claimed.searchLocation,
      });
      const parsedLocality = locInfo.businessLocality;
      const result = await enquiryService.createAutomationUnassignedEnquiry({
        businessName: claimed.businessName,
        mobile: claimed.normalizedPhone!,
        source: SERPAPI_LEAD_SOURCE,
        automationMetadata: {
          provider: claimed.provider,
          searchEngine: claimed.searchEngineLabel,
          externalRecordId: claimed.placeId || claimed.dataId || claimed.cid,
          automationProspectId: prospectId,
          automationRunId: claimed.runId,
          businessName: claimed.businessName,
          businessLocality: parsedLocality,
          requestedLocation: claimed.searchLocation,
          googlePlaceId: claimed.placeId,
          importedAt: importTimestamp,
          prospectType: claimed.leadType || "RAW_BUSINESS_CONTACT",
          email: claimed.email,
          leadType: claimed.leadType || "RAW_BUSINESS_CONTACT",
          sourceSubtype: claimed.sourceSubtype || "EXISTING_BUSINESS_LISTING",
          propertyType: claimed.propertyType || "UNKNOWN",
          requirementType: claimed.requirementType || "UNKNOWN",
          originalSourceUrl: claimed.originalSourceUrl,
          sourceDomain: claimed.sourceDomain,
          evidenceExcerpt: claimed.evidenceExcerpt,
          publishedDate: claimed.publishedDate,
          verificationStatus: claimed.verificationStatus || "UNVERIFIED",
          placeId: claimed.placeId,
          dataId: claimed.dataId,
          cid: claimed.cid,
          businessCategory: claimed.businessCategory,
          businessAddress: claimed.businessAddress,
          city: claimed.city,
          state: claimed.state,
          website: claimed.website,
          googleMapsUrl: claimed.googleMapsUrl,
          rating: claimed.rating,
          reviewCount: claimed.reviewCount,
          searchKeyword: claimed.searchKeyword,
          searchLocation: claimed.searchLocation,
          originalPhone: claimed.originalPhone,
          fetchedAt: claimed.fetchedAt,
          runId: claimed.runId,
          prospectId,
        },
      });

      if (result.success && "enquiry" in result && result.enquiry?._id) {
        const crmLeadId = result.enquiry._id as Types.ObjectId;
        await AutomationProspect.updateOne(
          { _id: claimed._id },
          {
            $set: {
              importStatus: "IMPORTED",
              crmLeadId,
              importedAt: importTimestamp,
              lastError: undefined,
            },
          },
        );
        return {
          prospectId,
          outcome: "IMPORTED",
          crmLeadId: crmLeadId.toString(),
        };
      }

      const dupResult = result as {
        responseCode?: string;
        message?: string;
        isDncRestricted?: boolean;
        matchedEnquiries?: Array<{ id?: string }>;
      };
      const matchedIdRaw = dupResult.matchedEnquiries?.[0]?.id;
      const matchedLeadId =
        matchedIdRaw && Types.ObjectId.isValid(matchedIdRaw)
          ? new Types.ObjectId(matchedIdRaw)
          : null;

      if (dupResult.isDncRestricted || dupResult.responseCode === "DNC_RESTRICTED") {
        await AutomationProspect.updateOne(
          { _id: claimed._id },
          {
            $set: {
              importStatus: "DNC_BLOCKED",
              duplicateReason: dupResult.message || "Blocked by DNC restriction.",
              matchedLeadId,
              matchedSource: "ENQUIRY_SERVICE_DNC",
              lastError: undefined,
            },
          },
        );
        return {
          prospectId,
          outcome: "DNC_BLOCKED",
          reason: dupResult.message || "Blocked by DNC restriction.",
        };
      }

      if (dupResult.responseCode === "IDENTITY_CONFLICT") {
        await AutomationProspect.updateOne(
          { _id: claimed._id },
          {
            $set: {
              importStatus: "REVIEW_REQUIRED",
              duplicateReason: dupResult.message || "Employee or identity conflict detected.",
              matchedLeadId,
              matchedSource: "ENQUIRY_SERVICE_IDENTITY_CONFLICT",
              lastError: undefined,
            },
          },
        );
        return {
          prospectId,
          outcome: "REVIEW_REQUIRED",
          reason: dupResult.message || "Identity conflict requires manual review.",
        };
      }

      await AutomationProspect.updateOne(
        { _id: claimed._id },
        {
          $set: {
            importStatus: "DUPLICATE",
            duplicateReason: dupResult.message || "Duplicate CRM enquiry detected during import.",
            matchedLeadId,
            matchedSource: "ENQUIRY_SERVICE_DUPLICATE",
            lastError: undefined,
          },
        },
      );
      return {
        prospectId,
        outcome: "DUPLICATE",
        reason: dupResult.message || "Duplicate CRM enquiry detected.",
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
   * Imports a specific list of selected eligible prospect IDs (e.g. balanced backlog or Admin UI selection).
   * Supports cooperative cancellation at safe record boundaries when Auto Import is disabled mid-run,
   * and per-record progress notifications.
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
      if (res.outcome === "IMPORTED") summary.imported++;
      else if (res.outcome === "DUPLICATE") summary.duplicates++;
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
   * Attempts to recover any AutomationProspect rows left FAILED or ELIGIBLE whose
   * Enquiry was already written under automationMetadata.prospectId.
   */
  async recoverOrphanedImports(): Promise<number> {
    const candidates = await AutomationProspect.find({
      importStatus: { $in: ["ELIGIBLE", "FAILED"] },
      crmLeadId: null,
    })
      .select("_id")
      .limit(100)
      .lean();

    let recovered = 0;
    for (const c of candidates) {
      const pid = c._id.toString();
      const matched = await Enquiry.findOne({
        "automationMetadata.prospectId": pid,
      })
        .select("_id")
        .lean();
      if (matched?._id) {
        await AutomationProspect.updateOne(
          { _id: c._id },
          {
            $set: {
              importStatus: "IMPORTED",
              crmLeadId: matched._id,
              importedAt: new Date(),
              lastError: undefined,
            },
          },
        );
        recovered++;
      }
    }
    return recovered;
  }
}

export const leadImportService = new LeadImportService();
