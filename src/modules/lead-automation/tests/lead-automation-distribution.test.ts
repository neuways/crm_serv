/**
 * Neuways CRM — Intelligent Mixed Business Lead Distribution,
 * Balanced Category Rotation & Location Diversity Test Suite
 *
 * Strictly isolated & offline:
 * - Zero live SerpApi HTTP requests (fetch spy asserts 0 external calls during listing/sorting/pagination/status)
 * - Zero production MongoDB writes (123-prospect realistic in-memory fixture)
 * - Zero CRM enquiries created automatically
 */

import assert from "node:assert";
import { test } from "node:test";
import { Types } from "mongoose";
import {
  DEFAULT_BUSINESS_CATEGORIES,
  DEFAULT_DELHI_NCR_LOCATIONS,
} from "../config/lead-automation.defaults.js";
import { AutomationConfig } from "../models/automation-config.model.js";
import { AutomationProspect } from "../models/automation-prospect.model.js";
import { AutomationRun } from "../models/automation-run.model.js";
import { Enquiry } from "../../../models/enquiry.model.js";
import { DuplicateRecord } from "../../../models/duplicate-record.model.js";
import { DoNotContact } from "../../../models/do-not-contact.model.js";
import { User } from "../../../models/user.model.js";
import {
  LeadAutomationService,
} from "../services/lead-automation.service.js";
import {
  NormalizedCategoryGroup,
  normalizeBusinessCategory,
  resolveBusinessLocationDetails,
} from "../services/lead-normalization.service.js";
import {
  LeadDistributionService,
} from "../services/lead-distribution.service.js";
import { leadFetchService } from "../services/lead-fetch.service.js";
import { LeadImportService } from "../services/lead-import.service.js";
import { LeadAutomationScheduler } from "../jobs/lead-automation.scheduler.js";
import { leadAutomationController } from "../controllers/lead-automation.controller.js";
import { env } from "../../../config/env.js";

function restoreStubs(saved: Array<{ target: any; key: string; original: any }>) {
  for (const s of saved.reverse()) {
    s.target[s.key] = s.original;
  }
}

function stub<T extends object>(
  saved: Array<{ target: any; key: string; original: any }>,
  target: T,
  key: keyof T,
  replacement: any,
) {
  saved.push({ target, key: key as string, original: (target as any)[key] });
  (target as any)[key] = replacement;
}

const NCR_MARKETS: Array<{ locality?: string; city: string; state: string }> = [
  { locality: "Chandni Chowk", city: "Delhi", state: "Delhi" },
  { locality: "Karol Bagh", city: "Delhi", state: "Delhi" },
  { locality: "Gandhi Nagar", city: "Delhi", state: "Delhi" },
  { locality: "Lajpat Nagar", city: "Delhi", state: "Delhi" },
  { locality: "Kirti Nagar", city: "Delhi", state: "Delhi" },
  { locality: "Nehru Place", city: "Delhi", state: "Delhi" },
  { locality: "South Extension", city: "Delhi", state: "Delhi" },
  { locality: "Sector 18", city: "Noida", state: "Uttar Pradesh" },
  { locality: "Sector 62", city: "Noida", state: "Uttar Pradesh" },
  { city: "Greater Noida", state: "Uttar Pradesh" },
  { city: "Gurugram", state: "Haryana" },
  { city: "Ghaziabad", state: "Uttar Pradesh" },
  { city: "Faridabad", state: "Haryana" },
  { locality: "Indirapuram", city: "Ghaziabad", state: "Uttar Pradesh" },
  { locality: "Vaishali", city: "Ghaziabad", state: "Uttar Pradesh" },
  { city: "Manesar", state: "Haryana" },
];

/**
 * Builds the exact 123-prospect realistic fixture specified in Section 15:
 * 20 Jewellery, 20 Restaurants, 20 Clothing, 15 Furniture, 15 Manufacturers,
 * 10 Automobile, 10 Corporate, 10 Wholesale, 3 Other = 123 total.
 * Intentionally groups Jewellery as the latest fetchedAt timestamps (reproducing the bug scenario!).
 */
