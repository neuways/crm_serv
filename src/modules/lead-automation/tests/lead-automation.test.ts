/**
 * Neuways CRM — Lead Automation (Phase 1: SerpApi) Comprehensive Offline Test Suite
 *
 * Strictly offline:
 * - Zero real HTTP calls to serpapi.com (all fetch implementations are mocked)
 * - Zero writes to production MongoDB (all Mongoose model queries/writes are stubbed in memory)
 * - Zero real API key exposure (uses synthetic test key only)
 */

import assert from "node:assert";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { Types } from "mongoose";
import {
  SerpApiProvider,
  SerpApiProviderError,
  redactSecret,
} from "../providers/serpapi.provider.js";
import {
  LeadValidationService,
  isLikelyIndianLandlineOrTollFree,
} from "../services/lead-validation.service.js";
import { LeadDeduplicationService } from "../services/lead-deduplication.service.js";
import { LeadUsageService } from "../services/lead-usage.service.js";
import { LeadFetchService } from "../services/lead-fetch.service.js";
import { LeadImportService } from "../services/lead-import.service.js";
import {
  LeadAutomationService,
  computeNextScheduledRun,
} from "../services/lead-automation.service.js";
import { LeadAutomationScheduler } from "../jobs/lead-automation.scheduler.js";
import {
  DEFAULT_BUSINESS_CATEGORIES,
  DEFAULT_BUYER_REQUIREMENT_KEYWORDS,
  DEFAULT_CATEGORY_MARKET_PAIRS,
  DEFAULT_DELHI_NCR_LOCATIONS,
  DEFAULT_EXPANSION_KEYWORDS,
  DEFAULT_SCHEDULE_SLOTS,
  formatAutomationLocationLabel,
  getIstBuckets,
} from "../config/lead-automation.defaults.js";
import { Enquiry, SERPAPI_LEAD_SOURCE } from "../../../models/enquiry.model.js";
import { DuplicateRecord } from "../../../models/duplicate-record.model.js";
import { DoNotContact } from "../../../models/do-not-contact.model.js";
import { User } from "../../../models/user.model.js";
import { FollowUpTask } from "../../../models/follow-up-task.model.js";
import { AutomationConfig } from "../models/automation-config.model.js";
import { AutomationRun } from "../models/automation-run.model.js";
import { AutomationProspect } from "../models/automation-prospect.model.js";
import { enquiryService } from "../../../services/enquiry.service.js";
import { env } from "../../../config/env.js";
import { requireRole } from "../../../middlewares/auth.middleware.js";

const FAKE_TEST_KEY = "test_fake_serpapi_key_do_not_leak_999";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeChainableLean<T>(value: T) {
  const obj: any = {
    select: () => obj,
    sort: () => obj,
    skip: () => obj,
    limit: () => obj,
    populate: () => obj,
    lean: async () => value,
    then: (resolve: (v: T) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(value).then(resolve, reject),
  };
  return obj;
}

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

// ---------------------------------------------------------------------------
// 1. Google Maps response parsing & separate provider IDs
// ---------------------------------------------------------------------------
test("1. Parses official SerpApi Google Maps local_results without merging place_id/data_id/cid", async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.strictEqual(url.searchParams.get("engine"), "google_maps");
    assert.strictEqual(url.searchParams.get("type"), "search");
    assert.strictEqual(url.searchParams.get("start"), null, "Pagination must stay disabled");
    return makeJsonResponse({
      search_metadata: { id: "search_maps_001" },
      local_results: [
        {
          position: 1,
          title: "Bikanervala Express Noida",
          place_id: "ChIJ_PLACE_1",
          data_id: "0x390ce:0x111",
          data_cid: "1234567890",
          phone: "+91 98765 43210",
          address: "Sector 18, Noida, Uttar Pradesh 201301",
          website: "https://bikanervala.example.com",
          rating: 4.4,
          reviews: 320,
          type: "Restaurant",
        },
      ],
    });
  };

  const provider = new SerpApiProvider({ apiKey: FAKE_TEST_KEY, fetchImpl: mockFetch });
  const result = await provider.fetchLeads({
    keyword: "Restaurant Chain",
    location: "Noida",
    city: "Noida",
    country: "India",
    language: "English",
    searchEngine: "google_maps",
  });

  assert.strictEqual(result.searchesConsumed, 1);
  assert.strictEqual(result.searchEngineLabel, "Google Maps");
  assert.strictEqual(result.prospects.length, 1);
  const p = result.prospects[0];
  assert.strictEqual(p.businessName, "Bikanervala Express Noida");
  assert.strictEqual(p.placeId, "ChIJ_PLACE_1");
  assert.strictEqual(p.dataId, "0x390ce:0x111");
  assert.strictEqual(p.cid, "1234567890");
  assert.strictEqual(p.rating, 4.4);
  assert.strictEqual(p.reviewCount, 320);
  assert.strictEqual(p.city, "Noida");
  assert.strictEqual(p.state, "Uttar Pradesh");
});

