/**
 * Neuways CRM — Lead Automation Reliability, Heartbeat, Recovery & Shuffle-Bag Rotation Tests
 *
 * Strictly offline:
 * - Zero live SerpApi HTTP requests
 * - Zero production MongoDB writes (in-memory stubs)
 * - Zero real API key exposure
 */

import assert from "node:assert";
import { test } from "node:test";
import {
  DEFAULT_BUSINESS_CATEGORIES,
  DEFAULT_DELHI_NCR_LOCATIONS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_STALE_THRESHOLD_MS,
} from "../config/lead-automation.defaults.js";
import {
  LeadAutomationScheduler,
  HEARTBEAT_INTERVAL_MS as SCHEDULER_HB_MS,
  HEARTBEAT_STALE_THRESHOLD_MS as SCHEDULER_STALE_MS,
} from "../jobs/lead-automation.scheduler.js";
import { AutomationConfig } from "../models/automation-config.model.js";
import { AutomationRun } from "../models/automation-run.model.js";
import { AutomationProspect } from "../models/automation-prospect.model.js";
import { Enquiry } from "../../../models/enquiry.model.js";
import { DuplicateRecord } from "../../../models/duplicate-record.model.js";
import { DoNotContact } from "../../../models/do-not-contact.model.js";
import { User } from "../../../models/user.model.js";
import {
  SerpApiProvider,
  resolveSafeGoogleSearchLocation,
} from "../providers/serpapi.provider.js";
import { LeadAutomationService, leadAutomationService } from "../services/lead-automation.service.js";
import { leadImportService } from "../services/lead-import.service.js";
import { leadFetchService } from "../services/lead-fetch.service.js";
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

function makeMockQuery<T = any>(resolveRows: () => T | Promise<T>) {
  const execFn = async () => await resolveRows();
  const chain: any = {
    select: () => chain,
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: () => chain,
    exec: execFn,
    then: (onFulfilled: any, onRejected: any) => execFn().then(onFulfilled, onRejected),
    catch: (onRejected: any) => execFn().catch(onRejected),
  };
  return chain;
}

function makeBaseConfig(overrides: Record<string, unknown> = {}) {
  return {
    configKey: "default_serpapi_phase1",
    provider: "serpapi",
    activeSearchEngine: "AUTO_ROTATE",
    searchMode: "ALL",
    locations: DEFAULT_DELHI_NCR_LOCATIONS.map((l) => ({ ...l })),
    categories: DEFAULT_BUSINESS_CATEGORIES.map((c) => ({ ...c })),
    customKeywords: [],
    maxSearchesPerRun: 1,
    intervalHours: 4,
    timezone: "Asia/Kolkata",
    autoImportEnabled: false,
    dryRunMode: true,
    schedulerEnabled: true,
    isPaused: false,
    creditsExhausted: false,
    lastConnectionError: null,
    workerOwner: "worker_123_abc",
    workerStatus: "ONLINE",
    workerHeartbeatAt: new Date(),
    lastRunAt: new Date(Date.now() - 3 * 60 * 60_000),
    lastAttemptedRunAt: new Date(Date.now() - 3 * 60 * 60_000),
    lastSuccessfulRunAt: new Date(Date.now() - 3 * 60 * 60_000),
    lastResultCount: 20,
    consecutiveFailures: 0,
    lastSanitizedError: null,
    lastRecoveryAt: new Date(Date.now() - 10 * 60_000),
    nextScheduledRunAt: new Date(Date.now() + 60 * 60_000),
    lockOwner: null,
    lockUntil: null,
    rotation: {
      locationIndex: 0,
      categoryIndex: 0,
      engineIndex: 0,
      shuffleBag: [],
      shuffleCursor: 0,
      recentKeys: [],
    },
    providerUsageCache: {
      planName: "Free",
      searchesPerMonth: 250,
      planSearchesLeft: 245,
      totalSearchesLeft: 245,
      connected: true,
      checkedAt: new Date(),
    },
    save: async function () {
      return this;
    },
    ...overrides,
  };
}

