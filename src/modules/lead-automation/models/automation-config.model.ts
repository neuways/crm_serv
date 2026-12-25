import { Schema, model, Document } from "mongoose";
import {
  AutomationCategoryConfig,
  AutomationLeadType,
  AutomationLocationConfig,
  AutomationPropertyType,
  LeadAutomationProviderId,
  LeadAutomationSearchEngineKey,
  ProspectSortMode,
  SearchDiscoveryMode,
} from "../types/lead-automation.types.js";
import {
  DEFAULT_AUTOMATION_CONFIG_KEY,
  DEFAULT_BUSINESS_CATEGORIES,
  DEFAULT_BUYER_REQUIREMENT_KEYWORDS,
  DEFAULT_DELHI_NCR_LOCATIONS,
  DEFAULT_EXPANSION_KEYWORDS,
  DEFAULT_INTERVAL_HOURS,
  DEFAULT_MAX_SEARCHES_PER_RUN,
  DEFAULT_MIXED_MAX_PER_CATEGORY,
  DEFAULT_MIXED_PREFERRED_PER_CATEGORY,
  DEFAULT_PROPERTY_FILTER_OPTIONS,
  DEFAULT_PROVIDER_ID,
  DEFAULT_TIMEZONE,
} from "../config/lead-automation.defaults.js";