// ---------------------------------------------------------------------------
// 2. Google Search structured local business parsing (ignores organic snippets)
// ---------------------------------------------------------------------------
test("2. Parses Google Search local_results.places and ignores unrelated organic snippet phones", async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.strictEqual(url.searchParams.get("engine"), "google");
    return makeJsonResponse({
      search_metadata: { id: "search_web_001" },
      organic_results: [
        {
          title: "Random Blog About Franchises",
          snippet: "Call 9999999999 for blog ads — NOT a business lead",
        },
      ],
      local_results: {
        places: [
          {
            position: 1,
            title: "Haldiram Outlet Gurugram",
            place_id: "ChIJ_GUR_1",
            phone: "09811122233",
            address: "MG Road, Gurugram, Haryana",
            type: "Food court",
          },
          {
            position: 2,
            title: "Listing Without Phone",
            place_id: "ChIJ_NOPHONE",
            address: "DLF Cyber City, Gurugram, Haryana",
          },
        ],
      },
    });
  };

  const provider = new SerpApiProvider({ apiKey: FAKE_TEST_KEY, fetchImpl: mockFetch });
  const result = await provider.fetchLeads({
    keyword: "food franchise",
    location: "Gurugram",
    country: "India",
    language: "English",
    searchEngine: "google",
  });

  assert.strictEqual(result.prospects.length, 2, "Must ignore organic_results snippet phone");
  assert.strictEqual(result.prospects[0].businessName, "Haldiram Outlet Gurugram");
  assert.strictEqual(result.prospects[1].originalPhone, undefined);
});

// ---------------------------------------------------------------------------
// 3, 4, 5. Phone validation, missing/invalid/landline & Indian normalization
// ---------------------------------------------------------------------------
test("3-5. Validates missing, invalid, landline (REVIEW_REQUIRED), and equivalent Indian mobile formats", () => {
  const validator = new LeadValidationService();

  const missing = validator.validatePhone(undefined);
  assert.strictEqual(missing.status, "MISSING_PHONE");

  const invalid = validator.validatePhone("abc-not-a-phone");
  assert.strictEqual(invalid.status, "INVALID_PHONE");

  assert.strictEqual(isLikelyIndianLandlineOrTollFree("0120-4123456"), true);
  assert.strictEqual(isLikelyIndianLandlineOrTollFree("011-23456789"), true);
  assert.strictEqual(isLikelyIndianLandlineOrTollFree("+91 120 4123456"), true);
  const landline = validator.validatePhone("0120-4123456");
  assert.strictEqual(landline.status, "REVIEW_REQUIRED");
  assert.strictEqual(landline.isLandline, true);

  const variants = [
    "9876543210",
    "+91 98765 43210",
    "09876543210",
    "+91-98765-43210",
    "(+91) 98765-43210",
  ];
  const normalizedSet = new Set(
    variants.map((v) => {
      const r = validator.validatePhone(v);
      assert.strictEqual(r.ok, true, `Expected valid for ${v}`);
      return r.normalizedPhone;
    }),
  );
  assert.strictEqual(normalizedSet.size, 1);
  assert.strictEqual([...normalizedSet][0], "+919876543210");

  // Out-of-region business goes to REVIEW_REQUIRED
  const outOfRegion = validator.validateProspect(
    {
      provider: "serpapi",
      searchEngine: "google_maps",
      searchEngineLabel: "Google Maps",
      businessName: "Mumbai Cafe",
      originalPhone: "9876543210",
      businessAddress: "Bandra West, Mumbai, Maharashtra",
      city: "Mumbai",
      searchKeyword: "cafe chain",
      searchLocation: "Noida",
      fetchedAt: new Date(),
    },
    DEFAULT_DELHI_NCR_LOCATIONS,
  );
  assert.strictEqual(outOfRegion.status, "REVIEW_REQUIRED");
  assert.strictEqual(outOfRegion.isGeoRelevant, false);
});

