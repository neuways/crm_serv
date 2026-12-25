/**
 * Neuways CRM - Mandatory Follow-up Date & Time Validation Backend Regression Suite
 *
 * Tests all 4 roles (ADMIN, MANAGER, TEAM_LEADER, SALES), all 16 follow-up outcomes,
 * direct API/schema bypass prevention, zero DB/notification/job side effects on failure,
 * automatic exact server IST timestamp for NO_ANSWER / SWITCHED_OFF & closures,
 * DEAL_DONE completion vs submission timestamp separation, and hierarchy-scoped
 * Team Performance drilldown visibility.
 */

import mongoose, { Types } from "mongoose";
import { Enquiry } from "../models/enquiry.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { User } from "../models/user.model.js";
import { DoNotContact } from "../models/index.js";
import { EnquiryService } from "../services/enquiry.service.js";
import { TeamPerformanceService } from "../services/team-performance.service.js";
import { notificationService } from "../services/notification.service.js";
import { notificationJobService } from "../services/notification-job.service.js";
import {
  createFollowUpSchema,
  updateTaskStatusSchema,
} from "../controllers/enquiry.controller.js";
import {
  validateOutcomeSchedulePolicy,
  validateFutureDateTime,
  validateDealCompletionDateTime,
  VALIDATION_MESSAGES,
} from "../utils/followUpValidation.js";
import { getZonedDateTimeParts, shiftCalendarDateKey } from "../utils/followUpSchedule.js";
import type { AuthUser } from "../types/auth.types.js";
import type { FollowUpOutcome } from "../models/enquiry.model.js";

let passed = 0;

