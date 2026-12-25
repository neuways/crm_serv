import { Types } from "mongoose";
import { Enquiry } from "../../../models/enquiry.model.js";
import { DuplicateRecord } from "../../../models/duplicate-record.model.js";
import { DoNotContact } from "../../../models/do-not-contact.model.js";
import { User, extractNormalized10DigitPhone } from "../../../models/user.model.js";
import { AutomationProspect } from "../models/automation-prospect.model.js";
import {
  AutomationProspectStatus,
  NormalizedProviderProspect,
} from "../types/lead-automation.types.js";

export interface BatchDedupContext {
  seenPlaceIds: Set<string>;
  seenNormalizedPhones: Map<string, string>; // phone -> businessName
}

export interface DeduplicationOutcome {
  status: Extract<
    AutomationProspectStatus,
    "ELIGIBLE" | "DUPLICATE" | "DNC_BLOCKED" | "REVIEW_REQUIRED"
  >;
  dedupeKey?: string;
  duplicateReason?: string;
  matchedLeadId?: Types.ObjectId | null;
  matchedSource?: string;
}

function normalizeNameForConflictCheck(name: string): string {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function extractLast10Digits(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

export class LeadDeduplicationService {
  createBatchContext(): BatchDedupContext {
    return {
      seenPlaceIds: new Set<string>(),
      seenNormalizedPhones: new Map<string, string>(),
    };
  }

  /**
   * Builds a deterministic identity key using normalizedPhone or placeId.
   * Never uses business name alone.
   */
  buildDedupeKey(normalizedPhone?: string, placeId?: string): string | undefined {
    if (normalizedPhone && normalizedPhone.trim()) {
      return `phone:${normalizedPhone.trim()}`;
    }
    if (placeId && placeId.trim()) {
      return `place:${placeId.trim()}`;
    }
    return undefined;
  }

  /**
   * Runs mandatory duplicate, DNC, and employee-collision checks against:
   * 1. Current batch (in-memory)
   * 2. Existing CRM DoNotContact records
   * 3. Existing CRM Employee mobile numbers
   * 4. Existing AutomationProspect records (across runs, keywords, locations, engines)
   * 5. Existing CRM Enquiry records (active, unassigned, assigned, inactive, rejected, deal done, deal lost)
   * 6. Existing DuplicateRecord entries
   *
   * Does NOT create DuplicateRecord rows, reopen closed leads, or reassign existing leads.
   */
  async checkProspect(
    prospect: NormalizedProviderProspect,
    normalizedPhone: string,
    batchCtx: BatchDedupContext,
  ): Promise<DeduplicationOutcome> {
    const placeId = prospect.placeId?.trim();
    const dedupeKey = this.buildDedupeKey(normalizedPhone, placeId);
    const phone10 = extractLast10Digits(normalizedPhone);
    const normalizedName = normalizeNameForConflictCheck(prospect.businessName);

    // 1. In-batch Place ID duplicate
    if (placeId && batchCtx.seenPlaceIds.has(placeId)) {
      return {
        status: "DUPLICATE",
        duplicateReason: "Duplicate Google Place ID within the same automation batch.",
        matchedSource: "CURRENT_BATCH_PLACE_ID",
      };
    }

    // 2. In-batch normalized phone duplicate (or shared phone conflict)
    if (batchCtx.seenNormalizedPhones.has(normalizedPhone)) {
      const priorName = batchCtx.seenNormalizedPhones.get(normalizedPhone) || "";
      const priorNormName = normalizeNameForConflictCheck(priorName);
      if (priorNormName && normalizedName && priorNormName !== normalizedName) {
        return {
          status: "REVIEW_REQUIRED",
          duplicateReason: `Shared phone number conflicts with another business in this batch ("${priorName}").`,
          matchedSource: "CURRENT_BATCH_SHARED_PHONE",
        };
      }
      return {
        status: "DUPLICATE",
        duplicateReason: "Duplicate normalized phone number within the same automation batch.",
        matchedSource: "CURRENT_BATCH_PHONE",
      };
    }

    // 3. DNC restriction check (mandatory — never bypass DNC)
    const dncDoc = await DoNotContact.findOne({
      normalizedMobile: normalizedPhone,
      isDoNotContact: true,
    })
      .select("_id isDoNotContact")
      .lean();
    if (dncDoc) {
      return {
        status: "DNC_BLOCKED",
        duplicateReason: "Blocked by active Do Not Contact (DNC) restriction.",
        matchedSource: "DNC",
      };
    }

    // 4. CRM Employee mobile collision check
    const employeeDocs = await User.find({
      $or: [
        ...(phone10.length === 10 ? [{ normalizedPhone: phone10 }] : []),
        { phone: { $exists: true, $ne: null } },
      ],
    })
      .select("_id name role phone normalizedPhone")
      .lean();

    for (const emp of employeeDocs) {
      const emp10 = emp.normalizedPhone || extractNormalized10DigitPhone(emp.phone);
      if (emp10 && phone10 && emp10 === phone10) {
        return {
          status: "REVIEW_REQUIRED",
          duplicateReason: `Phone number matches existing CRM employee (${emp.name || "Employee"} — ${emp.role || "USER"}).`,
          matchedSource: "EMPLOYEE_PHONE",
        };
      }
    }

    // 5. Previous automation prospects (reliable Place ID check across all runs & engines)
    if (placeId) {
      const existingByPlace = await AutomationProspect.findOne({
        provider: prospect.provider,
        placeId,
        importStatus: { $in: ["PENDING", "ELIGIBLE", "IMPORTED"] },
      })
        .select("_id businessName crmLeadId searchEngineLabel importStatus")
        .lean();
      if (existingByPlace) {
        return {
          status: "DUPLICATE",
          duplicateReason: `Matching Google Place ID already fetched via ${existingByPlace.searchEngineLabel}.`,
          matchedLeadId: existingByPlace.crmLeadId || null,
          matchedSource: "AUTOMATION_PROSPECT_PLACE_ID",
        };
      }
    }

    // 6. Previous automation prospects (normalized phone check across all runs/keywords/locations/engines)
    const existingByPhone = await AutomationProspect.findOne({
      normalizedPhone,
      importStatus: { $in: ["PENDING", "ELIGIBLE", "IMPORTED"] },
    })
      .select("_id businessName crmLeadId searchEngineLabel importStatus")
      .lean();
    if (existingByPhone) {
      const priorNormName = normalizeNameForConflictCheck(existingByPhone.businessName);
      if (priorNormName && normalizedName && priorNormName !== normalizedName) {
        return {
          status: "REVIEW_REQUIRED",
          duplicateReason: `Phone number already exists on automation record "${existingByPhone.businessName}" with a different business name.`,
          matchedLeadId: existingByPhone.crmLeadId || null,
          matchedSource: "AUTOMATION_SHARED_PHONE",
        };
      }
      return {
        status: "DUPLICATE",
        duplicateReason: `Matching normalized phone already fetched via ${existingByPhone.searchEngineLabel}.`,
        matchedLeadId: existingByPhone.crmLeadId || null,
        matchedSource: "AUTOMATION_PROSPECT_PHONE",
      };
    }

    // 7. Existing CRM Enquiries (ALL statuses: active, unassigned, assigned, inactive, rejected, deal done, deal lost)
    const enquiryOr: Record<string, unknown>[] = [{ normalizedMobile: normalizedPhone }];
    if (placeId) {
      enquiryOr.push({ "automationMetadata.placeId": placeId });
    }
    const existingEnquiry = await Enquiry.findOne({ $or: enquiryOr })
      .select("_id name status isActive isDoNotContact currentStage assignedTo rejection automationMetadata")
      .lean();

    if (existingEnquiry) {
      if (existingEnquiry.isDoNotContact) {
        return {
          status: "DNC_BLOCKED",
          duplicateReason: "Matched existing CRM lead marked Do Not Contact (DNC).",
          matchedLeadId: existingEnquiry._id as Types.ObjectId,
          matchedSource: "CRM_ENQUIRY_DNC",
        };
      }
      const matchByPlace =
        Boolean(placeId) && existingEnquiry.automationMetadata?.placeId === placeId;
      const stageLabel = existingEnquiry.isActive
        ? existingEnquiry.assignedTo
          ? "Active Assigned Lead"
          : "Active Unassigned Lead"
        : existingEnquiry.currentStage === "DEAL_DONE"
          ? "Completed Deal"
          : existingEnquiry.rejection?.closureType || "Closed/Rejected Lead";

      return {
        status: "DUPLICATE",
        duplicateReason: matchByPlace
          ? `Matches existing CRM lead (${stageLabel}) by Google Place ID.`
          : `Matches existing CRM lead (${stageLabel}) by normalized phone number.`,
        matchedLeadId: existingEnquiry._id as Types.ObjectId,
        matchedSource: matchByPlace ? "CRM_ENQUIRY_PLACE_ID" : "CRM_ENQUIRY_PHONE",
      };
    }

    // 8. Existing DuplicateRecord collection (read-only check; never writes new records)
    const existingDuplicate = await DuplicateRecord.findOne({
      $or: [
        { matchedNormalizedMobile: normalizedPhone },
        { "attemptedLead.normalizedMobile": normalizedPhone },
      ],
    })
      .select("_id previousEnquiryId status")
      .lean();

    if (existingDuplicate) {
      return {
        status: "DUPLICATE",
        duplicateReason: `Phone number already exists in CRM Duplicate Data (${existingDuplicate.status}).`,
        matchedLeadId: existingDuplicate.previousEnquiryId || null,
        matchedSource: "CRM_DUPLICATE_RECORD",
      };
    }

    // Reserve in current batch context so subsequent rows in the same batch deduplicate immediately
    if (placeId) batchCtx.seenPlaceIds.add(placeId);
    batchCtx.seenNormalizedPhones.set(normalizedPhone, prospect.businessName);

    return {
      status: "ELIGIBLE",
      dedupeKey,
    };
  }
}

export const leadDeduplicationService = new LeadDeduplicationService();
