import { RAW_BUSINESS_UNVERIFIED_LABEL } from "../config/lead-automation.defaults.js";
import {
  AutomationLeadType,
  AutomationPropertyType,
  AutomationRequirementType,
  AutomationSourceSubtype,
  AutomationVerificationStatus,
  NormalizedProviderProspect,
} from "../types/lead-automation.types.js";

export interface ClassificationResult {
  leadType: AutomationLeadType;
  leadTypeLabel: string;
  sourceSubtype: AutomationSourceSubtype;
  verificationStatus: AutomationVerificationStatus;
  classificationReason: string;
  propertyType: AutomationPropertyType;
  requirementType: AutomationRequirementType;
  budgetMin: number | null;
  budgetMax: number | null;
  requiredArea: number | null;
  areaUnit: string | null;
  interestedLocation: string | null;
  isExpired: boolean;
  isSellerAd: boolean;
  isBrokerPosted: boolean;
  isCompletedExpansion: boolean;
  hasConflictingSignals: boolean;
}

const BUYER_POSITIVE_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\blooking\s+to\s+buy\b/i, label: "looking to buy" },
  { rx: /\blooking\s+to\s+purchase\b/i, label: "looking to purchase" },
  { rx: /\blooking\s+for\s+(?:a\s+)?(?:commercial|retail|office|shop|showroom|food\s*court|flat|apartment|2bhk|3bhk|4bhk|studio|plot|space|property)\b/i, label: "looking for property/space" },
  { rx: /\b(?:space|shop|showroom|office|flat|apartment|plot|property|floor|studio)\s+(?:is\s+)?required\b/i, label: "property required" },
  { rx: /\b(?:property|commercial|retail|office|flat|plot)\s+(?:requirement|wanted)\b/i, label: "property wanted/requirement" },
  { rx: /\bneed\s+(?:a\s+)?(?:property|shop|flat|plot|office|commercial|retail|showroom|studio)\b/i, label: "need property" },
  { rx: /\bseeking\s+(?:a\s+)?(?:commercial\s+space|retail\s+space|office\s+space|property|plot|flat|showroom)\b/i, label: "seeking space" },
  { rx: /\binterested\s+in\s+(?:buying|purchasing|investing|leasing)\b/i, label: "interested in purchasing/leasing" },
  { rx: /\bwant\s+to\s+(?:buy|purchase|rent|lease)\b/i, label: "want to buy/lease" },
  { rx: /\b(?:kharidna\s+hai|chahiye|requirement\s+hai|lena\s+hai|khareedna\s+hai)\b/i, label: "Hinglish buyer intent" },
];

const EXPANSION_POSITIVE_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\bplanning\s+to\s+expand\b/i, label: "planning to expand" },
  { rx: /\bexpansion\s+plans?\b/i, label: "expansion plans" },
  { rx: /\bexpanding\s+(?:in|across|into|to)\b/i, label: "expanding into region" },
  { rx: /\bseeking\s+retail\s+locations?\b/i, label: "seeking retail locations" },
  { rx: /\bupcoming\s+outlets?\b/i, label: "upcoming outlets" },
  { rx: /\blooking\s+for\s+new\s+(?:premises|outlets?|stores?|branches|offices?)\b/i, label: "looking for new premises" },
  { rx: /\binviting\s+(?:commercial\s+)?property\s+proposals?\b/i, label: "inviting property proposals" },
  { rx: /\bopening\s+new\s+(?:branches|outlets?|stores?|offices?|showrooms?)\b/i, label: "opening new branches/outlets" },
  { rx: /\bfranchise\s+(?:location|space)\s+requirement\b/i, label: "franchise location requirement" },
];

const COMPLETED_EXPANSION_PATTERNS: RegExp[] = [
  /\b(?:already\s+opened|newly\s+opened|has\s+opened|launched\s+its\s+new|inaugurated|opened\s+its\s+\d+(?:st|nd|rd|th)?\s+(?:store|outlet|branch))\b/i,
  /\bexpanded\s+last\s+(?:year|month|quarter)\b/i,
];

const SELLER_NEGATIVE_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\bproperty\s+for\s+sale\b/i, label: "property for sale" },
  { rx: /\bavailable\s+for\s+(?:sale|rent|lease)\b/i, label: "available for sale/rent/lease" },
  { rx: /\bbook\s+now\b/i, label: "book now advertisement" },
  { rx: /\bprice\s+starting\s+(?:from|at)\b/i, label: "price starting from" },
  { rx: /\blimited\s+units?\s+available\b/i, label: "limited units available" },
  { rx: /\bnew\s+launch\s+(?:project|offer)\b/i, label: "project launch advertisement" },
  { rx: /\brera\s+approved\b.*\b(?:book|price|starting|call\s+now)\b/i, label: "developer promotional ad" },
  { rx: /\b(?:for\s+sale|ready\s+for\s+possession\s+at\s+₹|emi\s+starts)\b/i, label: "seller listing promotion" },
];

