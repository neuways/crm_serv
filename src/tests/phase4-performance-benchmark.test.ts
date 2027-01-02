/**
 * Neuways CRM — Phase 4 API & Processing Performance Benchmark + Reconciliation Suite
 *
 * Strictly uses isolated in-memory Mongoose stubs and synthetic datasets.
 * Zero production database access. Measures JS/orchestration latency, DB wave count,
 * memory delta, payload size, and exact qualification/unique-ID reconciliation.
 */

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import mongoose, { Types } from "mongoose";
import { Enquiry } from "../models/enquiry.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { User } from "../models/user.model.js";
import {
  EnquiryService,
  ensureSortedDescByCreatedAt,
} from "../services/enquiry.service.js";
import { AuthUser } from "../types/auth.types.js";

const STAGES = [
  "FOLLOW_UP",
  "DETAILS_SHARED",
  "MEETING_PLAN",
  "MEETING_DONE",
  "SITE_VISIT_PLAN",
  "SITE_VISIT_DONE",
  "NEGOTIATION",
  "DEAL_DONE",
] as const;

function buildDataset(count: number, salesId: Types.ObjectId) {
  const baseMs = Date.now();
  const enquiries: any[] = [];
  const activities: any[] = [];
  const tasks: any[] = [];

  for (let i = 0; i < count; i++) {
    const eid = new Types.ObjectId();
    const isDealDone = i % 15 === 0;
    const isNew = !isDealDone && i % 7 === 0;
    const stage = isDealDone ? "DEAL_DONE" : isNew ? "FOLLOW_UP" : STAGES[i % (STAGES.length - 1)];
    const createdAt = new Date(baseMs - i * 60_000);
    enquiries.push({
      _id: eid,
      name: `Lead ${i}`,
      mobile: `98${String(10000000 + i).slice(0, 8)}`,
      projectName: `Project ${i % 5}`,
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: false,
      assignedTo: salesId,
      assignedToName: "Bench Sales",
      managerId: null,
      createdById: salesId,
      currentStage: stage,
      priority: i % 3 === 0 ? "HOT" : i % 3 === 1 ? "WARM" : "COLD",
      dealDone: { isConfirmed: isDealDone, confirmedAt: isDealDone ? createdAt : undefined },
      followUpCount: isNew ? 0 : 2,
      lastFollowUpAt: isNew ? undefined : createdAt,
      createdAt,
      updatedAt: createdAt,
    });
    if (!isNew) {
      activities.push({
        _id: new Types.ObjectId(),
        enquiryId: eid,
        type: "CALL_LOGGED",
        outcome: isDealDone ? "DEAL_DONE" : "CONNECTED",
        note: `Activity note ${i}`,
        createdAt: new Date(baseMs - i * 30_000),
      });
      tasks.push({
        _id: new Types.ObjectId(),
        enquiryId: eid,
        assignedTo: salesId,
        purpose: stage.startsWith("MEETING") ? "MEETING" : stage.startsWith("SITE_VISIT") ? "SITE_VISIT" : "CALL",
        status: isDealDone ? "COMPLETED" : "PENDING",
        followUpDate: new Date(baseMs + (i % 5 - 2) * 86400_000),
        followUpTime: "10:30",
        createdAt,
      });
    }
  }
  return { enquiries, activities, tasks };
}

function makeChain(rows: any[]) {
  const obj: any = {
    sort: () => obj,
    select: () => obj,
    lean: async () => rows,
    then: (res: any, rej: any) => Promise.resolve(rows).then(res, rej),
  };
  return obj;
}

