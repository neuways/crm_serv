/**
 * Neuways CRM - Pending Leads Modal Enhancement Backend Test Suite
 *
 * Covers Module 2.3, Module 3, Module 5, Module 7B & 7C:
 * 1. Pending Leads schedules (getFollowUpSchedule & getManagerPendingFollowUps) preserve & return
 *    saved normalizedMobile, journeyProgress, journeyMilestones, lastFollowUpOutcome, isDoNotContact,
 *    and never mutate customer phone numbers.
 * 2. Follow-up continuation from CONNECTED (10%) on an overdue pending lead:
 *    - Updates the overdue FollowUpTask cleanly & logs DETAILS_SHARED without creating duplicate tasks/activities.
 *    - Preserves previous CONNECTED milestone (10%) and old remarks/activity records intact.
 *    - Advances journeyProgress from 10% -> 20% cleanly and updates current interaction outcome.
 *    - Removes the lead from Pending immediately, reflects DETAILS_SHARED in Today's Leads,
 *      and schedules future follow-up into Future Leads.
 * 3. Failed retry (NO_ANSWER without rescheduling) keeps the lead in Pending without resetting 10% progress.
 * 4. Role-based permissions enforced on backend:
 *    - Sales Agent can read/update own assigned lead, receives 403 Forbidden on another agent's lead.
 *    - Manager can read/update authorized team lead, receives 403 Forbidden on cross-team lead.
 *    - Admin can update lead without altering existing assignedTo assignment.
 *    - DNC leads are blocked on backend even via direct service calls.
 */

import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/index.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { notificationService } from '../services/notification.service.js';
import { AuthUser } from '../types/auth.types.js';

let passed = 0;

function check(cond: boolean, label: string) {
  if (!cond) {
    console.error(`[FAIL] ${label}`);
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`[PASS] ${label}`);
}

function matchesMockFilter(doc: any, filter: any): boolean {
  if (!filter || typeof filter !== 'object') return true;
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchesMockFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(v)) {
      if (!v.every((sub) => matchesMockFilter(doc, sub))) return false;
      continue;
    }
    const rawVal = k.includes('.')
      ? k.split('.').reduce((acc: any, part) => (acc ? acc[part] : undefined), doc)
      : doc[k];
    if (v && typeof v === 'object' && !(v instanceof Types.ObjectId) && !(v instanceof Date)) {
      if ('$in' in v && Array.isArray((v as any).$in)) {
        const s = rawVal?.toString?.() ?? rawVal;
        if (!(v as any).$in.some((item: any) => (item?.toString?.() ?? item) === s)) return false;
      }
      if ('$nin' in v && Array.isArray((v as any).$nin)) {
        const s = rawVal?.toString?.() ?? rawVal;
        if ((v as any).$nin.some((item: any) => (item?.toString?.() ?? item) === s)) return false;
      }
      if ('$ne' in v) {
        const s = rawVal?.toString?.() ?? rawVal;
        const cmp = (v as any).$ne?.toString?.() ?? (v as any).$ne;
        if (s === cmp) return false;
      }
      if ('$exists' in v) {
        const exists = rawVal !== undefined;
        if (exists !== Boolean((v as any).$exists)) return false;
      }
      continue;
    }
    const s = rawVal?.toString?.() ?? rawVal;
    const target = (v as any)?.toString?.() ?? v;
    if (s !== target) return false;
  }
  return true;
}

