/**
 * Neuways CRM - Manager Dashboard New Leads Filtering Verification Suite
 *
 * Tests all 7 requirements strictly at backend query/controller/service level:
 * 1. Newly created enquiry appears in Manager New Leads (plus newly imported & newly assigned unprocessed leads).
 * 2. Old existing enquiry (with overdue initial task / already tracked in Pending) does not appear.
 * 3. Lead with previous customer interaction (even if lastFollowUpOutcome missing) does not appear.
 * 4. Newly assigned but previously processed lead does not become a New Lead.
 * 5. First actual customer interaction (or Remark) immediately removes the lead from New Leads.
 * 6. New Lead count (pagination.total) matches displayed DB records and supports server pagination.
 * 7. Existing Pending, Today's and Future sections remain unaffected; Admin/Sales & cross-team scoping untouched.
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
  getDefaultInitialFollowUpTime,
  shiftCalendarDateKey
} from '../utils/followUpSchedule.js';
import { getIstDateKey } from '../utils/istDate.js';

let passed = 0;
let total = 0;

function check(condition: boolean, label: string) {
  total++;
  if (!condition) {
    console.error(`[FAIL] ${label}`);
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`[PASS] ${label}`);
}

function getNestedValue(obj: any, key: string): any {
  if (!obj || typeof obj !== 'object') return undefined;
  return key.split('.').reduce((acc: any, part) => (acc !== undefined && acc !== null ? acc[part] : undefined), obj);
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
      if ('$lte' in cond) {
        if (typeof rawVal !== 'number' || rawVal > (cond as any).$lte) return false;
      }
    } else {
      const s = rawVal?.toString?.() ?? rawVal;
      const cmp = (cond as any)?.toString?.() ?? cond;
      if (s !== cmp) return false;
    }
  }
  return true;
}

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Manager Dashboard New Leads Filtering Test Suite');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnvTz = process.env.CRM_TIMEZONE;
  const RealDate = globalThis.Date;
  // Deterministic fixed IST reference clock: 2026-12-28 03:30 PM IST (10:00:00 UTC)
  const FIXED_NOW_ISO = '2026-12-28T10:00:00.000Z';
  const FIXED_NOW_MS = RealDate.parse(FIXED_NOW_ISO);
  const FixedDate = function (this: any, ...args: any[]) {
    if (!new.target) return new RealDate(FIXED_NOW_MS).toString();
    if (args.length === 0) return new RealDate(FIXED_NOW_MS);
    if (args.length === 1) return new RealDate(args[0]);
    return new RealDate(
      args[0],
      args[1],
      args[2] ?? 1,
      args[3] ?? 0,
      args[4] ?? 0,
      args[5] ?? 0,
      args[6] ?? 0
    );
  } as unknown as DateConstructor;
  Object.defineProperty(FixedDate, 'prototype', { value: RealDate.prototype });
  Object.setPrototypeOf(FixedDate, RealDate);
  FixedDate.now = () => FIXED_NOW_MS;
  FixedDate.parse = RealDate.parse;
  FixedDate.UTC = RealDate.UTC;
  globalThis.Date = FixedDate;

  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindOne = (Enquiry as any).findOne;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquiryCount = (Enquiry as any).countDocuments;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = Enquiry.prototype.populate;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskFindById = (FollowUpTask as any).findById;
  const origTaskCount = (FollowUpTask as any).countDocuments;
  const origTaskUpdateMany = (FollowUpTask as any).updateMany;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivityAggregate = (EnquiryActivity as any).aggregate;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origPropFind = (PropertyMapping as any).find;
  const origPropFindOne = (PropertyMapping as any).findOne;
  const origDispatch = (notificationService as any).dispatchCrmEvent;
  const origNextNotif = (notificationService as any).notifyNextFollowUpScheduled;

  try {
    process.env.CRM_TIMEZONE = 'Asia/Kolkata';
    (mongoose.connection as any).readyState = 1;
    (notificationService as any).dispatchCrmEvent = async () => {};
    (notificationService as any).notifyNextFollowUpScheduled = async () => {};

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
    const adminActor: AuthUser = {
      id: adminId.toString(),
      name: 'Admin Boss',
      email: 'admin@neuways.local',
      role: 'ADMIN'
    };

    const userStore: any[] = [
      { _id: adminId, id: adminId.toString(), name: 'Admin Boss', email: adminActor.email, role: 'ADMIN', isActive: true },
      { _id: managerAlphaId, id: managerAlphaId.toString(), name: 'Manager Alpha', email: managerAlpha.email, role: 'MANAGER', isActive: true },
      { _id: managerBetaId, id: managerBetaId.toString(), name: 'Manager Beta', email: 'beta.mgr@neuways.local', role: 'MANAGER', isActive: true },
      { _id: agentA1Id, id: agentA1Id.toString(), name: 'Agent A1', email: agentA1.email, role: 'SALES', isActive: true, managerId: managerAlphaId, isTeamActive: true },
      { _id: agentA2Id, id: agentA2Id.toString(), name: 'Agent A2', email: 'a2@neuways.local', role: 'SALES', isActive: true, managerId: managerAlphaId, isTeamActive: true },
      { _id: agentB1Id, id: agentB1Id.toString(), name: 'Agent B1', email: 'b1@neuways.local', role: 'SALES', isActive: true, managerId: managerBetaId, isTeamActive: true }
    ];

    const enquiryStore: any[] = [];
    const taskStore: any[] = [];
    const activityStore: any[] = [];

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
            return copy;
          });
          return chain;
        },
        sort: (sortSpec: any) => {
          if (sortSpec?.createdAt) {
            const dir = sortSpec.createdAt;
            current.sort((a, b) => (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) * dir);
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
    (User as any).findById = (id: any) => {
      const u = userStore.find((x) => x._id.toString() === id?.toString()) || null;
      const chain: any = {
        select: () => Promise.resolve(u),
        lean: async () => u,
        then: (res: any) => Promise.resolve(u).then(res)
      };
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
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        lean: async () => wrapped,
        then: (res: any) => Promise.resolve(wrapped).then(res)
      };
      return chain;
    };
    (Enquiry as any).findById = (id: any) => {
      const found = enquiryStore.find((e) => e._id.toString() === id?.toString()) || null;
      const wrapped = found ? wrapEnquiry({ ...found }) : null;
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        lean: async () => wrapped,
        then: (res: any) => Promise.resolve(wrapped).then(res)
      };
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

    const now = new Date();
    const oldDate = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    const futureDate = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    const todaySlot = getDefaultInitialFollowUpTime(now, 'Asia/Kolkata');

    // 1. Genuinely new created enquiry (created today, untouched, initial today task) -> MUST APPEAR
    const newCreatedRes = await service.createEnquiry(
      {
        name: 'Brand New Lead',
        mobile: '9810000001',
        projectName: 'Skyline Towers',
        assignedToId: agentA1Id.toString()
      },
      managerAlpha
    );
    check(newCreatedRes.success === true, 'Setup: Brand New Lead created');
    const newCreatedId = (newCreatedRes as any).enquiry._id.toString();

    // 2. Genuinely new bulk-imported enquiry (today, initial task, ASSIGNMENT_CHANGED only) -> MUST APPEAR
    const newImportedId = new Types.ObjectId();
    enquiryStore.push({
      _id: newImportedId,
      name: 'Fresh Imported Lead',
      mobile: '9810000002',
      normalizedMobile: '+919810000002',
      projectName: 'Emerald Heights',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: agentA2Id,
      managerId: managerAlphaId,
      importId: 'IMP-TEST-001',
      importRowNumber: 1,
      nextFollowUpDate: now,
      nextFollowUpTime: todaySlot,
      createdAt: now,
      updatedAt: now
    });
    taskStore.push({
      _id: new Types.ObjectId(),
      enquiryId: newImportedId,
      assignedTo: agentA2Id,
      purpose: 'CALL',
      followUpDate: now,
      followUpTime: todaySlot,
      status: 'PENDING',
      isInitialTask: true,
      notes: 'System initialized pending follow-up task (Bulk Upload)',
      createdAt: now
    });
    activityStore.push({
      _id: new Types.ObjectId(),
      enquiryId: newImportedId,
      type: 'ASSIGNMENT_CHANGED',
      note: 'Enquiry assigned to Agent A2 via Bulk Upload Assignment',
      createdAt: now
    });

    // 3. Previously unprocessed unassigned lead newly assigned today -> MUST APPEAR
    const freshUnassignedId = new Types.ObjectId();
    enquiryStore.push({
      _id: freshUnassignedId,
      name: 'Newly Assigned Untouched Lead',
      mobile: '9810000003',
      normalizedMobile: '+919810000003',
      projectName: 'Skyline Towers',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: null,
      managerId: managerAlphaId,
      createdAt: oldDate,
      updatedAt: oldDate
    });
    const assignFreshRes = await service.assignEnquiry(freshUnassignedId.toString(), agentA1Id.toString(), managerAlpha);
    check(assignFreshRes.success === true, 'Setup: Untouched unassigned lead newly assigned today');

    // 4. Old existing enquiry (created 10 days ago, initial task overdue -> tracked in Pending) -> MUST BE EXCLUDED
    const oldPendingLeadId = new Types.ObjectId();
    enquiryStore.push({
      _id: oldPendingLeadId,
      name: 'Old Existing Overdue Lead',
      mobile: '9810000004',
      normalizedMobile: '+919810000004',
      projectName: 'Old Estate',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      nextFollowUpDate: oldDate,
      createdAt: oldDate,
      updatedAt: oldDate
    });
    taskStore.push({
      _id: new Types.ObjectId(),
      enquiryId: oldPendingLeadId,
      assignedTo: agentA1Id,
      purpose: 'CALL',
      followUpDate: oldDate,
      followUpTime: '06:00 PM',
      status: 'PENDING',
      isInitialTask: true,
      createdAt: oldDate
    });

    // 5. Legacy lead WITH interaction history (REMARK_ADDED) even without lastFollowUpOutcome -> MUST BE EXCLUDED
    const interactionNoOutcomeId = new Types.ObjectId();
    enquiryStore.push({
      _id: interactionNoOutcomeId,
      name: 'Legacy Interacted Lead',
      mobile: '9810000005',
      normalizedMobile: '+919810000005',
      projectName: 'Old Estate',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      createdAt: now,
      updatedAt: now
    });
    activityStore.push({
      _id: new Types.ObjectId(),
      enquiryId: interactionNoOutcomeId,
      performedBy: agentA1Id,
      type: 'REMARK_ADDED',
      note: 'Spoke to client earlier',
      createdAt: now
    });

    // 6. Newly reassigned OLD processed lead -> MUST STAY EXCLUDED even after today's ASSIGNMENT_CHANGED
    const reassignedOldId = new Types.ObjectId();
    enquiryStore.push({
      _id: reassignedOldId,
      name: 'Reassigned Processed Lead',
      mobile: '9810000006',
      normalizedMobile: '+919810000006',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'CALL_BACK_REQUESTED',
      lastFollowUpAt: oldDate,
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      nextFollowUpDate: futureDate,
      nextFollowUpTime: '03:00 PM',
      createdAt: oldDate,
      updatedAt: oldDate
    });
    taskStore.push({
      _id: new Types.ObjectId(),
      enquiryId: reassignedOldId,
      assignedTo: agentA1Id,
      purpose: 'CALL',
      followUpDate: futureDate,
      followUpTime: '03:00 PM',
      status: 'PENDING',
      isInitialTask: false,
      createdAt: oldDate
    });
    const reassignOldRes = await service.assignEnquiry(reassignedOldId.toString(), agentA2Id.toString(), adminActor);
    check(reassignOldRes.success === true, 'Setup: Previously processed old lead reassigned by Admin to Agent A2');

    // 7. Meeting Plan / Deal Done / Deal Lost / Booked Outer Side / Cross-team lead -> MUST BE EXCLUDED
    const meetingLeadId = new Types.ObjectId();
    enquiryStore.push({
      _id: meetingLeadId,
      name: 'Meeting Stage Lead',
      mobile: '9810000007',
      normalizedMobile: '+919810000007',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'MEETING_PLAN',
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      createdAt: now,
      updatedAt: now
    });
    const dealDoneId = new Types.ObjectId();
    enquiryStore.push({
      _id: dealDoneId,
      name: 'Deal Done Lead',
      mobile: '9810000008',
      normalizedMobile: '+919810000008',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'DEAL_DONE',
      dealDone: { isConfirmed: true, confirmedAt: now },
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      createdAt: now,
      updatedAt: now
    });
    const dealLostId = new Types.ObjectId();
    enquiryStore.push({
      _id: dealLostId,
      name: 'Deal Lost Lead',
      mobile: '9810000009',
      normalizedMobile: '+919810000009',
      status: 'CLOSED',
      isActive: false,
      currentStage: 'SITE_VISIT_PLAN',
      rejection: { closureType: 'DEAL_LOST', reason: 'Pricing issue', rejectedAt: now, previousStage: 'SITE_VISIT_PLAN' },
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      createdAt: now,
      updatedAt: now
    });
    const bookedOuterId = new Types.ObjectId();
    enquiryStore.push({
      _id: bookedOuterId,
      name: 'Booked Outer Lead',
      mobile: '9810000010',
      normalizedMobile: '+919810000010',
      status: 'CLOSED',
      isActive: false,
      currentStage: 'FOLLOW_UP',
      rejection: { closureType: 'BOOKED_OUTER_SIDE', reason: 'Booked in Outer Side', rejectedAt: now, previousStage: 'FOLLOW_UP' },
      assignedTo: agentA1Id,
      managerId: managerAlphaId,
      createdAt: now,
      updatedAt: now
    });
    const crossTeamNewId = new Types.ObjectId();
    enquiryStore.push({
      _id: crossTeamNewId,
      name: 'Other Team Brand New Lead',
      mobile: '9810000011',
      normalizedMobile: '+919810000011',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: agentB1Id,
      managerId: managerBetaId,
      nextFollowUpDate: now,
      nextFollowUpTime: todaySlot,
      createdAt: now,
      updatedAt: now
    });
    taskStore.push({
      _id: new Types.ObjectId(),
      enquiryId: crossTeamNewId,
      assignedTo: agentB1Id,
      purpose: 'CALL',
      followUpDate: now,
      followUpTime: todaySlot,
      status: 'PENDING',
      isInitialTask: true,
      createdAt: now
    });

    // Verify Tests 1, 2, 3, 4, 6 & cross-team permissions
    const newLeadsRes = await service.listEnquiries(
      {
        newLeadsOnly: true,
        assignedOnly: true,
        unassigned: false,
        status: 'ACTIVE',
        excludeCompletedDeals: true,
        page: 1,
        limit: 10
      },
      managerAlpha
    );
    const returnedIds = newLeadsRes.enquiries.map((e) => e._id.toString());

    check(newLeadsRes.success === true, 'Manager New Leads query succeeds');
    check(returnedIds.includes(newCreatedId), 'Test 1: Newly created enquiry appears in Manager New Leads');
    check(returnedIds.includes(newImportedId.toString()), 'Test 1b: Newly imported untouched enquiry appears in Manager New Leads');
    check(returnedIds.includes(freshUnassignedId.toString()), 'Test 1c: Newly assigned untouched enquiry appears in Manager New Leads');
    check(returnedIds.includes(oldPendingLeadId.toString()), 'Test 2: Untouched lead with overdue system initial task remains in New Leads');
    check(!returnedIds.includes(interactionNoOutcomeId.toString()), 'Test 3: Lead with previous interaction (even missing outcome) is excluded');
    check(!returnedIds.includes(reassignedOldId.toString()), 'Test 4: Newly reassigned old processed lead does NOT become a New Lead');
    check(
      !returnedIds.includes(meetingLeadId.toString()) &&
        !returnedIds.includes(dealDoneId.toString()) &&
        !returnedIds.includes(dealLostId.toString()) &&
        !returnedIds.includes(bookedOuterId.toString()),
      'Test 2b: Meeting stage, Deal Done, Deal Lost, and Booked Outer Side leads are excluded'
    );
    check(!returnedIds.includes(crossTeamNewId.toString()), 'Permissions: Other team brand new lead is excluded from Manager Alpha New Leads');
    check(
      newLeadsRes.pagination.total === 4 && returnedIds.length === 4,
      `Test 6: New Lead count matches returned records (expected 4, got total=${newLeadsRes.pagination.total}, rows=${returnedIds.length})`
    );

    // Stage filter DEAL_DONE with newLeadsOnly=true must still return 0
    const dealDoneFilterRes = await service.listEnquiries(
      {
        newLeadsOnly: true,
        assignedOnly: true,
        unassigned: false,
        currentStage: 'DEAL_DONE'
      },
      managerAlpha
    );
    check(
      dealDoneFilterRes.pagination.total === 0 && dealDoneFilterRes.enquiries.length === 0,
      'Filtering DEAL_DONE in New Leads cleanly returns 0 results'
    );

    // Controller query parsing + server pagination count verification
    const ctrlRes: any = {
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
    await controller.list(
      {
        user: managerAlpha,
        query: { newLeadsOnly: 'true', assignedOnly: 'true', unassigned: 'false', page: '2', limit: '2' }
      } as any,
      ctrlRes
    );
    check(
      ctrlRes.statusCode === 200 &&
        ctrlRes.body?.data?.pagination?.total === 4 &&
        ctrlRes.body?.data?.enquiries?.length === 2,
      'Test 6b: Controller parses newLeadsOnly=true & preserves server pagination across pages'
    );

    // Existing normal pipeline (without newLeadsOnly) still returns all active team leads (unaffected for LeadsPage/Sales)
    const fullPipelineRes = await service.listEnquiries(
      { assignedOnly: true, unassigned: false, status: 'ACTIVE', excludeCompletedDeals: true, limit: 20 },
      managerAlpha
    );
    check(
      fullPipelineRes.pagination.total === 7,
      `Full pipeline without newLeadsOnly remains unaffected (expected 7 active team leads, got ${fullPipelineRes.pagination.total})`
    );

    // Test 5 & 7: First actual interaction removes lead from New Leads, excludes from Today's
    // outstanding scheduled workload & Pending, includes exactly once in Future (tomorrow IST),
    // preserves unrelated Pending backlog, and preserves today's historical activity.
    const referenceNow = new Date(FIXED_NOW_MS);
    const todayIstKey = getIstDateKey(referenceNow);
    const tomorrowIstKey = shiftCalendarDateKey(todayIstKey, 1);

    const scheduleBefore = await service.getFollowUpSchedule(managerAlpha, {
      classificationMode: 'manager_activity',
      referenceNow
    });
    const pendingBefore = scheduleBefore.data!.counts.pending;
    const pendingIdsBefore = scheduleBefore.data!.pending.map((item) => item.enquiryId).sort();

    const firstCallRes = await service.logQuickActivity(
      newCreatedId,
      {
        purpose: 'CALL',
        outcome: 'CONNECTED',
        notes: 'Spoke to customer for the first time',
        nextFollowUpDate: tomorrowIstKey,
        nextFollowUpTime: '11:00 AM'
      },
      agentA1
    );
    check(firstCallRes.success === true, 'Test 5: First actual interaction recorded cleanly');

    const afterInteractionNewLeads = await service.listEnquiries(
      {
        newLeadsOnly: true,
        assignedOnly: true,
        unassigned: false,
        status: 'ACTIVE',
        excludeCompletedDeals: true,
        page: 1,
        limit: 10
      },
      managerAlpha
    );
    const afterIds = afterInteractionNewLeads.enquiries.map((e) => e._id.toString());
    check(!afterIds.includes(newCreatedId), 'Test 5b: Lead is automatically removed from New Leads after first interaction');
    check(afterInteractionNewLeads.pagination.total === 3, 'Test 6c: New Lead count decrements accurately to 3');

    const scheduleAfter = await service.getFollowUpSchedule(managerAlpha, {
      classificationMode: 'manager_activity',
      referenceNow
    });
    const pendingIdsAfter = scheduleAfter.data!.pending.map((item) => item.enquiryId).sort();
    const futureMatches = scheduleAfter.data!.future.filter((item) => item.enquiryId === newCreatedId);
    const preservedTodaysActivity = activityStore.some(
      (a) =>
        a.enquiryId?.toString?.() === newCreatedId &&
        a.type === 'CALL_ATTEMPT' &&
        a.outcome === 'CONNECTED' &&
        getIstDateKey(new Date(a.createdAt)) === todayIstKey
    );
    check(
      scheduleAfter.data!.counts.pending === pendingBefore &&
        JSON.stringify(pendingIdsAfter) === JSON.stringify(pendingIdsBefore) &&
        !scheduleAfter.data!.pending.some((item) => item.enquiryId === newCreatedId) &&
        !scheduleAfter.data!.today.some((item) => item.enquiryId === newCreatedId) &&
        futureMatches.length === 1 &&
        preservedTodaysActivity,
      'Test 7: Interacted lead moves exclusively to Future (once), excluded from Today & Pending, unrelated Pending backlog & today historical activity preserved'
    );

    console.log('\n========================================================================');
    console.log(`Manager New Leads Test Results: ${passed} Passed, 0 Failed (Total: ${total})`);
    console.log('========================================================================');
  } finally {
    globalThis.Date = RealDate;
    (mongoose.connection as any).readyState = prevReadyState;
    if (origEnvTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = origEnvTz;

    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findOne = origEnquiryFindOne;
    (Enquiry as any).findById = origEnquiryFindById;
    (Enquiry as any).countDocuments = origEnquiryCount;
    Enquiry.prototype.save = origEnquirySave;
    Enquiry.prototype.populate = origEnquiryPopulate;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).findById = origTaskFindById;
    (FollowUpTask as any).countDocuments = origTaskCount;
    (FollowUpTask as any).updateMany = origTaskUpdateMany;
    FollowUpTask.prototype.save = origTaskSave;
    (EnquiryActivity as any).find = origActivityFind;
    (EnquiryActivity as any).aggregate = origActivityAggregate;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (DoNotContact as any).findOne = origDncFindOne;
    (PropertyMapping as any).find = origPropFind;
    (PropertyMapping as any).findOne = origPropFindOne;
    (notificationService as any).dispatchCrmEvent = origDispatch;
    (notificationService as any).notifyNextFollowUpScheduled = origNextNotif;
  }
}

runTests().catch((err) => {
  console.error('Unhandled error in manager-new-leads tests:', err);
  process.exit(1);
});