// ---------------------------------------------------------------------------
// 6-14. Multi-layer Deduplication, DNC & Employee Collision Protection
// ---------------------------------------------------------------------------
test("6-14. Deduplicates batch, Place ID, cross-engine, previous run, active/inactive/rejected CRM leads, DNC, and employee phone", async () => {
  const dedup = new LeadDeduplicationService();
  const saved: Array<{ target: any; key: string; original: any }> = [];

  try {
    let dncMatch: any = null;
    let empMatches: any[] = [];
    let prospectPlaceMatch: any = null;
    let prospectPhoneMatch: any = null;
    let enquiryMatch: any = null;
    let dupRecordMatch: any = null;

    stub(saved, DoNotContact, "findOne", () => makeChainableLean(dncMatch));
    stub(saved, User, "find", () => makeChainableLean(empMatches));
    stub(saved, AutomationProspect, "findOne", (q: any) =>
      makeChainableLean(q.placeId ? prospectPlaceMatch : prospectPhoneMatch),
    );
    stub(saved, Enquiry, "findOne", () => makeChainableLean(enquiryMatch));
    stub(saved, DuplicateRecord, "findOne", () => makeChainableLean(dupRecordMatch));

    const batch = dedup.createBatchContext();
    const baseProspect = {
      provider: "serpapi" as const,
      searchEngine: "google_maps" as const,
      searchEngineLabel: "Google Maps" as const,
      businessName: "Alpha Gym Franchise",
      originalPhone: "9876500001",
      businessAddress: "Sector 62, Noida, UP",
      city: "Noida",
      placeId: "PLACE_ALPHA",
      searchKeyword: "gym franchise",
      searchLocation: "Noida",
      fetchedAt: new Date(),
    };

    // First prospect is eligible
    const r1 = await dedup.checkProspect(baseProspect, "+919876500001", batch);
    assert.strictEqual(r1.status, "ELIGIBLE");
    assert.strictEqual(r1.dedupeKey, "phone:+919876500001");

    // 6. Duplicate phone in same batch
    const rBatchPhone = await dedup.checkProspect(
      { ...baseProspect, placeId: "PLACE_BETA" },
      "+919876500001",
      batch,
    );
    assert.strictEqual(rBatchPhone.status, "DUPLICATE");

    // Shared phone with conflicting business name -> REVIEW_REQUIRED
    const rShared = await dedup.checkProspect(
      { ...baseProspect, businessName: "Completely Different Bakery", placeId: "PLACE_GAMMA" },
      "+919876500001",
      batch,
    );
    assert.strictEqual(rShared.status, "REVIEW_REQUIRED");

    // 7. Duplicate Place ID in same batch
    const rBatchPlace = await dedup.checkProspect(baseProspect, "+919876500002", batch);
    assert.strictEqual(rBatchPlace.status, "DUPLICATE");

    // 8-9. Cross-engine / previous run duplicate
    prospectPlaceMatch = { _id: new Types.ObjectId(), businessName: "Alpha Gym", searchEngineLabel: "Google Maps" };
    const rCrossEngine = await dedup.checkProspect(
      { ...baseProspect, searchEngine: "google", searchEngineLabel: "Google Search", placeId: "PLACE_PREV" },
      "+919876500003",
      dedup.createBatchContext(),
    );
    assert.strictEqual(rCrossEngine.status, "DUPLICATE");
    assert.strictEqual(rCrossEngine.matchedSource, "AUTOMATION_PROSPECT_PLACE_ID");
    prospectPlaceMatch = null;

    // 10-12. Existing CRM lead (active, inactive, rejected)
    enquiryMatch = { _id: new Types.ObjectId(), isActive: true, assignedTo: new Types.ObjectId(), currentStage: "FOLLOW_UP" };
    assert.strictEqual(
      (await dedup.checkProspect({ ...baseProspect, placeId: "P1" }, "+919876500004", dedup.createBatchContext())).status,
      "DUPLICATE",
    );
    enquiryMatch = { _id: new Types.ObjectId(), isActive: false, rejection: { closureType: "REJECTED" } };
    assert.strictEqual(
      (await dedup.checkProspect({ ...baseProspect, placeId: "P2" }, "+919876500005", dedup.createBatchContext())).status,
      "DUPLICATE",
    );
    enquiryMatch = { _id: new Types.ObjectId(), isActive: false, currentStage: "DEAL_DONE" };
    assert.strictEqual(
      (await dedup.checkProspect({ ...baseProspect, placeId: "P3" }, "+919876500006", dedup.createBatchContext())).status,
      "DUPLICATE",
    );
    enquiryMatch = null;

    // Existing DuplicateRecord blocks automatic creation without flooding DuplicateRecord
    dupRecordMatch = { _id: new Types.ObjectId(), status: "PENDING" };
    assert.strictEqual(
      (await dedup.checkProspect({ ...baseProspect, placeId: "P4" }, "+919876500007", dedup.createBatchContext())).status,
      "DUPLICATE",
    );
    dupRecordMatch = null;

    // 13. DNC protection
    dncMatch = { _id: new Types.ObjectId(), isDoNotContact: true };
    const rDnc = await dedup.checkProspect({ ...baseProspect, placeId: "P5" }, "+919876500008", dedup.createBatchContext());
    assert.strictEqual(rDnc.status, "DNC_BLOCKED");
    dncMatch = null;

    // 14. Employee mobile collision protection
    empMatches = [{ _id: new Types.ObjectId(), name: "Ravi Sales", role: "SALES", normalizedPhone: "9876500009" }];
    const rEmp = await dedup.checkProspect({ ...baseProspect, placeId: "P6" }, "+919876500009", dedup.createBatchContext());
    assert.strictEqual(rEmp.status, "REVIEW_REQUIRED");
    assert.strictEqual(rEmp.matchedSource, "EMPLOYEE_PHONE");
  } finally {
    restoreStubs(saved);
  }
});