test("1. Heartbeat constants are 30s interval and 120s stale threshold (4x safety margin)", () => {
  assert.strictEqual(HEARTBEAT_INTERVAL_MS, 30_000);
  assert.strictEqual(HEARTBEAT_STALE_THRESHOLD_MS, 120_000);
  assert.strictEqual(SCHEDULER_HB_MS, 30_000);
  assert.strictEqual(SCHEDULER_STALE_MS, 120_000);
});

test("2. 4-hour idle wait with fresh heartbeat stays CONNECTED_RUNNING / ONLINE with telemetry", () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  stub(saved, env, "SERPAPI_API_KEY", "synthetic_test_key_123456");
  try {
    const svc = new LeadAutomationService();
    const freshConfig = makeBaseConfig({
      lastSuccessfulRunAt: new Date(Date.now() - 3.9 * 60 * 60_000),
      workerHeartbeatAt: new Date(Date.now() - 25_000), // 25s old (< 120s)
      nextScheduledRunAt: new Date(Date.now() + 6 * 60_000),
    });

    const snap = svc.buildLiveStatusSnapshot(freshConfig as any, { workerActiveInProcess: false });
    assert.strictEqual(snap.liveStatus, "CONNECTED_RUNNING");
    assert.strictEqual(snap.workerStatus, "ONLINE");
    assert.strictEqual(snap.connected, true);
    assert.strictEqual(snap.connectionError, null);
    assert.strictEqual(snap.heartbeatIntervalSec, 30);
    assert.strictEqual(snap.heartbeatStaleThresholdSec, 120);
    assert.strictEqual(snap.lastResultCount, 20);
    assert.strictEqual(snap.consecutiveFailures, 0);
    assert.strictEqual(snap.workerOwner, "worker_123_abc");
    assert.ok(snap.lastRecoveryAt);
    assert.ok(snap.lastAttemptedFetchAt);
  } finally {
    restoreStubs(saved);
  }
});

test("3. Stale heartbeat (> 120s) truthfully reports DISCONNECTED / OFFLINE", () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  stub(saved, env, "SERPAPI_API_KEY", "synthetic_test_key_123456");
  try {
    const svc = new LeadAutomationService();
    const staleConfig = makeBaseConfig({
      workerHeartbeatAt: new Date(Date.now() - 180_000), // 3 minutes old (> 120s)
    });

    const snap = svc.buildLiveStatusSnapshot(staleConfig as any, { workerActiveInProcess: false });
    assert.strictEqual(snap.liveStatus, "DISCONNECTED");
    assert.strictEqual(snap.workerStatus, "OFFLINE");
    assert.strictEqual(snap.connected, false);
    assert.match(snap.connectionError || "", /heartbeat is stale or offline/i);
  } finally {
    restoreStubs(saved);
  }
});

