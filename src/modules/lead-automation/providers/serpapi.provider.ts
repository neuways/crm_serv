import { env } from "../../../config/env.js";
import {
  DEFAULT_COUNTRY_CODE,
  DEFAULT_LANGUAGE_CODE,
  DEFAULT_REQUEST_TIMEOUT_MS,
  SEARCH_ENGINE_LABELS,
} from "../config/lead-automation.defaults.js";
import {
  NormalizedProviderProspect,
  ProviderAccountUsage,
  ProviderFetchParams,
  ProviderFetchResult,
  ProviderHealthCheckResult,
} from "../types/lead-automation.types.js";
import { ILeadGenerationProvider } from "./lead-provider.interface.js";
import {
  extractLocalityFromAddress,
  normalizeBusinessCategory,
  resolveBusinessLocationDetails,
} from "../services/lead-normalization.service.js";

const SERPAPI_BASE_URL = "https://serpapi.com";

export type SerpApiErrorCode =
  | "MISSING_API_KEY"
  | "AUTH_FAILED"
  | "QUOTA_EXHAUSTED"
  | "RATE_LIMITED"
  | "BAD_REQUEST"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "SERVER_ERROR"
  | "MALFORMED_RESPONSE";

export class SerpApiProviderError extends Error {
  readonly code: SerpApiErrorCode;
  readonly statusCode?: number;
  readonly retryable: boolean;

  constructor(
    message: string,
    code: SerpApiErrorCode,
    opts?: { statusCode?: number; retryable?: boolean },
  ) {
    super(message);
    this.name = "SerpApiProviderError";
    this.code = code;
    this.statusCode = opts?.statusCode;
    this.retryable = Boolean(opts?.retryable);
  }
}

/**
 * Strips any API key occurrence or query-string secret before logging/storing errors.
 */
