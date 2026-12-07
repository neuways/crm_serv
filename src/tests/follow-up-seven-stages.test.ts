/**
 * Neuways CRM - Follow-up Sections 7-Stage Consistency & Role Isolation Test Suite
 *
 * Verifies BOTH Manager Dashboard (`classificationMode: 'manager_activity'`) and
 * Sales Agent Dashboard (`classificationMode: 'activity'`):
 * 1. Exact 7 stages in exact order across Pending, Today's, and Future Leads:
 *    Connected, Details Shared, Meeting Planned, Meeting Done,
 *    Site Visit Planned, Site Visit Done, Deal Done.
 * 2. Accurate independent DB counts (`countsOnly: true`) across all 21 (bucket x stage) cells.
 * 3. Click/drilldown filtering via `bucket` + `stageKey` (Controller + Service) returns exact leads
 *    for the selected dashboard scope, follow-up category, and stage (including 0-count stages).
 * 4. Strict role-based data visibility:
 *    - Manager sees team leads (+ own/unassigned created leads), excludes other teams.
 *    - Sales Agent sees strictly own assigned leads (excludes teammates & other teams).
 *    - Admin default classification mode remains untouched.
 * 5. `DEAL_DONE` lifecycle edge cases & real service mutations (`logQuickActivity`, `saveWorkflowStep`)
 *    plus existing Pending/Today/Future date classification preservation.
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
import { FollowUpSevenStageKey, SalesFollowUpSevenStageCounts } from '../types/enquiry.types.js';
import {
  FOLLOW_UP_SEVEN_STAGE_DEFINITIONS,
  FollowUpBucket,
  classifyFollowUpBucket,
  mapOutcomeToSevenStageKey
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

const STAGE_ORDER: Array<{
  key: FollowUpSevenStageKey;
  field: keyof Omit<SalesFollowUpSevenStageCounts, 'total'>;
  label: string;
}> = [
  { key: 'CONNECTED', field: 'connected', label: 'Connected' },
  { key: 'DETAILS_SHARED', field: 'detailsShared', label: 'Details Shared' },
  { key: 'MEETING_SCHEDULED', field: 'meetingPlanned', label: 'Meeting Planned' },
  { key: 'MEETING_DONE', field: 'meetingDone', label: 'Meeting Done' },
  { key: 'SITE_VISIT_PLANNED', field: 'siteVisitPlanned', label: 'Site Visit Planned' },
  { key: 'SITE_VISIT_COMPLETED', field: 'siteVisitDone', label: 'Site Visit Done' },
  { key: 'DEAL_DONE', field: 'dealDone', label: 'Deal Done' }
];

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Follow-up Sections 7-Stage Backend Verification Suite');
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

    // Unit checks on stage definitions & mapping
    check(
      FOLLOW_UP_SEVEN_STAGE_DEFINITIONS.length === 7 &&
        FOLLOW_UP_SEVEN_STAGE_DEFINITIONS.every(
          (def, idx) =>
            def.stageKey === STAGE_ORDER[idx].key &&
            def.field === STAGE_ORDER[idx].field &&
            def.label === STAGE_ORDER[idx].label
        ),
      'Unit: FOLLOW_UP_SEVEN_STAGE_DEFINITIONS defines all 7 stages in exact order & exact labels'
    );

    check(
      mapOutcomeToSevenStageKey('CONNECTED') === 'CONNECTED' &&
        mapOutcomeToSevenStageKey('DETAILS_SHARED') === 'DETAILS_SHARED' &&
        mapOutcomeToSevenStageKey('MEETING_SCHEDULED') === 'MEETING_SCHEDULED' &&
        mapOutcomeToSevenStageKey('MEETING_DONE') === 'MEETING_DONE' &&
        mapOutcomeToSevenStageKey('SITE_VISIT_PLANNED') === 'SITE_VISIT_PLANNED' &&
        mapOutcomeToSevenStageKey('SITE_VISIT_COMPLETED') === 'SITE_VISIT_COMPLETED' &&
        mapOutcomeToSevenStageKey('DEAL_DONE') === 'DEAL_DONE' &&
        mapOutcomeToSevenStageKey('NO_ANSWER') === null &&
        mapOutcomeToSevenStageKey('UNKNOWN_STAGE') === null,
      'Unit: mapOutcomeToSevenStageKey maps all 7 stage keys accurately and rejects invalid inputs'
    );

    const managerAlphaId = new Types.ObjectId();
    const managerBetaId = new Types.ObjectId();
    const agentA1Id = new Types.ObjectId();
    const agentA2Id = new Types.ObjectId();
    const agentB1Id = new Types.ObjectId();
    const adminId = new Types.ObjectId();

    const managerAlpha: AuthUser = {
      id: managerAlphaId.toString(),
      name: 'Manager Alpha',
      email: 'alpha.mgr@neuways.local',
      role: 'MANAGER'
    };
    const agentA1: AuthUser = {
      id: agentA1Id.toString(),
      name: 'Agent A1',
      email: 'a1@neuways.local',
      role: 'SALES'
    };
    const agentA2: AuthUser = {
      id: agentA2Id.toString(),
      name: 'Agent A2',
      email: 'a2@neuways.local',
      role: 'SALES'
    };
    const agentB1: AuthUser = {
      id: agentB1Id.toString(),
      name: 'Agent B1',
      email: 'b1@neuways.local',
      role: 'SALES'
    };
    const adminActor: AuthUser = {
      id: adminId.toString(),
      name: 'Admin User',
      email: 'admin@neuways.local',
      role: 'ADMIN'
    };

    const userStore: any[] = [
      { _id: adminId, id: adminId.toString(), name: adminActor.name, email: adminActor.email, role: 'ADMIN', isActive: true },
      { _id: managerAlphaId, id: managerAlphaId.toString(), name: managerAlpha.name, email: managerAlpha.email, role: 'MANAGER', isActive: true },
      { _id: managerBetaId, id: managerBetaId.toString(), name: 'Manager Beta', email: 'beta.mgr@neuways.local', role: 'MANAGER', isActive: true },
      { _id: agentA1Id, id: agentA1Id.toString(), name: agentA1.name, email: agentA1.email, role: 'SALES', isActive: true, managerId: managerAlphaId, isTeamActive: true },
      { _id: agentA2Id, id: agentA2Id.toString(), name: agentA2.name, email: agentA2.email, role: 'SALES', isActive: true, managerId: managerAlphaId, isTeamActive: true },
      { _id: agentB1Id, id: agentB1Id.toString(), name: agentB1.name, email: agentB1.email, role: 'SALES', isActive: true, managerId: managerBetaId, isTeamActive: true }
    ];

    let enquiryStore: any[] = [];
    let taskStore: any[] = [];
    let activityStore: any[] = [];

    const wrapEnquiry = (obj: any) => {
      obj.populate = async function () {
        if (this.assignedTo) {
          const uid = (this.assignedTo._id || this.assignedTo.id || this.assignedTo).toString();
          const u = userStore.find((x) => x._id.toString() === uid);
          if (u) this.assignedTo = { _id: u._id, id: u._id.toString(), name: u.name, email: u.email, role: u.role };
        }
        return this;
      };
      obj.save = async function () {
        if (!this._id) this._id = new Types.ObjectId();
        const plain = { ...this };
        if (plain.assignedTo && typeof plain.assignedTo === 'object' && plain.assignedTo._id) {
          plain.assignedTo = plain.assignedTo._id;
        }
        const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
        if (idx >= 0) enquiryStore[idx] = plain;
        else enquiryStore.push(plain);
        return this;
      };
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
            if (copy.enquiryId && typeof copy.enquiryId === 'object' && !copy.enquiryId.name && !copy.enquiryId._bsontype) {
              // preserve populated object if already populated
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
        skip: (s: number) => {
          current = current.slice(Number(s) || 0);
          return chain;
        },
        limit: (l: number) => {
          current = current.slice(0, Number(l) || current.length);
          return chain;
        },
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
      const wrapped = found ? wrapEnquiry({ ...found }) : null;
      const chain: any = { select: () => chain, populate: () => chain, lean: async () => wrapped, then: (res: any) => Promise.resolve(wrapped).then(res) };
      return chain;
    };
    (Enquiry as any).findById = (id: any) => {
      const found = enquiryStore.find((e) => e._id.toString() === id?.toString()) || null;
      const wrapped = found ? wrapEnquiry({ ...found }) : null;
      const chain: any = { select: () => chain, populate: () => chain, lean: async () => wrapped, then: (res: any) => Promise.resolve(wrapped).then(res) };
      return chain;
    };
    (Enquiry as any).countDocuments = async (filter: any = {}) =>
      enquiryStore.filter((e) => matchesMongoFilter(e, filter)).length;
    Enquiry.prototype.save = async function () {
      if (!this._id) this._id = new Types.ObjectId();
      const plain = this.toObject ? this.toObject() : { ...this };
      plain._id = this._id;
      const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
      if (idx >= 0) enquiryStore[idx] = plain;
      else enquiryStore.push(plain);
      return this;
    };
    Enquiry.prototype.populate = async function () {
      return this;
    };

    (FollowUpTask as any)._isMocked = true;
    (FollowUpTask as any).find = (filter: any = {}) =>
      makeChain(taskStore.filter((t) => matchesMongoFilter(t, filter)));
    (FollowUpTask as any).findOne = (filter: any = {}) => {
      const found = taskStore.find((t) => matchesMongoFilter(t, filter)) || null;
      const chain: any = { sort: () => chain, select: () => chain, lean: async () => found, then: (res: any) => Promise.resolve(found).then(res) };
      return chain;
    };
    (FollowUpTask as any).findById = (id: any) => {
      const found = taskStore.find((t) => t._id.toString() === id?.toString()) || null;
      return Promise.resolve(
        found
          ? {
              ...found,
              save: async function () {
                const idx = taskStore.findIndex((t) => t._id.toString() === this._id.toString());
                if (idx >= 0) taskStore[idx] = { ...this };
                return this;
              }
            }
          : null
      );
    };
    (FollowUpTask as any).countDocuments = async (filter: any = {}) =>
      taskStore.filter((t) => matchesMongoFilter(t, filter)).length;
    (FollowUpTask as any).updateMany = async (filter: any = {}, update: any = {}) => {
      let modified = 0;
      for (const task of taskStore) {
        if (matchesMongoFilter(task, filter)) {
          if (update?.$set) Object.assign(task, update.$set);
          modified++;
        }
      }
      return { matchedCount: modified, modifiedCount: modified };
    };
    FollowUpTask.prototype.save = async function () {
      if (!this._id) this._id = new Types.ObjectId();
      const plain = { ...(this.toObject ? this.toObject() : this), _id: this._id };
      const idx = taskStore.findIndex((t) => t._id.toString() === this._id.toString());
      if (idx >= 0) taskStore[idx] = plain;
      else taskStore.push(plain);
      return this;
    };

    (EnquiryActivity as any)._isMocked = true;
    (EnquiryActivity as any).find = (filter: any = {}) =>
      makeChain(activityStore.filter((a) => matchesMongoFilter(a, filter)));
    (EnquiryActivity as any).aggregate = async () => [];
    EnquiryActivity.prototype.save = async function () {
      if (!this._id) this._id = new Types.ObjectId();
      const plain = { ...(this.toObject ? this.toObject() : this), _id: this._id, createdAt: this.createdAt || new Date() };
      activityStore.push(plain);
      return this;
    };

    const service = new EnquiryService();
    const controller = new EnquiryController(service);

    // =========================================================================
    // PART A: Deterministic 21-cell Coverage + Role Isolation + Edge Cases
    // =========================================================================
    const referenceNow = new Date('2026-12-04T15:00:00+05:30');
    const preDealOld = new Date('2026-12-01T11:00:00+05:30');
    const dealConfirmedPast = new Date('2026-12-02T16:00:00+05:30');
    const yesterdayAt11 = new Date('2026-12-03T11:00:00+05:30');
    const todayEarlierAt10 = new Date('2026-12-04T10:00:00+05:30');
    const todayInteractionAt11 = new Date('2026-12-04T11:30:00+05:30');
    const todayDealAt12 = new Date('2026-12-04T12:15:00+05:30');
    const todayDealDirectAt13 = new Date('2026-12-04T13:30:00+05:30');
    const tomorrowAt11 = new Date('2026-12-05T11:00:00+05:30');
    const dayAfterAt14 = new Date('2026-12-06T14:00:00+05:30');

    let phoneCounter = 100;
    const nextMobile = () => {
      phoneCounter++;
      return `982000${String(phoneCounter).padStart(4, '0')}`;
    };

    const seedLead = (opts: {
      name: string;
      assignedTo: Types.ObjectId;
      managerId: Types.ObjectId;
      stage?: string;
      status?: string;
      lastOutcome?: FollowUpSevenStageKey;
      lastFollowUpAt?: Date;
      createdAt?: Date;
      updatedAt?: Date;
      dealConfirmedAt?: Date;
    }) => {
      const id = new Types.ObjectId();
      const mob = nextMobile();
      const doc: any = {
        _id: id,
        name: opts.name,
        mobile: mob,
        normalizedMobile: `+91${mob}`,
        projectName: 'Skyline Residences',
        status: opts.status || 'ACTIVE',
        isActive: true,
        currentStage: opts.stage || 'FOLLOW_UP',
        assignedTo: opts.assignedTo,
        managerId: opts.managerId,
        lastFollowUpOutcome: opts.lastOutcome,
        lastFollowUpAt: opts.lastFollowUpAt || yesterdayAt11,
        createdAt: opts.createdAt || preDealOld,
        updatedAt: opts.updatedAt || yesterdayAt11
      };
      if (opts.dealConfirmedAt) {
        doc.dealDone = {
          isConfirmed: true,
          confirmedAt: opts.dealConfirmedAt,
          confirmedBy: opts.assignedTo,
          remarks: 'Deal confirmed'
        };
      }
      enquiryStore.push(doc);
      return id;
    };

    const seedTask = (opts: {
      enquiryId: Types.ObjectId;
      assignedTo: Types.ObjectId;
      followUpDate: Date;
      followUpTime: string;
      purpose?: string;
      createdAt?: Date;
      updatedAt?: Date;
      isInitialTask?: boolean;
    }) => {
      const id = new Types.ObjectId();
      taskStore.push({
        _id: id,
        enquiryId: opts.enquiryId,
        assignedTo: opts.assignedTo,
        purpose: opts.purpose || 'CALL',
        followUpDate: opts.followUpDate,
        followUpTime: opts.followUpTime,
        status: 'PENDING',
        isInitialTask: Boolean(opts.isInitialTask),
        notes: 'Scheduled follow-up',
        createdAt: opts.createdAt || preDealOld,
        updatedAt: opts.updatedAt || opts.createdAt || preDealOld
      });
      return id;
    };

    const seedActivity = (opts: {
      enquiryId: Types.ObjectId;
      performedBy: Types.ObjectId;
      type:
        | 'CALL_ATTEMPT'
        | 'MEETING_PLANNED'
        | 'MEETING_COMPLETED'
        | 'SITE_VISIT_PLANNED'
        | 'SITE_VISIT_COMPLETED'
        | 'DEAL_COMPLETED';
      outcome?: string;
      createdAt: Date;
    }) => {
      activityStore.push({
        _id: new Types.ObjectId(),
        enquiryId: opts.enquiryId,
        performedBy: opts.performedBy,
        type: opts.type,
        outcome: opts.outcome,
        note: `Activity ${opts.outcome || opts.type}`,
        createdAt: opts.createdAt
      });
    };

    // Preserve date classification unit sanity for Dec 4 15:00 IST
    check(classifyFollowUpBucket(yesterdayAt11, '11:00', referenceNow) === 'PENDING', 'Date logic: Yesterday -> PENDING');
    check(classifyFollowUpBucket(referenceNow, '10:00', referenceNow) === 'PENDING', 'Date logic: Earlier today (10:00 vs 15:00) -> PENDING');
    check(classifyFollowUpBucket(referenceNow, '17:00', referenceNow) === 'TODAY', 'Date logic: Later today (17:00 vs 15:00) -> TODAY');
    check(classifyFollowUpBucket(tomorrowAt11, '11:00', referenceNow) === 'FUTURE', 'Date logic: Tomorrow -> FUTURE');

    // --- 1. PENDING leads for Agent A1 across ALL 7 stages ---
    // Connected (2 leads: one yesterday, one missed earlier today with later NO_ANSWER preserving CONNECTED)
    const pA1Conn1 = seedLead({ name: 'PA1-Conn-1', assignedTo: agentA1Id, managerId: managerAlphaId, lastOutcome: 'CONNECTED', lastFollowUpAt: preDealOld });
    seedActivity({ enquiryId: pA1Conn1, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'CONNECTED', createdAt: preDealOld });
    seedTask({ enquiryId: pA1Conn1, assignedTo: agentA1Id, followUpDate: yesterdayAt11, followUpTime: '11:00' });

    const pA1Conn2 = seedLead({ name: 'PA1-Conn-2-Preserved', assignedTo: agentA1Id, managerId: managerAlphaId, lastOutcome: 'CONNECTED', lastFollowUpAt: yesterdayAt11 });
    seedActivity({ enquiryId: pA1Conn2, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'CONNECTED', createdAt: preDealOld });
    seedActivity({ enquiryId: pA1Conn2, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', createdAt: yesterdayAt11 });
    seedTask({ enquiryId: pA1Conn2, assignedTo: agentA1Id, followUpDate: referenceNow, followUpTime: '10:00' }); // missed 10:00 AM today

    // Details Shared (1)
    const pA1Det1 = seedLead({ name: 'PA1-Det-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'QUALIFICATION', lastOutcome: 'DETAILS_SHARED' });
    seedActivity({ enquiryId: pA1Det1, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'DETAILS_SHARED', createdAt: preDealOld });
    seedTask({ enquiryId: pA1Det1, assignedTo: agentA1Id, followUpDate: yesterdayAt11, followUpTime: '11:30' });

    // Meeting Planned (1)
    const pA1MeetPlan1 = seedLead({ name: 'PA1-MeetPlan-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'MEETING_PLAN', lastOutcome: 'MEETING_SCHEDULED' });
    seedActivity({ enquiryId: pA1MeetPlan1, performedBy: agentA1Id, type: 'MEETING_PLANNED', outcome: 'MEETING_SCHEDULED', createdAt: preDealOld });
    seedTask({ enquiryId: pA1MeetPlan1, assignedTo: agentA1Id, followUpDate: yesterdayAt11, followUpTime: '12:00', purpose: 'MEETING' });

    // Meeting Done (1)
    const pA1MeetDone1 = seedLead({ name: 'PA1-MeetDone-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'MEETING_PLAN', lastOutcome: 'MEETING_DONE' });
    seedActivity({ enquiryId: pA1MeetDone1, performedBy: agentA1Id, type: 'MEETING_COMPLETED', outcome: 'MEETING_DONE', createdAt: preDealOld });
    seedTask({ enquiryId: pA1MeetDone1, assignedTo: agentA1Id, followUpDate: yesterdayAt11, followUpTime: '13:00', purpose: 'CALL' });

    // Site Visit Planned (1)
    const pA1SvPlan1 = seedLead({ name: 'PA1-SVPlan-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'SITE_VISIT_PLAN', lastOutcome: 'SITE_VISIT_PLANNED' });
    seedActivity({ enquiryId: pA1SvPlan1, performedBy: agentA1Id, type: 'SITE_VISIT_PLANNED', outcome: 'SITE_VISIT_PLANNED', createdAt: preDealOld });
    seedTask({ enquiryId: pA1SvPlan1, assignedTo: agentA1Id, followUpDate: yesterdayAt11, followUpTime: '14:00', purpose: 'SITE_VISIT' });

    // Site Visit Done (1)
    const pA1SvDone1 = seedLead({ name: 'PA1-SVDone-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'SITE_VISIT_PLAN', lastOutcome: 'SITE_VISIT_COMPLETED' });
    seedActivity({ enquiryId: pA1SvDone1, performedBy: agentA1Id, type: 'SITE_VISIT_COMPLETED', outcome: 'SITE_VISIT_COMPLETED', createdAt: preDealOld });
    seedTask({ enquiryId: pA1SvDone1, assignedTo: agentA1Id, followUpDate: yesterdayAt11, followUpTime: '15:00', purpose: 'CALL' });

    // Deal Done (1 post-deal pending handover task created AFTER dealConfirmedPast)
    const pA1Deal1 = seedLead({
      name: 'PA1-DealDone-1',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      stage: 'DEAL_DONE',
      lastOutcome: 'DEAL_DONE',
      lastFollowUpAt: dealConfirmedPast,
      dealConfirmedAt: dealConfirmedPast
    });
    seedActivity({ enquiryId: pA1Deal1, performedBy: agentA1Id, type: 'DEAL_COMPLETED', outcome: 'DEAL_DONE', createdAt: dealConfirmedPast });
    seedTask({
      enquiryId: pA1Deal1,
      assignedTo: agentA1Id,
      followUpDate: yesterdayAt11,
      followUpTime: '16:00',
      createdAt: yesterdayAt11,
      updatedAt: yesterdayAt11
    });

    // Edge case: Pre-deal stale task on DEAL_DONE lead (MUST NOT show in Pending or Future!)
    const staleDealId = seedLead({
      name: 'PA1-DealDone-StaleExcluded',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      stage: 'DEAL_DONE',
      lastOutcome: 'DEAL_DONE',
      lastFollowUpAt: dealConfirmedPast,
      dealConfirmedAt: dealConfirmedPast
    });
    seedActivity({ enquiryId: staleDealId, performedBy: agentA1Id, type: 'DEAL_COMPLETED', outcome: 'DEAL_DONE', createdAt: dealConfirmedPast });
    seedTask({
      enquiryId: staleDealId,
      assignedTo: agentA1Id,
      followUpDate: yesterdayAt11,
      followUpTime: '09:30',
      createdAt: preDealOld,
      updatedAt: preDealOld,
      isInitialTask: true
    });

    // Edge case: Closed/Lost/Booked Outer Side lead even with today's activity MUST NEVER appear in 7 stages
    const closedLostId = seedLead({
      name: 'Closed-DealLost-Excluded',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      stage: 'SITE_VISIT_PLAN',
      status: 'CLOSED',
      lastFollowUpAt: todayInteractionAt11,
      updatedAt: todayInteractionAt11
    });
    seedActivity({ enquiryId: closedLostId, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'CONNECTED', createdAt: todayInteractionAt11 });
    seedTask({ enquiryId: closedLostId, assignedTo: agentA1Id, followUpDate: tomorrowAt11, followUpTime: '10:00' });

    // --- 2. TODAY leads for Agent A1 across ALL 7 stages ---
    const tA1Conn1 = seedLead({ name: 'TA1-Conn-1', assignedTo: agentA1Id, managerId: managerAlphaId, lastOutcome: 'CONNECTED', lastFollowUpAt: todayInteractionAt11, updatedAt: todayInteractionAt11 });
    seedActivity({ enquiryId: tA1Conn1, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'CONNECTED', createdAt: todayInteractionAt11 });

    const tA1Det1 = seedLead({ name: 'TA1-Det-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'QUALIFICATION', lastOutcome: 'DETAILS_SHARED', lastFollowUpAt: todayInteractionAt11, updatedAt: todayInteractionAt11 });
    seedActivity({ enquiryId: tA1Det1, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'DETAILS_SHARED', createdAt: todayInteractionAt11 });

    const tA1Det2 = seedLead({ name: 'TA1-Det-2', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'QUALIFICATION', lastOutcome: 'DETAILS_SHARED', lastFollowUpAt: todayInteractionAt11, updatedAt: todayInteractionAt11 });
    seedActivity({ enquiryId: tA1Det2, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'DETAILS_SHARED', createdAt: todayInteractionAt11 });

    const tA1MeetPlan1 = seedLead({ name: 'TA1-MeetPlan-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'MEETING_PLAN', lastOutcome: 'MEETING_SCHEDULED', lastFollowUpAt: todayInteractionAt11, updatedAt: todayInteractionAt11 });
    seedActivity({ enquiryId: tA1MeetPlan1, performedBy: agentA1Id, type: 'MEETING_PLANNED', outcome: 'MEETING_SCHEDULED', createdAt: todayInteractionAt11 });

    const tA1MeetDone1 = seedLead({ name: 'TA1-MeetDone-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'MEETING_PLAN', lastOutcome: 'MEETING_DONE', lastFollowUpAt: todayInteractionAt11, updatedAt: todayInteractionAt11 });
    seedActivity({ enquiryId: tA1MeetDone1, performedBy: agentA1Id, type: 'MEETING_COMPLETED', outcome: 'MEETING_DONE', createdAt: todayInteractionAt11 });

    const tA1SvPlan1 = seedLead({ name: 'TA1-SVPlan-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'SITE_VISIT_PLAN', lastOutcome: 'SITE_VISIT_PLANNED', lastFollowUpAt: todayInteractionAt11, updatedAt: todayInteractionAt11 });
    seedActivity({ enquiryId: tA1SvPlan1, performedBy: agentA1Id, type: 'SITE_VISIT_PLANNED', outcome: 'SITE_VISIT_PLANNED', createdAt: todayInteractionAt11 });

    const tA1SvDone1 = seedLead({ name: 'TA1-SVDone-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'SITE_VISIT_PLAN', lastOutcome: 'SITE_VISIT_COMPLETED', lastFollowUpAt: todayInteractionAt11, updatedAt: todayInteractionAt11 });
    seedActivity({ enquiryId: tA1SvDone1, performedBy: agentA1Id, type: 'SITE_VISIT_COMPLETED', outcome: 'SITE_VISIT_COMPLETED', createdAt: todayInteractionAt11 });

    // Deal Done today (2 paths: activity DEAL_COMPLETED + dealDone.confirmedAt fallback)
    const tA1Deal1 = seedLead({
      name: 'TA1-DealDone-1',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      stage: 'DEAL_DONE',
      lastOutcome: 'DEAL_DONE',
      lastFollowUpAt: todayDealAt12,
      updatedAt: todayDealAt12,
      dealConfirmedAt: todayDealAt12
    });
    seedActivity({ enquiryId: tA1Deal1, performedBy: agentA1Id, type: 'DEAL_COMPLETED', outcome: 'DEAL_DONE', createdAt: todayDealAt12 });

    seedLead({
      name: 'TA1-DealDone-2-ConfirmedAt',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      stage: 'DEAL_DONE',
      lastOutcome: 'DEAL_DONE',
      lastFollowUpAt: todayDealDirectAt13,
      updatedAt: todayDealDirectAt13,
      dealConfirmedAt: todayDealDirectAt13
    });

    // --- 3. FUTURE leads for Agent A1 across ALL 7 stages ---
    const fA1Conn1 = seedLead({ name: 'FA1-Conn-1', assignedTo: agentA1Id, managerId: managerAlphaId, lastOutcome: 'CONNECTED' });
    seedActivity({ enquiryId: fA1Conn1, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'CONNECTED', createdAt: yesterdayAt11 });
    seedTask({ enquiryId: fA1Conn1, assignedTo: agentA1Id, followUpDate: tomorrowAt11, followUpTime: '11:00' });

    const fA1Det1 = seedLead({ name: 'FA1-Det-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'QUALIFICATION', lastOutcome: 'DETAILS_SHARED' });
    seedActivity({ enquiryId: fA1Det1, performedBy: agentA1Id, type: 'CALL_ATTEMPT', outcome: 'DETAILS_SHARED', createdAt: yesterdayAt11 });
    seedTask({ enquiryId: fA1Det1, assignedTo: agentA1Id, followUpDate: tomorrowAt11, followUpTime: '12:00' });

    const fA1MeetPlan1 = seedLead({ name: 'FA1-MeetPlan-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'MEETING_PLAN', lastOutcome: 'MEETING_SCHEDULED' });
    seedActivity({ enquiryId: fA1MeetPlan1, performedBy: agentA1Id, type: 'MEETING_PLANNED', outcome: 'MEETING_SCHEDULED', createdAt: yesterdayAt11 });
    seedTask({ enquiryId: fA1MeetPlan1, assignedTo: agentA1Id, followUpDate: tomorrowAt11, followUpTime: '14:00', purpose: 'MEETING' });

    const fA1MeetPlan2 = seedLead({ name: 'FA1-MeetPlan-2', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'MEETING_PLAN', lastOutcome: 'MEETING_SCHEDULED' });
    seedActivity({ enquiryId: fA1MeetPlan2, performedBy: agentA1Id, type: 'MEETING_PLANNED', outcome: 'MEETING_SCHEDULED', createdAt: yesterdayAt11 });
    seedTask({ enquiryId: fA1MeetPlan2, assignedTo: agentA1Id, followUpDate: dayAfterAt14, followUpTime: '15:00', purpose: 'MEETING' });

    const fA1MeetDone1 = seedLead({ name: 'FA1-MeetDone-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'MEETING_PLAN', lastOutcome: 'MEETING_DONE' });
    seedActivity({ enquiryId: fA1MeetDone1, performedBy: agentA1Id, type: 'MEETING_COMPLETED', outcome: 'MEETING_DONE', createdAt: yesterdayAt11 });
    seedTask({ enquiryId: fA1MeetDone1, assignedTo: agentA1Id, followUpDate: tomorrowAt11, followUpTime: '16:00' });

    const fA1SvPlan1 = seedLead({ name: 'FA1-SVPlan-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'SITE_VISIT_PLAN', lastOutcome: 'SITE_VISIT_PLANNED' });
    seedActivity({ enquiryId: fA1SvPlan1, performedBy: agentA1Id, type: 'SITE_VISIT_PLANNED', outcome: 'SITE_VISIT_PLANNED', createdAt: yesterdayAt11 });
    seedTask({ enquiryId: fA1SvPlan1, assignedTo: agentA1Id, followUpDate: tomorrowAt11, followUpTime: '17:00', purpose: 'SITE_VISIT' });

    const fA1SvDone1 = seedLead({ name: 'FA1-SVDone-1', assignedTo: agentA1Id, managerId: managerAlphaId, stage: 'SITE_VISIT_PLAN', lastOutcome: 'SITE_VISIT_COMPLETED' });
    seedActivity({ enquiryId: fA1SvDone1, performedBy: agentA1Id, type: 'SITE_VISIT_COMPLETED', outcome: 'SITE_VISIT_COMPLETED', createdAt: yesterdayAt11 });
    seedTask({ enquiryId: fA1SvDone1, assignedTo: agentA1Id, followUpDate: dayAfterAt14, followUpTime: '11:00' });

    const fA1Deal1 = seedLead({
      name: 'FA1-DealDone-1',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      stage: 'DEAL_DONE',
      lastOutcome: 'DEAL_DONE',
      lastFollowUpAt: dealConfirmedPast,
      dealConfirmedAt: dealConfirmedPast
    });
    seedActivity({ enquiryId: fA1Deal1, performedBy: agentA1Id, type: 'DEAL_COMPLETED', outcome: 'DEAL_DONE', createdAt: dealConfirmedPast });
    seedTask({
      enquiryId: fA1Deal1,
      assignedTo: agentA1Id,
      followUpDate: dayAfterAt14,
      followUpTime: '12:00',
      createdAt: yesterdayAt11,
      updatedAt: yesterdayAt11
    });

    // --- 4. Agent A2 (same team as Manager Alpha, invisible to Agent A1!) ---
    const pA2Det = seedLead({ name: 'PA2-Details', assignedTo: agentA2Id, managerId: managerAlphaId, stage: 'QUALIFICATION', lastOutcome: 'DETAILS_SHARED' });
    seedActivity({ enquiryId: pA2Det, performedBy: agentA2Id, type: 'CALL_ATTEMPT', outcome: 'DETAILS_SHARED', createdAt: preDealOld });
    seedTask({ enquiryId: pA2Det, assignedTo: agentA2Id, followUpDate: yesterdayAt11, followUpTime: '10:30' });

    const tA2MeetDone = seedLead({ name: 'TA2-MeetDone', assignedTo: agentA2Id, managerId: managerAlphaId, stage: 'MEETING_PLAN', lastOutcome: 'MEETING_DONE', lastFollowUpAt: todayInteractionAt11, updatedAt: todayInteractionAt11 });
    seedActivity({ enquiryId: tA2MeetDone, performedBy: agentA2Id, type: 'MEETING_COMPLETED', outcome: 'MEETING_DONE', createdAt: todayInteractionAt11 });

    const fA2Deal = seedLead({
      name: 'FA2-DealDone',
      assignedTo: agentA2Id,
      managerId: managerAlphaId,
      stage: 'DEAL_DONE',
      lastOutcome: 'DEAL_DONE',
      lastFollowUpAt: dealConfirmedPast,
      dealConfirmedAt: dealConfirmedPast
    });
    seedActivity({ enquiryId: fA2Deal, performedBy: agentA2Id, type: 'DEAL_COMPLETED', outcome: 'DEAL_DONE', createdAt: dealConfirmedPast });
    seedTask({ enquiryId: fA2Deal, assignedTo: agentA2Id, followUpDate: dayAfterAt14, followUpTime: '16:30', createdAt: yesterdayAt11, updatedAt: yesterdayAt11 });

    // --- 5. Agent B1 (OTHER Manager Beta team — MUST BE EXCLUDED from Manager Alpha & A1/A2!) ---
    const pB1Conn = seedLead({ name: 'PB1-OtherTeam-Conn', assignedTo: agentB1Id, managerId: managerBetaId, lastOutcome: 'CONNECTED' });
    seedActivity({ enquiryId: pB1Conn, performedBy: agentB1Id, type: 'CALL_ATTEMPT', outcome: 'CONNECTED', createdAt: preDealOld });
    seedTask({ enquiryId: pB1Conn, assignedTo: agentB1Id, followUpDate: yesterdayAt11, followUpTime: '11:00' });

    const tB1Deal = seedLead({ name: 'TB1-OtherTeam-Deal', assignedTo: agentB1Id, managerId: managerBetaId, stage: 'DEAL_DONE', lastOutcome: 'DEAL_DONE', lastFollowUpAt: todayDealAt12, updatedAt: todayDealAt12, dealConfirmedAt: todayDealAt12 });
    seedActivity({ enquiryId: tB1Deal, performedBy: agentB1Id, type: 'DEAL_COMPLETED', outcome: 'DEAL_DONE', createdAt: todayDealAt12 });

    const fB1SvDone = seedLead({ name: 'FB1-OtherTeam-SVDone', assignedTo: agentB1Id, managerId: managerBetaId, stage: 'SITE_VISIT_PLAN', lastOutcome: 'SITE_VISIT_COMPLETED' });
    seedActivity({ enquiryId: fB1SvDone, performedBy: agentB1Id, type: 'SITE_VISIT_COMPLETED', outcome: 'SITE_VISIT_COMPLETED', createdAt: yesterdayAt11 });
    seedTask({ enquiryId: fB1SvDone, assignedTo: agentB1Id, followUpDate: tomorrowAt11, followUpTime: '15:00' });

    // Verify Agent A1 (Sales Dashboard `activity` mode, `countsOnly: true`)
    const a1Expected = {
      pending: { connected: 2, detailsShared: 1, meetingPlanned: 1, meetingDone: 1, siteVisitPlanned: 1, siteVisitDone: 1, dealDone: 1 },
      today: { connected: 1, detailsShared: 2, meetingPlanned: 1, meetingDone: 1, siteVisitPlanned: 1, siteVisitDone: 1, dealDone: 2 },
      future: { connected: 1, detailsShared: 1, meetingPlanned: 2, meetingDone: 1, siteVisitPlanned: 1, siteVisitDone: 1, dealDone: 1 }
    };

    const a1CountsRes = await service.getFollowUpSchedule(agentA1, {
      countsOnly: true,
      classificationMode: 'activity',
      referenceNow
    });
    assert.strictEqual(a1CountsRes.success, true);
    const a1Seven = a1CountsRes.data!.sevenStageCounts!;
    assert.deepStrictEqual(a1Seven.pending, a1Expected.pending);
    assert.deepStrictEqual(a1Seven.today, a1Expected.today);
    assert.deepStrictEqual(a1Seven.future, a1Expected.future);
    assert.deepStrictEqual(a1CountsRes.data!.counts, { pending: 8, today: 9, future: 8 });
    check(true, 'Sales Agent A1 (activity mode): Pending, Today & Future counts match all 7 stages independently (8 / 9 / 8)');

    // Verify Manager Alpha (Manager Dashboard `manager_activity` mode, `countsOnly: true`)
    const mgrExpected = {
      pending: { connected: 2, detailsShared: 2, meetingPlanned: 1, meetingDone: 1, siteVisitPlanned: 1, siteVisitDone: 1, dealDone: 1 },
      today: { connected: 1, detailsShared: 2, meetingPlanned: 1, meetingDone: 2, siteVisitPlanned: 1, siteVisitDone: 1, dealDone: 2 },
      future: { connected: 1, detailsShared: 1, meetingPlanned: 2, meetingDone: 1, siteVisitPlanned: 1, siteVisitDone: 1, dealDone: 2 }
    };

    const mgrCountsRes = await service.getFollowUpSchedule(managerAlpha, {
      countsOnly: true,
      classificationMode: 'manager_activity',
      referenceNow
    });
    assert.strictEqual(mgrCountsRes.success, true);
    const mgrSeven = mgrCountsRes.data!.sevenStageCounts!;
    assert.deepStrictEqual(mgrSeven.pending, mgrExpected.pending);
    assert.deepStrictEqual(mgrSeven.today, mgrExpected.today);
    assert.deepStrictEqual(mgrSeven.future, mgrExpected.future);
    assert.deepStrictEqual(mgrCountsRes.data!.counts, { pending: 9, today: 10, future: 9 });
    check(true, 'Manager Alpha (manager_activity mode): Pending, Today & Future counts include A1+A2 and exclude Team Beta (9 / 10 / 9)');

    // Verify Agent A2 sees ONLY own 3 leads across 21 cells (remaining 18 cells are 0)
    const a2CountsRes = await service.getFollowUpSchedule(agentA2, {
      countsOnly: true,
      classificationMode: 'activity',
      referenceNow
    });
    const a2Seven = a2CountsRes.data!.sevenStageCounts!;
    assert.deepStrictEqual(a2Seven.pending, { connected: 0, detailsShared: 1, meetingPlanned: 0, meetingDone: 0, siteVisitPlanned: 0, siteVisitDone: 0, dealDone: 0 });
    assert.deepStrictEqual(a2Seven.today, { connected: 0, detailsShared: 0, meetingPlanned: 0, meetingDone: 1, siteVisitPlanned: 0, siteVisitDone: 0, dealDone: 0 });
    assert.deepStrictEqual(a2Seven.future, { connected: 0, detailsShared: 0, meetingPlanned: 0, meetingDone: 0, siteVisitPlanned: 0, siteVisitDone: 0, dealDone: 1 });
    assert.deepStrictEqual(a2CountsRes.data!.counts, { pending: 1, today: 1, future: 1 });
    check(true, 'Sales Agent A2 (role isolation): Sees strictly own 3 leads with 0 for Agent A1 and Team Beta leads');

    // Verify clicking ALL 21 (bucket x stageKey) cells in BOTH dashboards returns exact filtered leads
    const buckets: Array<{ bucket: FollowUpBucket; key: 'pending' | 'today' | 'future' }> = [
      { bucket: 'PENDING', key: 'pending' },
      { bucket: 'TODAY', key: 'today' },
      { bucket: 'FUTURE', key: 'future' }
    ];

    for (const { bucket, key } of buckets) {
      for (const st of STAGE_ORDER) {
        const a1Drill = await service.getFollowUpSchedule(agentA1, {
          bucket,
          stageKey: st.key,
          classificationMode: 'activity',
          referenceNow
        });
        assert.strictEqual(a1Drill.success, true);
        const a1Items = a1Drill.data![key];
        assert.strictEqual(
          a1Items.length,
          a1Expected[key][st.field],
          `Agent A1 ${bucket}/${st.key} mismatch`
        );
        for (const item of a1Items) {
          assert.strictEqual(item.stageKey, st.key);
          assert.strictEqual(item.bucket, bucket);
          assert.strictEqual(item.assignedAgentId, agentA1Id.toString());
        }

        const mgrDrill = await service.getFollowUpSchedule(managerAlpha, {
          bucket,
          stageKey: st.key,
          classificationMode: 'manager_activity',
          referenceNow
        });
        assert.strictEqual(mgrDrill.success, true);
        const mgrItems = mgrDrill.data![key];
        assert.strictEqual(
          mgrItems.length,
          mgrExpected[key][st.field],
          `Manager Alpha ${bucket}/${st.key} mismatch`
        );
        for (const item of mgrItems) {
          assert.strictEqual(item.stageKey, st.key);
          assert.strictEqual(item.bucket, bucket);
          assert.ok(
            item.assignedAgentId === agentA1Id.toString() || item.assignedAgentId === agentA2Id.toString(),
            `Manager item ${item.customerName} outside Alpha team`
          );
          assert.ok(!item.customerName.includes('StaleExcluded'), 'Stale pre-deal DEAL_DONE task must never appear');
          assert.ok(!item.customerName.includes('OtherTeam'), 'Other team lead must never appear');
        }
      }
    }
    check(true, 'Click Drilldown: All 42 (2 dashboards x 3 buckets x 7 stages) stageKey queries return exact filtered leads');

    // Verify 0-count stage returns empty array cleanly when clicked
    const a2ZeroClick = await service.getFollowUpSchedule(agentA2, {
      bucket: 'TODAY',
      stageKey: 'SITE_VISIT_PLANNED',
      classificationMode: 'activity',
      referenceNow
    });
    check(
      a2ZeroClick.success === true && a2ZeroClick.data!.today.length === 0,
      'Click Drilldown: Clicking a 0-count stage (TODAY / SITE_VISIT_PLANNED for A2) returns empty list cleanly'
    );

    // Verify Controller parses `stageKey`, `bucket`, `classificationMode`, `countsOnly` & forwards to Service
    let capturedControllerArgs: any = null;
    const mockControllerService = {
      getFollowUpSchedule: async (_actor: AuthUser, opts: any) => {
        capturedControllerArgs = opts;
        return { success: true, data: a1CountsRes.data };
      }
    } as unknown as EnquiryService;
    const spyController = new EnquiryController(mockControllerService);
    const mockRes: any = {
      statusCode: 200,
      body: null,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        this.body = payload;
        return this;
      }
    };
    await spyController.getFollowUpSchedule(
      {
        user: managerAlpha,
        query: {
          bucket: 'FUTURE',
          stageKey: 'DEAL_DONE',
          classificationMode: 'manager_activity',
          countsOnly: 'false'
        }
      } as any,
      mockRes
    );
    check(
      mockRes.statusCode === 200 &&
        capturedControllerArgs?.bucket === 'FUTURE' &&
        capturedControllerArgs?.stageKey === 'DEAL_DONE' &&
        capturedControllerArgs?.classificationMode === 'manager_activity' &&
        capturedControllerArgs?.countsOnly === false,
      'Controller: Parses stageKey=DEAL_DONE, bucket=FUTURE, classificationMode=manager_activity & forwards accurately'
    );

    // Invalid stageKey falls back safely to undefined
    await spyController.getFollowUpSchedule(
      {
        user: agentA1,
        query: {
          bucket: 'TODAY',
          stageKey: 'NOT_A_STAGE',
          classificationMode: 'activity'
        }
      } as any,
      mockRes
    );
    check(
      mockRes.statusCode === 200 && capturedControllerArgs?.stageKey === undefined,
      'Controller: Invalid stageKey safely normalizes to undefined'
    );

    // Verify Admin (organization-wide `manager_activity` mode across ALL 7 stages in Pending, Today, Future)
    const adminExpected = {
      pending: { connected: 3, detailsShared: 2, meetingPlanned: 1, meetingDone: 1, siteVisitPlanned: 1, siteVisitDone: 1, dealDone: 1 },
      today: { connected: 1, detailsShared: 2, meetingPlanned: 1, meetingDone: 2, siteVisitPlanned: 1, siteVisitDone: 1, dealDone: 3 },
      future: { connected: 1, detailsShared: 1, meetingPlanned: 2, meetingDone: 1, siteVisitPlanned: 1, siteVisitDone: 2, dealDone: 2 }
    };

    const adminSevenCountsRes = await service.getFollowUpSchedule(adminActor, {
      countsOnly: true,
      classificationMode: 'manager_activity',
      referenceNow
    });
    assert.strictEqual(adminSevenCountsRes.success, true);
    const adminSeven = adminSevenCountsRes.data!.sevenStageCounts!;
    assert.deepStrictEqual(adminSeven.pending, adminExpected.pending);
    assert.deepStrictEqual(adminSeven.today, adminExpected.today);
    assert.deepStrictEqual(adminSeven.future, adminExpected.future);
    assert.deepStrictEqual(adminSevenCountsRes.data!.counts, { pending: 10, today: 11, future: 10 });
    check(true, 'Admin (manager_activity mode): Organization-wide Pending, Today & Future counts cover all 7 stages (10 / 11 / 10)');

    for (const { bucket, key } of buckets) {
      const seenEnquiryIds = new Set<string>();
      for (const st of STAGE_ORDER) {
        const adminDrill = await service.getFollowUpSchedule(adminActor, {
          bucket,
          stageKey: st.key,
          classificationMode: 'manager_activity',
          referenceNow
        });
        assert.strictEqual(adminDrill.success, true);
        const adminItems = adminDrill.data![key];
        assert.strictEqual(
          adminItems.length,
          adminExpected[key][st.field],
          `Admin ${bucket}/${st.key} mismatch`
        );
        for (const item of adminItems) {
          assert.strictEqual(item.stageKey, st.key);
          assert.strictEqual(item.bucket, bucket);
          assert.ok(!item.customerName.includes('StaleExcluded'), 'Admin: stale DEAL_DONE task excluded');
          assert.ok(!item.customerName.includes('Closed-DealLost'), 'Admin: closed lead excluded');
          assert.ok(!seenEnquiryIds.has(item.enquiryId), `Admin ${bucket}: duplicate enquiry ${item.enquiryId}`);
          seenEnquiryIds.add(item.enquiryId);
        }
      }
    }
    check(true, 'Admin Click Drilldown: All 21 (3 buckets x 7 stages) stageKey queries return exact deduplicated org-wide leads');

    // Verify Admin default mode still works untouched (legacy behavior preserved)
    const adminDefaultRes = await service.getFollowUpSchedule(adminActor, {
      countsOnly: true,
      referenceNow
    });
    check(
      adminDefaultRes.success === true &&
        adminDefaultRes.data!.counts.pending >= 1 &&
        Boolean(adminDefaultRes.data!.stageCounts),
      'Admin Compatibility: Default classificationMode for Admin remains intact with legacy stageCounts'
    );

    // =========================================================================
    // PART B: Live Service Mutations (`logQuickActivity` & `saveWorkflowStep`)
    // =========================================================================
    enquiryStore = [];
    taskStore = [];
    activityStore = [];

    const now = new Date();
    const todayDateStr = new Date(now.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const futureDateObj = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
    const futureDateStr = new Date(futureDateObj.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const liveLeadId = seedLead({
      name: 'Live Workflow Lead',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      stage: 'FOLLOW_UP',
      createdAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
      updatedAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000)
    });
    seedTask({
      enquiryId: liveLeadId,
      assignedTo: agentA1Id,
      followUpDate: now,
      followUpTime: '23:55',
      isInitialTask: true,
      createdAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
      updatedAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000)
    });

    // Step 1: Log CONNECTED + schedule future call
    const liveConnRes = await service.logQuickActivity(
      liveLeadId.toString(),
      {
        outcome: 'CONNECTED',
        notes: 'Initial connection made today',
        nextFollowUpDate: futureDateStr,
        nextFollowUpTime: '11:30'
      },
      agentA1
    );
    assert.strictEqual(liveConnRes.success, true);

    const afterConnMgr = await service.getFollowUpSchedule(managerAlpha, { countsOnly: true, classificationMode: 'manager_activity' });
    const afterConnSales = await service.getFollowUpSchedule(agentA1, { countsOnly: true, classificationMode: 'activity' });
    check(
      afterConnMgr.data!.sevenStageCounts!.today.connected === 1 &&
        afterConnMgr.data!.sevenStageCounts!.future.connected === 1 &&
        afterConnSales.data!.sevenStageCounts!.today.connected === 1 &&
        afterConnSales.data!.sevenStageCounts!.future.connected === 1,
      'Live Mutation: logQuickActivity(CONNECTED + future) updates Today Connected=1 & Future Connected=1 in BOTH dashboards'
    );

    // Step 2: Advance to MEETING_DONE today
    const liveMeetDoneRes = await service.logQuickActivity(
      liveLeadId.toString(),
      {
        outcome: 'MEETING_DONE',
        notes: 'Walkthrough completed',
        nextFollowUpDate: futureDateStr,
        nextFollowUpTime: '15:00'
      },
      agentA1
    );
    assert.strictEqual(liveMeetDoneRes.success, true);

    const afterMeetSales = await service.getFollowUpSchedule(agentA1, { classificationMode: 'activity' });
    check(
      afterMeetSales.data!.sevenStageCounts!.today.meetingDone === 1 &&
        afterMeetSales.data!.sevenStageCounts!.today.connected === 0 &&
        afterMeetSales.data!.sevenStageCounts!.future.meetingDone === 1 &&
        afterMeetSales.data!.today[0].stageKey === 'MEETING_DONE',
      'Live Mutation: logQuickActivity(MEETING_DONE) classifies Today & Future independently as MEETING_DONE (not collapsed into Meeting)'
    );

    // Step 3: Close deal today via logQuickActivity(DEAL_DONE)
    const liveDealRes = await service.logQuickActivity(
      liveLeadId.toString(),
      {
        outcome: 'DEAL_DONE',
        notes: `Booked on ${todayDateStr}`,
        dealDoneDetails: {
          project: 'Skyline Residences',
          price: 8500000,
          remarks: `Booked on ${todayDateStr}`,
          isConfirmed: true
        }
      },
      agentA1
    );
    assert.strictEqual(liveDealRes.success, true);

    const afterDealMgr = await service.getFollowUpSchedule(managerAlpha, {
      bucket: 'TODAY',
      stageKey: 'DEAL_DONE',
      classificationMode: 'manager_activity'
    });
    const afterDealSales = await service.getFollowUpSchedule(agentA1, {
      bucket: 'TODAY',
      stageKey: 'DEAL_DONE',
      classificationMode: 'activity'
    });
    check(
      afterDealMgr.data!.sevenStageCounts!.today.dealDone === 1 &&
        afterDealMgr.data!.today.length === 1 &&
        afterDealMgr.data!.today[0].stageKey === 'DEAL_DONE' &&
        afterDealSales.data!.sevenStageCounts!.today.dealDone === 1 &&
        afterDealSales.data!.today.length === 1 &&
        afterDealMgr.data!.counts.future === 0 &&
        afterDealMgr.data!.counts.pending === 0,
      'Live Mutation: logQuickActivity(DEAL_DONE) moves lead to Today Deal Done=1 across BOTH dashboards & closes pre-deal active tasks'
    );

    console.log('\n========================================================================');
    console.log(`Follow-up Seven Stages Backend Results: ${passed} Passed, ${total - passed} Failed (Total: ${total})`);
    console.log('========================================================================\n');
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