test("4. restoreFromPersistedState restores active worker even when env flags are false, and respects intentional pause", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  const scheduler = new LeadAutomationScheduler();
  let updateCount = 0;
  let lastUpdate: any = null;

  const warnings: string[] = [];
  const origWarn = console.warn;
  let fetchCalls = 0;

  stub(saved, env, "NODE_ENV", "production");
  stub(saved, env, "LEAD_AUTOMATION_SCHEDULER_ENABLED", false);
  stub(saved, globalThis, "fetch", (async () => {
    fetchCalls++;
    throw new Error("Unexpected HTTP request during restoreFromPersistedState");
  }) as any);
  stub(saved, console, "warn", ((...args: unknown[]) => {
    warnings.push(args.map((a) => String(a)).join(" "));
    origWarn.apply(console, args);
  }) as any);
  stub(saved, AutomationConfig, "findOne", async () =>
    makeBaseConfig({ schedulerEnabled: true, isPaused: false, creditsExhausted: false }),
  );
  stub(saved, AutomationConfig, "updateOne", async (filter: any, update: any) => {
    updateCount++;
    lastUpdate = { filter, update };
    return { modifiedCount: 1 };
  });
  stub(saved, AutomationRun, "updateMany", async () => ({ modifiedCount: 0 }));
  stub(saved, AutomationProspect, "find", () => makeMockQuery(() => []));

  try {
    const restored = await scheduler.restoreFromPersistedState();
    assert.strictEqual(restored, true);
    assert.strictEqual(scheduler.isActive(), true, "Independent 30s heartbeat timer must start");
    assert.strictEqual(scheduler.isSchedulerTimerActive(), true, "60s slot poll timer must start");
    assert.ok(updateCount >= 1);
    assert.strictEqual(lastUpdate.update.$set.workerStatus, "ONLINE");
    assert.ok(lastUpdate.filter.$or, "Heartbeat write must use race-safe $or timestamp guard");
    assert.strictEqual(fetchCalls, 0, "Scheduler restoration must consume zero SerpApi credits");
    assert.strictEqual(
      warnings.filter((w) => w.includes("Interrupted run recovery warning")).length,
      0,
      `Recovery must execute cleanly without recovery warnings (saw: ${warnings.join(" | ")})`,
    );
    scheduler.stop();

    // Intentionally paused config must NEVER auto-resume
    stub(saved, AutomationConfig, "findOne", async () =>
      makeBaseConfig({ schedulerEnabled: true, isPaused: true, creditsExhausted: false }),
    );
    const pausedScheduler = new LeadAutomationScheduler();
    const restoredPaused = await pausedScheduler.restoreFromPersistedState();
    assert.strictEqual(restoredPaused, false);
    assert.strictEqual(pausedScheduler.isActive(), false);
    assert.strictEqual(lastUpdate.update.$set.workerStatus, "STOPPED");
    pausedScheduler.stop();
  } finally {
    scheduler.stop();
    restoreStubs(saved);
  }
});

test("5. Atomic lastSlotKey claim prevents duplicate execution for the same scheduled slot", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  const scheduler = new LeadAutomationScheduler();
  let claimCalls = 0;

  stub(saved, AutomationConfig, "findOne", async () =>
    makeBaseConfig({ schedulerEnabled: true, isPaused: false, lastSlotKey: "2026-12-23T00" }),
  );
  stub(saved, AutomationConfig, "updateOne", async () => ({ modifiedCount: 1 }));
  stub(saved, AutomationConfig, "findOneAndUpdate", async () => {
    claimCalls++;
    return null; // Simulate another worker instance already claiming the slot
  });

  try {
    const res = await scheduler.tick(new Date("2026-12-23T02:30:00Z")); // 08:00 AM IST
    assert.strictEqual(claimCalls, 1);
    assert.strictEqual(res.triggered, false);
    assert.match(res.reason || "", /claimed by another instance/i);
  } finally {
    restoreStubs(saved);
  }
});

test("6. resolveSafeGoogleSearchLocation fixes unsupported Noida Extension and NCR sub-localities", () => {
  assert.strictEqual(
    resolveSafeGoogleSearchLocation("Noida Extension"),
    "Noida, Uttar Pradesh, India",
  );
  assert.strictEqual(
    resolveSafeGoogleSearchLocation("Greater Noida West"),
    "Noida, Uttar Pradesh, India",
  );
  assert.strictEqual(
    resolveSafeGoogleSearchLocation("Greater Noida"),
    "Noida, Uttar Pradesh, India",
  );
  assert.strictEqual(
    resolveSafeGoogleSearchLocation("Yamuna Expressway"),
    "Noida, Uttar Pradesh, India",
  );
  assert.strictEqual(
    resolveSafeGoogleSearchLocation("Indirapuram"),
    "Ghaziabad, Uttar Pradesh, India",
  );
  assert.strictEqual(
    resolveSafeGoogleSearchLocation("Manesar"),
    "Gurgaon, Haryana, India",
  );
  assert.strictEqual(
    resolveSafeGoogleSearchLocation("Faridabad"),
    "Faridabad, Haryana, India",
  );
  assert.strictEqual(
    resolveSafeGoogleSearchLocation("Chandni Chowk, Delhi"),
    "Delhi, India",
  );
});

