/**
 * Neuways CRM — Isolated Real-MongoDB Test Suite:
 * Functional Auto-Import ON/OFF Toggle, Immediate Balanced Backlog Processing,
 * Cooperative Boundary Stop on Disable, Status Synchronization & RBAC
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import mongoose from "mongoose";
import { createApp } from "../../../app.js";
import { AutomationConfig } from "../models/automation-config.model.js";
import { AutomationProspect } from "../models/automation-prospect.model.js";
import { AutomationRun } from "../models/automation-run.model.js";
import { Enquiry } from "../../../models/enquiry.model.js";
import { DuplicateRecord } from "../../../models/duplicate-record.model.js";
import { DoNotContact } from "../../../models/do-not-contact.model.js";
import { User } from "../../../models/user.model.js";
import { FollowUpTask } from "../../../models/follow-up-task.model.js";
import { EnquiryActivity } from "../../../models/enquiry-activity.model.js";
import { DEFAULT_AUTOMATION_CONFIG_KEY } from "../config/lead-automation.defaults.js";
import { LeadAutomationService, leadAutomationService } from "../services/lead-automation.service.js";
import { leadFetchService } from "../services/lead-fetch.service.js";
import { leadImportService } from "../services/lead-import.service.js";
import { EnquiryService } from "../../../services/enquiry.service.js";
import { authService } from "../../../services/auth.service.js";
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
  throw new Error("mongod executable not found for isolated Auto-Import toggle test");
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

const MIN_MONGOD_FREE_BYTES = 650 * 1024 * 1024;

function createIsolatedDbDir(prefix: string): { dir: string; cleanupParent?: string } {
  const candidates = [
    process.env.MONGOD_TMP_DIR,
    os.tmpdir(),
    path.join(path.parse(process.cwd()).root, ".neuways-test-mongod-tmp"),
  ].filter((value): value is string => Boolean(value));

  for (const base of candidates) {
    const isCustomRoot = base.endsWith(".neuways-test-mongod-tmp");
    try {
      fs.mkdirSync(base, { recursive: true });
      const stat = typeof fs.statfsSync === "function" ? fs.statfsSync(base) : null;
      const freeBytes = stat ? Number(stat.bavail) * Number(stat.bsize) : MIN_MONGOD_FREE_BYTES;
      if (freeBytes >= MIN_MONGOD_FREE_BYTES) {
        return {
          dir: fs.mkdtempSync(path.join(base, prefix)),
          cleanupParent: isCustomRoot ? base : undefined,
        };
      }
      if (isCustomRoot) {
        fs.rmSync(base, { recursive: true, force: true });
      }
    } catch {
      // Try next candidate directory
    }
  }

  return { dir: fs.mkdtempSync(path.join(os.tmpdir(), prefix)) };
}

async function runTests(): Promise<void> {
  console.log("========================================================================");
  console.log("Neuways CRM — Auto-Import Toggle & Backlog Processing Real-DB Test");
  console.log("========================================================================");

  const { dir: tempDbDir, cleanupParent } = createIsolatedDbDir("neuways-autoimport-toggle-mongo-");
  const port = await getFreePort();
  const mongodExe = resolveMongodExecutable();
  let mongodProc: ChildProcess | null = null;
  let httpServer: http.Server | null = null;

  const origFeatureEnv = env.LEAD_AUTOMATION_ENABLED;
  const origDryRunEnv = env.LEAD_AUTOMATION_DRY_RUN;
  const origAutoImportEnv = env.LEAD_AUTOMATION_AUTO_IMPORT;
  const origSchedulerEnv = env.LEAD_AUTOMATION_SCHEDULER_ENABLED;
  const origSerpApiKey = env.SERPAPI_API_KEY;
  const origFetchFn = leadFetchService.fetch.bind(leadFetchService);
  const origUsageFn = leadFetchService.getUsage.bind(leadFetchService);
  const origImportByIdFn = leadImportService.importProspectById.bind(leadImportService);
  const origGlobalFetch = globalThis.fetch;

  let externalSerpApiHttpCalls = 0;
  let mockFetchCallCount = 0;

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
    await mongoose.connect(`mongodb://127.0.0.1:${port}/neuways_autoimport_toggle_test`);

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
    (env as any).LEAD_AUTOMATION_AUTO_IMPORT = false; // Explicitly false to prove UI/DB toggle works without env override
    (env as any).LEAD_AUTOMATION_SCHEDULER_ENABLED = true;
    (env as any).SERPAPI_API_KEY = "isolated-toggle-mock-key";

    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const url = String(args[0] || "");
      if (/serpapi/i.test(url)) {
        externalSerpApiHttpCalls += 1;
        throw new Error(`Unexpected external SerpApi call: ${url}`);
      }
      return origGlobalFetch(...args);
    }) as typeof fetch;

    leadFetchService.getUsage = async () => ({
      provider: "serpapi",
      connected: true,
      planName: "Developer Plan",
      searchesPerMonth: 5000,
      planSearchesLeft: 244,
      totalSearchesLeft: 244,
      checkedAt: new Date(),
    });

    leadFetchService.fetch = async (_providerId, req) => {
      mockFetchCallCount += 1;
      const now = new Date();
      const prospects = Array.from({ length: 4 }, (_, i) => {
        const phone = `987${String(mockFetchCallCount).padStart(2, "0")}${String(i + 1).padStart(5, "0")}`;
        return {
          provider: "serpapi" as const,
          searchEngine: req.searchEngine,
          searchEngineLabel: (req.searchEngine === "google" ? "Google Search" : "Google Maps") as
            | "Google Search"
            | "Google Maps",
          discoveryCategory: "RAW_BUSINESS_CONTACT" as const,
          contactName: `Future Contact ${mockFetchCallCount}-${i + 1}`,
          businessName: `Future ${req.keyword} Biz ${mockFetchCallCount}-${i + 1}`,
          originalPhone: phone,
          publicEnquiryContact: phone,
          businessAddress: `Shop ${i + 1}, Karol Bagh, Delhi`,
          city: "Delhi",
          state: "Delhi",
          businessLocality: "Karol Bagh",
          businessCategory: req.keyword,
          searchKeyword: req.keyword,
          searchLocation: req.location || "Karol Bagh, Delhi",
          placeId: `future_place_${mockFetchCallCount}_${i + 1}`,
          fetchedAt: now,
        };
      });
      return {
        provider: "serpapi",
        providerSearchId: `mock_search_${mockFetchCallCount}`,
        searchEngine: req.searchEngine,
        searchEngineLabel: req.searchEngine === "google" ? "Google Search" : "Google Maps",
        query: `${req.keyword} in ${req.location}`,
        location: req.location || "Delhi",
        rawResultCount: prospects.length,
        searchesConsumed: 1,
        prospects,
        durationMs: 5,
        emptyResult: false,
      };
    };

    const [adminUser, managerUser, salesUser] = await Promise.all([
      User.create({
        name: "Admin Toggle",
        email: "admin-toggle@neuways.local",
        passwordHash: "hash",
        role: "ADMIN",
        isActive: true,
      }),
      User.create({
        name: "Manager Toggle",
        email: "manager-toggle@neuways.local",
        passwordHash: "hash",
        role: "MANAGER",
        isActive: true,
      }),
      User.create({
        name: "Sales Toggle",
        email: "sales-toggle@neuways.local",
        passwordHash: "hash",
        role: "SALES",
        isActive: true,
      }),
    ]);

    const adminToken = authService.generateToken({
      id: adminUser._id.toString(),
      email: adminUser.email,
      role: "ADMIN",
    });
    const managerToken = authService.generateToken({
      id: managerUser._id.toString(),
      email: managerUser.email,
      role: "MANAGER",
    });
    const salesToken = authService.generateToken({
      id: salesUser._id.toString(),
      email: salesUser.email,
      role: "SALES",
    });
    const adminActor: AuthUser = {
      id: adminUser._id.toString(),
      name: adminUser.name,
      email: adminUser.email,
      role: "ADMIN",
    };

    const app = createApp();
    httpServer = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;

    // Initialize singleton AutomationConfig
    await leadAutomationService.getOrCreateConfig();

    // Seed 16 eligible mixed-category prospects + 5 guarded/ineligible prospects
    const categories = [
      { label: "Jewellery Showroom", cat: "JEWELLERY", loc: "Karol Bagh", city: "Delhi" },
      { label: "Saree Wholesaler", cat: "SAREE_AND_TEXTILE", loc: "Chandni Chowk", city: "Delhi" },
      { label: "Furniture Showroom", cat: "FURNITURE_AND_INTERIORS", loc: "Kirti Nagar", city: "Delhi" },
      { label: "Manufacturing Company", cat: "MANUFACTURING", loc: "Gurugram", city: "Gurugram" },
    ];
    let phoneSeq = 9850000000;
    const eligibleSeed: Record<string, unknown>[] = [];
    for (let c = 0; c < categories.length; c++) {
      for (let i = 0; i < 4; i++) {
        phoneSeq += 1;
        const pStr = String(phoneSeq);
        const spec = categories[c];
        eligibleSeed.push({
          provider: "serpapi",
          searchEngine: "google_maps",
          searchEngineLabel: "Google Maps",
          runId: `seed_${c}`,
          leadType: "RAW_BUSINESS_CONTACT",
          businessName: `${spec.label} #${i + 1}`,
          originalPhone: pStr,
          normalizedPhone: pStr,
          city: spec.city,
          businessLocality: spec.loc,
          businessCategory: spec.label,
          normalizedCategory: spec.cat,
          normalizedLocation: spec.loc,
          searchKeyword: spec.label,
          searchLocation: spec.loc,
          fetchedAt: new Date(),
          fetchedDayKey: "2026-12-25",
          importStatus: "ELIGIBLE",
          verificationStatus: "UNVERIFIED",
          dedupeKey: `PHONE:${pStr}`,
        });
      }
    }
    await AutomationProspect.insertMany(eligibleSeed);

    const dncMobile = "9859990001";
    await DoNotContact.create({
      normalizedMobile: dncMobile,
      isDoNotContact: true,
      reason: "CUSTOMER_EXPLICITLY_REQUESTED",
      activatedBy: adminUser._id,
      activatedByName: adminUser.name,
      activatedAt: new Date(),
    });
    await AutomationProspect.insertMany([
      {
        provider: "serpapi",
        searchEngine: "google_maps",
        searchEngineLabel: "Google Maps",
        runId: "seed_guards",
        leadType: "RAW_BUSINESS_CONTACT",
        businessName: "DNC Guarded",
        originalPhone: dncMobile,
        normalizedPhone: dncMobile,
        city: "Delhi",
        businessCategory: "Jewellery",
        searchKeyword: "Jewellery",
        searchLocation: "Delhi",
        fetchedAt: new Date(),
        fetchedDayKey: "2026-12-25",
        importStatus: "DNC_BLOCKED",
        verificationStatus: "UNVERIFIED",
      },
      {
        provider: "serpapi",
        searchEngine: "google_maps",
        searchEngineLabel: "Google Maps",
        runId: "seed_guards",
        leadType: "RAW_BUSINESS_CONTACT",
        businessName: "Review Guarded",
        originalPhone: "9859990002",
        normalizedPhone: "9859990002",
        city: "Delhi",
        businessCategory: "Jewellery",
        searchKeyword: "Jewellery",
        searchLocation: "Delhi",
        fetchedAt: new Date(),
        fetchedDayKey: "2026-12-25",
        importStatus: "REVIEW_REQUIRED",
        verificationStatus: "REVIEW_REQUIRED",
      },
      {
        provider: "serpapi",
        searchEngine: "google_maps",
        searchEngineLabel: "Google Maps",
        runId: "seed_guards",
        leadType: "RAW_BUSINESS_CONTACT",
        businessName: "Missing Phone Guarded",
        city: "Delhi",
        businessCategory: "Jewellery",
        searchKeyword: "Jewellery",
        searchLocation: "Delhi",
        fetchedAt: new Date(),
        fetchedDayKey: "2026-12-25",
        importStatus: "MISSING_PHONE",
        verificationStatus: "UNVERIFIED",
      },
      {
        provider: "serpapi",
        searchEngine: "google_maps",
        searchEngineLabel: "Google Maps",
        runId: "seed_guards",
        leadType: "BUYER_REQUIREMENT",
        businessName: "Unverified Buyer Requirement Guarded",
        originalPhone: "9859990003",
        normalizedPhone: "9859990003",
        city: "Noida",
        businessCategory: "Commercial",
        searchKeyword: "Commercial",
        searchLocation: "Noida",
        fetchedAt: new Date(),
        fetchedDayKey: "2026-12-25",
        importStatus: "ELIGIBLE",
        verificationStatus: "UNVERIFIED",
      },
    ]);

    // -----------------------------------------------------------------------
    // 1. Authorization & Payload Validation Guards
    // -----------------------------------------------------------------------
    const mgrToggleStatus = await fetch(`${baseUrl}/api/v1/lead-automation/auto-import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${managerToken}` },
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.status);
    const salesToggleStatus = await fetch(`${baseUrl}/api/v1/lead-automation/auto-import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${salesToken}` },
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.status);
    check(
      mgrToggleStatus === 403 && salesToggleStatus === 403,
      "1a. Non-Admin roles (MANAGER, SALES) are strictly blocked with HTTP 403 on Auto-Import toggle",
    );

    const badPayloadRes = await fetch(`${baseUrl}/api/v1/lead-automation/auto-import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ enabled: "invalid" }),
    });
    const cfgAfterBad = await AutomationConfig.findOne({
      configKey: DEFAULT_AUTOMATION_CONFIG_KEY,
    }).lean();
    check(
      badPayloadRes.status === 400 && cfgAfterBad?.autoImportEnabled === false,
      "1b. Failed/invalid toggle request leaves persisted autoImportEnabled state unchanged",
    );

    // -----------------------------------------------------------------------
    // 2. Toggle ON While Paused Saves Preference Cleanly Without Premature Import
    // -----------------------------------------------------------------------
    const pausedEnableRes = await fetch(`${baseUrl}/api/v1/lead-automation/auto-import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.json() as Promise<any>);
    check(
      pausedEnableRes.success === true &&
        pausedEnableRes.data?.autoImportEnabled === true &&
        pausedEnableRes.data?.isAutomationRunning === false &&
        pausedEnableRes.data?.startedBacklogImport === false &&
        pausedEnableRes.data?.eligibleCount === 16 &&
        mockFetchCallCount === 0,
      "2a. Enabling Auto Import while paused saves preference, counts exact 16 eligible contacts, and consumes 0 API credits",
    );

    // Disable back cleanly before running state test
    await fetch(`${baseUrl}/api/v1/lead-automation/auto-import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ enabled: false }),
    });

    // -----------------------------------------------------------------------
    // 3. Toggle ON While Automation Is Running -> Immediate Balanced Backlog Import
    // -----------------------------------------------------------------------
    await AutomationConfig.updateOne(
      { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
      { $set: { schedulerEnabled: true, isPaused: false, dryRunMode: false } },
    );

    const runEnableRes = await fetch(`${baseUrl}/api/v1/lead-automation/auto-import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.json() as Promise<any>);
    check(
      runEnableRes.success === true &&
        runEnableRes.data?.autoImportEnabled === true &&
        runEnableRes.data?.isAutomationRunning === true &&
        runEnableRes.data?.startedBacklogImport === true &&
        mockFetchCallCount === 0,
      "3a. Enabling Auto Import while running immediately triggers balanced backlog processing with 0 SerpApi credits",
    );

    // Duplicate concurrent toggle request while job is running must not double-import
    const dupEnableRes = await fetch(`${baseUrl}/api/v1/lead-automation/auto-import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.json() as Promise<any>);
    check(dupEnableRes.success === true, "3b. Repeated toggle ON request handles concurrency cleanly");

    await leadAutomationService.waitForBacklogImportIdle();

    const statusAfterComplete = await fetch(
      `${baseUrl}/api/v1/lead-automation/auto-import/status`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    ).then((r) => r.json() as Promise<any>);

    const crmAutoLeads = await Enquiry.find({ leadOrigin: "AUTOMATION" }).lean();
    const enquiryService = new EnquiryService();
    const unassignedRes = await enquiryService.listEnquiries(
      { unassigned: true, leadOrigin: "AUTOMATION", status: "ACTIVE", page: 1, limit: 30 },
      adminActor,
    );

    check(
      statusAfterComplete.data?.backlogImport?.inProgress === false &&
        statusAfterComplete.data?.backlogImport?.status === "COMPLETED" &&
        statusAfterComplete.data?.backlogImport?.imported === 16 &&
        crmAutoLeads.length === 16 &&
        crmAutoLeads.every((l) => !l.assignedTo && l.leadOrigin === "AUTOMATION") &&
        unassignedRes.unassignedCounts?.automation === 16 &&
        unassignedRes.unassignedCounts?.manual === 0,
      "3c. All 16 eligible contacts imported immediately into Unassigned Automation Leads (unassigned, zero duplicates, guarded contacts excluded)",
    );

    // Verify persistence across simulated page refresh / new service instance (backend restart)
    const restartedSvc = new LeadAutomationService();
    const cfgAfterRestart = await restartedSvc.getOrCreateConfig();
    const liveAfterRestart = await restartedSvc.getLiveStatus();
    check(
      cfgAfterRestart.autoImportEnabled === true &&
        cfgAfterRestart.autoImportByCategory?.RAW_BUSINESS_CONTACT === true &&
        liveAfterRestart.autoImportEnabled === true,
      "3d. Auto Import enabled state stays synchronized across settings, liveStatus, and simulated restart",
    );

    // -----------------------------------------------------------------------
    // 4. Future Scheduled Fetches Automatically Import When Auto Import Is ON
    // -----------------------------------------------------------------------
    const fetchRunOn = await leadAutomationService.executeRun({ trigger: "SCHEDULER" });
    const crmCountAfterFutureRun = await Enquiry.countDocuments({ leadOrigin: "AUTOMATION" });
    check(
      fetchRunOn.executed === true &&
        (fetchRunOn.run?.importedCount || 0) === 4 &&
        crmCountAfterFutureRun === 20,
      "4a. Future scheduled fetch automatically imports all 4 newly fetched eligible leads (total CRM automation leads = 20)",
    );

    // -----------------------------------------------------------------------
    // 5. Disable Mid-Processing Stops Remaining Contacts at Safe Record Boundary
    //    and Preserves Previously Imported Leads + Scheduled Fetching
    // -----------------------------------------------------------------------
    // Seed 12 more eligible leads for mid-run cancellation test
    const midBatch: Record<string, unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      phoneSeq += 1;
      const pStr = String(phoneSeq);
      midBatch.push({
        provider: "serpapi",
        searchEngine: "google_maps",
        searchEngineLabel: "Google Maps",
        runId: "seed_mid_stop",
        leadType: "RAW_BUSINESS_CONTACT",
        businessName: `MidStop Business ${i + 1}`,
        originalPhone: pStr,
        normalizedPhone: pStr,
        city: "Noida",
        businessLocality: "Sector 18",
        businessCategory: "Electronics",
        normalizedCategory: "ELECTRONICS",
        normalizedLocation: "Sector 18",
        searchKeyword: "Electronics",
        searchLocation: "Sector 18, Noida",
        fetchedAt: new Date(),
        fetchedDayKey: "2026-12-25",
        importStatus: "ELIGIBLE",
        verificationStatus: "UNVERIFIED",
        dedupeKey: `PHONE:${pStr}`,
      });
    }
    await AutomationProspect.insertMany(midBatch);

    // Temporarily toggle OFF via API after 4 records inside importProspectById complete
    let interceptCount = 0;
    let disabledMidWay = false;
    leadImportService.importProspectById = async (pid: string) => {
      const res = await origImportByIdFn(pid);
      interceptCount += 1;
      if (interceptCount === 4 && !disabledMidWay) {
        disabledMidWay = true;
        await fetch(`${baseUrl}/api/v1/lead-automation/auto-import`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ enabled: false }),
        });
      }
      return res;
    };

    const startMidRes = await fetch(`${baseUrl}/api/v1/lead-automation/auto-import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.json() as Promise<any>);
    assert.ok(startMidRes.success);

    await leadAutomationService.waitForBacklogImportIdle();
    leadImportService.importProspectById = origImportByIdFn;

    const midProg = leadAutomationService.getBacklogAutoImportProgress();
    const remainingEligibleAfterStop = await AutomationProspect.countDocuments({
      runId: "seed_mid_stop",
      importStatus: "ELIGIBLE",
    });
    const totalCrmAfterStop = await Enquiry.countDocuments({ leadOrigin: "AUTOMATION" });

    check(
      disabledMidWay &&
        midProg.status === "STOPPED" &&
        midProg.imported === 4 &&
        remainingEligibleAfterStop === 8 &&
        totalCrmAfterStop === 24,
      "5a. Disabling Auto Import during processing stops remaining 8 leads at safe boundary while keeping committed 24 CRM leads intact",
    );

    // With Auto Import OFF, scheduled fetch continues saving new prospects for manual review (0 CRM imports)
    const fetchWhileOff = await leadAutomationService.executeRun({ trigger: "SCHEDULER" });
    const totalCrmAfterOffFetch = await Enquiry.countDocuments({ leadOrigin: "AUTOMATION" });
    check(
      fetchWhileOff.executed === true &&
        (fetchWhileOff.run?.eligibleCount || 0) === 4 &&
        (fetchWhileOff.run?.importedCount || 0) === 0 &&
        totalCrmAfterOffFetch === 24,
      "5b. With Auto Import disabled, scheduled fetch still collects 4 eligible contacts for manual review (0 automatic CRM imports)",
    );

    // Verify PATCH /config syncs header/liveStatus cleanly
    await fetch(`${baseUrl}/api/v1/lead-automation/config`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ autoImportEnabled: true }),
    });
    const syncedLive = await fetch(`${baseUrl}/api/v1/lead-automation/live-status`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    }).then((r) => r.json() as Promise<any>);
    check(
      syncedLive.data?.autoImportEnabled === true,
      "5c. Settings PATCH /config and live-status remain synchronized",
    );

    check(
      externalSerpApiHttpCalls === 0,
      "6. Zero live external SerpApi HTTP requests occurred across the entire suite",
    );

    console.log(`\nALL ${passed} AUTO-IMPORT TOGGLE INTEGRATION ASSERTIONS PASSED.`);
  } finally {
    leadFetchService.fetch = origFetchFn;
    leadFetchService.getUsage = origUsageFn;
    leadImportService.importProspectById = origImportByIdFn;
    globalThis.fetch = origGlobalFetch;
    (env as any).LEAD_AUTOMATION_ENABLED = origFeatureEnv;
    (env as any).LEAD_AUTOMATION_DRY_RUN = origDryRunEnv;
    (env as any).LEAD_AUTOMATION_AUTO_IMPORT = origAutoImportEnv;
    (env as any).LEAD_AUTOMATION_SCHEDULER_ENABLED = origSchedulerEnv;
    (env as any).SERPAPI_API_KEY = origSerpApiKey;

    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    await mongoose.disconnect().catch(() => {});
    if (mongodProc && !mongodProc.killed) {
      mongodProc.kill();
      await new Promise((r) => setTimeout(r, 500));
    }
    fs.rmSync(tempDbDir, { recursive: true, force: true });
    if (cleanupParent) {
      try {
        if (fs.readdirSync(cleanupParent).length === 0) {
          fs.rmSync(cleanupParent, { recursive: true, force: true });
        }
      } catch {
        // Ignore cleanup failure on shared parent
      }
    }
  }
}

runTests().catch((err) => {
  console.error("Auto-Import Toggle isolated DB suite failed:", err);
  process.exit(1);
});