export function redactSecret(input: string, secret?: string): string {
  let out = String(input || "");
  if (secret && secret.length >= 6) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/(api_key=)[^&\s"']+/gi, "$1[REDACTED]");
  return out;
}

function asCleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.replace(/,/g, "").trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractCityAndState(
  address: string | undefined,
  _fallbackCity?: string,
): { city?: string; state?: string } {
  const result: { city?: string; state?: string } = {};
  if (!address) return result;
  const lower = address.toLowerCase();
  if (lower.includes("uttar pradesh")) result.state = "Uttar Pradesh";
  else if (lower.includes("haryana")) result.state = "Haryana";
  else if (lower.includes("new delhi") || lower.includes("delhi")) {
    result.state = "Delhi";
  }

  if (!result.city) {
    if (lower.includes("greater noida west")) result.city = "Greater Noida West";
    else if (lower.includes("greater noida")) result.city = "Greater Noida";
    else if (lower.includes("noida extension")) result.city = "Noida Extension";
    else if (lower.includes("noida")) result.city = "Noida";
    else if (lower.includes("ghaziabad")) result.city = "Ghaziabad";
    else if (lower.includes("gurugram") || lower.includes("gurgaon")) result.city = "Gurugram";
    else if (lower.includes("faridabad")) result.city = "Faridabad";
    else if (lower.includes("new delhi")) result.city = "New Delhi";
    else if (lower.includes("delhi")) result.city = "Delhi";
  }
  return result;
}

function buildSafeMapsUrl(item: Record<string, unknown>): string | undefined {
  const direct = asCleanString(item.link) || asCleanString(item.gps_coordinates_link);
  if (direct && /^https:\/\//i.test(direct)) return direct;
  const placeId = asCleanString(item.place_id);
  if (placeId) {
    return `https://www.google.com/maps/search/?api=1&query=Google&query_place_id=${encodeURIComponent(placeId)}`;
  }
  const cid = asCleanString(item.data_cid) || asCleanString(item.cid);
  if (cid) {
    return `https://www.google.com/maps?cid=${encodeURIComponent(cid)}`;
  }
  return undefined;
}

export function resolveSafeGoogleSearchLocation(rawLocation: string): string {
  const low = rawLocation.trim().toLowerCase();
  if (
    low.includes("noida extension") ||
    low.includes("greater noida west") ||
    low.includes("greater noida") ||
    low.includes("yamuna expressway") ||
    low.includes("noida")
  ) {
    return "Noida, Uttar Pradesh, India";
  }
  if (
    low.includes("indirapuram") ||
    low.includes("vaishali") ||
    low.includes("vasundhara") ||
    low.includes("raj nagar") ||
    low.includes("sahibabad") ||
    low.includes("ghaziabad")
  ) {
    return "Ghaziabad, Uttar Pradesh, India";
  }
  if (low.includes("manesar") || low.includes("gurugram") || low.includes("gurgaon")) {
    return "Gurgaon, Haryana, India";
  }
  if (low.includes("faridabad")) {
    return "Faridabad, Haryana, India";
  }
  if (low.includes("delhi")) {
    return "Delhi, India";
  }
  return "Delhi, India";
}

function buildSafeWebsiteUrl(value: unknown): string | undefined {
  const raw = asCleanString(value);
  if (!raw) return undefined;
  if (/^https?:\/\//i.test(raw)) return raw;
  return undefined;
}

export interface SerpApiProviderOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxTransientRetries?: number;
}

export class SerpApiProvider implements ILeadGenerationProvider {
  readonly id = "serpapi" as const;
  readonly displayName = "SerpApi";

  private readonly apiKeyOverride?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxTransientRetries: number;

  constructor(options: SerpApiProviderOptions = {}) {
    this.apiKeyOverride = options.apiKey;
    this.fetchImpl = options.fetchImpl || globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxTransientRetries = options.maxTransientRetries ?? 1;
  }

  private getApiKey(): string | undefined {
    const key =
      this.apiKeyOverride !== undefined ? this.apiKeyOverride : env.SERPAPI_API_KEY;
    return key && key.trim().length > 0 ? key.trim() : undefined;
  }

  validateConfig(): { valid: boolean; reason?: string } {
    if (!this.getApiKey()) {
      return {
        valid: false,
        reason: "SERPAPI_API_KEY is not configured in server environment.",
      };
    }
    return { valid: true };
  }

  private async requestJson(
    url: URL,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const apiKey = this.getApiKey();
    const maxAttempts = 1 + this.maxTransientRetries;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.fetchImpl(url.toString(), {
          method: "GET",
          signal: controller.signal,
          headers: { Accept: "application/json" },
        });

        let payload: unknown = null;
        try {
          payload = await res.json();
        } catch {
          throw new SerpApiProviderError(
            "SerpApi returned a malformed JSON response.",
            "MALFORMED_RESPONSE",
            { statusCode: res.status, retryable: false },
          );
        }

        if (!res.ok) {
          const errText = redactSecret(
            typeof (payload as any)?.error === "string"
              ? (payload as any).error
              : `SerpApi HTTP ${res.status}`,
            apiKey,
          );
          if (res.status === 401 || res.status === 403) {
            throw new SerpApiProviderError(errText, "AUTH_FAILED", {
              statusCode: res.status,
              retryable: false,
            });
          }
          if (res.status === 429) {
            const isQuota = /run out of searches|quota|month/i.test(errText);
            throw new SerpApiProviderError(
              errText,
              isQuota ? "QUOTA_EXHAUSTED" : "RATE_LIMITED",
              { statusCode: res.status, retryable: false },
            );
          }
          if (res.status === 400) {
            throw new SerpApiProviderError(errText, "BAD_REQUEST", {
              statusCode: res.status,
              retryable: false,
            });
          }
          const isRetryable = res.status === 500 || res.status === 503 || res.status === 502 || res.status === 504;
          const err = new SerpApiProviderError(errText, "SERVER_ERROR", {
            statusCode: res.status,
            retryable: isRetryable,
          });
          if (isRetryable && attempt < maxAttempts) {
            continue;
          }
          throw err;
        }

        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new SerpApiProviderError(
            "SerpApi returned an unexpected response structure.",
            "MALFORMED_RESPONSE",
            { statusCode: res.status, retryable: false },
          );
        }

        const obj = payload as Record<string, unknown>;
        if (typeof obj.error === "string" && obj.error.trim().length > 0) {
          const errText = redactSecret(obj.error, apiKey);
          const isQuota = /run out of searches|quota/i.test(errText);
          const isAuth = /invalid api key|unauthorized/i.test(errText);
          throw new SerpApiProviderError(
            errText,
            isAuth ? "AUTH_FAILED" : isQuota ? "QUOTA_EXHAUSTED" : "BAD_REQUEST",
            { retryable: false },
          );
        }

        return obj;
      } catch (err: unknown) {
        if (err instanceof SerpApiProviderError) {
          throw err;
        }
        const isAbort =
          (err as { name?: string })?.name === "AbortError" ||
          /aborted|timeout/i.test(String((err as Error)?.message || ""));
        const safeMsg = redactSecret(
          isAbort
            ? `SerpApi request timed out after ${timeoutMs}ms.`
            : `SerpApi network error: ${(err as Error)?.message || "Request failed"}`,
          apiKey,
        );
        const wrapped = new SerpApiProviderError(
          safeMsg,
          isAbort ? "TIMEOUT" : "NETWORK_ERROR",
          { retryable: !isAbort },
        );
        if (!isAbort && attempt < maxAttempts) {
          continue;
        }
        throw wrapped;
      } finally {
        clearTimeout(timer);
      }
    }

    throw new SerpApiProviderError("SerpApi request failed.", "NETWORK_ERROR");
  }

  /**
   * Builds query string safely for official SerpApi endpoints.
   * No automatic pagination parameters are sent in Phase 1.
   */
  private buildSearchQuery(params: ProviderFetchParams): string {
    const kw = params.keyword.trim();
    const loc = params.location.trim();
    if (!loc) return kw;
    if (kw.toLowerCase().includes(loc.toLowerCase())) return kw;
    return `${kw} in ${loc}`;
  }

  async fetchLeads(params: ProviderFetchParams): Promise<ProviderFetchResult> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new SerpApiProviderError(
        "SERPAPI_API_KEY is not configured in server environment.",
        "MISSING_API_KEY",
      );
    }

    const started = Date.now();
    const query = this.buildSearchQuery(params);
    const engine = params.searchEngine;
    const url = new URL(`${SERPAPI_BASE_URL}/search.json`);
    url.searchParams.set("api_key", apiKey);
    url.searchParams.set("engine", engine);
    url.searchParams.set("q", query);
    url.searchParams.set("hl", params.language.toLowerCase().startsWith("en") ? DEFAULT_LANGUAGE_CODE : params.language);
    url.searchParams.set("gl", params.country.toLowerCase().includes("india") ? DEFAULT_COUNTRY_CODE : DEFAULT_COUNTRY_CODE);
    url.searchParams.set("google_domain", "google.co.in");

    if (engine === "google_maps") {
      url.searchParams.set("type", "search");
    } else if (params.location) {
      url.searchParams.set("location", resolveSafeGoogleSearchLocation(params.location));
    }

    const data = await this.requestJson(url, params.timeoutMs || this.timeoutMs);
    const fetchedAt = new Date();
    const limit = params.resultLimit && params.resultLimit > 0 ? params.resultLimit : 20;

    const rawItems =
      engine === "google_maps"
        ? this.extractGoogleMapsItems(data)
        : params.discoveryCategory === "BUYER_REQUIREMENT" ||
            params.discoveryCategory === "EXPANSION_PROSPECT"
          ? this.extractGoogleDiscoveryOrganicItems(data)
          : this.extractGoogleSearchLocalItems(data);

    const prospects = rawItems
      .slice(0, limit)
      .map((item) =>
        params.discoveryCategory === "BUYER_REQUIREMENT" ||
        params.discoveryCategory === "EXPANSION_PROSPECT"
          ? this.normalizeDiscoveryItem(item, {
              engine,
              discoveryCategory: params.discoveryCategory,
              keyword: params.keyword,
              location: params.location,
              city: params.city,
              fetchedAt,
            })
          : this.normalizeBusinessItem(item, {
              engine,
              keyword: params.keyword,
              location: params.location,
              city: params.city,
              fetchedAt,
            }),
      )
      .filter((p): p is NormalizedProviderProspect => p !== null);

    const meta = (data.search_metadata || {}) as Record<string, unknown>;
    const providerSearchId = asCleanString(meta.id);

    return {
      provider: this.id,
      searchEngine: engine,
      searchEngineLabel: SEARCH_ENGINE_LABELS[engine],
      query,
      location: params.location,
      rawResultCount: rawItems.length,
      prospects,
      searchesConsumed: 1,
      providerSearchId,
      durationMs: Math.max(0, Date.now() - started),
      emptyResult: rawItems.length === 0,
    };
  }

  private extractGoogleMapsItems(data: Record<string, unknown>): Record<string, unknown>[] {
    if (Array.isArray(data.local_results)) {
      return data.local_results.filter(
        (x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x),
      );
    }
    if (data.place_results && typeof data.place_results === "object" && !Array.isArray(data.place_results)) {
      return [data.place_results as Record<string, unknown>];
    }
    return [];
  }

  /**
   * Google Search engine: strictly extract structured local business results ONLY
   * (local_results.places[] / local_results[] / knowledge_graph with phone).
   * NEVER extract random phone numbers from unrelated organic search snippets.
   */
  private extractGoogleSearchLocalItems(data: Record<string, unknown>): Record<string, unknown>[] {
    const items: Record<string, unknown>[] = [];
    const localResults = data.local_results;
    if (Array.isArray(localResults)) {
      for (const entry of localResults) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          items.push(entry as Record<string, unknown>);
        }
      }
    } else if (localResults && typeof localResults === "object") {
      const places = (localResults as Record<string, unknown>).places;
      if (Array.isArray(places)) {
        for (const entry of places) {
          if (entry && typeof entry === "object" && !Array.isArray(entry)) {
            items.push(entry as Record<string, unknown>);
          }
        }
      }
    }

    // Include knowledge_graph only if it explicitly represents a business with title & phone
    if (
      data.knowledge_graph &&
      typeof data.knowledge_graph === "object" &&
      !Array.isArray(data.knowledge_graph)
    ) {
      const kg = data.knowledge_graph as Record<string, unknown>;
      if (asCleanString(kg.title) && asCleanString(kg.phone)) {
        items.push(kg);
      }
    }

    return items;
  }

  /**
   * Phase 2 Google Search organic discovery parser for public buyer requirements
   * and business expansion announcements. Captures source URL, domain, title,
   * snippet evidence, published date, and ONLY explicitly associated contacts.
   */
  private extractGoogleDiscoveryOrganicItems(
    data: Record<string, unknown>,
  ): Record<string, unknown>[] {
    if (!Array.isArray(data.organic_results)) {
      return [];
    }
    return data.organic_results.filter(
      (x): x is Record<string, unknown> =>
        Boolean(x) && typeof x === "object" && !Array.isArray(x),
    );
  }

  private normalizeDiscoveryItem(
    item: Record<string, unknown>,
    ctx: {
      engine: "google_maps" | "google";
      discoveryCategory: "BUYER_REQUIREMENT" | "EXPANSION_PROSPECT";
      keyword: string;
      location: string;
      city?: string;
      fetchedAt: Date;
    },
  ): NormalizedProviderProspect | null {
    const title = asCleanString(item.title);
    const link = buildSafeWebsiteUrl(item.link);
    const snippet = asCleanString(item.snippet);
    if (!title && !snippet) return null;

    let sourceDomain: string | undefined;
    if (link) {
      try {
        sourceDomain = new URL(link).hostname.replace(/^www\./i, "");
      } catch {
        sourceDomain = undefined;
      }
    }
    if (!sourceDomain) {
      sourceDomain = asCleanString(item.source) || undefined;
    }

    const combinedText = `${title || ""} ${snippet || ""}`;
    // Only capture phone/email if explicitly provided in the structured item or clearly labeled as enquiry contact
    const explicitPhone =
      asCleanString(item.phone) ||
      (() => {
        const m = combinedText.match(
          /(?:contact|call|whatsapp|phone|mob(?:ile)?|enquiry)\s*[:\-]?\s*(\+?91[\s\-]?[6-9]\d{4}[\s\-]?\d{5}|[6-9]\d{9})/i,
        );
        return m ? m[1].trim() : undefined;
      })();
    const explicitEmail =
      asCleanString(item.email) ||
      (() => {
        const m = combinedText.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i);
        return m ? m[0].trim() : undefined;
      })();

    return {
      provider: this.id,
      searchEngine: ctx.engine,
      searchEngineLabel: SEARCH_ENGINE_LABELS[ctx.engine],
      discoveryCategory: ctx.discoveryCategory,
      businessName: title || "Public Requirement Listing",
      originalPhone: explicitPhone,
      publicEnquiryContact: explicitPhone,
      email: explicitEmail,
      city: ctx.city || ctx.location,
      originalSourceUrl: link,
      sourceDomain,
      sourceTitle: title,
      evidenceExcerpt: snippet,
      requirementDescription: snippet || title,
      publishedDate: asCleanString(item.date),
      searchKeyword: ctx.keyword,
      searchLocation: ctx.location,
      fetchedAt: ctx.fetchedAt,
      rawSummary: {
        position: asFiniteNumber(item.position),
        source: sourceDomain,
        date: asCleanString(item.date),
      },
    };
  }

  private normalizeBusinessItem(
    item: Record<string, unknown>,
    ctx: {
      engine: "google_maps" | "google";
      keyword: string;
      location: string;
      city?: string;
      fetchedAt: Date;
    },
  ): NormalizedProviderProspect | null {
    const businessName = asCleanString(item.title) || asCleanString(item.name);
    if (!businessName) return null;

    const originalPhone =
      asCleanString(item.phone) ||
      asCleanString(item.phone_number) ||
      undefined;

    const address = asCleanString(item.address);
    const { city, state } = extractCityAndState(address, ctx.city || ctx.location);
    const extractedLocality = extractLocalityFromAddress(address, city);

    // Preserve provider identifiers separately (never treat place_id, data_id, cid as interchangeable)
    const placeId = asCleanString(item.place_id);
    const dataId = asCleanString(item.data_id);
    const cid = asCleanString(item.data_cid) || asCleanString(item.cid);

    const businessCategory =
      asCleanString(item.type) ||
      (Array.isArray(item.types) ? asCleanString(item.types[0]) : undefined) ||
      undefined;

    const normalizedCategory = normalizeBusinessCategory(businessCategory, ctx.keyword);
    const locDetails = resolveBusinessLocationDetails({
      businessAddress: address,
      city,
      state,
      businessLocality: extractedLocality,
      searchLocation: ctx.location,
    });

    const linksObj = item.links && typeof item.links === "object" ? (item.links as Record<string, unknown>) : undefined;
    const website = buildSafeWebsiteUrl(item.website) || buildSafeWebsiteUrl(linksObj?.website);
    const googleMapsUrl = buildSafeMapsUrl(item);

    return {
      provider: this.id,
      searchEngine: ctx.engine,
      searchEngineLabel: SEARCH_ENGINE_LABELS[ctx.engine],
      businessName,
      originalPhone,
      website,
      businessAddress: address,
      city: locDetails.actualCity || city,
      state,
      businessLocality: locDetails.businessLocality,
      businessCategory,
      normalizedCategory,
      normalizedLocation: locDetails.diversityLocationKey,
      placeId,
      dataId,
      cid,
      googleMapsUrl,
      rating: asFiniteNumber(item.rating),
      reviewCount: asFiniteNumber(item.reviews ?? item.review_count),
      searchKeyword: ctx.keyword,
      searchLocation: ctx.location,
      fetchedAt: ctx.fetchedAt,
      rawSummary: {
        position: asFiniteNumber(item.position),
        type: businessCategory,
        place_id: placeId,
        data_id: dataId,
        cid,
      },
    };
  }

  /**
   * Queries official SerpApi Account API (free — does NOT consume search credits).
   */
  async getAccountUsage(): Promise<ProviderAccountUsage> {
    const apiKey = this.getApiKey();
    const checkedAt = new Date();
    if (!apiKey) {
      return {
        provider: this.id,
        connected: false,
        checkedAt,
        error: "SERPAPI_API_KEY is not configured in server environment.",
      };
    }

    try {
      const url = new URL(`${SERPAPI_BASE_URL}/account.json`);
      url.searchParams.set("api_key", apiKey);
      const data = await this.requestJson(url, this.timeoutMs);

      const searchesPerMonth = asFiniteNumber(data.searches_per_month);
      const planSearchesLeft = asFiniteNumber(data.plan_searches_left);
      const totalSearchesLeft = asFiniteNumber(data.total_searches_left ?? data.plan_searches_left);
      const hourlyLimit = asFiniteNumber(
        data.hourly_throughput_limit ?? data.account_rate_limit_per_hour,
      );

      return {
        provider: this.id,
        connected: true,
        planName: asCleanString(data.plan_name),
        searchesPerMonth,
        planSearchesLeft,
        totalSearchesLeft,
        hourlyLimit,
        nextRenewalDate: asCleanString(data.next_renewal_date),
        checkedAt,
      };
    } catch (err: unknown) {
      return {
        provider: this.id,
        connected: false,
        checkedAt,
        error: redactSecret(
          err instanceof Error ? err.message : "Failed to connect to SerpApi account API.",
          apiKey,
        ),
      };
    }
  }

  async healthCheck(): Promise<ProviderHealthCheckResult> {
    const checkedAt = new Date();
    const cfg = this.validateConfig();
    if (!cfg.valid) {
      return {
        provider: this.id,
        ok: false,
        configured: false,
        message: cfg.reason || "Provider not configured.",
        engines: {
          google_maps: "UNCONFIGURED",
          google: "UNCONFIGURED",
        },
        checkedAt,
      };
    }

    const usage = await this.getAccountUsage();
    return {
      provider: this.id,
      ok: usage.connected,
      configured: true,
      message: usage.connected
        ? "SerpApi Account API connection successful."
        : usage.error || "Unable to verify SerpApi connection.",
      engines: {
        google_maps: usage.connected ? "READY" : "ERROR",
        google: usage.connected ? "READY" : "ERROR",
      },
      usage,
      checkedAt,
    };
  }
}

export const serpApiProvider = new SerpApiProvider();
