export type LeadAutomationProviderId = "serpapi";

export type LeadAutomationSearchEngineKey = "google_maps" | "google";

export type LeadAutomationSearchEngineLabel = "Google Maps" | "Google Search";

export type AutomationLeadType =
  | "BUYER_REQUIREMENT"
  | "EXPANSION_PROSPECT"
  | "RAW_BUSINESS_CONTACT";

export type AutomationSourceSubtype =
  | "DIRECT_BUYER"
  | "BROKER_CLIENT_REQUIREMENT"
  | "BUSINESS_EXPANSION"
  | "PROPERTY_ADVERTISEMENT"
  | "EXISTING_BUSINESS_LISTING"
  | "UNVERIFIED_REQUIREMENT";

export type AutomationPropertyType =
  | "COMMERCIAL"
  | "RESIDENTIAL"
  | "PLOT"
  | "STUDIO"
  | "OFFICE"
  | "SHOP"
  | "SHOWROOM"
  | "FOOD_COURT"
  | "OTHER"
  | "UNKNOWN";

export type AutomationRequirementType =
  | "BUY"
  | "RENT"
  | "LEASE"
  | "INVESTMENT"
  | "UNKNOWN";

export type AutomationVerificationStatus =
  | "UNVERIFIED"
  | "REVIEW_REQUIRED"
  | "ADMIN_VERIFIED"
  | "REJECTED"
  | "EXPIRED";

export type SearchDiscoveryMode = "ALL" | AutomationLeadType;

export type ProspectSortMode =
  | "MIXED"
  | "LATEST"
  | "OLDEST"
  | "CATEGORY"
  | "LOCATION";

export interface AutomationDisplaySettings {
  defaultSortMode: ProspectSortMode;
  preferredPerCategory: number;
  maxPerCategory: number;
}

export type AutomationConversionStatus = "UNCONVERTED" | "CONVERTED";

export type AutomationProspectStatus =
  | "PENDING"
  | "ELIGIBLE"
  | "IMPORTED"
  | "DUPLICATE"
  | "INVALID_PHONE"
  | "MISSING_PHONE"
  | "DNC_BLOCKED"
  | "REVIEW_REQUIRED"
  | "FAILED";

export type AutomationRunStatus =
  | "RUNNING"
  | "COMPLETED"
  | "COMPLETED_WITH_ERRORS"
  | "SKIPPED_QUOTA"
  | "SKIPPED_DISABLED"
  | "SKIPPED_LOCKED"
  | "FAILED"
  | "INTERRUPTED";

export interface AutomationLocationConfig {
  id: string;
  city: string;
  locality?: string;
  state?: string;
  marketRegion?: "Delhi" | "Noida" | "Other NCR";
  country: string;
  enabled: boolean;
}

export interface AutomationCategoryConfig {
  id: string;
  name: string;
  keyword: string;
  group?: string;
  enabled: boolean;
}

export interface NormalizedProviderProspect {
  provider: LeadAutomationProviderId;
  searchEngine: LeadAutomationSearchEngineKey;
  searchEngineLabel: LeadAutomationSearchEngineLabel;
  discoveryCategory?: AutomationLeadType;
  businessName: string;
  contactName?: string;
  originalPhone?: string;
  publicEnquiryContact?: string;
  email?: string;
  website?: string;
  businessAddress?: string;
  city?: string;
  state?: string;
  businessLocality?: string;
  businessCategory?: string;
  normalizedCategory?: string;
  normalizedLocation?: string;
  placeId?: string;
  dataId?: string;
  cid?: string;
  googleMapsUrl?: string;
  rating?: number;
  reviewCount?: number;
  // Phase 2 evidence & source fields
  originalSourceUrl?: string;
  sourceDomain?: string;
  sourceTitle?: string;
  evidenceExcerpt?: string;
  requirementDescription?: string;
  publishedDate?: string;
  searchKeyword: string;
  searchLocation: string;
  fetchedAt: Date;
  rawSummary?: Record<string, unknown>;
}