function check(cond: boolean, label: string) {
  if (!cond) {
    console.error(`[FAIL] ${label}`);
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`[PASS] ${label}`);
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function matchesMockFilter(doc: any, filter: any): boolean {
  if (!filter || typeof filter !== "object") return true;
  for (const [k, v] of Object.entries(filter)) {
    if (k === "$or" && Array.isArray(v)) {
      if (!v.some((sub) => matchesMockFilter(doc, sub))) return false;
      continue;
    }
    if (k === "$and" && Array.isArray(v)) {
      if (!v.every((sub) => matchesMockFilter(doc, sub))) return false;
      continue;
    }
    const rawVal = k.includes(".")
      ? k.split(".").reduce((acc: any, part) => (acc ? acc[part] : undefined), doc)
      : doc[k];
    if (v && typeof v === "object" && !(v instanceof Types.ObjectId) && !(v instanceof Date)) {
      if ("$in" in v && Array.isArray((v as any).$in)) {
        const s = rawVal?.toString?.() ?? rawVal;
        if (!(v as any).$in.some((item: any) => (item?.toString?.() ?? item) === s)) return false;
      }
      if ("$ne" in v) {
        const s = rawVal?.toString?.() ?? rawVal;
        const cmp = (v as any).$ne?.toString?.() ?? (v as any).$ne;
        if (s === cmp) return false;
      }
      if ("$exists" in v) {
        if ((rawVal !== undefined) !== Boolean((v as any).$exists)) return false;
      }
      continue;
    }
    const s = rawVal?.toString?.() ?? rawVal;
    const target = (v as any)?.toString?.() ?? v;
    if (s !== target) return false;
  }
  return true;
}

function makeChain(items: any[]) {
  const chain: any = {
    select() { return chain; },
    sort() { return chain; },
    skip() { return chain; },
    limit() { return chain; },
    populate() { return chain; },
    lean() { return Promise.resolve(items); },
    then(resolve: any, reject: any) { return Promise.resolve(items).then(resolve, reject); },
    catch(reject: any) { return Promise.resolve(items).catch(reject); },
  };
  return chain;
}

function makeOneChain(item: any) {
  const chain: any = {
    select() { return chain; },
    sort() { return chain; },
    populate() { return chain; },
    lean() { return Promise.resolve(item); },
    then(resolve: any, reject: any) { return Promise.resolve(item).then(resolve, reject); },
    catch(reject: any) { return Promise.resolve(item).catch(reject); },
  };
  return chain;
}

async function runTests() {
  console.log("========================================================================");
  console.log("Neuways CRM - Mandatory Follow-up Date & Time Validation Backend Tests");
  console.log("========================================================================\n");

  const now = new Date();
  const istNow = getZonedDateTimeParts(now, "Asia/Kolkata");
  const tomorrowKey = shiftCalendarDateKey(istNow.dateKey, 1);
  const yesterdayKey = shiftCalendarDateKey(istNow.dateKey, -1);
  const futureTime = "15:30";
  const pastTimeToday =
    istNow.minuteOfDay > 10
      ? `${pad2(Math.floor((istNow.minuteOfDay - 5) / 60))}:${pad2((istNow.minuteOfDay - 5) % 60)}`
      : null;

  // ------------------------------------------------------------------
  // 1. Unit tests for centralized followUpValidation utility
  // ------------------------------------------------------------------
  const manualOutcomes: FollowUpOutcome[] = [
    "CONNECTED",
    "DETAILS_SHARED",
    "CALL_BACK_REQUESTED",
    "MEETING_SCHEDULED",
    "SITE_VISIT_PLANNED",
    "MEETING_DONE",
    "SITE_VISIT_COMPLETED",
    "NEGOTIATION",
    "OTHER",
  ];

  for (const outcome of manualOutcomes) {
    const missBoth = validateOutcomeSchedulePolicy({ outcome, now });
    check(!missBoth.ok && missBoth.statusCode === 400 && missBoth.message === VALIDATION_MESSAGES.MISSING_NEXT_DATETIME, `Manual outcome ${outcome}: missing date & time rejected (400)`);

    const dateOnly = validateOutcomeSchedulePolicy({ outcome, nextFollowUpDate: tomorrowKey, nextFollowUpTime: "", now });
    check(!dateOnly.ok && dateOnly.statusCode === 400 && dateOnly.field === "nextFollowUpTime", `Manual outcome ${outcome}: date without time rejected`);

    const timeOnly = validateOutcomeSchedulePolicy({ outcome, nextFollowUpDate: "", nextFollowUpTime: futureTime, now });
    check(!timeOnly.ok && timeOnly.statusCode === 400 && timeOnly.field === "nextFollowUpDate", `Manual outcome ${outcome}: time without date rejected`);

    const nullVals = validateOutcomeSchedulePolicy({ outcome, nextFollowUpDate: null, nextFollowUpTime: null, now });
    check(!nullVals.ok && nullVals.statusCode === 400, `Manual outcome ${outcome}: null date/time rejected`);

    const badDate = validateOutcomeSchedulePolicy({ outcome, nextFollowUpDate: "2026-02-30", nextFollowUpTime: futureTime, now });
    check(!badDate.ok && badDate.statusCode === 400 && badDate.code === "INVALID_DATE", `Manual outcome ${outcome}: invalid calendar date rejected`);

    const badTime = validateOutcomeSchedulePolicy({ outcome, nextFollowUpDate: tomorrowKey, nextFollowUpTime: "25:99", now });
    check(!badTime.ok && badTime.statusCode === 400 && badTime.code === "INVALID_TIME", `Manual outcome ${outcome}: invalid time format rejected`);

    const pastDate = validateOutcomeSchedulePolicy({ outcome, nextFollowUpDate: yesterdayKey, nextFollowUpTime: "10:00", now });
    check(!pastDate.ok && pastDate.statusCode === 400 && pastDate.message === VALIDATION_MESSAGES.PAST_NEXT_DATETIME, `Manual outcome ${outcome}: past date rejected`);

    if (pastTimeToday) {
      const pastToday = validateOutcomeSchedulePolicy({ outcome, nextFollowUpDate: istNow.dateKey, nextFollowUpTime: pastTimeToday, now });
      check(!pastToday.ok && pastToday.statusCode === 400 && pastToday.code === "PAST_NEXT_DATETIME", `Manual outcome ${outcome}: past time today rejected`);
    }

    const okFuture = validateOutcomeSchedulePolicy({ outcome, nextFollowUpDate: tomorrowKey, nextFollowUpTime: futureTime, now });
    check(okFuture.ok && okFuture.mode === "MANUAL_FUTURE" && okFuture.nextFollowUpDateKey === tomorrowKey && okFuture.nextFollowUpTime === futureTime, `Manual outcome ${outcome}: valid future date & time accepted`);
  }

  for (const autoOutcome of ["NO_ANSWER", "SWITCHED_OFF"] as FollowUpOutcome[]) {
    const res = validateOutcomeSchedulePolicy({
      outcome: autoOutcome,
      nextFollowUpDate: yesterdayKey,
      nextFollowUpTime: "09:00",
      now,
    });
    const expectedRetryUtc = new Date(now.getTime() + 60 * 60_000);
    const expectedRetryParts = getZonedDateTimeParts(expectedRetryUtc, "Asia/Kolkata");
    const expectedRetryTime = `${pad2(expectedRetryParts.hour)}:${pad2(expectedRetryParts.minute)}`;
    check(
      res.ok &&
        res.mode === "AUTO_CURRENT" &&
        res.nextFollowUpDateKey === expectedRetryParts.dateKey &&
        res.nextFollowUpTime === expectedRetryTime &&
        Boolean(res.nextFollowUpUtc),
      `Auto +1h outcome ${autoOutcome}: ignores manipulated past date and computes serverNow + 60m (${expectedRetryParts.dateKey} ${expectedRetryTime})`,
    );
  }

  for (const closureOutcome of ["NOT_INTERESTED", "JUNK", "DEAL_LOST", "BOOKED_OUTER_SIDE"] as FollowUpOutcome[]) {
    const res = validateOutcomeSchedulePolicy({ outcome: closureOutcome, now });
    check(res.ok && res.mode === "CLOSURE_CURRENT" && !res.nextFollowUpDateKey && !res.nextFollowUpTime, `Closure outcome ${closureOutcome}: accepted without manual date/time and sets no next follow-up`);
  }

  // DEAL_DONE checks
  check(!validateDealCompletionDateTime({ rawDate: "", rawTime: "", now }).ok, "DEAL_DONE: missing date & time rejected");
  check(!validateDealCompletionDateTime({ rawDate: yesterdayKey, rawTime: "", now }).ok, "DEAL_DONE: date without time rejected");
  check(!validateDealCompletionDateTime({ rawDate: "", rawTime: "10:00", now }).ok, "DEAL_DONE: time without date rejected");
  const dealFuture = validateDealCompletionDateTime({ rawDate: tomorrowKey, rawTime: "10:00", now });
  check(!dealFuture.ok && dealFuture.message === VALIDATION_MESSAGES.FUTURE_DEAL_DATETIME, "DEAL_DONE: future completion date rejected");
  const dealPastOk = validateDealCompletionDateTime({ rawDate: yesterdayKey, rawTime: "11:15", now });
  check(dealPastOk.ok && dealPastOk.dateKey === yesterdayKey && dealPastOk.time24 === "11:15", "DEAL_DONE: past completion timestamp accepted");
  const currentTimeStr = `${pad2(istNow.hour)}:${pad2(istNow.minute)}`;
  const dealNowOk = validateDealCompletionDateTime({ rawDate: istNow.dateKey, rawTime: currentTimeStr, now });
  check(dealNowOk.ok && dealNowOk.dateKey === istNow.dateKey, "DEAL_DONE: current minute completion timestamp accepted");

  // ------------------------------------------------------------------
  // 2. Direct Zod schema bypass checks (createFollowUpSchema & updateTaskStatusSchema)
  // ------------------------------------------------------------------
  const badCreateParsed = createFollowUpSchema.safeParse({
    purpose: "CALL",
    followUpDate: tomorrowKey,
    followUpTime: "10:00",
    notes: "Attempt without next date",
    outcome: "CONNECTED",
  });
  check(!badCreateParsed.success, "createFollowUpSchema blocks CONNECTED without nextFollowUpDate/Time");

  const okCreateNoAnswer = createFollowUpSchema.safeParse({
    purpose: "CALL",
    followUpDate: istNow.dateKey,
    followUpTime: currentTimeStr,
    notes: "No answer attempt",
    outcome: "NO_ANSWER",
  });
  check(okCreateNoAnswer.success, "createFollowUpSchema allows NO_ANSWER without manual next date/time");

  const badCreateDeal = createFollowUpSchema.safeParse({
    purpose: "CALL",
    followUpDate: istNow.dateKey,
    followUpTime: currentTimeStr,
    notes: "Deal done without date",
    outcome: "DEAL_DONE",
  });
  check(!badCreateDeal.success, "createFollowUpSchema blocks DEAL_DONE without completion date/time");

  const badReschedule = updateTaskStatusSchema.safeParse({
    status: "RESCHEDULED",
    rescheduledDate: yesterdayKey,
    rescheduledTime: "10:00",
  });
  check(!badReschedule.success, "updateTaskStatusSchema blocks RESCHEDULED to past date");

  // ------------------------------------------------------------------
  // 3. Full Service Integration with Mocked Mongo & Notifications
  // ------------------------------------------------------------------
  const prevReadyState = mongoose.connection.readyState;
  const origEnvTz = process.env.CRM_TIMEZONE;
  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquirySave = Enquiry.prototype.save;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskFindOne = (FollowUpTask as any).findOne;
  const origTaskFindById = (FollowUpTask as any).findById;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origDispatch = (notificationService as any).dispatchCrmEvent;
  const origNextNotif = (notificationService as any).notifyNextFollowUpScheduled;
  const origScheduleJobs = (notificationJobService as any).scheduleJobsForTask;
  const origCancelJobs = (notificationJobService as any).cancelJobsForTask;

  const enquiryStore: any[] = [];
  const taskStore: any[] = [];
  const activityStore: any[] = [];
  const dispatchCalls: any[] = [];
  const nextNotifCalls: any[] = [];
  const scheduleJobCalls: any[] = [];
  const cancelJobCalls: any[] = [];

  try {
    process.env.CRM_TIMEZONE = "Asia/Kolkata";
    (mongoose.connection as any).readyState = 1;

    (notificationService as any).dispatchCrmEvent = async (arg: any) => { dispatchCalls.push(arg); };
    (notificationService as any).notifyNextFollowUpScheduled = async (arg: any) => { nextNotifCalls.push(arg); };
    (notificationJobService as any).scheduleJobsForTask = async (arg: any) => { scheduleJobCalls.push(arg); };
    (notificationJobService as any).cancelJobsForTask = async (id: any, reason: any) => { cancelJobCalls.push({ id, reason }); };

    const adminId = new Types.ObjectId();
    const mgrId = new Types.ObjectId();
    const otherMgrId = new Types.ObjectId();
    const tlId = new Types.ObjectId();
    const salesId = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: "Admin", email: "admin@test.local", role: "ADMIN" };
    const mgrActor: AuthUser = { id: mgrId.toString(), name: "Manager A", email: "mgra@test.local", role: "MANAGER" };
    const otherMgrActor: AuthUser = { id: otherMgrId.toString(), name: "Manager B", email: "mgrb@test.local", role: "MANAGER" };
    const tlActor: AuthUser = { id: tlId.toString(), name: "TL A", email: "tla@test.local", role: "TEAM_LEADER" };
    const salesActor: AuthUser = { id: salesId.toString(), name: "Sales A", email: "salesa@test.local", role: "SALES" };

    const users = [
      { _id: adminId, id: adminId.toString(), name: "Admin", email: "admin@test.local", role: "ADMIN", isActive: true },
      { _id: mgrId, id: mgrId.toString(), name: "Manager A", email: "mgra@test.local", role: "MANAGER", isActive: true },
      { _id: otherMgrId, id: otherMgrId.toString(), name: "Manager B", email: "mgrb@test.local", role: "MANAGER", isActive: true },
      { _id: tlId, id: tlId.toString(), name: "TL A", email: "tla@test.local", role: "TEAM_LEADER", managerId: mgrId, isActive: true },
      { _id: salesId, id: salesId.toString(), name: "Sales A", email: "salesa@test.local", role: "SALES", managerId: tlId, isActive: true },
    ];

    let enquirySaveCount = 0;
    const attachEnquiryMethods = (doc: any) => {
      doc.populate = async function () { return this; };
      doc.save = async function () {
        enquirySaveCount++;
        const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
        if (idx >= 0) enquiryStore[idx] = this;
        else enquiryStore.push(this);
        return this;
      };
      doc.toObject = function () { return { ...this }; };
      return doc;
    };

    const seedLead = (overrides: any = {}) => {
      const id = new Types.ObjectId();
      const doc = attachEnquiryMethods({
        _id: id,
        id: id.toString(),
        name: "Test Customer",
        mobile: "9876543210",
        normalizedMobile: "9876543210",
        projectName: "Neuways Heights",
        status: "ACTIVE",
        isActive: true,
        isDoNotContact: false,
        assignedTo: salesId,
        managerId: mgrId,
        teamLeaderId: tlId,
        createdById: adminId,
        createdByName: "Admin",
        currentStage: "FOLLOW_UP",
        journeyProgress: 0,
        journeyMilestones: [],
        createdAt: new Date(Date.now() - 86400_000),
        updatedAt: new Date(Date.now() - 86400_000),
        ...overrides,
      });
      enquiryStore.push(doc);
      return doc;
    };

    (User as any).find = (filter: any = {}) => makeChain(users.filter((u) => matchesMockFilter(u, filter)));
    (User as any).findById = (id: any) => makeOneChain(users.find((u) => u._id.toString() === id?.toString?.()) || null);
    (DoNotContact as any).findOne = () => makeOneChain(null);
    (Enquiry as any).find = (filter: any = {}) => makeChain(enquiryStore.filter((e) => matchesMockFilter(e, filter)));
    (Enquiry as any).findById = (id: any) => makeOneChain(enquiryStore.find((e) => e._id.toString() === id?.toString?.()) || null);
    (FollowUpTask as any).find = (filter: any = {}) => makeChain(taskStore.filter((t) => matchesMockFilter(t, filter)));
    (FollowUpTask as any).findOne = (filter: any = {}) => makeOneChain(taskStore.find((t) => matchesMockFilter(t, filter)) || null);
    (FollowUpTask as any).findById = (id: any) => makeOneChain(taskStore.find((t) => t._id.toString() === id?.toString?.()) || null);
    (EnquiryActivity as any).find = (filter: any = {}) => makeChain(activityStore.filter((a) => matchesMockFilter(a, filter)));

    Enquiry.prototype.save = async function () {
      enquirySaveCount++;
      const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
      if (idx >= 0) enquiryStore[idx] = this;
      else enquiryStore.push(this);
      return this;
    };
    FollowUpTask.prototype.save = async function () {
      if (!this._id) this._id = new Types.ObjectId();
      const idx = taskStore.findIndex((t) => t._id.toString() === this._id.toString());
      if (idx >= 0) taskStore[idx] = this;
      else taskStore.push(this);
      return this;
    };
    EnquiryActivity.prototype.save = async function () {
      if (!this._id) this._id = new Types.ObjectId();
      if (!this.createdAt) this.createdAt = new Date();
      activityStore.push(this);
      return this;
    };

    const service = new EnquiryService();

    // Test Case 18: Zero DB/notification/task side effects on failed validation across ALL 4 roles
    for (const actor of [adminActor, mgrActor, tlActor, salesActor]) {
      const lead = seedLead();
      const savesBefore = enquirySaveCount;
      const tasksBefore = taskStore.length;
      const actsBefore = activityStore.length;
      const notifsBefore = dispatchCalls.length + nextNotifCalls.length;
      const jobsBefore = scheduleJobCalls.length;

      const failRes = await service.logQuickActivity(
        lead._id.toString(),
        { purpose: "CALL", outcome: "CONNECTED", notes: "Should fail without next schedule" },
        actor,
      );
      check(!failRes.success && failRes.statusCode === 400, `Role ${actor.role}: CONNECTED without date/time blocked via logQuickActivity`);
      check(
        enquirySaveCount === savesBefore &&
          taskStore.length === tasksBefore &&
          activityStore.length === actsBefore &&
          dispatchCalls.length + nextNotifCalls.length === notifsBefore &&
          scheduleJobCalls.length === jobsBefore,
        `Role ${actor.role}: failed validation causes ZERO side effects`,
      );
    }

    // Valid future follow-up saves and triggers FCM scheduler + notification once
    {
      const lead = seedLead();
      const beforeJobs = scheduleJobCalls.length;
      const beforeNextNotifs = nextNotifCalls.length;
      const okRes = await service.logQuickActivity(
        lead._id.toString(),
        {
          purpose: "CALL",
          outcome: "CONNECTED",
          notes: "Spoke with buyer, scheduled callback",
          nextFollowUpDate: tomorrowKey,
          nextFollowUpTime: futureTime,
        },
        salesActor,
      );
      check(okRes.success, "Valid future CONNECTED follow-up saves successfully");
      check(lead.nextFollowUpTime === futureTime, "Persists valid nextFollowUpTime");
      check(scheduleJobCalls.length === beforeJobs + 1, "Schedules FCM job once for future follow-up");
      check(nextNotifCalls.length === beforeNextNotifs + 1, "Sends next-follow-up notification once");
    }

    // NO_ANSWER & SWITCHED_OFF: unlimited attempts, exact server IST timestamp + auto +60m retry task & reminder
    {
      const lead = seedLead();
      const beforeActs = activityStore.length;

      const r1 = await service.logQuickActivity(lead._id.toString(), { purpose: "CALL", outcome: "NO_ANSWER", notes: "Attempt 1" }, salesActor);
      const r2 = await service.logQuickActivity(lead._id.toString(), { purpose: "CALL", outcome: "SWITCHED_OFF", notes: "Attempt 2" }, salesActor);
      const r3 = await service.logQuickActivity(lead._id.toString(), { purpose: "CALL", outcome: "NO_ANSWER", notes: "Attempt 3" }, salesActor);

      check(r1.success && r2.success && r3.success, "NO_ANSWER and SWITCHED_OFF allow unlimited attempts with no manual date/time");
      check(lead.status === "ACTIVE", "NO_ANSWER / SWITCHED_OFF never auto-close the lead");
      check(Boolean(lead.nextFollowUpDate && lead.nextFollowUpTime && lead.nextFollowUpAt), "NO_ANSWER / SWITCHED_OFF schedule automatic +1h nextFollowUpDate/Time/At");
      const activeAutoTasks = taskStore.filter(
        (t) =>
          t.enquiryId.toString() === lead._id.toString() &&
          ["PENDING", "IN_PROGRESS", "RESCHEDULED"].includes(t.status),
      );
      check(activeAutoTasks.length === 1, `NO_ANSWER / SWITCHED_OFF maintain exactly 1 active retry task across consecutive attempts (found ${activeAutoTasks.length})`);
      const expectedNextMs = (r3.activity?.createdAt ? new Date(r3.activity.createdAt).getTime() : Date.now()) + 60 * 60_000;
      const actualNextMs = new Date(lead.nextFollowUpAt).getTime();
      check(Math.abs(actualNextMs - expectedNextMs) <= 65_000, "NO_ANSWER / SWITCHED_OFF nextFollowUpAt is ~60 minutes after submission");
      check(scheduleJobCalls.length >= 1, "NO_ANSWER / SWITCHED_OFF schedule FCM reminder job for +1h retry task");
      check(activityStore.length === beforeActs + 3, "Every NO_ANSWER / SWITCHED_OFF attempt records its own history entry");
      const lastAct = activityStore[activityStore.length - 1];
      check(Boolean(lastAct.metadata?.recordedAt && lastAct.metadata?.recordedAtIst), "Activity records exact server timestamp and IST display string");
    }

    // Closure outcomes: NOT_INTERESTED, JUNK, DEAL_LOST, BOOKED_OUTER_SIDE
    for (const closureOutcome of ["NOT_INTERESTED", "JUNK", "DEAL_LOST", "BOOKED_OUTER_SIDE"] as FollowUpOutcome[]) {
      const lead = seedLead();
      const beforeJobs = scheduleJobCalls.length;
      const beforeActs = activityStore.length;
      const res = await service.logQuickActivity(
        lead._id.toString(),
        { purpose: "CALL", outcome: closureOutcome, notes: `Closed as ${closureOutcome}`, closureReason: "Other" },
        salesActor,
      );
      check(res.success, `Closure outcome ${closureOutcome} saves without manual date/time`);
      check(lead.status === "CLOSED", `Closure outcome ${closureOutcome} closes the lead`);
      check(lead.rejection?.rejectedAt instanceof Date, `Closure outcome ${closureOutcome} records server timestamp in rejection.rejectedAt`);
      check(!lead.nextFollowUpDate && !lead.nextFollowUpTime && !lead.nextFollowUpAt, `Closure outcome ${closureOutcome} does not set nextFollowUpDate/Time`);
      check(scheduleJobCalls.length === beforeJobs, `Closure outcome ${closureOutcome} creates zero follow-up reminders`);
      check(activityStore.length === beforeActs + 1, `Closure outcome ${closureOutcome} creates exactly one activity record (no duplicate)`);
    }

    // DEAL_DONE: rejects missing & future, saves valid past completion separately from submission timestamp
    {
      const lead = seedLead();
      const beforeSaves = enquirySaveCount;
      const missDeal = await service.logQuickActivity(
        lead._id.toString(),
        { purpose: "CALL", outcome: "DEAL_DONE", notes: "Missing date" },
        salesActor,
      );
      check(!missDeal.success && missDeal.statusCode === 400 && enquirySaveCount === beforeSaves, "DEAL_DONE without completion timestamp rejected with zero side effects");

      const futDeal = await service.logQuickActivity(
        lead._id.toString(),
        {
          purpose: "CALL",
          outcome: "DEAL_DONE",
          notes: "Future date",
          dealDoneDetails: { dealCompletionDate: tomorrowKey, dealCompletionTime: "10:00", isConfirmed: true },
        },
        salesActor,
      );
      check(!futDeal.success && futDeal.statusCode === 400 && enquirySaveCount === beforeSaves, "DEAL_DONE with future completion timestamp rejected with zero side effects");

      const validDeal = await service.logQuickActivity(
        lead._id.toString(),
        {
          purpose: "CALL",
          outcome: "DEAL_DONE",
          notes: "Signed agreement yesterday",
          dealDoneDetails: {
            project: "Neuways Heights",
            propertyType: "3BHK",
            price: 8500000,
            size: "1650 sqft",
            isConfirmed: true,
            dealCompletionDate: yesterdayKey,
            dealCompletionTime: "16:45",
          },
        },
        salesActor,
      );
      check(validDeal.success, "Valid DEAL_DONE with past completion timestamp saves successfully");
      check(lead.dealDone?.dealCompletionDate === yesterdayKey && lead.dealDone?.dealCompletionTime === "16:45", "Stores exact deal completion date & time");
      check(lead.dealDone?.confirmedAt instanceof Date && lead.dealDone?.submittedAt instanceof Date, "Preserves confirmedAt and submittedAt separately");
      check(lead.dealDone.submittedAt.getTime() > lead.dealDone.confirmedAt.getTime(), "submittedAt is distinct from past confirmedAt");
      check(!lead.nextFollowUpDate && !lead.nextFollowUpTime, "DEAL_DONE sets no next follow-up reminder");

      // Manager & Admin can view dealCompletionAt in Team Performance drilldown; unrelated Manager is blocked
      const tpService = new TeamPerformanceService();
      const mgrDrilldown = await tpService.getEmployeeDrilldown(
        mgrActor,
        salesId.toString(),
        { metricType: "DEAL_DONE", period: "all", page: 1, limit: 10 },
      );
      check(
        Boolean(mgrDrilldown.leads?.some((r) => r.leadId === lead._id.toString() && Boolean(r.dealCompletionAt))),
        "Authorized Manager sees dealCompletionAt in Team Performance drilldown",
      );

      let unauthBlocked = false;
      try {
        await tpService.getEmployeeDrilldown(
          otherMgrActor,
          salesId.toString(),
          { metricType: "DEAL_DONE", period: "all", page: 1, limit: 10 },
        );
      } catch (err: any) {
        unauthBlocked = err?.statusCode === 403;
      }
      check(unauthBlocked, "Unauthorized Manager hierarchy access remains blocked (403)");
    }

    // saveWorkflowStep direct bypass check: Step 4 DEAL_DONE & Step 1 CONNECTED
    {
      const lead = seedLead({
        siteVisitPlan: { isCompleted: true, siteVisitAddress: "Site A", siteVisitDate: yesterdayKey, siteVisitTime: "11:00" },
        meetingPlan: { isCompleted: true, meetingPlace: "Office", meetingDate: yesterdayKey, meetingTime: "10:00" },
      });
      const step1Fail = await service.saveWorkflowStep(
        lead._id.toString(),
        { step: "FOLLOW_UP", purpose: "CALL", outcome: "CONNECTED", notes: "No next date" },
        salesActor,
      );
      check(!step1Fail.success && step1Fail.statusCode === 400, "saveWorkflowStep Step 1 blocks CONNECTED without future date/time");

      const step4Fail = await service.saveWorkflowStep(
        lead._id.toString(),
        {
          step: "DEAL_DONE",
          project: "Neuways Heights",
          propertyType: "Apartment",
          price: 9000000,
          size: "1800 sqft",
          isConfirmed: true,
        },
        salesActor,
      );
      check(!step4Fail.success && step4Fail.statusCode === 400, "saveWorkflowStep Step 4 blocks DEAL_DONE without completion date/time");
    }

    console.log(`\nALL ${passed} BACKEND VALIDATION REGRESSION ASSERTIONS PASSED.`);
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    if (origEnvTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = origEnvTz;
    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findById = origEnquiryFindById;
    Enquiry.prototype.save = origEnquirySave;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).findOne = origTaskFindOne;
    (FollowUpTask as any).findById = origTaskFindById;
    FollowUpTask.prototype.save = origTaskSave;
    (EnquiryActivity as any).find = origActivityFind;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (DoNotContact as any).findOne = origDncFindOne;
    (notificationService as any).dispatchCrmEvent = origDispatch;
    (notificationService as any).notifyNextFollowUpScheduled = origNextNotif;
    (notificationJobService as any).scheduleJobsForTask = origScheduleJobs;
    (notificationJobService as any).cancelJobsForTask = origCancelJobs;
  }
}

runTests().catch((err) => {
  console.error("Test suite failed:", err);
  process.exit(1);
});
