import { isValidMobile, normalizeMobile } from "../../../utils/normalization.js";
import { DELHI_NCR_GEO_KEYWORDS } from "../config/lead-automation.defaults.js";
import {
  AutomationLocationConfig,
  AutomationProspectStatus,
  NormalizedProviderProspect,
} from "../types/lead-automation.types.js";

export interface ProspectValidationResult {
  status: Extract<
    AutomationProspectStatus,
    "ELIGIBLE" | "MISSING_PHONE" | "INVALID_PHONE" | "REVIEW_REQUIRED"
  >;
  normalizedPhone?: string;
  originalPhone?: string;
  reason?: string;
  isLandline?: boolean;
  isGeoRelevant: boolean;
}

/**
 * Detects likely Indian landline numbers (e.g. 011-23456789, 0120-4123456, +91 120 4123456, 1800-xxx-xxxx).
 * Landlines are NEVER converted into fake mobile numbers; they are routed to REVIEW_REQUIRED.
 */
export function isLikelyIndianLandlineOrTollFree(rawPhone: string): boolean {
  const digits = rawPhone.replace(/\D/g, "");
  if (!digits) return false;

  // Toll-free numbers (1800/1860)
  if (/^(1800|1860)\d{6,8}$/.test(digits)) {
    return true;
  }

  // Indian STD landline with leading 0 (e.g. 011..., 0120..., 0124..., 0129...)
  if (/^0[1-5]\d{8,9}$/.test(digits)) {
    return true;
  }

  // +91 / 91 followed by landline area code starting with 1-5 (not mobile 6-9)
  if (/^91[1-5]\d{8,9}$/.test(digits)) {
    return true;
  }

  // Bare 10-digit number starting with 1-5 (likely STD+landline without 0)
  if (/^[1-5]\d{9}$/.test(digits)) {
    return true;
  }

  return false;
}

export class LeadValidationService {
  /**
   * Validates phone number strictly using existing CRM normalizeMobile/isValidMobile rules.
   * Never mutates global CRM validation or invents fake mobile numbers.
   */
  validatePhone(rawPhone?: string): {
    ok: boolean;
    status: "VALID" | "MISSING_PHONE" | "INVALID_PHONE" | "REVIEW_REQUIRED";
    normalizedPhone?: string;
    reason?: string;
    isLandline?: boolean;
  } {
    if (!rawPhone || typeof rawPhone !== "string" || !rawPhone.trim()) {
      return {
        ok: false,
        status: "MISSING_PHONE",
        reason: "Business phone number is missing.",
      };
    }

    const trimmed = rawPhone.trim();

    // Check likely Indian landline/toll-free before trying E.164/mobile normalization
    // so "+91 120 4123456" is flagged for manual review instead of pretending it's a mobile lead.
    if (isLikelyIndianLandlineOrTollFree(trimmed)) {
      return {
        ok: false,
        status: "REVIEW_REQUIRED",
        isLandline: true,
        reason: "Business landline or toll-free number detected — requires manual review.",
      };
    }

    // Standardize common Indian formatting (spaces, hyphens, parentheses, leading 0, +91)
    const stripped = trimmed.replace(/[\s\-().]/g, "");
    let candidate = trimmed;
    if (/^\+91[6-9]\d{9}$/.test(stripped)) {
      candidate = stripped;
    } else if (/^91[6-9]\d{9}$/.test(stripped)) {
      candidate = stripped.slice(2);
    } else if (/^0[6-9]\d{9}$/.test(stripped)) {
      candidate = stripped.slice(1);
    } else if (/^[6-9]\d{9}$/.test(stripped)) {
      candidate = stripped;
    }

    if (!isValidMobile(candidate)) {
      return {
        ok: false,
        status: "INVALID_PHONE",
        reason: "Phone number does not satisfy CRM mobile validation rules.",
      };
    }

    try {
      const normalized = normalizeMobile(candidate);
      return {
        ok: true,
        status: "VALID",
        normalizedPhone: normalized,
      };
    } catch (err) {
      return {
        ok: false,
        status: "INVALID_PHONE",
        reason: err instanceof Error ? err.message : "Phone normalization failed.",
      };
    }
  }

  /**
   * Validates whether the fetched business appears geographically relevant to Delhi NCR
   * (or the configured enabled locations). Uncertain/out-of-region results go to REVIEW_REQUIRED.
   */
  isGeographicallyRelevant(
    prospect: NormalizedProviderProspect,
    enabledLocations: AutomationLocationConfig[] = [],
  ): { relevant: boolean; reason?: string } {
    const haystack = [
      prospect.businessAddress || "",
      prospect.city || "",
      prospect.state || "",
    ]
      .join(" ")
      .toLowerCase()
      .trim();

    if (!haystack) {
      return {
        relevant: false,
        reason: "Business address/city unavailable — geographic relevance requires manual review.",
      };
    }

    const dynamicKeywords = enabledLocations
      .filter((loc) => loc.enabled)
      .flatMap((loc) => [loc.city, loc.locality || ""])
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const allGeoKeywords = new Set([...DELHI_NCR_GEO_KEYWORDS, ...dynamicKeywords]);
    for (const kw of allGeoKeywords) {
      if (kw && haystack.includes(kw)) {
        return { relevant: true };
      }
    }

    return {
      relevant: false,
      reason: `Address appears outside configured Delhi NCR region (${prospect.city || "unknown city"}).`,
    };
  }

  validateProspect(
    prospect: NormalizedProviderProspect,
    enabledLocations: AutomationLocationConfig[] = [],
  ): ProspectValidationResult {
    const phoneCheck = this.validatePhone(prospect.originalPhone);
    if (!phoneCheck.ok) {
      return {
        status:
          phoneCheck.status === "MISSING_PHONE"
            ? "MISSING_PHONE"
            : phoneCheck.status === "REVIEW_REQUIRED"
              ? "REVIEW_REQUIRED"
              : "INVALID_PHONE",
        originalPhone: prospect.originalPhone,
        reason: phoneCheck.reason,
        isLandline: phoneCheck.isLandline,
        isGeoRelevant: true,
      };
    }

    const geoCheck = this.isGeographicallyRelevant(prospect, enabledLocations);
    if (!geoCheck.relevant) {
      return {
        status: "REVIEW_REQUIRED",
        normalizedPhone: phoneCheck.normalizedPhone,
        originalPhone: prospect.originalPhone,
        reason: geoCheck.reason,
        isGeoRelevant: false,
      };
    }

    return {
      status: "ELIGIBLE",
      normalizedPhone: phoneCheck.normalizedPhone,
      originalPhone: prospect.originalPhone,
      isGeoRelevant: true,
    };
  }
}

export const leadValidationService = new LeadValidationService();