const BROKER_CLIENT_REQ_PATTERNS: RegExp[] = [
  /\bclient\s+(?:requires?|wants?|needs?|is\s+looking\s+for)\b/i,
  /\bbuyer\s+available\b/i,
  /\bfor\s+(?:my|our)\s+(?:genuine|verified|direct)?\s*client\b/i,
  /\bon\s+behalf\s+of\s+(?:our\s+)?client\b/i,
  /\bdirect\s+buyer\s+requirement\b.*\b(?:broker|dealer|realtor|channel\s+partner)\b/i,
];

const BROKER_MARKETING_PATTERNS: RegExp[] = [
  /\bwe\s+deal\s+in\b/i,
  /\bbest\s+real\s+estate\s+(?:broker|dealer|agent|consultant)\b/i,
  /\bcontact\s+us\s+for\s+(?:all\s+)?(?:buying|selling|best\s+deals)\b/i,
  /\bmultiple\s+options?\s+available\b/i,
];

const MAX_FRESH_AGE_DAYS = 180;

function extractPropertyType(text: string): AutomationPropertyType {
  if (/\bfood\s*court\b/i.test(text)) return "FOOD_COURT";
  if (/\bshowroom\b/i.test(text)) return "SHOWROOM";
  if (/\b(?:retail\s+shop|shop\s+space|\bshop\b)\b/i.test(text)) return "SHOP";
  if (/\boffice\s*(?:space|floor)?\b/i.test(text)) return "OFFICE";
  if (/\bstudio\s*(?:apartment|flat)?\b/i.test(text)) return "STUDIO";
  if (/\b(?:residential\s+plot|commercial\s+plot|\bplot\b|\bplots\b)\b/i.test(text)) return "PLOT";
  if (/\b(?:2\s*bhk|3\s*bhk|4\s*bhk|1\s*bhk|flat|apartment|residential)\b/i.test(text)) return "RESIDENTIAL";
  if (/\b(?:commercial|retail|restaurant\s+space|brand\s+outlet|premises)\b/i.test(text)) return "COMMERCIAL";
  return "UNKNOWN";
}

function extractRequirementType(text: string): AutomationRequirementType {
  if (/\b(?:investment|invest\s+in|rental\s+yield|roi)\b/i.test(text)) return "INVESTMENT";
  if (/\b(?:on\s+lease|for\s+lease|leasing|lease\s+space|to\s+lease)\b/i.test(text)) return "LEASE";
  if (/\b(?:on\s+rent|for\s+rent|rental\s+space|want\s+to\s+rent|kiraye)\b/i.test(text)) return "RENT";
  if (/\b(?:buy|purchase|kharidna|khareedna|wanted|required|chahiye|lena\s+hai)\b/i.test(text)) return "BUY";
  return "UNKNOWN";
}

/**
 * Extracts explicit budget range ONLY when stated clearly in Lakh/Crore/INR.
 * Returns nulls when unavailable — never invents budgets.
 */
function extractExplicitBudget(text: string): {
  budgetMin: number | null;
  budgetMax: number | null;
} {
  const toInr = (num: number, unit: string): number => {
    const u = unit.toLowerCase();
    if (u.startsWith("cr")) return Math.round(num * 10_000_000);
    if (u.startsWith("l")) return Math.round(num * 100_000);
    return Math.round(num);
  };

  // Range: e.g. "budget 50 lakh to 80 lakh" or "1.5 - 2 cr"
  const rangeMatch = text.match(
    /(?:budget|price\s+range|upto|up\s+to)?\s*(?:₹|rs\.?\s*|inr\s*)?(\d+(?:\.\d+)?)\s*(crores?|cr\.?|lakhs?|lacs?)?\s*(?:to|-|–)\s*(?:₹|rs\.?\s*|inr\s*)?(\d+(?:\.\d+)?)\s*(crores?|cr\.?|lakhs?|lacs?)/i,
  );
  if (rangeMatch) {
    const maxUnit = rangeMatch[4];
    const minUnit = rangeMatch[2] || maxUnit;
    const minVal = toInr(Number(rangeMatch[1]), minUnit);
    const maxVal = toInr(Number(rangeMatch[3]), maxUnit);
    if (Number.isFinite(minVal) && Number.isFinite(maxVal) && minVal > 0 && maxVal >= minVal) {
      return { budgetMin: minVal, budgetMax: maxVal };
    }
  }

  // Single stated budget: e.g. "budget 1.5 cr" or "under 75 lakh"
  const singleMatch = text.match(
    /\b(?:budget|under|upto|up\s+to|around|max)\s*(?:is|of|:)?\s*(?:₹|rs\.?\s*|inr\s*)?(\d+(?:\.\d+)?)\s*(crores?|cr\.?|lakhs?|lacs?)/i,
  );
  if (singleMatch) {
    const val = toInr(Number(singleMatch[1]), singleMatch[2]);
    if (Number.isFinite(val) && val > 0) {
      return { budgetMin: null, budgetMax: val };
    }
  }

  return { budgetMin: null, budgetMax: null };
}