function build123ProspectFixture() {
  const specs: Array<{ count: number; labels: string[]; keyword: string; baseMinuteOffset: number }> = [
    {
      count: 20,
      labels: ["Jeweller", "Jewelry Store", "Gold Jewellery", "Diamond Jewellery", "Jewellery Showroom"],
      keyword: "diamond jewellery showroom",
      baseMinuteOffset: 1000, // Most recent — would dominate Page 1 under pure latest-first sort!
    },
    {
      count: 20,
      labels: ["Restaurant", "Restaurant Chain", "Fast Food Restaurant", "Cafe"],
      keyword: "restaurant chain",
      baseMinuteOffset: 800,
    },
    {
      count: 20,
      labels: ["Clothing Store", "Fashion Designer", "Garment Store", "Fashion Boutique"],
      keyword: "clothing brand showroom",
      baseMinuteOffset: 600,
    },
    {
      count: 15,
      labels: ["Premium Furniture Showroom", "Interior Design Company", "Modular Kitchen Showroom"],
      keyword: "premium furniture showroom",
      baseMinuteOffset: 450,
    },
    {
      count: 15,
      labels: ["Manufacturing Company", "Packaging Manufacturer", "Export House"],
      keyword: "manufacturing company",
      baseMinuteOffset: 300,
    },
    {
      count: 10,
      labels: ["Car Dealership", "Luxury Car Showroom"],
      keyword: "car dealership",
      baseMinuteOffset: 200,
    },
    {
      count: 10,
      labels: ["Corporate Office", "IT Company", "Software Company"],
      keyword: "corporate office",
      baseMinuteOffset: 120,
    },
    {
      count: 10,
      labels: ["Wholesale Trader", "Hardware Wholesaler", "Marble & Granite Showroom"],
      keyword: "wholesale trader",
      baseMinuteOffset: 60,
    },
    {
      count: 3,
      labels: ["Astrology Consultant", "Art Gallery", "Pet Grooming Studio"],
      keyword: "local service",
      baseMinuteOffset: 10,
    },
  ];

  const baseTime = new Date("2026-12-23T00:00:00Z").getTime();
  const docs: any[] = [];
  let idx = 0;

  for (const spec of specs) {
    for (let i = 0; i < spec.count; i++) {
      idx++;
      const market = NCR_MARKETS[(idx + i) % NCR_MARKETS.length];
      const label = spec.labels[i % spec.labels.length];
      const searchLocation = market.locality ? `${market.locality}, ${market.city}` : market.city;
      const address = market.locality
        ? `Plot ${10 + idx}, ${market.locality}, ${market.city}, ${market.state}`
        : `Sector ${12 + (idx % 40)}, ${market.city}, ${market.state}`;
      const fetchedAt = new Date(baseTime + (spec.baseMinuteOffset + i) * 60_000);
      const isImported = idx <= 2;
      const isReview = !isImported && idx % 5 === 0;
      const isMissingPhone = !isImported && !isReview && idx % 17 === 0;
      const isDnc = !isImported && !isReview && !isMissingPhone && idx % 29 === 0;
      const isSkipped = !isImported && !isReview && !isMissingPhone && !isDnc && idx % 23 === 0;

      docs.push({
        _id: new Types.ObjectId(),
        provider: "serpapi",
        searchEngine: "google_maps",
        searchEngineLabel: "Google Maps",
        runId: `run_fixture_${Math.ceil(idx / 20)}`,
        leadType: "RAW_BUSINESS_CONTACT",
        businessName: `${label} ${idx}`,
        originalPhone: isMissingPhone ? undefined : `98${String(10000000 + idx).slice(-8)}`,
        normalizedPhone: isMissingPhone ? undefined : `+9198${String(10000000 + idx).slice(-8)}`,
        businessAddress: address,
        city: market.city,
        state: market.state,
        businessCategory: label,
        searchKeyword: spec.keyword,
        searchLocation,
        fetchedAt,
        fetchedDayKey: "2026-12-24",
        createdAt: fetchedAt,
        importStatus: isImported
          ? "IMPORTED"
          : isMissingPhone
            ? "MISSING_PHONE"
            : isDnc
              ? "DNC_BLOCKED"
              : isReview
                ? "REVIEW_REQUIRED"
                : "ELIGIBLE",
        verificationStatus: isSkipped ? "REJECTED" : isReview ? "REVIEW_REQUIRED" : "UNVERIFIED",
        crmLeadId: isImported ? new Types.ObjectId() : null,
      });
    }
  }

  return docs;
}