test("7. SerpApi Google Search request sends safe canonical location while keeping locality inside q", async () => {
  let capturedUrl: URL | null = null;
  const provider = new SerpApiProvider({
    apiKey: "synthetic_key_999",
    fetchImpl: async (input) => {
      capturedUrl = new URL(String(input));
      return new Response(
        JSON.stringify({ search_metadata: { id: "s1" }, organic_results: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  await provider.fetchLeads({
    keyword: "commercial space required",
    location: "Noida Extension",
    city: "Noida Extension",
    country: "India",
    language: "English",
    searchEngine: "google",
  });

  assert.ok(capturedUrl);
  assert.strictEqual((capturedUrl as URL).searchParams.get("location"), "Noida, Uttar Pradesh, India");
  assert.match((capturedUrl as URL).searchParams.get("q") || "", /Noida Extension/i);
});

test("8. Persistent shuffle-bag rotation avoids consecutive repeats, respects disabled items, and survives manual Find Leads", () => {
  const svc = new LeadAutomationService();
  const cfg = makeBaseConfig();

  // Simulate 12 consecutive automatic rotations persisting rotation state each time
  const seen = new Set<string>();
  let prevKeyword = "";
  let prevLocation = "";

  for (let i = 0; i < 12; i++) {
    const sel = svc.selectNextRotationTarget(cfg as any, { searchEngine: "google_maps" });
    if (i > 0) {
      assert.ok(
        sel.keyword.toLowerCase() !== prevKeyword || sel.location.toLowerCase() !== prevLocation,
        `Step ${i}: rotation must not repeat exact previous pair (${sel.keyword} | ${sel.location})`,
      );
    }
    assert.ok(Array.isArray(sel.nextRotation.shuffleBag));
    assert.ok((sel.nextRotation.shuffleBag?.length || 0) >= 10);
    assert.strictEqual(typeof sel.nextRotation.shuffleCursor, "number");
    assert.ok(Array.isArray(sel.nextRotation.recentKeys));

    seen.add(`${sel.keyword.toLowerCase()}|${sel.location.toLowerCase()}`);
    prevKeyword = sel.keyword.toLowerCase();
    prevLocation = sel.location.toLowerCase();
    cfg.rotation = sel.nextRotation as any;
  }
  assert.strictEqual(seen.size, 12, "All 12 automatic picks within one shuffle-bag cycle must be unique");

  // Manual Find Leads override must NOT reset or consume automatic shuffleBag/shuffleCursor
  const savedBag = [...(cfg.rotation.shuffleBag || [])];
  const savedCursor = cfg.rotation.shuffleCursor;
  const savedRecent = [...(cfg.rotation.recentKeys || [])];

  const manualSel = svc.selectNextRotationTarget(cfg as any, {
    searchEngine: "google_maps",
    keyword: "private hospital",
    location: "Gurugram",
  });
  assert.deepStrictEqual(manualSel.nextRotation.shuffleBag, savedBag);
  assert.strictEqual(manualSel.nextRotation.shuffleCursor, savedCursor);
  assert.deepStrictEqual(manualSel.nextRotation.recentKeys, savedRecent);

  // Disabled locations must be excluded from new shuffle bags
  const restrictedCfg = makeBaseConfig({
    locations: DEFAULT_DELHI_NCR_LOCATIONS.map((l) => ({
      ...l,
      enabled: l.city === "Noida",
    })),
    rotation: {
      locationIndex: 0,
      categoryIndex: 0,
      engineIndex: 0,
      shuffleBag: [],
      shuffleCursor: 0,
      recentKeys: [],
    },
  });
  const noidaSel = svc.selectNextRotationTarget(restrictedCfg as any, {
    searchEngine: "google_maps",
  });
  assert.strictEqual(noidaSel.city, "Noida");
});

test("9. Start triggers exactly one initial search when idle; repeated Start clicks do not duplicate", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  const svc = new LeadAutomationService();
  let state = makeBaseConfig({ schedulerEnabled: false, isPaused: true, lockUntil: null });

  stub(saved, AutomationConfig, "findOne", async () => state);
  stub(saved, leadFetchService, "healthCheck", async () => ({
    provider: "serpapi",
    ok: true,
    configured: true,
    message: "OK",
    engines: { google_maps: "READY", google: "READY" },
    usage: {
      provider: "serpapi",
      connected: true,
      planName: "Free",
      searchesPerMonth: 250,
      planSearchesLeft: 245,
      totalSearchesLeft: 245,
      checkedAt: new Date(),
    },
    checkedAt: new Date(),
  }));

  try {
    const first = await svc.startOrResumeVerified("START", { id: "u1", name: "Admin" });
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.shouldTriggerInitialRun, true);
    assert.strictEqual(state.schedulerEnabled, true);
    assert.strictEqual(state.isPaused, false);

    // Repeated Start click while already running
    const second = await svc.startOrResumeVerified("START", { id: "u1", name: "Admin" });
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.shouldTriggerInitialRun, false);

    // Resume must NOT force an extra immediate search
    state.isPaused = true;
    const resumed = await svc.startOrResumeVerified("RESUME", { id: "u1", name: "Admin" });
    assert.strictEqual(resumed.ok, true);
    assert.strictEqual(resumed.shouldTriggerInitialRun, false);
  } finally {
    restoreStubs(saved);
  }
});

test("10. Manual Review Mode executeRun stores lastResultCount, creates zero CRM enquiries, and resets failure count", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  const svc = new LeadAutomationService();
  let enquiryCreateCalled = false;
  let finalConfigUpdate: any = null;

  stub(saved, AutomationConfig, "findOne", async () => makeBaseConfig());
  stub(saved, AutomationConfig, "findOneAndUpdate", async () => makeBaseConfig());
  stub(saved, AutomationConfig, "updateOne", async (_f: any, u: any) => {
    if (u?.$set?.lastResultCount !== undefined) {
      finalConfigUpdate = u;
    }
    return { modifiedCount: 1 };
  });
  stub(saved, AutomationRun, "aggregate", async () => []);
  stub(saved, AutomationRun, "create", async (doc: any) => ({
    ...doc,
    toObject() {
      return this;
    },
    save: async function () {
      return this;
    },
  }));
  stub(saved, AutomationProspect, "create", async (doc: any) => ({
    ...doc,
    _id: "p1",
    toObject() {
      return this;
    },
  }));
  stub(saved, AutomationProspect, "findOne", () => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  }));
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
  stub(saved, User, "findOne", () => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  }));
  stub(saved, Enquiry, "create", async () => {
    enquiryCreateCalled = true;
    return {};
  });
  stub(saved, leadFetchService, "fetch", async () => ({
    provider: "serpapi",
    searchEngine: "google_maps",
    searchEngineLabel: "Google Maps",
    query: "premium saree showroom in Chandni Chowk, Delhi",
    location: "Chandni Chowk, Delhi",
    rawResultCount: 1,
    prospects: [
      {
        provider: "serpapi",
        searchEngine: "google_maps",
        searchEngineLabel: "Google Maps",
        businessName: "Test Heritage Sarees",
        originalPhone: "9876543210",
        businessAddress: "Chandni Chowk, Delhi",
        city: "Delhi",
        state: "Delhi",
        searchKeyword: "premium saree showroom",
        searchLocation: "Chandni Chowk, Delhi",
        fetchedAt: new Date(),
      },
    ],
    searchesConsumed: 1,
    providerSearchId: "mock_id",
    durationMs: 120,
    emptyResult: false,
  }));
  stub(saved, leadFetchService, "getUsage", async () => ({
    provider: "serpapi",
    connected: true,
    planName: "Free",
    searchesPerMonth: 250,
    planSearchesLeft: 244,
    totalSearchesLeft: 244,
    checkedAt: new Date(),
  }));

  try {
    const res = await svc.executeRun({
      trigger: "SCHEDULER",
      dryRun: true,
      autoImport: false,
    });
    assert.strictEqual(res.executed, true);
    assert.strictEqual(res.status, "COMPLETED", `Expected COMPLETED, got ${res.status}: ${(res as any).reason || ""}`);
    assert.strictEqual(enquiryCreateCalled, false, "Manual Review Mode must create ZERO CRM enquiries");
    assert.ok(finalConfigUpdate);
    assert.strictEqual(finalConfigUpdate.$set.lastResultCount, 1);
    assert.strictEqual(finalConfigUpdate.$set.consecutiveFailures, 0);
    assert.strictEqual(finalConfigUpdate.$set.lastSanitizedError, null);
    assert.ok(finalConfigUpdate.$set.rotation?.shuffleBag?.length > 0);
  } finally {
    restoreStubs(saved);
  }
});

