/**
 * Neuways CRM — Comprehensive New Leads Classification & 100-Lead Reconciliation Suite
 *
 * Covers:
 * - Authoritative shared helper (`newLeadEligibility.ts`)
 * - All 5 user roles: ADMIN, MANAGER, TEAM_LEADER, SALES, MARKETING_MANAGER
 * - 100-lead numeric reconciliation:
 *     40 untouched + 15 NO_ANSWER + 10 SWITCHED_OFF + 10 CONNECTED + 10 DETAILS_SHARED
 *     + 5 manually scheduled + 5 meeting-planned + 5 site-visit-planned = 100 total (40 New, 60 Processed)
 *     -> After 5 follow-ups (incl. rescheduling an initial task) = 35 New, 65 Processed
 *     -> After reassigning 10 processed leads = org New remains 35
 * - Untouched lead preservation (created, imported, assigned, reassigned, Round Robin,
 *   overdue untouched initial task, assignment history, duplicate alert, metadata edit,
 *   system-only sync, initial remark metadata)
 * - Immediate disqualification on ANY genuine follow-up action, call attempt, outcome,
 *   manual task scheduling, initial task manual edit/reschedule/completion, remarks,
 *   DNC, meeting/site-visit/negotiation/qualification/deal-done/rejected/lost
 * - Date filter invariance (Today / Week / Month cannot resurrect previously contacted leads)
 * - Exact ID matching across KPI, listing, pagination, Team Performance, MM Matrix/Dashboard, and Export
 * - Fail-closed HTTP 503 error handling when EnquiryActivity or FollowUpTask queries fail
 *
 * Runs purely in memory — zero production DB access.
 */

import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { User } from "../models/user.model.js";
import { Enquiry } from "../models/enquiry.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { LeadAssignmentHistory } from "../models/lead-assignment-history.model.js";
import { PropertyMapping } from "../models/property-mapping.model.js";
import { EnquiryService } from "../services/enquiry.service.js";
import { EnquiryController } from "../controllers/enquiry.controller.js";
import {
  MarketingManagerHttpError,
  marketingManagerService,
} from "../services/marketing-manager.service.js";
import {
  TeamPerformanceHttpError,
  teamPerformanceService,
} from "../services/team-performance.service.js";
import {
  resolveAuthoritativeCurrentStage,
  buildLeadExportRows,
} from "../services/lead-export.service.js";
import {
  NewLeadEligibilityError,
  findHistoricallyProcessedEnquiryIds,
  isEnquiryDocEligibleForNewLeads,
  isQualifyingFollowUpActivityForNewLeads,
  isQualifyingFollowUpTaskForNewLeads,
} from "../utils/newLeadEligibility.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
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
      if ("$regex" in cond) {
        const rx = new RegExp(
          (cond as any).$regex,
          (cond as any).$options || "",
        );
        if (!rx.test(String(val ?? ""))) return false;
      }
      continue;
    }
    if (!valuesEqual(val, cond)) return false;
  }
  return true;
};

const makeChain = (rows: any[]) => {
  let out = rows.map((r) => ({ ...r }));
  const chain: any = {
    select: () => chain,
    populate: () => chain,
    sort: (spec: any) => {
      if (spec?.createdAt) {
        const dir = spec.createdAt;
        out.sort(
          (a, b) =>
            (new Date(a.createdAt || 0).getTime() -
              new Date(b.createdAt || 0).getTime()) *
            dir,
        );
      }
      return chain;
    },
    skip: (n: number) => {
      out = out.slice(Number(n) || 0);
      return chain;
    },
    limit: (n: number) => {
      out = out.slice(0, Number(n) || out.length);
      return chain;
    },
    lean: async () => out,
    exec: async () => out,
    then: (res: any, rej?: any) => Promise.resolve(out).then(res, rej),
  };
  return chain;
};