// ---------------------------------------------------------------------------
// 15-17. Unassigned creation, zero round-robin, no fake property/budget/remark
// ---------------------------------------------------------------------------
test("15-17. Trusted automation creation leaves lead unassigned with zero round-robin and clean metadata", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  let savedDoc: any = null;
  let roundRobinCalled = false;
  let initialTaskSaved = false;

  try {
    stub(saved, enquiryService as any, "isMobileDncRestricted", async () => false);
    stub(saved, enquiryService as any, "findDuplicates", async () => []);
    stub(saved, enquiryService as any, "attachReportingHierarchyToEnquiry", async (doc: any) => doc);
    stub(saved, User, "find", () => {
      roundRobinCalled = true;
      return makeChainableLean([{ _id: new Types.ObjectId(), name: "Agent Should Not Be Picked" }]);
    });
    stub(saved, Enquiry.prototype, "save", async function (this: any) {
      savedDoc = this;
      return this;
    });
    stub(saved, FollowUpTask.prototype, "save", async function (this: any) {
      initialTaskSaved = true;
      return this;
    });

    const result = await enquiryService.createAutomationUnassignedEnquiry({
      businessName: "Spice Route Restaurant Chain",
      mobile: "+919876543210",
      source: SERPAPI_LEAD_SOURCE,
      automationMetadata: {
        provider: "serpapi",
        searchEngine: "Google Maps",
        placeId: "ChIJ_SPICE",
        businessCategory: "Restaurant Chain",
        businessAddress: "Sector 18, Noida",
        searchKeyword: "restaurant chain",
        searchLocation: "Noida",
        originalPhone: "+91 98765 43210",
        fetchedAt: new Date(),
        runId: "run_test_1",
        prospectId: new Types.ObjectId().toString(),
      },
    });

    assert.strictEqual(result.success, true);
    assert.ok(savedDoc, "Enquiry document should be saved");
    assert.strictEqual(savedDoc.assignedTo, null, "Must remain strictly unassigned");
    assert.strictEqual(savedDoc.isAssignmentLocked, false, "Must remain unlocked for manual Admin assign");
    assert.strictEqual(savedDoc.source, "SerpApi");
    assert.strictEqual(savedDoc.status, "ACTIVE");
    assert.strictEqual(savedDoc.preferredLocation, undefined, "Must not invent preferredLocation");
    assert.strictEqual(savedDoc.projectName, undefined, "Must not invent projectName");
    assert.strictEqual(savedDoc.budgetMin, undefined, "Must not invent budget");
    assert.strictEqual(savedDoc.requirement, undefined, "Must not invent requirement");
    assert.strictEqual(savedDoc.remark, undefined, "Must not invent remark");
    assert.strictEqual(roundRobinCalled, false, "Round-robin must NOT run");
    assert.strictEqual(initialTaskSaved, false, "Unassigned lead must NOT spawn FollowUpTask");
  } finally {
    restoreStubs(saved);
  }
});

// ---------------------------------------------------------------------------
// 18-21. Role-based Authorization: ADMIN allowed, MANAGER/TL/SALES denied
// ---------------------------------------------------------------------------
test("18-21. ADMIN middleware permits ADMIN and blocks MANAGER, TEAM_LEADER, and SALES with HTTP 403", () => {
  const middleware = requireRole("ADMIN");
  const invoke = (role: "ADMIN" | "MANAGER" | "TEAM_LEADER" | "SALES") => {
    let statusCode = 200;
    let nextCalled = false;
    const req: any = { user: { id: "u1", name: "User", email: "u@x.com", role } };
    const res: any = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json() {
        return this;
      },
    };
    middleware(req, res, () => {
      nextCalled = true;
    });
    return { statusCode, nextCalled };
  };

  assert.deepStrictEqual(invoke("ADMIN"), { statusCode: 200, nextCalled: true });
  assert.deepStrictEqual(invoke("MANAGER"), { statusCode: 403, nextCalled: false });
  assert.deepStrictEqual(invoke("TEAM_LEADER"), { statusCode: 403, nextCalled: false });
  assert.deepStrictEqual(invoke("SALES"), { statusCode: 403, nextCalled: false });
});

// ---------------------------------------------------------------------------
// 22-24. Actual Provider Credits (Zero Artificial Limits) & Live Status States
// ---------------------------------------------------------------------------
test("22-24. Usage service removes artificial daily/monthly/hourly/reserve caps and respects actual provider credits only", async () => {
  const usageService = new LeadUsageService();
  const saved: Array<{ target: any; key: string; original: any }> = [];

  try {
    let call = 0;
    stub(saved, AutomationRun, "aggregate", async () => {
      call++;
      if (call === 1) return [{ total: 100 }]; // Even high hourly count is NOT artificially blocked
      if (call === 2) return [{ total: 200 }]; // Even high daily count is NOT artificially blocked
      return [{ total: 500 }];
    });

    // Credits available (42 left) -> ALLOWED despite high historical usage
    const activeSnap = await usageService.checkQuota({
      provider: "serpapi",
      creditsExhausted: false,
      providerUsageCache: { totalSearchesLeft: 42, searchesPerMonth: 250 },
    });
    assert.strictEqual(activeSnap.allowed, true);
    assert.strictEqual(activeSnap.providerRemaining, 42);
    assert.strictEqual(activeSnap.creditsExhausted, false);

    // Credits truly exhausted (0 left) -> BLOCKED & marked exhausted
    call = 0;
    const exhaustedSnap = await usageService.checkQuota({
      provider: "serpapi",
      creditsExhausted: false,
      providerUsageCache: { totalSearchesLeft: 0, searchesPerMonth: 250 },
    });
    assert.strictEqual(exhaustedSnap.allowed, false);
    assert.strictEqual(exhaustedSnap.creditsExhausted, true);
    assert.match(exhaustedSnap.reason || "", /exhausted/i);
  } finally {
    restoreStubs(saved);
  }
});

