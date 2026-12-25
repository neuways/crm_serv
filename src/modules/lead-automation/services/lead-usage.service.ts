import { env } from "../../../config/env.js";
import {
  DEFAULT_TIMEZONE,
  getIstBuckets,
} from "../config/lead-automation.defaults.js";
import { IAutomationConfig } from "../models/automation-config.model.js";
import { AutomationRun } from "../models/automation-run.model.js";
import {
  LeadAutomationProviderId,
  QuotaCheckSnapshot,
} from "../types/lead-automation.types.js";

export interface UsageTotals {
  hourlyUsed: number;
  dailyUsed: number;
  monthlyUsed: number;
}

export class LeadUsageService {
  /**
   * Sums persisted searchesConsumed from AutomationRun across IST hour/day/month buckets
   * for observability/metrics only (no artificial app-level caps enforced).
   */
  async getCurrentUsageTotals(
    provider: LeadAutomationProviderId,
    now: Date = new Date(),
    timeZone: string = DEFAULT_TIMEZONE,
  ): Promise<UsageTotals> {
    const { hourKey, dayKey, monthKey } = getIstBuckets(now, timeZone);

    const [hourlyRows, dailyRows, monthlyRows] = await Promise.all([
      AutomationRun.aggregate<{ total: number }>([
        { $match: { provider, hourKey, searchesConsumed: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: "$searchesConsumed" } } },
      ]),
      AutomationRun.aggregate<{ total: number }>([
        { $match: { provider, dayKey, searchesConsumed: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: "$searchesConsumed" } } },
      ]),
      AutomationRun.aggregate<{ total: number }>([
        { $match: { provider, monthKey, searchesConsumed: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: "$searchesConsumed" } } },
      ]),
    ]);

    return {
      hourlyUsed: hourlyRows[0]?.total || 0,
      dailyUsed: dailyRows[0]?.total || 0,
      monthlyUsed: monthlyRows[0]?.total || 0,
    };
  }

  /**
   * Evaluates ONLY actual SerpApi provider credit availability.
   * All artificial app-level limits (daily/monthly/hourly/reserve) have been removed.
   * Automation continues while valid provider search credits remain available.
   * Provider HTTP 429 rate limits and zero-credit states pause fetching safely.
   */
  async checkQuota(
    config: Partial<IAutomationConfig> | null,
    requestedSearches = 1,
    now: Date = new Date(),
  ): Promise<QuotaCheckSnapshot> {
    const provider: LeadAutomationProviderId = config?.provider || "serpapi";
    const timeZone =
      config?.timezone || env.LEAD_AUTOMATION_TIMEZONE || DEFAULT_TIMEZONE;

    const totals = await this.getCurrentUsageTotals(provider, now, timeZone);

    const providerRemaining =
      typeof config?.providerUsageCache?.totalSearchesLeft === "number"
        ? Math.max(0, config.providerUsageCache.totalSearchesLeft)
        : null;
    const searchesPerMonth =
      typeof config?.providerUsageCache?.searchesPerMonth === "number"
        ? Math.max(0, config.providerUsageCache.searchesPerMonth)
        : null;

    const creditsExhausted =
      Boolean(config?.creditsExhausted) ||
      (providerRemaining !== null && providerRemaining < requestedSearches);

    const usagePercent =
      searchesPerMonth && searchesPerMonth > 0
        ? Math.min(
            100,
            Math.round(((searchesPerMonth - (providerRemaining ?? searchesPerMonth)) / searchesPerMonth) * 100),
          )
        : 0;

    return {
      allowed: !creditsExhausted,
      reason: creditsExhausted
        ? "SerpApi search credits are exhausted. Automation paused automatically to avoid paid overages."
        : undefined,
      hourlyUsed: totals.hourlyUsed,
      dailyUsed: totals.dailyUsed,
      monthlyUsed: totals.monthlyUsed,
      providerRemaining,
      searchesPerMonth,
      remainingSearches: providerRemaining,
      usagePercent,
      creditsExhausted,
    };
  }
}

export const leadUsageService = new LeadUsageService();
