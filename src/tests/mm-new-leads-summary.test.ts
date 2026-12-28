/**
 * Marketing Manager — Employee-Wise New Leads Summary & Dedicated Details API Tests
 *
 * Strictly isolated in-memory mocks with real Express HTTP routing.
 * ZERO production database access.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { Types } from "mongoose";
import { createApp } from "../app.js";
import { User } from "../models/user.model.js";
import { Enquiry } from "../models/enquiry.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { authService } from "../services/auth.service.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";

const makeQuery = <T,>(result: T) => {
  const q: any = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    limit() { return q; },
    skip() { return q; },
    lean: async () => result,
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return q;
};

const matchSimple = (doc: any, filter: Record<string, any> = {}): boolean => {
  for (const [k, v] of Object.entries(filter)) {
    if (k === "$or") {
      if (!v.some((clause: any) => matchSimple(doc, clause))) return false;
      continue;
    }
    if (k === "$and") {
      if (!v.every((clause: any) => matchSimple(doc, clause))) return false;
      continue;
    }
    if (k === "$nor") {
      if (v.some((clause: any) => matchSimple(doc, clause))) return false;
      continue;
    }
    const docVal = k.includes(".") ? k.split(".").reduce((a, p) => a?.[p], doc) : doc[k];
    if (v === null) {
      if (docVal !== null && docVal !== undefined) return false;
    } else if (
      v &&
      typeof v === "object" &&
      !(v instanceof Types.ObjectId) &&
      !(v instanceof Date) &&
      !(v instanceof RegExp)
    ) {
      if ("$in" in v && !v.$in.map(String).includes(String(docVal))) return false;
      if ("$nin" in v && v.$nin.map(String).includes(String(docVal))) return false;
      if ("$ne" in v) {
        if (v.$ne === null) {
          if (docVal === null || docVal === undefined) return false;
        } else if (String(docVal) === String(v.$ne)) {
          return false;
        }
      }
      if ("$exists" in v && (docVal !== undefined && docVal !== null) !== Boolean(v.$exists)) return false;
      if ("$type" in v && v.$type === "string" && typeof docVal !== "string") return false;
      if ("$gte" in v && !(new Date(docVal) >= new Date(v.$gte))) return false;
      if ("$lt" in v && !(new Date(docVal) < new Date(v.$lt))) return false;
    } else if (v instanceof RegExp) {
      if (typeof docVal !== "string" || !v.test(docVal)) return false;
    } else if (String(docVal) !== String(v)) {
      return false;
    }
  }
  return true;
};

const run = async () => {
  console.log("\n=== MM Employee-Wise New Leads Summary & Details API Suite ===\n");
  let passed = 0;
  let failed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      passed++;
      console.log(`  PASS: ${name}`);
    } catch (err: any) {
      failed++;
      console.error(`  FAIL: ${name}\n    ${err?.stack || err}`);
    }
  };

  const mmId = new Types.ObjectId();
  const adminId = new Types.ObjectId();
  const mgrId = new Types.ObjectId();
  const tlId = new Types.ObjectId();
  const salesAId = new Types.ObjectId();
  const salesBId = new Types.ObjectId();
  const salesZeroId = new Types.ObjectId();

  const usersStore: any[] = [
    { _id: mmId, name: "Priya MM", email: "mm@nl.test", role: "MARKETING_MANAGER", isActive: true },
    { _id: adminId, name: "Admin User", email: "admin@nl.test", role: "ADMIN", isActive: true },
    { _id: mgrId, name: "Arun Manager", email: "mgr@nl.test", role: "MANAGER", isActive: true },
    { _id: tlId, name: "Monu TL", email: "tl@nl.test", role: "TEAM_LEADER", managerId: mgrId, isActive: true },
    { _id: salesAId, name: "Rahul Sales", email: "rahul@nl.test", role: "SALES", managerId: tlId, isActive: true },
    { _id: salesBId, name: "Sneha Sales", email: "sneha@nl.test", role: "SALES", managerId: mgrId, isActive: true },
    { _id: salesZeroId, name: "Zero Agent", email: "zero@nl.test", role: "SALES", managerId: mgrId, isActive: true },
  ];

  // Use timestamps inside the current month so default period="month" includes them
  const now = new Date();
  const t1 = new Date(now.getTime() - 10 * 60 * 1000); // newest
  const t2 = new Date(now.getTime() - 20 * 60 * 1000);
  const t3 = new Date(now.getTime() - 30 * 60 * 1000); // oldest

  const nlA1 = new Types.ObjectId();
  const nlA2 = new Types.ObjectId(); // has untouched initial task -> MUST remain New!
  const nlB1 = new Types.ObjectId();
  const nlUnassigned = new Types.ObjectId();
  const contactedNoAnswer = new Types.ObjectId();
  const contactedSwitchedOff = new Types.ObjectId();
  const contactedManualTask = new Types.ObjectId();
  const rawAuto = new Types.ObjectId();

  const enquiriesStore: any[] = [
    {
      _id: nlA1, enquiryId: "NW-A01", name: "Rahul Lead Newest",
      mobile: "9811111111", email: "a1@private.test", source: "Website",
      assignedTo: salesAId, assignedAt: t3, status: "ACTIVE", isActive: true,
      currentStage: "FOLLOW_UP", leadOrigin: "MANUAL",
      createdAt: t1, updatedAt: t3, nextFollowUpDate: new Date(now.getTime() + 86400000),
    },
    {
      _id: nlA2, enquiryId: "NW-A02", name: "Rahul Lead Untouched Init",
      mobile: "9811111112", email: "a2@private.test", source: "Referral",
      assignedTo: salesAId, status: "ACTIVE", isActive: true,
      currentStage: "FOLLOW_UP", leadOrigin: "MANUAL",
      createdAt: t2, updatedAt: now,
    },
    {
      _id: nlB1, enquiryId: "NW-B01", name: "Sneha Lead",
      mobile: "9811111113", email: "b1@private.test", source: "Direct",
      assignedTo: salesBId, status: "ACTIVE", isActive: true,
      currentStage: "FOLLOW_UP", leadOrigin: "MANUAL",
      createdAt: t3, updatedAt: now,
    },
    {
      _id: nlUnassigned, enquiryId: "NW-U01", name: "Unassigned Manual Lead",
      mobile: "9811111114", email: "u1@private.test", source: "Walk-in",
      assignedTo: null, status: "ACTIVE", isActive: true,
      currentStage: "FOLLOW_UP", leadOrigin: "MANUAL",
      createdAt: t2, updatedAt: t2,
    },
    // Excluded: NO_ANSWER activity (even reassigned to salesZeroId!)
    {
      _id: contactedNoAnswer, enquiryId: "NW-C01", name: "Contacted No Answer",
      mobile: "9811111115", email: "c1@private.test", source: "Direct",
      assignedTo: salesZeroId, status: "ACTIVE", isActive: true,
      currentStage: "FOLLOW_UP", leadOrigin: "MANUAL", createdAt: t1,
    },
    // Excluded: SWITCHED_OFF activity
    {
      _id: contactedSwitchedOff, enquiryId: "NW-C02", name: "Contacted Switched Off",
      mobile: "9811111116", email: "c2@private.test", source: "Direct",
      assignedTo: salesBId, status: "ACTIVE", isActive: true,
      currentStage: "FOLLOW_UP", leadOrigin: "MANUAL", createdAt: t1,
    },
    // Excluded: manually scheduled non-initial task (no summary field, no activity!)
    {
      _id: contactedManualTask, enquiryId: "NW-C03", name: "Manual Scheduled Task Lead",
      mobile: "9811111117", email: "c3@private.test", source: "Direct",
      assignedTo: salesZeroId, status: "ACTIVE", isActive: true,
      currentStage: "FOLLOW_UP", leadOrigin: "MANUAL", createdAt: t1,
    },
    // Excluded: unconfirmed automation contact
    {
      _id: rawAuto, enquiryId: "NW-AUTO", name: "Raw SerpApi",
      mobile: "9899999999", email: "auto@private.test", source: "SerpApi",
      assignedTo: null, status: "ACTIVE", isActive: true,
      currentStage: "FOLLOW_UP", leadOrigin: "AUTOMATION", unassignedReason: "AUTOMATION_POOL",
      automationMetadata: { provider: "serpapi", prospectId: "raw-1" }, createdAt: t1,
    },
  ];

  const tasksStore: any[] = [
    // Untouched initial task -> MUST NOT disqualify nlA2!
    { _id: new Types.ObjectId(), enquiryId: nlA2, assignedTo: salesAId, purpose: "CALL", status: "PENDING", isInitialTask: true, followUpDate: now },
    // Manually scheduled non-initial task -> MUST disqualify contactedManualTask!
    { _id: new Types.ObjectId(), enquiryId: contactedManualTask, assignedTo: salesZeroId, purpose: "CALL", status: "PENDING", isInitialTask: false, followUpDate: now },
  ];

  const activitiesStore: any[] = [
    { _id: new Types.ObjectId(), enquiryId: contactedNoAnswer, performedBy: salesAId, actorRole: "SALES", isSystem: false, type: "CALL_ATTEMPT", outcome: "NO_ANSWER", createdAt: t2 },
    { _id: new Types.ObjectId(), enquiryId: contactedSwitchedOff, performedBy: salesBId, actorRole: "SALES", isSystem: false, type: "CALL_ATTEMPT", outcome: "SWITCHED_OFF", createdAt: t2 },
  ];

  const orig = {
    UserFind: User.find,
    UserFindById: User.findById,
    UserFindOne: User.findOne,
    EnqFind: Enquiry.find,
    TaskFind: FollowUpTask.find,
    ActFind: EnquiryActivity.find,
    ActMock: (EnquiryActivity as any)._isMocked,
    TaskMock: (FollowUpTask as any)._isMocked,
  };

  (EnquiryActivity as any)._isMocked = true;
  (FollowUpTask as any)._isMocked = true;
  User.find = ((f: any) => makeQuery(usersStore.filter((u) => matchSimple(u, f)))) as any;
  User.findById = ((id: any) => makeQuery(usersStore.find((u) => String(u._id) === String(id)) || null)) as any;
  User.findOne = ((f: any) => makeQuery(usersStore.find((u) => matchSimple(u, f)) || null)) as any;
  Enquiry.find = ((f: any) => makeQuery(enquiriesStore.filter((e) => matchSimple(e, f)))) as any;
  FollowUpTask.find = ((f: any) => makeQuery(tasksStore.filter((t) => matchSimple(t, f)))) as any;
  EnquiryActivity.find = ((f: any) => makeQuery(activitiesStore.filter((a) => matchSimple(a, f)))) as any;
  invalidateUserDirectoryCache();

  const mmToken = authService.generateToken({ id: mmId.toString(), email: "mm@nl.test", role: "MARKETING_MANAGER", name: "Priya MM" } as any);
  const adminToken = authService.generateToken({ id: adminId.toString(), email: "admin@nl.test", role: "ADMIN", name: "Admin User" } as any);
  const salesToken = authService.generateToken({ id: salesAId.toString(), email: "rahul@nl.test", role: "SALES", name: "Rahul Sales" } as any);

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;

  const reqJson = (path: string, token: string): Promise<{ status: number; body: any }> =>
    new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, path, method: "GET", headers: { Authorization: `Bearer ${token}` } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode || 0, body: raw ? JSON.parse(raw) : {} });
        });
      });
      req.on("error", reject);
      req.end();
    });

  try {
    await test("01. RBAC: summary endpoint allows MARKETING_MANAGER and blocks ADMIN/SALES with 403", async () => {
      assert.equal((await reqJson("/api/v1/marketing-manager/dashboard/new-leads/summary?period=month", adminToken)).status, 403);
      assert.equal((await reqJson("/api/v1/marketing-manager/dashboard/new-leads/summary?period=month", salesToken)).status, 403);
      assert.equal((await reqJson("/api/v1/marketing-manager/dashboard/new-leads/summary?period=month", mmToken)).status, 200);
    });

    await test("02. Summary includes zero counts for eligible employees and reconciles 100% with sections & details API", async () => {
      const sumRes = await reqJson("/api/v1/marketing-manager/dashboard/new-leads/summary?period=month", mmToken);
      const secRes = await reqJson("/api/v1/marketing-manager/dashboard/sections?period=month", mmToken);
      const allRes = await reqJson("/api/v1/marketing-manager/dashboard/new-leads?period=month&limit=50", mmToken);

      assert.equal(sumRes.status, 200);
      const summary = sumRes.body.data;
      assert.equal(summary.total, 4); // nlA1, nlA2, nlB1, nlUnassigned
      assert.equal(secRes.body.data.newLeadsTotal, 4);
      assert.equal(allRes.body.data.total, 4);
      assert.equal(summary.rows.reduce((s: number, r: any) => s + r.newLeadsCount, 0), summary.total);

      const byEmp = new Map<string, any>(summary.rows.map((r: any) => [r.employeeId, r]));
      assert.equal(byEmp.get(salesAId.toString()).newLeadsCount, 2);
      assert.equal(byEmp.get(salesBId.toString()).newLeadsCount, 1);
      assert.equal(byEmp.get(salesZeroId.toString()).newLeadsCount, 0); // ZERO count row present!
      assert.equal(byEmp.get("UNASSIGNED").newLeadsCount, 1);

      // Each employee's summary count matches the dedicated details endpoint total
      for (const row of summary.rows) {
        const empRes = await reqJson(
          `/api/v1/marketing-manager/dashboard/new-leads?period=month&employeeId=${encodeURIComponent(row.employeeId)}&limit=50`,
          mmToken,
        );
        assert.equal(empRes.status, 200);
        assert.equal(empRes.body.data.total, row.newLeadsCount, `Count mismatch for ${row.employeeName}`);
        assert.equal(empRes.body.data.employeeName, row.employeeName);
      }
    });

    await test("03. Details API returns masked contacts, original createdAt sorted newest first, and NO follow-up columns", async () => {
      const res = await reqJson(`/api/v1/marketing-manager/dashboard/new-leads?period=month&employeeId=${salesAId}&limit=10`, mmToken);
      assert.equal(res.status, 200);
      const rows = res.body.data.rows;
      assert.equal(rows.length, 2);
      assert.equal(rows[0].leadId, "NW-A01");
      assert.equal(rows[1].leadId, "NW-A02");
      assert.equal(rows[0].createdAt, t1.toISOString()); // MUST match original createdAt, NOT updatedAt/assignedAt!
      assert.equal(rows[1].createdAt, t2.toISOString());

      for (const r of rows) {
        assert.equal(r.mobile, "**********");
        assert.equal(r.email, "****");
        assert.equal("nextFollowUpDateTime" in r, false);
        assert.equal("lastFollowUpOutcome" in r, false);
        assert.equal("lastFollowUpOutcomeLabel" in r, false);
        assert.equal("currentStage" in r, false);
        assert.equal("currentStageLabel" in r, false);
      }

      // Excludes contacted, reassigned, manual-task, and raw automation leads
      const allIds = (await reqJson("/api/v1/marketing-manager/dashboard/new-leads?period=month&limit=50", mmToken)).body.data.rows.map((r: any) => r.leadId);
      assert.ok(!allIds.includes("NW-C01"));
      assert.ok(!allIds.includes("NW-C02"));
      assert.ok(!allIds.includes("NW-C03"));
      assert.ok(!allIds.includes("NW-AUTO"));
    });
  } finally {
    server.close();
    User.find = orig.UserFind;
    User.findById = orig.UserFindById;
    User.findOne = orig.UserFindOne;
    Enquiry.find = orig.EnqFind;
    FollowUpTask.find = orig.TaskFind;
    EnquiryActivity.find = orig.ActFind;
    (EnquiryActivity as any)._isMocked = orig.ActMock;
    (FollowUpTask as any)._isMocked = orig.TaskMock;
    invalidateUserDirectoryCache();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
};

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