test("24b. buildLiveStatusSnapshot accurately reports all 5 visual states including stale worker heartbeat", () => {
  const svc = new LeadAutomationService();
  const baseCfg: any = {
    provider: "serpapi",
    activeSearchEngine: "AUTO_ROTATE",
    locations: DEFAULT_DELHI_NCR_LOCATIONS,
    categories: DEFAULT_BUSINESS_CATEGORIES.filter((c) => c.enabled),
    customKeywords: [],
    intervalHours: 4,
    schedulerEnabled: true,
    isPaused: false,
    autoImportEnabled: false,
    creditsExhausted: false,
    lastConnectionError: null,
    workerHeartbeatAt: new Date(),
    lockUntil: null,
    providerUsageCache: { connected: true, totalSearchesLeft: 120, searchesPerMonth: 250 },
    rotation: { locationIndex: 0, categoryIndex: 0, engineIndex: 0 },
  };
  const prevKey = env.SERPAPI_API_KEY;
  (env as any).SERPAPI_API_KEY = FAKE_TEST_KEY;
  try {
    // GREEN
    const running = svc.buildLiveStatusSnapshot(baseCfg, { workerActiveInProcess: true });
    assert.strictEqual(running.liveStatus, "CONNECTED_RUNNING");
    assert.strictEqual(running.statusLabel, "Connected · Automation Running");
    assert.strictEqual(running.workerStatus, "ONLINE");

    // BLUE
    const fetching = svc.buildLiveStatusSnapshot({
      ...baseCfg,
      lockUntil: new Date(Date.now() + 60_000),
    });
    assert.strictEqual(fetching.liveStatus, "FETCHING");
    assert.strictEqual(fetching.workerStatus, "FETCHING");

    // YELLOW
    const paused = svc.buildLiveStatusSnapshot({ ...baseCfg, isPaused: true });
    assert.strictEqual(paused.liveStatus, "PAUSED");

    // ORANGE
    const exhausted = svc.buildLiveStatusSnapshot({
      ...baseCfg,
      providerUsageCache: { connected: true, totalSearchesLeft: 0, searchesPerMonth: 250 },
    });
    assert.strictEqual(exhausted.liveStatus, "CREDITS_EXHAUSTED");

    // RED (stale heartbeat -> offline worker)
    const staleWorker = svc.buildLiveStatusSnapshot(
      { ...baseCfg, workerHeartbeatAt: new Date(Date.now() - 10 * 60_000) },
      { workerActiveInProcess: false },
    );
    assert.strictEqual(staleWorker.liveStatus, "DISCONNECTED");
    assert.strictEqual(staleWorker.workerStatus, "OFFLINE");
  } finally {
    (env as any).SERPAPI_API_KEY = prevKey;
  }
});

