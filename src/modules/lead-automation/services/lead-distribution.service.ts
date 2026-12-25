import {
  NormalizedCategoryGroup,
  getNormalizedCategoryLabel,
  normalizeBusinessCategory,
  resolveBusinessLocationDetails,
} from "./lead-normalization.service.js";

export type ProspectSortMode =
  | "MIXED"
  | "LATEST"
  | "OLDEST"
  | "CATEGORY"
  | "LOCATION";

export interface DistributableProspectRecord {
  _id: unknown;
  businessCategory?: string | null;
  searchKeyword?: string | null;
  normalizedCategory?: string | null;
  businessAddress?: string | null;
  city?: string | null;
  state?: string | null;
  businessLocality?: string | null;
  interestedLocation?: string | null;
  searchLocation?: string | null;
  normalizedLocation?: string | null;
  fetchedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

export interface MixedDistributionOptions {
  pageSize?: number;
  preferredPerCategory?: number;
  maxPerCategory?: number;
  seed?: string;
}

export interface PoolProspectCandidate extends DistributableProspectRecord {
  normalizedPhone?: string | null;
  placeId?: string | null;
  businessName?: string | null;
  importStatus?: string | null;
  crmLeadId?: unknown;
  verificationStatus?: string | null;
  leadType?: string | null;
}

export interface BalancedImportRoundSummary {
  roundNumber: number;
  countsByCategory: Record<string, number>;
  locationsByCategory: Record<string, string[]>;
  ids: string[];
}

export interface BalancedImportPlanResult {
  orderedIds: string[];
  rounds: BalancedImportRoundSummary[];
  eligibleCategories: NormalizedCategoryGroup[];
  eligibleCategoryCounts: Record<string, number>;
  eligibleLocations: string[];
  limitedCategoryDiversity: boolean;
  diversityNote?: string;
}

export interface BalancedImportPlanOptions {
  minPerCategory?: number;
  maxPerCategory?: number;
  seed?: string;
  existingImportedCategoryCounts?: Record<string, number>;
}

interface EnrichedEntry {
  id: string;
  category: NormalizedCategoryGroup;
  categoryLabel: string;
  rawCategory: string;
  locationKey: string;
  fetchedMs: number;
  createdMs: number;
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle<T>(items: T[], seedStr: string): T[] {
  const arr = [...items];
  const rng = mulberry32(fnv1a32(seedStr));
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function toTimestampMs(val?: Date | string | null): number {
  if (!val) return 0;
  const ms = new Date(val).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function enrichRecords(records: DistributableProspectRecord[]): EnrichedEntry[] {
  return records
    .map((r) => {
      const id = String(r._id);
      const category = r.normalizedCategory
        ? normalizeBusinessCategory(r.normalizedCategory, r.searchKeyword)
        : normalizeBusinessCategory(r.businessCategory, r.searchKeyword);
      const loc = resolveBusinessLocationDetails({
        businessAddress: r.businessAddress,
        city: r.city,
        state: r.state,
        businessLocality: r.businessLocality,
        interestedLocation: r.interestedLocation,
        searchLocation: r.searchLocation,
      });
      return {
        id,
        category,
        categoryLabel: getNormalizedCategoryLabel(category),
        rawCategory: (r.businessCategory || r.searchKeyword || "").trim(),
        locationKey: (r.normalizedLocation || loc.diversityLocationKey).trim(),
        fetchedMs: toTimestampMs(r.fetchedAt),
        createdMs: toTimestampMs(r.createdAt),
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

function separateAdjacentCategories(windowItems: EnrichedEntry[]): void {
  const n = windowItems.length;
  if (n <= 2) return;

  for (let i = 1; i < n; i++) {
    if (windowItems[i].category !== windowItems[i - 1].category) continue;

    // Look for a safe swap candidate j that resolves adjacency without introducing a new one
    for (let j = 0; j < n; j++) {
      if (j === i || j === i - 1) continue;
      const catI = windowItems[i].category;
      const catJ = windowItems[j].category;
      if (catI === catJ) continue;

      const jLeftOk = j === 0 || (j - 1 === i ? true : windowItems[j - 1].category !== catI);
      const jRightOk =
        j === n - 1 || (j + 1 === i ? true : windowItems[j + 1].category !== catI);
      const iLeftOk = i === 0 || (i - 1 === j ? true : windowItems[i - 1].category !== catJ);
      const iRightOk =
        i === n - 1 || (i + 1 === j ? true : windowItems[i + 1].category !== catJ);

      if (jLeftOk && jRightOk && iLeftOk && iRightOk) {
        const tmp = windowItems[i];
        windowItems[i] = windowItems[j];
        windowItems[j] = tmp;
        break;
      }
    }
  }
}

export class LeadDistributionService {
  /**
   * Orders the complete filtered dataset deterministically according to the requested view/sort mode.
   * Returns ordered document IDs for scalable backend slicing before hydrating full rows.
   */
  orderProspectIds(
    records: DistributableProspectRecord[],
    options: MixedDistributionOptions & { sortMode?: ProspectSortMode } = {},
  ): string[] {
    if (records.length === 0) return [];
    const sortMode: ProspectSortMode = options.sortMode || "MIXED";

    if (sortMode === "LATEST") {
      return [...records]
        .sort((a, b) => {
          const diffF = toTimestampMs(b.fetchedAt) - toTimestampMs(a.fetchedAt);
          if (diffF !== 0) return diffF;
          const diffC = toTimestampMs(b.createdAt) - toTimestampMs(a.createdAt);
          if (diffC !== 0) return diffC;
          return String(b._id).localeCompare(String(a._id));
        })
        .map((r) => String(r._id));
    }

    if (sortMode === "OLDEST") {
      return [...records]
        .sort((a, b) => {
          const diffF = toTimestampMs(a.fetchedAt) - toTimestampMs(b.fetchedAt);
          if (diffF !== 0) return diffF;
          const diffC = toTimestampMs(a.createdAt) - toTimestampMs(b.createdAt);
          if (diffC !== 0) return diffC;
          return String(a._id).localeCompare(String(b._id));
        })
        .map((r) => String(r._id));
    }

    const enriched = enrichRecords(records);

    if (sortMode === "CATEGORY") {
      return [...enriched]
        .sort((a, b) => {
          const cmpLabel = a.categoryLabel.localeCompare(b.categoryLabel);
          if (cmpLabel !== 0) return cmpLabel;
          const cmpRaw = a.rawCategory.localeCompare(b.rawCategory);
          if (cmpRaw !== 0) return cmpRaw;
          const diffF = b.fetchedMs - a.fetchedMs;
          if (diffF !== 0) return diffF;
          return a.id.localeCompare(b.id);
        })
        .map((r) => r.id);
    }

    if (sortMode === "LOCATION") {
      return [...enriched]
        .sort((a, b) => {
          const cmpLoc = a.locationKey.localeCompare(b.locationKey);
          if (cmpLoc !== 0) return cmpLoc;
          const diffF = b.fetchedMs - a.fetchedMs;
          if (diffF !== 0) return diffF;
          return a.id.localeCompare(b.id);
        })
        .map((r) => r.id);
    }

    return this.buildBalancedMixedIds(enriched, options);
  }

  /**
   * Balanced round-robin interleaving across normalized categories and locations
   * with deterministic seeded randomization.
   *
   * Guarantees:
   * - Every record appears exactly once across all pages (zero duplicates, zero missing rows).
   * - Targets ~2-3 records per category per page when sufficient categories exist.
   * - Cycles through distinct locations within each category.
   * - Avoids adjacent same-category records when alternatives exist.
   * - Proportionally relaxes caps when fewer categories exist (never hides records or returns empty pages).
   */
  private buildBalancedMixedIds(
    entries: EnrichedEntry[],
    options: MixedDistributionOptions,
  ): string[] {
    const pageSize = Math.max(1, Math.min(100, options.pageSize || 15));
    const preferredPerCategory = Math.max(1, options.preferredPerCategory ?? 2);
    const maxPerCategory = Math.max(
      preferredPerCategory,
      options.maxPerCategory ?? 3,
    );
    const seed = (options.seed && options.seed.trim()) || "neuways_default_mix_seed";

    // Group by normalized category, then by diversity location
    const byCatLoc = new Map<NormalizedCategoryGroup, Map<string, EnrichedEntry[]>>();
    for (const entry of entries) {
      let locMap = byCatLoc.get(entry.category);
      if (!locMap) {
        locMap = new Map<string, EnrichedEntry[]>();
        byCatLoc.set(entry.category, locMap);
      }
      let bucket = locMap.get(entry.locationKey);
      if (!bucket) {
        bucket = [];
        locMap.set(entry.locationKey, bucket);
      }
      bucket.push(entry);
    }

    // Build per-category location-interleaved queues
    const catQueues = new Map<NormalizedCategoryGroup, EnrichedEntry[]>();
    for (const [cat, locMap] of byCatLoc.entries()) {
      const shuffledLocs = seededShuffle(
        Array.from(locMap.keys()).sort(),
        `${seed}|cat_locs|${cat}`,
      );
      const locQueues = shuffledLocs.map((loc) =>
        seededShuffle(locMap.get(loc)!, `${seed}|bucket|${cat}|${loc}`),
      );
      const interleaved: EnrichedEntry[] = [];
      let added = true;
      while (added) {
        added = false;
        for (const lq of locQueues) {
          const item = lq.shift();
          if (item) {
            interleaved.push(item);
            added = true;
          }
        }
      }
      catQueues.set(cat, interleaved);
    }

    const allCats = Array.from(catQueues.keys()).sort();
    const orderedIds: string[] = [];
    let remainingTotal = entries.length;
    let windowIdx = 0;
    let lastPickedCat: NormalizedCategoryGroup | null = null;

    while (remainingTotal > 0) {
      const targetWinLen = Math.min(pageSize, remainingTotal);
      const activeCats = allCats.filter((c) => (catQueues.get(c)?.length || 0) > 0);
      const shuffledCats = seededShuffle(activeCats, `${seed}|win|${windowIdx}`);
      if (lastPickedCat && shuffledCats.length > 1 && shuffledCats[0] === lastPickedCat) {
        const first = shuffledCats.shift()!;
        shuffledCats.push(first);
      }

      const windowItems: EnrichedEntry[] = [];
      const winCatCounts = new Map<NormalizedCategoryGroup, number>();
      const winLocCounts = new Map<string, number>();

      const pickFromCategory = (cat: NormalizedCategoryGroup): boolean => {
        const queue = catQueues.get(cat);
        if (!queue || queue.length === 0) return false;

        // Look ahead slightly to prefer a location not yet over-represented in this page window
        const lookahead = Math.min(queue.length, 10);
        let bestIdx = 0;
        let bestLocCount = winLocCounts.get(queue[0].locationKey) || 0;
        for (let idx = 1; idx < lookahead; idx++) {
          const count = winLocCounts.get(queue[idx].locationKey) || 0;
          if (count < bestLocCount) {
            bestLocCount = count;
            bestIdx = idx;
            if (bestLocCount === 0) break;
          }
        }

        const [picked] = queue.splice(bestIdx, 1);
        windowItems.push(picked);
        winCatCounts.set(cat, (winCatCounts.get(cat) || 0) + 1);
        winLocCounts.set(picked.locationKey, (winLocCounts.get(picked.locationKey) || 0) + 1);
        lastPickedCat = cat;
        remainingTotal--;
        return true;
      };

      // Phase A: 1 per category, then up to preferredPerCategory (2), then up to maxPerCategory (3)
      for (let cap = 1; cap <= maxPerCategory && windowItems.length < targetWinLen; cap++) {
        // On cap >= maxPerCategory, prioritize categories with largest remaining stock so larger pools spread evenly across pages
        const roundOrder =
          cap >= maxPerCategory
            ? [...shuffledCats].sort((a, b) => {
                const countDiff = (winCatCounts.get(a) || 0) - (winCatCounts.get(b) || 0);
                if (countDiff !== 0) return countDiff;
                return (catQueues.get(b)?.length || 0) - (catQueues.get(a)?.length || 0);
              })
            : shuffledCats;

        let madeProgress = true;
        while (madeProgress && windowItems.length < targetWinLen) {
          madeProgress = false;
          for (const cat of roundOrder) {
            if (windowItems.length >= targetWinLen) break;
            if ((catQueues.get(cat)?.length || 0) === 0) continue;
            if ((winCatCounts.get(cat) || 0) >= cap) continue;
            // Avoid adjacent same-category when another eligible category in this pass exists
            if (
              cat === lastPickedCat &&
              roundOrder.some(
                (other) =>
                  other !== cat &&
                  (catQueues.get(other)?.length || 0) > 0 &&
                  (winCatCounts.get(other) || 0) < cap,
              )
            ) {
              continue;
            }
            if (pickFromCategory(cat)) {
              madeProgress = true;
            }
          }
          // If only lastPickedCat remained eligible in this cap tier, allow picking it
          if (!madeProgress && windowItems.length < targetWinLen && lastPickedCat) {
            if (
              (catQueues.get(lastPickedCat)?.length || 0) > 0 &&
              (winCatCounts.get(lastPickedCat) || 0) < cap
            ) {
              if (pickFromCategory(lastPickedCat)) {
                madeProgress = true;
              }
            }
          }
        }
      }

      // Phase B: Proportional relaxation when fewer categories exist than needed to fill pageSize
      while (windowItems.length < targetWinLen) {
        const candidates = allCats.filter((c) => (catQueues.get(c)?.length || 0) > 0);
        if (candidates.length === 0) break;

        candidates.sort((a, b) => {
          const countDiff = (winCatCounts.get(a) || 0) - (winCatCounts.get(b) || 0);
          if (countDiff !== 0) return countDiff;
          if (a !== lastPickedCat && b === lastPickedCat) return -1;
          if (b !== lastPickedCat && a === lastPickedCat) return 1;
          return (catQueues.get(b)?.length || 0) - (catQueues.get(a)?.length || 0);
        });

        const chosen =
          candidates.find((c) => c !== lastPickedCat) || candidates[0];
        if (!pickFromCategory(chosen)) break;
      }

      separateAdjacentCategories(windowItems);
      for (const item of windowItems) {
        orderedIds.push(item.id);
      }
      if (windowItems.length > 0) {
        lastPickedCat = windowItems[windowItems.length - 1].category;
      }
      windowIdx++;
    }

    return orderedIds;
  }

  /**
   * Plans randomized round-robin balanced CRM import rounds across the shared
   * eligible AutomationProspect pool (1-3 contacts per category per round, no 20-lead cap).
   * - Filters strictly to unimported, verified-when-required, valid-phone ELIGIBLE prospects.
   * - Deduplicates businesses by normalizedPhone / placeId so the same business never repeats.
   * - Prioritizes underrepresented categories & distinct locations per round.
   * - Continues across rounds until all eligible unique leads are scheduled.
   */
  planBalancedImportRounds(
    poolRecords: PoolProspectCandidate[],
    options: BalancedImportPlanOptions = {},
  ): BalancedImportPlanResult {
    const minPerCat = Math.max(1, Math.min(5, options.minPerCategory ?? 1));
    const maxPerCat = Math.max(minPerCat, Math.min(5, options.maxPerCategory ?? 3));
    const seed = (options.seed && options.seed.trim()) || "neuways_import_pool_seed";
    const historicalCounts = options.existingImportedCategoryCounts || {};

    const seenPhones = new Set<string>();
    const seenPlaceIds = new Set<string>();
    const seenIds = new Set<string>();
    const eligibleEntries: EnrichedEntry[] = [];

    for (const r of poolRecords) {
      const id = String(r._id || "").trim();
      if (!id || seenIds.has(id)) continue;
      if (r.crmLeadId) continue;
      if (r.importStatus && r.importStatus !== "ELIGIBLE") continue;

      const normPhone = typeof r.normalizedPhone === "string" ? r.normalizedPhone.trim() : "";
      if (!normPhone) continue;

      const verStatus = (r.verificationStatus || "UNVERIFIED").toUpperCase();
      if (verStatus === "REJECTED" || verStatus === "EXPIRED") continue;
      const leadType = r.leadType || "RAW_BUSINESS_CONTACT";
      if (
        (leadType === "BUYER_REQUIREMENT" || leadType === "EXPANSION_PROSPECT") &&
        verStatus !== "ADMIN_VERIFIED"
      ) {
        continue;
      }

      const placeId = typeof r.placeId === "string" ? r.placeId.trim() : "";
      if (seenPhones.has(normPhone)) continue;
      if (placeId && seenPlaceIds.has(placeId)) continue;

      seenIds.add(id);
      seenPhones.add(normPhone);
      if (placeId) seenPlaceIds.add(placeId);

      const category = r.normalizedCategory
        ? normalizeBusinessCategory(r.normalizedCategory, r.searchKeyword)
        : normalizeBusinessCategory(r.businessCategory, r.searchKeyword);
      const loc = resolveBusinessLocationDetails({
        businessAddress: r.businessAddress,
        city: r.city,
        state: r.state,
        businessLocality: r.businessLocality,
        interestedLocation: r.interestedLocation,
        searchLocation: r.searchLocation,
      });

      eligibleEntries.push({
        id,
        category,
        categoryLabel: getNormalizedCategoryLabel(category),
        rawCategory: (r.businessCategory || r.searchKeyword || "").trim(),
        locationKey: (r.normalizedLocation || loc.diversityLocationKey).trim() || "Delhi NCR",
        fetchedMs: toTimestampMs(r.fetchedAt),
        createdMs: toTimestampMs(r.createdAt),
      });
    }

    if (eligibleEntries.length === 0) {
      return {
        orderedIds: [],
        rounds: [],
        eligibleCategories: [],
        eligibleCategoryCounts: {},
        eligibleLocations: [],
        limitedCategoryDiversity: false,
      };
    }

    // Group by normalized category and location-interleave inside each category
    const byCatLoc = new Map<NormalizedCategoryGroup, Map<string, EnrichedEntry[]>>();
    const eligibleCategoryCounts: Record<string, number> = {};
    const eligibleLocationSet = new Set<string>();

    for (const entry of eligibleEntries) {
      eligibleCategoryCounts[entry.category] = (eligibleCategoryCounts[entry.category] || 0) + 1;
      if (entry.locationKey) eligibleLocationSet.add(entry.locationKey);

      let locMap = byCatLoc.get(entry.category);
      if (!locMap) {
        locMap = new Map<string, EnrichedEntry[]>();
        byCatLoc.set(entry.category, locMap);
      }
      let bucket = locMap.get(entry.locationKey);
      if (!bucket) {
        bucket = [];
        locMap.set(entry.locationKey, bucket);
      }
      bucket.push(entry);
    }

    const catQueues = new Map<NormalizedCategoryGroup, EnrichedEntry[]>();
    for (const [cat, locMap] of byCatLoc.entries()) {
      const shuffledLocs = seededShuffle(
        Array.from(locMap.keys()).sort(),
        `${seed}|import_cat_locs|${cat}`,
      );
      const locQueues = shuffledLocs.map((loc) =>
        seededShuffle(
          locMap.get(loc)!.sort((a, b) => a.id.localeCompare(b.id)),
          `${seed}|import_loc_bucket|${cat}|${loc}`,
        ),
      );
      const interleaved: EnrichedEntry[] = [];
      let added = true;
      while (added) {
        added = false;
        for (const lq of locQueues) {
          const item = lq.shift();
          if (item) {
            interleaved.push(item);
            added = true;
          }
        }
      }
      catQueues.set(cat, interleaved);
    }

    const eligibleCategories = Array.from(catQueues.keys()).sort();
    const limitedCategoryDiversity = eligibleCategories.length === 1;
    const diversityNote = limitedCategoryDiversity
      ? `Limited category diversity: only ${getNormalizedCategoryLabel(eligibleCategories[0])} available in the eligible pool; prioritizing underrepresented categories in subsequent searches.`
      : undefined;

    const cumulativeProcessedByCat: Record<string, number> = {};
    for (const cat of eligibleCategories) {
      cumulativeProcessedByCat[cat] = historicalCounts[cat] || 0;
    }

    const orderedIds: string[] = [];
    const rounds: BalancedImportRoundSummary[] = [];
    const rng = mulberry32(fnv1a32(`${seed}|round_quotas`));
    let roundNumber = 1;

    while (true) {
      const activeCats = eligibleCategories.filter((c) => (catQueues.get(c)?.length || 0) > 0);
      if (activeCats.length === 0) break;

      // Randomize category order, then gently prioritize underrepresented categories
      const shuffledOrder = seededShuffle(activeCats, `${seed}|import_round|${roundNumber}`);
      shuffledOrder.sort((a, b) => {
        const diff = (cumulativeProcessedByCat[a] || 0) - (cumulativeProcessedByCat[b] || 0);
        // Keep seeded randomized order inside close representation bands (delta <= 2)
        if (Math.abs(diff) > 2) return diff;
        return 0;
      });

      const roundIds: string[] = [];
      const countsByCategory: Record<string, number> = {};
      const locationsByCategory: Record<string, string[]> = {};
      const usedLocsInRound = new Set<string>();

      for (const cat of shuffledOrder) {
        const queue = catQueues.get(cat)!;
        if (queue.length === 0) continue;

        const targetQuota =
          minPerCat === maxPerCat
            ? minPerCat
            : minPerCat + Math.floor(rng() * (maxPerCat - minPerCat + 1));
        const pickCount = Math.min(targetQuota, queue.length);

        const pickedLocsForCat: string[] = [];
        for (let p = 0; p < pickCount; p++) {
          // Prefer a location not yet picked in this round for max location diversity
          const lookahead = Math.min(queue.length, 10);
          let bestIdx = 0;
          for (let idx = 0; idx < lookahead; idx++) {
            const loc = queue[idx].locationKey;
            if (!pickedLocsForCat.includes(loc) && !usedLocsInRound.has(loc)) {
              bestIdx = idx;
              break;
            }
            if (!pickedLocsForCat.includes(loc)) {
              bestIdx = idx;
            }
          }
          const [picked] = queue.splice(bestIdx, 1);
          roundIds.push(picked.id);
          orderedIds.push(picked.id);
          countsByCategory[cat] = (countsByCategory[cat] || 0) + 1;
          cumulativeProcessedByCat[cat] = (cumulativeProcessedByCat[cat] || 0) + 1;
          if (!pickedLocsForCat.includes(picked.locationKey)) {
            pickedLocsForCat.push(picked.locationKey);
          }
          usedLocsInRound.add(picked.locationKey);
        }
        if (pickedLocsForCat.length > 0) {
          locationsByCategory[cat] = pickedLocsForCat;
        }
      }

      rounds.push({
        roundNumber,
        countsByCategory,
        locationsByCategory,
        ids: roundIds,
      });
      roundNumber++;
    }

    return {
      orderedIds,
      rounds,
      eligibleCategories,
      eligibleCategoryCounts,
      eligibleLocations: Array.from(eligibleLocationSet).sort(),
      limitedCategoryDiversity,
      diversityNote,
    };
  }
}

export const leadDistributionService = new LeadDistributionService();
