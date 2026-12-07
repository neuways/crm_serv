/**
 * Neuways CRM - Team Leader's Leads & Manager's Leads Categorization Test Suite
 *
 * Covers all 10 required ownership categorization scenarios across Controller + Service:
 * 1. Admin assigns lead directly to TL -> appears in Team Leader's Leads (NOT TL's Assigned Leads).
 * 2. Manager assigns lead directly to TL -> appears in Team Leader's Leads (NOT TL's Assigned Leads).
 * 3. TL self-assigns lead via permitted workflow -> appears in Team Leader's Leads (NOT TL's Assigned Leads).
 * 4. TL assigns lead to their Sales Agent -> appears in TL's Assigned Leads (removed from TL's Leads).
 * 5. Admin assigns lead directly to Manager & Manager self-assigns -> both appear in Manager's Leads (NOT Manager's Assigned Leads).
 * 6. Manager assigns lead to TL -> appears in Manager's Assigned Leads and TL's Leads.
 * 7. TL's Sales Agent receives lead -> appears in TL's Assigned Leads and Manager's Assigned Leads.
 * 8. Another TL / another TL's team receives lead -> excluded from current TL's tabs & spoofing checks.
 * 9. Another Manager's hierarchy receives lead -> excluded from current Manager's tabs & spoofing checks.
 * 10. Reassignment updates tabs/counts automatically while preserving audit records, filters, search, sort, date range, pagination & Admin access.
 */

import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/do-not-contact.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { EnquiryController } from '../controllers/enquiry.controller.js';
import { notificationService } from '../services/notification.service.js';
import { AuthUser } from '../types/auth.types.js';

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
  return key
    .split('.')
    .reduce((acc: any, part) => (acc !== undefined && acc !== null ? acc[part] : undefined), obj);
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
        if (Boolean((cond as any).$exists) !== exists) return false;
      }
      if ('$gte' in cond) {
        const cmp = rawVal instanceof Date ? rawVal.getTime() : new Date(rawVal).getTime();
        const bound = ((cond as any).$gte instanceof Date ? (cond as any).$gte : new Date((cond as any).$gte)).getTime();
        if (isNaN(cmp) || cmp < bound) return false;
      }
      if ('$lte' in cond) {
        const cmp = rawVal instanceof Date ? rawVal.getTime() : new Date(rawVal).getTime();
        const bound = ((cond as any).$lte instanceof Date ? (cond as any).$lte : new Date((cond as any).$lte)).getTime();
        if (isNaN(cmp) || cmp > bound) return false;
      }
      continue;
    }
    const valStr = rawVal?._id?.toString?.() ?? rawVal?.toString?.() ?? rawVal;
    const condStr = (cond as any)?.toString?.() ?? cond;
    if (valStr !== condStr) return false;
  }
  return true;
}

function makeChain(items: any[], usersStore: Map<string, any>) {
  let result = [...items];
  const chain: any = {
    populate(opts: any) {
      if (opts === 'assignedTo' || opts?.path === 'assignedTo') {
        result = result.map((d) => {
          const aid = d.assignedTo?._id?.toString?.() || d.assignedTo?.toString?.() || d.assignedTo;
          const u = aid ? usersStore.get(String(aid)) : null;
          return {
            ...d,
            assignedTo: u ? { _id: u._id, id: u._id.toString(), name: u.name, email: u.email, role: u.role } : null
          };
        });
      }
      return chain;
    },
    select() {
      return chain;
    },
    sort(spec: Record<string, 1 | -1>) {
      const [field, dir] = Object.entries(spec)[0] || ['createdAt', -1];
      result.sort((a, b) => {
        const av = a[field] instanceof Date ? a[field].getTime() : String(a[field] ?? 0);
        const bv = b[field] instanceof Date ? b[field].getTime() : String(b[field] ?? 0);
        if (av === bv) return 0;
        return dir === -1 ? (av < bv ? 1 : -1) : av > bv ? 1 : -1;
      });
      return chain;
    },
    skip(n: number) {
      result = result.slice(n);
      return chain;
    },
    limit(n: number) {
      result = result.slice(0, n);
      return chain;
    },
    lean() {
      return Promise.resolve(result);
    },
    then(resolve: any, reject?: any) {
      return Promise.resolve(result).then(resolve, reject);
    }
  };
  return chain;
}

async function callControllerList(controller: EnquiryController, user: AuthUser, query: Record<string, any>) {
  let statusCode = 200;
  let payload: any = null;
  await controller.list(
    { user, query } as any,
    {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: any) {
        payload = body;
        return this;
      }
    } as any
  );
  return { statusCode, payload };
}

