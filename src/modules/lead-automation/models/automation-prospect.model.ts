import { Schema, model, Document, Types } from "mongoose";
import {
  AutomationLeadType,
  AutomationConversionStatus,
  AutomationPropertyType,
  AutomationProspectStatus,
  AutomationRequirementType,
  AutomationSourceSubtype,
  AutomationVerificationStatus,
  LeadAutomationProviderId,
  LeadAutomationSearchEngineKey,
  LeadAutomationSearchEngineLabel,
} from "../types/lead-automation.types.js";

export interface IAutomationProspect extends Document {
  provider: LeadAutomationProviderId;
  searchEngine: LeadAutomationSearchEngineKey;
  searchEngineLabel: LeadAutomationSearchEngineLabel;
  runId: string;
  // Phase 2 classification & evidence fields (backward-compatible optional)
  leadType?: AutomationLeadType;
  leadTypeLabel?: string;
  sourceSubtype?: AutomationSourceSubtype;
  contactName?: string;
  businessName: string;
  originalPhone?: string;
  publicEnquiryContact?: string;
  normalizedPhone?: string;
  email?: string;
  website?: string;
  businessAddress?: string;
  city?: string;
  state?: string;
  businessLocality?: string;
  interestedLocation?: string;
  businessCategory?: string;
  normalizedCategory?: string;
  normalizedLocation?: string;
  propertyType?: AutomationPropertyType;
  requirementType?: AutomationRequirementType;
  budgetMin?: number | null;
  budgetMax?: number | null;
  requiredArea?: number | null;
  areaUnit?: string | null;
  requirementDescription?: string;
  originalSourceUrl?: string;
  sourceDomain?: string;
  sourceTitle?: string;
  evidenceExcerpt?: string;
  publishedDate?: string;
  classificationReason?: string;
  verificationStatus?: AutomationVerificationStatus;
  verifiedAt?: Date | null;
  verifiedById?: string | null;
  verifiedByName?: string;
  rejectionReason?: string;
  placeId?: string;
  dataId?: string;
  cid?: string;
  googleMapsUrl?: string;
  rating?: number;
  reviewCount?: number;
  searchKeyword: string;
  searchLocation: string;
  fetchedAt: Date;
  fetchedDayKey: string;
  importStatus: AutomationProspectStatus;
  dedupeKey?: string;
  duplicateReason?: string;
  validationReason?: string;
  matchedLeadId?: Types.ObjectId | null;
  matchedSource?: string;
  crmLeadId?: Types.ObjectId | null;
  importedAt?: Date;
  // Separate Automation Calling Pool & explicit Sales conversion tracking
  inAutomationPool?: boolean;
  addedToPoolAt?: Date | null;
  conversionStatus?: AutomationConversionStatus;
  convertedEnquiryId?: Types.ObjectId | null;
  convertedBy?: Types.ObjectId | null;
  convertedByName?: string;
  convertedAt?: Date | null;
  legacyEnquiryId?: Types.ObjectId | null;
  importAttempts: number;
  lastError?: string;
  rawSummary?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const automationProspectSchema = new Schema<IAutomationProspect>(
  {
    provider: {
      type: String,
      enum: ["serpapi"],
      required: true,
      default: "serpapi",
      index: true,
    },
    searchEngine: {
      type: String,
      enum: ["google_maps", "google"],
      required: true,
      index: true,
    },
    searchEngineLabel: {
      type: String,
      enum: ["Google Maps", "Google Search"],
      required: true,
    },
    runId: { type: String, required: true, trim: true, index: true },
    leadType: {
      type: String,
      enum: ["BUYER_REQUIREMENT", "EXPANSION_PROSPECT", "RAW_BUSINESS_CONTACT"],
      default: "RAW_BUSINESS_CONTACT",
      index: true,
    },
    leadTypeLabel: { type: String, trim: true },
    sourceSubtype: {
      type: String,
      enum: [
        "DIRECT_BUYER",
        "BROKER_CLIENT_REQUIREMENT",
        "BUSINESS_EXPANSION",
        "PROPERTY_ADVERTISEMENT",
        "EXISTING_BUSINESS_LISTING",
        "UNVERIFIED_REQUIREMENT",
      ],
      default: "EXISTING_BUSINESS_LISTING",
    },
    contactName: { type: String, trim: true },
    businessName: { type: String, required: true, trim: true },
    originalPhone: { type: String, trim: true },
    publicEnquiryContact: { type: String, trim: true },
    normalizedPhone: { type: String, trim: true, index: true },
    email: { type: String, trim: true },
    website: { type: String, trim: true },
    businessAddress: { type: String, trim: true },
    city: { type: String, trim: true },
    state: { type: String, trim: true },
    businessLocality: { type: String, trim: true, index: true },
    interestedLocation: { type: String, trim: true },
    businessCategory: { type: String, trim: true, index: true },
    normalizedCategory: { type: String, trim: true, index: true },
    normalizedLocation: { type: String, trim: true, index: true },
    propertyType: {
      type: String,
      enum: [
        "COMMERCIAL",
        "RESIDENTIAL",
        "PLOT",
        "STUDIO",
        "OFFICE",
        "SHOP",
        "SHOWROOM",
        "FOOD_COURT",
        "OTHER",
        "UNKNOWN",
      ],
      default: "UNKNOWN",
      index: true,
    },
    requirementType: {
      type: String,
      enum: ["BUY", "RENT", "LEASE", "INVESTMENT", "UNKNOWN"],
      default: "UNKNOWN",
      index: true,
    },
    budgetMin: { type: Number, default: null },
    budgetMax: { type: Number, default: null },
    requiredArea: { type: Number, default: null },
    areaUnit: { type: String, trim: true, default: null },
    requirementDescription: { type: String, trim: true },
    originalSourceUrl: { type: String, trim: true },
    sourceDomain: { type: String, trim: true },
    sourceTitle: { type: String, trim: true },
    evidenceExcerpt: { type: String, trim: true },
    publishedDate: { type: String, trim: true },
    classificationReason: { type: String, trim: true },
    verificationStatus: {
      type: String,
      enum: [
        "UNVERIFIED",
        "REVIEW_REQUIRED",
        "ADMIN_VERIFIED",
        "REJECTED",
        "EXPIRED",
      ],
      default: "UNVERIFIED",
      index: true,
    },
    verifiedAt: { type: Date, default: null },
    verifiedById: { type: String, default: null },
    verifiedByName: { type: String, trim: true },
    rejectionReason: { type: String, trim: true },
    // Keep Google Place ID, data_id, and CID strictly separate (never interchangeable)
    placeId: { type: String, trim: true },
    dataId: { type: String, trim: true },
    cid: { type: String, trim: true },
    googleMapsUrl: { type: String, trim: true },
    rating: { type: Number },
    reviewCount: { type: Number },
    searchKeyword: { type: String, required: true, trim: true, index: true },
    searchLocation: { type: String, required: true, trim: true, index: true },
    fetchedAt: { type: Date, required: true, default: Date.now, index: true },
    fetchedDayKey: { type: String, required: true, index: true },
    importStatus: {
      type: String,
      enum: [
        "PENDING",
        "ELIGIBLE",
        "IMPORTED",
        "DUPLICATE",
        "INVALID_PHONE",
        "MISSING_PHONE",
        "DNC_BLOCKED",
        "REVIEW_REQUIRED",
        "FAILED",
      ],
      required: true,
      default: "PENDING",
      index: true,
    },
    dedupeKey: { type: String, trim: true },
    duplicateReason: { type: String, trim: true },
    validationReason: { type: String, trim: true },
    matchedLeadId: { type: Schema.Types.ObjectId, ref: "Enquiry", default: null },
    matchedSource: { type: String, trim: true },
    crmLeadId: { type: Schema.Types.ObjectId, ref: "Enquiry", default: null, index: true },
    importedAt: { type: Date },
    inAutomationPool: { type: Boolean, default: false, index: true },
    addedToPoolAt: { type: Date, default: null },
    conversionStatus: {
      type: String,
      enum: ["UNCONVERTED", "CONVERTED"],
      default: "UNCONVERTED",
      index: true,
    },
    convertedEnquiryId: { type: Schema.Types.ObjectId, ref: "Enquiry", default: null, index: true },
    convertedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    convertedByName: { type: String, trim: true },
    convertedAt: { type: Date, default: null },
    legacyEnquiryId: { type: Schema.Types.ObjectId, ref: "Enquiry", default: null },
    importAttempts: { type: Number, default: 0, min: 0 },
    lastError: { type: String, trim: true },
    rawSummary: { type: Schema.Types.Mixed, required: false },
  },
  {
    timestamps: true,
  },
);

// Prevent duplicate Place IDs across runs/engines for primary (non-duplicate-row) prospects
automationProspectSchema.index(
  { provider: 1, placeId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      placeId: { $type: "string" },
      importStatus: { $in: ["PENDING", "ELIGIBLE", "IMPORTED"] },
    },
    name: "unique_active_automation_place_id",
  },
);

// Prevent duplicate normalized phones across concurrent runs/engines for active/imported prospects
automationProspectSchema.index(
  { dedupeKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      dedupeKey: { $type: "string" },
      importStatus: { $in: ["PENDING", "ELIGIBLE", "IMPORTED"] },
    },
    name: "unique_active_automation_dedupe_key",
  },
);

automationProspectSchema.index({ importStatus: 1, fetchedAt: -1 });
automationProspectSchema.index({ inAutomationPool: 1, conversionStatus: 1, fetchedAt: -1 });
automationProspectSchema.index({ searchLocation: 1, businessCategory: 1, fetchedAt: -1 });
automationProspectSchema.index({ normalizedCategory: 1, normalizedLocation: 1, fetchedAt: -1 });

export const AutomationProspect = model<IAutomationProspect>(
  "AutomationProspect",
  automationProspectSchema,
  "lead_automation_prospects",
);
