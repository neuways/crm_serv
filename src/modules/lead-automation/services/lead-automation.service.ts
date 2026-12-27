import crypto from "node:crypto";
import { Types } from "mongoose";
import * as xlsx from "xlsx";
import { env } from "../../../config/env.js";
import { Enquiry, SERPAPI_LEAD_SOURCE } from "../../../models/enquiry.model.js";
import { sanitizeErrorMessage } from "../../../config/db.js";
import {
  DEFAULT_AUTOMATION_CONFIG_KEY,
  DEFAULT_BUSINESS_CATEGORIES,
  DEFAULT_BUYER_REQUIREMENT_KEYWORDS,
  DEFAULT_CATEGORY_MARKET_PAIRS,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_DELHI_NCR_LOCATIONS,
  DEFAULT_EXPANSION_KEYWORDS,
  DEFAULT_IMPORT_MAX_PER_CATEGORY,
  DEFAULT_IMPORT_MIN_PER_CATEGORY,
  DEFAULT_INTERVAL_HOURS,
  DEFAULT_LANGUAGE,
  DEFAULT_LOCK_LEASE_MS,
  DEFAULT_MAX_SEARCHES_PER_RUN,
  DEFAULT_MIXED_MAX_PER_CATEGORY,
  DEFAULT_MIXED_PREFERRED_PER_CATEGORY,
  DEFAULT_PROPERTY_FILTER_OPTIONS,
  DEFAULT_PROVIDER_ID,
  DEFAULT_SCHEDULE_SLOTS,
  DEFAULT_STALE_RUN_TIMEOUT_MS,
  DEFAULT_TARGET_COUNTRY,
  DEFAULT_TIMEZONE,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_STALE_THRESHOLD_MS,
  RAW_BUSINESS_UNVERIFIED_LABEL,
  SEARCH_ENGINE_LABELS,
  getIstBuckets,
} from "../config/lead-automation.defaults.js";
import {
  AutomationConfig,
  IAutomationConfig,
} from "../models/automation-config.model.js";
import { AutomationRun, CategoryCoverageRunEntry } from "../models/automation-run.model.js";
import { AutomationProspect } from "../models/automation-prospect.model.js";
import {
  AutomationCategoryConfig,
  AutomationLeadType,
  AutomationLocationConfig,
  AutomationPropertyType,
  AutomationProspectStatus,
  AutomationVerificationStatus,
  LeadAutomationProviderId,
  LeadAutomationSearchEngineKey,
  LiveAutomationStatus,
  LiveAutomationStatusSnapshot,
  ProspectSortMode,
  RunAutomationOptions,
  SearchDiscoveryMode,
  WorkerStatus,
} from "../types/lead-automation.types.js";
import { formatAutomationLocationLabel } from "../config/lead-automation.defaults.js";
import { redactSecret, SerpApiProviderError } from "../providers/serpapi.provider.js";
import { leadFetchService } from "./lead-fetch.service.js";
import { leadValidationService } from "./lead-validation.service.js";
import { leadDeduplicationService } from "./lead-deduplication.service.js";
import { leadUsageService } from "./lead-usage.service.js";
import { leadImportService } from "./lead-import.service.js";
import { leadClassificationService } from "./lead-classification.service.js";
import {
  NORMALIZED_CATEGORY_LABELS,
  NormalizedCategoryGroup,
  getNormalizedCategoryLabel,
  normalizeBusinessCategory,
  resolveBusinessLocationDetails,
} from "./lead-normalization.service.js";
import {
  PoolProspectCandidate,
  leadDistributionService,
  seededShuffle,
} from "./lead-distribution.service.js";

const WORKER_HEARTBEAT_STALE_MS = HEARTBEAT_STALE_THRESHOLD_MS; // 120 seconds (4x 30s heartbeat)

export interface RotationCoverageSnapshot {
  categoryCounts: Record<string, number>;
  eligibleCategoryCounts?: Record<string, number>;
  importedCategoryCounts?: Record<string, number>;
  locationCounts: Record<string, number>;
  categoryLastSearchedAt: Record<string, number>;
  locationLastSearchedAt: Record<string, number>;
}

export interface BacklogAutoImportProgress {
  jobId: string | null;
  inProgress: boolean;
  status: "IDLE" | "RUNNING" | "COMPLETED" | "STOPPED";
  totalEligible: number;
  processed: number;
  imported: number;
  duplicates: number;
  dncBlocked: number;
  reviewRequired: number;
  failed: number;
  skipped: number;
  startedAt: string | null;
  finishedAt: string | null;
  message: string | null;
}

const EMPTY_COVERAGE: RotationCoverageSnapshot = {
  categoryCounts: {},
  eligibleCategoryCounts: {},
  importedCategoryCounts: {},
  locationCounts: {},
  categoryLastSearchedAt: {},
  locationLastSearchedAt: {},
};

function parseCombinationKey(key: string): {
  searchEngine: LeadAutomationSearchEngineKey;
  keyword: string;
  location: string;
} | null {
  const parts = key.split("|");
  if (parts.length < 3) return null;
  const eng = parts[0] === "google" ? "google" : "google_maps";
  const keyword = parts[1].trim();
  const location = parts.slice(2).join("|").trim();
  if (!keyword || !location) return null;
  return { searchEngine: eng, keyword, location };
}

function makeCombinationKey(
  searchEngine: LeadAutomationSearchEngineKey,
  keyword: string,
  location: string,
): string {
  return `${searchEngine}|${keyword.trim().toLowerCase()}|${location.trim().toLowerCase()}`;
}