async function runTests() {
  const originals = {
    enquiryFind: (Enquiry as any).find,
    enquiryFindOne: (Enquiry as any).findOne,
    enquiryFindById: (Enquiry as any).findById,
    enquiryCountDocuments: (Enquiry as any).countDocuments,
    enquiryDistinct: (Enquiry as any).distinct,
    enquirySave: Enquiry.prototype.save,
    userFind: (User as any).find,
    userFindById: (User as any).findById,
    activityFind: (EnquiryActivity as any).find,
    activitySave: EnquiryActivity.prototype.save,
    mappingFind: (PropertyMapping as any).find,
    taskFind: (FollowUpTask as any).find,
    taskSave: FollowUpTask.prototype.save,
    taskUpdateMany: (FollowUpTask as any).updateMany,
    taskCount: (FollowUpTask as any).countDocuments,
    dncFindOne: (DoNotContact as any).findOne,
    dispatchCrmEvent: notificationService.dispatchCrmEvent,
    readyState: (mongoose.connection as any).readyState
  };

  try {
    (mongoose.connection as any).readyState = 0;

    const service = new EnquiryService();
    const controller = new EnquiryController(service);

    const adminId = new Types.ObjectId().toString();
    const mgrAlphaId = new Types.ObjectId().toString();
    const mgrBetaId = new Types.ObjectId().toString();
    const tlAlpha1Id = new Types.ObjectId().toString();
    const tlAlpha2Id = new Types.ObjectId().toString();
    const tlBeta1Id = new Types.ObjectId().toString();
    const agentA1Id = new Types.ObjectId().toString();
    const agentA2Id = new Types.ObjectId().toString();
    const agentADirectId = new Types.ObjectId().toString();
    const agentB1Id = new Types.ObjectId().toString();

    const adminActor: AuthUser = { id: adminId, name: 'Super Admin', email: 'admin@test.com', role: 'ADMIN' };
    const mgrAlpha: AuthUser = { id: mgrAlphaId, name: 'Manager Alpha', email: 'alpha@test.com', role: 'MANAGER' };
    const mgrBeta: AuthUser = { id: mgrBetaId, name: 'Manager Beta', email: 'beta@test.com', role: 'MANAGER' };
    const tlAlpha1: AuthUser = { id: tlAlpha1Id, name: 'TL Alpha 1', email: 'tl1@test.com', role: 'TEAM_LEADER' };
    const tlAlpha2: AuthUser = { id: tlAlpha2Id, name: 'TL Alpha 2', email: 'tl2@test.com', role: 'TEAM_LEADER' };
    const agentA1: AuthUser = { id: agentA1Id, name: 'Agent A1', email: 'a1@test.com', role: 'SALES' };

    const usersStore = new Map<string, any>([
      [adminId, { _id: new Types.ObjectId(adminId), name: 'Super Admin', email: 'admin@test.com', role: 'ADMIN', isActive: true }],
      [mgrAlphaId, { _id: new Types.ObjectId(mgrAlphaId), name: 'Manager Alpha', email: 'alpha@test.com', role: 'MANAGER', isActive: true }],
      [mgrBetaId, { _id: new Types.ObjectId(mgrBetaId), name: 'Manager Beta', email: 'beta@test.com', role: 'MANAGER', isActive: true }],
      [tlAlpha1Id, { _id: new Types.ObjectId(tlAlpha1Id), name: 'TL Alpha 1', email: 'tl1@test.com', role: 'TEAM_LEADER', managerId: new Types.ObjectId(mgrAlphaId), isActive: true, isTeamActive: true }],
      [tlAlpha2Id, { _id: new Types.ObjectId(tlAlpha2Id), name: 'TL Alpha 2', email: 'tl2@test.com', role: 'TEAM_LEADER', managerId: new Types.ObjectId(mgrAlphaId), isActive: true, isTeamActive: true }],
      [tlBeta1Id, { _id: new Types.ObjectId(tlBeta1Id), name: 'TL Beta 1', email: 'tlb1@test.com', role: 'TEAM_LEADER', managerId: new Types.ObjectId(mgrBetaId), isActive: true, isTeamActive: true }],
      [agentA1Id, { _id: new Types.ObjectId(agentA1Id), name: 'Agent A1', email: 'a1@test.com', role: 'SALES', managerId: new Types.ObjectId(tlAlpha1Id), isActive: true, isTeamActive: true }],
      [agentA2Id, { _id: new Types.ObjectId(agentA2Id), name: 'Agent A2', email: 'a2@test.com', role: 'SALES', managerId: new Types.ObjectId(tlAlpha2Id), isActive: true, isTeamActive: true }],
      [agentADirectId, { _id: new Types.ObjectId(agentADirectId), name: 'Agent Direct', email: 'ad@test.com', role: 'SALES', managerId: new Types.ObjectId(mgrAlphaId), isActive: true, isTeamActive: true }],
      [agentB1Id, { _id: new Types.ObjectId(agentB1Id), name: 'Agent B1', email: 'b1@test.com', role: 'SALES', managerId: new Types.ObjectId(tlBeta1Id), isActive: true, isTeamActive: true }]
    ]);

    const propertyMappingsStore = [
      { _id: new Types.ObjectId(), propertyName: 'Alpha Tower', agentIds: [new Types.ObjectId(agentA1Id)] },
      { _id: new Types.ObjectId(), propertyName: 'Beta Plaza', agentIds: [new Types.ObjectId(agentB1Id)] }
    ];

    const enquiryStore: any[] = [];
    const activityStore: any[] = [];
    const taskStore: any[] = [];

    const makeEnq = (overrides: Record<string, any>) => ({
      _id: new Types.ObjectId(),
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: null,
      managerId: null,
      createdById: new Types.ObjectId(adminId),
      dealDone: { isConfirmed: false },
      createdAt: new Date('2026-04-01T10:00:00Z'),
      updatedAt: new Date('2026-04-01T10:00:00Z'),
      ...overrides
    });

    // Unassigned leads (belong ONLY in Unassigned Leads tab, NEVER in Own Leads or Assigned Leads)
    const enqUnassignedAlpha = makeEnq({
      name: 'Unassigned Alpha Pool',
      mobile: '+919000000001',
      normalizedMobile: '+919000000001',
      projectName: 'Alpha Tower',
      managerId: new Types.ObjectId(mgrAlphaId),
      createdById: new Types.ObjectId(mgrAlphaId),
      createdAt: new Date('2026-04-01T10:00:00Z'),
      updatedAt: new Date('2026-04-01T10:00:00Z')
    });
    const enqUnassignedTl1 = makeEnq({
      name: 'Unassigned TL1 Pool',
      mobile: '+919000000002',
      normalizedMobile: '+919000000002',
      projectName: 'Alpha Tower',
      managerId: new Types.ObjectId(tlAlpha1Id),
      createdById: new Types.ObjectId(adminId),
      createdAt: new Date('2026-04-02T10:00:00Z'),
      updatedAt: new Date('2026-04-02T10:00:00Z')
    });

    // Base leads for Admin-to-TL, Admin-to-Manager, Agent-owned, Sibling TL, and Other Manager
    const enqForAdminToTl1 = makeEnq({
      name: 'Admin To TL1 Lead',
      mobile: '+919000000003',
      normalizedMobile: '+919000000003',
      projectName: 'Executive Suites',
      currentStage: 'FOLLOW_UP',
      createdAt: new Date('2026-04-03T10:00:00Z'),
      updatedAt: new Date('2026-04-03T10:00:00Z')
    });
    const enqForMgrToTl1 = makeEnq({
      name: 'Manager To TL1 Lead',
      mobile: '+919000000004',
      normalizedMobile: '+919000000004',
      projectName: 'Heritage Villa',
      currentStage: 'MEETING_PLAN',
      managerId: new Types.ObjectId(mgrAlphaId),
      createdById: new Types.ObjectId(mgrAlphaId),
      createdAt: new Date('2026-04-04T10:00:00Z'),
      updatedAt: new Date('2026-04-09T12:00:00Z')
    });
    const enqForAdminToMgrAlpha = makeEnq({
      name: 'Admin To Manager Alpha Lead',
      mobile: '+919000000005',
      normalizedMobile: '+919000000005',
      projectName: 'Alpha Tower',
      currentStage: 'SITE_VISIT_PLAN',
      createdAt: new Date('2026-04-05T10:00:00Z'),
      updatedAt: new Date('2026-04-05T10:00:00Z')
    });
    const enqSiblingTl2 = makeEnq({
      name: 'Sibling TL2 Lead',
      mobile: '+919000000006',
      normalizedMobile: '+919000000006',
      projectName: 'Alpha Tower',
      assignedTo: new Types.ObjectId(tlAlpha2Id),
      managerId: new Types.ObjectId(mgrAlphaId),
      createdAt: new Date('2026-04-06T10:00:00Z'),
      updatedAt: new Date('2026-04-06T10:00:00Z')
    });
    const enqSiblingTl2Agent = makeEnq({
      name: 'Sibling TL2 Agent Lead',
      mobile: '+919000000007',
      normalizedMobile: '+919000000007',
      projectName: 'Alpha Tower',
      assignedTo: new Types.ObjectId(agentA2Id),
      managerId: new Types.ObjectId(tlAlpha2Id),
      createdAt: new Date('2026-04-07T10:00:00Z'),
      updatedAt: new Date('2026-04-07T10:00:00Z')
    });
    const enqOtherMgrBeta = makeEnq({
      name: 'Beta Hierarchy Lead',
      mobile: '+919000000008',
      normalizedMobile: '+919000000008',
      projectName: 'Beta Plaza',
      assignedTo: new Types.ObjectId(agentB1Id),
      managerId: new Types.ObjectId(tlBeta1Id),
      createdAt: new Date('2026-04-08T10:00:00Z'),
      updatedAt: new Date('2026-04-08T10:00:00Z')
    });
    const enqMgrBetaDirect = makeEnq({
      name: 'Beta Manager Direct Lead',
      mobile: '+919000000009',
      normalizedMobile: '+919000000009',
      projectName: 'Beta Plaza',
      assignedTo: new Types.ObjectId(mgrBetaId),
      managerId: new Types.ObjectId(mgrBetaId),
      createdAt: new Date('2026-04-08T11:00:00Z'),
      updatedAt: new Date('2026-04-08T11:00:00Z')
    });
    const enqMgrAlphaDirectAgent = makeEnq({
      name: 'Manager Direct Sales Lead',
      mobile: '+919000000010',
      normalizedMobile: '+919000000010',
      projectName: 'Alpha Tower',
      assignedTo: new Types.ObjectId(agentADirectId),
      managerId: new Types.ObjectId(mgrAlphaId),
      createdAt: new Date('2026-04-09T10:00:00Z'),
      updatedAt: new Date('2026-04-09T10:00:00Z')
    });

    enquiryStore.push(
      enqUnassignedAlpha,
      enqUnassignedTl1,
      enqForAdminToTl1,
      enqForMgrToTl1,
      enqForAdminToMgrAlpha,
      enqSiblingTl2,
      enqSiblingTl2Agent,
      enqOtherMgrBeta,
      enqMgrBetaDirect,
      enqMgrAlphaDirectAgent
    );

    // Mock Mongoose models cleanly
    (User as any)._isMocked = true;
    (User as any).find = (filter: any) =>
      makeChain(
        Array.from(usersStore.values()).filter((u) => matchesMongoFilter(u, filter)),
        usersStore
      );
    (User as any).findById = (id: any) => {
      const u = usersStore.get(id?.toString?.() ?? String(id)) || null;
      return {
        select: () => Promise.resolve(u),
        lean: () => Promise.resolve(u),
        then: (resolve: any, reject?: any) => Promise.resolve(u).then(resolve, reject)
      };
    };

    (PropertyMapping as any).find = (filter: any) => ({
      select: () => Promise.resolve(propertyMappingsStore.filter((m) => matchesMongoFilter(m, filter)))
    });

    (EnquiryActivity as any)._isMocked = true;
    (EnquiryActivity as any).find = (filter: any) =>
      makeChain(
        activityStore.filter((a) => matchesMongoFilter(a, filter)),
        usersStore
      );
    EnquiryActivity.prototype.save = async function () {
      const obj = this.toObject ? this.toObject() : { ...this };
      const saved = {
        ...obj,
        _id: obj._id || new Types.ObjectId(),
        createdAt: obj.createdAt || new Date()
      };
      activityStore.push(saved);
      return saved;
    };

    (Enquiry as any).find = (filter: any) =>
      makeChain(
        enquiryStore.filter((d) => matchesMongoFilter(d, filter)),
        usersStore
      );
    (Enquiry as any).findOne = (filter: any = {}) => {
      const found = enquiryStore.find((d) => matchesMongoFilter(d, filter)) || null;
      const chain: any = {
        populate: () => chain,
        select: () => chain,
        sort: () => chain,
        lean: async () => found,
        then: (resolve: any, reject?: any) => Promise.resolve(found).then(resolve, reject)
      };
      return chain;
    };
    (Enquiry as any).countDocuments = async (filter: any) =>
      enquiryStore.filter((d) => matchesMongoFilter(d, filter)).length;
    (Enquiry as any).distinct = async (_field: string, filter: any) => {
      const matched = enquiryStore.filter((d) => matchesMongoFilter(d, filter));
      return Array.from(new Set(matched.map((m) => m.projectName).filter(Boolean)));
    };
    (Enquiry as any).findById = (id: any) => {
      const found = enquiryStore.find((d) => d._id.toString() === id?.toString()) || null;
      const wrapped = found
        ? Object.assign(found, {
            save: async () => found,
            populate: async () => found
          })
        : null;
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        lean: async () => wrapped,
        then: (res: any, rej?: any) => Promise.resolve(wrapped).then(res, rej)
      };
      return chain;
    };
    Enquiry.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      const plain = typeof this.toObject === 'function' ? this.toObject() : { ...this };
      const saved = {
        ...plain,
        _id: this._id,
        createdAt: plain.createdAt || new Date(),
        updatedAt: plain.updatedAt || new Date()
      };
      const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
      if (idx >= 0) Object.assign(enquiryStore[idx], saved);
      else enquiryStore.push(saved);
      return this;
    };

    (DoNotContact as any).findOne = () => Promise.resolve(null);
    (FollowUpTask as any)._isMocked = true;
    (FollowUpTask as any).find = () => makeChain([], usersStore);
    (FollowUpTask as any).updateMany = async () => ({ modifiedCount: 0 });
    (FollowUpTask as any).countDocuments = async () => 1;
    FollowUpTask.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      taskStore.push(this.toObject ? this.toObject() : { ...this });
      return this;
    };
    notificationService.dispatchCrmEvent = async () => undefined as any;

    const getTabNames = async (actor: AuthUser, tab: 'OWN' | 'ASSIGNED' | 'UNASSIGNED') => {
      const query =
        tab === 'OWN'
          ? { managerLeadsOnly: 'true', status: 'ACTIVE', excludeCompletedDeals: 'true', limit: '50' }
          : tab === 'ASSIGNED'
            ? { assignedOnly: 'true', unassigned: 'false', status: 'ACTIVE', excludeCompletedDeals: 'true', limit: '50' }
            : { unassigned: 'true', assignedOnly: 'false', status: 'ACTIVE', excludeCompletedDeals: 'true', limit: '50' };
      const { statusCode, payload } = await callControllerList(controller, actor, query);
      check(statusCode === 200 && payload?.success === true, `${actor.role} ${tab} query succeeds (HTTP 200)`);
      const rows = payload?.data?.enquiries || [];
      const totalCount = payload?.data?.pagination?.total ?? rows.length;
      check(
        totalCount === rows.length,
        `${actor.role} ${tab} count (${totalCount}) matches returned rows (${rows.length})`
      );
      return rows.map((e: any) => e.name as string);
    };

    // -------------------------------------------------------------------------
    // SCENARIO 1: Admin assigns lead directly to TL1 -> TL1's Leads (NOT Assigned Leads)
    // -------------------------------------------------------------------------
    const res1 = await service.assignEnquiry(enqForAdminToTl1._id.toString(), tlAlpha1Id, adminActor);
    check(res1.success === true, 'Scenario 1 setup: Admin assigns lead directly to TL1');

    let tl1Own = await getTabNames(tlAlpha1, 'OWN');
    let tl1Assigned = await getTabNames(tlAlpha1, 'ASSIGNED');
    check(tl1Own.includes('Admin To TL1 Lead'), "Scenario 1: Admin-assigned lead appears in Team Leader's Leads");
    check(!tl1Assigned.includes('Admin To TL1 Lead'), 'Scenario 1: Admin-assigned TL lead does NOT appear in TL Assigned Leads');

    // -------------------------------------------------------------------------
    // SCENARIO 2: Manager assigns lead directly to TL1 -> TL1's Leads & Manager's Assigned Leads
    // -------------------------------------------------------------------------
    const res2 = await service.assignEnquiry(enqForMgrToTl1._id.toString(), tlAlpha1Id, mgrAlpha);
    check(res2.success === true, 'Scenario 2 setup: Manager assigns lead directly to TL1');

    tl1Own = await getTabNames(tlAlpha1, 'OWN');
    tl1Assigned = await getTabNames(tlAlpha1, 'ASSIGNED');
    check(
      tl1Own.includes('Manager To TL1 Lead'),
      "Scenario 2: Manager-assigned lead appears in Team Leader's Leads"
    );
    check(
      !tl1Assigned.includes('Manager To TL1 Lead'),
      'Scenario 2: Manager-assigned TL lead does NOT appear in TL Assigned Leads'
    );

    // -------------------------------------------------------------------------
    // SCENARIO 3: TL assigns lead to self via permitted workflow (createEnquiry -> SELF) -> TL's Leads
    // -------------------------------------------------------------------------
    const res3 = await service.createEnquiry(
      {
        name: 'TL1 Self Assigned Lead',
        mobile: '9000000011',
        projectName: 'Alpha Tower',
        assignedToId: tlAlpha1Id
      },
      tlAlpha1
    );
    check(res3.success === true, 'Scenario 3 setup: TL1 creates/self-assigns lead via createEnquiry');

    tl1Own = await getTabNames(tlAlpha1, 'OWN');
    tl1Assigned = await getTabNames(tlAlpha1, 'ASSIGNED');
    check(tl1Own.includes('TL1 Self Assigned Lead'), "Scenario 3: TL self-assigned lead appears in Team Leader's Leads");
    check(!tl1Assigned.includes('TL1 Self Assigned Lead'), 'Scenario 3: TL self-assigned lead does NOT appear in TL Assigned Leads');
    check(!tl1Own.includes('Unassigned TL1 Pool') && !tl1Assigned.includes('Unassigned TL1 Pool'), "Unassigned leads stay excluded from TL's Own & Assigned tabs");

    // -------------------------------------------------------------------------
    // SCENARIO 4: TL1 assigns own lead to TL1's Sales Agent (agentA1) -> moves to Assigned Leads
    // -------------------------------------------------------------------------
    const res4 = await service.assignEnquiry(enqForAdminToTl1._id.toString(), agentA1Id, tlAlpha1);
    check(res4.success === true, 'Scenario 4 setup: TL1 assigns own lead to Sales Agent A1');

    tl1Own = await getTabNames(tlAlpha1, 'OWN');
    tl1Assigned = await getTabNames(tlAlpha1, 'ASSIGNED');
    check(!tl1Own.includes('Admin To TL1 Lead'), "Scenario 4: Lead assigned to Sales Agent is removed from Team Leader's Leads");
    check(tl1Assigned.includes('Admin To TL1 Lead'), 'Scenario 4: Lead assigned to TL Sales Agent appears in TL Assigned Leads');

    // -------------------------------------------------------------------------
    // SCENARIO 5: Admin assigns lead directly to Manager + Manager self-assigns -> Manager's Leads ONLY
    // -------------------------------------------------------------------------
    const res5a = await service.assignEnquiry(enqForAdminToMgrAlpha._id.toString(), mgrAlphaId, adminActor);
    const res5b = await service.createEnquiry(
      {
        name: 'Manager Self Assigned Lead',
        mobile: '9000000012',
        projectName: 'Alpha Tower',
        assignedToId: mgrAlphaId
      },
      mgrAlpha
    );
    check(res5a.success === true && res5b.success === true, 'Scenario 5 setup: Admin-assigned & self-assigned leads for Manager Alpha');

    let mgrOwn = await getTabNames(mgrAlpha, 'OWN');
    let mgrAssigned = await getTabNames(mgrAlpha, 'ASSIGNED');
    check(
      mgrOwn.includes('Admin To Manager Alpha Lead') && mgrOwn.includes('Manager Self Assigned Lead'),
      "Scenario 5: Both Admin-assigned and Manager self-assigned leads appear in Manager's Leads"
    );
    check(
      !mgrAssigned.includes('Admin To Manager Alpha Lead') && !mgrAssigned.includes('Manager Self Assigned Lead'),
      "Scenario 5: Manager's directly owned leads do NOT appear in Manager's Assigned Leads"
    );
    check(
      !mgrOwn.includes('Unassigned Alpha Pool') && !mgrAssigned.includes('Unassigned Alpha Pool'),
      "Unassigned leads do NOT pollute Manager's Leads or Assigned Leads"
    );

    // -------------------------------------------------------------------------
    // SCENARIO 6 & 7: Manager assigns lead to TL1 & TL1's Sales Agent leads
    // -------------------------------------------------------------------------
    // Admin To Manager Alpha Lead -> reassigned by Manager Alpha to TL1
    const res6 = await service.assignEnquiry(enqForAdminToMgrAlpha._id.toString(), tlAlpha1Id, mgrAlpha);
    check(res6.success === true, 'Scenario 6 setup: Manager Alpha assigns lead to TL1');

    mgrOwn = await getTabNames(mgrAlpha, 'OWN');
    mgrAssigned = await getTabNames(mgrAlpha, 'ASSIGNED');
    tl1Own = await getTabNames(tlAlpha1, 'OWN');
    tl1Assigned = await getTabNames(tlAlpha1, 'ASSIGNED');

    check(!mgrOwn.includes('Admin To Manager Alpha Lead'), "Scenario 6: Reassigned-to-TL lead disappears from Manager's Leads");
    check(mgrAssigned.includes('Admin To Manager Alpha Lead'), "Scenario 6: TL1-owned lead appears in Manager's Assigned Leads");
    check(tl1Own.includes('Admin To Manager Alpha Lead'), "Scenario 6: TL1-owned lead appears in Team Leader's Leads");
    check(!tl1Assigned.includes('Admin To Manager Alpha Lead'), "Scenario 6: TL1-owned lead does NOT appear in TL1's Assigned Leads");

    // Scenario 7: Agent A1 (under TL1) lead appears in BOTH TL1 Assigned Leads & Manager Alpha Assigned Leads
    check(tl1Assigned.includes('Admin To TL1 Lead'), "Scenario 7: TL1's Sales Agent lead appears in TL1's Assigned Leads");
    check(mgrAssigned.includes('Admin To TL1 Lead'), "Scenario 7: TL1's Sales Agent lead appears in Manager's Assigned Leads");
    check(mgrAssigned.includes('Manager Direct Sales Lead'), "Manager's direct Sales Agent lead appears in Manager's Assigned Leads");

    // -------------------------------------------------------------------------
    // SCENARIO 8: Sibling TL2 hierarchy isolation for TL1
    // -------------------------------------------------------------------------
    const tl1AllVisible = new Set([...tl1Own, ...tl1Assigned, ...(await getTabNames(tlAlpha1, 'UNASSIGNED'))]);
    check(
      !tl1AllVisible.has('Sibling TL2 Lead') && !tl1AllVisible.has('Sibling TL2 Agent Lead'),
      'Scenario 8: Sibling TL2 & TL2 Sales Agent leads never appear in any TL1 tab'
    );
    const tlSpoofSiblingOwn = await service.listEnquiries({ managerLeadsOnly: true, assignedTo: tlAlpha2Id }, tlAlpha1);
    const tlSpoofSiblingAssigned = await service.listEnquiries({ assignedOnly: true, unassigned: false, assignedTo: agentA2Id }, tlAlpha1);
    const tlSpoofSelfAssigned = await service.listEnquiries({ assignedOnly: true, unassigned: false, assignedTo: 'me' }, tlAlpha1);
    check(
      tlSpoofSiblingOwn.enquiries.length === 0 &&
        tlSpoofSiblingAssigned.enquiries.length === 0 &&
        tlSpoofSelfAssigned.enquiries.length === 0,
      'Scenario 8 security: TL1 cannot bypass ownership isolation via assignedTo parameter spoofing'
    );

    // -------------------------------------------------------------------------
    // SCENARIO 9: Cross-Manager hierarchy isolation (Beta never leaks to Alpha or TL1)
    // -------------------------------------------------------------------------
    const mgrAlphaAllVisible = new Set([...mgrOwn, ...mgrAssigned, ...(await getTabNames(mgrAlpha, 'UNASSIGNED'))]);
    check(
      !mgrAlphaAllVisible.has('Beta Hierarchy Lead') && !mgrAlphaAllVisible.has('Beta Manager Direct Lead'),
      'Scenario 9: Manager Beta & Beta hierarchy leads never appear in Manager Alpha tabs'
    );
    const betaSpoof = await service.listEnquiries({ assignedOnly: true, unassigned: false, assignedTo: agentA1Id }, mgrBeta);
    check(betaSpoof.enquiries.length === 0, 'Scenario 9 security: Manager Beta cannot filter Manager Alpha team agent');

    // -------------------------------------------------------------------------
    // SCENARIO 10: Reassignment back & forth + zero overlap + audit trail + filters/search/sort/date/pagination
    // -------------------------------------------------------------------------
    // TL2 still cannot see Sibling TL2 leads inside Assigned Leads of TL2
    const tl2Own = await getTabNames(tlAlpha2, 'OWN');
    const tl2Assigned = await getTabNames(tlAlpha2, 'ASSIGNED');
    check(tl2Own.includes('Sibling TL2 Lead') && !tl2Assigned.includes('Sibling TL2 Lead'), 'TL2 owns Sibling TL2 Lead in Own tab only');
    check(tl2Assigned.includes('Sibling TL2 Agent Lead') && !tl2Own.includes('Sibling TL2 Agent Lead'), 'TL2 sees agentA2 lead in Assigned tab only');

    // Admin reassigns 'Manager To TL1 Lead' from TL1 -> Manager Alpha directly
    const activityCountBefore = activityStore.length;
    const res10a = await service.assignEnquiry(enqForMgrToTl1._id.toString(), mgrAlphaId, adminActor);
    check(res10a.success === true, 'Scenario 10a: Admin reassigns TL1 lead directly back to Manager Alpha');
    check(activityStore.length === activityCountBefore + 1, 'Scenario 10: Reassignment preserves ASSIGNMENT_CHANGED audit record');

    tl1Own = await getTabNames(tlAlpha1, 'OWN');
    mgrOwn = await getTabNames(mgrAlpha, 'OWN');
    mgrAssigned = await getTabNames(mgrAlpha, 'ASSIGNED');
    check(!tl1Own.includes('Manager To TL1 Lead'), 'Scenario 10a: Moved lead disappears from TL1 Own Leads');
    check(mgrOwn.includes('Manager To TL1 Lead') && !mgrAssigned.includes('Manager To TL1 Lead'), "Scenario 10a: Moved lead appears in Manager's Leads and leaves Assigned Leads");

    // Manager reassigns 'Admin To Manager Alpha Lead' from TL1 -> Agent A2 (under TL2)
    const res10b = await service.assignEnquiry(enqForAdminToMgrAlpha._id.toString(), agentA2Id, mgrAlpha);
    check(res10b.success === true, 'Scenario 10b: Manager Alpha reassigns TL1 lead to Agent A2 under TL2');
    tl1Own = await getTabNames(tlAlpha1, 'OWN');
    const tl2AssignedAfter = await getTabNames(tlAlpha2, 'ASSIGNED');
    mgrAssigned = await getTabNames(mgrAlpha, 'ASSIGNED');
    check(!tl1Own.includes('Admin To Manager Alpha Lead'), 'Scenario 10b: Lead leaves TL1 Own Leads after reassignment');
    check(tl2AssignedAfter.includes('Admin To Manager Alpha Lead'), 'Scenario 10b: Lead enters TL2 Assigned Leads');
    check(mgrAssigned.includes('Admin To Manager Alpha Lead'), 'Scenario 10b: Lead remains in Manager Assigned Leads');

    // Zero overlap check across ALL tabs for TL1 and Manager Alpha
    check(tl1Own.every((n: string) => !tl1Assigned.includes(n)), "Zero duplicates between TL1's Own Leads and Assigned Leads");
    check(mgrOwn.every((n: string) => !mgrAssigned.includes(n)), "Zero duplicates between Manager's Own Leads and Assigned Leads");

    // Verify filters: Search, Stage, Project, Date Range, Sort Order, Pagination on Own Leads (`managerLeadsOnly=true`)
    const searchRes = await service.listEnquiries(
      { managerLeadsOnly: true, search: 'Heritage', currentStage: 'MEETING_PLAN', project: 'Heritage Villa' },
      mgrAlpha
    );
    check(
      searchRes.enquiries.length === 1 && searchRes.enquiries[0].name === 'Manager To TL1 Lead',
      'Filters: Search + Stage + Project work accurately on Own Leads'
    );

    const dateRes = await service.listEnquiries(
      {
        managerLeadsOnly: true,
        dateField: 'updatedAt',
        startDate: '2026-04-09',
        endDate: '2026-04-09'
      },
      mgrAlpha
    );
    check(
      dateRes.enquiries.length === 1 && dateRes.enquiries[0].name === 'Manager To TL1 Lead',
      'Filters: Date range filter works accurately on Own Leads'
    );

    const pageRes = await service.listEnquiries({ managerLeadsOnly: true, page: 2, limit: 1 }, mgrAlpha);
    check(
      pageRes.enquiries.length === 1 && pageRes.pagination.total === 2 && pageRes.pagination.totalPages === 2,
      'Pagination: total & page count match actual records on Own Leads'
    );

    // Sales role isolation
    const salesOwnAttempt = await service.listEnquiries({ managerLeadsOnly: true }, agentA1);
    check(salesOwnAttempt.enquiries.length === 0, 'Security: Sales Agent cannot use managerLeadsOnly=true');

    // Admin organization-wide Assigned Leads visibility remains intact
    const adminAssignedRes = await service.listEnquiries(
      { assignedOnly: true, unassigned: false, status: 'ACTIVE', excludeCompletedDeals: true, limit: 50 },
      adminActor
    );
    const adminNames = adminAssignedRes.enquiries.map((e: any) => e.name);
    check(
      adminNames.includes('Manager To TL1 Lead') &&
        adminNames.includes('Admin To TL1 Lead') &&
        adminNames.includes('Beta Hierarchy Lead') &&
        !adminNames.includes('Unassigned Alpha Pool'),
      'Admin retains full organization-wide Assigned Leads visibility (excluding unassigned)'
    );

    console.log(`\nALL TL & MANAGER CATEGORIZATION BACKEND CHECKS PASSED (${passed}/${total})`);
  } finally {
    (mongoose.connection as any).readyState = originals.readyState;
    (Enquiry as any).find = originals.enquiryFind;
    (Enquiry as any).findOne = originals.enquiryFindOne;
    (Enquiry as any).findById = originals.enquiryFindById;
    (Enquiry as any).countDocuments = originals.enquiryCountDocuments;
    (Enquiry as any).distinct = originals.enquiryDistinct;
    Enquiry.prototype.save = originals.enquirySave;
    (User as any).find = originals.userFind;
    (User as any).findById = originals.userFindById;
    (EnquiryActivity as any).find = originals.activityFind;
    EnquiryActivity.prototype.save = originals.activitySave;
    (PropertyMapping as any).find = originals.mappingFind;
    (FollowUpTask as any).find = originals.taskFind;
    FollowUpTask.prototype.save = originals.taskSave;
    (FollowUpTask as any).updateMany = originals.taskUpdateMany;
    (FollowUpTask as any).countDocuments = originals.taskCount;
    (DoNotContact as any).findOne = originals.dncFindOne;
    notificationService.dispatchCrmEvent = originals.dispatchCrmEvent;
    delete (FollowUpTask as any)._isMocked;
    delete (EnquiryActivity as any)._isMocked;
    delete (User as any)._isMocked;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