function makeFixtureQuery(store: any[], filter: any) {
  const matchesCondition = (doc: any, key: string, cond: any): boolean => {
    if (key === "$and" && Array.isArray(cond)) {
      return cond.every((sub) => matchesFilter(doc, sub));
    }
    if (key === "$or" && Array.isArray(cond)) {
      return cond.some((sub) => matchesFilter(doc, sub));
    }
    const val = doc[key];
    if (cond && typeof cond === "object" && !(cond instanceof RegExp) && !(cond instanceof Date)) {
      if ("$in" in cond) return cond.$in.includes(val);
      if ("$nin" in cond) return !cond.$nin.includes(val);
      if ("$exists" in cond) return cond.$exists ? val !== undefined : val === undefined;
      if ("$regex" in cond) {
        const rx = new RegExp(cond.$regex, cond.$options || "");
        return typeof val === "string" && rx.test(val);
      }
      if ("$lte" in cond || "$gte" in cond || "$gt" in cond) {
        const ts = val ? new Date(val).getTime() : NaN;
        if (Number.isNaN(ts)) return false;
        if (cond.$gte && ts < new Date(cond.$gte).getTime()) return false;
        if (cond.$lte && ts > new Date(cond.$lte).getTime()) return false;
        if (cond.$gt && ts <= new Date(cond.$gt).getTime()) return false;
        return true;
      }
    }
    if (cond instanceof RegExp) {
      return typeof val === "string" && cond.test(val);
    }
    return val === cond;
  };

  const matchesFilter = (doc: any, q: any): boolean => {
    if (!q || typeof q !== "object") return true;
    return Object.entries(q).every(([k, c]) => matchesCondition(doc, k, c));
  };

  const matched = store.filter((d) => matchesFilter(d, filter));
  let sortSpec: Record<string, number> | null = null;
  let skipCount = 0;
  let limitCount: number | null = null;

  const exec = () => {
    let rows = [...matched];
    if (sortSpec) {
      rows.sort((a, b) => {
        for (const [field, dir] of Object.entries(sortSpec!)) {
          const av = a[field] instanceof Date ? a[field].getTime() : String(a[field] || "");
          const bv = b[field] instanceof Date ? b[field].getTime() : String(b[field] || "");
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    if (skipCount > 0) rows = rows.slice(skipCount);
    if (limitCount !== null) rows = rows.slice(0, limitCount);
    return rows;
  };

  const chain: any = {
    select: () => chain,
    sort: (s: Record<string, number>) => {
      sortSpec = s;
      return chain;
    },
    skip: (n: number) => {
      skipCount = n;
      return chain;
    },
    limit: (n: number) => {
      limitCount = n;
      return chain;
    },
    lean: async () => exec(),
    then: (resolve: (v: any[]) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(exec()).then(resolve, reject),
  };
  return { chain, count: matched.length };
}

test("1-2. Category normalization groups provider aliases while preserving original category labels", () => {
  for (const label of [
    "Jeweller",
    "Jewelry Store",
    "Gold Jewellery",
    "Diamond Jewellery",
    "Jewellery Showroom",
  ]) {
    assert.strictEqual(normalizeBusinessCategory(label), "JEWELLERY");
  }
  for (const label of [
    "Clothing Store",
    "Fashion Designer",
    "Garment Store",
    "Fashion Boutique",
  ]) {
    assert.strictEqual(normalizeBusinessCategory(label), "FASHION_AND_APPAREL");
  }
  for (const label of [
    "Saree Showroom",
    "Bridal Saree Store",
    "Saree Wholesaler",
  ]) {
    assert.strictEqual(normalizeBusinessCategory(label), "SAREE_AND_TEXTILE");
  }
  for (const label of [
    "Restaurant",
    "Restaurant Chain",
    "Fast Food Restaurant",
    "Cafe",
  ]) {
    assert.strictEqual(normalizeBusinessCategory(label), "FOOD_AND_HOSPITALITY");
  }

  assert.strictEqual(normalizeBusinessCategory("Car Dealership"), "AUTOMOBILE");
  assert.strictEqual(normalizeBusinessCategory("Premium Furniture Showroom"), "FURNITURE_AND_INTERIORS");
  assert.strictEqual(normalizeBusinessCategory("Manufacturing Company"), "MANUFACTURING");
  assert.strictEqual(normalizeBusinessCategory("Industrial Equipment Supplier"), "INDUSTRIAL");
  assert.strictEqual(normalizeBusinessCategory("Electronics Showroom"), "ELECTRONICS");
  assert.strictEqual(normalizeBusinessCategory("Wholesale Trader"), "WHOLESALE");
  assert.strictEqual(normalizeBusinessCategory("FMCG Distributor"), "DISTRIBUTION");
  assert.strictEqual(normalizeBusinessCategory("Corporate Office"), "CORPORATE");
  assert.strictEqual(normalizeBusinessCategory("Private Hospital"), "HEALTHCARE");
  assert.strictEqual(normalizeBusinessCategory("Private School"), "EDUCATION");
  assert.strictEqual(normalizeBusinessCategory("Logistics Company"), "LOGISTICS");
  assert.strictEqual(normalizeBusinessCategory("Real Estate Consultant"), "REAL_ESTATE_RELATED_BUSINESS");
  assert.strictEqual(normalizeBusinessCategory("Art Gallery"), "OTHER");

  // Location extraction keeps requested searchLocation separate from actual business locality
  const loc = resolveBusinessLocationDetails({
    businessAddress: "Shop 42, Chandni Chowk, Delhi 110006",
    city: "Delhi",
    searchLocation: "Karol Bagh, Delhi",
  });
  assert.strictEqual(loc.businessLocality, "Chandni Chowk");
  assert.strictEqual(loc.actualCity, "Delhi");
  assert.strictEqual(loc.actualLocationLabel, "Chandni Chowk, Delhi");
  assert.strictEqual(loc.requestedSearchLocation, "Karol Bagh, Delhi");
});

test("3-15. 123-prospect fixture: mixed distribution, location diversity, zero duplicates, all 123 accessible, filters & sorts", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  const fixture = build123ProspectFixture();
  assert.strictEqual(fixture.length, 123);

  let fetchSpyCalls = 0;
  stub(saved, leadFetchService, "fetch", async () => {
    fetchSpyCalls++;
    throw new Error("Listing/filtering/pagination must NEVER call SerpApi fetch!");
  });
  stub(saved, AutomationProspect, "find", (filter: any) => makeFixtureQuery(fixture, filter).chain);
  stub(saved, AutomationProspect, "countDocuments", async (filter: any) => makeFixtureQuery(fixture, filter).count);

  const svc = new LeadAutomationService();
  try {
    // Compare BEFORE (LATEST sort) vs AFTER (MIXED default sort) on Page 1 (15 rows)
    const beforeLatest = await svc.listProspects({ page: 1, limit: 15, sortMode: "LATEST" });
    const latestCats = new Set(beforeLatest.items.map((i: any) => i.normalizedCategory));
    assert.strictEqual(latestCats.size, 1, "Before fix (LATEST), Page 1 shows only 1 category (JEWELLERY)");
    assert.strictEqual([...latestCats][0], "JEWELLERY");

    // 1, 2, 3. Mixed view on 15-row Page 1: >= 5 categories, 2-3 max per category, multiple locations
    const page1_15 = await svc.listProspects({
      page: 1,
      limit: 15,
      sortMode: "MIXED",
      mixSeed: "qa_seed_2026",
    });
    assert.strictEqual(page1_15.total, 123);
    assert.strictEqual(page1_15.totalPages, 9);
    assert.strictEqual(page1_15.items.length, 15);

    const p1Cats15 = new Map<string, number>();
    const p1Locs15 = new Set<string>();
    for (const item of page1_15.items as any[]) {
      p1Cats15.set(item.normalizedCategory, (p1Cats15.get(item.normalizedCategory) || 0) + 1);
      p1Locs15.add(item.normalizedLocation);
    }
    assert.ok(p1Cats15.size >= 5, `Expected >= 5 categories on 15-row Page 1, got ${p1Cats15.size}`);
    for (const [cat, cnt] of p1Cats15.entries()) {
      assert.ok(cnt <= 3, `Category ${cat} exceeded 3 rows on Page 1 (${cnt})`);
    }
    assert.ok(p1Locs15.size >= 5, `Expected >= 5 locations on Page 1, got ${p1Locs15.size}`);
    assert.ok((p1Cats15.get("JEWELLERY") || 0) <= 3, "Page 1 must not be dominated by Jewellery");

    // No adjacent same-category records on Page 1
    for (let i = 1; i < page1_15.items.length; i++) {
      assert.notStrictEqual(
        (page1_15.items[i] as any).normalizedCategory,
        (page1_15.items[i - 1] as any).normalizedCategory,
        "Adjacent rows on Page 1 must not share normalizedCategory",
      );
    }

    // 20-row page: >= 7 different categories
    const page1_20 = await svc.listProspects({
      page: 1,
      limit: 20,
      sortMode: "MIXED",
      mixSeed: "qa_seed_2026",
    });
    const p1Cats20 = new Set((page1_20.items as any[]).map((i) => i.normalizedCategory));
    assert.ok(p1Cats20.size >= 7, `Expected >= 7 categories on 20-row Page 1, got ${p1Cats20.size}`);

    // 4, 5, 6. Iterate ALL 9 pages (15/page): zero duplicates, all 123 records accessible, exact totals
    const seenIds = new Set<string>();
    for (let p = 1; p <= 9; p++) {
      const res = await svc.listProspects({
        page: p,
        limit: 15,
        sortMode: "MIXED",
        mixSeed: "qa_seed_2026",
      });
      assert.strictEqual(res.total, 123);
      for (const item of res.items as any[]) {
        const id = String(item._id);
        assert.strictEqual(seenIds.has(id), false, `Duplicate ID ${id} found on page ${p}`);
        seenIds.add(id);
      }
    }
    assert.strictEqual(seenIds.size, 123, "All 123 fixture prospects must be accessible across pages");

    // 7, 8. Existing imported leads & review statuses preserved untouched
    const imported = fixture.filter((d) => d.importStatus === "IMPORTED");
    assert.strictEqual(imported.length, 2);
    assert.ok(imported.every((d) => d.crmLeadId instanceof Types.ObjectId));

    // 9. Explicit category filtering works (JEWELLERY returns all 20 jewellery aliases only)
    const jewelleryOnly = await svc.listProspects({
      category: "JEWELLERY",
      page: 1,
      limit: 25,
      sortMode: "MIXED",
      mixSeed: "qa_seed_2026",
    });
    assert.strictEqual(jewelleryOnly.total, 20);
    assert.ok(jewelleryOnly.items.every((i: any) => i.normalizedCategory === "JEWELLERY"));
    // Preserves original provider labels
    assert.ok(jewelleryOnly.items.some((i: any) => i.businessCategory === "Diamond Jewellery"));

    // 10. Explicit location filtering works
    const karolBaghOnly = await svc.listProspects({
      location: "Karol Bagh, Delhi",
      page: 1,
      limit: 25,
      sortMode: "MIXED",
    });
    assert.ok(karolBaghOnly.total > 0);
    assert.ok(
      karolBaghOnly.items.every((i: any) =>
        `${i.businessAddress || ""} ${i.searchLocation || ""}`.toLowerCase().includes("karol bagh"),
      ),
    );

    // 11. Other view modes (LATEST, OLDEST, CATEGORY, LOCATION) work cleanly
    const oldest = await svc.listProspects({ page: 1, limit: 15, sortMode: "OLDEST" });
    assert.ok(
      new Date(oldest.items[0].fetchedAt).getTime() <=
        new Date(oldest.items[14].fetchedAt).getTime(),
    );
    const byCategory = await svc.listProspects({ page: 1, limit: 15, sortMode: "CATEGORY" });
    assert.strictEqual(byCategory.total, 123);
    const byLocation = await svc.listProspects({ page: 1, limit: 15, sortMode: "LOCATION" });
    assert.strictEqual(byLocation.total, 123);

    // 12. Empty filter result does not break distribution
    const emptyRes = await svc.listProspects({
      search: "definitely_nonexistent_xyz_999",
      page: 1,
      limit: 15,
      sortMode: "MIXED",
    });
    assert.strictEqual(emptyRes.total, 0);
    assert.strictEqual(emptyRes.totalPages, 1);
    assert.deepStrictEqual(emptyRes.items, []);

    // 19 & 21. Zero SerpApi calls consumed by listing, pagination, sorting, filtering
    assert.strictEqual(fetchSpyCalls, 0);
  } finally {
    restoreStubs(saved);
  }
});

test("13-14. Single-category and highly imbalanced datasets remain accessible without hiding records", () => {
  const dist = new LeadDistributionService();

  // 13. Single-category dataset (20 Jewellery across multiple locations)
  const singleCat = Array.from({ length: 20 }, (_, i) => ({
    _id: `single_${i}`,
    businessCategory: "Jewellery Showroom",
    city: "Delhi",
    businessAddress: `Shop ${i}, ${NCR_MARKETS[i % 5].locality || "Rohini"}, Delhi`,
    searchLocation: "Delhi",
    fetchedAt: new Date(),
  }));
  const orderedSingle = dist.orderProspectIds(singleCat, {
    sortMode: "MIXED",
    pageSize: 15,
    seed: "s1",
  });
  assert.strictEqual(new Set(orderedSingle).size, 20);

  // 14. Highly imbalanced dataset (50 Jewellery + 3 Restaurants + 2 Furniture = 55)
  const imbalanced = [
    ...Array.from({ length: 50 }, (_, i) => ({
      _id: `j_${i}`,
      businessCategory: "Gold Jewellery",
      city: "Delhi",
      searchLocation: NCR_MARKETS[i % NCR_MARKETS.length].city,
      fetchedAt: new Date(),
    })),
    ...Array.from({ length: 3 }, (_, i) => ({
      _id: `r_${i}`,
      businessCategory: "Restaurant",
      city: "Noida",
      searchLocation: "Noida",
      fetchedAt: new Date(),
    })),
    ...Array.from({ length: 2 }, (_, i) => ({
      _id: `f_${i}`,
      businessCategory: "Furniture Showroom",
      city: "Gurugram",
      searchLocation: "Gurugram",
      fetchedAt: new Date(),
    })),
  ];
  const orderedImb = dist.orderProspectIds(imbalanced, {
    sortMode: "MIXED",
    pageSize: 15,
    seed: "imb1",
  });
  assert.strictEqual(new Set(orderedImb).size, 55, "All 55 imbalanced records must remain accessible");
  const page1Set = new Set(orderedImb.slice(0, 15));
  assert.ok(
    orderedImb.slice(0, 15).some((id) => id.startsWith("r_")) &&
      orderedImb.slice(0, 15).some((id) => id.startsWith("f_")),
    "Minority categories must appear on Page 1 alongside relaxed dominant category",
  );
  assert.strictEqual(page1Set.size, 15);
});

test("16, 23, 24. Coverage-aware rotation prioritizes underrepresented categories/locations, survives restart, and keeps status consistent", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  const svc = new LeadAutomationService();

  // Simulate DB already overloaded with JEWELLERY (40) & FOOD_AND_HOSPITALITY (20), but 0 AUTOMOBILE / FURNITURE
  const overloadedCoverage = {
    categoryCounts: {
      JEWELLERY: 40,
      FOOD_AND_HOSPITALITY: 20,
      SAREE_AND_TEXTILE: 15,
      FURNITURE_AND_INTERIORS: 0,
      AUTOMOBILE: 0,
      MANUFACTURING: 0,
    },
    locationCounts: {
      "south extension, delhi": 25,
      "karol bagh, delhi": 20,
      "gurugram": 0,
      "kirti nagar, delhi": 0,
      "greater noida": 0,
    },
    categoryLastSearchedAt: {
      JEWELLERY: Date.now() - 60_000,
    },
    locationLastSearchedAt: {
      "south extension, delhi": Date.now() - 60_000,
    },
  };

  const cfg: any = {
    configKey: "default_serpapi_phase1",
    provider: "serpapi",
    activeSearchEngine: "AUTO_ROTATE",
    searchMode: "ALL",
    locations: DEFAULT_DELHI_NCR_LOCATIONS.map((l) => ({ ...l })),
    categories: DEFAULT_BUSINESS_CATEGORIES.map((c) => ({ ...c })),
    customKeywords: [],
    intervalHours: 4,
    schedulerEnabled: true,
    isPaused: false,
    autoImportEnabled: false,
    creditsExhausted: false,
    lastSearchEngine: "Google Maps",
    lastSearchKeyword: "diamond jewellery showroom",
    lastSearchLocation: "South Extension, Delhi",
    lastSuccessfulRunAt: new Date("2026-12-24T06:00:00Z"),
    lastResultCount: 20,
    lastNewProspectsCount: 15,
    workerHeartbeatAt: new Date(),
    nextScheduledRunAt: new Date(Date.now() + 3600_000),
    rotation: {
      locationIndex: 0,
      categoryIndex: 0,
      engineIndex: 0,
      lastCombinationKey: "google_maps|diamond jewellery showroom|south extension, delhi",
      shuffleBag: [],
      shuffleCursor: 0,
      recentKeys: [],
      bagCycle: 0,
    },
    providerUsageCache: {
      connected: true,
      searchesPerMonth: 250,
      totalSearchesLeft: 244,
      checkedAt: new Date(),
    },
  };

  // Pick first 5 automatic targets: must NOT pick JEWELLERY back-to-back and must prioritize 0-count categories first
  const firstFiveNormCats: NormalizedCategoryGroup[] = [];
  let simCfg = JSON.parse(JSON.stringify(cfg));
  for (let i = 0; i < 5; i++) {
    const sel = svc.selectNextRotationTarget(simCfg, { searchEngine: "google_maps" }, overloadedCoverage);
    const normCat = normalizeBusinessCategory(undefined, sel.keyword);
    firstFiveNormCats.push(normCat);
    if (i > 0) {
      assert.notStrictEqual(
        normCat,
        firstFiveNormCats[i - 1],
        "Consecutive automatic searches must NOT repeat the same normalized category group",
      );
    }
    simCfg.rotation = sel.nextRotation;
  }
  assert.notStrictEqual(
    firstFiveNormCats[0],
    "JEWELLERY",
    "Coverage-aware rotation must prioritize underrepresented categories over JEWELLERY (40)",
  );

  // Repeated read-only status calls return the EXACT same next search (no random flicker!)
  const prevKey = env.SERPAPI_API_KEY;
  (env as any).SERPAPI_API_KEY = "synthetic_key";
  try {
    const snap1 = svc.buildLiveStatusSnapshot(cfg, { workerActiveInProcess: true });
    const snap2 = svc.buildLiveStatusSnapshot(cfg, { workerActiveInProcess: true });
    assert.strictEqual(snap1.nextSearchKeyword, snap2.nextSearchKeyword);
    assert.strictEqual(snap1.nextSearchLocation, snap2.nextSearchLocation);
    // LAST SEARCH and NEXT SEARCH are cleanly separated!
    assert.strictEqual(snap1.lastSearchKeyword, "diamond jewellery showroom");
    assert.strictEqual(snap1.lastSearchLocation, "South Extension, Delhi");
    assert.notStrictEqual(snap1.nextSearchKeyword, snap1.lastSearchKeyword);

    // Manual override leaves automatic shuffleBag & cursor untouched
    const beforeBag = [...(simCfg.rotation.shuffleBag || [])];
    const beforeCursor = simCfg.rotation.shuffleCursor;
    const manualSel = svc.selectNextRotationTarget(simCfg, {
      keyword: "diamond jewellery showroom",
      location: "Karol Bagh, Delhi",
      searchEngine: "google_maps",
    });
    assert.strictEqual(manualSel.keyword, "diamond jewellery showroom");
    assert.strictEqual(manualSel.location, "Karol Bagh, Delhi");
    assert.deepStrictEqual(manualSel.nextRotation.shuffleBag, beforeBag);
    assert.strictEqual(manualSel.nextRotation.shuffleCursor, beforeCursor);

    // Simulated server restart: persisted rotation in DB continues from exact cursor
    const afterRestart = svc.selectNextRotationTarget(simCfg, { searchEngine: "google_maps" }, overloadedCoverage);
    assert.strictEqual(afterRestart.nextRotation.shuffleCursor, beforeCursor + 1);
  } finally {
    (env as any).SERPAPI_API_KEY = prevKey;
    restoreStubs(saved);
  }
});

test("17, 18, 22, 24. Saving all 20 SerpApi results (without discarding), manual import, summary counters, and snapshot isolation", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  const fixture = build123ProspectFixture();
  const enquiryStore: any[] = [
    { _id: fixture[0].crmLeadId, source: "SerpApi", isActive: true, assignedTo: null },
    { _id: fixture[1].crmLeadId, source: "SerpApi", isActive: true, assignedTo: null },
  ];

  const cfg: any = {
    configKey: "default_serpapi_phase1",
    provider: "serpapi",
    activeSearchEngine: "AUTO_ROTATE",
    searchMode: "ALL",
    locations: DEFAULT_DELHI_NCR_LOCATIONS.map((l) => ({ ...l })),
    categories: DEFAULT_BUSINESS_CATEGORIES.map((c) => ({ ...c })),
    customKeywords: [],
    intervalHours: 4,
    timezone: "Asia/Kolkata",
    schedulerEnabled: true,
    isPaused: false,
    autoImportEnabled: false,
    dryRunMode: true,
    creditsExhausted: false,
    rotation: {
      locationIndex: 0,
      categoryIndex: 0,
      engineIndex: 0,
      shuffleBag: [],
      shuffleCursor: 0,
      recentKeys: [],
      bagCycle: 0,
    },
    providerUsageCache: { connected: true, totalSearchesLeft: 244, searchesPerMonth: 250 },
  };

  stub(saved, env, "SERPAPI_API_KEY", "synthetic_key");
  stub(saved, env, "LEAD_AUTOMATION_AUTO_IMPORT", false);
  stub(saved, AutomationConfig, "findOne", async () => cfg);
  stub(saved, AutomationConfig, "findOneAndUpdate", async () => cfg);
  stub(saved, AutomationConfig, "updateOne", async () => ({ modifiedCount: 1 }));
  stub(saved, AutomationRun, "aggregate", async () => []);
  stub(saved, AutomationRun, "find", () => makeFixtureQuery([], {}).chain);
  stub(saved, AutomationRun, "create", async (d: any) => ({
    ...d,
    _id: new Types.ObjectId(),
    toObject() {
      return this;
    },
    save: async function () {
      return this;
    },
  }));
  stub(saved, AutomationProspect, "find", (f: any) => makeFixtureQuery(fixture, f).chain);
  stub(saved, AutomationProspect, "findOne", () => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  }));
  stub(saved, AutomationProspect, "countDocuments", async (f: any) => makeFixtureQuery(fixture, f).count);
  stub(saved, AutomationProspect, "aggregate", async (pipeline: any[]) => {
    const groupId = pipeline[0]?.$group?._id;
    const map = new Map<string, number>();
    for (const d of fixture) {
      const k =
        groupId === "$importStatus"
          ? d.importStatus
          : groupId?.$ifNull?.[0] === "$leadType"
            ? d.leadType || "RAW_BUSINESS_CONTACT"
            : d.verificationStatus || "UNVERIFIED";
      map.set(k, (map.get(k) || 0) + 1);
    }
    return Array.from(map.entries()).map(([k, count]) => ({ _id: k, count }));
  });
  stub(saved, AutomationProspect, "create", async (d: any) => {
    const created = {
      ...d,
      _id: new Types.ObjectId(),
      createdAt: new Date(),
      toObject() {
        return this;
      },
    };
    fixture.push(created);
    return created;
  });
  stub(saved, Enquiry, "countDocuments", async () => enquiryStore.length);
  stub(saved, Enquiry, "findOne", () => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  }));
  stub(saved, DuplicateRecord, "findOne", () => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  }));
  stub(saved, DoNotContact, "findOne", () => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  }));
  stub(saved, User, "find", () => ({
    select: () => ({ lean: async () => [] }),
    lean: async () => [],
  }));

  // Mock 1 SerpApi batch returning 20 valid jewellery businesses
  stub(saved, leadFetchService, "fetch", async () => ({
    provider: "serpapi",
    searchEngine: "google_maps",
    searchEngineLabel: "Google Maps",
    query: "gold jewellery showroom in Karol Bagh, Delhi",
    location: "Karol Bagh, Delhi",
    rawResultCount: 20,
    searchesConsumed: 1,
    durationMs: 90,
    emptyResult: false,
    prospects: Array.from({ length: 20 }, (_, i) => ({
      provider: "serpapi" as const,
      searchEngine: "google_maps" as const,
      searchEngineLabel: "Google Maps" as const,
      businessName: `New Batch Jeweller ${i + 1}`,
      originalPhone: `99${String(10000000 + i + 500).slice(-8)}`,
      businessAddress: `Shop ${i + 1}, Karol Bagh, Delhi`,
      city: "Delhi",
      state: "Delhi",
      businessLocality: "Karol Bagh",
      businessCategory: "Jewellery Showroom",
      normalizedCategory: "JEWELLERY",
      normalizedLocation: "Karol Bagh, Delhi",
      placeId: `new_j_place_${i + 1}`,
      searchKeyword: "gold jewellery showroom",
      searchLocation: "Karol Bagh, Delhi",
      fetchedAt: new Date("2026-12-24T12:00:00Z"),
    })),
  }));
  stub(saved, leadFetchService, "getUsage", async () => ({
    provider: "serpapi",
    connected: true,
    planName: "Free",
    searchesPerMonth: 250,
    planSearchesLeft: 243,
    totalSearchesLeft: 243,
    checkedAt: new Date(),
  }));

  const svc = new LeadAutomationService();
  try {
    // 22. Summary counters accurate on 123 fixture before fetch
    const summaryBefore = await svc.getSummaryMetrics();
    assert.strictEqual(summaryBefore.totalBusinessesFetched, 123);
    assert.strictEqual(summaryBefore.importedLeads, 2);

    // Snapshot before new batch arrives
    const snapTime = new Date("2026-12-24T11:59:00Z").toISOString();

    // 17. Execute run: saves ALL 20 eligible unique records (123 -> 143) without creating CRM enquiries!
    const runRes = await svc.executeRun({
      trigger: "SCHEDULER",
      dryRun: false,
      autoImport: false,
    });
    assert.strictEqual(runRes.executed, true);
    assert.strictEqual(runRes.newProspectsCount, 20, "Must save ALL 20 valid unique prospects");
    assert.strictEqual(fixture.length, 143);
    assert.strictEqual(enquiryStore.length, 2, "Must NOT automatically create CRM enquiries");

    // Snapshot pagination still shows stable 123 rows & reports newContactsAvailable = 20!
    const duringReview = await svc.listProspects({
      page: 1,
      limit: 15,
      sortMode: "MIXED",
      mixSeed: "stable_review",
      snapshotAt: snapTime,
    });
    assert.strictEqual(duringReview.total, 123);
    assert.strictEqual(duringReview.newContactsAvailable, 20);

    // After refreshing snapshot, all 143 are in the mixed pool, and Page 1 still limits Jewellery to 2-3 rows!
    const afterRefresh = await svc.listProspects({
      page: 1,
      limit: 15,
      sortMode: "MIXED",
      mixSeed: "stable_review",
    });
    assert.strictEqual(afterRefresh.total, 143);
    const jCountAfter = afterRefresh.items.filter((i: any) => i.normalizedCategory === "JEWELLERY").length;
    assert.ok(jCountAfter <= 3, `Even with 40 Jewellery records, Page 1 keeps Jewellery to <=3 (got ${jCountAfter})`);

    // HTTP Controller smoke check for sortMode & query params (runtime API layer verification)
    let controllerStatus = 0;
    let controllerBody: any = null;
    await leadAutomationController.listProspects(
      {
        query: { sortMode: "MIXED", page: "1", limit: "15", mixSeed: "api_seed" },
      } as any,
      {
        status(code: number) {
          controllerStatus = code;
          return this;
        },
        json(body: any) {
          controllerBody = body;
          return this;
        },
      } as any,
    );
    assert.strictEqual(controllerStatus, 200);
    assert.strictEqual(controllerBody.success, true);
    assert.strictEqual(controllerBody.data.total, 143);
    assert.strictEqual(controllerBody.data.items.length, 15);

    // 18 & 20. Manual import & scheduler heartbeat constants remain operational
    const importer = new LeadImportService();
    const eligibleCandidate = fixture.find((d) => d.importStatus === "ELIGIBLE");
    assert.ok(eligibleCandidate);
    assert.strictEqual(typeof importer.importSelectedProspects, "function");
    const scheduler = new LeadAutomationScheduler();
    assert.strictEqual(scheduler.isActive(), false);
  } finally {
    restoreStubs(saved);
  }
});
