import { Schema, model, Document } from "mongoose";
import {
  AutomationLeadType,
  AutomationRunStatus,
  LeadAutomationProviderId,
  LeadAutomationSearchEngineKey,
  LeadAutomationSearchEngineLabel,
} from "../types/lead-automation.types.js";

export interface CategoryCoverageRunEntry {
  category: string;
  label: string;
  fetched: number;
  eligible: number;
  imported: number;
}

export interface IAutomationRun extends Document {
  runId: string;
  trigger: "MANUAL_PREVIEW" | "MANUAL_FETCH" | "SCHEDULER";
  leadType?: AutomationLeadType;
  provider: LeadAutomationProviderId;
  searchEngine: LeadAutomationSearchEngineKey;
  searchEngineLabel: LeadAutomationSearchEngineLabel;
  searchKeyword: string;
  searchQuery: string;
  searchLocation: string;
  dryRun: boolean;
  autoImport: boolean;
  status: AutomationRunStatus;
  searchesConsumed: number;
  providerSearchId?: string;
  totalResults: number;
  eligibleCount: number;
  importedCount: number;
  duplicateCount: number;
  skippedCount: number;
  invalidPhoneCount: number;
  missingPhoneCount: number;
  dncBlockedCount: number;
  reviewRequiredCount: number;
  failedCount: number;
  newlyFetchedCount?: number;
  poolPreviouslyFetchedEligibleCount?: number;
  eligiblePoolAvailableCount?: number;
  newlyFetchedImportedCount?: number;
  poolBacklogImportedCount?: number;
  pendingReviewCount?: number;
  categoriesCoveredCount?: number;
  categoriesCovered?: CategoryCoverageRunEntry[];
  locationsCoveredCount?: number;
  locationsCovered?: string[];
  limitedCategoryDiversity?: boolean;
  diversityNote?: string;
  durationMs: number;
  dayKey: string;
  hourKey: string;
  monthKey: string;
  slotKey?: string;
  startedAt: Date;
  finishedAt?: Date;
  errorMessage?: string;
  triggeredById?: string | null;
  triggeredByName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const automationRunSchema = new Schema<IAutomationRun>(
  {
    runId: { type: String, required: true, unique: true, trim: true },
    trigger: {
      type: String,
      enum: ["MANUAL_PREVIEW", "MANUAL_FETCH", "SCHEDULER"],
      required: true,
    },
    leadType: {
      type: String,
      enum: ["BUYER_REQUIREMENT", "EXPANSION_PROSPECT", "RAW_BUSINESS_CONTACT"],
      default: "RAW_BUSINESS_CONTACT",
      index: true,
    },
    provider: {
      type: String,
      enum: ["serpapi"],
      required: true,
      default: "serpapi",
    },
    searchEngine: {
      type: String,
      enum: ["google_maps", "google"],
      required: true,
    },
    searchEngineLabel: {
      type: String,
      enum: ["Google Maps", "Google Search"],
      required: true,
    },
    searchKeyword: { type: String, required: true, trim: true },
    searchQuery: { type: String, required: true, trim: true },
    searchLocation: { type: String, required: true, trim: true },
    dryRun: { type: Boolean, default: true },
    autoImport: { type: Boolean, default: false },
    status: {
      type: String,
      enum: [
        "RUNNING",
        "COMPLETED",
        "COMPLETED_WITH_ERRORS",
        "SKIPPED_QUOTA",
        "SKIPPED_DISABLED",
        "SKIPPED_LOCKED",
        "FAILED",
        "INTERRUPTED",
      ],
      required: true,
      default: "RUNNING",
      index: true,
    },
    searchesConsumed: { type: Number, default: 0, min: 0 },
    providerSearchId: { type: String, trim: true },
    totalResults: { type: Number, default: 0, min: 0 },
    eligibleCount: { type: Number, default: 0, min: 0 },
    importedCount: { type: Number, default: 0, min: 0 },
    duplicateCount: { type: Number, default: 0, min: 0 },
    skippedCount: { type: Number, default: 0, min: 0 },
    invalidPhoneCount: { type: Number, default: 0, min: 0 },
    missingPhoneCount: { type: Number, default: 0, min: 0 },
    dncBlockedCount: { type: Number, default: 0, min: 0 },
    reviewRequiredCount: { type: Number, default: 0, min: 0 },
    failedCount: { type: Number, default: 0, min: 0 },
    newlyFetchedCount: { type: Number, default: 0, min: 0 },
    poolPreviouslyFetchedEligibleCount: { type: Number, default: 0, min: 0 },
    eligiblePoolAvailableCount: { type: Number, default: 0, min: 0 },
    newlyFetchedImportedCount: { type: Number, default: 0, min: 0 },
    poolBacklogImportedCount: { type: Number, default: 0, min: 0 },
    pendingReviewCount: { type: Number, default: 0, min: 0 },
    categoriesCoveredCount: { type: Number, default: 0, min: 0 },
    categoriesCovered: {
      type: [
        {
          category: { type: String, required: true, trim: true },
          label: { type: String, required: true, trim: true },
          fetched: { type: Number, default: 0, min: 0 },
          eligible: { type: Number, default: 0, min: 0 },
          imported: { type: Number, default: 0, min: 0 },
        },
      ],
      default: [],
    },
    locationsCoveredCount: { type: Number, default: 0, min: 0 },
    locationsCovered: { type: [String], default: [] },
    limitedCategoryDiversity: { type: Boolean, default: false },
    diversityNote: { type: String, trim: true },
    durationMs: { type: Number, default: 0, min: 0 },
    dayKey: { type: String, required: true, index: true },
    hourKey: { type: String, required: true, index: true },
    monthKey: { type: String, required: true, index: true },
    slotKey: { type: String, trim: true, index: true },
    startedAt: { type: Date, required: true, default: Date.now },
    finishedAt: { type: Date },
    errorMessage: { type: String, trim: true },
    triggeredById: { type: String, default: null },
    triggeredByName: { type: String, trim: true },
  },
  {
    timestamps: true,
  },
);

automationRunSchema.index({ createdAt: -1 });
automationRunSchema.index({ provider: 1, monthKey: 1, searchesConsumed: 1 });
automationRunSchema.index({ provider: 1, dayKey: 1, searchesConsumed: 1 });
automationRunSchema.index({ provider: 1, hourKey: 1, searchesConsumed: 1 });
automationRunSchema.index({ status: 1, startedAt: 1 });

export const AutomationRun = model<IAutomationRun>(
  "AutomationRun",
  automationRunSchema,
  "lead_automation_runs",
);
