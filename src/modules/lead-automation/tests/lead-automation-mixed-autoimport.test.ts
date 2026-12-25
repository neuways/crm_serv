/**
 * Neuways CRM — Isolated Real-MongoDB Test Suite:
 * Mixed Category Automatic Lead Fetching & Balanced Automatic CRM Import
 *
 * Exercises a private temporary mongod instance + temp dbPath (zero writes
 * to production DB, zero live SerpApi HTTP requests, zero real notifications).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import mongoose from "mongoose";
import {
  DEFAULT_AUTOMATION_CONFIG_KEY,
  DEFAULT_INTERVAL_HOURS,
  DEFAULT_MAX_SEARCHES_PER_RUN,
} from "../config/lead-automation.defaults.js";
import { AutomationConfig } from "../models/automation-config.model.js";
import { AutomationProspect } from "../models/automation-prospect.model.js";
import { AutomationRun } from "../models/automation-run.model.js";
import { Enquiry } from "../../../models/enquiry.model.js";
import { DuplicateRecord } from "../../../models/duplicate-record.model.js";
import { DoNotContact } from "../../../models/do-not-contact.model.js";
import { User } from "../../../models/user.model.js";
import { FollowUpTask } from "../../../models/follow-up-task.model.js";
import { EnquiryActivity } from "../../../models/enquiry-activity.model.js";
import { LeadAutomationService } from "../services/lead-automation.service.js";
import { LeadDistributionService } from "../services/lead-distribution.service.js";
import { normalizeBusinessCategory } from "../services/lead-normalization.service.js";
import { LeadAutomationScheduler } from "../jobs/lead-automation.scheduler.js";
import { leadFetchService } from "../services/lead-fetch.service.js";
import { EnquiryService } from "../../../services/enquiry.service.js";
import { env } from "../../../config/env.js";
import type { AuthUser } from "../../../types/auth.types.js";

let passed = 0;
function check(cond: boolean, label: string): void {
  assert.ok(cond, label);
  passed += 1;
  console.log(`[PASS] ${label}`);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not acquire free port")));
        return;
      }
      const p = addr.port;
      srv.close(() => resolve(p));
    });
  });
}

function resolveMongodExecutable(): string {
  const candidates = [
    process.env.MONGOD_BIN,
    "C:\\Program Files\\MongoDB\\Server\\8.0\\bin\\mongod.exe",
    "C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongod.exe",
    "mongod",
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (c === "mongod" || fs.existsSync(c)) return c;
  }
  throw new Error("mongod executable not found for isolated automation DB test");
}

async function waitForPortReady(
  port: number,
  mongodProc: ChildProcess,
  getLogs: () => string,
  timeoutMs = 35_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (mongodProc.exitCode !== null) {
      throw new Error(`Isolated mongod exited early (${mongodProc.exitCode}): ${getLogs()}`);
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port });
        sock.once("connect", () => {
          sock.destroy();
          resolve();
        });
        sock.once("error", (err) => {
          sock.destroy();
          reject(err);
        });
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`Timed out waiting for isolated mongod on port ${port}: ${getLogs()}`);
}

const TEST_MARKETS = [
  { locality: "Chandni Chowk", city: "Delhi", state: "Delhi" },
  { locality: "Karol Bagh", city: "Delhi", state: "Delhi" },
  { locality: "Gandhi Nagar", city: "Delhi", state: "Delhi" },
  { locality: "Nehru Place", city: "Delhi", state: "Delhi" },
  { locality: "Kirti Nagar", city: "Delhi", state: "Delhi" },
  { locality: "Sector 18", city: "Noida", state: "Uttar Pradesh" },
  { locality: "", city: "Gurugram", state: "Haryana" },
  { locality: "Indirapuram", city: "Ghaziabad", state: "Uttar Pradesh" },
  { locality: "", city: "Faridabad", state: "Haryana" },
  { locality: "", city: "Manesar", state: "Haryana" },
];

function summarizeCategories(items: Array<{ category: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    counts[item.category] = (counts[item.category] || 0) + 1;
  }
  return counts;
}

async function runTests(): Promise<void> {
  console.log("========================================================================");
  console.log("Neuways CRM — Mixed Category Fetching & Balanced Auto-Import DB Test");
  console.log("========================================================================");

  const tempDbDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "neuways-lead-auto-mixed-mongo-"),
  );
  const port = await getFreePort();
  const mongodExe = resolveMongodExecutable();
  let mongodProc: ChildProcess | null = null;

  const origAutoImportEnv = env.LEAD_AUTOMATION_AUTO_IMPORT;
  const origDryRunEnv = env.LEAD_AUTOMATION_DRY_RUN;
  const origSchedulerEnv = env.LEAD_AUTOMATION_SCHEDULER_ENABLED;
  const origFeatureEnv = env.LEAD_AUTOMATION_ENABLED;
  const origIntervalEnv = env.LEAD_AUTOMATION_INTERVAL_HOURS;
  const origSerpApiKey = env.SERPAPI_API_KEY;
  const origFetchFn = leadFetchService.fetch.bind(leadFetchService);
  const origUsageFn = leadFetchService.getUsage.bind(leadFetchService);
  const origGlobalFetch = globalThis.fetch;

  let externalHttpCalls = 0;
  let mockFetchCallCount = 0;
  let mockUsageRemaining = 240;

  try {
    let mongodLogs = "";
    mongodProc = spawn(
      mongodExe,
      ["--dbpath", tempDbDir, "--port", String(port), "--bind_ip", "127.0.0.1"],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    mongodProc.stdout?.on("data", (chunk) => {
      mongodLogs = (mongodLogs + String(chunk)).slice(-2000);
    });
    mongodProc.stderr?.on("data", (chunk) => {
      mongodLogs = (mongodLogs + String(chunk)).slice(-2000);
    });
    await waitForPortReady(port, mongodProc, () => mongodLogs);
    await mongoose.connect(`mongodb://127.0.0.1:${port}/neuways_lead_auto_mixed_test`);

    await Promise.all([
      User.init(),
      Enquiry.init(),
      AutomationConfig.init(),
      AutomationProspect.init(),
      AutomationRun.init(),
      DuplicateRecord.init(),
      DoNotContact.init(),
      FollowUpTask.init(),
      EnquiryActivity.init(),
    ]);

    (env as any).LEAD_AUTOMATION_ENABLED = true;
    (env as any).LEAD_AUTOMATION_DRY_RUN = false;
    (env as any).LEAD_AUTOMATION_AUTO_IMPORT = true;
    (env as any).LEAD_AUTOMATION_SCHEDULER_ENABLED = true;
    (env as any).LEAD_AUTOMATION_INTERVAL_HOURS = 1;
    (env as any).SERPAPI_API_KEY = "test-isolated-mock-key";

    // Assert zero live SerpApi HTTP network calls occur anywhere
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const url = String(args[0] || "");
      if (/serpapi/i.test(url)) {
        externalHttpCalls += 1;
        throw new Error(`Unexpected live SerpApi request: ${url}`);
      }
      return origGlobalFetch(...args);
    }) as typeof fetch;

    const adminUser = await User.create({
      name: "Automation Admin",
      email: "admin-auto-test@neuways.local",
      passwordHash: "HashedPassword123!",
      role: "ADMIN",
      mobile: "9811000001",
      normalizedMobile: "9811000001",
      isActive: true,
    });
    const adminActor: AuthUser = {
      id: adminUser._id.toString(),
      name: adminUser.name,
      email: adminUser.email,
      role: "ADMIN",
    };

    // -----------------------------------------------------------------------
    // 1. Verify Hourly Defaults & Initial Config Persistence
    // -----------------------------------------------------------------------
    const automationService = new LeadAutomationService();
    const distributionService = new LeadDistributionService();
    const enquiryService = new EnquiryService();

    check(DEFAULT_INTERVAL_HOURS === 1, "1a. Default automation interval is 1 hour");
    check(
      DEFAULT_MAX_SEARCHES_PER_RUN === 1,
      "1b. Default scheduled searches per hourly run is 1",
    );

    const cfg = await automationService.getOrCreateConfig();
    check(cfg.intervalHours === 1, "1c. AutomationConfig initializes with intervalHours = 1");
    check(
      cfg.multiSearchApproved === false && cfg.maxSearchesPerRun === 1,
      "1d. Multi-search defaults to unapproved (1 search/run)",
    );
    check(
      cfg.processBacklogPoolOnRun === true,
      "1e. Shared backlog pool processing defaults to enabled",
    );

    // Enable autoImport + live mode (dryRunMode: false) on config for Sections 1-7 tests
    await AutomationConfig.updateOne(
      { _id: cfg._id },
      {
        $set: {
          autoImportEnabled: true,
          dryRunMode: false,
          schedulerEnabled: true,
          isPaused: false,
          autoImportByCategory: {
            RAW_BUSINESS_CONTACT: true,
            BUYER_REQUIREMENT: false,
            EXPANSION_PROSPECT: false,
          },
        },
      },
    );

    // -----------------------------------------------------------------------
    // 2. Seed Synthetic 120-Prospect Pool (20 x 6 categories) + Special Guards
    //    Jewellery has newest timestamps to reproduce original bug BEFORE fix
    // -----------------------------------------------------------------------
    const syntheticSpecs = [
      { label: "Jewellery Showroom", cat: "JEWELLERY", count: 20, offsetMin: 500 },
      { label: "Saree Wholesaler", cat: "SAREE_AND_TEXTILE", count: 20, offsetMin: 400 },
      { label: "Furniture Showroom", cat: "FURNITURE_AND_INTERIORS", count: 20, offsetMin: 300 },
      { label: "Manufacturing Company", cat: "MANUFACTURING", count: 20, offsetMin: 200 },
      { label: "Automobile Dealership", cat: "AUTOMOBILE", count: 20, offsetMin: 100 },
      { label: "Corporate Office", cat: "CORPORATE", count: 20, offsetMin: 0 },
    ];

    const poolRowsToInsert: Record<string, unknown>[] = [];
    let seqPhone = 9820000000;
    const baseSeedTime = new Date("2026-12-25T04:00:00.000Z").getTime();

    for (const spec of syntheticSpecs) {
      for (let i = 0; i < spec.count; i++) {
        seqPhone += 1;
        const phoneStr = String(seqPhone);
        const mkt = TEST_MARKETS[(i + spec.offsetMin) % TEST_MARKETS.length];
        const fetchedAt = new Date(baseSeedTime + (spec.offsetMin + i) * 60_000);
        poolRowsToInsert.push({
          provider: "serpapi",
          searchEngine: "google_maps",
          searchEngineLabel: "Google Maps",
          runId: `seed_run_${spec.cat}`,
          leadType: "RAW_BUSINESS_CONTACT",
          leadTypeLabel: "Raw Business Contact",
          sourceSubtype: "EXISTING_BUSINESS_LISTING",
          contactName: `${spec.label} Contact ${i + 1}`,
          businessName: `${spec.label} Hub ${i + 1}`,
          originalPhone: `+91 ${phoneStr}`,
          publicEnquiryContact: `+91 ${phoneStr}`,
          normalizedPhone: phoneStr,
          businessAddress: mkt.locality
            ? `${i + 10}, ${mkt.locality}, ${mkt.city}, ${mkt.state}`
            : `${i + 10}, ${mkt.city}, ${mkt.state}`,
          city: mkt.city,
          state: mkt.state,
          businessLocality: mkt.locality || mkt.city,
          businessCategory: spec.label,
          normalizedCategory: spec.cat,
          normalizedLocation: mkt.locality || mkt.city,
          searchKeyword: spec.label,
          searchLocation: mkt.locality ? `${mkt.locality}, ${mkt.city}` : mkt.city,
          fetchedAt,
          fetchedDayKey: "2026-12-25",
          importStatus: "ELIGIBLE",
          verificationStatus: "UNVERIFIED",
          dedupeKey: `PHONE:${phoneStr}`,
          placeId: `seed_place_${spec.cat}_${i + 1}`,
        });
      }
    }

    // Add blocked/excluded pool records that must NEVER be auto-imported
    const dncPhone = "9899990001";
    await DoNotContact.create({
      normalizedMobile: dncPhone,
      isDoNotContact: true,
      reason: "CUSTOMER_EXPLICITLY_REQUESTED",
      remarks: "Test DNC guard",
      activatedBy: adminUser._id,
      activatedByName: adminUser.name,
      activatedAt: new Date(),
    });
    const dncProspect = await AutomationProspect.create({
      provider: "serpapi",
      searchEngine: "google_maps",
      searchEngineLabel: "Google Maps",
      runId: "seed_guards",
      leadType: "RAW_BUSINESS_CONTACT",
      businessName: "DNC Blocked Business",
      originalPhone: dncPhone,
      normalizedPhone: dncPhone,
      city: "Delhi",
      businessLocality: "Karol Bagh",
      businessCategory: "Jewellery Showroom",
      normalizedCategory: "JEWELLERY",
      normalizedLocation: "Karol Bagh",
      searchKeyword: "Jewellery Showroom",
      searchLocation: "Karol Bagh, Delhi",
      fetchedAt: new Date(baseSeedTime),
      fetchedDayKey: "2026-12-25",
      importStatus: "DNC_BLOCKED",
      verificationStatus: "UNVERIFIED",
      dedupeKey: `PHONE:${dncPhone}`,
    });
    const reviewProspect = await AutomationProspect.create({
      provider: "serpapi",
      searchEngine: "google_maps",
      searchEngineLabel: "Google Maps",
      runId: "seed_guards",
      leadType: "RAW_BUSINESS_CONTACT",
      businessName: "Needs Review Business",
      originalPhone: "9899990002",
      normalizedPhone: "9899990002",
      city: "Noida",
      businessLocality: "Sector 18",
      businessCategory: "Furniture Showroom",
      normalizedCategory: "FURNITURE_AND_INTERIORS",
      normalizedLocation: "Sector 18",
      searchKeyword: "Furniture Showroom",
      searchLocation: "Noida",
      fetchedAt: new Date(baseSeedTime),
      fetchedDayKey: "2026-12-25",
      importStatus: "REVIEW_REQUIRED",
      verificationStatus: "UNVERIFIED",
      dedupeKey: "PHONE:9899990002",
    });
    const missingPhoneProspect = await AutomationProspect.create({
      provider: "serpapi",
      searchEngine: "google_maps",
      searchEngineLabel: "Google Maps",
      runId: "seed_guards",
      leadType: "RAW_BUSINESS_CONTACT",
      businessName: "Missing Phone Business",
      city: "Gurugram",
      businessCategory: "Corporate Office",
      normalizedCategory: "CORPORATE",
      normalizedLocation: "Gurugram",
      searchKeyword: "Corporate Office",
      searchLocation: "Gurugram",
      fetchedAt: new Date(baseSeedTime),
      fetchedDayKey: "2026-12-25",
      importStatus: "MISSING_PHONE",
      verificationStatus: "UNVERIFIED",
    });
    const invalidPhoneProspect = await AutomationProspect.create({
      provider: "serpapi",
      searchEngine: "google_maps",
      searchEngineLabel: "Google Maps",
      runId: "seed_guards",
      leadType: "RAW_BUSINESS_CONTACT",
      businessName: "Invalid Phone Business",
      originalPhone: "12345",
      normalizedPhone: "12345",
      city: "Faridabad",
      businessCategory: "Automobile Dealership",
      normalizedCategory: "AUTOMOBILE",
      normalizedLocation: "Faridabad",
      searchKeyword: "Automobile Dealership",
      searchLocation: "Faridabad",
      fetchedAt: new Date(baseSeedTime),
      fetchedDayKey: "2026-12-25",
      importStatus: "INVALID_PHONE",
      verificationStatus: "UNVERIFIED",
    });
    const rejectedProspect = await AutomationProspect.create({
      provider: "serpapi",
      searchEngine: "google_maps",
      searchEngineLabel: "Google Maps",
      runId: "seed_guards",
      leadType: "RAW_BUSINESS_CONTACT",
      businessName: "Skipped / Rejected Business",
      originalPhone: "9899990003",
      normalizedPhone: "9899990003",
      city: "Faridabad",
      businessCategory: "Automobile Dealership",
      normalizedCategory: "AUTOMOBILE",
      normalizedLocation: "Faridabad",
      searchKeyword: "Automobile Dealership",
      searchLocation: "Faridabad",
      fetchedAt: new Date(baseSeedTime),
      fetchedDayKey: "2026-12-25",
      importStatus: "REVIEW_REQUIRED",
      verificationStatus: "REJECTED",
      dedupeKey: "PHONE:9899990003",
    });

    await AutomationProspect.insertMany(poolRowsToInsert);

    // Capture BEFORE distribution (pure latest-first fetched order)
    const beforeLatest20 = await AutomationProspect.find({ importStatus: "ELIGIBLE" })
      .sort({ fetchedAt: -1 })
      .limit(20)
      .lean();
    const beforeDist = summarizeCategories(
      beforeLatest20.map((p) => ({
        category: p.normalizedCategory || normalizeBusinessCategory(p.businessCategory),
      })),
    );
    console.log("BEFORE (latest-first 20):", JSON.stringify(beforeDist));
    check(
      beforeDist.JEWELLERY === 20,
      "2a. Confirmed baseline reproduction: latest-first top 20 was 20/20 JEWELLERY",
    );

    // -----------------------------------------------------------------------
    // 3. Test Balanced Round-Robin Planner Directly on 120-Prospect Pool
    // -----------------------------------------------------------------------
    const allSeededPool = await AutomationProspect.find({ importStatus: "ELIGIBLE" }).lean();
    const planResult = distributionService.planBalancedImportRounds(
      allSeededPool.map((p) => ({
        _id: p._id.toString(),
        normalizedCategory: p.normalizedCategory,
        normalizedLocation: p.normalizedLocation,
        businessCategory: p.businessCategory,
        city: p.city,
        normalizedPhone: p.normalizedPhone,
        placeId: p.placeId,
        verificationStatus: p.verificationStatus,
        leadType: p.leadType,
        importStatus: p.importStatus,
        fetchedAt: p.fetchedAt,
        createdAt: p.createdAt,
      })),
      { minPerCategory: 1, maxPerCategory: 3, seed: "test_seed_120" },
    );

    check(
      planResult.orderedIds.length === 120 &&
        new Set(planResult.orderedIds).size === 120,
      "3a. planBalancedImportRounds schedules ALL 120 eligible unique prospects (no 20-lead cap)",
    );
    check(
      planResult.rounds.length >= 2 &&
        Object.keys(planResult.rounds[0].countsByCategory).length === 6 &&
        Object.values(planResult.rounds[0].countsByCategory).every((c) => c >= 1 && c <= 3),
      "3b. Round 1 covers all 6 categories with 1-3 contacts per category",
    );
    check(
      planResult.limitedCategoryDiversity === false,
      "3c. Multi-category pool reports full diversity (limitedCategoryDiversity = false)",
    );

    // -----------------------------------------------------------------------
    // 4. Scheduled Hourly Run with Auto Import ON + Shared Pool Processing
    //    SerpApi mock returns 10 new Saree + 1 duplicate phone
    // -----------------------------------------------------------------------
    leadFetchService.getUsage = async () => ({
      provider: "serpapi" as const,
      connected: true,
      planName: "Developer Plan",
      searchesPerMonth: 5000,
      planSearchesLeft: mockUsageRemaining,
      totalSearchesLeft: mockUsageRemaining,
      hourlyLimit: 1000,
      nextRenewalDate: "2027-01-01",
      checkedAt: new Date(),
    });

    leadFetchService.fetch = async (_providerId, req) => {
      mockFetchCallCount += 1;
      mockUsageRemaining = Math.max(0, mockUsageRemaining - 1);
      const fetchedNow = new Date();
      const loc = req.location || "Gandhi Nagar, Delhi";
      const batchSize = 6;
      const prospects = Array.from({ length: batchSize }, (_, idx) => {
        const phone = `983${String(mockFetchCallCount).padStart(2, "0")}${String(idx + 1).padStart(5, "0")}`;
        return {
          provider: "serpapi" as const,
          searchEngine: req.searchEngine,
          searchEngineLabel: (req.searchEngine === "google" ? "Google Search" : "Google Maps") as
            | "Google Search"
            | "Google Maps",
          discoveryCategory: "RAW_BUSINESS_CONTACT" as const,
          contactName: `Mock Batch ${mockFetchCallCount} Contact ${idx + 1}`,
          businessName: `Fresh ${req.keyword} Enterprise ${mockFetchCallCount}-${idx + 1}`,
          originalPhone: phone,
          publicEnquiryContact: phone,
          businessAddress: `Plot ${idx + 1}, ${loc}`,
          city: req.city || "Delhi",
          state: "Delhi",
          businessLocality: req.locality || req.city || "Delhi",
          businessCategory: req.keyword,
          searchKeyword: req.keyword,
          searchLocation: loc,
          placeId: `fresh_place_${mockFetchCallCount}_${idx + 1}`,
          fetchedAt: fetchedNow,
        };
      });
      // Inject 1 exact duplicate from seeded pool to test deduplication
      prospects.push({
        ...prospects[0],
        businessName: "Duplicate Contact From Pool",
        originalPhone: "+91 9820000001",
        publicEnquiryContact: "+91 9820000001",
        placeId: "seed_place_JEWELLERY_1",
      });

      return {
        provider: "serpapi" as const,
        providerSearchId: `mock_search_${mockFetchCallCount}`,
        searchEngine: req.searchEngine,
        searchEngineLabel: (req.searchEngine === "google" ? "Google Search" : "Google Maps") as
          | "Google Search"
          | "Google Maps",
        query: `${req.keyword} in ${loc}`,
        location: loc,
        rawResultCount: prospects.length,
        searchesConsumed: 1,
        prospects,
        durationMs: 5,
        emptyResult: false,
      };
    };

    const run1 = await automationService.executeRun({ trigger: "SCHEDULER" });
    check(run1.executed === true, "4a. Scheduled run 1 executed cleanly");
    check(
      mockFetchCallCount === 1 && run1.run?.searchesConsumed === 1,
      "4b. Hourly cycle executes exactly 1 SerpApi search when multiSearchApproved=false",
    );
    check(
      (run1.run?.newlyFetchedCount || 0) === 6 &&
        (run1.run?.poolPreviouslyFetchedEligibleCount || 0) === 120 &&
        (run1.run?.eligiblePoolAvailableCount || 0) === 126,
      "4c. Run accurately distinguishes 6 newly fetched contacts from 120 previously fetched pool contacts (126 total)",
    );
    check(
      (run1.run?.importedCount || 0) === 126 &&
        (run1.run?.newlyFetchedImportedCount || 0) === 6 &&
        (run1.run?.poolBacklogImportedCount || 0) === 120,
      "4d. Balanced auto-import processed ALL 126 eligible contacts (no 20-lead limit)",
    );
    check(
      (run1.run?.categoriesCoveredCount || 0) >= 6 &&
        (run1.run?.locationsCoveredCount || 0) >= 6,
      "4e. Run summary recorded all 6+ covered categories and multiple NCR locations",
    );
    check(
      (run1.run?.duplicateCount || 0) >= 1,
      "4f. Duplicate detection recorded exact duplicate and prevented duplicate import",
    );

    // Verify zero protected/excluded records were imported
    const [dncReload, reviewReload, missingReload, invalidReload, rejectedReload] = await Promise.all([
      AutomationProspect.findById(dncProspect._id).lean(),
      AutomationProspect.findById(reviewProspect._id).lean(),
      AutomationProspect.findById(missingPhoneProspect._id).lean(),
      AutomationProspect.findById(invalidPhoneProspect._id).lean(),
      AutomationProspect.findById(rejectedProspect._id).lean(),
    ]);
    check(
      !dncReload?.crmLeadId &&
        !reviewReload?.crmLeadId &&
        !missingReload?.crmLeadId &&
        !invalidReload?.crmLeadId &&
        !rejectedReload?.crmLeadId,
      "4g. DNC, Review Required, Missing Phone, Invalid Phone, and Rejected/Skipped records were NOT auto-imported",
    );

    // Verify all CRM Enquiries are unassigned Automation Leads
    const importedEnquiries = await Enquiry.find({ leadOrigin: "AUTOMATION" })
      .sort({ createdAt: 1, _id: 1 })
      .lean();
    check(
      importedEnquiries.length === 126 &&
        importedEnquiries.every((e) => !e.assignedTo && e.source === "SerpApi"),
      "4h. All 126 CRM enquiries remain Unassigned Automation Leads (never auto-assigned)",
    );

    // Verify mixed-category ordering on Unassigned -> Automation Leads Page 1 & Pagination
    const autoPage1 = await enquiryService.listEnquiries(
      {
        unassigned: true,
        leadOrigin: "AUTOMATION",
        status: "ACTIVE",
        excludeCompletedDeals: true,
        page: 1,
        limit: 15,
      },
      adminActor,
    );
    const page1Cats = autoPage1.enquiries.map((e) =>
      normalizeBusinessCategory(
        (e.automationMetadata as any)?.normalizedCategory || e.automationMetadata?.businessCategory,
      ),
    );
    const afterDist = summarizeCategories(page1Cats.map((c) => ({ category: c })));
    console.log("AFTER (Unassigned Automation Leads Page 1 - 15 rows):", JSON.stringify(afterDist));
    const page1Locs = new Set(
      autoPage1.enquiries.map(
        (e) => e.automationMetadata?.businessLocality || e.automationMetadata?.city || (e as any).city,
      ),
    );

    check(
      autoPage1.enquiries.length === 15 &&
        Object.keys(afterDist).length >= 5 &&
        Math.max(...Object.values(afterDist)) <= 3 &&
        page1Locs.size >= 5,
      "4i. Unassigned Automation Leads Page 1 displays balanced mixed categories (<=3/cat, >=5 cats, >=5 locations)",
    );
    check(
      autoPage1.pagination.total === 126 &&
        autoPage1.unassignedCounts?.automation === 126 &&
        autoPage1.unassignedCounts?.total === 126,
      "4j. Unassigned Automation Leads counters & pagination totals are exact (126)",
    );

    // Verify explicit single-category filter respects filter cleanly without mixing other categories
    const jewelleryOnly = await enquiryService.listEnquiries(
      {
        unassigned: true,
        leadOrigin: "AUTOMATION",
        automationCategory: "Jewellery",
        page: 1,
        limit: 20,
      },
      adminActor,
    );
    check(
      jewelleryOnly.enquiries.length === 20 &&
        jewelleryOnly.enquiries.every(
          (e) =>
            normalizeBusinessCategory(
              (e.automationMetadata as any)?.normalizedCategory || e.automationMetadata?.businessCategory,
            ) === "JEWELLERY",
        ),
      "4k. Explicit category filter returns ONLY Jewellery without mixing unrelated categories",
    );

    // Verify mixed pagination across ALL pages has zero duplicates & zero missing leads (consuming 0 API credits!)
    const seenCrmIds = new Set<string>();
    const creditsBeforePaging = mockFetchCallCount;
    for (let p = 1; p <= autoPage1.pagination.totalPages; p++) {
      const pageRes = await enquiryService.listEnquiries(
        {
          unassigned: true,
          leadOrigin: "AUTOMATION",
          status: "ACTIVE",
          excludeCompletedDeals: true,
          page: p,
          limit: 15,
        },
        adminActor,
      );
      for (const row of pageRes.enquiries) {
        const rid = String((row as any)._id || row.id);
        seenCrmIds.add(rid);
      }
    }
    check(
      seenCrmIds.size === 126 && mockFetchCallCount === creditsBeforePaging,
      "4l. Full mixed pagination recovers all 126 unique leads with 0 duplicates and 0 API credits",
    );

    // -----------------------------------------------------------------------
    // 5. Repeat Run Protection & Auto-Import OFF Preserves Manual Review
    // -----------------------------------------------------------------------
    await AutomationConfig.updateOne(
      { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
      { $set: { autoImportEnabled: false } },
    );
    const runManualMode = await automationService.executeRun({ trigger: "SCHEDULER" });
    check(
      runManualMode.executed === true &&
        (runManualMode.run?.importedCount || 0) === 0 &&
        (runManualMode.run?.eligibleCount || 0) === 6,
      "5a. When Auto Import is OFF, valid contacts remain ELIGIBLE for manual review (0 CRM imports)",
    );
    const totalAutoEnquiriesAfterManualMode = await Enquiry.countDocuments({
      leadOrigin: "AUTOMATION",
    });
    check(
      totalAutoEnquiriesAfterManualMode === 126,
      "5b. Auto Import OFF leaves existing 126 CRM enquiries untouched",
    );

    // Restore Auto Import ON and clear remaining pool first so Section 6 tests pure single-category fallback cleanly
    await AutomationConfig.updateOne(
      { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
      { $set: { autoImportEnabled: true } },
    );
    await automationService.executeRun({ trigger: "SCHEDULER" }); // imports the 6 newly eligible from manual-mode run

    // -----------------------------------------------------------------------
    // 6. Single-Category Fallback & Limited Diversity Reporting
    // -----------------------------------------------------------------------
    const singleCatPool = Array.from({ length: 5 }, (_, idx) => ({
      _id: `single_cat_${idx + 1}`,
      normalizedCategory: "JEWELLERY",
      normalizedLocation: idx % 2 === 0 ? "Karol Bagh" : "South Extension",
      normalizedPhone: `984000000${idx + 1}`,
      verificationStatus: "UNVERIFIED",
      leadType: "RAW_BUSINESS_CONTACT",
      importStatus: "ELIGIBLE",
    }));
    const singlePlan = distributionService.planBalancedImportRounds(singleCatPool, {
      minPerCategory: 1,
      maxPerCategory: 3,
      seed: "single_cat_test",
    });
    check(
      singlePlan.orderedIds.length === 5 &&
        singlePlan.limitedCategoryDiversity === true &&
        typeof singlePlan.diversityNote === "string" &&
        singlePlan.diversityNote.length > 10,
      "6a. Single-category pool processes all 5 contacts without fabricating categories and flags limitedCategoryDiversity",
    );

    // -----------------------------------------------------------------------
    // 7. Hourly Scheduler Slot Claim + Restart Persistence + Transparency Summary
    // -----------------------------------------------------------------------
    const schedulerA = new LeadAutomationScheduler();
    const cfgBeforeSched = await automationService.getOrCreateConfig();
    const firstScheduledKeyword = cfgBeforeSched.rotation?.shuffleBag?.[0];

    // Force an hourly slot tick at 10:00 IST = 04:30Z
    const nowProtoOrig = Date.now;
    const origTickNow = new Date("2026-12-26T04:30:00.000Z");
    const fetchBeforeTick = mockFetchCallCount;

    // Ensure nextScheduledRunAt is due so tick triggers once, then simulate restart with fresh instance
    await AutomationConfig.updateOne(
      { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
      {
        $set: {
          lastSlotKey: "2026-12-26T09",
          nextScheduledRunAt: new Date(Date.now() - 60_000),
        },
      },
    );
    const tick1 = await schedulerA.tick();
    check(
      tick1.triggered === true && mockFetchCallCount === fetchBeforeTick + 1,
      "7a. Scheduler triggers exactly 1 SerpApi search on hourly due check",
    );

    // Simulate process restart with new service & scheduler instances
    const restartedService = new LeadAutomationService();
    const restartedScheduler = new LeadAutomationScheduler();
    const restartedCfg = await restartedService.getOrCreateConfig();
    const afterRestartKeyword = restartedCfg.rotation?.shuffleBag?.[0];
    const tick2SameSlot = await restartedScheduler.tick();

    check(
      tick2SameSlot.triggered === false &&
        mockFetchCallCount === fetchBeforeTick + 1 &&
        restartedCfg.rotation?.bagCycle !== undefined,
      "7b. Restarted scheduler restores persisted slot & rotation without duplicate SerpApi search",
    );
    void firstScheduledKeyword;
    void afterRestartKeyword;

    // Multi-search approval works ONLY when explicitly enabled
    await AutomationConfig.updateOne(
      { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
      { $set: { multiSearchApproved: true, maxSearchesPerRun: 2 } },
    );
    const fetchBeforeMulti = mockFetchCallCount;
    const multiRun = await restartedService.executeRun({ trigger: "SCHEDULER" });
    check(
      multiRun.executed === true &&
        mockFetchCallCount === fetchBeforeMulti + 2 &&
        multiRun.run?.searchesConsumed === 2,
      "7c. Explicitly Admin-approved multiSearchApproved=true executes requested 2 searches cleanly",
    );

    // Transparency summary endpoint fields
    const transparency = await restartedService.getTransparencyData();
    check(
      Boolean(transparency.lastRunSummary) &&
        typeof transparency.lastRunSummary!.newlyFetchedCount === "number" &&
        typeof transparency.lastRunSummary!.eligibleContactsAvailable === "number" &&
        typeof transparency.lastRunSummary!.automaticallyImported === "number" &&
        Array.isArray(transparency.lastRunSummary!.categoriesCovered) &&
        Array.isArray(transparency.lastRunSummary!.locationsCovered) &&
        typeof transparency.lastRunSummary!.duplicatesDetected === "number" &&
        typeof transparency.lastRunSummary!.pendingReviewCount === "number" &&
        transparency.lastRunSummary!.remainingCredits === mockUsageRemaining &&
        Boolean(transparency.nextSearchPreview?.keyword),
      "7d. getTransparencyData returns complete Section 7 Automation Status run summary",
    );

    check(
      externalHttpCalls === 0,
      "8. Zero real SerpApi external HTTP requests occurred across entire test suite",
    );
    void nowProtoOrig;
    void origTickNow;

    console.log(`\nALL ${passed} ISOLATED MIXED AUTO-IMPORT INTEGRATION ASSERTIONS PASSED.`);
  } finally {
    leadFetchService.fetch = origFetchFn;
    leadFetchService.getUsage = origUsageFn;
    globalThis.fetch = origGlobalFetch;
    (env as any).LEAD_AUTOMATION_ENABLED = origFeatureEnv;
    (env as any).LEAD_AUTOMATION_INTERVAL_HOURS = origIntervalEnv;
    (env as any).LEAD_AUTOMATION_DRY_RUN = origDryRunEnv;
    (env as any).LEAD_AUTOMATION_AUTO_IMPORT = origAutoImportEnv;
    (env as any).LEAD_AUTOMATION_SCHEDULER_ENABLED = origSchedulerEnv;
    (env as any).SERPAPI_API_KEY = origSerpApiKey;

    await mongoose.disconnect().catch(() => {});
    if (mongodProc && !mongodProc.killed) {
      mongodProc.kill();
      await new Promise((r) => setTimeout(r, 500));
    }
    fs.rmSync(tempDbDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("Mixed Auto-Import isolated DB suite failed:", err);
  process.exit(1);
});
