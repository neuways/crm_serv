/**
 * Neuways CRM — Mandatory End-to-End Automatic Fetching & Persistence Test
 *
 * Strictly isolated & offline:
 * - Zero live SerpApi requests (mocked provider responses)
 * - Zero production MongoDB writes (in-memory DB stores)
 * - Exact scenario: 83 initial prospects + 2 imported CRM enquiries
 *   -> Run 1 (20 fetched, 3 duplicates, 17 new) => 100 prospects, 2 CRM enquiries
 *   -> Run 2 (20 fetched, 5 duplicates, 15 new) => 115 prospects, 2 CRM enquiries
 * - Verifies Auto-Import stays disabled, duplicate rows are NEVER saved,
 *   rotation persists and changes category/location, preview mode stays isolated,
 *   and restart recovery restores active worker cleanly.
 */

import assert from "node:assert";
import { test } from "node:test";
import { Types } from "mongoose";
import {
  DEFAULT_BUSINESS_CATEGORIES,
  DEFAULT_DELHI_NCR_LOCATIONS,
} from "../config/lead-automation.defaults.js";
import { LeadAutomationScheduler } from "../jobs/lead-automation.scheduler.js";
import { AutomationConfig } from "../models/automation-config.model.js";
import { AutomationProspect } from "../models/automation-prospect.model.js";
import { AutomationRun } from "../models/automation-run.model.js";
import { Enquiry } from "../../../models/enquiry.model.js";
import { DuplicateRecord } from "../../../models/duplicate-record.model.js";
import { DoNotContact } from "../../../models/do-not-contact.model.js";
import { User } from "../../../models/user.model.js";
import { leadAutomationService } from "../services/lead-automation.service.js";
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

function makePhone(index: number): string {
  // Valid 10-digit Indian mobile numbers starting with 9
  return `98${String(10000000 + index).slice(-8)}`;
}

function makeNormPhone(index: number): string {
  return `+91${makePhone(index)}`;
}

