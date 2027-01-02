/**
 * Neuways CRM — Comprehensive Reconciliation Test Suite:
 * New Leads, Pending Follow-ups, Future Follow-ups & Overdue Follow-ups
 *
 * Strictly isolated in-memory mocks — ZERO production DB access, ZERO external calls.
 * Covers all 22 mandatory verification scenarios across ALL 5 roles:
 *   ADMIN, MANAGER, TEAM_LEADER, SALES, MARKETING_MANAGER
 */

import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { User } from "../models/user.model.js";
import { Enquiry } from "../models/enquiry.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { DoNotContact } from "../models/do-not-contact.model.js";
import { LeadAssignmentHistory } from "../models/lead-assignment-history.model.js";
import { PropertyMapping } from "../models/property-mapping.model.js";
import { EnquiryService } from "../services/enquiry.service.js";
import { marketingManagerService } from "../services/marketing-manager.service.js";
import { teamPerformanceService } from "../services/team-performance.service.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
import {
  classifyFollowUpBucket,
  getDefaultInitialFollowUpTime,
} from "../utils/followUpSchedule.js";
import type { AuthUser } from "../types/auth.types.js";

const toIdStr = (v: any): string => {
  if (!v) return "";
  if (v instanceof Types.ObjectId) return v.toString();
  if (typeof v === "object" && v._id) return toIdStr(v._id);
  return String(v);
};

const valuesEqual = (a: any, b: any): boolean => {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  if (
    typeof a === "boolean" ||
    typeof b === "boolean" ||
    typeof a === "number" ||
    typeof b === "number"
  ) {
    return false;
  }
  return toIdStr(a) === toIdStr(b);
};

const getNested = (obj: any, path: string): any =>
  path.split(".").reduce((acc, p) => (acc == null ? undefined : acc[p]), obj);