// ---------------------------------------------------------------------------
// 25-28. Concurrency Lock, Restart Recovery, Location & Keyword Rotation
// ---------------------------------------------------------------------------
test("25-28. Distributed lock, restart recovery, and persisted location/keyword/engine rotation work cleanly", async () => {
  const svc = new LeadAutomationService();
  const saved: Array<{ target: any; key: string; original: any }> = [];

  try {
    // 25. Lock contention prevents concurrent execution
    stub(saved, AutomationConfig, "findOneAndUpdate", async () => null);
    assert.strictEqual(await svc.acquireLock("run_b"), false);

    // 26. Restart recovery marks stale RUNNING runs as INTERRUPTED
    let modified = 0;
    stub(saved, AutomationRun, "updateMany", async () => {
      modified = 2;
      return { modifiedCount: 2 };
    });
    stub(saved, AutomationProspect, "find", () => makeChainableLean([]));
    const rec = await svc.recoverInterruptedRuns();
    assert.strictEqual(rec.interruptedRuns, 2);
    assert.strictEqual(modified, 2);

    // 27-28. Expanded 36 Delhi NCR commercial markets & 11 balanced business groups
    assert.strictEqual(DEFAULT_DELHI_NCR_LOCATIONS.length, 36);
    assert.strictEqual(
      DEFAULT_DELHI_NCR_LOCATIONS.filter((l) => l.marketRegion === "Noida").length,
      8,
    );
    assert.strictEqual(
      DEFAULT_DELHI_NCR_LOCATIONS.filter((l) => l.marketRegion === "Delhi").length,
      17,
    );
    assert.strictEqual(
      DEFAULT_DELHI_NCR_LOCATIONS.filter((l) => l.marketRegion === "Other NCR").length,
      11,
    );

    const groups = new Set(DEFAULT_BUSINESS_CATEGORIES.map((c) => c.group));
    assert.strictEqual(groups.size, 11);
    for (const expectedGroup of [
      "Saree, Fashion & Textile",
      "Jewellery",
      "Automobile",
      "Furniture & Interiors",
      "Electronics",
      "Hospitality",
      "Manufacturing & Industrial",
      "Wholesale & Distribution",
      "Healthcare",
      "Education",
      "Corporate Businesses",
    ]) {
      assert.ok(groups.has(expectedGroup), `Missing business group: ${expectedGroup}`);
    }
    assert.ok(
      DEFAULT_BUSINESS_CATEGORIES.some((c) => c.keyword === "premium saree showroom" && c.enabled),
      "Premium saree showroom must be enabled by default",
    );
    assert.ok(
      DEFAULT_BUSINESS_CATEGORIES.filter((c) => c.enabled).length >= 15,
      "Balanced default categories should span far beyond restaurants",
    );

    assert.strictEqual(
      formatAutomationLocationLabel({ city: "Indirapuram", locality: "Indirapuram" }),
      "Indirapuram",
    );
    assert.strictEqual(
      formatAutomationLocationLabel({ city: "Vaishali", locality: "Vaishali" }),
      "Vaishali",
    );
    assert.strictEqual(
      formatAutomationLocationLabel({ city: "Vasundhara", locality: "Vasundhara" }),
      "Vasundhara",
    );
    assert.strictEqual(DEFAULT_BUYER_REQUIREMENT_KEYWORDS.length, 15);
    assert.strictEqual(DEFAULT_EXPANSION_KEYWORDS.length, 10);

    // Persistent shuffle-bag rotation for smaller custom location sets (>= 2)
    const smallCfg: any = {
      activeSearchEngine: "AUTO_ROTATE",
      locations: DEFAULT_DELHI_NCR_LOCATIONS.slice(0, 2), // Sector 18 Noida, Sector 62 Noida
      categories: DEFAULT_BUSINESS_CATEGORIES.filter((c) => c.enabled),
      customKeywords: [],
      rotation: { locationIndex: 0, categoryIndex: 0, engineIndex: 0, shuffleBag: [], shuffleCursor: 0, recentKeys: [] },
    };
    const step1 = svc.selectNextRotationTarget(smallCfg);
    assert.ok(["Sector 18, Noida", "Sector 62, Noida"].includes(step1.location));
    assert.strictEqual(step1.searchEngine, "google_maps");
    assert.ok(Array.isArray(step1.nextRotation.shuffleBag) && step1.nextRotation.shuffleBag.length >= 2);
    assert.strictEqual(step1.nextRotation.shuffleCursor, 1);

    smallCfg.rotation = step1.nextRotation;
    const step2 = svc.selectNextRotationTarget(smallCfg);
    assert.ok(["Sector 18, Noida", "Sector 62, Noida"].includes(step2.location));
    assert.notStrictEqual(
      `${step2.keyword}|${step2.location}`,
      `${step1.keyword}|${step1.location}`,
      "Consecutive shuffle-bag picks must not repeat the exact same pair",
    );
    assert.strictEqual(step2.nextRotation.shuffleCursor, 2);

    // Balanced shuffle-bag rotation for full Delhi NCR sets (>= 10)
    const fullCfg: any = {
      activeSearchEngine: "AUTO_ROTATE",
      locations: DEFAULT_DELHI_NCR_LOCATIONS,
      categories: DEFAULT_BUSINESS_CATEGORIES.filter((c) => c.enabled),
      customKeywords: [],
      rotation: { locationIndex: 0, categoryIndex: 0, engineIndex: 0, shuffleBag: [], shuffleCursor: 0, recentKeys: [] },
    };
    const seenPairs = new Set<string>();
    let prevKey = "";
    for (let i = 0; i < DEFAULT_CATEGORY_MARKET_PAIRS.length; i++) {
      const target = svc.selectNextRotationTarget(fullCfg);
      const currKey = `${target.keyword.toLowerCase()}|${target.location.toLowerCase()}`;
      assert.strictEqual(target.searchEngine, "google_maps");
      if (i > 0) {
        assert.notStrictEqual(currKey, prevKey, "Must avoid repeating consecutive combinations");
      }
      seenPairs.add(currKey);
      prevKey = currKey;
      fullCfg.rotation = target.nextRotation;
    }
    assert.strictEqual(
      seenPairs.size,
      DEFAULT_CATEGORY_MARKET_PAIRS.length,
      "Must pick unique combinations across the shuffle-bag cycle without skipping",
    );

    // Manual override works for Noida / Gurugram / Greater Noida / Saree Showroom
    assert.strictEqual(svc.selectNextRotationTarget(fullCfg, { location: "Gurugram" }).location, "Gurugram");
    assert.strictEqual(svc.selectNextRotationTarget(fullCfg, { location: "Noida" }).location, "Noida");
    assert.strictEqual(svc.selectNextRotationTarget(fullCfg, { location: "Greater Noida" }).location, "Greater Noida");
    const sareeTarget = svc.selectNextRotationTarget(fullCfg, {
      keyword: "premium saree showroom",
      location: "Chandni Chowk, Delhi",
      searchEngine: "google_maps",
    });
    assert.strictEqual(sareeTarget.keyword, "premium saree showroom");
    assert.strictEqual(sareeTarget.location, "Chandni Chowk, Delhi");

    // listProspects supports hasWebsite and hasExpansionEvidence filters
    const capturedFilters: any[] = [];
    stub(saved, AutomationProspect, "find", (f: any) => {
      capturedFilters.push(f);
      return makeChainableLean([]);
    });
    stub(saved, AutomationProspect, "countDocuments", async () => 0);
    await svc.listProspects({ hasWebsite: true, hasExpansionEvidence: true });
    assert.ok(capturedFilters.length === 1);
    assert.deepStrictEqual(capturedFilters[0].website, { $exists: true, $nin: [null, ""] });
    assert.ok(Array.isArray(capturedFilters[0].$and), "hasExpansionEvidence must add $and filter");
  } finally {
    restoreStubs(saved);
  }
});