test("E2E: 83 -> 100 -> 115 automatic scheduled fetching with Auto-Import OFF, dedup, rotation & recovery", async () => {
  const saved: Array<{ target: any; key: string; original: any }> = [];

  // 1. Seed isolated in-memory stores: 83 automation prospects + 2 imported CRM enquiries
  const prospectStore: any[] = Array.from({ length: 83 }, (_, i) => ({
    _id: new Types.ObjectId(),
    provider: "serpapi",
    searchEngine: "google_maps",
    searchEngineLabel: "Google Maps",
    runId: "seed_run",
    businessName: `Seed Business ${i + 1}`,
    originalPhone: makePhone(i + 1),
    normalizedPhone: makeNormPhone(i + 1),
    placeId: `seed_place_${i + 1}`,
    city: "Delhi",
    state: "Delhi",
    importStatus: i < 2 ? "IMPORTED" : "ELIGIBLE",
    crmLeadId: i < 2 ? new Types.ObjectId() : null,
    fetchedAt: new Date("2026-12-23T06:00:00Z"),
  }));

  const enquiryStore: any[] = [
    { _id: new Types.ObjectId(), source: "SerpApi", leadOrigin: "AUTOMATION", customerName: "Seed Imported 1" },
    { _id: new Types.ObjectId(), source: "SerpApi", leadOrigin: "AUTOMATION", customerName: "Seed Imported 2" },
  ];

  const runStore: any[] = [];

  // Config starts running with Auto-Import strictly disabled
  let configDoc: any = {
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
    dryRunMode: true, // Legacy config flag must NOT stop scheduled prospect persistence!
    schedulerEnabled: true,
    isPaused: false,
    creditsExhausted: false,
    lastConnectionError: null,
    workerOwner: null,
    workerStatus: "ONLINE",
    workerHeartbeatAt: new Date("2026-12-24T02:29:00Z"),
    lastSlotKey: "2026-12-24T04",
    nextScheduledRunAt: new Date("2026-12-24T02:30:00Z"), // 08:00 AM IST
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
      checkedAt: new Date("2026-12-24T02:29:00Z"),
    },
    save: async function () {
      return this;
    },
  };

  let fetchCallIndex = 0;
  let remainingCredits = 245;

  const makeBatch = (batchNum: 1 | 2, params: any) => {
    const items: any[] = [];
    if (batchNum === 1) {
      // 20 results: 3 duplicates from seed (indices 1,2,3) + 17 brand-new valid prospects (101..117)
      for (const idx of [1, 2, 3]) {
        items.push({
          provider: "serpapi",
          searchEngine: params.searchEngine,
          searchEngineLabel: params.searchEngine === "google" ? "Google Search" : "Google Maps",
          businessName: `Seed Business ${idx}`,
          originalPhone: makePhone(idx),
          placeId: `seed_place_${idx}`,
          businessAddress: "Connaught Place, Delhi",
          city: "Delhi",
          state: "Delhi",
          searchKeyword: params.keyword,
          searchLocation: params.location,
          fetchedAt: new Date("2026-12-24T02:30:00Z"),
        });
      }
      for (let i = 101; i <= 117; i++) {
        items.push({
          provider: "serpapi",
          searchEngine: params.searchEngine,
          searchEngineLabel: params.searchEngine === "google" ? "Google Search" : "Google Maps",
          businessName: `Batch 1 Business ${i}`,
          originalPhone: makePhone(i),
          placeId: `batch1_place_${i}`,
          businessAddress: `${params.location}, Delhi NCR`,
          city: params.city || "Delhi",
          state: "Delhi",
          searchKeyword: params.keyword,
          searchLocation: params.location,
          fetchedAt: new Date("2026-12-24T02:30:00Z"),
        });
      }
    } else {
      // 20 results: 5 duplicates (2 from seed: 10,11 + 3 from batch 1: 101,102,103) + 15 brand-new (201..215)
      for (const idx of [10, 11, 101, 102, 103]) {
        items.push({
          provider: "serpapi",
          searchEngine: params.searchEngine,
          searchEngineLabel: params.searchEngine === "google" ? "Google Search" : "Google Maps",
          businessName: `Dup Business ${idx}`,
          originalPhone: makePhone(idx),
          placeId: idx < 100 ? `seed_place_${idx}` : `batch1_place_${idx}`,
          businessAddress: "Noida Sector 62, Uttar Pradesh",
          city: "Noida",
          state: "Uttar Pradesh",
          searchKeyword: params.keyword,
          searchLocation: params.location,
          fetchedAt: new Date("2026-12-24T06:30:00Z"),
        });
      }
      for (let i = 201; i <= 215; i++) {
        items.push({
          provider: "serpapi",
          searchEngine: params.searchEngine,
          searchEngineLabel: params.searchEngine === "google" ? "Google Search" : "Google Maps",
          businessName: `Batch 2 Business ${i}`,
          originalPhone: makePhone(i),
          placeId: `batch2_place_${i}`,
          businessAddress: `${params.location}, Delhi NCR`,
          city: params.city || "Noida",
          state: "Uttar Pradesh",
          searchKeyword: params.keyword,
          searchLocation: params.location,
          fetchedAt: new Date("2026-12-24T06:30:00Z"),
        });
      }
    }
    return items;
  };

  // Helper to apply simple $set / $inc mutations on configDoc
  const applyUpdate = (update: any) => {
    if (update?.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        configDoc[k] = v;
      }
    }
    if (update?.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        configDoc[k] = (configDoc[k] || 0) + Number(v);
      }
    }
  };

  const matchProspectQuery = (doc: any, query: any): boolean => {
    if (!query || typeof query !== "object") return true;
    for (const [key, cond] of Object.entries(query)) {
      if (key === "$or" && Array.isArray(cond)) {
        if (!cond.some((sub) => matchProspectQuery(doc, sub))) return false;
      } else if (cond && typeof cond === "object" && "$in" in (cond as any)) {
        if (!(cond as any).$in.includes(doc[key])) return false;
      } else if (doc[key] !== cond) {
        return false;
      }
    }
    return true;
  };

  stub(saved, env, "LEAD_AUTOMATION_AUTO_IMPORT", false);
  stub(saved, env, "SERPAPI_API_KEY", "synthetic_e2e_key_000");

  stub(saved, AutomationConfig, "findOne", async () => configDoc);
  stub(saved, AutomationConfig, "updateOne", async (_filter: any, update: any) => {
    applyUpdate(update);
    return { modifiedCount: 1 };
  });
  stub(saved, AutomationConfig, "findOneAndUpdate", async (filter: any, update: any) => {
    // Respect atomic slot claim
    if (filter?.lastSlotKey?.$ne && configDoc.lastSlotKey === filter.lastSlotKey.$ne) {
      return null;
    }
    // Respect distributed run lock
    if (filter?.$or && configDoc.lockUntil && new Date(configDoc.lockUntil).getTime() >= Date.now()) {
      return null;
    }
    applyUpdate(update);
    return configDoc;
  });

  stub(saved, AutomationRun, "aggregate", async () => []);
  stub(saved, AutomationRun, "updateMany", async () => ({ modifiedCount: 0 }));
  stub(saved, AutomationRun, "create", async (doc: any) => {
    const savedRun = {
      ...doc,
      _id: new Types.ObjectId(),
      toObject() {
        return { ...this };
      },
      save: async function () {
        return this;
      },
    };
    runStore.push(savedRun);
    return savedRun;
  });

  stub(saved, AutomationProspect, "create", async (doc: any) => {
    const created = {
      ...doc,
      _id: new Types.ObjectId(),
      toObject() {
        return { ...this };
      },
    };
    prospectStore.push(created);
    return created;
  });
  stub(saved, AutomationProspect, "findOne", (query: any) => ({
    select: () => ({
      lean: async () => prospectStore.find((p) => matchProspectQuery(p, query)) || null,
    }),
    lean: async () => prospectStore.find((p) => matchProspectQuery(p, query)) || null,
  }));
  stub(saved, AutomationProspect, "find", (query: any = {}) =>
    makeMockQuery(() => prospectStore.filter((p) => matchProspectQuery(p, query))),
  );

  stub(saved, Enquiry, "findOne", () => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  }));
  stub(saved, Enquiry, "create", async (doc: any) => {
    enquiryStore.push(doc);
    return doc;
  });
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

  stub(saved, leadFetchService, "fetch", async (_providerId: any, params: any) => {
    fetchCallIndex++;
    remainingCredits--;
    const batch = makeBatch(fetchCallIndex === 1 ? 1 : 2, params);
    return {
      provider: "serpapi",
      searchEngine: params.searchEngine,
      searchEngineLabel: params.searchEngine === "google" ? "Google Search" : "Google Maps",
      query: `${params.keyword} in ${params.location}`,
      location: params.location,
      rawResultCount: batch.length,
      prospects: batch,
      searchesConsumed: 1,
      providerSearchId: `mock_search_${fetchCallIndex}`,
      durationMs: 100,
      emptyResult: false,
    };
  });
  stub(saved, leadFetchService, "getUsage", async () => ({
    provider: "serpapi",
    connected: true,
    planName: "Free",
    searchesPerMonth: 250,
    planSearchesLeft: remainingCredits,
    totalSearchesLeft: remainingCredits,
    checkedAt: new Date(),
  }));

  const scheduler = new LeadAutomationScheduler();
  try {
    assert.strictEqual(prospectStore.length, 83);
    assert.strictEqual(enquiryStore.length, 2);

    // ---- RUN 1: 08:00 AM IST (google_maps slot) ----
    const t1 = new Date("2026-12-24T02:30:00Z"); // 08:00 IST
    const tick1 = await scheduler.tick(t1);
    assert.strictEqual(tick1.triggered, true, `Run 1 should trigger: ${tick1.reason}`);
    assert.strictEqual(prospectStore.length, 100, "83 seed + 17 new unique = 100 prospects");
    assert.strictEqual(enquiryStore.length, 2, "Auto-Import OFF must keep CRM enquiries at 2");
    assert.strictEqual(configDoc.autoImportEnabled, false);
    assert.strictEqual(configDoc.lastResultCount, 20);
    assert.strictEqual(configDoc.lastNewProspectsCount, 17);
    assert.strictEqual(runStore[0].duplicateCount, 3);
    assert.strictEqual(runStore[0].eligibleCount, 17);
    assert.strictEqual(runStore[0].importedCount, 0);
    assert.strictEqual(runStore[0].dryRun, false, "Scheduled fetch must NOT be marked dryRun preview");
    assert.strictEqual(runStore[0].autoImport, false);

    // Duplicate tick in the same slot must NOT execute again
    const dupTick = await scheduler.tick(new Date("2026-12-24T02:35:00Z"));
    assert.strictEqual(dupTick.triggered, false);
    assert.strictEqual(fetchCallIndex, 1);

    // ---- RUN 2: 12:00 PM IST (google slot — verifies shuffle-bag applies to google slots too!) ----
    const t2 = new Date("2026-12-24T06:30:00Z"); // 12:00 IST
    const tick2 = await scheduler.tick(t2);
    assert.strictEqual(tick2.triggered, true, `Run 2 should trigger: ${tick2.reason}`);
    assert.strictEqual(prospectStore.length, 115, "100 + 15 new unique = 115 prospects");
    assert.strictEqual(enquiryStore.length, 2, "Auto-Import OFF must keep CRM enquiries at 2");
    assert.strictEqual(configDoc.lastResultCount, 20);
    assert.strictEqual(configDoc.lastNewProspectsCount, 15);
    assert.strictEqual(runStore[1].duplicateCount, 5);
    assert.strictEqual(runStore[1].eligibleCount, 15);
    assert.notStrictEqual(
      `${runStore[1].searchKeyword}|${runStore[1].searchLocation}`,
      `${runStore[0].searchKeyword}|${runStore[0].searchLocation}`,
      "Second scheduled run must rotate to a different category/location",
    );

    // Verify live snapshot telemetry for automatic UI refresh & toast notification
    const snap = leadAutomationService.buildLiveStatusSnapshot(configDoc, {
      workerActiveInProcess: true,
    });
    assert.strictEqual(snap.lastNewProspectsCount, 15);
    assert.strictEqual(snap.lastResultCount, 20);
    assert.strictEqual(snap.autoImportEnabled, false);
    assert.strictEqual(snap.liveStatus, "CONNECTED_RUNNING");

    // Verify restart recovery restores active state while keeping Auto-Import OFF
    const recoveryWarnings: string[] = [];
    const origWarn = console.warn;
    stub(saved, console, "warn", ((...args: unknown[]) => {
      recoveryWarnings.push(args.map((a) => String(a)).join(" "));
      origWarn.apply(console, args);
    }) as any);
    stub(saved, env, "NODE_ENV", "production");
    stub(saved, env, "LEAD_AUTOMATION_SCHEDULER_ENABLED", false);
    const restartedScheduler = new LeadAutomationScheduler();
    const recovered = await restartedScheduler.restoreFromPersistedState();
    assert.strictEqual(recovered, true);
    assert.strictEqual(configDoc.autoImportEnabled, false);
    assert.strictEqual(fetchCallIndex, 2, "Restart recovery must not consume an extra search credit");
    assert.strictEqual(
      recoveryWarnings.filter((w) => w.includes("Interrupted run recovery warning")).length,
      0,
      `Restart recovery must emit zero recovery warnings (saw: ${recoveryWarnings.join(" | ")})`,
    );
    restartedScheduler.stop();
  } finally {
    scheduler.stop();
    restoreStubs(saved);
  }
});