export interface ProviderFetchParams {
  keyword: string;
  location: string;
  city?: string;
  locality?: string;
  country: string;
  language: string;
  searchEngine: LeadAutomationSearchEngineKey;
  discoveryCategory?: AutomationLeadType;
  resultLimit?: number;
  timeoutMs?: number;
}

export interface ProviderFetchResult {
  provider: LeadAutomationProviderId;
  searchEngine: LeadAutomationSearchEngineKey;
  searchEngineLabel: LeadAutomationSearchEngineLabel;
  query: string;
  location: string;
  rawResultCount: number;
  prospects: NormalizedProviderProspect[];
  searchesConsumed: number;
  providerSearchId?: string;
  durationMs: number;
  emptyResult: boolean;
}

export interface ProviderAccountUsage {
  provider: LeadAutomationProviderId;
  connected: boolean;
  planName?: string;
  searchesPerMonth?: number;
  planSearchesLeft?: number;
  totalSearchesLeft?: number;
  hourlyLimit?: number;
  nextRenewalDate?: string;
  checkedAt: Date;
  error?: string;
}

export interface ProviderHealthCheckResult {
  provider: LeadAutomationProviderId;
  ok: boolean;
  configured: boolean;
  message: string;
  engines: {
    google_maps: "READY" | "UNCONFIGURED" | "ERROR";
    google: "READY" | "UNCONFIGURED" | "ERROR";
  };
  usage?: ProviderAccountUsage;
  checkedAt: Date;
}

export type LiveAutomationStatus =
  | "CONNECTED_RUNNING"
  | "FETCHING"
  | "PAUSED"
  | "DISCONNECTED"
  | "CREDITS_EXHAUSTED";

export type WorkerStatus = "ONLINE" | "OFFLINE" | "FETCHING" | "STOPPED";

export interface QuotaCheckSnapshot {
  allowed: boolean;
  reason?: string;
  hourlyUsed: number;
  dailyUsed: number;
  monthlyUsed: number;
  providerRemaining: number | null;
  searchesPerMonth: number | null;
  remainingSearches: number | null;
  usagePercent: number;
  creditsExhausted: boolean;
}

export interface LiveAutomationStatusSnapshot {
  liveStatus: LiveAutomationStatus;
  statusLabel: string;
  workerStatus: WorkerStatus;
  workerOwner?: string | null;
  workerHeartbeatAt: string | null;
  heartbeatIntervalSec?: number;
  heartbeatStaleThresholdSec?: number;
  isFetching: boolean;
  isRunning: boolean;
  isPaused: boolean;
  schedulerEnabled: boolean;
  autoImportEnabled: boolean;
  connected: boolean;
  connectionError: string | null;
  lastAttemptedFetchAt?: string | null;
  lastSuccessfulFetchAt: string | null;
  lastResultCount?: number | null;
  lastNewProspectsCount?: number | null;
  lastRecoveryAt?: string | null;
  lastSanitizedError?: string | null;
  consecutiveFailures?: number;
  nextScheduledFetchAt: string | null;
  currentSearchEngine: string | null;
  currentKeyword: string | null;
  currentLocation: string | null;
  lastSearchEngine?: string | null;
  lastSearchKeyword?: string | null;
  lastSearchLocation?: string | null;
  nextSearchEngine?: string | null;
  nextSearchKeyword?: string | null;
  nextSearchLocation?: string | null;
  remainingCredits: number | null;
  searchesPerMonth: number | null;
  planName: string | null;
  creditsExhausted: boolean;
  intervalHours: number;
  checkedAt: string;
}

export interface RunAutomationOptions {
  trigger: "MANUAL_PREVIEW" | "MANUAL_FETCH" | "SCHEDULER";
  provider?: LeadAutomationProviderId;
  searchEngine?: LeadAutomationSearchEngineKey;
  discoveryCategory?: AutomationLeadType;
  keyword?: string;
  location?: string;
  dryRun?: boolean;
  autoImport?: boolean;
  triggeredById?: string | null;
  triggeredByName?: string;
  allowWhenPaused?: boolean;
}