// ---------------------------------------------------------------------------
// 29-30. Empty response & API error handling (no retry on 401/429)
// ---------------------------------------------------------------------------
test("29-30. Handles empty responses cleanly and never retries 401 or 429 quota failures", async () => {
  const emptyProvider = new SerpApiProvider({
    apiKey: FAKE_TEST_KEY,
    fetchImpl: async () => makeJsonResponse({ search_metadata: { id: "empty_1" }, local_results: [] }),
  });
  const emptyRes = await emptyProvider.fetchLeads({
    keyword: "gym franchise",
    location: "Faridabad",
    country: "India",
    language: "English",
    searchEngine: "google_maps",
  });
  assert.strictEqual(emptyRes.emptyResult, true);
  assert.strictEqual(emptyRes.prospects.length, 0);

  let authAttempts = 0;
  const authFailProvider = new SerpApiProvider({
    apiKey: FAKE_TEST_KEY,
    maxTransientRetries: 2,
    fetchImpl: async () => {
      authAttempts++;
      return makeJsonResponse({ error: `Invalid api_key=${FAKE_TEST_KEY}` }, 401);
    },
  });
  await assert.rejects(
    () =>
      authFailProvider.fetchLeads({
        keyword: "gym franchise",
        location: "Noida",
        country: "India",
        language: "English",
        searchEngine: "google_maps",
      }),
    (err: unknown) => {
      assert.ok(err instanceof SerpApiProviderError);
      assert.strictEqual(err.code, "AUTH_FAILED");
      assert.strictEqual(err.message.includes(FAKE_TEST_KEY), false, "API key must be redacted");
      return true;
    },
  );
  assert.strictEqual(authAttempts, 1, "Must NEVER retry 401 auth errors");

  let quotaAttempts = 0;
  const quotaFailProvider = new SerpApiProvider({
    apiKey: FAKE_TEST_KEY,
    maxTransientRetries: 2,
    fetchImpl: async () => {
      quotaAttempts++;
      return makeJsonResponse({ error: "Your account has run out of searches." }, 429);
    },
  });
  await assert.rejects(
    () =>
      quotaFailProvider.fetchLeads({
        keyword: "gym franchise",
        location: "Noida",
        country: "India",
        language: "English",
        searchEngine: "google_maps",
      }),
    (err: unknown) =>
      err instanceof SerpApiProviderError && err.code === "QUOTA_EXHAUSTED",
  );
  assert.strictEqual(quotaAttempts, 1, "Must NEVER retry quota exhaustion");
});