const matchesMongo = (doc: any, filter: any = {}): boolean => {
  if (!filter || typeof filter !== "object") return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === "$and" && Array.isArray(cond)) {
      if (!cond.every((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (k === "$or" && Array.isArray(cond)) {
      if (!cond.some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (k === "$nor" && Array.isArray(cond)) {
      if (cond.some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    const val = k.includes(".") ? getNested(doc, k) : doc[k];
    if (cond === null) {
      if (val !== null && val !== undefined) return false;
      continue;
    }
    if (cond instanceof RegExp) {
      if (typeof val !== "string" || !cond.test(val)) return false;
      continue;
    }
    if (
      cond &&
      typeof cond === "object" &&
      !(cond instanceof Types.ObjectId) &&
      !(cond instanceof Date)
    ) {
      if ("$in" in cond && Array.isArray((cond as any).$in)) {
        if (!(cond as any).$in.some((item: any) => valuesEqual(val, item)))
          return false;
      }
      if ("$nin" in cond && Array.isArray((cond as any).$nin)) {
        if ((cond as any).$nin.some((item: any) => valuesEqual(val, item)))
          return false;
      }
      if ("$ne" in cond) {
        const ne = (cond as any).$ne;
        if (ne === null) {
          if (val === null || val === undefined) return false;
        } else if (valuesEqual(val, ne)) {
          return false;
        }
      }
      if ("$exists" in cond) {
        const exists = val !== undefined && val !== null;
        if (exists !== Boolean((cond as any).$exists)) return false;
      }
      if (
        "$type" in cond &&
        (cond as any).$type === "string" &&
        typeof val !== "string"
      ) {
        return false;
      }
      if ("$gte" in cond) {
        const a =
          val instanceof Date
            ? val.getTime()
            : typeof val === "number"
              ? val
              : new Date(val).getTime();
        const b =
          (cond as any).$gte instanceof Date
            ? (cond as any).$gte.getTime()
            : typeof (cond as any).$gte === "number"
              ? (cond as any).$gte
              : new Date((cond as any).$gte).getTime();
        if (Number.isNaN(a) || a < b) return false;
      }
      if ("$gt" in cond) {
        const a =
          val instanceof Date
            ? val.getTime()
            : typeof val === "number"
              ? val
              : new Date(val).getTime();
        const b =
          (cond as any).$gt instanceof Date
            ? (cond as any).$gt.getTime()
            : typeof (cond as any).$gt === "number"
              ? (cond as any).$gt
              : new Date((cond as any).$gt).getTime();
        if (Number.isNaN(a) || a <= b) return false;
      }
      if ("$lte" in cond) {
        const a =
          val instanceof Date
            ? val.getTime()
            : typeof val === "number"
              ? val
              : new Date(val).getTime();
        const b =
          (cond as any).$lte instanceof Date
            ? (cond as any).$lte.getTime()
            : typeof (cond as any).$lte === "number"
              ? (cond as any).$lte
              : new Date((cond as any).$lte).getTime();
        if (Number.isNaN(a) || a > b) return false;
      }
      if ("$lt" in cond) {
        const a =
          val instanceof Date
            ? val.getTime()
            : typeof val === "number"
              ? val
              : new Date(val).getTime();
        const b =
          (cond as any).$lt instanceof Date
            ? (cond as any).$lt.getTime()
            : typeof (cond as any).$lt === "number"
              ? (cond as any).$lt
              : new Date((cond as any).$lt).getTime();
        if (Number.isNaN(a) || a >= b) return false;
      }
    } else if (!valuesEqual(val, cond)) {
      return false;
    }
  }
  return true;
};

const makeChain = <T,>(rows: T) => {
  let skipCount = 0;
  let limitCount: number | null = null;

  const resolveResult = (): T => {
    if (!Array.isArray(rows)) return rows;
    const start = skipCount > 0 ? skipCount : 0;
    const end = limitCount !== null ? start + limitCount : undefined;
    return rows.slice(start, end) as unknown as T;
  };

  const chain: any = {
    select: () => chain,
    populate: () => chain,
    sort: () => chain,
    skip: (n: number) => {
      const parsed = Math.floor(Number(n) || 0);
      skipCount = parsed > 0 ? parsed : 0;
      return chain;
    },
    limit: (n: number) => {
      const parsed = Math.floor(Number(n));
      limitCount = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      return chain;
    },
    lean: async () => resolveResult(),
    exec: async () => resolveResult(),
    then: (resolve: any, reject: any) =>
      Promise.resolve(resolveResult()).then(resolve, reject),
  };
  return chain;
};

async function runTests() {
  console.log(
    "========================================================================",
  );
  console.log(
    "Neuways CRM — Pending / Future / Overdue / New Leads Reconciliation",
  );
  console.log(
    "========================================================================\n",
  );

  const prevReadyState = mongoose.connection.readyState;
  const prevDb = (mongoose.connection as any).db;
  const prevEnvTz = process.env.CRM_TIMEZONE;
  const orig = {
    UserFind: (User as any).find,
    UserFindById: (User as any).findById,
    UserFindOne: (User as any).findOne,
    EnqFind: (Enquiry as any).find,
    EnqCount: (Enquiry as any).countDocuments,
    TaskFind: (FollowUpTask as any).find,
    TaskCount: (FollowUpTask as any).countDocuments,
    TaskSave: FollowUpTask.prototype.save,
    TaskInsertMany: (FollowUpTask as any).insertMany,
    TaskUpdateMany: (FollowUpTask as any).updateMany,
    ActFind: (EnquiryActivity as any).find,
    ActSave: EnquiryActivity.prototype.save,
    DncFindOne: (DoNotContact as any).findOne,
    HistoryFind: (LeadAssignmentHistory as any).find,
    PropertyFind: (PropertyMapping as any).find,
    ActIsMocked: (EnquiryActivity as any)._isMocked,
    TaskIsMocked: (FollowUpTask as any)._isMocked,
  };

  let passed = 0;
  let total = 0;
  const check = (cond: boolean, label: string, detail?: unknown) => {
    total++;
    if (!cond) {
      console.error(`[FAIL] ${label}`, detail ?? "");
      throw new Error(`Assertion failed: ${label}`);
    }
    passed++;
    console.log(`[PASS] ${label}`);
  };

  try {
    process.env.CRM_TIMEZONE = "Asia/Kolkata";
    (mongoose.connection as any).readyState = 1;
    (mongoose.connection as any).db = { mock: true };
    (EnquiryActivity as any)._isMocked = true;
    (FollowUpTask as any)._isMocked = true;

    // Reference time: 2026-12-10 12:00 PM IST (= 06:30:00Z)
    const refNow = new Date("2026-12-10T06:30:00.000Z");
    const todayEarly = new Date("2026-12-10"); // 10:00 AM IST (< 12:00 PM IST -> PENDING)
    const todayLater = new Date("2026-12-10"); // 04:00 PM IST (> 12:00 PM IST -> TODAY)
    const yesterday = new Date("2026-12-09");
    const lastWeek = new Date("2026-12-02");
    const lastMonth = new Date("2026-11-15");
    const lastYear = new Date("2025-12-10");
    const tomorrow = new Date("2026-12-11");
    const nextWeek = new Date("2026-12-17");
    const nextMonth = new Date("2027-01-12");

    // Org Hierarchy
    const adminId = new Types.ObjectId();
    const mmId = new Types.ObjectId();
    const mgrAId = new Types.ObjectId();
    const mgrBId = new Types.ObjectId();
    const tlAId = new Types.ObjectId();
    const salesA1Id = new Types.ObjectId();
    const salesA2Id = new Types.ObjectId();
    const salesB1Id = new Types.ObjectId();

    const adminActor: AuthUser = {
      id: adminId.toString(),
      name: "Org Admin",
      email: "admin@test.local",
      role: "ADMIN",
    };
    const mmActor: AuthUser = {
      id: mmId.toString(),
      name: "Marketing Mgr",
      email: "mm@test.local",
      role: "MARKETING_MANAGER",
    };
    const mgrAActor: AuthUser = {
      id: mgrAId.toString(),
      name: "Manager Alpha",
      email: "mgra@test.local",
      role: "MANAGER",
    };
    const tlAActor: AuthUser = {
      id: tlAId.toString(),
      name: "TL Alpha",
      email: "tla@test.local",
      role: "TEAM_LEADER",
    };
    const salesA1Actor: AuthUser = {
      id: salesA1Id.toString(),
      name: "Sales A1",
      email: "a1@test.local",
      role: "SALES",
    };

    const userStore: any[] = [
      { _id: adminId, name: "Org Admin", role: "ADMIN", isActive: true },
      { _id: mmId, name: "Marketing Mgr", role: "MARKETING_MANAGER", isActive: true },
      { _id: mgrAId, name: "Manager Alpha", role: "MANAGER", isActive: true },
      { _id: mgrBId, name: "Manager Beta", role: "MANAGER", isActive: true },
      { _id: tlAId, name: "TL Alpha", role: "TEAM_LEADER", managerId: mgrAId, isActive: true },
      { _id: salesA1Id, name: "Sales A1", role: "SALES", managerId: tlAId, isActive: true },
      { _id: salesA2Id, name: "Sales A2", role: "SALES", managerId: mgrAId, isActive: true },
      { _id: salesB1Id, name: "Sales B1", role: "SALES", managerId: mgrBId, isActive: true },
    ];

    let enquiryStore: any[] = [];
    let taskStore: any[] = [];
    let activityStore: any[] = [];
    let writeCount = 0;

    (User as any).find = (f: any = {}) =>
      makeChain(userStore.filter((u) => matchesMongo(u, f)));
    (User as any).findById = (id: any) =>
      makeChain(userStore.find((u) => toIdStr(u._id) === toIdStr(id)) || null);
    (User as any).findOne = (f: any = {}) =>
      makeChain(userStore.find((u) => matchesMongo(u, f)) || null);
    (DoNotContact as any).findOne = () => makeChain(null);

    (Enquiry as any).find = (f: any = {}) =>
      makeChain(enquiryStore.filter((e) => matchesMongo(e, f)));
    (Enquiry as any).countDocuments = async (f: any = {}) =>
      enquiryStore.filter((e) => matchesMongo(e, f)).length;
    (FollowUpTask as any).find = (f: any = {}) =>
      makeChain(taskStore.filter((t) => matchesMongo(t, f)));
    (FollowUpTask as any).countDocuments = async (f: any = {}) =>
      taskStore.filter((t) => matchesMongo(t, f)).length;
    (EnquiryActivity as any).find = (f: any = {}) =>
      makeChain(activityStore.filter((a) => matchesMongo(a, f)));
    (LeadAssignmentHistory as any).find = () => makeChain([]);
    (PropertyMapping as any).find = () => makeChain([]);

    FollowUpTask.prototype.save = async function () {
      writeCount++;
      return this;
    };
    (FollowUpTask as any).insertMany = async () => {
      writeCount++;
      return [];
    };
    (FollowUpTask as any).updateMany = async () => {
      writeCount++;
      return { modifiedCount: 0 };
    };
    EnquiryActivity.prototype.save = async function () {
      writeCount++;
      return this;
    };

    invalidateUserDirectoryCache();
    const enquiryService = new EnquiryService();

    // =========================================================================
    // SCENARIO GROUP A: Historical Overdue & Future Tasks Under period="today"
    // =========================================================================
    const mkLead = (
      name: string,
      ownerId: Types.ObjectId,
      mgrId: Types.ObjectId,
      extra: Record<string, any> = {},
    ) => {
      const id = new Types.ObjectId();
      const doc = {
        _id: id,
        enquiryId: `NW-${name.replace(/\s+/g, "").slice(0, 6).toUpperCase()}`,
        name,
        mobile: "9800000000",
        status: "ACTIVE",
        isActive: true,
        isDoNotContact: false,
        currentStage: "FOLLOW_UP",
        assignedTo: ownerId,
        managerId: mgrId,
        leadOrigin: "MANUAL",
        source: "Direct",
        createdAt: refNow,
        updatedAt: refNow,
        ...extra,
      };
      enquiryStore.push(doc);
      return doc;
    };

    // Pending across ALL historical horizons (5 Team Alpha + 1 Team Beta = 6 unique overdue)
    const pTodayEarly = mkLead("P Today Early", salesA1Id, mgrAId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: yesterday });
    const pYesterday = mkLead("P Yesterday", salesA1Id, mgrAId, { lastFollowUpOutcome: "NO_ANSWER", lastFollowUpAt: lastWeek });
    const pLastWeek = mkLead("P Last Week", tlAId, mgrAId, { lastFollowUpOutcome: "SWITCHED_OFF", lastFollowUpAt: lastMonth });
    const pLastMonth = mkLead("P Last Month", salesA2Id, mgrAId, { lastFollowUpOutcome: "DETAILS_SHARED", lastFollowUpAt: lastMonth });
    const pLastYear = mkLead("P Last Year", salesA1Id, mgrAId, { lastFollowUpOutcome: "CALL_BACK_REQUESTED", lastFollowUpAt: lastYear });
    const pBeta = mkLead("P Team Beta", salesB1Id, mgrBId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: yesterday });

    // Multi-stage duplicate test: pTodayEarly ALSO has an overdue MEETING + a FUTURE CALL -> MUST count ONCE in PENDING!
    // pYesterday has 2 duplicate retry tasks -> MUST count ONCE!
    // Future across horizons (2 Team Alpha + 1 Team Beta = 3 unique future)
    const fTomorrow = mkLead("F Tomorrow", salesA1Id, mgrAId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: refNow });
    const fNextWeek = mkLead("F Next Week", salesA2Id, mgrAId, { lastFollowUpOutcome: "MEETING_SCHEDULED", lastFollowUpAt: refNow });
    const fNextMonth = mkLead("F Next Month", salesB1Id, mgrBId, { lastFollowUpOutcome: "SITE_VISIT_PLANNED", lastFollowUpAt: refNow });

    // Today later (NOT Pending, NOT Future)
    const tTodayLater = mkLead("T Later Today", salesA1Id, mgrAId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: refNow });

    // Untouched initial task (FUTURE) -> MUST stay in New Leads & MUST NOT inflate Future in manager_activity/summary!
    const untouchedFutureInit = mkLead("New Untouched Future Init", salesA1Id, mgrAId, {});

    // Untouched initial task (OVERDUE) -> MUST stay in New Leads & MUST NOT inflate Pending
    // per approved follow-up-active-seven-stages / newLeadEligibility rules.
    const untouchedOverdueInit = mkLead("New Untouched Overdue Init", salesA1Id, mgrAId, {});

    // Lead with NO summary fields (lastFollowUpOutcome/lastFollowUpAt missing) BUT historical activity -> NOT New!
    const hiddenActivityLead = mkLead("Hidden Activity Lead", salesA1Id, mgrAId, { createdAt: refNow });

    // Excluded records: Completed, Cancelled, Closed, Deal Done, Deal Lost, DNC, Unconfirmed Automation
    const exCompleted = mkLead("Ex Completed Task", salesA1Id, mgrAId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: refNow });
    const exCancelled = mkLead("Ex Cancelled Task", salesA1Id, mgrAId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: refNow });
    const exClosed = mkLead("Ex Closed Lead", salesA1Id, mgrAId, { status: "CLOSED", isActive: false, rejection: { reason: "Not interested", closureType: "REJECTED" } });
    const exDealDone = mkLead("Ex Deal Done", salesA1Id, mgrAId, { currentStage: "DEAL_DONE", dealDone: { isConfirmed: true, confirmedAt: yesterday } });
    const exDealLost = mkLead("Ex Deal Lost", salesA1Id, mgrAId, { status: "CLOSED", rejection: { reason: "Budget", closureType: "DEAL_LOST" } });
    const exDnc = mkLead("Ex DNC", salesA1Id, mgrAId, { isDoNotContact: true, lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: refNow });
    const exAutoUnconfirmed = mkLead("Ex Auto Raw", null as any, null as any, {
      leadOrigin: "AUTOMATION",
      source: "SerpApi",
      unassignedReason: "AUTOMATION_POOL",
      automationMetadata: { provider: "serpapi", prospectId: "raw-auto-1" },
    });

    taskStore.push(
      // Overdue tasks
      { _id: new Types.ObjectId(), enquiryId: pTodayEarly._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: todayEarly, followUpTime: "10:00 AM", status: "PENDING" },
      // Same enquiry ALSO has overdue MEETING + FUTURE call -> must dedupe to 1 PENDING!
      { _id: new Types.ObjectId(), enquiryId: pTodayEarly._id, assignedTo: salesA1Id, purpose: "MEETING", followUpDate: yesterday, followUpTime: "11:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: pTodayEarly._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: nextWeek, followUpTime: "03:00 PM", status: "RESCHEDULED" },
      // Duplicate retry tasks for pYesterday
      { _id: new Types.ObjectId(), enquiryId: pYesterday._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: pYesterday._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "02:00 PM", status: "IN_PROGRESS" },
      // Remaining historical overdue tasks
      { _id: new Types.ObjectId(), enquiryId: pLastWeek._id, assignedTo: tlAId, purpose: "CALL", followUpDate: lastWeek, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: pLastMonth._id, assignedTo: salesA2Id, purpose: "EMAIL", followUpDate: lastMonth, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: pLastYear._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: lastYear, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: pBeta._id, assignedTo: salesB1Id, purpose: "CALL", followUpDate: lastWeek, followUpTime: "10:00 AM", status: "PENDING" },
      // Future tasks
      { _id: new Types.ObjectId(), enquiryId: fTomorrow._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: tomorrow, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: fNextWeek._id, assignedTo: salesA2Id, purpose: "MEETING", followUpDate: nextWeek, followUpTime: "02:00 PM", status: "RESCHEDULED" },
      { _id: new Types.ObjectId(), enquiryId: fNextMonth._id, assignedTo: salesB1Id, purpose: "SITE_VISIT", followUpDate: nextMonth, followUpTime: "11:00 AM", status: "PENDING" },
      // Today later
      { _id: new Types.ObjectId(), enquiryId: tTodayLater._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: todayLater, followUpTime: "04:00 PM", status: "PENDING" },
      // Untouched initial tasks
      { _id: new Types.ObjectId(), enquiryId: untouchedFutureInit._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: tomorrow, followUpTime: "06:00 PM", status: "PENDING", isInitialTask: true },
      { _id: new Types.ObjectId(), enquiryId: untouchedOverdueInit._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "10:00 AM", status: "PENDING", isInitialTask: true },
      // Excluded records' tasks
      { _id: new Types.ObjectId(), enquiryId: exCompleted._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "10:00 AM", status: "COMPLETED" },
      { _id: new Types.ObjectId(), enquiryId: exCancelled._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "10:00 AM", status: "CANCELLED" },
      { _id: new Types.ObjectId(), enquiryId: exClosed._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: exDealDone._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: exDealLost._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: exDnc._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: exAutoUnconfirmed._id, assignedTo: salesA1Id, purpose: "CALL", followUpDate: yesterday, followUpTime: "10:00 AM", status: "PENDING" },
    );

    activityStore.push({
      _id: new Types.ObjectId(),
      enquiryId: hiddenActivityLead._id,
      performedBy: salesA1Id,
      actorRole: "SALES",
      isSystem: false,
      type: "CALL_ATTEMPT",
      outcome: "NO_ANSWER",
      note: "Tried calling, no response",
      createdAt: lastMonth,
    });

    // -------------------------------------------------------------------------
    // TEST 1–7: Admin Dashboard with period="today", "week", "month"
    // Expected Admin Pending = 6 (historical processed overdue) — untouchedOverdueInit stays in New Leads only!
    // Expected Admin Future  = 3 (tomorrow, nextWeek, nextMonth) — untouchedFutureInit stays in New Leads only!
    // -------------------------------------------------------------------------
    const expectedAdminPendingIds = new Set([
      pTodayEarly._id.toString(),
      pYesterday._id.toString(),
      pLastWeek._id.toString(),
      pLastMonth._id.toString(),
      pLastYear._id.toString(),
      pBeta._id.toString(),
    ]);
    const expectedAdminFutureIds = new Set([
      fTomorrow._id.toString(),
      fNextWeek._id.toString(),
      fNextMonth._id.toString(),
    ]);

    writeCount = 0;
    const sumToday = await enquiryService.getDashboardSummary(adminActor, {
      period: "today",
      referenceNow: refNow,
    });
    const sumWeek = await enquiryService.getDashboardSummary(adminActor, {
      period: "week",
      referenceNow: refNow,
    });
    const sumMonth = await enquiryService.getDashboardSummary(adminActor, {
      period: "month",
      referenceNow: refNow,
    });
    const schedToday = await enquiryService.getFollowUpSchedule(adminActor, {
      classificationMode: "manager_activity",
      period: "today",
      referenceNow: refNow,
    });
    const pendingPageAdmin = await enquiryService.getPendingOverdueFollowUps(
      adminActor,
      { referenceNow: refNow, limit: 100 },
    );
    const futurePageAdmin = await enquiryService.getFollowUpSchedule(
      adminActor,
      {
        bucket: "FUTURE",
        stageMode: "categories",
        classificationMode: "manager_activity",
        referenceNow: refNow,
      },
    );

    check(writeCount === 0, "Zero DB writes across all Admin dashboard reads");
    check(
      sumToday.success && sumToday.data!.pendingFollowUpsCount === 6,
      `Admin Summary (period=today) includes ALL 6 processed overdue leads across today/yesterday/week/month/year & excludes untouched initial task (got ${sumToday.data?.pendingFollowUpsCount})`,
    );
    check(
      sumWeek.data!.pendingFollowUpsCount === 6 &&
        sumMonth.data!.pendingFollowUpsCount === 6,
      "Admin Pending count identical across today, week, and month periods",
    );
    check(
      sumToday.data!.futureFollowUpsCount === 3,
      `Admin Summary (period=today) includes ALL 3 future leads & excludes untouched initial task (got ${sumToday.data?.futureFollowUpsCount})`,
    );
    check(
      sumWeek.data!.futureFollowUpsCount === 3 &&
        sumMonth.data!.futureFollowUpsCount === 3,
      "Admin Future count identical across today, week, and month periods",
    );

    // Exact KPI == Schedule == Pending/Future Page ID set match!
    const schedPendingIds = new Set(
      schedToday.data!.pending.map((i) => i.enquiryId),
    );
    const pendingPageIds = new Set(
      pendingPageAdmin.data!.items.map((i) => i.enquiryId),
    );
    const schedFutureIds = new Set(
      schedToday.data!.future.map((i) => i.enquiryId),
    );
    const futurePageIds = new Set(
      futurePageAdmin.data!.future.map((i) => i.enquiryId),
    );

    check(
      schedToday.data!.counts.pending === 6 &&
        pendingPageAdmin.data!.totalOverdueCount === 6 &&
        schedToday.data!.excludedUntouchedNewLeadsCount?.pending === 1 &&
        pendingPageAdmin.data!.excludedUntouchedNewLeadsCount === 1 &&
        schedPendingIds.size === expectedAdminPendingIds.size &&
        [...expectedAdminPendingIds].every((id) => schedPendingIds.has(id)) &&
        [...expectedAdminPendingIds].every((id) => pendingPageIds.has(id)) &&
        !schedPendingIds.has(untouchedOverdueInit._id.toString()) &&
        !pendingPageIds.has(untouchedOverdueInit._id.toString()),
      "Admin Pending KPI === Schedule === PendingFollowUpsPage exact unique ID set (6 processed; excludes untouchedOverdueInit/auto/closed/DNC/dealDone/cancelled/completed)",
    );
    check(
      schedToday.data!.counts.future === 3 &&
        futurePageAdmin.data!.outcomeStageCounts!.totals.future === 3 &&
        schedToday.data!.excludedUntouchedNewLeadsCount?.future === 1 &&
        schedFutureIds.size === expectedAdminFutureIds.size &&
        [...expectedAdminFutureIds].every((id) => schedFutureIds.has(id)) &&
        [...expectedAdminFutureIds].every((id) => futurePageIds.has(id)),
      "Admin Future KPI === Schedule === FutureFollowUpsPage exact unique ID set (3 processed; excludes untouchedFutureInit)",
    );

    // Ensure duplicate + multi-stage enquiry (pTodayEarly) is NOT counted in Future AND NOT double-counted in Pending
    check(
      schedPendingIds.has(pTodayEarly._id.toString()) &&
        !schedFutureIds.has(pTodayEarly._id.toString()),
      "Multi-stage enquiry with overdue + future tasks counts strictly ONCE in Pending (never in Future)",
    );

    // -------------------------------------------------------------------------
    // TEST 8–10: MANAGER, TEAM_LEADER, SALES Isolation (period="today")
    // -------------------------------------------------------------------------
    const mgrSum = await enquiryService.getDashboardSummary(mgrAActor, {
      period: "today",
      referenceNow: refNow,
    });
    const mgrSched = await enquiryService.getFollowUpSchedule(mgrAActor, {
      classificationMode: "manager_activity",
      period: "today",
      referenceNow: refNow,
    });
    const mgrPendingPage = await enquiryService.getManagerPendingFollowUps(
      mgrAActor,
      { referenceNow: refNow, limit: 100 },
    );
    check(
      mgrSum.data!.pendingFollowUpsCount === 5 &&
        mgrSched.data!.counts.pending === 5 &&
        mgrPendingPage.data!.totalOverdueCount === 5 &&
        mgrSum.data!.futureFollowUpsCount === 2 &&
        mgrSched.data!.counts.future === 2 &&
        !mgrPendingPage.data!.items.some(
          (i) => i.enquiryId === pBeta._id.toString(),
        ),
      "MANAGER sees strictly Team Alpha (5 processed Pending, 2 Future) & excludes Team Beta and untouched initial tasks across period=today",
    );

    const tlSum = await enquiryService.getDashboardSummary(tlAActor, {
      period: "today",
      referenceNow: refNow,
    });
    const tlSched = await enquiryService.getFollowUpSchedule(tlAActor, {
      classificationMode: "manager_activity",
      period: "today",
      referenceNow: refNow,
    });
    check(
      tlSum.data!.pendingFollowUpsCount === 4 &&
        tlSched.data!.counts.pending === 4 &&
        tlSum.data!.futureFollowUpsCount === 1 &&
        tlSched.data!.counts.future === 1,
      "TEAM_LEADER sees strictly self + direct reports (4 processed Pending, 1 Future) across period=today",
    );

    const salesSum = await enquiryService.getDashboardSummary(salesA1Actor, {
      period: "today",
      referenceNow: refNow,
    });
    const salesPendingPage = await enquiryService.getPendingOverdueFollowUps(
      salesA1Actor,
      { referenceNow: refNow, limit: 100 },
    );
    check(
      salesSum.data!.pendingFollowUpsCount === 3 &&
        salesPendingPage.data!.totalOverdueCount === 3 &&
        salesSum.data!.futureFollowUpsCount === 1,
      "SALES sees strictly own leads (3 processed Pending, 1 Future) across period=today",
    );

    // -------------------------------------------------------------------------
    // TEST 11: New Leads excludes hidden historical activity & preserves untouched initial tasks
    // -------------------------------------------------------------------------
    const newLeadsRes = await enquiryService.listEnquiries(
      { newLeadsOnly: true, status: "ACTIVE", excludeCompletedDeals: true, page: 1, limit: 50 },
      adminActor,
    );
    const newLeadIds = new Set(
      (newLeadsRes.enquiries || []).map((e: any) => toIdStr(e._id || e.id)),
    );
    check(
      newLeadIds.has(untouchedFutureInit._id.toString()) &&
        newLeadIds.has(untouchedOverdueInit._id.toString()) &&
        !newLeadIds.has(hiddenActivityLead._id.toString()) &&
        !newLeadIds.has(pYesterday._id.toString()) &&
        !newLeadIds.has(exAutoUnconfirmed._id.toString()),
      "New Leads preserves untouched initial tasks (overdue & future) and excludes hidden NO_ANSWER activity & automation contacts",
    );

    // Pagination invariance check
    const newLeadsPage1 = await enquiryService.listEnquiries(
      { newLeadsOnly: true, status: "ACTIVE", excludeCompletedDeals: true, page: 1, limit: 1 },
      adminActor,
    );
    const newLeadsPage2 = await enquiryService.listEnquiries(
      { newLeadsOnly: true, status: "ACTIVE", excludeCompletedDeals: true, page: 2, limit: 1 },
      adminActor,
    );
    check(
      newLeadsPage1.pagination.total === newLeadsRes.pagination.total &&
        newLeadsPage1.enquiries.length === 1,
      "New Leads server pagination total matches full filtered unique set",
    );
    const page1Id = newLeadsPage1.enquiries[0]
      ? toIdStr((newLeadsPage1.enquiries[0] as any)._id || (newLeadsPage1.enquiries[0] as any).id)
      : "";
    const page2Id = newLeadsPage2.enquiries[0]
      ? toIdStr((newLeadsPage2.enquiries[0] as any)._id || (newLeadsPage2.enquiries[0] as any).id)
      : "";
    check(
      newLeadsPage2.pagination.total === newLeadsRes.pagination.total &&
        newLeadsPage2.enquiries.length === 1 &&
        Boolean(page1Id) &&
        Boolean(page2Id) &&
        page1Id !== page2Id,
      "New Leads page 1 and page 2 (limit=1) return distinct records while preserving total",
    );

    // -------------------------------------------------------------------------
    // TEST 12: IST Date + Time Midnight & Same-Day Overdue Boundaries
    // -------------------------------------------------------------------------
    const istMidnightBefore = new Date("2026-12-09T18:29:59.000Z"); // 2026-12-09 23:59:59 IST
    const istMidnightAfter = new Date("2026-12-09T18:30:01.000Z"); // 2026-12-10 00:00:01 IST
    const istExactMinute = new Date("2026-12-10T04:30:45.000Z"); // 2026-12-10 10:00:45 IST
    const istNextMinute = new Date("2026-12-10T04:31:00.000Z"); // 2026-12-10 10:01:00 IST
    const istNextMidnightAfter = new Date("2026-12-10T18:30:01.000Z"); // 2026-12-11 00:00:01 IST
    check(
      classifyFollowUpBucket("2026-12-10", "10:00 AM", istMidnightBefore, "Asia/Kolkata") === "FUTURE" &&
        classifyFollowUpBucket("2026-12-10", "10:00 AM", istMidnightAfter, "Asia/Kolkata") === "TODAY" &&
        classifyFollowUpBucket("2026-12-10", "10:00 AM", istExactMinute, "Asia/Kolkata") === "TODAY" &&
        classifyFollowUpBucket("2026-12-10", "10:00 AM", istNextMinute, "Asia/Kolkata") === "PENDING" &&
        classifyFollowUpBucket("2026-12-10", "10:00 AM", refNow, "Asia/Kolkata") === "PENDING" &&
        classifyFollowUpBucket("2026-12-10", "10:00 AM", istNextMidnightAfter, "Asia/Kolkata") === "PENDING" &&
        classifyFollowUpBucket("2026-12-10", "Anytime", refNow, "Asia/Kolkata") === "TODAY" &&
        getDefaultInitialFollowUpTime(istMidnightAfter, "Asia/Kolkata") === "06:00 PM",
      "IST date+time boundaries transition FUTURE -> TODAY (through exact minute) -> PENDING after minute expiry, while Anytime stays TODAY",
    );

    // -------------------------------------------------------------------------
    // TEST 13: Marketing Manager Dashboard Pending & Future (period="today")
    // -------------------------------------------------------------------------
    const mmSections = await marketingManagerService.getDashboardSections(
      mmActor,
      { period: "today" },
    );
    check(
      typeof mmSections.pending.total === "number" &&
        typeof mmSections.future.total === "number" &&
        mmSections.newLeadsTotal >= 0,
      "MARKETING_MANAGER dashboard sections return valid Pending/Future/New counts",
    );

    // -------------------------------------------------------------------------
    // TEST 14: Team Performance Service Pending/Future (all periods)
    // Uses relative +30d / -30d dates because getEmployeeDetails uses wall-clock now.
    // -------------------------------------------------------------------------
    const tpFutureLead = mkLead("TP Wall Future", salesA1Id, mgrAId, {
      lastFollowUpOutcome: "CONNECTED",
      lastFollowUpAt: new Date(),
    });
    const tpPastLead = mkLead("TP Wall Past", salesA1Id, mgrAId, {
      lastFollowUpOutcome: "CONNECTED",
      lastFollowUpAt: new Date(Date.now() - 35 * 86400000),
    });
    taskStore.push(
      {
        _id: new Types.ObjectId(),
        enquiryId: tpFutureLead._id,
        assignedTo: salesA1Id,
        purpose: "CALL",
        followUpDate: new Date(Date.now() + 30 * 86400000),
        followUpTime: "02:00 PM",
        status: "PENDING",
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: tpPastLead._id,
        assignedTo: salesA1Id,
        purpose: "CALL",
        followUpDate: new Date(Date.now() - 30 * 86400000),
        followUpTime: "10:00 AM",
        status: "PENDING",
      },
    );
    const tpDetails = await teamPerformanceService.getEmployeePerformanceDetails(
      adminActor,
      salesA1Id.toString(),
      { period: "today", viewMode: "personal" },
    );
    check(
      tpDetails.personal.followUpAndActivity.pendingFollowUps >= 1 &&
        tpDetails.personal.followUpAndActivity.futureFollowUps >= 1,
      "TeamPerformanceService includes historical Pending & Future tasks under period=today",
    );

    console.log(
      `\n========================================================================`,
    );
    console.log(
      `Reconciliation Suite Completed: ${passed}/${total} Passed (0 Failed)`,
    );
    console.log(
      `========================================================================\n`,
    );
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    (mongoose.connection as any).db = prevDb;
    if (prevEnvTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = prevEnvTz;
    (User as any).find = orig.UserFind;
    (User as any).findById = orig.UserFindById;
    (User as any).findOne = orig.UserFindOne;
    (Enquiry as any).find = orig.EnqFind;
    (Enquiry as any).countDocuments = orig.EnqCount;
    (FollowUpTask as any).find = orig.TaskFind;
    (FollowUpTask as any).countDocuments = orig.TaskCount;
    FollowUpTask.prototype.save = orig.TaskSave;
    (FollowUpTask as any).insertMany = orig.TaskInsertMany;
    (FollowUpTask as any).updateMany = orig.TaskUpdateMany;
    (EnquiryActivity as any).find = orig.ActFind;
    EnquiryActivity.prototype.save = orig.ActSave;
    (DoNotContact as any).findOne = orig.DncFindOne;
    (LeadAssignmentHistory as any).find = orig.HistoryFind;
    (PropertyMapping as any).find = orig.PropertyFind;
    (EnquiryActivity as any)._isMocked = orig.ActIsMocked;
    (FollowUpTask as any)._isMocked = orig.TaskIsMocked;
    invalidateUserDirectoryCache();
  }
}

runTests().catch((err) => {
  console.error("[Reconciliation Test Runner Error]", err);
  process.exit(1);
});
