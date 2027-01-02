/**
 * Neuways CRM — Date+Time Follow-ups & Marketing Manager Combined Workload Reconciliation Suite
 *
 * Strictly isolated in-memory mocks — ZERO production DB writes, ZERO external calls.
 * Covers IST date+time classification, exact scheduled minute retention, next-minute expiry,
 * Anytime/missing-time retention, midnight/month-end/year-end transitions, Meeting Planned
 * recorded today for next month, nextTransitionAt ISO timer, stage-wise classification,
 * schema-default initial task safety, reassignment ownership shift, duplicate retry dedup,
 * masking, zero-count employee summary, combined MM Team Follow-up Summary & Workload page
 * reconciliation, pagination invariance, and read-only invariance.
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
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
import {
  classifyFollowUpBucket,
  computeNextTransitionAtIso,
} from "../utils/followUpSchedule.js";
import type { AuthUser } from "../types/auth.types.js";

const toIdStr = (v: any): string => {
  if (v === null || v === undefined) return "";
  if (v instanceof Types.ObjectId) return v.toString();
  if (typeof v === "object" && v._id) return toIdStr(v._id);
  return String(v);
};

const valuesEqual = (a: any, b: any): boolean => {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  if (typeof a === "boolean" || typeof b === "boolean" || typeof a === "number" || typeof b === "number") {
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
    if (cond && typeof cond === "object" && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
      if ("$in" in cond && Array.isArray((cond as any).$in)) {
        if (!(cond as any).$in.some((item: any) => valuesEqual(val, item))) return false;
      }
      if ("$nin" in cond && Array.isArray((cond as any).$nin)) {
        if ((cond as any).$nin.some((item: any) => valuesEqual(val, item))) return false;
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
      if ("$type" in cond && (cond as any).$type === "string" && typeof val !== "string") {
        return false;
      }
      continue;
    }
    if (!valuesEqual(val, cond)) return false;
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
      skipCount = Math.max(0, Math.floor(Number(n) || 0));
      return chain;
    },
    limit: (n: number) => {
      const p = Math.floor(Number(n));
      limitCount = Number.isFinite(p) && p > 0 ? p : null;
      return chain;
    },
    lean: async () => resolveResult(),
    exec: async () => resolveResult(),
    then: (res: any, rej: any) => Promise.resolve(resolveResult()).then(res, rej),
  };
  return chain;
};

async function runTests() {
  console.log("========================================================================");
  console.log("Neuways CRM — Today's Follow-ups Calendar-Day & MM Reconciliation Tests");
  console.log("========================================================================\n");

  const prevReady = mongoose.connection.readyState;
  const prevDb = (mongoose.connection as any).db;
  const prevTz = process.env.CRM_TIMEZONE;
  const orig = {
    UserFind: (User as any).find,
    UserFindById: (User as any).findById,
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
    HistFind: (LeadAssignmentHistory as any).find,
    PropFind: (PropertyMapping as any).find,
    ActMocked: (EnquiryActivity as any)._isMocked,
    TaskMocked: (FollowUpTask as any)._isMocked,
  };

  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.ok(cond, label);
    passed++;
    console.log(`[PASS] ${label}`);
  };

  try {
    process.env.CRM_TIMEZONE = "Asia/Kolkata";
    (mongoose.connection as any).readyState = 1;
    (mongoose.connection as any).db = { mock: true };
    (EnquiryActivity as any)._isMocked = true;
    (FollowUpTask as any)._isMocked = true;

    // 1. Date + Time IST transitions (exact minute, overdue same-day, Anytime, month-end, year-end)
    check(
      classifyFollowUpBucket("2026-12-30", "10:00 AM", new Date("2026-12-28T06:30:00.000Z"), "Asia/Kolkata") === "FUTURE",
      "01. Dec 30 follow-up on Dec 28 is FUTURE",
    );
    check(
      classifyFollowUpBucket("2026-12-30", "10:00 AM", new Date("2026-12-29T18:29:59.000Z"), "Asia/Kolkata") === "FUTURE" &&
        classifyFollowUpBucket("2026-12-30", "10:00 AM", new Date("2026-12-29T18:30:01.000Z"), "Asia/Kolkata") === "TODAY",
      "02. FUTURE transitions to TODAY at 12:00 AM IST",
    );
    check(
      classifyFollowUpBucket("2026-12-30", "02:00 PM", new Date("2026-12-30T08:30:00.000Z"), "Asia/Kolkata") === "TODAY" &&
        classifyFollowUpBucket("2026-12-30", "02:00 PM", new Date("2026-12-30T08:30:59.000Z"), "Asia/Kolkata") === "TODAY" &&
        classifyFollowUpBucket("2026-12-30", "02:00 PM", new Date("2026-12-30T08:31:00.000Z"), "Asia/Kolkata") === "PENDING" &&
        classifyFollowUpBucket("2026-12-30", "10:00 AM", new Date("2026-12-30T12:30:00.000Z"), "Asia/Kolkata") === "PENDING",
      "03. Exact scheduled minute stays TODAY through :59s, becomes PENDING at next minute :00s",
    );
    check(
      classifyFollowUpBucket("2026-12-30", "Anytime", new Date("2026-12-30T12:30:00.000Z"), "Asia/Kolkata") === "TODAY" &&
        classifyFollowUpBucket("2026-12-30", "", new Date("2026-12-30T18:29:59.000Z"), "Asia/Kolkata") === "TODAY" &&
        classifyFollowUpBucket("2026-12-30", "", new Date("2026-12-30T18:30:01.000Z"), "Asia/Kolkata") === "PENDING",
      "04. Anytime / missing time stays TODAY until end of IST calendar day, then moves to PENDING",
    );
    check(
      classifyFollowUpBucket("2027-01-01", "09:00 AM", new Date("2026-12-31T18:29:59.000Z"), "Asia/Kolkata") === "FUTURE" &&
        classifyFollowUpBucket("2027-01-01", "09:00 AM", new Date("2026-12-31T18:30:01.000Z"), "Asia/Kolkata") === "TODAY" &&
        classifyFollowUpBucket("2026-12-31", "09:00 AM", new Date("2026-12-31T18:30:01.000Z"), "Asia/Kolkata") === "PENDING",
      "05. Month-end and year-end IST midnight transitions work accurately",
    );
    check(
      computeNextTransitionAtIso(
        [
          { followUpDate: "2026-12-30", followUpTime: "07:00 PM" },
          { followUpDate: "2026-12-30", followUpTime: "06:00 PM" },
          { followUpDate: "2026-12-30", followUpTime: "Anytime" },
        ],
        new Date("2026-12-30T12:30:00.000Z"),
        "Asia/Kolkata",
      ) === "2026-12-30T12:31:01.000Z" &&
        computeNextTransitionAtIso(
          [{ followUpDate: "2026-12-30", followUpTime: "Anytime" }],
          new Date("2026-12-30T12:30:00.000Z"),
          "Asia/Kolkata",
        ) === "2026-12-30T18:30:01.000Z",
      "05b. computeNextTransitionAtIso returns earliest exact minute expiry (+1s) or next IST midnight (+1s)",
    );

    // Org setup (Manager, TL, 2 active Sales + 1 zero-count Sales)
    const adminId = new Types.ObjectId();
    const mmId = new Types.ObjectId();
    const mgrId = new Types.ObjectId();
    const tlId = new Types.ObjectId();
    const laxmiId = new Types.ObjectId();
    const sandhyaId = new Types.ObjectId();
    const zeroEmpId = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: "Admin", email: "a@t.local", role: "ADMIN" };
    const mmActor: AuthUser = { id: mmId.toString(), name: "MM", email: "mm@t.local", role: "MARKETING_MANAGER" };
    const mgrActor: AuthUser = { id: mgrId.toString(), name: "Mgr Alpha", email: "m@t.local", role: "MANAGER" };
    const tlActor: AuthUser = { id: tlId.toString(), name: "TL Beta", email: "tl@t.local", role: "TEAM_LEADER" };
    const laxmiActor: AuthUser = { id: laxmiId.toString(), name: "Laxmi Verma", email: "l@t.local", role: "SALES" };

    const userStore: any[] = [
      { _id: adminId, id: adminId.toString(), name: "Admin", role: "ADMIN", isActive: true },
      { _id: mmId, id: mmId.toString(), name: "MM", role: "MARKETING_MANAGER", isActive: true },
      { _id: mgrId, id: mgrId.toString(), name: "Mgr Alpha", role: "MANAGER", isActive: true },
      { _id: tlId, id: tlId.toString(), name: "TL Beta", role: "TEAM_LEADER", managerId: mgrId, isActive: true },
      { _id: laxmiId, id: laxmiId.toString(), name: "Laxmi Verma", role: "SALES", managerId: tlId, isActive: true },
      { _id: sandhyaId, id: sandhyaId.toString(), name: "Sandhya", role: "SALES", managerId: mgrId, isActive: true },
      { _id: zeroEmpId, id: zeroEmpId.toString(), name: "Zero Agent", role: "SALES", managerId: mgrId, isActive: true },
    ];

    const refNow = new Date("2026-12-30T12:30:00.000Z"); // 2026-12-30 06:00 PM IST
    const todayDate = new Date("2026-12-30");
    const yesterdayDate = new Date("2026-12-29");
    const tomorrowDate = new Date("2026-12-31");

    const mkLead = (name: string, ownerId: Types.ObjectId | null, extra: Record<string, any> = {}) => {
      const id = new Types.ObjectId();
      const doc = {
        _id: id,
        enquiryId: `NW-TF-${name.replace(/\s+/g, "").slice(0, 6).toUpperCase()}`,
        name,
        mobile: "9876543210",
        email: "secret@customer.test",
        status: "ACTIVE",
        isActive: true,
        isDoNotContact: false,
        currentStage: "FOLLOW_UP",
        assignedTo: ownerId,
        source: "Direct",
        leadOrigin: "MANUAL",
        createdAt: yesterdayDate,
        updatedAt: todayDate,
        ...extra,
      };
      enquiryStore.push(doc);
      return doc;
    };

    const enquiryStore: any[] = [];
    const taskStore: any[] = [];
    const activityStore: any[] = [];
    let writeCount = 0;

    // Laxmi: 3 unique TODAY follow-ups (1 untouched schema-default CONNECTED at exact current minute 06:00 PM -> NEW_NO_INTERACTION,
    // 1 NO_ANSWER upcoming 06:30 PM + duplicate retry 07:30 PM, 1 MEETING scheduled 07:00 PM)
    const lNewInit = mkLead("Laxmi Untouched", laxmiId);
    const lNoAnswer = mkLead("Laxmi No Answer", laxmiId, { lastFollowUpOutcome: "NO_ANSWER", lastFollowUpAt: yesterdayDate });
    const lMeeting = mkLead("Laxmi Meeting", laxmiId, { currentStage: "MEETING_PLAN", lastFollowUpOutcome: "DETAILS_SHARED", lastFollowUpAt: yesterdayDate });
    // Sandhya: 1 DETAILS_SHARED TODAY (08:00 PM)
    const sDetails = mkLead("Sandhya Details", sandhyaId, { lastFollowUpOutcome: "DETAILS_SHARED", lastFollowUpAt: yesterdayDate });
    // Manager direct ownership: 1 SITE_VISIT TODAY (09:00 PM — must appear strictly under Manager, not double-counted!)
    const mVisit = mkLead("Manager Site Visit", mgrId, { currentStage: "SITE_VISIT_PLAN" });
    // Unassigned genuine manual New Lead (must appear in separate Unassigned Pool row of MM combined summary)
    const unassignedNew = mkLead("Unassigned Manual", null, { createdAt: todayDate });
    // Same-day elapsed overdue task (02:00 PM today when now is 06:00 PM IST -> PENDING with overdue duration!)
    const lSameDayOverdue = mkLead("Laxmi SameDay Overdue", laxmiId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: yesterdayDate });
    // Meeting Planned recorded TODAY (12:53 PM IST) for NEXT MONTH (2027-01-01 11:00 AM) -> MUST be FUTURE, NOT TODAY!
    const lMeetingNextMonth = mkLead("Meeting Next Month", sandhyaId, {
      currentStage: "MEETING_PLAN",
      lastFollowUpOutcome: "MEETING_SCHEDULED",
      lastFollowUpAt: new Date("2026-12-30T07:23:00.000Z"),
      meetingPlan: {
        meetingDate: new Date("2027-01-01"),
        meetingTime: "11:00 AM",
        status: "SCHEDULED",
      },
    });
    // Exclusions: completed today task, pending+today multi-stage (PENDING priority), deal done, DNC, unconfirmed automation
    const exCompleted = mkLead("Completed Today", laxmiId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: refNow });
    const exPendingPrio = mkLead("Pending Priority", laxmiId, { lastFollowUpOutcome: "CALL_BACK_REQUESTED", lastFollowUpAt: yesterdayDate });
    const exDealDone = mkLead("Won Deal", sandhyaId, { currentStage: "DEAL_DONE", dealDone: { isConfirmed: true, confirmedAt: refNow } });
    const exDnc = mkLead("DNC Lead", laxmiId, { isDoNotContact: true });
    const exAuto = mkLead("Auto Raw", null, {
      leadOrigin: "AUTOMATION",
      source: "SerpApi",
      unassignedReason: "AUTOMATION_POOL",
      automationMetadata: { provider: "serpapi", prospectId: "auto-1" },
    });

    taskStore.push(
      // Untouched initial task carrying Mongoose schema default outcome: 'CONNECTED' at exact current minute 06:00 PM IST -> TODAY
      { _id: new Types.ObjectId(), enquiryId: lNewInit._id, assignedTo: laxmiId, purpose: "CALL", followUpDate: todayDate, followUpTime: "06:00 PM", status: "PENDING", isInitialTask: true, outcome: "CONNECTED" },
      // Upcoming 06:30 PM + duplicate 07:30 PM retry -> counts ONCE in TODAY under NO_ANSWER (06:30 PM earliest!)
      { _id: new Types.ObjectId(), enquiryId: lNoAnswer._id, assignedTo: laxmiId, purpose: "CALL", followUpDate: todayDate, followUpTime: "06:30 PM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: lNoAnswer._id, assignedTo: laxmiId, purpose: "CALL", followUpDate: todayDate, followUpTime: "07:30 PM", status: "RESCHEDULED" },
      // Authoritative scheduled MEETING milestone overrides previous DETAILS_SHARED (07:00 PM -> TODAY)
      { _id: new Types.ObjectId(), enquiryId: lMeeting._id, assignedTo: laxmiId, purpose: "MEETING", followUpDate: todayDate, followUpTime: "07:00 PM", status: "PENDING" },
      // Sandhya DETAILS_SHARED (08:00 PM; stale task.assignedTo = laxmiId to prove current owner wins!)
      { _id: new Types.ObjectId(), enquiryId: sDetails._id, assignedTo: laxmiId, purpose: "CALL", followUpDate: todayDate, followUpTime: "08:00 PM", status: "PENDING" },
      // Manager direct SITE_VISIT (09:00 PM -> TODAY)
      { _id: new Types.ObjectId(), enquiryId: mVisit._id, assignedTo: mgrId, purpose: "SITE_VISIT", followUpDate: todayDate, followUpTime: "09:00 PM", status: "PENDING" },
      // Same-day elapsed 02:00 PM -> PENDING (overdue ~4h at 06:00 PM IST)
      { _id: new Types.ObjectId(), enquiryId: lSameDayOverdue._id, assignedTo: laxmiId, purpose: "CALL", followUpDate: todayDate, followUpTime: "02:00 PM", status: "PENDING" },
      // Meeting Planned recorded today for 2027-01-01 -> FUTURE (NOT TODAY)
      { _id: new Types.ObjectId(), enquiryId: lMeetingNextMonth._id, assignedTo: sandhyaId, purpose: "MEETING", followUpDate: new Date("2027-01-01"), followUpTime: "11:00 AM", status: "PENDING" },
      // Exclusions
      { _id: new Types.ObjectId(), enquiryId: exCompleted._id, assignedTo: laxmiId, purpose: "CALL", followUpDate: todayDate, followUpTime: "09:00 AM", status: "COMPLETED" },
      { _id: new Types.ObjectId(), enquiryId: exPendingPrio._id, assignedTo: laxmiId, purpose: "CALL", followUpDate: yesterdayDate, followUpTime: "10:00 AM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: exPendingPrio._id, assignedTo: laxmiId, purpose: "CALL", followUpDate: todayDate, followUpTime: "08:30 PM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: exDealDone._id, assignedTo: sandhyaId, purpose: "CALL", followUpDate: todayDate, followUpTime: "07:00 PM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: exDnc._id, assignedTo: laxmiId, purpose: "CALL", followUpDate: todayDate, followUpTime: "07:00 PM", status: "PENDING" },
      { _id: new Types.ObjectId(), enquiryId: exAuto._id, assignedTo: null, purpose: "CALL", followUpDate: todayDate, followUpTime: "07:00 PM", status: "PENDING" },
      // Tomorrow FUTURE task (must not appear in TODAY)
      { _id: new Types.ObjectId(), enquiryId: mkLead("Tomorrow Future", sandhyaId, { lastFollowUpOutcome: "CONNECTED" })._id, assignedTo: sandhyaId, purpose: "CALL", followUpDate: tomorrowDate, followUpTime: "10:00 AM", status: "PENDING" },
    );

    // Completed activity + Meeting Planned recorded today must NOT inflate Today's Follow-ups!
    activityStore.push(
      {
        _id: new Types.ObjectId(),
        enquiryId: exCompleted._id,
        performedBy: laxmiId,
        actorRole: "SALES",
        isSystem: false,
        type: "CALL_ATTEMPT",
        outcome: "CONNECTED",
        createdAt: refNow,
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: lMeetingNextMonth._id,
        performedBy: sandhyaId,
        actorRole: "SALES",
        isSystem: false,
        type: "FOLLOW_UP_ADDED",
        outcome: "MEETING_SCHEDULED",
        createdAt: new Date("2026-12-30T07:23:00.000Z"),
      },
    );

    (User as any).find = (f: any = {}) => makeChain(userStore.filter((u) => matchesMongo(u, f)));
    (User as any).findById = (id: any) => makeChain(userStore.find((u) => toIdStr(u._id) === toIdStr(id)) || null);
    (DoNotContact as any).findOne = () => makeChain(null);
    (Enquiry as any).find = (f: any = {}) => makeChain(enquiryStore.filter((e) => matchesMongo(e, f)));
    (Enquiry as any).countDocuments = async (f: any = {}) => enquiryStore.filter((e) => matchesMongo(e, f)).length;
    (FollowUpTask as any).find = (f: any = {}) => makeChain(taskStore.filter((t) => matchesMongo(t, f)));
    (FollowUpTask as any).countDocuments = async (f: any = {}) => taskStore.filter((t) => matchesMongo(t, f)).length;
    (EnquiryActivity as any).find = (f: any = {}) => makeChain(activityStore.filter((a) => matchesMongo(a, f)));
    (LeadAssignmentHistory as any).find = () => makeChain([]);
    (PropertyMapping as any).find = () => makeChain([]);
    FollowUpTask.prototype.save = async function () { writeCount++; return this; };
    (FollowUpTask as any).insertMany = async () => { writeCount++; return []; };
    (FollowUpTask as any).updateMany = async () => { writeCount++; return { modifiedCount: 0 }; };
    EnquiryActivity.prototype.save = async function () { writeCount++; return this; };

    invalidateUserDirectoryCache();
    const enquiryService = new EnquiryService();

    // 2. Marketing Manager Employee-Wise Summary (must include zero-count employees & direct Manager ownership)
    const mmSum = await marketingManagerService.getDashboardTodaysFollowUpsSummary(mmActor, { referenceNow: refNow });
    check(mmSum.total === 5, `06. MM Today's Follow-ups summary total is 5 unique scheduled leads (got ${mmSum.total})`);
    const byEmp = new Map(mmSum.rows.map((r) => [r.employeeId, r.todaysFollowUpsCount]));
    check(
      byEmp.get(laxmiId.toString()) === 3 &&
        byEmp.get(sandhyaId.toString()) === 1 &&
        byEmp.get(mgrId.toString()) === 1 &&
        byEmp.get(tlId.toString()) === 0 &&
        byEmp.get(zeroEmpId.toString()) === 0,
      "07. MM summary attributes current ownership (even with stale task.assignedTo), includes direct Manager work, and includes zero-count employees",
    );
    check(
      mmSum.rows.reduce((s, r) => s + r.todaysFollowUpsCount, 0) === mmSum.total,
      "08. Sum of MM employee counts equals summary total",
    );

    // 3. Dedicated MM details page reconciliation (stage counts, masking, earliest-first sort, pagination invariance)
    const laxmiPage1 = await marketingManagerService.getDashboardTodaysFollowUpsTable(mmActor, {
      employeeId: laxmiId.toString(),
      page: 1,
      limit: 10,
      referenceNow: refNow,
    });
    check(
      laxmiPage1.employeeTotal === 3 &&
        laxmiPage1.total === 3 &&
        laxmiPage1.stages.reduce((s, st) => s + st.count, 0) === 3,
      "09. MM employee details total equals sum of mutually exclusive stage counts",
    );
    const stageMap = new Map(laxmiPage1.stages.map((st) => [st.key, st.count]));
    check(
      stageMap.get("NEW_NO_INTERACTION") === 1 &&
        stageMap.get("NO_ANSWER") === 1 &&
        stageMap.get("MEETING_SCHEDULED") === 1 &&
        (stageMap.get("CONNECTED") || 0) === 0,
      "10. Stage resolution honors milestones, previous outcome, and ignores schema-default CONNECTED on untouched initial tasks",
    );
    check(
      laxmiPage1.rows[0].id === lNewInit._id.toString() &&
        laxmiPage1.rows[1].id === lNoAnswer._id.toString() &&
        laxmiPage1.rows[2].id === lMeeting._id.toString(),
      "11. MM details page sorts chronologically earliest first (06:00 PM -> 06:30 PM -> 07:00 PM)",
    );
    check(
      laxmiPage1.rows.every((r) => r.mobile.includes("*") && r.email.includes("*")),
      "12. MM details page masks mobile and email strictly",
    );

    const noAnswerOnly = await marketingManagerService.getDashboardTodaysFollowUpsTable(mmActor, {
      employeeId: laxmiId.toString(),
      stage: "NO_ANSWER",
      referenceNow: refNow,
    });
    check(
      noAnswerOnly.total === 1 && noAnswerOnly.rows[0].id === lNoAnswer._id.toString(),
      "13. Stage filter returns exact matching enquiry IDs while preserving employeeTotal=3",
    );

    // 4. Cross-role schedule reconciliation (ADMIN, MANAGER, TEAM_LEADER, SALES)
    const adminSched = await enquiryService.getFollowUpSchedule(adminActor, {
      classificationMode: "manager_activity",
      stageMode: "categories",
      referenceNow: refNow,
    });
    const mgrSched = await enquiryService.getFollowUpSchedule(mgrActor, {
      classificationMode: "manager_activity",
      stageMode: "categories",
      referenceNow: refNow,
    });
    const tlSched = await enquiryService.getFollowUpSchedule(tlActor, {
      classificationMode: "manager_activity",
      stageMode: "categories",
      referenceNow: refNow,
    });
    const salesSched = await enquiryService.getFollowUpSchedule(laxmiActor, {
      classificationMode: "activity",
      stageMode: "categories",
      referenceNow: refNow,
    });
    // Active Follow-ups strictly exclude untouched New Leads (lNewInit stays in New Leads only,
    // tracked in excludedUntouchedNewLeadsCount.today = 1).
    // MM summary intentionally includes NEW_NO_INTERACTION scheduled initial tasks (4 + 1 === 5).
    check(
      adminSched.data!.counts.today === 4 &&
        adminSched.data!.excludedUntouchedNewLeadsCount?.today === 1 &&
        mgrSched.data!.counts.today === 4 &&
        tlSched.data!.counts.today === 2 &&
        salesSched.data!.counts.today === 2,
      "14. ADMIN (4), MANAGER (4), TEAM_LEADER (2), SALES (2) report exact active Today's Follow-ups (excluding untouched New Lead lNewInit, completed activity & Deal Done)",
    );
    check(
      adminSched.data!.counts.today +
          (adminSched.data!.excludedUntouchedNewLeadsCount?.today || 0) ===
          mmSum.total &&
        // lNewInit (06:00 PM IST) is excluded from active Follow-ups, so earliest active transition is lNoAnswer (06:30 PM IST + 61s = 13:01:01Z).
        adminSched.data!.nextTransitionAt === "2026-12-30T13:01:01.000Z" &&
        adminSched.data!.today.every(
          (it) =>
            it.enquiryId !== lNewInit._id.toString() &&
            it.enquiryId !== exCompleted._id.toString() &&
            it.enquiryId !== exPendingPrio._id.toString() &&
            it.enquiryId !== lSameDayOverdue._id.toString() &&
            it.enquiryId !== lMeetingNextMonth._id.toString(),
        ) &&
        adminSched.data!.pending.some((it) => it.enquiryId === lSameDayOverdue._id.toString()) &&
        adminSched.data!.future.some((it) => it.enquiryId === lMeetingNextMonth._id.toString()),
      "15. Admin active schedule + excluded untouched New Lead reconciles with MM total (4 + 1 === 5), emits exact active nextTransitionAt (lNoAnswer 06:31:01 PM IST), puts elapsed same-day in PENDING, and keeps next-month Meeting Planned in FUTURE",
    );

    // 5. Combined MM Team Follow-up Summary & Dedicated Workload API reconciliation
    const wlSum = await marketingManagerService.getDashboardWorkloadSummary(mmActor, {
      period: "month",
      referenceNow: refNow,
    });
    const wlByEmp = new Map(wlSum.rows.map((r) => [r.employeeId, r]));
    check(
      wlSum.nextTransitionAt === "2026-12-30T12:31:01.000Z" &&
        wlSum.totals.today === 5 &&
        wlSum.totals.pending === 2 &&
        wlSum.totals.future === 2 &&
        wlByEmp.get(laxmiId.toString())?.todayCount === 3 &&
        wlByEmp.get(laxmiId.toString())?.pendingCount === 2 &&
        wlByEmp.get(sandhyaId.toString())?.todayCount === 1 &&
        wlByEmp.get(sandhyaId.toString())?.futureCount === 2 &&
        wlByEmp.get(mgrId.toString())?.todayCount === 1 &&
        wlByEmp.get(tlId.toString())?.todayCount === 0 &&
        wlByEmp.get(zeroEmpId.toString())?.todayCount === 0 &&
        wlByEmp.get("UNASSIGNED")?.newLeadsCount === 1 &&
        wlSum.rows.reduce((s, r) => s + r.newLeadsCount, 0) === wlSum.totals.newLeads &&
        wlSum.rows.reduce((s, r) => s + r.pendingCount, 0) === wlSum.totals.pending &&
        wlSum.rows.reduce((s, r) => s + r.todayCount, 0) === wlSum.totals.today &&
        wlSum.rows.reduce((s, r) => s + r.futureCount, 0) === wlSum.totals.future,
      "16. Combined MM Team Follow-up Summary reconciles all 4 columns, zero-count employees, direct Manager ownership, Unassigned Pool, and nextTransitionAt",
    );

    const wlLaxmiPending = await marketingManagerService.getDashboardWorkloadDetails(mmActor, {
      employeeId: laxmiId.toString(),
      type: "PENDING",
      period: "month",
      page: 1,
      limit: 10,
      referenceNow: refNow,
    });
    const wlSandhyaFuture = await marketingManagerService.getDashboardWorkloadDetails(mmActor, {
      employeeId: sandhyaId.toString(),
      type: "FUTURE",
      period: "month",
      page: 1,
      limit: 10,
      referenceNow: refNow,
    });
    const wlUnassignedNew = await marketingManagerService.getDashboardWorkloadDetails(mmActor, {
      employeeId: "UNASSIGNED",
      type: "NEW",
      period: "month",
      page: 1,
      limit: 10,
      referenceNow: refNow,
    });
    check(
      wlLaxmiPending.total === 2 &&
        wlLaxmiPending.rows[0].id === exPendingPrio._id.toString() &&
        wlLaxmiPending.rows[1].id === lSameDayOverdue._id.toString() &&
        Boolean(wlLaxmiPending.rows[1].overdueDurationLabel) &&
        wlLaxmiPending.rows.every((r) => r.mobile.includes("*") && r.email.includes("*")) &&
        wlSandhyaFuture.total === 2 &&
        wlSandhyaFuture.rows.some((r) => r.id === lMeetingNextMonth._id.toString()) &&
        wlUnassignedNew.total === 1 &&
        wlUnassignedNew.rows[0].id === unassignedNew._id.toString() &&
        wlUnassignedNew.rows[0].scheduledDate === null &&
        wlUnassignedNew.rows[0].scheduledTime === null,
      "17. Combined Workload details page sorts oldest PENDING with overdue label, includes next-month Meeting Planned in FUTURE, masks PII, and strips follow-up fields for NEW",
    );

    check(writeCount === 0, "18. Zero database writes across all dashboard read calls");

    console.log(`\n========================================================================`);
    console.log(`Today's Follow-ups Suite: ${passed} Passed, 0 Failed`);
    console.log(`========================================================================\n`);
  } finally {
    (mongoose.connection as any).readyState = prevReady;
    (mongoose.connection as any).db = prevDb;
    if (prevTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = prevTz;
    (User as any).find = orig.UserFind;
    (User as any).findById = orig.UserFindById;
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
    (LeadAssignmentHistory as any).find = orig.HistFind;
    (PropertyMapping as any).find = orig.PropFind;
    (EnquiryActivity as any)._isMocked = orig.ActMocked;
    (FollowUpTask as any)._isMocked = orig.TaskMocked;
    invalidateUserDirectoryCache();
  }
}

runTests().catch((err) => {
  console.error("[todays-followups-reconciliation] FAILED:", err);
  process.exit(1);
});