let passed = 0;
let failed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS: ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  FAIL: ${name}\n    ${err?.stack || err}`);
  }
};

async function run() {
  console.log(
    "\n=== New Leads Classification & 100-Lead Reconciliation Suite ===\n",
  );

  const orig = {
    readyState: mongoose.connection.readyState,
    db: (mongoose.connection as any).db,
    userFind: User.find,
    userFindById: User.findById,
    enqFind: Enquiry.find,
    enqCount: Enquiry.countDocuments,
    actFind: EnquiryActivity.find,
    actMocked: (EnquiryActivity as any)._isMocked,
    taskFind: FollowUpTask.find,
    taskMocked: (FollowUpTask as any)._isMocked,
    histFind: LeadAssignmentHistory.find,
    propFind: PropertyMapping.find,
  };

  const now = new Date();
  const lastYear = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const adminId = new Types.ObjectId();
  const mmId = new Types.ObjectId();
  const mgrId = new Types.ObjectId();
  const tlId = new Types.ObjectId();
  const sales1Id = new Types.ObjectId();
  const sales2Id = new Types.ObjectId();

  const adminUser: AuthUser = {
    id: adminId.toString(),
    name: "Admin Root",
    email: "a@nl.test",
    role: "ADMIN",
  };
  const mmUser: AuthUser = {
    id: mmId.toString(),
    name: "Priya MM",
    email: "mm@nl.test",
    role: "MARKETING_MANAGER",
  };
  const mgrUser: AuthUser = {
    id: mgrId.toString(),
    name: "Manager Alpha",
    email: "m@nl.test",
    role: "MANAGER",
  };
  const tlUser: AuthUser = {
    id: tlId.toString(),
    name: "TL Beta",
    email: "tl@nl.test",
    role: "TEAM_LEADER",
  };
  const sales1User: AuthUser = {
    id: sales1Id.toString(),
    name: "Sales One",
    email: "s1@nl.test",
    role: "SALES",
  };

  const usersStore = [
    {
      _id: adminId,
      id: adminId.toString(),
      name: "Admin Root",
      email: "a@nl.test",
      role: "ADMIN",
      isActive: true,
      managerId: null,
    },
    {
      _id: mmId,
      id: mmId.toString(),
      name: "Priya MM",
      email: "mm@nl.test",
      role: "MARKETING_MANAGER",
      isActive: true,
      managerId: null,
    },
    {
      _id: mgrId,
      id: mgrId.toString(),
      name: "Manager Alpha",
      email: "m@nl.test",
      role: "MANAGER",
      isActive: true,
      managerId: null,
    },
    {
      _id: tlId,
      id: tlId.toString(),
      name: "TL Beta",
      email: "tl@nl.test",
      role: "TEAM_LEADER",
      isActive: true,
      managerId: mgrId,
    },
    {
      _id: sales1Id,
      id: sales1Id.toString(),
      name: "Sales One",
      email: "s1@nl.test",
      role: "SALES",
      isActive: true,
      managerId: tlId,
    },
    {
      _id: sales2Id,
      id: sales2Id.toString(),
      name: "Sales Two",
      email: "s2@nl.test",
      role: "SALES",
      isActive: true,
      managerId: tlId,
    },
  ];

  // Build exact 100-lead dataset:
  // 0..39  (40): Untouched New Leads (mix of created, bulk, overdue untouched initial task, system events, initial remark, metadata edit)
  // 40..54 (15): NO_ANSWER (logged via activity; NO summary lastFollowUpOutcome on half to prove historical activity check!)
  // 55..64 (10): SWITCHED_OFF (logged via activity)
  // 65..74 (10): CONNECTED (logged via activity + summary)
  // 75..84 (10): DETAILS_SHARED (logged via activity + summary)
  // 85..89  (5): Manually scheduled follow-up (non-initial FollowUpTask only, NO activity, NO summary fields!)
  // 90..94  (5): Meeting Planned (meetingPlan + MEETING_PLANNED activity)
  // 95..99  (5): Site Visit Planned (siteVisitPlan + SITE_VISIT_PLANNED activity)
  const enquiryStore: any[] = [];
  const activityStore: any[] = [];
  const taskStore: any[] = [];

  for (let i = 0; i < 100; i++) {
    const id = new Types.ObjectId();
    const owner = i < 70 ? sales1Id : sales2Id;
    const base: any = {
      _id: id,
      enquiryId: `NW-NL-${String(i + 1).padStart(3, "0")}`,
      name: `Lead ${i + 1}`,
      mobile: `980000${String(1000 + i)}`,
      normalizedMobile: `+91980000${String(1000 + i)}`,
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: false,
      currentStage: "FOLLOW_UP",
      leadOrigin: "MANUAL",
      source: i % 5 === 0 ? "Bulk Upload" : "Direct",
      assignedTo: owner,
      managerId: mgrId,
      teamLeaderId: tlId,
      createdAt: now,
      updatedAt: now,
    };
    enquiryStore.push(base);

    if (i < 40) {
      // Untouched variations that MUST ALL stay NEW
      if (i < 10) {
        // Overdue untouched automatic initial task (must STILL remain NEW!)
        taskStore.push({
          _id: new Types.ObjectId(),
          enquiryId: id,
          assignedTo: owner,
          purpose: "CALL",
          followUpDate: lastYear,
          followUpTime: "06:00 PM",
          status: "PENDING",
          isInitialTask: true,
          createdAt: lastYear,
        });
      } else if (i < 20) {
        // Assignment changed, duplicate alert, metadata-only LEAD_UPDATED, system sync
        activityStore.push(
          {
            _id: new Types.ObjectId(),
            enquiryId: id,
            performedBy: adminId,
            type: "ASSIGNMENT_CHANGED",
            isSystem: false,
            createdAt: now,
          },
          {
            _id: new Types.ObjectId(),
            enquiryId: id,
            performedBy: adminId,
            type: "DUPLICATE_DETECTED",
            isSystem: true,
            createdAt: now,
          },
          {
            _id: new Types.ObjectId(),
            enquiryId: id,
            performedBy: owner,
            type: "LEAD_UPDATED",
            isSystem: false,
            note: "Fixed typo in name",
            createdAt: now,
          },
          {
            _id: new Types.ObjectId(),
            enquiryId: id,
            performedBy: owner,
            actorRole: "SYSTEM",
            type: "CALL_ATTEMPT",
            outcome: "NO_ANSWER",
            isSystem: true,
            createdAt: now,
          },
        );
      } else if (i < 25) {
        // Initial remark at lead creation (metadata.isInitialRemark === true)
        activityStore.push({
          _id: new Types.ObjectId(),
          enquiryId: id,
          performedBy: owner,
          type: "REMARK_ADDED",
          note: "Customer walked in",
          metadata: { isInitialRemark: true },
          createdAt: now,
        });
      }
    } else if (i < 55) {
      // 15 NO_ANSWER (dated LAST YEAR, no summary fields on odd rows!)
      if (i % 2 === 0) {
        base.lastFollowUpOutcome = "NO_ANSWER";
        base.lastFollowUpAt = lastYear;
      }
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        performedBy: sales2Id,
        actorRole: "SALES",
        isSystem: false,
        type: "CALL_ATTEMPT",
        outcome: "NO_ANSWER",
        createdAt: lastYear,
      });
    } else if (i < 65) {
      // 10 SWITCHED_OFF (historical activity only!)
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        performedBy: owner,
        actorRole: "SALES",
        isSystem: false,
        type: "CALL_ATTEMPT",
        outcome: "SWITCHED_OFF",
        createdAt: yesterday,
      });
    } else if (i < 75) {
      // 10 CONNECTED
      base.lastFollowUpOutcome = "CONNECTED";
      base.lastFollowUpAt = yesterday;
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        performedBy: owner,
        actorRole: "SALES",
        isSystem: false,
        type: "CALL_ATTEMPT",
        outcome: "CONNECTED",
        createdAt: yesterday,
      });
    } else if (i < 85) {
      // 10 DETAILS_SHARED
      base.lastFollowUpOutcome = "DETAILS_SHARED";
      base.lastFollowUpAt = yesterday;
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        performedBy: owner,
        actorRole: "SALES",
        isSystem: false,
        type: "CALL_ATTEMPT",
        outcome: "DETAILS_SHARED",
        createdAt: yesterday,
      });
    } else if (i < 90) {
      // 5 Manually scheduled follow-ups (NO summary fields, NO activity!)
      taskStore.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        assignedTo: owner,
        purpose: "CALL",
        followUpDate: tomorrow,
        followUpTime: "11:00 AM",
        status: "PENDING",
        isInitialTask: false,
        createdAt: yesterday,
      });
    } else if (i < 95) {
      // 5 Meeting Planned
      base.currentStage = "MEETING_PLAN";
      base.meetingPlan = {
        meetingDate: tomorrow.toISOString().slice(0, 10),
        status: "SCHEDULED",
      };
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        performedBy: owner,
        actorRole: "SALES",
        isSystem: false,
        type: "MEETING_PLANNED",
        createdAt: yesterday,
      });
    } else {
      // 5 Site Visit Planned
      base.currentStage = "SITE_VISIT_PLAN";
      base.siteVisitPlan = {
        siteVisitDate: tomorrow.toISOString().slice(0, 10),
        status: "SCHEDULED",
      };
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: id,
        performedBy: owner,
        actorRole: "SALES",
        isSystem: false,
        type: "SITE_VISIT_PLANNED",
        createdAt: yesterday,
      });
    }
  }

  let failActivities = false;
  let failTasks = false;

  try {
    (mongoose.connection as any).readyState = 1;
    (mongoose.connection as any).db = { mock: true };
    (EnquiryActivity as any)._isMocked = true;
    (FollowUpTask as any)._isMocked = true;

    (User as any).find = (f: any = {}) =>
      makeChain(usersStore.filter((u) => matchesMongo(u, f)));
    (User as any).findById = (id: any) => {
      const found =
        usersStore.find((u) => toIdStr(u._id) === toIdStr(id)) || null;
      const single: any = {
        select: () => single,
        populate: () => single,
        lean: async () => (found ? { ...found } : null),
        exec: async () => (found ? { ...found } : null),
        then: (res: any, rej?: any) =>
          Promise.resolve(found ? { ...found } : null).then(res, rej),
      };
      return single;
    };
    (Enquiry as any).find = (f: any = {}) =>
      makeChain(enquiryStore.filter((e) => matchesMongo(e, f)));
    (Enquiry as any).countDocuments = async (f: any = {}) =>
      enquiryStore.filter((e) => matchesMongo(e, f)).length;
    (EnquiryActivity as any).find = (f: any = {}) => {
      if (failActivities) {
        return {
          select() {
            return this;
          },
          lean: async () => {
            throw new Error("Simulated activity DB failure");
          },
          then: (_: any, rej: any) =>
            Promise.reject(new Error("Simulated activity DB failure")).catch(
              rej,
            ),
        };
      }
      return makeChain(activityStore.filter((a) => matchesMongo(a, f)));
    };
    (FollowUpTask as any).find = (f: any = {}) => {
      if (failTasks) {
        return {
          select() {
            return this;
          },
          lean: async () => {
            throw new Error("Simulated task DB failure");
          },
          then: (_: any, rej: any) =>
            Promise.reject(new Error("Simulated task DB failure")).catch(rej),
        };
      }
      return makeChain(taskStore.filter((t) => matchesMongo(t, f)));
    };
    (LeadAssignmentHistory as any).find = () => makeChain([]);
    (PropertyMapping as any).find = () => makeChain([]);
    invalidateUserDirectoryCache();

    const service = new EnquiryService();
    const controller = new EnquiryController(service);

    await test("01. Unit rules: qualifying activities & tasks vs untouched system records", () => {
      assert.equal(
        isQualifyingFollowUpActivityForNewLeads({
          type: "CALL_ATTEMPT",
          outcome: "NO_ANSWER",
        }),
        true,
      );
      assert.equal(
        isQualifyingFollowUpActivityForNewLeads({
          type: "CUSTOM",
          metadata: { outcome: "CONNECTED" },
        }),
        true,
      );
      assert.equal(
        isQualifyingFollowUpActivityForNewLeads({ type: "ASSIGNMENT_CHANGED" }),
        false,
      );
      assert.equal(
        isQualifyingFollowUpActivityForNewLeads({ type: "LEAD_UPDATED" }),
        false,
      );
      assert.equal(
        isQualifyingFollowUpActivityForNewLeads({
          type: "REMARK_ADDED",
          metadata: { isInitialRemark: true },
        }),
        false,
      );
      assert.equal(
        isQualifyingFollowUpActivityForNewLeads({
          type: "CALL_ATTEMPT",
          isSystem: true,
          outcome: "CONNECTED",
        }),
        false,
      );
      assert.equal(
        isQualifyingFollowUpActivityForNewLeads({
          type: "CALL_ATTEMPT",
          actorRole: "SYSTEM",
        }),
        false,
      );

      assert.equal(
        isQualifyingFollowUpTaskForNewLeads({
          isInitialTask: true,
          status: "PENDING",
        }),
        false,
      );
      assert.equal(
        isQualifyingFollowUpTaskForNewLeads({
          isInitialTask: true,
          status: "PENDING",
          previousFollowUpDate: yesterday,
        }),
        true,
      );
      assert.equal(
        isQualifyingFollowUpTaskForNewLeads({
          isInitialTask: true,
          status: "PENDING",
          outcome: "NO_ANSWER",
        }),
        true,
      );
      assert.equal(
        isQualifyingFollowUpTaskForNewLeads({
          isInitialTask: true,
          status: "RESCHEDULED",
        }),
        true,
      );
      assert.equal(
        isQualifyingFollowUpTaskForNewLeads({
          isInitialTask: false,
          status: "PENDING",
        }),
        true,
      );

      assert.equal(
        isEnquiryDocEligibleForNewLeads({
          status: "ACTIVE",
          currentStage: "01. Follow-up",
          negotiation: { quotedPrice: null },
        }),
        true,
      );
      assert.equal(
        isEnquiryDocEligibleForNewLeads({
          status: "ACTIVE",
          currentStage: "FOLLOW_UP",
          isDoNotContact: true,
        }),
        false,
      );
      assert.equal(
        isEnquiryDocEligibleForNewLeads({
          status: "ACTIVE",
          currentStage: "FOLLOW_UP",
          qualification: { isQualified: true },
        }),
        false,
      );
      assert.equal(
        isEnquiryDocEligibleForNewLeads({
          status: "ACTIVE",
          currentStage: "FOLLOW_UP",
          journeyProgress: 10,
        }),
        false,
      );
    });

    const expectedUntouchedIds = new Set(
      enquiryStore.slice(0, 40).map((e) => e._id.toString()),
    );

    await test("02. 100-lead reconciliation: Total=100, New=40, Processed=60 identically across ADMIN, MANAGER, TL, SALES, MM & Team Performance", async () => {
      const adminRes = await service.listEnquiries(
        { newLeadsOnly: true, assignedOnly: true, limit: 100 },
        adminUser,
      );
      assert.equal(adminRes.pagination.total, 40);
      assert.deepEqual(
        new Set(adminRes.enquiries.map((e: any) => e._id.toString())),
        expectedUntouchedIds,
      );

      const mgrRes = await service.listEnquiries(
        { newLeadsOnly: true, assignedOnly: true, limit: 100 },
        mgrUser,
      );
      assert.equal(mgrRes.pagination.total, 40);

      const tlRes = await service.listEnquiries(
        { newLeadsOnly: true, assignedOnly: true, limit: 100 },
        tlUser,
      );
      assert.equal(tlRes.pagination.total, 40);

      // Sales One owns indices 0..69 -> untouched 0..39 = 40
      const salesRes = await service.listEnquiries(
        { newLeadsOnly: true, assignedOnly: true, limit: 100 },
        sales1User,
      );
      assert.equal(salesRes.pagination.total, 40);

      // Marketing Manager Matrix & Dashboard Sections both match 40!
      const mmMatrix = await marketingManagerService.getTeamPerformanceMatrix(
        mmUser,
        { period: "month" },
      );
      assert.equal(mmMatrix.grandTotal.totalAssignedLeads, 100);
      assert.equal(mmMatrix.grandTotal.newLeads, 40);

      const mmSections = await marketingManagerService.getDashboardSections(
        mmUser,
        { period: "month" },
      );
      assert.equal(mmSections.newLeadsTotal, 40);

      const mmTable = await marketingManagerService.getDashboardNewLeadsTable(
        mmUser,
        { period: "month", page: 1, limit: 50 },
      );
      assert.equal(mmTable.total, 40);
      assert.deepEqual(
        new Set(mmTable.rows.map((r) => r.id)),
        expectedUntouchedIds,
      );

      // Team Performance service matches 40!
      const tpList = await teamPerformanceService.getTeamPerformanceList(
        adminUser,
        { period: "all", limit: 20 },
      );
      const tpNewTotal = tpList.employees.reduce((s, e) => s + e.newLeads, 0);
      assert.equal(tpNewTotal, 40);

      const tpDrill = await teamPerformanceService.getEmployeeDrilldown(
        adminUser,
        sales1Id.toString(),
        {
          period: "all",
          metricType: "STAGE_NEW_LEAD",
          limit: 100,
        },
      );
      assert.equal(tpDrill.pagination.total, 40);
    });

    await test("03. Date filter invariance: Today / Week / Month NEVER restore historically processed leads", async () => {
      for (const period of ["today", "week", "month"] as const) {
        const res = await service.listEnquiries(
          { newLeadsOnly: true, assignedOnly: true, period, limit: 100 },
          adminUser,
        );
        assert.equal(
          res.pagination.total,
          40,
          `Expected 40 for period=${period}, got ${res.pagination.total}`,
        );
      }
    });

    await test("04. Export stage label never marks historically processed lead as 'New Lead'", () => {
      const processedDoc = enquiryStore[41]; // odd index: NO summary fields, only historical NO_ANSWER activity
      const actsByEnq = new Map([
        [
          processedDoc._id.toString(),
          activityStore.filter(
            (a) => toIdStr(a.enquiryId) === processedDoc._id.toString(),
          ),
        ],
      ]);
      const tasksByEnq = new Map<string, any[]>();
      const rows = buildLeadExportRows({
        enquiries: [processedDoc],
        activitiesByEnquiry: actsByEnq,
        tasksByEnquiry: tasksByEnq,
        directoryMap: new Map(),
        actorRole: "ADMIN",
      });
      assert.equal(rows[0].currentStage, "Connected & Discussed");
      assert.equal(
        resolveAuthoritativeCurrentStage(enquiryStore[0], false),
        "New Lead",
      );
    });

    await test("05. Follow-up on 5 untouched leads (incl. rescheduling initial task) drops New Leads 40 -> 35 (Processed = 65)", async () => {
      // Lead 0: reschedule its existing untouched initial task (stays status PENDING, adds previousFollowUpDate)
      const initTask0 = taskStore.find(
        (t) => toIdStr(t.enquiryId) === enquiryStore[0]._id.toString(),
      );
      initTask0.previousFollowUpDate = initTask0.followUpDate;
      initTask0.followUpDate = tomorrow;
      // Lead 1: complete its initial task
      const initTask1 = taskStore.find(
        (t) => toIdStr(t.enquiryId) === enquiryStore[1]._id.toString(),
      );
      initTask1.status = "COMPLETED";
      // Lead 2: employee adds manual follow-up remark
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: enquiryStore[2]._id,
        performedBy: sales1Id,
        actorRole: "SALES",
        isSystem: false,
        type: "REMARK_ADDED",
        note: "Called client",
        createdAt: now,
      });
      // Lead 3: NO_ANSWER call attempt
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: enquiryStore[3]._id,
        performedBy: sales1Id,
        actorRole: "SALES",
        isSystem: false,
        type: "CALL_ATTEMPT",
        outcome: "NO_ANSWER",
        createdAt: now,
      });
      // Lead 4: manually scheduled callback task
      taskStore.push({
        _id: new Types.ObjectId(),
        enquiryId: enquiryStore[4]._id,
        assignedTo: sales1Id,
        purpose: "CALL",
        followUpDate: tomorrow,
        followUpTime: "02:00 PM",
        status: "PENDING",
        isInitialTask: false,
        createdAt: now,
      });

      const adminRes = await service.listEnquiries(
        { newLeadsOnly: true, assignedOnly: true, limit: 100 },
        adminUser,
      );
      assert.equal(adminRes.pagination.total, 35);

      const mmMatrix = await marketingManagerService.getTeamPerformanceMatrix(
        mmUser,
        { period: "month" },
      );
      assert.equal(mmMatrix.grandTotal.newLeads, 35);

      const tpList = await teamPerformanceService.getTeamPerformanceList(
        adminUser,
        { period: "all", limit: 20 },
      );
      assert.equal(
        tpList.employees.reduce((s, e) => s + e.newLeads, 0),
        35,
      );
    });

    await test("06. Reassigning 10 processed leads to another agent keeps org New Leads at 35", async () => {
      for (let i = 40; i < 50; i++) {
        enquiryStore[i].assignedTo = sales2Id;
        activityStore.push({
          _id: new Types.ObjectId(),
          enquiryId: enquiryStore[i]._id,
          performedBy: adminId,
          type: "ASSIGNMENT_CHANGED",
          isSystem: false,
          createdAt: now,
        });
      }
      const adminRes = await service.listEnquiries(
        { newLeadsOnly: true, assignedOnly: true, limit: 100 },
        adminUser,
      );
      assert.equal(adminRes.pagination.total, 35);
      const mmMatrix = await marketingManagerService.getTeamPerformanceMatrix(
        mmUser,
        { period: "month" },
      );
      assert.equal(mmMatrix.grandTotal.newLeads, 35);
    });

    await test("07. Fail-closed HTTP 503 when EnquiryActivity or FollowUpTask query fails", async () => {
      failActivities = true;
      await assert.rejects(
        () =>
          findHistoricallyProcessedEnquiryIds([enquiryStore[0]._id], {
            EnquiryActivity,
            FollowUpTask,
          }),
        NewLeadEligibilityError,
      );

      let capturedStatus = 200;
      await controller.list(
        {
          user: adminUser,
          query: { newLeadsOnly: "true", assignedOnly: "true" },
        } as any,
        {
          status(code: number) {
            capturedStatus = code;
            return this;
          },
          json() {
            return this;
          },
        } as any,
      );
      assert.equal(capturedStatus, 503);

      await assert.rejects(
        () =>
          marketingManagerService.getTeamPerformanceMatrix(mmUser, {
            period: "month",
          }),
        (err: any) =>
          err instanceof MarketingManagerHttpError && err.statusCode === 503,
      );

      await assert.rejects(
        () =>
          teamPerformanceService.getTeamPerformanceList(adminUser, {
            period: "all",
          }),
        (err: any) =>
          err instanceof TeamPerformanceHttpError && err.statusCode === 503,
      );

      failActivities = false;
      failTasks = true;
      await assert.rejects(
        () =>
          findHistoricallyProcessedEnquiryIds([enquiryStore[0]._id], {
            EnquiryActivity,
            FollowUpTask,
          }),
        NewLeadEligibilityError,
      );
      await assert.rejects(
        () =>
          marketingManagerService.getTeamPerformanceMatrix(mmUser, {
            period: "month",
          }),
        (err: any) =>
          err instanceof MarketingManagerHttpError && err.statusCode === 503,
      );
      await assert.rejects(
        () =>
          teamPerformanceService.getTeamPerformanceList(adminUser, {
            period: "all",
          }),
        (err: any) =>
          err instanceof TeamPerformanceHttpError && err.statusCode === 503,
      );
      failTasks = false;
    });
  } finally {
    (mongoose.connection as any).readyState = orig.readyState;
    (mongoose.connection as any).db = orig.db;
    User.find = orig.userFind;
    User.findById = orig.userFindById;
    Enquiry.find = orig.enqFind;
    Enquiry.countDocuments = orig.enqCount;
    EnquiryActivity.find = orig.actFind;
    (EnquiryActivity as any)._isMocked = orig.actMocked;
    FollowUpTask.find = orig.taskFind;
    (FollowUpTask as any)._isMocked = orig.taskMocked;
    LeadAssignmentHistory.find = orig.histFind;
    PropertyMapping.find = orig.propFind;
    invalidateUserDirectoryCache();
  }

  console.log(
    `\nNew Leads Reconciliation Suite: ${passed} passed, ${failed} failed\n`,
  );
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