async function run(): Promise<void> {
  console.log("\n=== Neuways CRM — Phase 4 Isolated Performance Benchmark & Reconciliation ===\n");

  // 1. Verify ensureSortedDescByCreatedAt zero-copy fast path + exact fallback
  const preSorted = [
    { id: 1, createdAt: "2027-01-02T10:00:00Z" },
    { id: 2, createdAt: "2027-01-02T09:00:00Z" },
    { id: 3, createdAt: "2027-01-02T08:00:00Z" },
  ];
  assert.strictEqual(
    ensureSortedDescByCreatedAt(preSorted),
    preSorted,
    "Pre-sorted array must return same reference (zero allocation)",
  );
  const unsorted = [
    { id: 2, createdAt: "2027-01-02T09:00:00Z" },
    { id: 1, createdAt: "2027-01-02T10:00:00Z" },
    { id: 3, createdAt: "2027-01-02T08:00:00Z" },
  ];
  const sorted = ensureSortedDescByCreatedAt(unsorted);
  assert.deepEqual(sorted.map((r) => r.id), [1, 2, 3], "Unsorted array must sort descending without mutating input");
  assert.deepEqual(unsorted.map((r) => r.id), [2, 1, 3], "Input array must not be mutated");
  console.log("  PASS: ensureSortedDescByCreatedAt zero-copy fast path & non-mutating fallback");

  const origEnqFind = Enquiry.find;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;
  const origUserFind = User.find;
  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");

  Object.defineProperty(mongoose.connection, "readyState", {
    get: () => 1,
    configurable: true,
  });
  User.find = (() => makeChain([])) as any;

  const service = new EnquiryService();
  const salesId = new Types.ObjectId();
  const adminActor: AuthUser = {
    id: new Types.ObjectId().toString(),
    name: "Bench Admin",
    email: "admin@bench.local",
    role: "ADMIN",
  };
  const salesActor: AuthUser = {
    id: salesId.toString(),
    name: "Bench Sales",
    email: "sales@bench.local",
    role: "SALES",
  };

  try {
    // 2. Verify concurrent wave execution (simulating 15ms Atlas RTT per secondary lookup)
    {
      const ds = buildDataset(100, salesId);
      let inFlightSecondary = 0;
      let maxConcurrentSecondary = 0;
      const delay = async (rows: any[]) => {
        inFlightSecondary += 1;
        maxConcurrentSecondary = Math.max(maxConcurrentSecondary, inFlightSecondary);
        await new Promise((r) => setTimeout(r, 15));
        inFlightSecondary -= 1;
        return rows;
      };
      Enquiry.find = (() => makeChain(ds.enquiries)) as any;
      EnquiryActivity.find = (() => {
        const c = makeChain(ds.activities);
        c.lean = () => delay(ds.activities);
        c.then = (res: any, rej: any) => delay(ds.activities).then(res, rej);
        return c;
      }) as any;
      FollowUpTask.find = (() => {
        const c = makeChain(ds.tasks);
        c.lean = () => delay(ds.tasks);
        c.then = (res: any, rej: any) => delay(ds.tasks).then(res, rej);
        return c;
      }) as any;

      const t0 = performance.now();
      const res = await service.getLeadQualificationOverview(adminActor, { page: 1, limit: 20 });
      const elapsed = performance.now() - t0;

      assert.equal(res.success, true);
      assert.ok(maxConcurrentSecondary >= 3, `Expected parallel secondary wave (>=3 concurrent), got ${maxConcurrentSecondary}`);
      assert.ok(res.data!.matrixPercentages!.every((p) => p !== "5%"), "Legacy 5% bucket must never reappear");
      assert.deepEqual(
        res.data!.matrixPercentages,
        ["0%", "10%", "20%", "30%", "40%", "50%", "60%", "80%"],
        "Exact approved qualification matrix buckets preserved",
      );
      const uniqueIds = new Set(res.data!.prospects.map((p) => p.enquiryId));
      assert.equal(uniqueIds.size, res.data!.prospects.length, "Prospect enquiry IDs must be strictly unique");
      console.log(
        `  PASS: Parallel wave verified (maxConcurrent=${maxConcurrentSecondary}, elapsed=${elapsed.toFixed(1)}ms with 15ms simulated RTT per query)`,
      );

      // Role isolation: SALES scope filters strictly to assignedTo === salesActor.id
      const otherSalesActor: AuthUser = {
        id: new Types.ObjectId().toString(),
        name: "Other Sales",
        email: "other@bench.local",
        role: "SALES",
      };
      Enquiry.find = ((filter: any) => {
        const serialized = JSON.stringify(filter || {});
        const filtered = serialized.includes(otherSalesActor.id)
          ? ds.enquiries.filter((e) => String(e.assignedTo) === otherSalesActor.id)
          : serialized.includes(salesActor.id)
            ? ds.enquiries.filter((e) => String(e.assignedTo) === salesActor.id)
            : ds.enquiries;
        return makeChain(filtered);
      }) as any;
      const salesRes = await service.getLeadQualificationOverview(salesActor, { page: 1, limit: 20 });
      const otherRes = await service.getLeadQualificationOverview(otherSalesActor, { page: 1, limit: 20 });
      assert.equal(salesRes.data!.totalActiveLeads, res.data!.totalActiveLeads);
      assert.equal(otherRes.data!.totalActiveLeads, 0, "Unauthorized SALES user must see 0 of another agent's leads");
      console.log("  PASS: Role/ownership isolation verified across ADMIN vs authorized/unauthorized SALES");
    }

    // 3. Isolated in-memory scaling benchmarks: 100 / 500 / 1,000 / 5,000 / 10,000 leads
    console.log("\n  --- Isolated In-Memory Benchmarks (NO live MongoDB RTT) ---");
    for (const size of [100, 500, 1_000, 5_000, 10_000]) {
      const ds = buildDataset(size, salesId);
      let queryCount = 0;
      Enquiry.find = (() => {
        queryCount += 1;
        return makeChain(ds.enquiries);
      }) as any;
      EnquiryActivity.find = (() => {
        queryCount += 1;
        return makeChain(ds.activities);
      }) as any;
      FollowUpTask.find = (() => {
        queryCount += 1;
        return makeChain(ds.tasks);
      }) as any;

      const runs = size <= 1_000 ? 5 : 3;
      const times: number[] = [];
      let lastRes: any = null;
      const memBefore = process.memoryUsage().heapUsed;
      for (let r = 0; r < runs; r++) {
        queryCount = 0;
        const start = performance.now();
        lastRes = await service.getLeadQualificationOverview(adminActor, { page: 1, limit: 20 });
        times.push(performance.now() - start);
      }
      const memDeltaMb = Math.max(0, (process.memoryUsage().heapUsed - memBefore) / (1024 * 1024));
      times.sort((a, b) => a - b);
      const avg = times.reduce((s, x) => s + x, 0) / times.length;
      const p50 = times[Math.floor(times.length * 0.5)];
      const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
      const payloadKb = Buffer.byteLength(JSON.stringify(lastRes), "utf8") / 1024;

      assert.equal(lastRes.success, true);
      assert.ok(lastRes.data.matrixTotalLeads > 0 || lastRes.data.completedDealsCount > 0);
      assert.equal(lastRes.data.prospects.length, 20, "Pagination strictly returns 20 items after full classification");
      console.log(
        `  n=${String(size).padStart(5)} | queries=${queryCount} | avg=${avg.toFixed(1)}ms | p50=${p50.toFixed(1)}ms | p95=${p95.toFixed(1)}ms | payload=${payloadKb.toFixed(1)}KB | heapDelta=${memDeltaMb.toFixed(1)}MB`,
      );
    }

    console.log("\nPhase 4 Benchmark & Reconciliation Suite: ALL PASSED.");
  } finally {
    Enquiry.find = origEnqFind;
    EnquiryActivity.find = origActFind;
    FollowUpTask.find = origTaskFind;
    User.find = origUserFind;
    if (origReadyState) {
      Object.defineProperty(mongoose.connection, "readyState", origReadyState);
    }
  }
}

run().catch((err) => {
  console.error("Phase 4 benchmark failed:", err);
  process.exit(1);
});