/**
 * Extracts explicit required area ONLY when explicitly stated with unit.
 */
function extractExplicitArea(text: string): {
  requiredArea: number | null;
  areaUnit: string | null;
} {
  const m = text.match(
    /\b(\d{2,6}(?:,\d{3})*(?:\.\d+)?)\s*(sq\.?\s*ft|sqft|sq\.?\s*yd|sqyd|gaj|sq\.?\s*m|sqm|acres?)\b/i,
  );
  if (!m) return { requiredArea: null, areaUnit: null };
  const area = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(area) || area <= 0) return { requiredArea: null, areaUnit: null };
  const rawUnit = m[2].toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
  const unit = rawUnit.includes("ft")
    ? "sq ft"
    : rawUnit.includes("yd") || rawUnit === "gaj"
      ? "sq yd"
      : rawUnit.includes("m")
        ? "sq m"
        : rawUnit.startsWith("acre")
          ? "acres"
          : rawUnit;
  return { requiredArea: area, areaUnit: unit };
}

function isPublishedDateExpired(publishedDate?: string, now: Date = new Date()): boolean {
  if (!publishedDate || !publishedDate.trim()) return false;
  const raw = publishedDate.trim();
  // Relative strings like "2 years ago" / "8 months ago"
  const yearsAgo = raw.match(/(\d+)\s+years?\s+ago/i);
  if (yearsAgo && Number(yearsAgo[1]) >= 1) return true;
  const monthsAgo = raw.match(/(\d+)\s+months?\s+ago/i);
  if (monthsAgo && Number(monthsAgo[1]) >= 6) return true;

  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    const ageDays = (now.getTime() - parsed.getTime()) / (24 * 60 * 60_000);
    return ageDays > MAX_FRESH_AGE_DAYS;
  }
  return false;
}