test("11. recoverOrphanedImports & recoverInterruptedRuns reconcile orphaned FAILED prospect with existing Enquiry without duplicates or SerpApi credits", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];
  const orphanedId = "69aa00000000000000000011";
  const unimportedId = "69aa00000000000000000012";
  const existingLeadId = "69aa00000000000000000099";
  const preImportedLeadId = "69aa00000000000000000088";

  const prospects = [
    { _id: orphanedId, importStatus: "FAILED", crmLeadId: null as any },
    { _id: unimportedId, importStatus: "ELIGIBLE", crmLeadId: null as any },
    { _id: "69aa00000000000000000013", importStatus: "IMPORTED", crmLeadId: preImportedLeadId },
  ];
  const enquiries = [
    { _id: existingLeadId, automationMetadata: { prospectId: orphanedId } },
    { _id: preImportedLeadId, automationMetadata: { prospectId: "69aa00000000000000000013" } },
  ];
  let createdEnquiryCount = 0;
  let fetchCalls = 0;

  stub(saved, globalThis, "fetch", (async () => {
    fetchCalls++;
    throw new Error("Unexpected HTTP request during recovery");
  }) as any);
  stub(saved, AutomationRun, "updateMany", async () => ({ modifiedCount: 1 }));
  stub(saved, AutomationProspect, "find", (filter: any = {}) =>
    makeMockQuery(() => {
      const statuses = filter?.importStatus?.$in || [];
      return prospects.filter(
        (p) =>
          (statuses.length === 0 || statuses.includes(p.importStatus)) &&
          (filter?.crmLeadId === null ? p.crmLeadId === null : true),
      );
    }),
  );
  stub(saved, Enquiry, "findOne", (filter: any = {}) =>
    makeMockQuery(() => {
      const pid = filter?.["automationMetadata.prospectId"];
      return enquiries.find((e) => e.automationMetadata?.prospectId === pid) || null;
    }),
  );
  stub(saved, Enquiry, "create", (async () => {
    createdEnquiryCount++;
    throw new Error("Recovery must not create duplicate CRM Enquiry records");
  }) as any);
  stub(saved, AutomationProspect, "updateOne", async (filter: any, update: any) => {
    const target = prospects.find((p) => p._id === filter?._id);
    if (!target) return { modifiedCount: 0 };
    Object.assign(target, update?.$set || {});
    return { modifiedCount: 1 };
  });

  try {
    const summary = await leadAutomationService.recoverInterruptedRuns();
    assert.strictEqual(summary.interruptedRuns, 1, "Interrupted running job marked INTERRUPTED");
    assert.strictEqual(summary.recoveredImports, 1, "Exactly 1 orphaned import reconciled");
    assert.strictEqual(prospects[0].importStatus, "IMPORTED");
    assert.strictEqual(prospects[0].crmLeadId, existingLeadId);
    assert.strictEqual(prospects[1].importStatus, "ELIGIBLE", "Non-matching eligible prospect untouched");
    assert.strictEqual(prospects[1].crmLeadId, null);
    assert.strictEqual(prospects[2].crmLeadId, preImportedLeadId, "Existing imported lead remains intact");
    assert.strictEqual(createdEnquiryCount, 0, "Zero duplicate CRM leads created during recovery");
    assert.strictEqual(fetchCalls, 0, "Recovery consumes zero SerpApi credits");
  } finally {
    restoreStubs(saved);
  }
});