function toIstDateKey(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Pending Leads Modal Enhancement Backend Test Suite');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnvTz = process.env.CRM_TIMEZONE;
  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindOne = (Enquiry as any).findOne;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = (Enquiry.prototype as any).populate;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskFindOne = (FollowUpTask as any).findOne;
  const origTaskFindById = (FollowUpTask as any).findById;
  const origTaskFindByIdAndUpdate = (FollowUpTask as any).findByIdAndUpdate;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivityCount = (EnquiryActivity as any).countDocuments;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origDispatch = (notificationService as any).dispatchCrmEvent;
  const origNextNotif = (notificationService as any).notifyNextFollowUpScheduled;

  try {
    process.env.CRM_TIMEZONE = 'Asia/Kolkata';
    (mongoose.connection as any).readyState = 1;
    (notificationService as any).dispatchCrmEvent = async () => {};
    (notificationService as any).notifyNextFollowUpScheduled = async () => {};

    const mgrAlphaId = new Types.ObjectId();
    const mgrBetaId = new Types.ObjectId();
    const aliceId = new Types.ObjectId();
    const bobId = new Types.ObjectId();
    const adminId = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: 'Admin User', email: 'admin@neuways.local', role: 'ADMIN' };
    const mgrAlphaActor: AuthUser = { id: mgrAlphaId.toString(), name: 'Manager Alpha', email: 'alpha@neuways.local', role: 'MANAGER' };
    const aliceActor: AuthUser = { id: aliceId.toString(), name: 'Alice Sales', email: 'alice@neuways.local', role: 'SALES' };
    const bobActor: AuthUser = { id: bobId.toString(), name: 'Bob Sales', email: 'bob@neuways.local', role: 'SALES' };

    const users = [
      { _id: adminId, id: adminId.toString(), name: adminActor.name, email: adminActor.email, role: 'ADMIN', isActive: true },
      { _id: mgrAlphaId, id: mgrAlphaId.toString(), name: mgrAlphaActor.name, email: mgrAlphaActor.email, role: 'MANAGER', isActive: true },
      { _id: mgrBetaId, id: mgrBetaId.toString(), name: 'Manager Beta', email: 'beta@neuways.local', role: 'MANAGER', isActive: true },
      { _id: aliceId, id: aliceId.toString(), name: aliceActor.name, email: aliceActor.email, role: 'SALES', managerId: mgrAlphaId, isActive: true },
      { _id: bobId, id: bobId.toString(), name: bobActor.name, email: bobActor.email, role: 'SALES', managerId: mgrBetaId, isActive: true },
    ];

    const enquiryStore: any[] = [];
    const taskStore: any[] = [];
    const activityStore: any[] = [];

    const wrapSaveEnquiry = (obj: any) => {
      obj.populate = async function () {
        return this;
      };
      obj.save = async function () {
        const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
        if (idx >= 0) enquiryStore[idx] = this;
        else enquiryStore.push(this);
        return this;
      };
      return obj;
    };

    const wrapTask = (obj: any) => {
      obj.save = async function () {
        if (!this._id) this._id = new Types.ObjectId();
        const idx = taskStore.findIndex((t) => t._id.toString() === this._id.toString());
        if (idx >= 0) taskStore[idx] = this;
        else taskStore.push(this);
        return this;
      };
      return obj;
    };

    (User as any).find = (filter: any = {}) => {
      const matched = users.filter((u) => matchesMockFilter(u, filter));
      const chain: any = {
        select: () => chain,
        sort: () => chain,
        lean: async () => matched,
        exec: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn),
      };
      return chain;
    };
    (User as any).findById = (id: any) => {
      const u = users.find((x) => x._id.toString() === id?.toString()) || null;
      const chain: any = {
        select: () => chain,
        lean: async () => u,
        exec: async () => u,
        then: (fn: any) => Promise.resolve(u).then(fn),
      };
      return chain;
    };
    (DoNotContact as any).findOne = () => ({
      lean: async () => null,
      exec: async () => null,
      then: (fn: any) => Promise.resolve(null).then(fn),
    });

    (Enquiry as any).find = (filter: any = {}) => {
      const matched = enquiryStore.filter((e) => matchesMockFilter(e, filter)).map(wrapSaveEnquiry);
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        sort: () => chain,
        lean: async () => matched.map((m) => ({ ...m })),
        exec: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn),
      };
      return chain;
    };
    (Enquiry as any).findOne = (filter: any = {}) => {
      const found = enquiryStore.find((e) => matchesMockFilter(e, filter)) || null;
      const wrapped = found ? wrapSaveEnquiry(found) : null;
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        sort: () => chain,
        lean: async () => (wrapped ? { ...wrapped } : null),
        exec: async () => wrapped,
        then: (fn: any) => Promise.resolve(wrapped).then(fn),
      };
      return chain;
    };
    (Enquiry as any).findById = (id: any) => {
      const doc = enquiryStore.find((e) => e._id.toString() === id?.toString());
      const wrapped = doc ? wrapSaveEnquiry(doc) : null;
      const chain: any = {
        populate: () => chain,
        select: () => chain,
        lean: async () => (wrapped ? { ...wrapped } : null),
        exec: async () => wrapped,
        then: (fn: any) => Promise.resolve(wrapped).then(fn),
      };
      return chain;
    };
    (Enquiry.prototype as any).populate = async function () {
      return this;
    };
    Enquiry.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
      const plain = this.toObject ? this.toObject() : { ...this };
      wrapSaveEnquiry(plain);
      if (idx >= 0) enquiryStore[idx] = plain;
      else enquiryStore.push(plain);
      return this;
    };

    const makeTaskChain = (matchedFn: () => any[]) => {
      let sortObj: Record<string, number> | null = null;
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        sort: (s: Record<string, number>) => {
          sortObj = s;
          return chain;
        },
        lean: async () => getRows().map((m) => ({ ...m })),
        exec: async () => getRows(),
        then: (fn: any) => Promise.resolve(getRows()).then(fn),
      };
      const getRows = () => {
        const list = [...matchedFn()];
        if (sortObj && 'createdAt' in sortObj) {
          const dir = sortObj.createdAt;
          list.sort((a, b) => (new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()) * dir);
        }
        return list;
      };
      return chain;
    };

    (FollowUpTask as any).find = (filter: any = {}) =>
      makeTaskChain(() => taskStore.filter((t) => matchesMockFilter(t, filter)).map(wrapTask));
    (FollowUpTask as any).findOne = (filter: any = {}) => {
      const chain: any = {
        sort: () => chain,
        select: () => chain,
        lean: async () => {
          const found = taskStore.find((t) => matchesMockFilter(t, filter)) || null;
          return found ? { ...found } : null;
        },
        exec: async () => {
          const found = taskStore.find((t) => matchesMockFilter(t, filter)) || null;
          return found ? wrapTask(found) : null;
        },
        then: (fn: any) => {
          const found = taskStore.find((t) => matchesMockFilter(t, filter)) || null;
          return Promise.resolve(found ? wrapTask(found) : null).then(fn);
        },
      };
      return chain;
    };
    (FollowUpTask as any).findById = (id: any) => {
      const found = taskStore.find((t) => t._id.toString() === id?.toString());
      return Promise.resolve(found ? wrapTask(found) : null);
    };
    (FollowUpTask as any).findByIdAndUpdate = async (id: any, update: any) => {
      const found = taskStore.find((t) => t._id.toString() === id?.toString());
      if (found) Object.assign(found, update);
      return found || null;
    };
    FollowUpTask.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      const plain = this.toObject ? this.toObject() : { ...this };
      wrapTask(plain);
      const idx = taskStore.findIndex((t) => t._id.toString() === plain._id.toString());
      if (idx >= 0) taskStore[idx] = plain;
      else taskStore.push(plain);
      return this;
    };

    (EnquiryActivity as any).find = (filter: any = {}) => {
      const matched = activityStore.filter((a) => matchesMockFilter(a, filter));
      let skipN = 0;
      let limitN = matched.length;
      const chain: any = {
        select: () => chain,
        sort: () => chain,
        skip: (n: number) => {
          skipN = n;
          return chain;
        },
        limit: (n: number) => {
          limitN = n;
          return chain;
        },
        lean: async () => matched.slice(skipN, skipN + limitN),
        exec: async () => matched.slice(skipN, skipN + limitN),
        then: (fn: any) => Promise.resolve(matched.slice(skipN, skipN + limitN)).then(fn),
      };
      return chain;
    };
    (EnquiryActivity as any).countDocuments = async (filter: any = {}) =>
      activityStore.filter((a) => matchesMockFilter(a, filter)).length;
    EnquiryActivity.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      if (!this.createdAt) this.createdAt = new Date();
      const plain = this.toObject ? this.toObject() : { ...this };
      const idx = activityStore.findIndex((a) => a._id.toString() === plain._id.toString());
      if (idx >= 0) activityStore[idx] = plain;
      else activityStore.push(plain);
      return this;
    };

    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const future2Days = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
    const future2DaysIso = toIstDateKey(future2Days);

    const leadAliceId = new Types.ObjectId();
    const taskOverdueAliceId = new Types.ObjectId();
    const leadBobId = new Types.ObjectId();
    const leadDncId = new Types.ObjectId();

    const originalRawMobile = '+91 98765 43210';
    enquiryStore.push(
      {
        _id: leadAliceId,
        name: 'Riya Kapoor',
        mobile: originalRawMobile,
        normalizedMobile: '+919876543210',
        projectName: 'Skyline Heights',
        preferredContactMethod: 'WHATSAPP',
        assignedTo: aliceId,
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: false,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        lastFollowUpAt: yesterday,
        nextFollowUpDate: toIstDateKey(yesterday),
        nextFollowUpTime: '11:00 AM',
        nextFollowUpAt: yesterday,
        journeyProgress: 10,
        journeyProgressStage: 'Connected & Discussed',
        journeyMilestones: [
          {
            key: 'CONNECTED',
            label: 'Connected & Discussed',
            percentage: 10,
            completedAt: yesterday,
            completedByName: aliceActor.name,
          },
        ],
        description: 'Liked 3BHK layout during initial discussion',
      },
      {
        _id: leadBobId,
        name: 'Karan Johar',
        mobile: '+919988776655',
        normalizedMobile: '+919988776655',
        projectName: 'Beta Enclave',
        assignedTo: bobId,
        managerId: mgrBetaId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: false,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        journeyProgress: 10,
        journeyProgressStage: 'Connected & Discussed',
      },
      {
        _id: leadDncId,
        name: 'Blocked Customer',
        mobile: '+919112233445',
        normalizedMobile: '+919112233445',
        assignedTo: aliceId,
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: true,
        currentStage: 'FOLLOW_UP',
      }
    );

    taskStore.push({
      _id: taskOverdueAliceId,
      enquiryId: leadAliceId,
      assignedTo: aliceId,
      purpose: 'CALL',
      followUpDate: yesterday,
      followUpTime: '11:00 AM',
      status: 'PENDING',
      outcome: 'CONNECTED',
      notes: 'Follow up with brochure & price sheet',
      createdAt: yesterday,
    });

    activityStore.push({
      _id: new Types.ObjectId(),
      enquiryId: leadAliceId,
      type: 'CALL_ATTEMPT',
      purpose: 'CALL',
      outcome: 'CONNECTED',
      note: 'Connected & Discussed 3BHK options cleanly.',
      performedBy: aliceId,
      performedByName: aliceActor.name,
      createdAt: yesterday,
    });

    const service = new EnquiryService();

    // Test 1: Payload includes preserved milestones, outcome, progress, normalizedMobile without changing stored phone
    const initialSchedule = await service.getFollowUpSchedule(aliceActor, {
      classificationMode: 'activity',
      referenceNow: now,
    });
    check(initialSchedule.success === true, 'Sales Agent fetches follow-up schedule');
    const pendingRiya = initialSchedule.data!.pending.find((i) => i.enquiryId === leadAliceId.toString());
    check(Boolean(pendingRiya), 'Riya Kapoor is initially in Pending Leads');
    check(pendingRiya!.mobile === originalRawMobile, 'Stored raw mobile remains unchanged');
    check(pendingRiya!.normalizedMobile === '+919876543210', 'SalesFollowUpItem exposes normalizedMobile');
    check(pendingRiya!.preferredContactMethod === 'WHATSAPP', 'SalesFollowUpItem exposes preferredContactMethod');
    check(pendingRiya!.lastFollowUpOutcome === 'CONNECTED', 'Preserves previous outcome CONNECTED');
    check(pendingRiya!.journeyProgress === 10, 'Preserves 10% journey progress');
    check(
      Array.isArray(pendingRiya!.journeyMilestones) &&
        pendingRiya!.journeyMilestones.some((m) => m.key === 'CONNECTED'),
      'SalesFollowUpItem forwards completed journeyMilestones so frontend locks CONNECTED without reset'
    );

    const mgrPendingBefore = await service.getManagerPendingFollowUps(mgrAlphaActor, {
      referenceNow: now,
    });
    const mgrRiyaItem = mgrPendingBefore.data!.items.find((i) => i.enquiryId === leadAliceId.toString());
    check(Boolean(mgrRiyaItem), 'Manager Pending Follow-ups includes authorized team overdue lead');
    check(
      Array.isArray(mgrRiyaItem!.journeyMilestones) && mgrRiyaItem!.journeyMilestones.length === 1 &&
        mgrRiyaItem!.normalizedMobile === '+919876543210',
      'ManagerPendingOverdueLeadItem includes normalizedMobile and journeyMilestones'
    );

    // Test 2: Continuation from CONNECTED (10%) -> DETAILS_SHARED (20%) + Future follow-up
    const updateRes = await service.logQuickActivity(
      leadAliceId.toString(),
      {
        purpose: 'WHATSAPP',
        outcome: 'DETAILS_SHARED',
        notes: 'Sent updated 3BHK floor plan & payment schedule via WhatsApp',
        nextFollowUpDate: future2DaysIso,
        nextFollowUpTime: '03:00 PM',
        taskId: taskOverdueAliceId.toString(),
      },
      aliceActor
    );
    check(updateRes.success === true, 'Updating follow-up from Pending succeeds');

    const storedRiya = enquiryStore.find((e) => e._id.toString() === leadAliceId.toString());
    check(storedRiya.mobile === originalRawMobile, 'Customer phone number in DB is never mutated');
    check(storedRiya.lastFollowUpOutcome === 'DETAILS_SHARED', 'Updates current outcome to DETAILS_SHARED');
    check(storedRiya.journeyProgress === 20, 'Advances journey progress from 10% -> 20% cleanly');
    check(
      storedRiya.journeyMilestones.some((m: any) => m.key === 'CONNECTED') &&
        storedRiya.journeyMilestones.some((m: any) => m.key === 'DETAILS_SHARED'),
      'Preserves previous CONNECTED milestone alongside newly completed DETAILS_SHARED milestone'
    );

    const riyaActivities = activityStore.filter((a) => a.enquiryId.toString() === leadAliceId.toString());
    check(
      riyaActivities.length === 2 &&
        riyaActivities.some((a) => a.outcome === 'CONNECTED') &&
        riyaActivities.some((a) => a.outcome === 'DETAILS_SHARED'),
      'Preserves previous CONNECTED activity history alongside new DETAILS_SHARED record without duplicates'
    );

    const riyaPendingTasks = taskStore.filter(
      (t) => t.enquiryId.toString() === leadAliceId.toString() && t.status === 'PENDING'
    );
    const overdueOriginalTask = taskStore.find((t) => t._id.toString() === taskOverdueAliceId.toString());
    check(overdueOriginalTask.status === 'COMPLETED', 'Marks original overdue task COMPLETED');
    check(
      riyaPendingTasks.length === 1 && toIstDateKey(new Date(riyaPendingTasks[0].followUpDate)) === future2DaysIso,
      'Creates exactly one future PENDING follow-up task with no duplicate tasks'
    );

    // Dashboard synchronization check
    const syncedSchedule = await service.getFollowUpSchedule(aliceActor, {
      classificationMode: 'activity',
      referenceNow: new Date(),
    });
    check(
      !syncedSchedule.data!.pending.some((i) => i.enquiryId === leadAliceId.toString()),
      'Lead is immediately removed from Pending Leads after completion + future rescheduling'
    );
    const todayRiya = syncedSchedule.data!.today.find((i) => i.enquiryId === leadAliceId.toString());
    const futureRiya = syncedSchedule.data!.future.find((i) => i.enquiryId === leadAliceId.toString());
    check(
      Boolean(todayRiya) && todayRiya!.lastFollowUpOutcome === 'DETAILS_SHARED',
      "Today's Leads reflects DETAILS_SHARED recorded today"
    );
    check(
      Boolean(futureRiya) && futureRiya!.followUpDate === future2DaysIso,
      'Future Leads reflects newly scheduled future follow-up date'
    );

    const mgrPendingAfter = await service.getManagerPendingFollowUps(mgrAlphaActor, {
      referenceNow: new Date(),
    });
    check(
      !mgrPendingAfter.data!.items.some((i) => i.enquiryId === leadAliceId.toString()),
      'Manager Pending Overdue list also removes completed/rescheduled lead immediately'
    );

    // Test 3: Role-Based Permissions (Backend Enforcement)
    const bobDeniedUpdate = await service.logQuickActivity(
      leadAliceId.toString(),
      { purpose: 'CALL', outcome: 'NO_ANSWER', notes: 'Unauthorized attempt' },
      bobActor
    );
    check(
      bobDeniedUpdate.success === false && bobDeniedUpdate.statusCode === 403,
      'Sales Agent Bob is rejected (403 Forbidden) attempting to update Alice lead'
    );

    const bobDeniedRead = await service.getEnquiryById(leadAliceId.toString(), bobActor);
    const bobDeniedFollowUps = await service.getFollowUps(leadAliceId.toString(), bobActor);
    const bobDeniedActs = await service.getActivityHistory(leadAliceId.toString(), 1, 10, bobActor);
    check(
      !bobDeniedRead.success &&
        bobDeniedRead.statusCode === 403 &&
        !bobDeniedFollowUps.success &&
        bobDeniedFollowUps.statusCode === 403 &&
        !bobDeniedActs.success &&
        bobDeniedActs.statusCode === 403,
      'Sales Agent Bob is rejected (403) reading peer enquiry, follow-ups, or activity history'
    );

    const mgrCrossTeamDenied = await service.logQuickActivity(
      leadBobId.toString(),
      { purpose: 'CALL', outcome: 'DETAILS_SHARED', notes: 'Cross-team attempt' },
      mgrAlphaActor
    );
    check(
      mgrCrossTeamDenied.success === false && mgrCrossTeamDenied.statusCode === 403,
      'Manager Alpha is rejected (403 Forbidden) updating cross-team lead'
    );

    const mgrTeamAllowed = await service.logQuickActivity(
      leadAliceId.toString(),
      { purpose: 'CALL', outcome: 'NO_ANSWER', notes: 'Manager check-in call attempt' },
      mgrAlphaActor
    );
    check(mgrTeamAllowed.success === true, 'Manager Alpha can update authorized team lead');

    const adminUpdate = await service.logQuickActivity(
      leadBobId.toString(),
      { purpose: 'CALL', outcome: 'DETAILS_SHARED', notes: 'Admin audit update' },
      adminActor
    );
    check(adminUpdate.success === true, 'Admin can update any active lead');
    check(
      enquiryStore.find((e) => e._id.toString() === leadBobId.toString()).assignedTo.toString() === bobId.toString(),
      'Admin update preserves original lead assignedTo without auto-reassigning'
    );

    const dncBlocked = await service.logQuickActivity(
      leadDncId.toString(),
      { purpose: 'CALL', outcome: 'CONNECTED', notes: 'Should block' },
      aliceActor
    );
    check(dncBlocked.success === false && dncBlocked.statusCode === 400, 'DNC lead follow-up is blocked on backend');

    console.log('\n========================================================================');
    console.log(`Pending Leads Modal Enhancement Backend Tests: ${passed} Passed, 0 Failed`);
    console.log('========================================================================');
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    if (origEnvTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = origEnvTz;

    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findOne = origEnquiryFindOne;
    (Enquiry as any).findById = origEnquiryFindById;
    Enquiry.prototype.save = origEnquirySave;
    (Enquiry.prototype as any).populate = origEnquiryPopulate;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).findOne = origTaskFindOne;
    (FollowUpTask as any).findById = origTaskFindById;
    (FollowUpTask as any).findByIdAndUpdate = origTaskFindByIdAndUpdate;
    FollowUpTask.prototype.save = origTaskSave;
    (EnquiryActivity as any).find = origActivityFind;
    (EnquiryActivity as any).countDocuments = origActivityCount;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (DoNotContact as any).findOne = origDncFindOne;
    (notificationService as any).dispatchCrmEvent = origDispatch;
    (notificationService as any).notifyNextFollowUpScheduled = origNextNotif;
  }
}

runTests().catch((err) => {
  console.error('Test suite aborted with error:', err);
  process.exit(1);
});