export interface IAutomationConfig extends Document {
  configKey: string;
  provider: LeadAutomationProviderId;
  activeSearchEngine: "AUTO_ROTATE" | LeadAutomationSearchEngineKey;
  searchMode: SearchDiscoveryMode;
  propertyFilters: AutomationPropertyType[];
  buyerRequirementKeywords: string[];
  expansionKeywords: string[];
  rawBusinessKeywords: string[];
  autoImportByCategory: Record<AutomationLeadType, boolean>;
  locations: AutomationLocationConfig[];
  categories: AutomationCategoryConfig[];
  customKeywords: string[];
  maxSearchesPerRun: number;
  multiSearchApproved: boolean;
  processBacklogPoolOnRun: boolean;
  intervalHours: number;
  timezone: string;
  autoImportEnabled: boolean;
  dryRunMode: boolean;
  schedulerEnabled: boolean;
  isPaused: boolean;
  creditsExhausted: boolean;
  lastConnectionError?: string | null;
  workerOwner?: string | null;
  workerHeartbeatAt?: Date | null;
  currentSearchEngine?: string | null;
  currentKeyword?: string | null;
  currentLocation?: string | null;
  lastSearchEngine?: string | null;
  lastSearchKeyword?: string | null;
  lastSearchLocation?: string | null;
  displaySettings?: {
    defaultSortMode?: ProspectSortMode;
    preferredPerCategory?: number;
    maxPerCategory?: number;
  };
  rotation: {
    locationIndex: number;
    categoryIndex: number;
    engineIndex: number;
    lastCombinationKey?: string;
    lastRotatedAt?: Date;
    shuffleBag?: string[];
    shuffleCursor?: number;
    recentKeys?: string[];
    bagCycle?: number;
  };
  providerUsageCache?: {
    planName?: string;
    searchesPerMonth?: number;
    planSearchesLeft?: number;
    totalSearchesLeft?: number;
    hourlyLimit?: number;
    nextRenewalDate?: string;
    connected?: boolean;
    checkedAt?: Date;
  };
  lastRunAt?: Date;
  lastAttemptedRunAt?: Date | null;
  lastSuccessfulRunAt?: Date;
  lastResultCount?: number | null;
  lastNewProspectsCount?: number | null;
  lastSanitizedError?: string | null;
  consecutiveFailures?: number;
  lastRecoveryAt?: Date | null;
  lastSlotKey?: string;
  nextScheduledRunAt?: Date;
  lockOwner?: string | null;
  lockUntil?: Date | null;
  workerStatus?: string;
  updatedById?: string | null;
  updatedByName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const locationSubSchema = new Schema<AutomationLocationConfig>(
  {
    id: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
    locality: { type: String, trim: true },
    state: { type: String, trim: true },
    marketRegion: { type: String, enum: ["Delhi", "Noida", "Other NCR"], required: false },
    country: { type: String, default: "India", trim: true },
    enabled: { type: Boolean, default: true },
  },
  { _id: false },
);

const categorySubSchema = new Schema<AutomationCategoryConfig>(
  {
    id: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    keyword: { type: String, required: true, trim: true },
    group: { type: String, trim: true },
    enabled: { type: Boolean, default: false },
  },
  { _id: false },
);

const automationConfigSchema = new Schema<IAutomationConfig>(
  {
    configKey: {
      type: String,
      required: true,
      unique: true,
      default: DEFAULT_AUTOMATION_CONFIG_KEY,
      trim: true,
    },
    provider: {
      type: String,
      enum: ["serpapi"],
      default: DEFAULT_PROVIDER_ID,
    },
    activeSearchEngine: {
      type: String,
      enum: ["AUTO_ROTATE", "google_maps", "google"],
      default: "AUTO_ROTATE",
    },
    searchMode: {
      type: String,
      enum: ["ALL", "BUYER_REQUIREMENT", "EXPANSION_PROSPECT", "RAW_BUSINESS_CONTACT"],
      default: "ALL",
    },
    propertyFilters: {
      type: [String],
      default: () => [...DEFAULT_PROPERTY_FILTER_OPTIONS],
    },
    buyerRequirementKeywords: {
      type: [String],
      default: () => [...DEFAULT_BUYER_REQUIREMENT_KEYWORDS],
    },
    expansionKeywords: {
      type: [String],
      default: () => [...DEFAULT_EXPANSION_KEYWORDS],
    },
    rawBusinessKeywords: {
      type: [String],
      default: [],
    },
    autoImportByCategory: {
      type: new Schema(
        {
          BUYER_REQUIREMENT: { type: Boolean, default: false },
          EXPANSION_PROSPECT: { type: Boolean, default: false },
          RAW_BUSINESS_CONTACT: { type: Boolean, default: false },
        },
        { _id: false },
      ),
      default: () => ({
        BUYER_REQUIREMENT: false,
        EXPANSION_PROSPECT: false,
        RAW_BUSINESS_CONTACT: false,
      }),
    },
    locations: {
      type: [locationSubSchema],
      default: () => DEFAULT_DELHI_NCR_LOCATIONS.map((l) => ({ ...l })),
    },
    categories: {
      type: [categorySubSchema],
      default: () => DEFAULT_BUSINESS_CATEGORIES.map((c) => ({ ...c })),
    },
    customKeywords: {
      type: [String],
      default: [],
    },
    maxSearchesPerRun: {
      type: Number,
      default: DEFAULT_MAX_SEARCHES_PER_RUN,
      min: 1,
      max: 5,
    },
    multiSearchApproved: {
      type: Boolean,
      default: false,
    },
    processBacklogPoolOnRun: {
      type: Boolean,
      default: true,
    },
    intervalHours: {
      type: Number,
      default: DEFAULT_INTERVAL_HOURS,
      min: 1,
      max: 24,
    },
    timezone: {
      type: String,
      default: DEFAULT_TIMEZONE,
      trim: true,
    },
    autoImportEnabled: {
      type: Boolean,
      default: false,
    },
    dryRunMode: {
      type: Boolean,
      default: true,
    },
    schedulerEnabled: {
      type: Boolean,
      default: false,
    },
    isPaused: {
      type: Boolean,
      default: true,
    },
    creditsExhausted: {
      type: Boolean,
      default: false,
    },
    lastConnectionError: {
      type: String,
      default: null,
    },
    workerOwner: {
      type: String,
      default: null,
    },
    workerStatus: {
      type: String,
      default: "STOPPED",
    },
    workerHeartbeatAt: {
      type: Date,
      default: null,
    },
    currentSearchEngine: {
      type: String,
      default: null,
    },
    currentKeyword: {
      type: String,
      default: null,
    },
    currentLocation: {
      type: String,
      default: null,
    },
    lastSearchEngine: {
      type: String,
      default: null,
    },
    lastSearchKeyword: {
      type: String,
      default: null,
    },
    lastSearchLocation: {
      type: String,
      default: null,
    },
    displaySettings: {
      type: new Schema(
        {
          defaultSortMode: {
            type: String,
            enum: ["MIXED", "LATEST", "OLDEST", "CATEGORY", "LOCATION"],
            default: "MIXED",
          },
          preferredPerCategory: {
            type: Number,
            default: DEFAULT_MIXED_PREFERRED_PER_CATEGORY,
            min: 1,
            max: 10,
          },
          maxPerCategory: {
            type: Number,
            default: DEFAULT_MIXED_MAX_PER_CATEGORY,
            min: 1,
            max: 15,
          },
        },
        { _id: false },
      ),
      default: () => ({
        defaultSortMode: "MIXED",
        preferredPerCategory: DEFAULT_MIXED_PREFERRED_PER_CATEGORY,
        maxPerCategory: DEFAULT_MIXED_MAX_PER_CATEGORY,
      }),
    },
    rotation: {
      type: new Schema(
        {
          locationIndex: { type: Number, default: 0, min: 0 },
          categoryIndex: { type: Number, default: 0, min: 0 },
          engineIndex: { type: Number, default: 0, min: 0 },
          lastCombinationKey: { type: String, trim: true },
          lastRotatedAt: { type: Date },
          shuffleBag: { type: [String], default: [] },
          shuffleCursor: { type: Number, default: 0, min: 0 },
          recentKeys: { type: [String], default: [] },
          bagCycle: { type: Number, default: 0, min: 0 },
        },
        { _id: false },
      ),
      default: () => ({ locationIndex: 0, categoryIndex: 0, engineIndex: 0, shuffleBag: [], shuffleCursor: 0, recentKeys: [], bagCycle: 0 }),
    },
    providerUsageCache: {
      type: new Schema(
        {
          planName: { type: String, trim: true },
          searchesPerMonth: { type: Number },
          planSearchesLeft: { type: Number },
          totalSearchesLeft: { type: Number },
          hourlyLimit: { type: Number },
          nextRenewalDate: { type: String, trim: true },
          connected: { type: Boolean },
          checkedAt: { type: Date },
        },
        { _id: false },
      ),
      required: false,
    },
    lastRunAt: { type: Date },
    lastAttemptedRunAt: { type: Date, default: null },
    lastSuccessfulRunAt: { type: Date },
    lastResultCount: { type: Number, default: null },
    lastNewProspectsCount: { type: Number, default: null },
    lastSanitizedError: { type: String, default: null },
    consecutiveFailures: { type: Number, default: 0, min: 0 },
    lastRecoveryAt: { type: Date, default: null },
    lastSlotKey: { type: String, trim: true },
    nextScheduledRunAt: { type: Date },
    lockOwner: { type: String, default: null },
    lockUntil: { type: Date, default: null },
    updatedById: { type: String, default: null },
    updatedByName: { type: String, trim: true },
  },
  {
    timestamps: true,
  },
);

export const AutomationConfig = model<IAutomationConfig>(
  "AutomationConfig",
  automationConfigSchema,
  "lead_automation_configs",
);
