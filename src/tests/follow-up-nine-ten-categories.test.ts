/**
 * Neuways CRM - Pending (9), Today's (10), & Future (9) Stage-Wise Categories Suite
 *
 * Verifies:
 * 1. Exact category sets & ordering:
 *    - Pending: 9 categories (NO_ANSWER .. NEGOTIATION), NO Deal Done.
 *    - Today's: 10 categories (NO_ANSWER .. NEGOTIATION + DEAL_DONE).
 *    - Future: 9 categories (NO_ANSWER .. NEGOTIATION), NO Deal Done.
 * 2. Strict classification rules:
 *    - Overdue incomplete active tasks only in Pending (Completed/Cancelled/Deal Done excluded).
 *    - Today's actual logged interactions (including NO_ANSWER, CALL_BACK_REQUESTED, NEGOTIATION, DEAL_DONE)
 *      counted once per enquiry in Today's Leads in Asia/Kolkata timezone.
 *    - Future active scheduled tasks in Future (Deal Done excluded even if stale tasks remain).
 *    - stageMode='categories' + outcomeStageKey click drilldowns return exact matching leads across
 *      Sales Agent (activity), Team Leader (manager_activity), and Manager (manager_activity).
 * 3. Admin compatibility preserved (sevenStageCounts & Admin views unchanged).
 */

import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/do-not-contact.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { EnquiryController } from '../controllers/enquiry.controller.js';
import { notificationService } from '../services/notification.service.js';
import { AuthUser } from '../types/auth.types.js';
import {
  FollowUpNineCategoryKey,
  FollowUpTenCategoryKey,
  SalesFollowUpNineStageCounts,
  SalesFollowUpTenStageCounts
} from '../types/enquiry.types.js';
import {
  FOLLOW_UP_NINE_CATEGORY_DEFINITIONS,
  FOLLOW_UP_TEN_CATEGORY_DEFINITIONS,
  mapOutcomeToNineCategoryKey,
  mapOutcomeToTenCategoryKey,
  resolveScheduleOutcomeCategory
} from '../utils/followUpSchedule.js';

let passed = 0;
let total = 0;

function check(condition: boolean, label: string, detail?: string) {
  total++;
  if (!condition) {
    console.error(`[FAIL] ${label}${detail ? ` - ${detail}` : ''}`);
    throw new Error(`Assertion failed: ${label}${detail ? ` - ${detail}` : ''}`);
  }
  passed++;
  console.log(`[PASS] ${label}`);
}

function getNestedValue(obj: any, key: string): any {
  if (!obj || typeof obj !== 'object') return undefined;
  return key.split('.').reduce((acc: any, part) => (acc !== undefined && acc !== null ? acc[part] : undefined), obj);
}

function toComparable(val: any): any {
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(val)) {
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return val;
}

function matchesMongoFilter(doc: any, filter: any): boolean {
  if (!filter || typeof filter !== 'object') return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesMongoFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesMongoFilter(doc, sub))) return false;
      continue;
    }
    const rawVal = k.includes('.') ? getNestedValue(doc, k) : doc[k];
    if (cond === null) {
      if (rawVal !== undefined && rawVal !== null) return false;
      continue;
    }
    if (cond instanceof RegExp) {
      if (typeof rawVal !== 'string' || !cond.test(rawVal)) return false;
      continue;
    }
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
      if ('$in' in cond && Array.isArray((cond as any).$in)) {
        const s = rawVal?.toString?.() ?? rawVal;
        if (!(cond as any).$in.some((item: any) => (item?.toString?.() ?? item) === s)) return false;
      }
      if ('$nin' in cond && Array.isArray((cond as any).$nin)) {
        const s = rawVal?.toString?.() ?? rawVal;
        if ((cond as any).$nin.some((item: any) => (item?.toString?.() ?? item) === s)) return false;
      }
      if ('$ne' in cond) {
        const neVal = (cond as any).$ne;
        if (neVal === null) {
          if (rawVal === null || rawVal === undefined) return false;
        } else if ((rawVal?.toString?.() ?? rawVal) === (neVal?.toString?.() ?? neVal)) {
          return false;
        }
      }
      if ('$exists' in cond) {
        const exists = rawVal !== undefined && rawVal !== null;
        if (exists !== Boolean((cond as any).$exists)) return false;
      }
      if ('$gte' in cond) {
        const a = toComparable(rawVal);
        const b = toComparable((cond as any).$gte);
        if (a === undefined || a === null || a < b) return false;
      }
      if ('$gt' in cond) {
        const a = toComparable(rawVal);
        const b = toComparable((cond as any).$gt);
        if (a === undefined || a === null || a <= b) return false;
      }
      if ('$lte' in cond) {
        const a = toComparable(rawVal);
        const b = toComparable((cond as any).$lte);
        if (a === undefined || a === null || a > b) return false;
      }
      if ('$lt' in cond) {
        const a = toComparable(rawVal);
        const b = toComparable((cond as any).$lt);
        if (a === undefined || a === null || a >= b) return false;
      }
    } else {
      const s = rawVal?.toString?.() ?? rawVal;
      const cmp = (cond as any)?.toString?.() ?? cond;
      if (s !== cmp) return false;
    }
  }
  return true;
}