// ---------------------------------------------------------------------------
// 31-32, 36, 38. Dry-run creates zero enquiries, 5 selected import, recovery, feature flag
// ---------------------------------------------------------------------------
test("31-32 & 38. Selected 5 leads import cleanly and orphaned Enquiry recovery prevents duplicates", async () => {
  const importer = new LeadImportService();
  const saved: Array<{ target: any; key: string; original: any }> = [];
  const createdIds: string[] = [];

  try {
    const ids = Array.from({ length: 5 }, () => new Types.ObjectId().toString());
    const prospects = ids.map((id, i) => ({
      _id: new Types.ObjectId(id),
      provider: "serpapi",
      searchEngine: "google_maps",
      searchEngineLabel: "Google Maps",
      runId: "run_batch_5",
      businessName: `Commercial Prospect ${i + 1}`,
      originalPhone: `987654321${i}`,
      normalizedPhone: `+91987654321${i}`,
      importStatus: "ELIGIBLE",
      crmLeadId: null,
      fetchedAt: new Date(),
    }));

    stub(saved, AutomationProspect, "findById", async (id: string) =>
      prospects.find((p) => p._id.toString() === id) || null,
    );
    stub(saved, Enquiry, "findOne", () => makeChainableLean(null));
    stub(saved, AutomationProspect, "findOneAndUpdate", async (q: any) =>
      prospects.find((p) => p._id.toString() === q._id.toString()) || null,
    );
    stub(saved, AutomationProspect, "updateOne", async () => ({ modifiedCount: 1 }));
    stub(saved, enquiryService as any, "createAutomationUnassignedEnquiry", async () => {
      const leadId = new Types.ObjectId();
      createdIds.push(leadId.toString());
      return { success: true, isDuplicate: false, enquiry: { _id: leadId } };
    });

    const summary = await importer.importSelectedProspects(ids);
    assert.strictEqual(summary.attempted, 5);
    assert.strictEqual(summary.imported, 5);
    assert.strictEqual(createdIds.length, 5);

    // 38. Partial import recovery links existing Enquiry without creating a second Enquiry
    const orphanProspect = prospects[0];
    const orphanLeadId = new Types.ObjectId();
    let createCalledOnRecovery = false;
    stub(saved, Enquiry, "findOne", () => makeChainableLean({ _id: orphanLeadId }));
    stub(saved, enquiryService as any, "createAutomationUnassignedEnquiry", async () => {
      createCalledOnRecovery = true;
      return { success: true, isDuplicate: false, enquiry: { _id: new Types.ObjectId() } };
    });
    const recoveryRes = await importer.importProspectById(orphanProspect._id.toString());
    assert.strictEqual(recoveryRes.outcome, "IMPORTED");
    assert.strictEqual(recoveryRes.crmLeadId, orphanLeadId.toString());
    assert.strictEqual(createCalledOnRecovery, false, "Recovery must not create duplicate enquiry");
  } finally {
    restoreStubs(saved);
  }
});

// ---------------------------------------------------------------------------
// 36. Paused scheduler safety & IST schedule slots
// ---------------------------------------------------------------------------
test("36. Scheduler stays idle when paused and defines 6 alternating IST 4-hour slots", async () => {
  assert.strictEqual(DEFAULT_SCHEDULE_SLOTS.length, 6);
  assert.strictEqual(DEFAULT_SCHEDULE_SLOTS[0].searchEngine, "google_maps");
  assert.strictEqual(DEFAULT_SCHEDULE_SLOTS[1].searchEngine, "google");

  const scheduler = new LeadAutomationScheduler();
  const saved: Array<{ target: any; key: string; original: any }> = [];
  stub(saved, AutomationConfig, "findOne", async () => ({
    schedulerEnabled: false,
    isPaused: true,
    creditsExhausted: false,
  }));
  try {
    const res = await scheduler.tick(new Date("2026-12-23T02:30:00Z")); // 08:00 AM IST
    assert.strictEqual(res.triggered, false);
    assert.match(res.reason || "", /paused|disabled/i);
  } finally {
    restoreStubs(saved);
  }

  const ist = getIstBuckets(new Date("2026-12-23T02:30:00Z"));
  assert.strictEqual(ist.hourIst, 8);
  assert.ok(computeNextScheduledRun(4, new Date("2026-12-23T02:30:00Z")) instanceof Date);
});

// ---------------------------------------------------------------------------
// 39-40. Provider registry extensibility & API key confidentiality
// ---------------------------------------------------------------------------
test("39-40. Provider registry is extensible and API key is never exposed in serialized config or errors", () => {
  const fetchSvc = new LeadFetchService([
    new SerpApiProvider({ apiKey: FAKE_TEST_KEY }),
  ]);
  assert.deepStrictEqual(fetchSvc.listProviderIds(), ["serpapi"]);

  const redacted = redactSecret(
    `Request failed for https://serpapi.com/search.json?api_key=${FAKE_TEST_KEY}&q=noida`,
    FAKE_TEST_KEY,
  );
  assert.strictEqual(redacted.includes(FAKE_TEST_KEY), false);
  assert.match(redacted, /\[REDACTED\]/);

  const svc = new LeadAutomationService();
  const serialized = svc.serializeConfig({
    provider: "serpapi",
    activeSearchEngine: "AUTO_ROTATE",
    locations: [],
    categories: [],
    customKeywords: [],
    maxSearchesPerRun: 1,
    intervalHours: 4,
    timezone: "Asia/Kolkata",
    autoImportEnabled: false,
    dryRunMode: true,
    schedulerEnabled: false,
    isPaused: true,
    rotation: { locationIndex: 0, categoryIndex: 0, engineIndex: 0 },
    updatedAt: new Date(),
  } as any);
  const serializedStr = JSON.stringify(serialized);
  assert.strictEqual(serializedStr.includes("SERPAPI_API_KEY"), false);
  if (env.SERPAPI_API_KEY) {
    assert.strictEqual(serializedStr.includes(env.SERPAPI_API_KEY), false);
  }

  // Verify frontend source never mentions SERPAPI_API_KEY or VITE_SERPAPI
  const clientEnvPath = path.resolve(process.cwd(), "../client/src/services/lead-automation.service.ts");
  if (fs.existsSync(clientEnvPath)) {
    const content = fs.readFileSync(clientEnvPath, "utf8");
    assert.strictEqual(content.includes("SERPAPI_API_KEY"), false);
    assert.strictEqual(content.includes("VITE_SERPAPI"), false);
  }
});