export class LeadClassificationService {
  /**
   * Rule-based deterministic classifier.
   * Never uses paid AI APIs and never classifies solely from search keyword.
   */
  classify(
    prospect: NormalizedProviderProspect,
    now: Date = new Date(),
  ): ClassificationResult {
    // 1. Existing Google Maps raw business listings always remain RAW_BUSINESS_CONTACT
    if (
      prospect.searchEngine === "google_maps" &&
      prospect.discoveryCategory !== "BUYER_REQUIREMENT" &&
      prospect.discoveryCategory !== "EXPANSION_PROSPECT"
    ) {
      return {
        leadType: "RAW_BUSINESS_CONTACT",
        leadTypeLabel: RAW_BUSINESS_UNVERIFIED_LABEL,
        sourceSubtype: "EXISTING_BUSINESS_LISTING",
        verificationStatus: "UNVERIFIED",
        classificationReason:
          "Google Maps business listing — contact exists without confirmed property purchase or leasing intent.",
        propertyType: "UNKNOWN",
        requirementType: "UNKNOWN",
        budgetMin: null,
        budgetMax: null,
        requiredArea: null,
        areaUnit: null,
        interestedLocation: null,
        isExpired: false,
        isSellerAd: false,
        isBrokerPosted: false,
        isCompletedExpansion: false,
        hasConflictingSignals: false,
      };
    }

    // Evaluate ONLY actual result evidence (title, snippet/excerpt, description) — NOT searchKeyword!
    const evidenceText = [
      prospect.sourceTitle || "",
      prospect.businessName || "",
      prospect.evidenceExcerpt || "",
      prospect.requirementDescription || "",
    ]
      .join(". ")
      .trim();

    const buyerHits = BUYER_POSITIVE_PATTERNS.filter((p) => p.rx.test(evidenceText)).map((p) => p.label);
    const expansionHits = EXPANSION_POSITIVE_PATTERNS.filter((p) => p.rx.test(evidenceText)).map((p) => p.label);
    const sellerHits = SELLER_NEGATIVE_PATTERNS.filter((p) => p.rx.test(evidenceText)).map((p) => p.label);
    const isBrokerClientReq = BROKER_CLIENT_REQ_PATTERNS.some((rx) => rx.test(evidenceText));
    const isBrokerMarketing = BROKER_MARKETING_PATTERNS.some((rx) => rx.test(evidenceText));
    const isCompletedExpansion =
      COMPLETED_EXPANSION_PATTERNS.some((rx) => rx.test(evidenceText)) &&
      expansionHits.length === 0;
    const isExpired = isPublishedDateExpired(prospect.publishedDate, now);

    const propertyType = extractPropertyType(evidenceText);
    const requirementType = extractRequirementType(evidenceText);
    const { budgetMin, budgetMax } = extractExplicitBudget(evidenceText);
    const { requiredArea, areaUnit } = extractExplicitArea(evidenceText);

    const hasPositive = buyerHits.length > 0 || expansionHits.length > 0 || isBrokerClientReq;
    const isSellerAd = sellerHits.length > 0 || (isBrokerMarketing && !isBrokerClientReq);
    const hasConflictingSignals = hasPositive && isSellerAd;

    const interestedLocation =
      prospect.city || prospect.searchLocation || null;

    // Broker-posted marketing ad with no client requirement -> REJECTED
    if (isBrokerMarketing && !isBrokerClientReq && buyerHits.length === 0) {
      return {
        leadType: prospect.discoveryCategory || "BUYER_REQUIREMENT",
        leadTypeLabel: "Property Advertisement / Broker Marketing",
        sourceSubtype: "PROPERTY_ADVERTISEMENT",
        verificationStatus: "REJECTED",
        classificationReason: "Detected broker marketing advertisement without genuine buyer requirement evidence.",
        propertyType,
        requirementType,
        budgetMin,
        budgetMax,
        requiredArea,
        areaUnit,
        interestedLocation,
        isExpired,
        isSellerAd: true,
        isBrokerPosted: true,
        isCompletedExpansion: false,
        hasConflictingSignals: false,
      };
    }

    // Pure developer/seller advertisement with no buyer evidence -> REJECTED
    if (sellerHits.length > 0 && !hasPositive) {
      return {
        leadType: prospect.discoveryCategory || "BUYER_REQUIREMENT",
        leadTypeLabel: "Property Advertisement",
        sourceSubtype: "PROPERTY_ADVERTISEMENT",
        verificationStatus: "REJECTED",
        classificationReason: `Seller/developer promotional indicators detected (${sellerHits.join(", ")}) with no buyer requirement evidence.`,
        propertyType,
        requirementType,
        budgetMin,
        budgetMax,
        requiredArea,
        areaUnit,
        interestedLocation,
        isExpired,
        isSellerAd: true,
        isBrokerPosted: false,
        isCompletedExpansion: false,
        hasConflictingSignals: false,
      };
    }

    // Conflicting buyer & seller signals -> REVIEW_REQUIRED
    if (hasConflictingSignals) {
      return {
        leadType:
          expansionHits.length > buyerHits.length
            ? "EXPANSION_PROSPECT"
            : "BUYER_REQUIREMENT",
        leadTypeLabel:
          expansionHits.length > buyerHits.length
            ? "Expansion Prospect (Conflicting Signals)"
            : "Buyer Requirement (Conflicting Signals)",
        sourceSubtype: isBrokerClientReq ? "BROKER_CLIENT_REQUIREMENT" : "UNVERIFIED_REQUIREMENT",
        verificationStatus: "REVIEW_REQUIRED",
        classificationReason: `Conflicting positive (${[...buyerHits, ...expansionHits].join(", ")}) and seller (${sellerHits.join(", ")}) indicators — manual review required.`,
        propertyType,
        requirementType,
        budgetMin,
        budgetMax,
        requiredArea,
        areaUnit,
        interestedLocation,
        isExpired,
        isSellerAd: true,
        isBrokerPosted: isBrokerClientReq,
        isCompletedExpansion: false,
        hasConflictingSignals: true,
      };
    }

    // Previously completed expansion announcement -> REVIEW_REQUIRED (not assumed active requirement)
    if (isCompletedExpansion) {
      return {
        leadType: "EXPANSION_PROSPECT",
        leadTypeLabel: "Past Expansion (Verify Active Need)",
        sourceSubtype: "BUSINESS_EXPANSION",
        verificationStatus: "REVIEW_REQUIRED",
        classificationReason:
          "Announcement describes an already-opened or completed expansion — manual verification needed to confirm any active property requirement.",
        propertyType,
        requirementType,
        budgetMin,
        budgetMax,
        requiredArea,
        areaUnit,
        interestedLocation,
        isExpired,
        isSellerAd: false,
        isBrokerPosted: false,
        isCompletedExpansion: true,
        hasConflictingSignals: false,
      };
    }

    // Expansion prospect with explicit indicators
    if (
      expansionHits.length > 0 ||
      (prospect.discoveryCategory === "EXPANSION_PROSPECT" && buyerHits.length > 0)
    ) {
      return {
        leadType: "EXPANSION_PROSPECT",
        leadTypeLabel: "Business Expansion Prospect",
        sourceSubtype: "BUSINESS_EXPANSION",
        verificationStatus: isExpired ? "EXPIRED" : "UNVERIFIED",
        classificationReason: isExpired
          ? `Expansion announcement appears outdated (${prospect.publishedDate || "old date"}). Indicators: ${expansionHits.join(", ") || "expansion context"}.`
          : `Matched expansion indicators in source evidence: ${[...expansionHits, ...buyerHits].join(", ")}.`,
        propertyType,
        requirementType: requirementType === "UNKNOWN" ? "LEASE" : requirementType,
        budgetMin,
        budgetMax,
        requiredArea,
        areaUnit,
        interestedLocation,
        isExpired,
        isSellerAd: false,
        isBrokerPosted: false,
        isCompletedExpansion: false,
        hasConflictingSignals: false,
      };
    }

    // Broker-posted client requirement (distinct from direct buyer!)
    if (isBrokerClientReq) {
      return {
        leadType: "BUYER_REQUIREMENT",
        leadTypeLabel: "Broker-Posted Client Requirement",
        sourceSubtype: "BROKER_CLIENT_REQUIREMENT",
        verificationStatus: isExpired ? "EXPIRED" : "REVIEW_REQUIRED",
        classificationReason: isExpired
          ? `Expired broker-posted client requirement (${prospect.publishedDate}).`
          : "Evidence indicates a broker posting on behalf of a client — never classified as a direct buyer.",
        propertyType,
        requirementType,
        budgetMin,
        budgetMax,
        requiredArea,
        areaUnit,
        interestedLocation,
        isExpired,
        isSellerAd: false,
        isBrokerPosted: true,
        isCompletedExpansion: false,
        hasConflictingSignals: false,
      };
    }

    // Direct buyer requirement with explicit positive evidence
    if (buyerHits.length > 0) {
      return {
        leadType: "BUYER_REQUIREMENT",
        leadTypeLabel: "Buyer Requirement",
        sourceSubtype: "DIRECT_BUYER",
        verificationStatus: isExpired ? "EXPIRED" : "UNVERIFIED",
        classificationReason: isExpired
          ? `Requirement appears expired (${prospect.publishedDate}). Indicators: ${buyerHits.join(", ")}.`
          : `Matched explicit buyer requirement indicators in source evidence: ${buyerHits.join(", ")}.`,
        propertyType,
        requirementType,
        budgetMin,
        budgetMax,
        requiredArea,
        areaUnit,
        interestedLocation,
        isExpired,
        isSellerAd: false,
        isBrokerPosted: false,
        isCompletedExpansion: false,
        hasConflictingSignals: false,
      };
    }

    // Insufficient evidence (keyword alone is NEVER sufficient!)
    return {
      leadType: prospect.discoveryCategory || "RAW_BUSINESS_CONTACT",
      leadTypeLabel:
        prospect.discoveryCategory === "BUYER_REQUIREMENT"
          ? "Unverified Requirement"
          : prospect.discoveryCategory === "EXPANSION_PROSPECT"
            ? "Unverified Expansion"
            : RAW_BUSINESS_UNVERIFIED_LABEL,
      sourceSubtype:
        prospect.discoveryCategory === "BUYER_REQUIREMENT" ||
        prospect.discoveryCategory === "EXPANSION_PROSPECT"
          ? "UNVERIFIED_REQUIREMENT"
          : "EXISTING_BUSINESS_LISTING",
      verificationStatus: "REVIEW_REQUIRED",
      classificationReason:
        "Insufficient explicit evidence in source title/snippet — search keyword match alone does not confirm buyer or expansion intent.",
      propertyType,
      requirementType,
      budgetMin,
      budgetMax,
      requiredArea,
      areaUnit,
      interestedLocation,
      isExpired,
      isSellerAd: false,
      isBrokerPosted: false,
      isCompletedExpansion: false,
      hasConflictingSignals: false,
    };
  }
}

export const leadClassificationService = new LeadClassificationService();