const NINE_CATEGORY_ORDER: Array<{
  key: FollowUpNineCategoryKey;
  field: keyof SalesFollowUpNineStageCounts;
  label: string;
}> = [
  { key: 'NO_ANSWER', field: 'noAnswer', label: 'No Answer' },
  { key: 'CALL_BACK_REQUESTED', field: 'callBackRequested', label: 'Call Back Requested' },
  { key: 'CONNECTED', field: 'connected', label: 'Connected & Discussed' },
  { key: 'DETAILS_SHARED', field: 'detailsShared', label: 'Details Shared' },
  { key: 'MEETING_SCHEDULED', field: 'meetingPlanned', label: 'Meeting Planned' },
  { key: 'MEETING_DONE', field: 'meetingDone', label: 'Meeting Done' },
  { key: 'SITE_VISIT_PLANNED', field: 'siteVisitPlanned', label: 'Site Visit Planned' },
  { key: 'SITE_VISIT_COMPLETED', field: 'siteVisitDone', label: 'Site Visit Done' },
  { key: 'NEGOTIATION', field: 'negotiation', label: 'Negotiation' }
];

const TEN_CATEGORY_ORDER: Array<{
  key: FollowUpTenCategoryKey;
  field: keyof SalesFollowUpTenStageCounts;
  label: string;
}> = [
  ...NINE_CATEGORY_ORDER,
  { key: 'DEAL_DONE', field: 'dealDone', label: 'Deal Done' }
];

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - 9 / 10 / 9 Stage-Wise Categories Backend Test Suite');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnvTz = process.env.CRM_TIMEZONE;

  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindOne = (Enquiry as any).findOne;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquiryCount = (Enquiry as any).countDocuments;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = Enquiry.prototype.populate;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskFindOne = (FollowUpTask as any).findOne;
  const origTaskFindById = (FollowUpTask as any).findById;
  const origTaskCount = (FollowUpTask as any).countDocuments;
  const origTaskUpdateMany = (FollowUpTask as any).updateMany;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivityAggregate = (EnquiryActivity as any).aggregate;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindOne = (User as any).findOne;
  const origUserFindById = (User as any).findById;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origPropFind = (PropertyMapping as any).find;
  const origPropFindOne = (PropertyMapping as any).findOne;
  const origDispatch = (notificationService as any).dispatchCrmEvent;
  const origNextNotif = (notificationService as any).notifyNextFollowUpScheduled;
  const origCreateNotif = (notificationService as any).createNotification;

  try {
    process.env.CRM_TIMEZONE = 'Asia/Kolkata';
    (mongoose.connection as any).readyState = 1;
    (notificationService as any).dispatchCrmEvent = async () => {};
    (notificationService as any).notifyNextFollowUpScheduled = async () => {};
    (notificationService as any).createNotification = async () => ({ success: true });

    // --- 1. Unit tests on definitions & category helpers ---
    check(
      FOLLOW_UP_NINE_CATEGORY_DEFINITIONS.length === 9 &&
        FOLLOW_UP_NINE_CATEGORY_DEFINITIONS.every(
          (d, idx) =>
            d.stageKey === NINE_CATEGORY_ORDER[idx].key &&
            d.field === NINE_CATEGORY_ORDER[idx].field &&
            d.label === NINE_CATEGORY_ORDER[idx].label
        ),
      'Unit: FOLLOW_UP_NINE_CATEGORY_DEFINITIONS defines exact 9 Pending/Future categories without DEAL_DONE'
    );

    check(
      FOLLOW_UP_TEN_CATEGORY_DEFINITIONS.length === 10 &&
        FOLLOW_UP_TEN_CATEGORY_DEFINITIONS.every(
          (d, idx) =>
            d.stageKey === TEN_CATEGORY_ORDER[idx].key &&
            d.field === TEN_CATEGORY_ORDER[idx].field &&
            d.label === TEN_CATEGORY_ORDER[idx].label
        ),
      'Unit: FOLLOW_UP_TEN_CATEGORY_DEFINITIONS defines exact 10 Today categories with DEAL_DONE last'
    );

    check(
      TEN_CATEGORY_ORDER.every((item) => mapOutcomeToTenCategoryKey(item.key) === item.key) &&
        NINE_CATEGORY_ORDER.every((item) => mapOutcomeToNineCategoryKey(item.key) === item.key) &&
        mapOutcomeToNineCategoryKey('DEAL_DONE') === null &&
        mapOutcomeToTenCategoryKey('DEAL_DONE') === 'DEAL_DONE' &&
        mapOutcomeToTenCategoryKey('INVALID_STAGE') === null,
      'Unit: mapOutcomeToNineCategoryKey rejects DEAL_DONE while mapOutcomeToTenCategoryKey accepts all 10'
    );

    check(
      resolveScheduleOutcomeCategory({
        taskPurpose: 'CALL',
        taskOutcome: 'CALL_BACK_REQUESTED',
        latestInteractionOutcome: 'NO_ANSWER',
        lastFollowUpOutcome: 'NO_ANSWER'
      }).stageKey === 'NO_ANSWER',
      'Unit: resolveScheduleOutcomeCategory preserves NO_ANSWER when retry task fallback stores CALL_BACK_REQUESTED'
    );

    check(
      resolveScheduleOutcomeCategory({
        taskPurpose: 'MEETING',
        taskOutcome: 'CONNECTED',
        latestInteractionOutcome: 'CONNECTED'
      }).stageKey === 'MEETING_SCHEDULED' &&
        resolveScheduleOutcomeCategory({
          taskPurpose: 'SITE_VISIT',
          taskOutcome: 'DETAILS_SHARED'
        }).stageKey === 'SITE_VISIT_PLANNED' &&
        resolveScheduleOutcomeCategory({
          taskPurpose: 'CALL',
          taskOutcome: 'DEAL_DONE',
          lastFollowUpOutcome: 'DEAL_DONE',
          canonicalLeadStage: 'FOLLOW_UP'
        }).stageKey === 'CONNECTED',
      'Unit: resolveScheduleOutcomeCategory resolves Meeting/Site Visit purposes and never outputs DEAL_DONE'
    );

    // --- 2. Setup actors & hierarchy (Manager -> TL + Agent, plus outside team) ---
    const adminId = new Types.ObjectId();
    const managerAlphaId = new Types.ObjectId();
    const managerBetaId = new Types.ObjectId();
    const tlAlphaId = new Types.ObjectId();
    const agentA1Id = new Types.ObjectId();
    const agentA2Id = new Types.ObjectId();
    const agentB1Id = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: 'Admin', email: 'admin@test.local', role: 'ADMIN' };
    const managerAlpha: AuthUser = { id: managerAlphaId.toString(), name: 'Manager Alpha', email: 'mgr@test.local', role: 'MANAGER' };
    const tlAlpha: AuthUser = { id: tlAlphaId.toString(), name: 'TL Alpha', email: 'tl@test.local', role: 'TEAM_LEADER' };
    const agentA1: AuthUser = { id: agentA1Id.toString(), name: 'Agent A1', email: 'a1@test.local', role: 'SALES' };
    const agentA2: AuthUser = { id: agentA2Id.toString(), name: 'Agent A2', email: 'a2@test.local', role: 'SALES' };

    const userStore: any[] = [
      { _id: adminId, id: adminId.toString(), name: adminActor.name, email: adminActor.email, role: 'ADMIN', isActive: true },
      { _id: managerAlphaId, id: managerAlphaId.toString(), name: managerAlpha.name, email: managerAlpha.email, role: 'MANAGER', isActive: true },
      { _id: managerBetaId, id: managerBetaId.toString(), name: 'Manager Beta', email: 'mgrb@test.local', role: 'MANAGER', isActive: true },
      { _id: tlAlphaId, id: tlAlphaId.toString(), name: tlAlpha.name, email: tlAlpha.email, role: 'TEAM_LEADER', isActive: true, managerId: managerAlphaId, isTeamActive: true },
      { _id: agentA1Id, id: agentA1Id.toString(), name: agentA1.name, email: agentA1.email, role: 'SALES', isActive: true, managerId: tlAlphaId, isTeamActive: true },
      { _id: agentA2Id, id: agentA2Id.toString(), name: agentA2.name, email: agentA2.email, role: 'SALES', isActive: true, managerId: managerAlphaId, isTeamActive: true },
      { _id: agentB1Id, id: agentB1Id.toString(), name: 'Agent B1', email: 'b1@test.local', role: 'SALES', isActive: true, managerId: managerBetaId, isTeamActive: true }
    ];

    const enquiryStore: any[] = [];
    const taskStore: any[] = [];
    const activityStore: any[] = [];

    const wrapEnquiry = (obj: any) => {
      obj.populate = async function () { return this; };
      obj.save = async function () { return this; };
      return obj;
    };

    const makeChain = (rows: any[]) => {
      let current = [...rows];
      const chain: any = {
        select: () => chain,
        populate: () => {
          current = current.map((e) => {
            const copy = { ...e };
            if (copy.assignedTo) {
              const uid = (copy.assignedTo._id || copy.assignedTo.id || copy.assignedTo).toString();
              const u = userStore.find((x) => x._id.toString() === uid);
              if (u) copy.assignedTo = { _id: u._id, id: u._id.toString(), name: u.name, email: u.email, role: u.role };
            }
            if (copy.performedBy) {
              const uid = (copy.performedBy._id || copy.performedBy.id || copy.performedBy).toString();
              const u = userStore.find((x) => x._id.toString() === uid);
              if (u) copy.performedBy = { _id: u._id, id: u._id.toString(), name: u.name, email: u.email, role: u.role };
            }
            return copy;
          });
          return chain;
        },
        sort: (sortSpec: any) => {
          if (sortSpec && typeof sortSpec === 'object') {
            const entries = Object.entries(sortSpec);
            current.sort((a, b) => {
              for (const [field, dirRaw] of entries) {
                const dir = Number(dirRaw) || 1;
                const av = toComparable(getNestedValue(a, field)) ?? 0;
                const bv = toComparable(getNestedValue(b, field)) ?? 0;
                if (av !== bv) return (av < bv ? -1 : 1) * dir;
              }
              return 0;
            });
          }
          return chain;
        },
        skip: (s: number) => { current = current.slice(Number(s) || 0); return chain; },
        limit: (l: number) => { current = current.slice(0, Number(l) || current.length); return chain; },
        lean: async () => current,
        exec: async () => current,
        then: (res: any, rej: any) => Promise.resolve(current).then(res, rej)
      };
      return chain;
    };

    (User as any).find = (filter: any = {}) => makeChain(userStore.filter((u) => matchesMongoFilter(u, filter)));
    (User as any).findOne = (filter: any = {}) => {
      const u = userStore.find((x) => matchesMongoFilter(x, filter)) || null;
      const chain: any = { select: () => chain, lean: async () => u, then: (res: any) => Promise.resolve(u).then(res) };
      return chain;
    };
    (User as any).findById = (id: any) => {
      const u = userStore.find((x) => x._id.toString() === id?.toString()) || null;
      const chain: any = { select: () => chain, lean: async () => u, then: (res: any) => Promise.resolve(u).then(res) };
      return chain;
    };
    (DoNotContact as any).findOne = () => Promise.resolve(null);
    (PropertyMapping as any).find = () => makeChain([]);
    (PropertyMapping as any).findOne = () => makeChain([]);
    (Enquiry as any).find = (filter: any = {}) =>
      makeChain(enquiryStore.filter((e) => matchesMongoFilter(e, filter)).map((e) => wrapEnquiry({ ...e })));
    (Enquiry as any).findOne = (filter: any = {}) => {
      const found = enquiryStore.find((e) => matchesMongoFilter(e, filter)) || null;
      const chain: any = { select: () => chain, populate: () => chain, lean: async () => found, then: (res: any) => Promise.resolve(found).then(res) };
      return chain;
    };
    (Enquiry as any).findById = (id: any) => {
      const found = enquiryStore.find((e) => e._id.toString() === id?.toString()) || null;
      const chain: any = { select: () => chain, populate: () => chain, lean: async () => found, then: (res: any) => Promise.resolve(found).then(res) };
      return chain;
    };
    (Enquiry as any).countDocuments = async (filter: any = {}) =>
      enquiryStore.filter((e) => matchesMongoFilter(e, filter)).length;
    (FollowUpTask as any)._isMocked = true;
    (FollowUpTask as any).find = (filter: any = {}) =>
      makeChain(taskStore.filter((t) => matchesMongoFilter(t, filter)));
    (FollowUpTask as any).findOne = (filter: any = {}) => {
      const found = taskStore.find((t) => matchesMongoFilter(t, filter)) || null;
      const chain: any = { sort: () => chain, select: () => chain, lean: async () => found, then: (res: any) => Promise.resolve(found).then(res) };
      return chain;
    };
    (FollowUpTask as any).countDocuments = async (filter: any = {}) =>
      taskStore.filter((t) => matchesMongoFilter(t, filter)).length;
    (FollowUpTask as any).updateMany = async () => ({ matchedCount: 0, modifiedCount: 0 });
    (EnquiryActivity as any)._isMocked = true;
    (EnquiryActivity as any).find = (filter: any = {}) =>
      makeChain(activityStore.filter((a) => matchesMongoFilter(a, filter)));
    (EnquiryActivity as any).aggregate = async () => [];

    // Dynamic IST boundaries safe at any clock time
    const istOffsetMs = 5.5 * 3600 * 1000;
    const nowMs = Date.now();
    const istDayStartUtc = Math.floor((nowMs + istOffsetMs) / 86400000) * 86400000 - istOffsetMs;
    const todayInteraction = new Date(Math.max(istDayStartUtc + 1000, nowMs - 60_000));
    const todayEarlierInteraction = new Date(Math.max(istDayStartUtc + 500, nowMs - 120_000));
    const yesterday = new Date(istDayStartUtc - 12 * 3600 * 1000);
    const twoDaysAgo = new Date(istDayStartUtc - 36 * 3600 * 1000);
    const tomorrow = new Date(istDayStartUtc + 35 * 3600 * 1000);
    const tomorrowDateStr = new Date(istDayStartUtc + 35 * 3600 * 1000 + istOffsetMs).toISOString().slice(0, 10);

    let seq = 100;
    const seedLead = (opts: {
      name: string;
      assignedTo: Types.ObjectId;
      managerId: Types.ObjectId;
      stage?: string;
      status?: string;
      lastOutcome?: string;
      lastFollowUpAt?: Date;
      dealConfirmedAt?: Date;
    }) => {
      seq++;
      const id = new Types.ObjectId();
      const mob = `989900${String(seq).padStart(4, '0')}`;
      enquiryStore.push({
        _id: id,
        name: opts.name,
        mobile: mob,
        normalizedMobile: `+91${mob}`,
        projectName: 'Neuways Heights',
        status: opts.status || 'ACTIVE',
        isActive: true,
        currentStage: opts.stage || 'FOLLOW_UP',
        assignedTo: opts.assignedTo,
        managerId: opts.managerId,
        lastFollowUpOutcome: opts.lastOutcome,
        lastFollowUpAt: opts.lastFollowUpAt || yesterday,
        createdAt: twoDaysAgo,
        updatedAt: opts.lastFollowUpAt || yesterday,
        ...(opts.dealConfirmedAt
          ? { dealDone: { isConfirmed: true, confirmedAt: opts.dealConfirmedAt, confirmedBy: opts.assignedTo } }
          : {})
      });
      return id;
    };

    const seedTask = (opts: {
      enquiryId: Types.ObjectId;
      assignedTo: Types.ObjectId;
      followUpDate: Date;
      followUpTime: string;
      purpose?: string;
      outcome?: string;
      status?: 'PENDING' | 'COMPLETED' | 'CANCELLED';
    }) => {
      taskStore.push({
        _id: new Types.ObjectId(),
        enquiryId: opts.enquiryId,
        assignedTo: opts.assignedTo,
        purpose: opts.purpose || 'CALL',
        outcome: opts.outcome,
        followUpDate: opts.followUpDate,
        followUpTime: opts.followUpTime,
        status: opts.status || 'PENDING',
        notes: 'Scheduled task',
        createdAt: twoDaysAgo,
        updatedAt: twoDaysAgo
      });
    };

    const seedActivity = (opts: {
      enquiryId: Types.ObjectId;
      performedBy: Types.ObjectId;
      type: string;
      outcome: string;
      createdAt: Date;
    }) => {
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: opts.enquiryId,
        performedBy: opts.performedBy,
        type: opts.type,
        outcome: opts.outcome,
        createdAt: opts.createdAt
      });
    };

    // --- Seed 9 overdue PENDING leads for Agent A1 ---
    for (const def of NINE_CATEGORY_ORDER) {
      const id = seedLead({
        name: `Pend-${def.key}`,
        assignedTo: agentA1Id,
        managerId: managerAlphaId,
        stage:
          def.key === 'MEETING_SCHEDULED' || def.key === 'MEETING_DONE'
            ? 'MEETING_PLAN'
            : def.key === 'SITE_VISIT_PLANNED' || def.key === 'SITE_VISIT_COMPLETED'
            ? 'SITE_VISIT_PLAN'
            : 'FOLLOW_UP',
        lastOutcome: def.key,
        lastFollowUpAt: twoDaysAgo
      });
      seedActivity({
        enquiryId: id,
        performedBy: agentA1Id,
        type: 'CALL_ATTEMPT',
        outcome: def.key,
        createdAt: twoDaysAgo
      });
      seedTask({
        enquiryId: id,
        assignedTo: agentA1Id,
        followUpDate: yesterday,
        followUpTime: '10:30',
        purpose: def.key === 'MEETING_SCHEDULED' ? 'MEETING' : def.key === 'SITE_VISIT_PLANNED' ? 'SITE_VISIT' : 'CALL',
        outcome: def.key
      });
    }

    // Completed & Cancelled overdue tasks + old Deal Done with stale active tasks MUST be excluded!
    const doneTaskLead = seedLead({ name: 'CompletedTaskLead', assignedTo: agentA1Id, managerId: managerAlphaId, lastOutcome: 'CONNECTED' });
    seedTask({ enquiryId: doneTaskLead, assignedTo: agentA1Id, followUpDate: yesterday, followUpTime: '09:00', status: 'COMPLETED', outcome: 'CONNECTED' });

    const cancelledTaskLead = seedLead({ name: 'CancelledTaskLead', assignedTo: agentA1Id, managerId: managerAlphaId, lastOutcome: 'CONNECTED' });
    seedTask({ enquiryId: cancelledTaskLead, assignedTo: agentA1Id, followUpDate: tomorrow, followUpTime: '09:00', status: 'CANCELLED', outcome: 'CONNECTED' });

    const oldDealStaleTasksLead = seedLead({
      name: 'OldDealWithStaleTasks',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      stage: 'DEAL_DONE',
      lastOutcome: 'DEAL_DONE',
      lastFollowUpAt: twoDaysAgo,
      dealConfirmedAt: twoDaysAgo
    });
    seedTask({ enquiryId: oldDealStaleTasksLead, assignedTo: agentA1Id, followUpDate: yesterday, followUpTime: '11:00', status: 'PENDING', outcome: 'DEAL_DONE' });
    seedTask({ enquiryId: oldDealStaleTasksLead, assignedTo: agentA1Id, followUpDate: tomorrow, followUpTime: '11:00', status: 'PENDING', outcome: 'DEAL_DONE' });

    // Future Deal Done task without today's completion must NOT appear in Today/Pending/Future
    const futureDealTaskLead = seedLead({
      name: 'FutureDealNotCompletedToday',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      stage: 'DEAL_DONE',
      lastOutcome: 'DEAL_DONE',
      lastFollowUpAt: twoDaysAgo,
      dealConfirmedAt: twoDaysAgo
    });
    seedTask({ enquiryId: futureDealTaskLead, assignedTo: agentA1Id, followUpDate: tomorrow, followUpTime: '15:00', status: 'PENDING', outcome: 'DEAL_DONE' });

    // --- Seed 10 TODAY leads for Agent A1 (including NO_ANSWER, CALL_BACK_REQUESTED, NEGOTIATION, DEAL_DONE) ---
    for (const def of TEN_CATEGORY_ORDER) {
      const id = seedLead({
        name: `Today-${def.key}`,
        assignedTo: agentA1Id,
        managerId: managerAlphaId,
        stage:
          def.key === 'DEAL_DONE'
            ? 'DEAL_DONE'
            : def.key === 'MEETING_SCHEDULED' || def.key === 'MEETING_DONE'
            ? 'MEETING_PLAN'
            : def.key === 'SITE_VISIT_PLANNED' || def.key === 'SITE_VISIT_COMPLETED'
            ? 'SITE_VISIT_PLAN'
            : 'FOLLOW_UP',
        lastOutcome: def.key,
        lastFollowUpAt: todayInteraction,
        ...(def.key === 'DEAL_DONE' ? { dealConfirmedAt: todayInteraction } : {})
      });
      if (def.key === 'NEGOTIATION') {
        // Earlier outcome today overridden by NEGOTIATION -> count must stay 1 (no duplicate counting)
        seedActivity({
          enquiryId: id,
          performedBy: agentA1Id,
          type: 'CALL_ATTEMPT',
          outcome: 'CONNECTED',
          createdAt: todayEarlierInteraction
        });
      }
      seedActivity({
        enquiryId: id,
        performedBy: agentA1Id,
        type: def.key === 'DEAL_DONE' ? 'DEAL_COMPLETED' : 'CALL_ATTEMPT',
        outcome: def.key,
        createdAt: todayInteraction
      });
    }

    // --- Seed 9 FUTURE leads for Agent A1 ---
    for (const def of NINE_CATEGORY_ORDER) {
      const id = seedLead({
        name: `Fut-${def.key}`,
        assignedTo: agentA1Id,
        managerId: managerAlphaId,
        stage:
          def.key === 'MEETING_SCHEDULED' || def.key === 'MEETING_DONE'
            ? 'MEETING_PLAN'
            : def.key === 'SITE_VISIT_PLANNED' || def.key === 'SITE_VISIT_COMPLETED'
            ? 'SITE_VISIT_PLAN'
            : 'FOLLOW_UP',
        lastOutcome: def.key,
        lastFollowUpAt: yesterday
      });
      seedActivity({
        enquiryId: id,
        performedBy: agentA1Id,
        type: 'CALL_ATTEMPT',
        outcome: def.key,
        createdAt: yesterday
      });
      seedTask({
        enquiryId: id,
        assignedTo: agentA1Id,
        followUpDate: new Date(`${tomorrowDateStr}T10:00:00+05:30`),
        followUpTime: '14:00',
        purpose: def.key === 'MEETING_SCHEDULED' ? 'MEETING' : def.key === 'SITE_VISIT_PLANNED' ? 'SITE_VISIT' : 'CALL',
        outcome: def.key
      });
    }

    // Agent A2 (under Manager Alpha, NOT TL Alpha) + Agent B1 (Team Beta)
    const a2Id = seedLead({ name: 'A2-Only-Today', assignedTo: agentA2Id, managerId: managerAlphaId, lastOutcome: 'NEGOTIATION', lastFollowUpAt: todayInteraction });
    seedActivity({ enquiryId: a2Id, performedBy: agentA2Id, type: 'CALL_ATTEMPT', outcome: 'NEGOTIATION', createdAt: todayInteraction });

    const b1Id = seedLead({ name: 'Beta-Hidden', assignedTo: agentB1Id, managerId: managerBetaId, lastOutcome: 'NO_ANSWER', lastFollowUpAt: todayInteraction });
    seedActivity({ enquiryId: b1Id, performedBy: agentB1Id, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', createdAt: todayInteraction });

    const service = new EnquiryService();
    const controller = new EnquiryController(service);

    const salesRes = await service.getFollowUpSchedule(agentA1, { countsOnly: true, classificationMode: 'activity' });
    const tlRes = await service.getFollowUpSchedule(tlAlpha, { countsOnly: true, classificationMode: 'manager_activity' });
    const mgrRes = await service.getFollowUpSchedule(managerAlpha, { countsOnly: true, classificationMode: 'manager_activity' });
    const adminRes = await service.getFollowUpSchedule(adminActor, { countsOnly: true, classificationMode: 'manager_activity' });

    const ocSales = salesRes.data!.outcomeStageCounts!;
    const ocTl = tlRes.data!.outcomeStageCounts!;
    const ocMgr = mgrRes.data!.outcomeStageCounts!;
    const adminSched = adminRes.data!;

    check(
      !('dealDone' in ocSales.pending) &&
        !('dealDone' in ocSales.future) &&
        'dealDone' in ocSales.today &&
        NINE_CATEGORY_ORDER.every((c) => ocSales.pending[c.field] === 1 && ocSales.future[c.field] === 1) &&
        TEN_CATEGORY_ORDER.every((c) => ocSales.today[c.field] === 1) &&
        ocSales.totals.pending === 9 &&
        ocSales.totals.today === 10 &&
        ocSales.totals.future === 9,
      'Sales Agent (activity): Exact 9 Pending (no Deal Done), 10 Today (with Deal Done), 9 Future (no Deal Done)'
    );

    check(
      ocTl.totals.pending === 9 &&
        ocTl.totals.today === 10 &&
        ocTl.totals.future === 9 &&
        ocMgr.totals.pending === 9 &&
        ocMgr.totals.today === 11 &&
        ocMgr.today.negotiation === 2 &&
        ocMgr.today.dealDone === 1 &&
        ocMgr.totals.future === 9 &&
        ocMgr.today.noAnswer === 1, // Agent B1 (Team Beta) excluded
      'Team Leader & Manager: Consistent hierarchy scoping (TL sees A1; Manager sees A1+A2, excludes Team Beta)'
    );

    // Click drilldowns across all 28 (9+10+9) cells for Sales & Manager
    for (const [roleLabel, actor, mode, expectedMgrNegotiationToday] of [
      ['SALES', agentA1, 'activity', 1],
      ['MANAGER', managerAlpha, 'manager_activity', 2]
    ] as const) {
      for (const c of NINE_CATEGORY_ORDER) {
        const pWrap = await service.getFollowUpSchedule(actor, {
          bucket: 'PENDING',
          stageMode: 'categories',
          outcomeStageKey: c.key,
          classificationMode: mode
        });
        const pRes = pWrap.data!;
        check(
          pRes.pending.length === 1 &&
            pRes.pending[0].customerName === `Pend-${c.key}` &&
            pRes.pending[0].outcomeStageKey === c.key,
          `${roleLabel} Pending drilldown (${c.key}) returns exact record`
        );

        const fWrap = await service.getFollowUpSchedule(actor, {
          bucket: 'FUTURE',
          stageMode: 'categories',
          outcomeStageKey: c.key,
          classificationMode: mode
        });
        const fRes = fWrap.data!;
        check(
          fRes.future.length === 1 &&
            fRes.future[0].customerName === `Fut-${c.key}` &&
            fRes.future[0].outcomeStageKey === c.key,
          `${roleLabel} Future drilldown (${c.key}) returns exact record`
        );
      }

      for (const c of TEN_CATEGORY_ORDER) {
        const tWrap = await service.getFollowUpSchedule(actor, {
          bucket: 'TODAY',
          stageMode: 'categories',
          outcomeStageKey: c.key,
          classificationMode: mode
        });
        const tRes = tWrap.data!;
        const expectedLen = c.key === 'NEGOTIATION' ? expectedMgrNegotiationToday : 1;
        check(
          tRes.today.length === expectedLen &&
            tRes.today.every((item) => item.outcomeStageKey === c.key) &&
            tRes.today.some((item) => item.customerName === `Today-${c.key}`),
          `${roleLabel} Today drilldown (${c.key}) returns exact ${expectedLen} record(s)`
        );
      }

      // Even if forced, DEAL_DONE returns 0 records in PENDING & FUTURE
      const forcedPend = (await service.getFollowUpSchedule(actor, {
        bucket: 'PENDING',
        stageMode: 'categories',
        outcomeStageKey: 'DEAL_DONE',
        classificationMode: mode
      })).data!;
      const forcedFut = (await service.getFollowUpSchedule(actor, {
        bucket: 'FUTURE',
        stageMode: 'categories',
        outcomeStageKey: 'DEAL_DONE',
        classificationMode: mode
      })).data!;
      check(
        forcedPend.pending.length === 0 && forcedFut.future.length === 0,
        `${roleLabel}: DEAL_DONE excluded from Pending and Future even when queried explicitly`
      );
    }

    // Admin compatibility check: untouched sevenStageCounts structure still present
    check(
      Boolean(adminSched.sevenStageCounts?.pending && 'dealDone' in adminSched.sevenStageCounts.pending) &&
        Boolean(adminSched.sevenStageCounts?.future && 'dealDone' in adminSched.sevenStageCounts.future) &&
        adminSched.sevenStageCounts!.today.dealDone === 1,
      'Admin compatibility: sevenStageCounts untouched for AdminDashboardPage'
    );

    // Controller parsing check for stageMode='categories' + outcomeStageKey='NO_ANSWER' / 'NEGOTIATION'
    let capturedJson: any = null;
    const req: any = {
      user: managerAlpha,
      query: { bucket: 'TODAY', stageMode: 'categories', outcomeStageKey: 'NO_ANSWER', classificationMode: 'manager_activity' }
    };
    const res: any = {
      status: () => res,
      json: (payload: any) => { capturedJson = payload; return res; }
    };
    await controller.getFollowUpSchedule(req, res);
    check(
      Boolean(capturedJson?.success && capturedJson.data?.today?.length === 1 && capturedJson.data.today[0].customerName === 'Today-NO_ANSWER'),
      'Controller: parses stageMode=categories & outcomeStageKey=NO_ANSWER accurately'
    );

    // Sync regression: bucket counts.today must equal outcomeStageCounts.totals.today across manager_activity and activity
    let mgrCountsJson: any = null;
    await controller.getFollowUpSchedule(
      {
        user: managerAlpha,
        query: { countsOnly: 'true', classificationMode: 'manager_activity' }
      } as any,
      {
        status: () => ({ json: (p: any) => { mgrCountsJson = p; } }),
        json: (p: any) => { mgrCountsJson = p; }
      } as any
    );
    check(
      Boolean(
        mgrCountsJson?.success &&
          mgrCountsJson.data?.counts?.today === mgrCountsJson.data?.outcomeStageCounts?.totals?.today &&
          mgrCountsJson.data?.counts?.today === 11
      ),
      'Manager schedule counts.today matches outcomeStageCounts.totals.today including No Answer, Call Back Requested, and Negotiation'
    );

    console.log('\n========================================================================');
    console.log(`Follow-up 9/10/9 Categories Results: ${passed} Passed, 0 Failed (Total: ${total})`);
    console.log('========================================================================');
  } finally {
    process.env.CRM_TIMEZONE = origEnvTz;
    (mongoose.connection as any).readyState = prevReadyState;
    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findOne = origEnquiryFindOne;
    (Enquiry as any).findById = origEnquiryFindById;
    (Enquiry as any).countDocuments = origEnquiryCount;
    Enquiry.prototype.save = origEnquirySave;
    Enquiry.prototype.populate = origEnquiryPopulate;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).findOne = origTaskFindOne;
    (FollowUpTask as any).findById = origTaskFindById;
    (FollowUpTask as any).countDocuments = origTaskCount;
    (FollowUpTask as any).updateMany = origTaskUpdateMany;
    FollowUpTask.prototype.save = origTaskSave;
    (EnquiryActivity as any).find = origActivityFind;
    (EnquiryActivity as any).aggregate = origActivityAggregate;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findOne = origUserFindOne;
    (User as any).findById = origUserFindById;
    (DoNotContact as any).findOne = origDncFindOne;
    (PropertyMapping as any).find = origPropFind;
    (PropertyMapping as any).findOne = origPropFindOne;
    (notificationService as any).dispatchCrmEvent = origDispatch;
    (notificationService as any).notifyNextFollowUpScheduled = origNextNotif;
    (notificationService as any).createNotification = origCreateNotif;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