function generateRunId(): string {
  return `run_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

export function computeNextScheduledRun(
  intervalHours: number = DEFAULT_INTERVAL_HOURS,
  now: Date = new Date(),
): Date {
  const safeHours = Math.max(1, Math.min(24, intervalHours));
  const ms = safeHours * 60 * 60_000;
  const istOffsetMs = 5.5 * 60 * 60_000;
  const istMs = now.getTime() + istOffsetMs;
  const nextIstMs = Math.ceil((istMs + 1000) / ms) * ms;
  return new Date(nextIstMs - istOffsetMs);
}

export interface SelectedRotationTarget {
  searchEngine: LeadAutomationSearchEngineKey;
  keyword: string;
  normalizedCategory?: NormalizedCategoryGroup;
  location: string;
  city: string;
  locality?: string;
  nextRotation: {
    locationIndex: number;
    categoryIndex: number;
    engineIndex: number;
    lastCombinationKey: string;
    lastRotatedAt: Date;
    shuffleBag?: string[];
    shuffleCursor?: number;
    recentKeys?: string[];
    bagCycle?: number;
  };
}

export class LeadAutomationService {
  /**
   * Loads or atomically initializes the singleton config document.
   * Never exposes SERPAPI_API_KEY and enforces zero custom search caps.
   */
  async getOrCreateConfig(): Promise<IAutomationConfig> {
    let config = await AutomationConfig.findOne({
      configKey: DEFAULT_AUTOMATION_CONFIG_KEY,
    });
    if (config) return config;

    try {
      config = await AutomationConfig.create({
        configKey: DEFAULT_AUTOMATION_CONFIG_KEY,
        provider: DEFAULT_PROVIDER_ID,
        activeSearchEngine: "AUTO_ROTATE",
        locations: DEFAULT_DELHI_NCR_LOCATIONS.map((l) => ({ ...l })),
        categories: DEFAULT_BUSINESS_CATEGORIES.map((c) => ({ ...c })),
        customKeywords: [],
        maxSearchesPerRun: env.SERPAPI_MAX_SEARCHES_PER_RUN ?? DEFAULT_MAX_SEARCHES_PER_RUN,
        multiSearchApproved: false,
        processBacklogPoolOnRun: true,
        intervalHours: env.LEAD_AUTOMATION_INTERVAL_HOURS ?? DEFAULT_INTERVAL_HOURS,
        timezone: env.LEAD_AUTOMATION_TIMEZONE || DEFAULT_TIMEZONE,
        autoImportEnabled: false,
        dryRunMode: true,
        schedulerEnabled: false,
        isPaused: true,
        creditsExhausted: false,
        lastConnectionError: null,
        workerOwner: null,
        workerHeartbeatAt: null,
        rotation: { locationIndex: 0, categoryIndex: 0, engineIndex: 0 },
        nextScheduledRunAt: computeNextScheduledRun(
          env.LEAD_AUTOMATION_INTERVAL_HOURS ?? DEFAULT_INTERVAL_HOURS,
        ),
      });
      return config;
    } catch {
      const retry = await AutomationConfig.findOne({
        configKey: DEFAULT_AUTOMATION_CONFIG_KEY,
      });
      if (retry) return retry;
      throw new Error("Failed to initialize Lead Automation configuration.");
    }
  }

  /**
   * Computes authoritative live status without consuming any SerpApi search credits.
   */
  buildLiveStatusSnapshot(
    config: IAutomationConfig,
    opts?: { workerActiveInProcess?: boolean },
  ): LiveAutomationStatusSnapshot {
    const now = Date.now();
    const isFetching = Boolean(
      config.lockUntil && new Date(config.lockUntil).getTime() > now,
    );
    const heartbeatMs = config.workerHeartbeatAt
      ? new Date(config.workerHeartbeatAt).getTime()
      : 0;
    const heartbeatFresh =
      heartbeatMs > 0 && now - heartbeatMs <= WORKER_HEARTBEAT_STALE_MS;
    const workerOnline = Boolean(opts?.workerActiveInProcess || heartbeatFresh);

    const remainingCredits =
      typeof config.providerUsageCache?.totalSearchesLeft === "number"
        ? Math.max(0, config.providerUsageCache.totalSearchesLeft)
        : null;
    const searchesPerMonth =
      typeof config.providerUsageCache?.searchesPerMonth === "number"
        ? Math.max(0, config.providerUsageCache.searchesPerMonth)
        : null;
    const creditsExhausted =
      Boolean(config.creditsExhausted) ||
      (remainingCredits !== null && remainingCredits <= 0);

    const apiKeyConfigured = Boolean(env.SERPAPI_API_KEY);
    const providerConnected =
      apiKeyConfigured &&
      config.providerUsageCache?.connected !== false &&
      !config.lastConnectionError;

    let liveStatus: LiveAutomationStatus;
    let statusLabel: string;
    let workerStatus: WorkerStatus;

    if (isFetching) {
      liveStatus = "FETCHING";
      statusLabel = "Fetching Leads...";
      workerStatus = "FETCHING";
    } else if (creditsExhausted) {
      liveStatus = "CREDITS_EXHAUSTED";
      statusLabel = "Credits Exhausted";
      workerStatus = workerOnline ? "ONLINE" : "STOPPED";
    } else if (!apiKeyConfigured) {
      liveStatus = "DISCONNECTED";
      statusLabel = "Disconnected · API Key Missing";
      workerStatus = "OFFLINE";
    } else if (config.lastConnectionError || config.providerUsageCache?.connected === false) {
      liveStatus = "DISCONNECTED";
      statusLabel = "Disconnected";
      workerStatus = workerOnline ? "ONLINE" : "OFFLINE";
    } else if (!config.schedulerEnabled || config.isPaused) {
      liveStatus = "PAUSED";
      statusLabel = "Paused";
      workerStatus = workerOnline ? "ONLINE" : "STOPPED";
    } else if (!workerOnline) {
      liveStatus = "DISCONNECTED";
      statusLabel = "Disconnected · Worker Offline";
      workerStatus = "OFFLINE";
    } else {
      liveStatus = "CONNECTED_RUNNING";
      statusLabel = "Connected · Automation Running";
      workerStatus = "ONLINE";
    }

    // Derive active vs last vs upcoming search cleanly (never conflate last search with next search)
    const lastSearchEngine =
      config.lastSearchEngine || (!isFetching ? config.currentSearchEngine : null) || null;
    const lastSearchKeyword =
      config.lastSearchKeyword || (!isFetching ? config.currentKeyword : null) || null;
    const lastSearchLocation =
      config.lastSearchLocation || (!isFetching ? config.currentLocation : null) || null;

    let nextSearchEngine: string | null = null;
    let nextSearchKeyword: string | null = null;
    let nextSearchLocation: string | null = null;
    try {
      const preview = this.selectNextRotationTarget(config);
      nextSearchEngine = SEARCH_ENGINE_LABELS[preview.searchEngine];
      nextSearchKeyword = preview.keyword;
      nextSearchLocation = preview.location;
    } catch {
      // Keep nulls if no locations/categories enabled
    }

    const currentSearchEngine = isFetching
      ? config.currentSearchEngine || nextSearchEngine
      : nextSearchEngine;
    const currentKeyword = isFetching
      ? config.currentKeyword || nextSearchKeyword
      : nextSearchKeyword;
    const currentLocation = isFetching
      ? config.currentLocation || nextSearchLocation
      : nextSearchLocation;

    return {
      liveStatus,
      statusLabel,
      workerStatus,
      workerOwner: config.workerOwner || null,
      workerHeartbeatAt: config.workerHeartbeatAt
        ? new Date(config.workerHeartbeatAt).toISOString()
        : null,
      heartbeatIntervalSec: Math.round(HEARTBEAT_INTERVAL_MS / 1000),
      heartbeatStaleThresholdSec: Math.round(HEARTBEAT_STALE_THRESHOLD_MS / 1000),
      isFetching,
      isRunning: liveStatus === "CONNECTED_RUNNING" || liveStatus === "FETCHING",
      isPaused: Boolean(config.isPaused || !config.schedulerEnabled),
      schedulerEnabled: Boolean(config.schedulerEnabled),
      autoImportEnabled: Boolean(config.autoImportEnabled),
      connected: providerConnected && workerOnline && !creditsExhausted,
      connectionError: !apiKeyConfigured
        ? "SERPAPI_API_KEY is not configured in server environment."
        : config.lastConnectionError ||
          (!workerOnline && config.schedulerEnabled && !config.isPaused
            ? "Background automation worker heartbeat is stale or offline."
            : null),
      lastAttemptedFetchAt: config.lastAttemptedRunAt
        ? new Date(config.lastAttemptedRunAt).toISOString()
        : null,
      lastSuccessfulFetchAt: config.lastSuccessfulRunAt
        ? new Date(config.lastSuccessfulRunAt).toISOString()
        : null,
      lastResultCount:
        typeof config.lastResultCount === "number" ? config.lastResultCount : null,
      lastNewProspectsCount:
        typeof config.lastNewProspectsCount === "number"
          ? config.lastNewProspectsCount
          : null,
      lastRecoveryAt: config.lastRecoveryAt
        ? new Date(config.lastRecoveryAt).toISOString()
        : null,
      lastSanitizedError: config.lastSanitizedError || null,
      consecutiveFailures: config.consecutiveFailures || 0,
      nextScheduledFetchAt:
        !config.isPaused && config.schedulerEnabled && config.nextScheduledRunAt
          ? new Date(config.nextScheduledRunAt).toISOString()
          : null,
      currentSearchEngine,
      currentKeyword,
      currentLocation,
      lastSearchEngine,
      lastSearchKeyword,
      lastSearchLocation,
      nextSearchEngine,
      nextSearchKeyword,
      nextSearchLocation,
      remainingCredits,
      searchesPerMonth,
      planName: config.providerUsageCache?.planName || null,
      creditsExhausted,
      intervalHours: config.intervalHours || DEFAULT_INTERVAL_HOURS,
      checkedAt: new Date().toISOString(),
    };
  }

  async getLiveStatus(opts?: { workerActiveInProcess?: boolean }): Promise<LiveAutomationStatusSnapshot> {
    const config = await this.getOrCreateConfig();
    return {
      ...this.buildLiveStatusSnapshot(config, opts),
      autoImportProgress: this.getBacklogAutoImportProgress(),
    } as LiveAutomationStatusSnapshot;
  }

  private backlogImportPromise: Promise<void> | null = null;
  private backlogAutoImportCancelRequested = false;
  private backlogAutoImportProgress: BacklogAutoImportProgress = {
    jobId: null,
    inProgress: false,
    status: "IDLE",
    totalEligible: 0,
    processed: 0,
    imported: 0,
    duplicates: 0,
    dncBlocked: 0,
    reviewRequired: 0,
    failed: 0,
    skipped: 0,
    startedAt: null,
    finishedAt: null,
    message: null,
  };

  getBacklogAutoImportProgress(): BacklogAutoImportProgress {
    return { ...this.backlogAutoImportProgress };
  }

  async waitForBacklogImportIdle(): Promise<void> {
    if (this.backlogImportPromise) {
      await this.backlogImportPromise;
    }
  }

  serializeConfig(config: IAutomationConfig) {
    return {
      provider: config.provider,
      activeSearchEngine: config.activeSearchEngine,
      searchMode: config.searchMode || "ALL",
      propertyFilters: config.propertyFilters?.length
        ? config.propertyFilters
        : [...DEFAULT_PROPERTY_FILTER_OPTIONS],
      buyerRequirementKeywords: Array.isArray(config.buyerRequirementKeywords)
        ? config.buyerRequirementKeywords.length > 0
          ? config.buyerRequirementKeywords
          : [...DEFAULT_BUYER_REQUIREMENT_KEYWORDS]
        : [...DEFAULT_BUYER_REQUIREMENT_KEYWORDS],
      expansionKeywords: Array.isArray(config.expansionKeywords)
        ? config.expansionKeywords.length > 0
          ? config.expansionKeywords
          : [...DEFAULT_EXPANSION_KEYWORDS]
        : [...DEFAULT_EXPANSION_KEYWORDS],
      rawBusinessKeywords: config.rawBusinessKeywords || [],
      autoImportByCategory: {
        BUYER_REQUIREMENT: Boolean(config.autoImportByCategory?.BUYER_REQUIREMENT),
        EXPANSION_PROSPECT: Boolean(config.autoImportByCategory?.EXPANSION_PROSPECT),
        RAW_BUSINESS_CONTACT: Boolean(config.autoImportByCategory?.RAW_BUSINESS_CONTACT),
      },
      locations: (config.locations || []).map((l) => ({
        ...l,
        locality:
          l.locality && l.locality.trim().toLowerCase() !== (l.city || "").trim().toLowerCase()
            ? l.locality.trim()
            : undefined,
      })),
      categories: config.categories || [],
      customKeywords: config.customKeywords || [],
      maxSearchesPerRun: config.multiSearchApproved ? Math.max(1, config.maxSearchesPerRun || 1) : 1,
      multiSearchApproved: Boolean(config.multiSearchApproved),
      processBacklogPoolOnRun: config.processBacklogPoolOnRun !== false,
      intervalHours: config.intervalHours,
      timezone: config.timezone,
      autoImportEnabled: config.autoImportEnabled,
      dryRunMode: config.dryRunMode,
      schedulerEnabled: config.schedulerEnabled,
      isPaused: config.isPaused,
      creditsExhausted: Boolean(config.creditsExhausted),
      lastConnectionError: config.lastConnectionError || null,
      workerHeartbeatAt: config.workerHeartbeatAt || null,
      currentSearchEngine: config.currentSearchEngine || null,
      currentKeyword: config.currentKeyword || null,
      currentLocation: config.currentLocation || null,
      lastSearchEngine: config.lastSearchEngine || null,
      lastSearchKeyword: config.lastSearchKeyword || null,
      lastSearchLocation: config.lastSearchLocation || null,
      displaySettings: {
        defaultSortMode: config.displaySettings?.defaultSortMode || "MIXED",
        preferredPerCategory:
          config.displaySettings?.preferredPerCategory || DEFAULT_MIXED_PREFERRED_PER_CATEGORY,
        maxPerCategory:
          config.displaySettings?.maxPerCategory || DEFAULT_MIXED_MAX_PER_CATEGORY,
      },
      rotation: config.rotation,
      providerUsageCache: config.providerUsageCache || null,
      lastRunAt: config.lastRunAt || null,
      lastSuccessfulRunAt: config.lastSuccessfulRunAt || null,
      nextScheduledRunAt: config.nextScheduledRunAt || null,
      isLocked: Boolean(config.lockUntil && config.lockUntil.getTime() > Date.now()),
      envFlags: {
        featureEnabled: env.LEAD_AUTOMATION_ENABLED,
        dryRunDefault: env.LEAD_AUTOMATION_DRY_RUN,
        autoImportFlag: env.LEAD_AUTOMATION_AUTO_IMPORT,
        schedulerFlag: env.LEAD_AUTOMATION_SCHEDULER_ENABLED,
        apiKeyConfigured: Boolean(env.SERPAPI_API_KEY),
        assignmentMode: env.LEAD_AUTOMATION_ASSIGNMENT_MODE,
      },
      scheduleSlots: DEFAULT_SCHEDULE_SLOTS,
      updatedAt: config.updatedAt,
    };
  }

  async getRotationCoverageSnapshot(): Promise<RotationCoverageSnapshot> {
    try {
      const [prospects, recentRuns] = await Promise.all([
        AutomationProspect.find({})
          .select("normalizedCategory businessCategory searchKeyword normalizedLocation businessLocality city businessAddress searchLocation importStatus")
          .lean()
          .catch(() => []),
        AutomationRun.find({ status: { $in: ["COMPLETED", "COMPLETED_WITH_ERRORS"] } })
          .sort({ startedAt: -1 })
          .limit(60)
          .select("searchKeyword searchLocation startedAt")
          .lean()
          .catch(() => []),
      ]);

      const categoryCounts: Record<string, number> = {};
      const eligibleCategoryCounts: Record<string, number> = {};
      const importedCategoryCounts: Record<string, number> = {};
      const locationCounts: Record<string, number> = {};
      for (const p of Array.isArray(prospects) ? prospects : []) {
        const pAny = p as {
          normalizedCategory?: string;
          businessCategory?: string;
          searchKeyword?: string;
          importStatus?: string;
          businessAddress?: string;
          city?: string;
          businessLocality?: string;
          searchLocation?: string;
          normalizedLocation?: string;
        };
        const normCat =
          pAny.normalizedCategory ||
          normalizeBusinessCategory(pAny.businessCategory, pAny.searchKeyword);
        categoryCounts[normCat] = (categoryCounts[normCat] || 0) + 1;
        if (pAny.importStatus === "ELIGIBLE") {
          eligibleCategoryCounts[normCat] = (eligibleCategoryCounts[normCat] || 0) + 1;
        } else if (pAny.importStatus === "IMPORTED") {
          importedCategoryCounts[normCat] = (importedCategoryCounts[normCat] || 0) + 1;
        }

        const locInfo = resolveBusinessLocationDetails({
          businessAddress: pAny.businessAddress,
          city: pAny.city,
          businessLocality: pAny.businessLocality,
          searchLocation: pAny.searchLocation,
        });
        const locKey = (pAny.normalizedLocation || locInfo.diversityLocationKey).toLowerCase();
        locationCounts[locKey] = (locationCounts[locKey] || 0) + 1;
        if (pAny.searchLocation) {
          const sKey = pAny.searchLocation.trim().toLowerCase();
          if (sKey && sKey !== locKey) {
            locationCounts[sKey] = (locationCounts[sKey] || 0) + 1;
          }
        }
      }

      const categoryLastSearchedAt: Record<string, number> = {};
      const locationLastSearchedAt: Record<string, number> = {};
      for (const r of Array.isArray(recentRuns) ? recentRuns : []) {
        const ts = r.startedAt ? new Date(r.startedAt).getTime() : 0;
        if (!ts) continue;
        const normCat = normalizeBusinessCategory(undefined, r.searchKeyword);
        if (!categoryLastSearchedAt[normCat] || ts > categoryLastSearchedAt[normCat]) {
          categoryLastSearchedAt[normCat] = ts;
        }
        const locKey = (r.searchLocation || "").trim().toLowerCase();
        if (locKey && (!locationLastSearchedAt[locKey] || ts > locationLastSearchedAt[locKey])) {
          locationLastSearchedAt[locKey] = ts;
        }
      }

      return {
        categoryCounts,
        eligibleCategoryCounts,
        importedCategoryCounts,
        locationCounts,
        categoryLastSearchedAt,
        locationLastSearchedAt,
      };
    } catch {
      return EMPTY_COVERAGE;
    }
  }

  private buildCoverageAwareBag(
    poolMap: Map<
      string,
      {
        keyword: string;
        normalizedCategory: NormalizedCategoryGroup;
        location: string;
        city: string;
        locality?: string;
      }
    >,
    coverage: RotationCoverageSnapshot,
    seed: string,
  ): string[] {
    const byNormCat = new Map<
      NormalizedCategoryGroup,
      Array<{
        key: string;
        location: string;
        locCount: number;
        locLastMs: number;
      }>
    >();

    for (const [key, item] of poolMap.entries()) {
      const list = byNormCat.get(item.normalizedCategory) || [];
      const locLower = item.location.trim().toLowerCase();
      const cityLower = item.city.trim().toLowerCase();
      list.push({
        key,
        location: item.location,
        locCount: coverage.locationCounts[locLower] ?? coverage.locationCounts[cityLower] ?? 0,
        locLastMs:
          coverage.locationLastSearchedAt[locLower] ??
          coverage.locationLastSearchedAt[cityLower] ??
          0,
      });
      byNormCat.set(item.normalizedCategory, list);
    }

    // Sort candidates within each normalized category by coverage (lowest count & oldest search first, deterministic shuffle tie-breaker)
    for (const [cat, list] of byNormCat.entries()) {
      const shuffled = seededShuffle(list, `${seed}|cat_items|${cat}`);
      shuffled.sort((a, b) => {
        if (a.locCount !== b.locCount) return a.locCount - b.locCount;
        if (a.locLastMs !== b.locLastMs) return a.locLastMs - b.locLastMs;
        return 0;
      });
      byNormCat.set(cat, shuffled);
    }

    // Order normalized categories by coverage (fewest unimported eligible inventory, fewest total prospects & least recently searched first)
    const eligibleInv = coverage.eligibleCategoryCounts || {};
    const cats = seededShuffle(Array.from(byNormCat.keys()).sort(), `${seed}|cats`);
    cats.sort((a, b) => {
      const eligA = eligibleInv[a] || 0;
      const eligB = eligibleInv[b] || 0;
      if (eligA !== eligB) return eligA - eligB;
      const countA = coverage.categoryCounts[a] || 0;
      const countB = coverage.categoryCounts[b] || 0;
      if (countA !== countB) return countA - countB;
      const recA = coverage.categoryLastSearchedAt[a] || 0;
      const recB = coverage.categoryLastSearchedAt[b] || 0;
      if (recA !== recB) return recA - recB;
      return 0;
    });

    // Interleave across normalized categories so consecutive searches always rotate business groups & locations
    const bag: string[] = [];
    let lastLoc = "";
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const cat of cats) {
        const queue = byNormCat.get(cat);
        if (!queue || queue.length === 0) continue;
        let pickIdx = queue.findIndex((c) => c.location.toLowerCase() !== lastLoc);
        if (pickIdx < 0) pickIdx = 0;
        const [picked] = queue.splice(pickIdx, 1);
        bag.push(picked.key);
        lastLoc = picked.location.toLowerCase();
        progressed = true;
      }
    }

    return bag;
  }

  selectNextRotationTarget(
    config: IAutomationConfig,
    overrides?: {
      keyword?: string;
      location?: string;
      searchEngine?: LeadAutomationSearchEngineKey;
    },
    coverage: RotationCoverageSnapshot = EMPTY_COVERAGE,
  ): SelectedRotationTarget {
    const enabledLocations = (config.locations || []).filter((l) => l.enabled);
    if (enabledLocations.length === 0 && !overrides?.location) {
      throw new Error("No enabled Delhi NCR locations configured for lead automation.");
    }

    const keywordPool: string[] = [
      ...(config.categories || [])
        .filter((c) => c.enabled)
        .map((c) => c.keyword.trim())
        .filter(Boolean),
      ...(config.customKeywords || []).map((k) => k.trim()).filter(Boolean),
    ];
    if (keywordPool.length === 0 && !overrides?.keyword) {
      throw new Error("No enabled business categories or search keywords configured.");
    }

    const locIdx = enabledLocations.length
      ? (config.rotation?.locationIndex || 0) % enabledLocations.length
      : 0;
    const catIdx = keywordPool.length
      ? (config.rotation?.categoryIndex || 0) % keywordPool.length
      : 0;
    const engineList: LeadAutomationSearchEngineKey[] = ["google_maps", "google"];
    const engIdx = (config.rotation?.engineIndex || 0) % engineList.length;

    const targetLoc = overrides?.location?.trim();
    const targetKw = overrides?.keyword?.trim();
    const existingBag = Array.isArray(config.rotation?.shuffleBag)
      ? config.rotation.shuffleBag
      : [];
    const existingCursor = Math.max(0, config.rotation?.shuffleCursor || 0);
    const existingRecent = Array.isArray(config.rotation?.recentKeys)
      ? config.rotation.recentKeys
      : [];
    const existingCycle = Math.max(0, config.rotation?.bagCycle || 0);

    // Persistent coverage-aware shuffle-bag rotation during automatic runs (applies to BOTH google_maps and google slots)
    if (
      !targetLoc &&
      !targetKw &&
      enabledLocations.length >= 2 &&
      keywordPool.length > 1
    ) {
      const targetEngine: LeadAutomationSearchEngineKey =
        overrides?.searchEngine || "google_maps";

      const enabledLocLabels = new Map<string, { label: string; city: string; locality?: string }>();
      for (const loc of enabledLocations) {
        const label = formatAutomationLocationLabel(loc);
        enabledLocLabels.set(label.toLowerCase(), {
          label,
          city: loc.city,
          locality: loc.locality,
        });
        if (!enabledLocLabels.has(loc.city.toLowerCase())) {
          enabledLocLabels.set(loc.city.toLowerCase(), {
            label,
            city: loc.city,
            locality: loc.locality,
          });
        }
      }

      const disabledCatKeywords = new Set(
        (config.categories || [])
          .filter((c) => !c.enabled)
          .map((c) => c.keyword.trim().toLowerCase()),
      );

      // Build balanced pool: curated relevant market pairs first, then remaining enabled categories paired with least-covered locations
      const poolMap = new Map<
        string,
        {
          keyword: string;
          normalizedCategory: NormalizedCategoryGroup;
          location: string;
          city: string;
          locality?: string;
        }
      >();
      const coveredKeywords = new Set<string>();

      for (const pair of DEFAULT_CATEGORY_MARKET_PAIRS) {
        const kwLower = pair.keyword.trim().toLowerCase();
        if (disabledCatKeywords.has(kwLower)) continue;
        const locKey = pair.location.toLowerCase();
        const cityKey = pair.city.toLowerCase();
        if (!enabledLocLabels.has(locKey) && !enabledLocLabels.has(cityKey)) continue;
        const key = makeCombinationKey(targetEngine, pair.keyword, pair.location);
        poolMap.set(key, {
          keyword: pair.keyword,
          normalizedCategory: normalizeBusinessCategory(undefined, pair.keyword),
          location: pair.location,
          city: pair.city,
          locality: pair.locality,
        });
        coveredKeywords.add(kwLower);
      }

      // Include enabled categories/custom keywords not already represented in curated pairs
      const locsByCoverage = [...enabledLocations].sort((a, b) => {
        const la = formatAutomationLocationLabel(a).toLowerCase();
        const lb = formatAutomationLocationLabel(b).toLowerCase();
        return (coverage.locationCounts[la] || 0) - (coverage.locationCounts[lb] || 0);
      });
      let spreadIdx = 0;
      for (const kw of keywordPool) {
        const kwLower = kw.toLowerCase();
        if (coveredKeywords.has(kwLower)) continue;
        const loc = locsByCoverage[spreadIdx % locsByCoverage.length];
        spreadIdx++;
        const label = formatAutomationLocationLabel(loc);
        const key = makeCombinationKey(targetEngine, kw, label);
        poolMap.set(key, {
          keyword: kw,
          normalizedCategory: normalizeBusinessCategory(undefined, kw),
          location: label,
          city: loc.city,
          locality: loc.locality,
        });
      }

      // Fallback if all curated pairs were disabled
      if (poolMap.size === 0) {
        for (let i = 0; i < Math.min(enabledLocations.length * keywordPool.length, 36); i++) {
          const kw = keywordPool[i % keywordPool.length];
          const loc = locsByCoverage[i % locsByCoverage.length];
          const label = formatAutomationLocationLabel(loc);
          const key = makeCombinationKey(targetEngine, kw, label);
          poolMap.set(key, {
            keyword: kw,
            normalizedCategory: normalizeBusinessCategory(undefined, kw),
            location: label,
            city: loc.city,
            locality: loc.locality,
          });
        }
      }

      // Reuse persisted bag when valid; generate deterministically for a given cycle so status previews match execution
      let bag = existingBag.filter((k) => poolMap.has(k));
      let cursor = bag.length === existingBag.length ? existingCursor : 0;
      let nextCycle = existingCycle;

      if (bag.length === 0 || cursor >= bag.length) {
        if (bag.length > 0 && cursor >= bag.length) {
          nextCycle = existingCycle + 1;
        }
        bag = this.buildCoverageAwareBag(
          poolMap,
          coverage,
          `cycle_${nextCycle}_${poolMap.size}`,
        );
        cursor = 0;
      }

      const lastKey = config.rotation?.lastCombinationKey || existingRecent[0] || "";
      const lastParsed = lastKey ? parseCombinationKey(lastKey) : null;
      const lastNormCat = lastParsed
        ? normalizeBusinessCategory(undefined, lastParsed.keyword)
        : null;
      const recentSet = new Set(existingRecent.slice(0, 5));

      // Prefer changing BOTH normalized category AND location vs the immediately preceding run
      let pickIdx = cursor;
      if (lastParsed && bag.length > cursor + 1) {
        const bothNormDiffIdx = bag.findIndex((k, idx) => {
          if (idx < cursor) return false;
          const p = parseCombinationKey(k);
          if (!p) return false;
          const normCat = normalizeBusinessCategory(undefined, p.keyword);
          return (
            normCat !== lastNormCat &&
            p.location !== lastParsed.location &&
            !recentSet.has(k)
          );
        });
        if (bothNormDiffIdx >= cursor) {
          pickIdx = bothNormDiffIdx;
        } else {
          const bothKwDiffIdx = bag.findIndex((k, idx) => {
            if (idx < cursor) return false;
            const p = parseCombinationKey(k);
            if (!p) return false;
            return (
              p.keyword !== lastParsed.keyword &&
              p.location !== lastParsed.location &&
              !recentSet.has(k)
            );
          });
          if (bothKwDiffIdx >= cursor) {
            pickIdx = bothKwDiffIdx;
          } else {
            const eitherDiffIdx = bag.findIndex((k, idx) => {
              if (idx < cursor) return false;
              const p = parseCombinationKey(k);
              if (!p) return false;
              return p.keyword !== lastParsed.keyword || p.location !== lastParsed.location;
            });
            if (eitherDiffIdx >= cursor) pickIdx = eitherDiffIdx;
          }
        }
      }

      if (pickIdx !== cursor) {
        const tmp = bag[cursor];
        bag[cursor] = bag[pickIdx];
        bag[pickIdx] = tmp;
      }

      const chosenKey = bag[cursor];
      const chosen = poolMap.get(chosenKey)!;
      const nextCursor = cursor + 1;
      const nextRecent = [chosenKey, ...existingRecent.filter((k) => k !== chosenKey)].slice(0, 10);
      const nextLocIdx = (locIdx + 1) % Math.max(1, enabledLocations.length);
      const nextCatIdx =
        nextLocIdx === 0 ? (catIdx + 1) % Math.max(1, keywordPool.length) : catIdx;

      return {
        searchEngine: targetEngine,
        keyword: chosen.keyword,
        normalizedCategory: chosen.normalizedCategory,
        location: chosen.location,
        city: chosen.city,
        locality: chosen.locality,
        nextRotation: {
          locationIndex: nextLocIdx,
          categoryIndex: nextCatIdx,
          engineIndex: (engIdx + 1) % engineList.length,
          lastCombinationKey: chosenKey,
          lastRotatedAt: new Date(),
          shuffleBag: bag,
          shuffleCursor: nextCursor,
          recentKeys: nextRecent,
          bagCycle: nextCycle,
        },
      };
    }

    const chosenLoc = enabledLocations[locIdx];
    const locationStr =
      overrides?.location?.trim() ||
      formatAutomationLocationLabel(chosenLoc);
    const keyword = overrides?.keyword?.trim() || keywordPool[catIdx];

    const searchEngine: LeadAutomationSearchEngineKey =
      overrides?.searchEngine ||
      (config.activeSearchEngine && config.activeSearchEngine !== "AUTO_ROTATE"
        ? config.activeSearchEngine
        : engineList[engIdx]);

    const nextLocIdx = enabledLocations.length
      ? (locIdx + 1) % enabledLocations.length
      : 0;
    const advanceKeyword = !overrides?.location && enabledLocations.length > 0 && nextLocIdx === 0;
    const nextCatIdx = keywordPool.length
      ? advanceKeyword
        ? (catIdx + 1) % keywordPool.length
        : catIdx
      : 0;
    const nextEngIdx = (engIdx + 1) % engineList.length;

    return {
      searchEngine,
      keyword,
      normalizedCategory: normalizeBusinessCategory(undefined, keyword),
      location: locationStr,
      city: chosenLoc?.city || locationStr,
      locality: chosenLoc?.locality,
      nextRotation: {
        locationIndex: overrides?.location ? config.rotation?.locationIndex || 0 : nextLocIdx,
        categoryIndex: overrides?.keyword ? config.rotation?.categoryIndex || 0 : nextCatIdx,
        engineIndex: overrides?.searchEngine ? config.rotation?.engineIndex || 0 : nextEngIdx,
        lastCombinationKey:
          overrides?.location || overrides?.keyword
            ? config.rotation?.lastCombinationKey || ""
            : makeCombinationKey(searchEngine, keyword, locationStr),
        lastRotatedAt:
          overrides?.location || overrides?.keyword
            ? config.rotation?.lastRotatedAt || new Date()
            : new Date(),
        shuffleBag: existingBag,
        shuffleCursor: existingCursor,
        recentKeys: existingRecent,
        bagCycle: existingCycle,
      },
    };
  }

  async acquireLock(owner: string, leaseMs = DEFAULT_LOCK_LEASE_MS): Promise<boolean> {
    const now = new Date();
    const lockUntil = new Date(now.getTime() + leaseMs);
    const doc = await AutomationConfig.findOneAndUpdate(
      {
        configKey: DEFAULT_AUTOMATION_CONFIG_KEY,
        $or: [
          { lockUntil: null },
          { lockUntil: { $exists: false } },
          { lockUntil: { $lt: now } },
        ],
      },
      {
        $set: {
          lockOwner: owner,
          lockUntil,
        },
      },
      { new: true },
    );
    return Boolean(doc);
  }

  async releaseLock(owner: string): Promise<void> {
    await AutomationConfig.updateOne(
      { configKey: DEFAULT_AUTOMATION_CONFIG_KEY, lockOwner: owner },
      { $set: { lockOwner: null, lockUntil: null } },
    );
  }

  async recoverInterruptedRuns(): Promise<{ interruptedRuns: number; recoveredImports: number }> {
    const cutoff = new Date(Date.now() - DEFAULT_STALE_RUN_TIMEOUT_MS);
    const runRes = await AutomationRun.updateMany(
      { status: "RUNNING", startedAt: { $lt: cutoff } },
      {
        $set: {
          status: "INTERRUPTED",
          finishedAt: new Date(),
          errorMessage: "Run was interrupted due to server restart or timeout.",
        },
      },
    );
    const recoveredImports = await leadImportService.recoverOrphanedImports();
    return {
      interruptedRuns: runRes.modifiedCount || 0,
      recoveredImports,
    };
  }

  async getSummaryMetrics() {
    const config = await this.getOrCreateConfig();
    const { dayKey } = getIstBuckets(new Date(), config.timezone || DEFAULT_TIMEZONE);

    const [
      totalFetched,
      todayFetched,
      statusBuckets,
      leadTypeBuckets,
      verificationBuckets,
      categoryRunStats,
      poolCounts,
      quota,
    ] = await Promise.all([
      AutomationProspect.countDocuments({}),
      AutomationProspect.countDocuments({ fetchedDayKey: dayKey }),
      AutomationProspect.aggregate<{ _id: string; count: number }>([
        { $group: { _id: "$importStatus", count: { $sum: 1 } } },
      ]),
      AutomationProspect.aggregate<{ _id: string | null; count: number }>([
        { $group: { _id: { $ifNull: ["$leadType", "RAW_BUSINESS_CONTACT"] }, count: { $sum: 1 } } },
      ]),
      AutomationProspect.aggregate<{ _id: string | null; count: number }>([
        { $group: { _id: { $ifNull: ["$verificationStatus", "UNVERIFIED"] }, count: { $sum: 1 } } },
      ]),
      AutomationRun.aggregate<{
        _id: string | null;
        searchesConsumed: number;
        recordsFetched: number;
        importedLeads: number;
      }>([
        {
          $group: {
            _id: { $ifNull: ["$leadType", "RAW_BUSINESS_CONTACT"] },
            searchesConsumed: { $sum: "$searchesConsumed" },
            recordsFetched: { $sum: "$totalResults" },
            importedLeads: { $sum: "$importedCount" },
          },
        },
      ]),
      this.getCallingPoolCount().catch(() => ({ total: 0, unconverted: 0, converted: 0 })),
      leadUsageService.checkQuota(config, 1),
    ]);
    const unassignedImportedLeads = poolCounts.unconverted;

    const byStatus: Record<string, number> = {};
    for (const row of statusBuckets) byStatus[row._id] = row.count;
    const byLeadType: Record<string, number> = {};
    for (const row of leadTypeBuckets) {
      byLeadType[row._id || "RAW_BUSINESS_CONTACT"] = row.count;
    }
    const byVerification: Record<string, number> = {};
    for (const row of verificationBuckets) {
      byVerification[row._id || "UNVERIFIED"] = row.count;
    }

    const categoryUsage = (
      ["BUYER_REQUIREMENT", "EXPANSION_PROSPECT", "RAW_BUSINESS_CONTACT"] as const
    ).map((cat) => {
      const stats = categoryRunStats.find((r) => (r._id || "RAW_BUSINESS_CONTACT") === cat);
      return {
        leadType: cat,
        searchesConsumed: stats?.searchesConsumed || 0,
        recordsFetched: stats?.recordsFetched || 0,
        recordsClassified: byLeadType[cat] || 0,
        importedLeads: stats?.importedLeads || 0,
      };
    });

    const eligibleAutoImportCount = await this.getAutoImportEligibleCount().catch(
      () => byStatus.ELIGIBLE || 0,
    );

    return {
      totalBusinessesFetched: totalFetched,
      todayBusinessesFetched: todayFetched,
      buyerRequirements: byLeadType.BUYER_REQUIREMENT || 0,
      expansionProspects: byLeadType.EXPANSION_PROSPECT || 0,
      rawBusinessContacts: byLeadType.RAW_BUSINESS_CONTACT || 0,
      verifiedProspects: byVerification.ADMIN_VERIFIED || 0,
      eligibleLeads: byStatus.ELIGIBLE || 0,
      eligibleAutoImportCount,
      importedLeads: byStatus.IMPORTED || 0,
      unassignedImportedLeads,
      duplicateLeads: byStatus.DUPLICATE || 0,
      invalidPhoneNumbers: (byStatus.INVALID_PHONE || 0) + (byStatus.MISSING_PHONE || 0),
      missingPhoneNumbers: byStatus.MISSING_PHONE || 0,
      dncBlockedLeads: byStatus.DNC_BLOCKED || 0,
      reviewRequired:
        (byStatus.REVIEW_REQUIRED || 0) + (byVerification.REVIEW_REQUIRED || 0),
      failedRecords: byStatus.FAILED || 0,
      remainingApiSearches: quota.providerRemaining,
      categoryUsage,
      quota,
    };
  }

  async getProviderStatus(refreshRemote = false) {
    const config = await this.getOrCreateConfig();
    let health = null;

    if (refreshRemote) {
      health = await leadFetchService.healthCheck(config.provider);
      const exhausted =
        typeof health.usage?.totalSearchesLeft === "number" &&
        health.usage.totalSearchesLeft <= 0;
      await AutomationConfig.updateOne(
        { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
        {
          $set: {
            providerUsageCache: {
              planName: health.usage?.planName,
              searchesPerMonth: health.usage?.searchesPerMonth,
              planSearchesLeft: health.usage?.planSearchesLeft,
              totalSearchesLeft: health.usage?.totalSearchesLeft,
              hourlyLimit: health.usage?.hourlyLimit,
              nextRenewalDate: health.usage?.nextRenewalDate,
              connected: health.ok,
              checkedAt: health.checkedAt,
            },
            lastConnectionError: health.ok ? null : health.message,
            creditsExhausted: exhausted,
            ...(exhausted ? { isPaused: true } : {}),
          },
        },
      );
    }

    const refreshedConfig = refreshRemote ? await this.getOrCreateConfig() : config;
    const quota = await leadUsageService.checkQuota(refreshedConfig, 1);
    const cache = refreshedConfig.providerUsageCache;
    const apiKeyConfigured = Boolean(env.SERPAPI_API_KEY);
    const connected = health ? health.ok : Boolean(cache?.connected);
    const live = this.buildLiveStatusSnapshot(refreshedConfig);

    const monthlyPlanCredits =
      typeof cache?.searchesPerMonth === "number" ? cache.searchesPerMonth : null;
    const actualRemaining =
      typeof cache?.totalSearchesLeft === "number"
        ? Math.max(0, cache.totalSearchesLeft)
        : null;
    const providerConsumed =
      monthlyPlanCredits !== null && actualRemaining !== null
        ? Math.max(0, monthlyPlanCredits - actualRemaining)
        : quota.monthlyUsed;

    return {
      provider: refreshedConfig.provider,
      providerName: "SerpApi",
      apiKeyConfigured,
      connectionStatus: !apiKeyConfigured
        ? "UNCONFIGURED"
        : connected
          ? "CONNECTED"
          : cache?.checkedAt
            ? "ERROR"
            : "NOT_CHECKED",
      googleMapsStatus: !apiKeyConfigured
        ? "UNCONFIGURED"
        : connected
          ? "READY"
          : "PENDING_CHECK",
      googleSearchStatus: !apiKeyConfigured
        ? "UNCONFIGURED"
        : connected
          ? "READY"
          : "PENDING_CHECK",
      monthlySearchLimit: monthlyPlanCredits,
      searchesConsumed: providerConsumed,
      todayAppSearches: quota.dailyUsed,
      remainingSearches: actualRemaining,
      providerSearchesLeft: actualRemaining,
      planName: cache?.planName || null,
      nextRenewalDate: cache?.nextRenewalDate || null,
      lastCheckedAt: cache?.checkedAt || null,
      lastSuccessfulRunAt: refreshedConfig.lastSuccessfulRunAt || null,
      nextScheduledRunAt: refreshedConfig.nextScheduledRunAt || null,
      schedulerStatus: live.isRunning ? "ACTIVE" : "PAUSED",
      liveStatus: live,
      quota,
      message: health?.message || refreshedConfig.lastConnectionError || null,
    };
  }

  /**
   * Returns Last Search, Next Search Preview, and coverage metrics (zero API credit cost).
   */
  async getTransparencyData() {
    const config = await this.getOrCreateConfig();
    const coverage = await this.getRotationCoverageSnapshot();
    let nextSearchPreview: {
      location: string;
      keyword: string;
      category: AutomationLeadType;
      normalizedCategory?: string;
      searchEngine: string;
      scheduledExecutionTime: string | null;
      estimatedApiSearches: number;
    } | null = null;

    try {
      const discoveryCategory: AutomationLeadType =
        config.searchMode && config.searchMode !== "ALL"
          ? config.searchMode
          : "RAW_BUSINESS_CONTACT";
      const targetEngine: LeadAutomationSearchEngineKey =
        discoveryCategory === "BUYER_REQUIREMENT" ||
        discoveryCategory === "EXPANSION_PROSPECT"
          ? "google"
          : "google_maps";
      const target = this.selectNextRotationTarget(
        config,
        {
          searchEngine: targetEngine,
        },
        coverage,
      );
      // Persist newly generated cycle bag once if DB didn't have one so status & scheduler stay 100% identical
      if (
        (!config.rotation?.shuffleBag || config.rotation.shuffleBag.length === 0) &&
        target.nextRotation.shuffleBag &&
        target.nextRotation.shuffleBag.length > 0
      ) {
        await AutomationConfig.updateOne(
          { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
          {
            $set: {
              "rotation.shuffleBag": target.nextRotation.shuffleBag,
              "rotation.shuffleCursor": 0,
              "rotation.bagCycle": target.nextRotation.bagCycle || 0,
            },
          },
        ).catch(() => null);
      }
      const rawKw =
        discoveryCategory === "BUYER_REQUIREMENT"
          ? (config.buyerRequirementKeywords?.length
              ? config.buyerRequirementKeywords
              : DEFAULT_BUYER_REQUIREMENT_KEYWORDS)[
              (config.rotation?.categoryIndex || 0) %
                (config.buyerRequirementKeywords?.length ||
                  DEFAULT_BUYER_REQUIREMENT_KEYWORDS.length)
            ]
          : discoveryCategory === "EXPANSION_PROSPECT"
            ? (config.expansionKeywords?.length
                ? config.expansionKeywords
                : DEFAULT_EXPANSION_KEYWORDS)[
                (config.rotation?.categoryIndex || 0) %
                  (config.expansionKeywords?.length ||
                    DEFAULT_EXPANSION_KEYWORDS.length)
              ]
            : target.keyword;
      const expandedKw = rawKw.replace(/\{location\}/gi, target.city || target.location);
      nextSearchPreview = {
        location: target.location,
        keyword: expandedKw,
        category: discoveryCategory,
        normalizedCategory: getNormalizedCategoryLabel(
          normalizeBusinessCategory(undefined, expandedKw),
        ),
        searchEngine: SEARCH_ENGINE_LABELS[target.searchEngine],
        scheduledExecutionTime:
          config.nextScheduledRunAt && !config.isPaused
            ? new Date(config.nextScheduledRunAt).toISOString()
            : null,
        estimatedApiSearches: config.multiSearchApproved
          ? Math.max(1, Math.min(5, config.maxSearchesPerRun || 1))
          : 1,
      };
    } catch {
      nextSearchPreview = null;
    }

    const latestRun =
      typeof (AutomationRun as any).findOne === "function"
        ? await AutomationRun.findOne({
            status: { $in: ["COMPLETED", "COMPLETED_WITH_ERRORS"] },
          })
            .sort({ startedAt: -1 })
            .lean()
            .catch(() => null)
        : null;

    const [eligiblePoolAvailableCount, pendingReviewCount] = await Promise.all([
      typeof (AutomationProspect as any).countDocuments === "function"
        ? AutomationProspect.countDocuments({ importStatus: "ELIGIBLE", crmLeadId: null }).catch(() => 0)
        : Promise.resolve(0),
      typeof (AutomationProspect as any).countDocuments === "function"
        ? AutomationProspect.countDocuments({ importStatus: "REVIEW_REQUIRED" }).catch(() => 0)
        : Promise.resolve(0),
    ]);

    const lastSearchSummary =
      config.lastSearchKeyword || config.lastSuccessfulRunAt
        ? {
            keyword: config.lastSearchKeyword || config.currentKeyword || null,
            location: config.lastSearchLocation || config.currentLocation || null,
            searchEngine: config.lastSearchEngine || config.currentSearchEngine || null,
            executedAt: config.lastSuccessfulRunAt
              ? new Date(config.lastSuccessfulRunAt).toISOString()
              : null,
            resultsReceived:
              typeof config.lastResultCount === "number" ? config.lastResultCount : null,
            newUniqueContacts:
              typeof config.lastNewProspectsCount === "number"
                ? config.lastNewProspectsCount
                : null,
          }
        : null;

    const remainingCredits =
      typeof config.providerUsageCache?.totalSearchesLeft === "number"
        ? Math.max(0, config.providerUsageCache.totalSearchesLeft)
        : null;

    const lastRunSummary = latestRun
      ? {
          runId: latestRun.runId,
          status: latestRun.status,
          executedAt: (latestRun.finishedAt || latestRun.startedAt)
            ? new Date(latestRun.finishedAt || latestRun.startedAt).toISOString()
            : null,
          searchesConsumed: latestRun.searchesConsumed || 0,
          newlyFetchedCount:
            typeof latestRun.newlyFetchedCount === "number"
              ? latestRun.newlyFetchedCount
              : latestRun.totalResults || 0,
          poolPreviouslyFetchedEligibleCount:
            latestRun.poolPreviouslyFetchedEligibleCount || 0,
          eligibleContactsAvailable:
            eligiblePoolAvailableCount || latestRun.eligiblePoolAvailableCount || 0,
          automaticallyImported: latestRun.importedCount || 0,
          newlyFetchedImportedCount: latestRun.newlyFetchedImportedCount || 0,
          poolBacklogImportedCount: latestRun.poolBacklogImportedCount || 0,
          categoriesCoveredCount: latestRun.categoriesCoveredCount || 0,
          categoriesCovered: latestRun.categoriesCovered || [],
          locationsCoveredCount: latestRun.locationsCoveredCount || 0,
          locationsCovered: latestRun.locationsCovered || [],
          duplicatesDetected: latestRun.duplicateCount || 0,
          pendingReviewCount:
            pendingReviewCount || latestRun.pendingReviewCount || latestRun.reviewRequiredCount || 0,
          remainingCredits,
          limitedCategoryDiversity: Boolean(latestRun.limitedCategoryDiversity),
          diversityNote: latestRun.diversityNote || null,
        }
      : null;

    const [runAgg, prospectAgg] = await Promise.all([
      AutomationRun.aggregate<{
        _id: string;
        totalSearches: number;
        totalFetched: number;
        lastSearchedAt: Date;
      }>([
        {
          $group: {
            _id: "$searchLocation",
            totalSearches: { $sum: "$searchesConsumed" },
            totalFetched: { $sum: "$totalResults" },
            lastSearchedAt: { $max: "$startedAt" },
          },
        },
      ]),
      AutomationProspect.aggregate<{
        _id: string;
        fetched: number;
        eligible: number;
        duplicates: number;
        verified: number;
      }>([
        {
          $group: {
            _id: "$searchLocation",
            fetched: { $sum: 1 },
            eligible: {
              $sum: { $cond: [{ $eq: ["$importStatus", "ELIGIBLE"] }, 1, 0] },
            },
            duplicates: {
              $sum: { $cond: [{ $eq: ["$importStatus", "DUPLICATE"] }, 1, 0] },
            },
            verified: {
              $sum: {
                $cond: [{ $eq: ["$verificationStatus", "ADMIN_VERIFIED"] }, 1, 0],
              },
            },
          },
        },
      ]),
    ]);

    const runByLoc = new Map<string, (typeof runAgg)[number]>();
    for (const r of runAgg) {
      if (r._id) runByLoc.set(r._id.toLowerCase(), r);
    }
    const prosByLoc = new Map<string, (typeof prospectAgg)[number]>();
    for (const p of prospectAgg) {
      if (p._id) prosByLoc.set(p._id.toLowerCase(), p);
    }

    const locationCoverage = (config.locations || []).map((loc) => {
      const label = formatAutomationLocationLabel(loc);
      const key = label.toLowerCase();
      const r = runByLoc.get(key) || runByLoc.get(loc.city.toLowerCase());
      const p = prosByLoc.get(key) || prosByLoc.get(loc.city.toLowerCase());
      return {
        location: label,
        enabled: loc.enabled,
        totalSearches: r?.totalSearches || 0,
        totalFetched: p?.fetched ?? r?.totalFetched ?? 0,
        eligibleRecords: p?.eligible || 0,
        duplicateRecords: p?.duplicates || 0,
        verifiedProspects: p?.verified || 0,
        lastSearchedAt: r?.lastSearchedAt ? new Date(r.lastSearchedAt).toISOString() : null,
      };
    });

    return {
      nextSearchPreview,
      lastSearchSummary,
      lastRunSummary,
      locationCoverage,
      categoryCoverage: coverage.categoryCounts,
      eligibleCategoryCoverage: coverage.eligibleCategoryCounts || {},
    };
  }

  async updateConfig(
    payload: {
      provider?: LeadAutomationProviderId;
      activeSearchEngine?: "AUTO_ROTATE" | LeadAutomationSearchEngineKey;
      searchMode?: SearchDiscoveryMode;
      propertyFilters?: AutomationPropertyType[];
      buyerRequirementKeywords?: string[];
      expansionKeywords?: string[];
      rawBusinessKeywords?: string[];
      autoImportByCategory?: Partial<Record<AutomationLeadType, boolean>>;
      locations?: Array<Omit<AutomationLocationConfig, "id"> & { id?: string }>;
      categories?: Array<Omit<AutomationCategoryConfig, "id"> & { id?: string }>;
      customKeywords?: string[];
      maxSearchesPerRun?: number;
      multiSearchApproved?: boolean;
      processBacklogPoolOnRun?: boolean;
      intervalHours?: number;
      autoImportEnabled?: boolean;
      dryRunMode?: boolean;
      schedulerEnabled?: boolean;
      isPaused?: boolean;
      displaySettings?: {
        defaultSortMode?: ProspectSortMode;
        preferredPerCategory?: number;
        maxPerCategory?: number;
      };
    },
    actor?: { id?: string; name?: string },
  ): Promise<IAutomationConfig> {
    const config = await this.getOrCreateConfig();

    if (payload.activeSearchEngine) {
      config.activeSearchEngine = payload.activeSearchEngine;
    }
    if (payload.searchMode) {
      config.searchMode = payload.searchMode;
    }
    if (Array.isArray(payload.propertyFilters)) {
      config.propertyFilters = payload.propertyFilters;
    }
    if (Array.isArray(payload.buyerRequirementKeywords)) {
      config.buyerRequirementKeywords = Array.from(
        new Set(payload.buyerRequirementKeywords.map((k) => k.trim()).filter(Boolean)),
      );
    }
    if (Array.isArray(payload.expansionKeywords)) {
      config.expansionKeywords = Array.from(
        new Set(payload.expansionKeywords.map((k) => k.trim()).filter(Boolean)),
      );
    }
    if (Array.isArray(payload.rawBusinessKeywords)) {
      config.rawBusinessKeywords = Array.from(
        new Set(payload.rawBusinessKeywords.map((k) => k.trim()).filter(Boolean)),
      );
    }
    if (payload.autoImportByCategory) {
      config.autoImportByCategory = {
        BUYER_REQUIREMENT: Boolean(
          payload.autoImportByCategory.BUYER_REQUIREMENT ??
            config.autoImportByCategory?.BUYER_REQUIREMENT,
        ),
        EXPANSION_PROSPECT: Boolean(
          payload.autoImportByCategory.EXPANSION_PROSPECT ??
            config.autoImportByCategory?.EXPANSION_PROSPECT,
        ),
        RAW_BUSINESS_CONTACT: Boolean(
          payload.autoImportByCategory.RAW_BUSINESS_CONTACT ??
            config.autoImportByCategory?.RAW_BUSINESS_CONTACT,
        ),
      };
    }
    if (Array.isArray(payload.locations)) {
      config.locations = payload.locations.map((loc) => ({
        id: loc.id?.trim() || `loc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        city: loc.city.trim(),
        locality: loc.locality?.trim() || undefined,
        state: loc.state?.trim() || undefined,
        marketRegion: loc.marketRegion,
        country: loc.country?.trim() || DEFAULT_TARGET_COUNTRY,
        enabled: Boolean(loc.enabled),
      }));
    }
    if (Array.isArray(payload.categories)) {
      config.categories = payload.categories.map((cat) => ({
        id: cat.id?.trim() || `cat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: cat.name.trim(),
        keyword: cat.keyword.trim(),
        group: cat.group?.trim() || undefined,
        enabled: Boolean(cat.enabled),
      }));
    }
    if (payload.displaySettings) {
      const pref = Math.max(
        1,
        Math.min(
          10,
          Number(
            payload.displaySettings.preferredPerCategory ??
              config.displaySettings?.preferredPerCategory ??
              DEFAULT_MIXED_PREFERRED_PER_CATEGORY,
          ) || DEFAULT_MIXED_PREFERRED_PER_CATEGORY,
        ),
      );
      const maxP = Math.max(
        pref,
        Math.min(
          15,
          Number(
            payload.displaySettings.maxPerCategory ??
              config.displaySettings?.maxPerCategory ??
              DEFAULT_MIXED_MAX_PER_CATEGORY,
          ) || DEFAULT_MIXED_MAX_PER_CATEGORY,
        ),
      );
      config.displaySettings = {
        defaultSortMode:
          payload.displaySettings.defaultSortMode ||
          config.displaySettings?.defaultSortMode ||
          "MIXED",
        preferredPerCategory: pref,
        maxPerCategory: maxP,
      };
    }
    if (Array.isArray(payload.customKeywords)) {
      config.customKeywords = Array.from(
        new Set(payload.customKeywords.map((k) => k.trim()).filter(Boolean)),
      );
    }
    if (typeof payload.multiSearchApproved === "boolean") {
      config.multiSearchApproved = payload.multiSearchApproved;
      if (!payload.multiSearchApproved) {
        config.maxSearchesPerRun = 1;
      }
    }
    if (typeof payload.maxSearchesPerRun === "number") {
      const requestedMax = Math.max(1, Math.min(5, Math.floor(payload.maxSearchesPerRun)));
      config.maxSearchesPerRun = config.multiSearchApproved ? requestedMax : 1;
    }
    if (typeof payload.processBacklogPoolOnRun === "boolean") {
      config.processBacklogPoolOnRun = payload.processBacklogPoolOnRun;
    }
    if (typeof payload.intervalHours === "number") {
      config.intervalHours = Math.max(1, Math.min(24, payload.intervalHours));
      config.nextScheduledRunAt = computeNextScheduledRun(config.intervalHours);
    }
    if (typeof payload.autoImportEnabled === "boolean") {
      config.autoImportEnabled = payload.autoImportEnabled;
      this.backlogAutoImportCancelRequested = !payload.autoImportEnabled;
      config.autoImportByCategory = {
        BUYER_REQUIREMENT: Boolean(config.autoImportByCategory?.BUYER_REQUIREMENT),
        EXPANSION_PROSPECT: Boolean(config.autoImportByCategory?.EXPANSION_PROSPECT),
        RAW_BUSINESS_CONTACT: payload.autoImportEnabled,
      };
      if (payload.autoImportEnabled && config.dryRunMode) {
        config.dryRunMode = false;
      }
    }
    if (typeof payload.dryRunMode === "boolean") {
      config.dryRunMode = payload.dryRunMode;
    }
    if (typeof payload.schedulerEnabled === "boolean") {
      config.schedulerEnabled = payload.schedulerEnabled;
    }
    if (typeof payload.isPaused === "boolean") {
      config.isPaused = payload.isPaused;
    }
    if (actor?.id) config.updatedById = actor.id;
    if (actor?.name) config.updatedByName = actor.name;

    await config.save();
    return config;
  }

  /**
   * Verifies real SerpApi connectivity (free Account API) and actual remaining credits
   * BEFORE persisting running state. Never reports false green status.
   */
  async startOrResumeVerified(
    action: "START" | "RESUME",
    actor?: { id?: string; name?: string },
  ): Promise<{
    ok: boolean;
    message: string;
    shouldTriggerInitialRun: boolean;
    config: ReturnType<LeadAutomationService["serializeConfig"]>;
    liveStatus: LiveAutomationStatusSnapshot;
  }> {
    const config = await this.getOrCreateConfig();
    const health = await leadFetchService.healthCheck(config.provider);
    const now = new Date();
    const creditsLeft =
      typeof health.usage?.totalSearchesLeft === "number"
        ? Math.max(0, health.usage.totalSearchesLeft)
        : null;

    config.providerUsageCache = {
      planName: health.usage?.planName,
      searchesPerMonth: health.usage?.searchesPerMonth,
      planSearchesLeft: health.usage?.planSearchesLeft,
      totalSearchesLeft: creditsLeft ?? undefined,
      hourlyLimit: health.usage?.hourlyLimit,
      nextRenewalDate: health.usage?.nextRenewalDate,
      connected: health.ok,
      checkedAt: health.checkedAt,
    };

    if (!health.ok) {
      config.isPaused = true;
      config.workerStatus = "OFFLINE";
      config.lastConnectionError = health.message || "Unable to connect to SerpApi.";
      if (actor?.id) config.updatedById = actor.id;
      if (actor?.name) config.updatedByName = actor.name;
      await config.save();
      return {
        ok: false,
        message: config.lastConnectionError,
        shouldTriggerInitialRun: false,
        config: this.serializeConfig(config),
        liveStatus: this.buildLiveStatusSnapshot(config, { workerActiveInProcess: false }),
      };
    }

    if (creditsLeft !== null && creditsLeft <= 0) {
      config.isPaused = true;
      config.creditsExhausted = true;
      config.workerStatus = "STOPPED";
      config.lastConnectionError = null;
      if (actor?.id) config.updatedById = actor.id;
      if (actor?.name) config.updatedByName = actor.name;
      await config.save();
      return {
        ok: false,
        message: "SerpApi search credits are exhausted. Automation paused automatically.",
        shouldTriggerInitialRun: false,
        config: this.serializeConfig(config),
        liveStatus: this.buildLiveStatusSnapshot(config, { workerActiveInProcess: false }),
      };
    }

    const wasAlreadyRunning = Boolean(config.schedulerEnabled && !config.isPaused);
    const isCurrentlyLocked = Boolean(
      config.lockUntil && new Date(config.lockUntil).getTime() > now.getTime(),
    );

    config.schedulerEnabled = true;
    config.isPaused = false;
    config.creditsExhausted = false;
    config.workerStatus = isCurrentlyLocked ? "FETCHING" : "ONLINE";
    config.lastConnectionError = null;
    config.workerHeartbeatAt = now;
    config.lastRecoveryAt = now;
    config.nextScheduledRunAt = computeNextScheduledRun(config.intervalHours, now);
    if (actor?.id) config.updatedById = actor.id;
    if (actor?.name) config.updatedByName = actor.name;
    await config.save();

    return {
      ok: true,
      message:
        action === "RESUME"
          ? "Connected · Automation Resumed."
          : "Connected · Automation Running.",
      // Trigger exactly one immediate search on START when not already running or locked
      shouldTriggerInitialRun: action === "START" && !wasAlreadyRunning && !isCurrentlyLocked,
      config: this.serializeConfig(config),
      liveStatus: this.buildLiveStatusSnapshot(config, { workerActiveInProcess: true }),
    };
  }

  async pauseAutomation(actor?: { id?: string; name?: string }) {
    const config = await this.getOrCreateConfig();
    config.isPaused = true;
    if (actor?.id) config.updatedById = actor.id;
    if (actor?.name) config.updatedByName = actor.name;
    await config.save();
    return {
      config: this.serializeConfig(config),
      liveStatus: this.buildLiveStatusSnapshot(config),
    };
  }

  async executeRun(options: RunAutomationOptions) {
    const config = await this.getOrCreateConfig();
    const providerId = options.provider || config.provider;
    const isDryRun =
      options.trigger === "MANUAL_PREVIEW"
        ? true
        : typeof options.dryRun === "boolean"
          ? options.dryRun
          : env.LEAD_AUTOMATION_DRY_RUN || config.dryRunMode;
    const shouldAutoImport =
      !isDryRun &&
      (typeof options.autoImport === "boolean"
        ? options.autoImport
        : Boolean(config.autoImportEnabled));

    const now = new Date();
    const { dayKey, hourKey, monthKey } = getIstBuckets(now, config.timezone || DEFAULT_TIMEZONE);

    if (options.trigger === "SCHEDULER") {
      if (!config.schedulerEnabled || (config.isPaused && !options.allowWhenPaused)) {
        return {
          executed: false,
          status: "SKIPPED_DISABLED" as const,
          reason: "Lead automation scheduler is paused or disabled by Admin.",
        };
      }
    }

    // Check ONLY actual provider credit availability (zero artificial daily/monthly/hourly caps)
    const quota = await leadUsageService.checkQuota(config, 1, now);
    if (!quota.allowed) {
      await AutomationConfig.updateOne(
        { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
        { $set: { isPaused: true, creditsExhausted: true } },
      );
      return {
        executed: false,
        status: "SKIPPED_QUOTA" as const,
        reason: quota.reason,
        quota,
      };
    }

    const runId = generateRunId();
    const lockAcquired = await this.acquireLock(runId);
    if (!lockAcquired) {
      return {
        executed: false,
        status: "SKIPPED_LOCKED" as const,
        reason: "Another lead automation run is currently in progress.",
      };
    }

    const discoveryCategory: AutomationLeadType =
      options.discoveryCategory ||
      (config.searchMode && config.searchMode !== "ALL"
        ? config.searchMode
        : options.searchEngine === "google_maps"
          ? "RAW_BUSINESS_CONTACT"
          : "RAW_BUSINESS_CONTACT");

    const effectiveEngine: LeadAutomationSearchEngineKey =
      options.searchEngine ||
      (discoveryCategory === "BUYER_REQUIREMENT" ||
      discoveryCategory === "EXPANSION_PROSPECT"
        ? "google"
        : "google_maps");

    let resolvedKeywordOverride = options.keyword?.trim() || undefined;
    if (!resolvedKeywordOverride) {
      const pool =
        discoveryCategory === "BUYER_REQUIREMENT"
          ? config.buyerRequirementKeywords?.length
            ? config.buyerRequirementKeywords
            : DEFAULT_BUYER_REQUIREMENT_KEYWORDS
          : discoveryCategory === "EXPANSION_PROSPECT"
            ? config.expansionKeywords?.length
              ? config.expansionKeywords
              : DEFAULT_EXPANSION_KEYWORDS
            : [];
      if (pool.length > 0) {
        const idx = (config.rotation?.categoryIndex || 0) % pool.length;
        resolvedKeywordOverride = pool[idx];
      }
    }

    const coverage =
      !options.location && !resolvedKeywordOverride
        ? await this.getRotationCoverageSnapshot()
        : EMPTY_COVERAGE;

    const target = this.selectNextRotationTarget(
      config,
      {
        keyword: resolvedKeywordOverride,
        location: options.location,
        searchEngine: effectiveEngine,
      },
      coverage,
    );
    const expandedKeyword = target.keyword.replace(/\{location\}/gi, target.city || target.location);

    await AutomationConfig.updateOne(
      { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
      {
        $set: {
          currentSearchEngine: SEARCH_ENGINE_LABELS[target.searchEngine],
          currentKeyword: expandedKeyword,
          currentLocation: target.location,
          lastAttemptedRunAt: now,
          workerHeartbeatAt: new Date(),
        },
      },
    );

    const runDoc = await AutomationRun.create({
      runId,
      trigger: options.trigger,
      leadType: discoveryCategory,
      provider: providerId,
      searchEngine: target.searchEngine,
      searchEngineLabel: SEARCH_ENGINE_LABELS[target.searchEngine],
      searchKeyword: expandedKeyword,
      searchQuery: `${expandedKeyword} in ${target.location}`,
      searchLocation: target.location,
      dryRun: isDryRun,
      autoImport: shouldAutoImport,
      status: "RUNNING",
      searchesConsumed: 0,
      dayKey,
      hourKey,
      monthKey,
      startedAt: now,
      triggeredById: options.triggeredById || null,
      triggeredByName: options.triggeredByName || "System Scheduler",
    });

    const startedMs = Date.now();
    try {
      const canMultiSearch =
        Boolean(config.multiSearchApproved) &&
        options.trigger === "SCHEDULER" &&
        !isDryRun &&
        !resolvedKeywordOverride &&
        !options.location?.trim();
      const requestedSearches = canMultiSearch
        ? Math.max(1, Math.min(5, Math.floor(Number(config.maxSearchesPerRun || 1))))
        : 1;
      const availableRemaining =
        typeof quota.remainingSearches === "number" ? Math.max(1, quota.remainingSearches) : requestedSearches;
      const plannedSearchCount = Math.max(1, Math.min(requestedSearches, availableRemaining));

      const batchCtx = leadDeduplicationService.createBatchContext();
      const newlyFetchedEligibleDocs: PoolProspectCandidate[] = [];
      const newlyFetchedEligibleIdSet = new Set<string>();
      const fetchedCatCounts = new Map<string, number>();
      const eligibleCatCounts = new Map<string, number>();

      let eligibleCount = 0;
      let duplicateCount = 0;
      let invalidPhoneCount = 0;
      let missingPhoneCount = 0;
      let dncBlockedCount = 0;
      let reviewRequiredCount = 0;
      let importedCount = 0;
      let failedCount = 0;
      let totalResults = 0;
      let totalSearchesConsumed = 0;
      let lastProviderSearchId = "";
      const searchQueries: string[] = [];
      const savedProspects: unknown[] = [];

      let workingConfigObj: Record<string, unknown> =
        (typeof (config as { toObject?: () => Record<string, unknown> }).toObject === "function"
          ? (config as { toObject: () => Record<string, unknown> }).toObject()
          : (config as unknown as Record<string, unknown>));
      let activeTarget = target;
      let activeExpandedKeyword = expandedKeyword;
      let lastTarget = target;
      let lastExpandedKeyword = expandedKeyword;
      let nextRotationToPersist = target.nextRotation;

      for (let searchIdx = 0; searchIdx < plannedSearchCount; searchIdx++) {
        if (searchIdx > 0) {
          workingConfigObj = {
            ...workingConfigObj,
            rotation: nextRotationToPersist,
          };
          const iterCoverage = await this.getRotationCoverageSnapshot();
          activeTarget = this.selectNextRotationTarget(
            workingConfigObj as unknown as IAutomationConfig,
            { searchEngine: effectiveEngine },
            iterCoverage,
          );
          activeExpandedKeyword = activeTarget.keyword.replace(
            /\{location\}/gi,
            activeTarget.city || activeTarget.location,
          );
          nextRotationToPersist = activeTarget.nextRotation;
        }

        let fetchResult;
        try {
          fetchResult = await leadFetchService.fetch(providerId, {
            keyword: activeExpandedKeyword,
            location: activeTarget.location,
            city: activeTarget.city,
            locality: activeTarget.locality,
            country: DEFAULT_TARGET_COUNTRY,
            language: DEFAULT_LANGUAGE,
            searchEngine: activeTarget.searchEngine,
            discoveryCategory,
            resultLimit: 20,
          });
        } catch (fetchErr) {
          if (searchIdx === 0) {
            throw fetchErr;
          }
          // Preserve prospects already collected from earlier searches in this multi-search cycle
          break;
        }

        lastTarget = activeTarget;
        lastExpandedKeyword = activeExpandedKeyword;
        totalSearchesConsumed += fetchResult.searchesConsumed;
        totalResults += fetchResult.prospects.length;
        if (fetchResult.providerSearchId) {
          lastProviderSearchId = fetchResult.providerSearchId;
        }
        if (fetchResult.query) {
          searchQueries.push(fetchResult.query);
        }

        for (const item of fetchResult.prospects) {
          const classification = leadClassificationService.classify(item);
          const validation = leadValidationService.validateProspect(
            item,
            config.locations || [],
          );

          let importStatus: AutomationProspectStatus = validation.status;
          if (classification.verificationStatus === "REJECTED") {
            importStatus = "REVIEW_REQUIRED";
          }
          let dedupeKey: string | undefined;
          let duplicateReason: string | undefined;
          let matchedLeadId = null;
          let matchedSource: string | undefined;

          if (validation.status === "ELIGIBLE" && validation.normalizedPhone) {
            const dedup = await leadDeduplicationService.checkProspect(
              item,
              validation.normalizedPhone,
              batchCtx,
            );
            importStatus = dedup.status;
            dedupeKey = dedup.dedupeKey;
            duplicateReason = dedup.duplicateReason;
            matchedLeadId = dedup.matchedLeadId || null;
            matchedSource = dedup.matchedSource;
          }

          if (importStatus === "ELIGIBLE") eligibleCount++;
          else if (importStatus === "DUPLICATE") duplicateCount++;
          else if (importStatus === "INVALID_PHONE") invalidPhoneCount++;
          else if (importStatus === "MISSING_PHONE") missingPhoneCount++;
          else if (importStatus === "DNC_BLOCKED") dncBlockedCount++;
          else if (importStatus === "REVIEW_REQUIRED") reviewRequiredCount++;

          // Never insert duplicate prospect rows into AutomationProspect (count them on AutomationRun only)
          if (importStatus === "DUPLICATE") {
            continue;
          }

          const fetchedAt = item.fetchedAt || new Date();
          const { dayKey: fetchedDayKey } = getIstBuckets(
            fetchedAt,
            config.timezone || DEFAULT_TIMEZONE,
          );
          const rawBusinessCategory = item.businessCategory || activeExpandedKeyword;
          const normalizedCategory =
            item.normalizedCategory ||
            normalizeBusinessCategory(rawBusinessCategory, item.searchKeyword || activeExpandedKeyword);
          const locDetails = resolveBusinessLocationDetails({
            businessAddress: item.businessAddress,
            city: item.city,
            state: item.state,
            businessLocality: item.businessLocality,
            interestedLocation: classification.interestedLocation,
            searchLocation: item.searchLocation,
          });
          const normalizedLocation = item.normalizedLocation || locDetails.diversityLocationKey;

          try {
            const createdProspect = await AutomationProspect.create({
              provider: item.provider,
              searchEngine: item.searchEngine,
              searchEngineLabel: item.searchEngineLabel,
              runId,
              leadType: classification.leadType,
              leadTypeLabel: classification.leadTypeLabel,
              sourceSubtype: classification.sourceSubtype,
              contactName: item.contactName,
              businessName: item.businessName,
              originalPhone: item.originalPhone,
              publicEnquiryContact: item.publicEnquiryContact || item.originalPhone,
              normalizedPhone: validation.normalizedPhone,
              email: item.email,
              website: item.website,
              businessAddress: item.businessAddress,
              city: locDetails.actualCity || item.city,
              state: item.state,
              businessLocality: locDetails.businessLocality,
              interestedLocation: classification.interestedLocation || undefined,
              businessCategory: rawBusinessCategory,
              normalizedCategory,
              normalizedLocation,
              propertyType: classification.propertyType,
              requirementType: classification.requirementType,
              budgetMin: classification.budgetMin,
              budgetMax: classification.budgetMax,
              requiredArea: classification.requiredArea,
              areaUnit: classification.areaUnit,
              requirementDescription: item.requirementDescription,
              originalSourceUrl: item.originalSourceUrl,
              sourceDomain: item.sourceDomain,
              sourceTitle: item.sourceTitle,
              evidenceExcerpt: item.evidenceExcerpt,
              publishedDate: item.publishedDate,
              classificationReason: classification.classificationReason,
              verificationStatus: classification.verificationStatus,
              placeId: item.placeId,
              dataId: item.dataId,
              cid: item.cid,
              googleMapsUrl: item.googleMapsUrl,
              rating: item.rating,
              reviewCount: item.reviewCount,
              searchKeyword: item.searchKeyword,
              searchLocation: item.searchLocation,
              fetchedAt,
              fetchedDayKey,
              importStatus,
              dedupeKey,
              duplicateReason,
              validationReason: validation.reason,
              matchedLeadId,
              matchedSource,
              rawSummary: item.rawSummary,
            });
            savedProspects.push(createdProspect.toObject());
            fetchedCatCounts.set(
              normalizedCategory,
              (fetchedCatCounts.get(normalizedCategory) || 0) + 1,
            );
            if (importStatus === "ELIGIBLE") {
              eligibleCatCounts.set(
                normalizedCategory,
                (eligibleCatCounts.get(normalizedCategory) || 0) + 1,
              );
              const idStr = createdProspect._id.toString();
              newlyFetchedEligibleIdSet.add(idStr);
              newlyFetchedEligibleDocs.push({
                _id: idStr,
                normalizedCategory,
                normalizedLocation,
                normalizedPhone: validation.normalizedPhone || createdProspect.normalizedPhone,
                placeId: item.placeId,
                verificationStatus: classification.verificationStatus,
                leadType: classification.leadType,
                importStatus,
                businessCategory: rawBusinessCategory,
                searchKeyword: item.searchKeyword,
                city: locDetails.actualCity || item.city,
                businessLocality: locDetails.businessLocality,
                searchLocation: item.searchLocation,
                fetchedAt,
                createdAt: fetchedAt,
              });
            }
          } catch (err: unknown) {
            const isDupKey =
              (err as { code?: number })?.code === 11000 ||
              /E11000/i.test(String((err as Error)?.message || ""));
            if (isDupKey) {
              duplicateCount++;
              eligibleCount = Math.max(0, eligibleCount - (importStatus === "ELIGIBLE" ? 1 : 0));
              // Do not create duplicate fallback documents inside AutomationProspect
            } else {
              failedCount++;
            }
          }
        }
      }

      runDoc.searchesConsumed = totalSearchesConsumed;
      runDoc.providerSearchId = lastProviderSearchId || undefined;
      if (searchQueries.length > 0) {
        runDoc.searchQuery =
          searchQueries.length === 1 ? searchQueries[0] : searchQueries.join(" | ");
      }
      runDoc.searchKeyword = lastExpandedKeyword;
      runDoc.searchLocation = lastTarget.location;
      runDoc.totalResults = totalResults;

      // Include eligible shared contact pool alongside newly fetched eligible records for mixed-category processing
      const includeBacklogPool =
        config.processBacklogPoolOnRun !== false &&
        !resolvedKeywordOverride &&
        !options.location?.trim();
      let backlogPoolDocs: PoolProspectCandidate[] = [];

      if (includeBacklogPool) {
        try {
          const poolQuery = AutomationProspect.find({
            importStatus: "ELIGIBLE",
          });
          const selected =
            typeof poolQuery?.select === "function"
              ? poolQuery.select(
                  "_id normalizedCategory businessCategory searchKeyword normalizedLocation city businessLocality searchLocation normalizedPhone placeId verificationStatus leadType importStatus crmLeadId fetchedAt createdAt",
                )
              : poolQuery;
          const limited =
            typeof selected?.limit === "function" ? selected.limit(2500) : selected;
          const leaned =
            typeof limited?.lean === "function" ? limited.lean() : limited;
          const rawPool = await Promise.resolve(leaned);
          if (Array.isArray(rawPool)) {
            backlogPoolDocs = (rawPool as unknown as Array<Record<string, unknown>>)
              .filter((row) => {
                const idStr = String(row?._id || "");
                if (!idStr || newlyFetchedEligibleIdSet.has(idStr)) return false;
                if (row.crmLeadId) return false;
                if (row.importStatus && row.importStatus !== "ELIGIBLE") return false;
                if (discoveryCategory !== "RAW_BUSINESS_CONTACT") {
                  return row.leadType === discoveryCategory;
                }
                return !row.leadType || row.leadType === "RAW_BUSINESS_CONTACT";
              })
              .map((row) => ({
                _id: String(row._id),
                normalizedCategory: row.normalizedCategory as string | undefined,
                businessCategory: row.businessCategory as string | undefined,
                searchKeyword: row.searchKeyword as string | undefined,
                normalizedLocation: row.normalizedLocation as string | undefined,
                city: row.city as string | undefined,
                businessLocality: row.businessLocality as string | undefined,
                searchLocation: row.searchLocation as string | undefined,
                normalizedPhone: row.normalizedPhone as string | undefined,
                placeId: row.placeId as string | undefined,
                verificationStatus: row.verificationStatus as string | undefined,
                leadType: row.leadType as string | undefined,
                importStatus: (row.importStatus as string | undefined) || "ELIGIBLE",
                fetchedAt: row.fetchedAt as Date | undefined,
                createdAt: row.createdAt as Date | undefined,
              }));
          }
        } catch {
          backlogPoolDocs = [];
        }
      }

      const combinedPoolMap = new Map<
        string,
        PoolProspectCandidate & { normalizedCategory: string; normalizedLocation: string }
      >();
      for (const row of [...newlyFetchedEligibleDocs, ...backlogPoolDocs]) {
        const rowId = String(row._id);
        if (!combinedPoolMap.has(rowId)) {
          const normCat =
            row.normalizedCategory ||
            normalizeBusinessCategory(row.businessCategory, row.searchKeyword);
          const normLoc =
            row.normalizedLocation ||
            resolveBusinessLocationDetails({
              city: row.city,
              businessLocality: row.businessLocality,
              searchLocation: row.searchLocation,
            }).diversityLocationKey;
          combinedPoolMap.set(rowId, {
            _id: rowId,
            normalizedCategory: normCat,
            normalizedLocation: normLoc,
            businessCategory: row.businessCategory,
            searchKeyword: row.searchKeyword,
            city: row.city,
            businessLocality: row.businessLocality,
            searchLocation: row.searchLocation,
            normalizedPhone: row.normalizedPhone,
            placeId: row.placeId,
            verificationStatus: row.verificationStatus,
            leadType: row.leadType,
            importStatus: row.importStatus || "ELIGIBLE",
            fetchedAt: row.fetchedAt,
            createdAt: row.createdAt,
          });
        }
      }

      const combinedPoolCandidates = Array.from(combinedPoolMap.values());
      const importPlan = leadDistributionService.planBalancedImportRounds(
        combinedPoolCandidates,
        {
          minPerCategory: DEFAULT_IMPORT_MIN_PER_CATEGORY,
          maxPerCategory: DEFAULT_IMPORT_MAX_PER_CATEGORY,
          seed: runId,
          existingImportedCategoryCounts: coverage.importedCategoryCounts,
        },
      );

      let newlyFetchedImportedCount = 0;
      let poolBacklogImportedCount = 0;
      const importedCatCounts = new Map<string, number>();
      const importedLocCounts = new Map<string, number>();

      if (shouldAutoImport && importPlan.orderedIds.length > 0) {
        const importSummary = await leadImportService.importSelectedProspects(
          importPlan.orderedIds,
        );
        importedCount = importSummary.imported;
        duplicateCount += importSummary.duplicates;
        dncBlockedCount += importSummary.dncBlocked;
        reviewRequiredCount += importSummary.reviewRequired;
        failedCount += importSummary.failed;

        for (const itemRes of importSummary.results || []) {
          if (itemRes.outcome !== "IMPORTED") continue;
          if (newlyFetchedEligibleIdSet.has(itemRes.prospectId)) {
            newlyFetchedImportedCount++;
          } else {
            poolBacklogImportedCount++;
          }
          const meta = combinedPoolMap.get(itemRes.prospectId);
          if (meta) {
            importedCatCounts.set(
              meta.normalizedCategory,
              (importedCatCounts.get(meta.normalizedCategory) || 0) + 1,
            );
            importedLocCounts.set(
              meta.normalizedLocation,
              (importedLocCounts.get(meta.normalizedLocation) || 0) + 1,
            );
          }
        }
      }

      const allCoveredCatKeys = Array.from(
        new Set<string>([
          ...Array.from(fetchedCatCounts.keys()),
          ...importPlan.eligibleCategories,
          ...Array.from(importedCatCounts.keys()),
        ]),
      );
      const categoriesCovered: CategoryCoverageRunEntry[] = allCoveredCatKeys
        .map((category) => ({
          category,
          label: getNormalizedCategoryLabel(category as NormalizedCategoryGroup),
          fetched: fetchedCatCounts.get(category) || 0,
          eligible:
            importPlan.eligibleCategoryCounts[category] ||
            eligibleCatCounts.get(category) ||
            0,
          imported: importedCatCounts.get(category) || 0,
        }))
        .filter((entry) => entry.imported > 0 || entry.eligible > 0 || entry.fetched > 0)
        .sort(
          (a, b) =>
            b.imported - a.imported ||
            b.eligible - a.eligible ||
            b.fetched - a.fetched,
        );

      const locationsCovered: string[] =
        importedLocCounts.size > 0
          ? Array.from(importedLocCounts.entries())
              .sort((a, b) => b[1] - a[1])
              .map(([location]) => location)
          : (() => {
              const poolLocCounts = new Map<string, number>();
              for (const item of combinedPoolCandidates) {
                poolLocCounts.set(
                  item.normalizedLocation,
                  (poolLocCounts.get(item.normalizedLocation) || 0) + 1,
                );
              }
              return Array.from(poolLocCounts.entries())
                .sort((a, b) => b[1] - a[1])
                .map(([location]) => location);
            })();

      let pendingReviewTotal = reviewRequiredCount;
      try {
        if (typeof AutomationProspect.countDocuments === "function") {
          const counted = await AutomationProspect.countDocuments({
            importStatus: "REVIEW_REQUIRED",
          });
          if (typeof counted === "number") {
            pendingReviewTotal = counted;
          }
        }
      } catch {
        pendingReviewTotal = reviewRequiredCount;
      }

      const skippedCount =
        duplicateCount + invalidPhoneCount + missingPhoneCount + dncBlockedCount + reviewRequiredCount;

      runDoc.eligibleCount = eligibleCount;
      runDoc.importedCount = importedCount;
      runDoc.newlyFetchedCount = savedProspects.length;
      runDoc.poolPreviouslyFetchedEligibleCount = backlogPoolDocs.length;
      runDoc.eligiblePoolAvailableCount = combinedPoolCandidates.length;
      runDoc.newlyFetchedImportedCount = newlyFetchedImportedCount;
      runDoc.poolBacklogImportedCount = poolBacklogImportedCount;
      runDoc.pendingReviewCount = pendingReviewTotal;
      runDoc.categoriesCoveredCount = categoriesCovered.length;
      runDoc.categoriesCovered = categoriesCovered;
      runDoc.locationsCoveredCount = locationsCovered.length;
      runDoc.locationsCovered = locationsCovered;
      runDoc.limitedCategoryDiversity = importPlan.limitedCategoryDiversity;
      runDoc.diversityNote = importPlan.diversityNote || undefined;
      runDoc.duplicateCount = duplicateCount;
      runDoc.skippedCount = skippedCount;
      runDoc.invalidPhoneCount = invalidPhoneCount;
      runDoc.missingPhoneCount = missingPhoneCount;
      runDoc.dncBlockedCount = dncBlockedCount;
      runDoc.reviewRequiredCount = reviewRequiredCount;
      runDoc.failedCount = failedCount;
      runDoc.durationMs = Math.max(0, Date.now() - startedMs);
      runDoc.finishedAt = new Date();
      runDoc.status = failedCount > 0 ? "COMPLETED_WITH_ERRORS" : "COMPLETED";
      await runDoc.save();

      // Free Account API refresh after search to keep real remaining credits exact
      const updatedUsage = await leadFetchService.getUsage(providerId).catch(() => null);
      const nextRemaining =
        typeof updatedUsage?.totalSearchesLeft === "number"
          ? Math.max(0, updatedUsage.totalSearchesLeft)
          : undefined;
      const exhaustedNow = nextRemaining !== undefined && nextRemaining <= 0;

      if (
        options.trigger === "SCHEDULER" &&
        nextRotationToPersist.shuffleBag &&
        (nextRotationToPersist.shuffleCursor || 0) >= nextRotationToPersist.shuffleBag.length
      ) {
        try {
          const freshCoverage = await this.getRotationCoverageSnapshot();
          const preppedConfig = {
            ...config.toObject?.() || config,
            rotation: {
              ...nextRotationToPersist,
              shuffleBag: [],
              shuffleCursor: 0,
              bagCycle: (nextRotationToPersist.bagCycle || 0) + 1,
            },
          } as unknown as IAutomationConfig;
          const nextPreview = this.selectNextRotationTarget(
            preppedConfig,
            { searchEngine: lastTarget.searchEngine },
            freshCoverage,
          );
          if (nextPreview.nextRotation.shuffleBag?.length) {
            nextRotationToPersist = {
              ...nextRotationToPersist,
              shuffleBag: nextPreview.nextRotation.shuffleBag,
              shuffleCursor: 0,
              bagCycle: nextPreview.nextRotation.bagCycle,
            };
          }
        } catch {
          // Non-fatal: next cycle will regenerate cleanly
        }
      }

      await AutomationConfig.updateOne(
        { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
        {
          $set: {
            // Only advance automatic shuffle-bag rotation on scheduled runs (manual Find Leads leaves rotation intact)
            ...(options.trigger === "SCHEDULER" ? { rotation: nextRotationToPersist } : {}),
            currentSearchEngine: null,
            currentKeyword: null,
            currentLocation: null,
            lastSearchEngine: SEARCH_ENGINE_LABELS[lastTarget.searchEngine],
            lastSearchKeyword: lastExpandedKeyword,
            lastSearchLocation: lastTarget.location,
            lastRunAt: runDoc.finishedAt,
            lastSuccessfulRunAt: runDoc.finishedAt,
            lastResultCount: totalResults,
            lastNewProspectsCount: savedProspects.length,
            consecutiveFailures: 0,
            lastSanitizedError: null,
            nextScheduledRunAt: computeNextScheduledRun(
              config.intervalHours || DEFAULT_INTERVAL_HOURS,
              runDoc.finishedAt,
            ),
            lastConnectionError: null,
            creditsExhausted: exhaustedNow,
            ...(exhaustedNow ? { isPaused: true } : {}),
            ...(updatedUsage?.connected
              ? {
                  providerUsageCache: {
                    planName: updatedUsage.planName,
                    searchesPerMonth: updatedUsage.searchesPerMonth,
                    planSearchesLeft: updatedUsage.planSearchesLeft,
                    totalSearchesLeft: nextRemaining,
                    hourlyLimit: updatedUsage.hourlyLimit,
                    nextRenewalDate: updatedUsage.nextRenewalDate,
                    connected: true,
                    checkedAt: updatedUsage.checkedAt,
                  },
                }
              : {}),
          },
        },
      );

      const postQuota = await leadUsageService.checkQuota(
        await this.getOrCreateConfig(),
        1,
      );

      return {
        executed: true,
        status: runDoc.status,
        run: runDoc.toObject(),
        newProspectsCount: savedProspects.length,
        importPlan: {
          roundsCount: importPlan.rounds.length,
          categoriesCount: importPlan.eligibleCategories.length,
          eligiblePoolCount: combinedPoolCandidates.length,
          limitedCategoryDiversity: importPlan.limitedCategoryDiversity,
          diversityNote: importPlan.diversityNote,
        },
        prospects: savedProspects,
        quota: postQuota,
      };
    } catch (err: unknown) {
      const safeMsg = redactSecret(
        err instanceof SerpApiProviderError ? err.message : sanitizeErrorMessage(err),
        env.SERPAPI_API_KEY,
      );
      const isQuotaErr =
        err instanceof SerpApiProviderError && err.code === "QUOTA_EXHAUSTED";
      const isAuthErr =
        err instanceof SerpApiProviderError && err.code === "AUTH_FAILED";
      const isRateLimit =
        err instanceof SerpApiProviderError && err.code === "RATE_LIMITED";

      runDoc.status = "FAILED";
      runDoc.durationMs = Math.max(0, Date.now() - startedMs);
      runDoc.finishedAt = new Date();
      runDoc.errorMessage = safeMsg;
      await runDoc.save();

      await AutomationConfig.updateOne(
        { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
        {
          $inc: { consecutiveFailures: 1 },
          $set: {
            currentSearchEngine: null,
            currentKeyword: null,
            currentLocation: null,
            lastRunAt: runDoc.finishedAt,
            lastSanitizedError: safeMsg,
            nextScheduledRunAt: computeNextScheduledRun(config.intervalHours, runDoc.finishedAt),
            ...(isQuotaErr ? { creditsExhausted: true, isPaused: true } : {}),
            ...(isAuthErr ? { lastConnectionError: safeMsg, isPaused: true } : {}),
            ...(isRateLimit ? { lastConnectionError: safeMsg } : {}),
          },
        },
      );

      return {
        executed: true,
        status: "FAILED" as const,
        reason: safeMsg,
        errorCode: err instanceof SerpApiProviderError ? err.code : "RUN_FAILED",
        run: runDoc.toObject(),
      };
    } finally {
      await this.releaseLock(runId);
    }
  }

  async getProspectById(id: string) {
    const doc = await AutomationProspect.findById(id).lean();
    if (!doc) return null;
    // Backward-compatible display fallback for legacy Phase 1 Google Maps records
    return {
      ...doc,
      leadType: doc.leadType || "RAW_BUSINESS_CONTACT",
      leadTypeLabel: doc.leadTypeLabel || RAW_BUSINESS_UNVERIFIED_LABEL,
      sourceSubtype: doc.sourceSubtype || "EXISTING_BUSINESS_LISTING",
      propertyType: doc.propertyType || "UNKNOWN",
      requirementType: doc.requirementType || "UNKNOWN",
      verificationStatus: doc.verificationStatus || "UNVERIFIED",
    };
  }

  async verifyProspect(
    id: string,
    verificationStatus: AutomationVerificationStatus,
    reason?: string,
    actor?: { id?: string; name?: string },
  ) {
    const doc = await AutomationProspect.findByIdAndUpdate(
      id,
      {
        $set: {
          verificationStatus,
          verifiedAt: verificationStatus === "ADMIN_VERIFIED" ? new Date() : null,
          verifiedById: actor?.id || null,
          verifiedByName: actor?.name || "Admin",
          ...(verificationStatus === "REJECTED" && reason
            ? { rejectionReason: reason.trim() }
            : {}),
        },
      },
      { new: true },
    ).lean();
    return doc;
  }

  async listProspects(query: {
    search?: string;
    status?: string;
    leadType?: string;
    verificationStatus?: string;
    propertyType?: string;
    requirementType?: string;
    hasWebsite?: boolean;
    hasExpansionEvidence?: boolean;
    location?: string;
    category?: string;
    provider?: string;
    searchEngine?: string;
    dateFrom?: string;
    dateTo?: string;
    sortMode?: ProspectSortMode;
    mixSeed?: string;
    snapshotAt?: string;
    preferredPerCategory?: number;
    maxPerCategory?: number;
    page?: number;
    limit?: number;
  }) {
    const filter: Record<string, unknown> = {};
    const andClauses: unknown[] = [];
    if (query.status && query.status !== "ALL") filter.importStatus = query.status;
    if (query.leadType && query.leadType !== "ALL") {
      if (query.leadType === "RAW_BUSINESS_CONTACT") {
        // Backward-compatible: include legacy records without leadType field
        andClauses.push({
          $or: [
            { leadType: "RAW_BUSINESS_CONTACT" },
            { leadType: { $exists: false } },
            { leadType: null },
          ],
        });
      } else {
        filter.leadType = query.leadType;
      }
    }
    if (query.verificationStatus && query.verificationStatus !== "ALL") {
      if (query.verificationStatus === "UNVERIFIED") {
        andClauses.push({
          $or: [
            { verificationStatus: "UNVERIFIED" },
            { verificationStatus: { $exists: false } },
            { verificationStatus: null },
          ],
        });
      } else {
        filter.verificationStatus = query.verificationStatus;
      }
    }
    if (query.propertyType && query.propertyType !== "ALL") {
      filter.propertyType = query.propertyType;
    }
    if (query.requirementType && query.requirementType !== "ALL") {
      filter.requirementType = query.requirementType;
    }
    if (query.hasWebsite === true) {
      filter.website = { $exists: true, $nin: [null, ""] };
    }
    if (query.hasExpansionEvidence === true) {
      andClauses.push({
        $or: [
          { leadType: "EXPANSION_PROSPECT" },
          { evidenceExcerpt: { $exists: true, $nin: [null, ""] } },
        ],
      });
    }
    if (query.location && query.location !== "ALL") {
      const locTrimmed = query.location.trim();
      const locPrimary = locTrimmed.split(",")[0].trim();
      const rxFull = new RegExp(escapeRegex(locTrimmed), "i");
      const rxPrimary = new RegExp(escapeRegex(locPrimary), "i");
      const isSingleToken = !locTrimmed.includes(",");
      andClauses.push({
        $or: [
          { searchLocation: rxFull },
          { normalizedLocation: rxFull },
          { businessLocality: rxPrimary },
          { businessAddress: rxPrimary },
          ...(isSingleToken ? [{ city: rxFull }, { interestedLocation: rxFull }] : []),
        ],
      });
    }
    if (query.category && query.category !== "ALL") {
      const catTrimmed = query.category.trim();
      const upperKey = catTrimmed.toUpperCase().replace(/[\s-]+/g, "_");
      const isCanonicalGroup = upperKey in NORMALIZED_CATEGORY_LABELS;
      if (isCanonicalGroup) {
        const groupKey = upperKey as NormalizedCategoryGroup;
        const labelRx = new RegExp(
          escapeRegex(NORMALIZED_CATEGORY_LABELS[groupKey].split("&")[0].trim()),
          "i",
        );
        andClauses.push({
          $or: [
            { normalizedCategory: groupKey },
            { businessCategory: labelRx },
            { searchKeyword: labelRx },
          ],
        });
      } else {
        const rx = new RegExp(escapeRegex(catTrimmed), "i");
        andClauses.push({
          $or: [
            { businessCategory: rx },
            { searchKeyword: rx },
            { normalizedCategory: rx },
          ],
        });
      }
    }
    if (query.provider && query.provider !== "ALL") filter.provider = query.provider;
    if (query.searchEngine && query.searchEngine !== "ALL") {
      filter.searchEngine = query.searchEngine;
    }
    if (query.dateFrom || query.dateTo) {
      const range: Record<string, Date> = {};
      if (query.dateFrom) {
        const d = new Date(query.dateFrom);
        if (!Number.isNaN(d.getTime())) range.$gte = d;
      }
      if (query.dateTo) {
        const d = new Date(query.dateTo);
        if (!Number.isNaN(d.getTime())) {
          d.setHours(23, 59, 59, 999);
          range.$lte = d;
        }
      }
      if (Object.keys(range).length > 0) filter.fetchedAt = range;
    }
    if (query.search && query.search.trim()) {
      const rx = new RegExp(escapeRegex(query.search.trim()), "i");
      andClauses.push({
        $or: [
          { businessName: rx },
          { contactName: rx },
          { originalPhone: rx },
          { normalizedPhone: rx },
          { businessAddress: rx },
          { businessLocality: rx },
          { city: rx },
          { businessCategory: rx },
          { searchKeyword: rx },
          { searchLocation: rx },
          { evidenceExcerpt: rx },
        ],
      });
    }

    // Optional snapshot boundary to guarantee rock-solid pagination when new contacts arrive mid-review
    let snapshotDate: Date | null = null;
    if (query.snapshotAt) {
      const parsedSnap = new Date(query.snapshotAt);
      if (!Number.isNaN(parsedSnap.getTime())) {
        snapshotDate = parsedSnap;
      }
    }

    const baseFilter: Record<string, unknown> = { ...filter };
    if (andClauses.length > 0) {
      baseFilter.$and = andClauses;
    }

    const activeFilter: Record<string, unknown> = snapshotDate
      ? {
          ...filter,
          $and: [
            ...andClauses,
            {
              $or: [
                { createdAt: { $lte: snapshotDate } },
                { createdAt: { $exists: false } },
              ],
            },
          ],
        }
      : baseFilter;

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;
    const sortMode: ProspectSortMode = query.sortMode || "MIXED";

    let rawItems: any[] = [];
    let total = 0;

    if (sortMode === "LATEST" || sortMode === "OLDEST") {
      const dir = sortMode === "OLDEST" ? 1 : -1;
      const [docs, count] = await Promise.all([
        AutomationProspect.find(activeFilter)
          .sort({ fetchedAt: dir, createdAt: dir, _id: dir })
          .skip(skip)
          .limit(limit)
          .lean(),
        AutomationProspect.countDocuments(activeFilter),
      ]);
      rawItems = docs;
      total = count;
    } else {
      const cursor: any = AutomationProspect.find(activeFilter);
      const projection =
        "_id businessCategory searchKeyword normalizedCategory businessAddress city state businessLocality interestedLocation searchLocation normalizedLocation fetchedAt createdAt";
      const allLightDocs: any[] = await (typeof cursor.select === "function"
        ? cursor.select(projection).lean()
        : cursor.lean());

      // Handle canonical category group filter cleanly even on legacy un-migrated records
      let effectiveLightDocs = allLightDocs;
      if (query.category && query.category !== "ALL") {
        const upperKey = query.category.trim().toUpperCase().replace(/[\s-]+/g, "_");
        if (upperKey in NORMALIZED_CATEGORY_LABELS) {
          effectiveLightDocs = allLightDocs.filter(
            (d) =>
              (d.normalizedCategory ||
                normalizeBusinessCategory(d.businessCategory, d.searchKeyword)) === upperKey,
          );
        }
      }

      total = effectiveLightDocs.length;
      if (total > 0) {
        const orderedIds = leadDistributionService.orderProspectIds(effectiveLightDocs, {
          sortMode,
          pageSize: limit,
          preferredPerCategory: query.preferredPerCategory ?? DEFAULT_MIXED_PREFERRED_PER_CATEGORY,
          maxPerCategory: query.maxPerCategory ?? DEFAULT_MIXED_MAX_PER_CATEGORY,
          seed: query.mixSeed || "neuways_default_mix_seed",
        });
        const pageIds = orderedIds.slice(skip, skip + limit);
        if (pageIds.length > 0) {
          const alreadyFull =
            typeof cursor.select !== "function" ||
            effectiveLightDocs.every((d) => typeof d.businessName === "string");
          if (alreadyFull) {
            const byId = new Map(effectiveLightDocs.map((d) => [String(d._id), d]));
            rawItems = pageIds.map((id) => byId.get(id)).filter(Boolean);
          } else {
            const hydrated: any[] = await AutomationProspect.find({
              _id: { $in: pageIds },
            }).lean();
            const byId = new Map(hydrated.map((d) => [String(d._id), d]));
            rawItems = pageIds.map((id) => byId.get(id)).filter(Boolean);
          }
        }
      }
    }

    let newContactsAvailable = 0;
    if (snapshotDate) {
      newContactsAvailable = await AutomationProspect.countDocuments({
        ...baseFilter,
        createdAt: { $gt: snapshotDate },
      }).catch(() => 0);
    }

    // Backward-compatible enrichment for all existing records (preserving original provider fields)
    const items = rawItems.map((doc) => {
      const normCat =
        doc.normalizedCategory ||
        normalizeBusinessCategory(doc.businessCategory, doc.searchKeyword);
      const locInfo = resolveBusinessLocationDetails({
        businessAddress: doc.businessAddress,
        city: doc.city,
        state: doc.state,
        businessLocality: doc.businessLocality,
        interestedLocation: doc.interestedLocation,
        searchLocation: doc.searchLocation,
      });
      return {
        ...doc,
        leadType: doc.leadType || "RAW_BUSINESS_CONTACT",
        leadTypeLabel: doc.leadTypeLabel || RAW_BUSINESS_UNVERIFIED_LABEL,
        sourceSubtype: doc.sourceSubtype || "EXISTING_BUSINESS_LISTING",
        propertyType: doc.propertyType || "UNKNOWN",
        requirementType: doc.requirementType || "UNKNOWN",
        verificationStatus: doc.verificationStatus || "UNVERIFIED",
        normalizedCategory: normCat,
        normalizedCategoryLabel: getNormalizedCategoryLabel(
          normCat as NormalizedCategoryGroup,
        ),
        businessLocality: doc.businessLocality || locInfo.businessLocality,
        actualLocationLabel: locInfo.actualLocationLabel,
        normalizedLocation: doc.normalizedLocation || locInfo.diversityLocationKey,
      };
    });

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      sortMode,
      newContactsAvailable,
    };
  }

  async listRuns(query: { page?: number; limit?: number; status?: string }) {
    const filter: Record<string, unknown> = {};
    if (query.status && query.status !== "ALL") filter.status = query.status;

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(50, Number(query.limit) || 15));
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      AutomationRun.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      AutomationRun.countDocuments(filter),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  private async getAutoImportEligibleCandidates(): Promise<PoolProspectCandidate[]> {
    const query = AutomationProspect.find({
      importStatus: "ELIGIBLE",
      crmLeadId: null,
      inAutomationPool: { $ne: true },
      conversionStatus: { $ne: "CONVERTED" },
    });
    const selected =
      typeof query?.select === "function"
        ? query.select(
            "_id normalizedCategory businessCategory searchKeyword normalizedLocation city businessLocality searchLocation normalizedPhone placeId verificationStatus leadType importStatus crmLeadId inAutomationPool conversionStatus fetchedAt createdAt",
          )
        : query;
    const limited = typeof selected?.limit === "function" ? selected.limit(5000) : selected;
    const leaned = typeof limited?.lean === "function" ? limited.lean() : limited;
    const rawRows = await Promise.resolve(leaned);
    if (!Array.isArray(rawRows)) return [];

    const candidates: PoolProspectCandidate[] = [];
    for (const row of rawRows as unknown as Array<Record<string, unknown>>) {
      const id = String(row?._id || "").trim();
      if (!id || row.crmLeadId || row.inAutomationPool === true) continue;
      if (row.conversionStatus === "CONVERTED") continue;
      if (row.importStatus && row.importStatus !== "ELIGIBLE") continue;
      const normPhone =
        typeof row.normalizedPhone === "string" ? row.normalizedPhone.trim() : "";
      if (!normPhone) continue;
      const verStatus = String(row.verificationStatus || "UNVERIFIED").toUpperCase();
      if (verStatus === "REJECTED" || verStatus === "EXPIRED") continue;
      const leadType = String(row.leadType || "RAW_BUSINESS_CONTACT");
      if (
        (leadType === "BUYER_REQUIREMENT" || leadType === "EXPANSION_PROSPECT") &&
        verStatus !== "ADMIN_VERIFIED"
      ) {
        continue;
      }
      candidates.push({
        _id: id,
        normalizedCategory: row.normalizedCategory as string | undefined,
        businessCategory: row.businessCategory as string | undefined,
        searchKeyword: row.searchKeyword as string | undefined,
        normalizedLocation: row.normalizedLocation as string | undefined,
        city: row.city as string | undefined,
        businessLocality: row.businessLocality as string | undefined,
        searchLocation: row.searchLocation as string | undefined,
        normalizedPhone: normPhone,
        placeId: row.placeId as string | undefined,
        verificationStatus: verStatus,
        leadType,
        importStatus: "ELIGIBLE",
        fetchedAt: row.fetchedAt as Date | undefined,
        createdAt: row.createdAt as Date | undefined,
      });
    }
    return candidates;
  }

  private async getAutoImportEligibleCount(): Promise<number> {
    const candidates = await this.getAutoImportEligibleCandidates();
    return candidates.length;
  }

  /**
   * Starts non-blocking balanced backlog processing for currently eligible contacts.
   * Guarded by single-flight `backlogImportPromise` and cooperative record-boundary
   * cancellation so toggling Auto Import OFF halts remaining records safely.
   */
  private startBacklogAutoImportJob(
    candidates: PoolProspectCandidate[],
    seedKey: string,
  ): { started: boolean; progress: BacklogAutoImportProgress } {
    if (this.backlogImportPromise || this.backlogAutoImportProgress.inProgress) {
      return { started: false, progress: this.getBacklogAutoImportProgress() };
    }

    const plan = leadDistributionService.planBalancedImportRounds(candidates, {
      minPerCategory: DEFAULT_IMPORT_MIN_PER_CATEGORY,
      maxPerCategory: DEFAULT_IMPORT_MAX_PER_CATEGORY,
      seed: seedKey,
    });
    const orderedIds = plan.orderedIds;

    if (orderedIds.length === 0) {
      this.backlogAutoImportProgress = {
        jobId: null,
        inProgress: false,
        status: "COMPLETED",
        totalEligible: 0,
        processed: 0,
        imported: 0,
        duplicates: 0,
        dncBlocked: 0,
        reviewRequired: 0,
        failed: 0,
        skipped: 0,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        message: "No eligible business contacts pending addition to the Automation Leads pool.",
      };
      return { started: false, progress: this.getBacklogAutoImportProgress() };
    }

    const jobId = `auto_backlog_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const startedAt = new Date().toISOString();
    this.backlogAutoImportCancelRequested = false;
    this.backlogAutoImportProgress = {
      jobId,
      inProgress: true,
      status: "RUNNING",
      totalEligible: orderedIds.length,
      processed: 0,
      imported: 0,
      duplicates: 0,
      dncBlocked: 0,
      reviewRequired: 0,
      failed: 0,
      skipped: 0,
      startedAt,
      finishedAt: null,
      message: `Adding eligible contacts to Automation Pool... 0 of ${orderedIds.length}`,
    };

    const runPromise = (async () => {
      try {
        const result = await leadImportService.importSelectedProspects(orderedIds, {
          shouldContinue: async () => {
            if (this.backlogAutoImportCancelRequested) return false;
            try {
              const q = AutomationConfig.findOne({ configKey: DEFAULT_AUTOMATION_CONFIG_KEY });
              const sel = typeof q?.select === "function" ? q.select("autoImportEnabled") : q;
              const leaned = typeof sel?.lean === "function" ? sel.lean() : sel;
              const freshCfg = (await Promise.resolve(leaned)) as {
                autoImportEnabled?: boolean;
              } | null;
              if (freshCfg && freshCfg.autoImportEnabled === false) {
                this.backlogAutoImportCancelRequested = true;
                return false;
              }
            } catch {
              // Keep in-process cancel flag authoritative if lightweight poll fails
            }
            return !this.backlogAutoImportCancelRequested;
          },
          onProgress: ({ processed, total, summary }) => {
            this.backlogAutoImportProgress = {
              ...this.backlogAutoImportProgress,
              processed,
              totalEligible: total,
              imported: summary.imported,
              duplicates: summary.duplicates,
              dncBlocked: summary.dncBlocked,
              reviewRequired: summary.reviewRequired,
              failed: summary.failed,
              skipped: summary.skipped,
              message: `Adding eligible contacts to Automation Pool... ${processed} of ${total}`,
            };
          },
        });

        const finishedAt = new Date().toISOString();
        const stopped = Boolean(result.stoppedEarly || this.backlogAutoImportCancelRequested);
        const dupTotal = result.duplicates + result.dncBlocked;
        const msgParts = [`${result.imported} contact(s) added to the Automation Leads pool. Zero CRM enquiries created.`];
        if (dupTotal > 0) msgParts.push(`${dupTotal} duplicates/DNC skipped.`);
        if (result.failed > 0) msgParts.push(`${result.failed} failed.`);

        this.backlogAutoImportProgress = {
          jobId,
          inProgress: false,
          status: stopped ? "STOPPED" : "COMPLETED",
          totalEligible: orderedIds.length,
          processed: result.results.length,
          imported: result.imported,
          duplicates: result.duplicates,
          dncBlocked: result.dncBlocked,
          reviewRequired: result.reviewRequired,
          failed: result.failed,
          skipped: result.skipped,
          startedAt,
          finishedAt,
          message: stopped
            ? `Auto Add to Automation Pool stopped at safe boundary. ${result.imported} contact(s) added before stopping.`
            : msgParts.join(" "),
        };
      } catch (err: unknown) {
        this.backlogAutoImportProgress = {
          ...this.backlogAutoImportProgress,
          inProgress: false,
          status: "STOPPED",
          finishedAt: new Date().toISOString(),
          message: sanitizeErrorMessage(err),
        };
      } finally {
        this.backlogImportPromise = null;
      }
    })();

    this.backlogImportPromise = runPromise;
    return { started: true, progress: this.getBacklogAutoImportProgress() };
  }

  async triggerEligibleBacklogImportIfNeeded(actor?: { id?: string; name?: string }) {
    const config = await this.getOrCreateConfig();
    if (!config.autoImportEnabled || !config.schedulerEnabled || config.isPaused) {
      return { started: false, progress: this.getBacklogAutoImportProgress() };
    }
    const candidates = await this.getAutoImportEligibleCandidates();
    return this.startBacklogAutoImportJob(
      candidates,
      `backlog_${actor?.id || "admin"}_${Date.now()}`,
    );
  }

  /**
   * Authoritative Admin Auto-Import toggle:
   * - Persists `autoImportEnabled` in MongoDB (consumes 0 SerpApi credits).
   * - When enabling while automation is running, immediately processes existing
   *   eligible backlog through balanced round-robin CRM import.
   * - When disabling, immediately stops remaining backlog processing at the next
   *   safe record boundary while keeping business lead fetching active.
   */
  async toggleAutoImport(
    enabled: boolean,
    actor?: { id?: string; name?: string },
  ) {
    const config = await this.getOrCreateConfig();
    config.autoImportEnabled = enabled;
    config.autoImportByCategory = {
      BUYER_REQUIREMENT: Boolean(config.autoImportByCategory?.BUYER_REQUIREMENT),
      EXPANSION_PROSPECT: Boolean(config.autoImportByCategory?.EXPANSION_PROSPECT),
      RAW_BUSINESS_CONTACT: enabled,
    };
    if (enabled && config.dryRunMode) {
      config.dryRunMode = false;
    }
    if (actor?.id) config.updatedById = actor.id;
    if (actor?.name) config.updatedByName = actor.name;
    await config.save();

    if (!enabled) {
      this.backlogAutoImportCancelRequested = true;
      return {
        autoImportEnabled: false,
        isAutomationRunning: Boolean(config.schedulerEnabled && !config.isPaused),
        startedBacklogImport: false,
        eligibleCount: await this.getAutoImportEligibleCount().catch(() => 0),
        backlogImport: this.getBacklogAutoImportProgress(),
        config: this.serializeConfig(config),
        liveStatus: {
          ...this.buildLiveStatusSnapshot(config),
          autoImportProgress: this.getBacklogAutoImportProgress(),
        },
        message: "Auto Add to Automation Pool disabled. Business lead fetching will continue for manual review.",
      };
    }

    this.backlogAutoImportCancelRequested = false;
    const isAutomationRunning = Boolean(config.schedulerEnabled && !config.isPaused);
    const candidates = await this.getAutoImportEligibleCandidates();

    if (!isAutomationRunning) {
      return {
        autoImportEnabled: true,
        isAutomationRunning: false,
        startedBacklogImport: false,
        eligibleCount: candidates.length,
        backlogImport: this.getBacklogAutoImportProgress(),
        config: this.serializeConfig(config),
        liveStatus: {
          ...this.buildLiveStatusSnapshot(config),
          autoImportProgress: this.getBacklogAutoImportProgress(),
        },
        message:
          candidates.length > 0
            ? `Auto Add to Automation Pool enabled. ${candidates.length} eligible business contacts will be added to the Automation Leads pool when automation is resumed. Zero CRM enquiries will be created.`
            : "Auto Add to Automation Pool enabled. Eligible contacts will be added to the Automation Leads pool when automation is resumed.",
      };
    }

    const started = this.startBacklogAutoImportJob(
      candidates,
      `toggle_${actor?.id || "admin"}_${Date.now()}`,
    );

    return {
      autoImportEnabled: true,
      isAutomationRunning: true,
      startedBacklogImport: started.started,
      eligibleCount: candidates.length,
      backlogImport: started.progress,
      config: this.serializeConfig(config),
      liveStatus: {
        ...this.buildLiveStatusSnapshot(config),
        autoImportProgress: started.progress,
      },
      message: started.started
        ? `Auto Add to Automation Pool enabled. Processing ${candidates.length} eligible business contacts (zero CRM enquiries created).`
        : "Auto Add to Automation Pool enabled. Future eligible contacts will be added to the Automation Leads pool automatically.",
    };
  }

  private async getAssignedAutomationEnquiryIds(): Promise<Types.ObjectId[]> {
    if (typeof (Enquiry as any).distinct !== "function") return [];
    const isConnected =
      Boolean((Enquiry as any).db?.readyState === 1) &&
      Boolean((Enquiry as any).db?.db);
    if (!isConnected) return [];
    try {
      const ids = (await Enquiry.distinct("_id", {
        assignedTo: { $ne: null },
        $or: [
          { leadOrigin: "AUTOMATION" },
          { "automationMetadata.provider": { $type: "string", $ne: "" } },
          { source: /^(serpapi|outscraper|apify)$/i },
          { unassignedReason: /^lead automation/i },
        ],
      })) as unknown[];
      return (ids || [])
        .map((id) => String(id || ""))
        .filter((id) => Types.ObjectId.isValid(id))
        .map((id) => new Types.ObjectId(id));
    } catch {
      return [];
    }
  }

  private buildCallingPoolFilter(query: {
    search?: string;
    category?: string;
    location?: string;
    provider?: string;
    searchEngine?: string;
    verificationStatus?: string;
    conversionStatus?: string;
    dateFrom?: string;
    dateTo?: string;
    poolDateFrom?: string;
    poolDateTo?: string;
    excludeIneligibleForDistribution?: boolean;
    excludedAssignedCrmIds?: Types.ObjectId[];
  }): Record<string, unknown> {
    const andClauses: unknown[] = [
      {
        $or: [
          { inAutomationPool: true },
          { importStatus: "IMPORTED" },
        ],
      },
      {
        importStatus: {
          $nin: ["DNC_BLOCKED", "INVALID_PHONE", "MISSING_PHONE"],
        },
      },
    ];
    if (
      Array.isArray(query.excludedAssignedCrmIds) &&
      query.excludedAssignedCrmIds.length > 0
    ) {
      andClauses.push({
        crmLeadId: { $nin: query.excludedAssignedCrmIds },
      });
    }

    if (query.excludeIneligibleForDistribution) {
      andClauses.push({
        verificationStatus: { $nin: ["REJECTED", "EXPIRED"] },
      });
      andClauses.push({
        conversionStatus: { $ne: "CONVERTED" },
      });
    } else {
      const convFilter = String(query.conversionStatus || "UNCONVERTED")
        .trim()
        .toUpperCase();
      if (convFilter === "CONVERTED") {
        andClauses.push({ conversionStatus: "CONVERTED" });
      } else if (convFilter !== "ALL") {
        andClauses.push({ conversionStatus: { $ne: "CONVERTED" } });
      }
    }

    if (query.verificationStatus && query.verificationStatus !== "ALL") {
      const vs = query.verificationStatus.trim().toUpperCase();
      if (vs === "UNVERIFIED") {
        andClauses.push({
          $or: [
            { verificationStatus: "UNVERIFIED" },
            { verificationStatus: { $exists: false } },
            { verificationStatus: null },
          ],
        });
      } else {
        andClauses.push({ verificationStatus: vs });
      }
    }

    if (query.provider && query.provider !== "ALL") {
      andClauses.push({
        provider: new RegExp(`^${escapeRegex(query.provider.trim())}$`, "i"),
      });
    }

    if (query.searchEngine && query.searchEngine !== "ALL") {
      const engVal = query.searchEngine.trim();
      if (engVal === "google_maps" || /^google\s*maps$/i.test(engVal)) {
        andClauses.push({
          $or: [{ searchEngine: "google_maps" }, { searchEngineLabel: /^google\s*maps$/i }],
        });
      } else if (engVal === "google" || /^google\s*search$/i.test(engVal)) {
        andClauses.push({
          $or: [{ searchEngine: "google" }, { searchEngineLabel: /^google\s*search$/i }],
        });
      } else {
        const engRx = new RegExp(escapeRegex(engVal), "i");
        andClauses.push({
          $or: [{ searchEngine: engRx }, { searchEngineLabel: engRx }],
        });
      }
    }

    if (query.category && query.category !== "ALL") {
      const catTrimmed = query.category.trim();
      const upperKey = catTrimmed.toUpperCase().replace(/[\s-]+/g, "_");
      if (upperKey in NORMALIZED_CATEGORY_LABELS) {
        const groupKey = upperKey as NormalizedCategoryGroup;
        const labelRx = new RegExp(
          escapeRegex(NORMALIZED_CATEGORY_LABELS[groupKey].split("&")[0].trim()),
          "i",
        );
        andClauses.push({
          $or: [
            { normalizedCategory: groupKey },
            { businessCategory: labelRx },
            { searchKeyword: labelRx },
          ],
        });
      } else {
        const rx = new RegExp(escapeRegex(catTrimmed), "i");
        andClauses.push({
          $or: [
            { businessCategory: rx },
            { searchKeyword: rx },
            { normalizedCategory: rx },
          ],
        });
      }
    }

    if (query.location && query.location !== "ALL") {
      const locTrimmed = query.location.trim();
      const locPrimary = locTrimmed.split(",")[0].trim();
      const rxFull = new RegExp(escapeRegex(locTrimmed), "i");
      const rxPrimary = new RegExp(escapeRegex(locPrimary), "i");
      andClauses.push({
        $or: [
          { searchLocation: rxFull },
          { normalizedLocation: rxFull },
          { businessLocality: rxPrimary },
          { businessAddress: rxPrimary },
          { city: rxFull },
          { interestedLocation: rxFull },
        ],
      });
    }

    if (query.dateFrom || query.dateTo) {
      const range: Record<string, Date> = {};
      if (query.dateFrom) {
        const d = new Date(query.dateFrom);
        if (!Number.isNaN(d.getTime())) range.$gte = d;
      }
      if (query.dateTo) {
        const d = new Date(query.dateTo);
        if (!Number.isNaN(d.getTime())) {
          d.setHours(23, 59, 59, 999);
          range.$lte = d;
        }
      }
      if (Object.keys(range).length > 0) andClauses.push({ fetchedAt: range });
    }

    if (query.poolDateFrom || query.poolDateTo) {
      const range: Record<string, Date> = {};
      if (query.poolDateFrom) {
        const d = new Date(query.poolDateFrom);
        if (!Number.isNaN(d.getTime())) range.$gte = d;
      }
      if (query.poolDateTo) {
        const d = new Date(query.poolDateTo);
        if (!Number.isNaN(d.getTime())) {
          d.setHours(23, 59, 59, 999);
          range.$lte = d;
        }
      }
      if (Object.keys(range).length > 0) {
        andClauses.push({
          $or: [
            { addedToPoolAt: range },
            { addedToPoolAt: null, importedAt: range },
            { addedToPoolAt: { $exists: false }, importedAt: range },
          ],
        });
      }
    }

    if (query.search && query.search.trim()) {
      const term = query.search.trim();
      const rx = new RegExp(escapeRegex(term), "i");
      const searchOr: Array<Record<string, unknown>> = [
        { businessName: rx },
        { contactName: rx },
        { originalPhone: rx },
        { normalizedPhone: rx },
        { email: rx },
        { businessAddress: rx },
        { businessLocality: rx },
        { city: rx },
        { businessCategory: rx },
        { searchKeyword: rx },
        { searchLocation: rx },
      ];
      const digitsOnly = term.replace(/\D/g, "");
      if (digitsOnly.length >= 3) {
        const digitsRx = new RegExp(escapeRegex(digitsOnly), "i");
        searchOr.push({ originalPhone: digitsRx }, { normalizedPhone: digitsRx });
      }
      andClauses.push({ $or: searchOr });
    }

    return { $and: andClauses };
  }

  private enrichCallingPoolDoc(doc: Record<string, any>) {
    const normCat =
      doc.normalizedCategory ||
      normalizeBusinessCategory(doc.businessCategory, doc.searchKeyword);
    const locInfo = resolveBusinessLocationDetails({
      businessAddress: doc.businessAddress,
      city: doc.city,
      state: doc.state,
      businessLocality: doc.businessLocality,
      interestedLocation: doc.interestedLocation,
      searchLocation: doc.searchLocation,
    });
    return {
      ...doc,
      id: String(doc._id || doc.id || ""),
      leadType: doc.leadType || "RAW_BUSINESS_CONTACT",
      leadTypeLabel: doc.leadTypeLabel || RAW_BUSINESS_UNVERIFIED_LABEL,
      sourceSubtype: doc.sourceSubtype || "EXISTING_BUSINESS_LISTING",
      propertyType: doc.propertyType || "UNKNOWN",
      requirementType: doc.requirementType || "UNKNOWN",
      verificationStatus: doc.verificationStatus || "UNVERIFIED",
      conversionStatus: doc.conversionStatus === "CONVERTED" ? "CONVERTED" : "UNCONVERTED",
      normalizedCategory: normCat,
      normalizedCategoryLabel: getNormalizedCategoryLabel(
        normCat as NormalizedCategoryGroup,
      ),
      businessLocality: doc.businessLocality || locInfo.businessLocality,
      actualLocationLabel: locInfo.actualLocationLabel,
      normalizedLocation: doc.normalizedLocation || locInfo.diversityLocationKey,
    };
  }

  async getCallingPoolCount(): Promise<{
    total: number;
    unconverted: number;
    converted: number;
  }> {
    const excludedAssignedCrmIds = await this.getAssignedAutomationEnquiryIds();
    const basePoolFilter: Record<string, unknown> = {
      $or: [{ inAutomationPool: true }, { importStatus: "IMPORTED" }],
      importStatus: { $nin: ["DNC_BLOCKED", "INVALID_PHONE", "MISSING_PHONE"] },
      ...(excludedAssignedCrmIds.length > 0
        ? { crmLeadId: { $nin: excludedAssignedCrmIds } }
        : {}),
    };
    const [unconverted, converted] = await Promise.all([
      AutomationProspect.countDocuments({
        ...basePoolFilter,
        conversionStatus: { $ne: "CONVERTED" },
      }),
      AutomationProspect.countDocuments({
        ...basePoolFilter,
        conversionStatus: "CONVERTED",
      }),
    ]);
    return {
      total: unconverted + converted,
      unconverted,
      converted,
    };
  }

  async listCallingPool(query: {
    search?: string;
    category?: string;
    location?: string;
    provider?: string;
    searchEngine?: string;
    verificationStatus?: string;
    conversionStatus?: string;
    dateFrom?: string;
    dateTo?: string;
    poolDateFrom?: string;
    poolDateTo?: string;
    sortMode?: ProspectSortMode;
    mixSeed?: string;
    page?: number;
    limit?: number;
  }) {
    const excludedAssignedCrmIds = await this.getAssignedAutomationEnquiryIds();
    const activeFilter = this.buildCallingPoolFilter({
      ...query,
      excludeIneligibleForDistribution: false,
      excludedAssignedCrmIds,
    });
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;
    const sortMode: ProspectSortMode = query.sortMode || "MIXED";

    const [poolCounts, rawResult] = await Promise.all([
      this.getCallingPoolCount().catch(() => ({ total: 0, unconverted: 0, converted: 0 })),
      (async () => {
        if (sortMode === "LATEST" || sortMode === "OLDEST") {
          const dir = sortMode === "OLDEST" ? 1 : -1;
          const [docs, count] = await Promise.all([
            AutomationProspect.find(activeFilter)
              .sort({ fetchedAt: dir, addedToPoolAt: dir, createdAt: dir, _id: dir })
              .skip(skip)
              .limit(limit)
              .lean(),
            AutomationProspect.countDocuments(activeFilter),
          ]);
          return { docs: docs as Record<string, any>[], total: count };
        }

        const cursor: any = AutomationProspect.find(activeFilter);
        const projection =
          "_id businessCategory searchKeyword normalizedCategory businessAddress city state businessLocality interestedLocation searchLocation normalizedLocation fetchedAt createdAt addedToPoolAt";
        const allLightDocs: any[] = await (typeof cursor.select === "function"
          ? cursor.select(projection).lean()
          : cursor.lean());

        const total = allLightDocs.length;
        if (total === 0) return { docs: [], total: 0 };

        const orderedIds = leadDistributionService.orderProspectIds(allLightDocs, {
          sortMode,
          pageSize: limit,
          preferredPerCategory: DEFAULT_MIXED_PREFERRED_PER_CATEGORY,
          maxPerCategory: DEFAULT_MIXED_MAX_PER_CATEGORY,
          seed: query.mixSeed || "neuways_pool_mix_seed",
        });
        const pageIds = orderedIds.slice(skip, skip + limit);
        if (pageIds.length === 0) return { docs: [], total };

        const alreadyFull =
          typeof cursor.select !== "function" ||
          allLightDocs.every((d) => typeof d.businessName === "string");
        if (alreadyFull) {
          const byId = new Map(allLightDocs.map((d) => [String(d._id), d]));
          return {
            docs: pageIds.map((id) => byId.get(id)).filter(Boolean) as Record<string, any>[],
            total,
          };
        }
        const hydrated: any[] = await AutomationProspect.find({
          _id: { $in: pageIds },
        }).lean();
        const byId = new Map(hydrated.map((d) => [String(d._id), d]));
        return {
          docs: pageIds.map((id) => byId.get(id)).filter(Boolean) as Record<string, any>[],
          total,
        };
      })(),
    ]);

    return {
      items: rawResult.docs.map((doc) => this.enrichCallingPoolDoc(doc)),
      total: rawResult.total,
      poolTotal: poolCounts.unconverted,
      convertedTotal: poolCounts.converted,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(rawResult.total / limit)),
      sortMode,
    };
  }

  private async fetchCallingPoolRowsForDistribution(params: {
    scope: "all" | "filtered" | "selected";
    selectedIds?: string[];
    filters?: {
      search?: string;
      category?: string;
      location?: string;
      provider?: string;
      searchEngine?: string;
      verificationStatus?: string;
      dateFrom?: string;
      dateTo?: string;
      poolDateFrom?: string;
      poolDateTo?: string;
    };
  }): Promise<Record<string, any>[]> {
    const scope = params.scope || "all";
    const excludedAssignedCrmIds = await this.getAssignedAutomationEnquiryIds();
    const filterClauses: Record<string, unknown>[] = [
      this.buildCallingPoolFilter({
        ...(scope === "filtered" ? params.filters || {} : {}),
        excludeIneligibleForDistribution: true,
        excludedAssignedCrmIds,
      }),
    ];

    if (scope === "selected") {
      const validIds = Array.from(
        new Set(
          (params.selectedIds || [])
            .map((id) => String(id || "").trim())
            .filter((id) => Types.ObjectId.isValid(id)),
        ),
      ).map((id) => new Types.ObjectId(id));
      if (validIds.length === 0) return [];
      filterClauses.push({ _id: { $in: validIds } });
    }

    const q: any = AutomationProspect.find(
      filterClauses.length === 1 ? filterClauses[0] : { $and: filterClauses },
    );
    const sorted =
      typeof q?.sort === "function" ? q.sort({ fetchedAt: -1, createdAt: -1, _id: -1 }) : q;
    const limited = typeof sorted?.limit === "function" ? sorted.limit(10000) : sorted;
    const rows = (await (typeof limited?.lean === "function" ? limited.lean() : limited)) as
      | Record<string, any>[]
      | null;
    if (!Array.isArray(rows) || rows.length === 0) return [];

    // Extra safety check: exclude any DNC-restricted or converted contact even if stale
    return rows
      .filter((r) => {
        if (!r) return false;
        if (r.conversionStatus === "CONVERTED") return false;
        if (
          r.importStatus === "DNC_BLOCKED" ||
          r.importStatus === "INVALID_PHONE" ||
          r.importStatus === "MISSING_PHONE"
        ) {
          return false;
        }
        if (r.verificationStatus === "REJECTED" || r.verificationStatus === "EXPIRED") {
          return false;
        }
        return true;
      })
      .map((r) => this.enrichCallingPoolDoc(r));
  }

  async exportCallingPoolExcel(params: {
    scope: "all" | "filtered" | "selected";
    selectedIds?: string[];
    filters?: {
      search?: string;
      category?: string;
      location?: string;
      provider?: string;
      searchEngine?: string;
      verificationStatus?: string;
      dateFrom?: string;
      dateTo?: string;
      poolDateFrom?: string;
      poolDateTo?: string;
    };
  }): Promise<{ buffer: Buffer; exportedCount: number; filename: string }> {
    const rows = await this.fetchCallingPoolRowsForDistribution(params);
    const headers = [
      "Serial Number",
      "Business Name",
      "Mobile Number",
      "Email",
      "Business Category",
      "Location",
      "Address",
      "Website",
      "Source Platform",
      "Provider",
      "Fetched Date",
    ];

    const sheetData: Array<Array<string | number>> = [headers];
    rows.forEach((doc, idx) => {
      const locationStr = [doc.businessLocality, doc.city, doc.state]
        .filter((v) => typeof v === "string" && v.trim())
        .filter((v, i, arr) => arr.indexOf(v) === i)
        .join(", ") || doc.actualLocationLabel || doc.searchLocation || "";
      const rawPhone = String(doc.originalPhone || doc.normalizedPhone || "").trim();
      const fetchedStr = doc.fetchedAt
        ? formatIstDateForExport(new Date(doc.fetchedAt))
        : "";
      sheetData.push([
        idx + 1,
        sanitizeExcelFormulaCell(doc.businessName || ""),
        // Stored strictly as text cell (`t: "s"`) below to prevent scientific notation / precision loss
        rawPhone,
        sanitizeExcelFormulaCell(doc.email || ""),
        sanitizeExcelFormulaCell(doc.businessCategory || doc.normalizedCategoryLabel || ""),
        sanitizeExcelFormulaCell(locationStr),
        sanitizeExcelFormulaCell(doc.businessAddress || ""),
        sanitizeExcelFormulaCell(doc.website || ""),
        sanitizeExcelFormulaCell(doc.searchEngineLabel || doc.searchEngine || ""),
        sanitizeExcelFormulaCell(doc.provider || "SerpApi"),
        sanitizeExcelFormulaCell(fetchedStr),
      ]);
    });

    const worksheet = xlsx.utils.aoa_to_sheet(sheetData);
    // Explicitly force Mobile Number column (index 2, col C) to string type & text format `@`
    for (let r = 1; r <= rows.length; r++) {
      const addr = xlsx.utils.encode_cell({ r, c: 2 });
      const cell = worksheet[addr];
      if (cell) {
        cell.t = "s";
        cell.v = String(cell.v ?? "");
        cell.z = "@";
      }
    }
    worksheet["!cols"] = [
      { wch: 14 },
      { wch: 30 },
      { wch: 18 },
      { wch: 26 },
      { wch: 22 },
      { wch: 24 },
      { wch: 36 },
      { wch: 28 },
      { wch: 16 },
      { wch: 14 },
      { wch: 22 },
    ];

    const workbook = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(workbook, worksheet, "Automation Contacts");
    const buffer = xlsx.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;

    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `neuways-automation-contacts-${params.scope || "all"}-${dateStamp}.xlsx`;
    return { buffer, exportedCount: rows.length, filename };
  }

  async getCallingPoolPrintData(params: {
    scope: "filtered" | "selected";
    selectedIds?: string[];
    filters?: {
      search?: string;
      category?: string;
      location?: string;
      provider?: string;
      searchEngine?: string;
      verificationStatus?: string;
      dateFrom?: string;
      dateTo?: string;
      poolDateFrom?: string;
      poolDateTo?: string;
    };
  }) {
    const rows = await this.fetchCallingPoolRowsForDistribution(params);
    const items = rows.map((doc, idx) => {
      const locationStr = [doc.businessLocality, doc.city]
        .filter((v) => typeof v === "string" && v.trim())
        .filter((v, i, arr) => arr.indexOf(v) === i)
        .join(", ") || doc.actualLocationLabel || doc.searchLocation || "—";
      return {
        serialNumber: idx + 1,
        id: String(doc._id || doc.id || ""),
        businessName: String(doc.businessName || "—"),
        mobileNumber: String(doc.originalPhone || doc.normalizedPhone || "—"),
        category: String(doc.businessCategory || doc.normalizedCategoryLabel || "—"),
        location: String(locationStr),
      };
    });
    return {
      generatedAt: new Date().toISOString(),
      total: items.length,
      scope: params.scope,
      items,
    };
  }
}

function sanitizeExcelFormulaCell(value: unknown): string {
  const str = String(value ?? "").trim();
  if (!str) return "";
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function formatIstDateForExport(date: Date): string {
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: DEFAULT_TIMEZONE,
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const leadAutomationService = new LeadAutomationService();

export { DEFAULT_COUNTRY_CODE };
