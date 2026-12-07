/**
 * Neuways CRM - Master Update Verification Suite (Task 1 & Task 2B Backend)
 *
 * Independently tests:
 * - Task 1: Optional `remark` storage on create, legacy compatibility, retrieval,
 *   and strict role-scoped editing via PATCH /api/v1/enquiries/:id (`updateEnquiry`).
 * - Task 2B: `createdByMe=true` filter in GET /api/v1/enquiries (`EnquiryController.list`
 *   + `EnquiryService.listEnquiries`) for Manager's Leads tab, keeping Assigned Leads
 *   pipeline and role isolation intact.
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
    } else {
      const s = rawVal?.toString?.() ?? rawVal;
      const cmp = (cond as any)?.toString?.() ?? cond;
      if (s !== cmp) return false;
    }
  }
  return true;
}

const makeMockRes = () => {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: any) {
      this.body = data;
      return this;
    }
  };
  return res;
};

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Master Update (Task 1 Remark & Task 2B Manager Leads) Suite');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindOne = (Enquiry as any).findOne;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquiryCount = (Enquiry as any).countDocuments;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = Enquiry.prototype.populate;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origPropFind = (PropertyMapping as any).find;
  const origDispatch = (notificationService as any).dispatchCrmEvent;
  const origCreateNotif = (notificationService as any).createNotification;

  try {
    (mongoose.connection as any).readyState = 1;
    (notificationService as any).dispatchCrmEvent = async () => {};
    (notificationService as any).createNotification = async () => ({ success: true });

    // Schema checks for Task 1
    check(Boolean(Enquiry.schema.path('remark')), 'Task 1 Schema: Enquiry model defines optional remark field');
    check(Boolean(Enquiry.schema.path('description')), 'Task 1 Schema: Preserves existing description field cleanly');
    check(!Enquiry.schema.path('remark')?.isRequired, 'Task 1 Schema: Remark is strictly optional');

    const adminId = new Types.ObjectId();
    const mgrAlphaId = new Types.ObjectId();
    const mgrBetaId = new Types.ObjectId();
    const agentA1Id = new Types.ObjectId();
    const agentB1Id = new Types.ObjectId();

    const adminUser: AuthUser = { id: adminId.toString(), name: 'Admin Root', email: 'admin@neuways.local', role: 'ADMIN' };
    const mgrAlpha: AuthUser = { id: mgrAlphaId.toString(), name: 'Manager Alpha', email: 'mgr.a@neuways.local', role: 'MANAGER' };
    const mgrBeta: AuthUser = { id: mgrBetaId.toString(), name: 'Manager Beta', email: 'mgr.b@neuways.local', role: 'MANAGER' };
    const agentA1: AuthUser = { id: agentA1Id.toString(), name: 'Agent A1', email: 'a1@neuways.local', role: 'SALES' };
    const agentB1: AuthUser = { id: agentB1Id.toString(), name: 'Agent B1', email: 'b1@neuways.local', role: 'SALES' };

    const userStore: any[] = [
      { _id: adminId, id: adminId.toString(), name: adminUser.name, email: adminUser.email, role: 'ADMIN', isActive: true },
      { _id: mgrAlphaId, id: mgrAlphaId.toString(), name: mgrAlpha.name, email: mgrAlpha.email, role: 'MANAGER', isActive: true },
      { _id: mgrBetaId, id: mgrBetaId.toString(), name: mgrBeta.name, email: mgrBeta.email, role: 'MANAGER', isActive: true },
      { _id: agentA1Id, id: agentA1Id.toString(), name: agentA1.name, email: agentA1.email, role: 'SALES', isActive: true, managerId: mgrAlphaId, isTeamActive: true },
      { _id: agentB1Id, id: agentB1Id.toString(), name: agentB1.name, email: agentB1.email, role: 'SALES', isActive: true, managerId: mgrBetaId, isTeamActive: true }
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
            const dir = Number(sortSpec.createdAt) || -1;
            current.sort((a, b) => (new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()) * dir);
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
      const chain: any = { select: () => Promise.resolve(u), lean: async () => u, then: (res: any) => Promise.resolve(u).then(res) };
      return chain;
    };
    (DoNotContact as any).findOne = () => Promise.resolve(null);
    (PropertyMapping as any).find = () => makeChain([]);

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
    (FollowUpTask as any).find = (filter: any = {}) => makeChain(taskStore.filter((t) => matchesMongoFilter(t, filter)));
    FollowUpTask.prototype.save = async function () {
      if (!this._id) this._id = new Types.ObjectId();
      taskStore.push({ ...(this.toObject ? this.toObject() : this), _id: this._id });
      return this;
    };
    (EnquiryActivity as any)._isMocked = true;
    (EnquiryActivity as any).find = (filter: any = {}) => makeChain(activityStore.filter((a) => matchesMongoFilter(a, filter)));
    EnquiryActivity.prototype.save = async function () {
      if (!this._id) this._id = new Types.ObjectId();
      activityStore.push({ ...(this.toObject ? this.toObject() : this), _id: this._id });
      return this;
    };

    const service = new EnquiryService();
    const controller = new EnquiryController(service);

    // =========================================================================
    // TASK 1 TESTS: Optional Remark Creation, Display, Edit & Legacy Records
    // =========================================================================
    // 1. Legacy record without `remark`
    const legacyId = new Types.ObjectId();
    enquiryStore.push({
      _id: legacyId,
      name: 'Legacy Lead',
      mobile: '9830000001',
      normalizedMobile: '+919830000001',
      projectName: 'Old Oak Estate',
      description: 'Legacy requirement notes',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: agentA1Id,
      managerId: mgrAlphaId,
      createdById: agentA1Id,
      createdAt: new Date(Date.now() - 100000),
      updatedAt: new Date(Date.now() - 100000)
    });

    const legacyGet = await service.getEnquiryById(legacyId.toString(), agentA1);
    check(
      legacyGet.success === true &&
        legacyGet.enquiry?.remark === undefined &&
        legacyGet.enquiry?.description === 'Legacy requirement notes',
      'Task 1: Legacy enquiry without remark loads cleanly preserving description'
    );

    // 2. Create enquiry WITH remark via Controller -> persists through Zod schema & service
    const createWithRemarkRes = makeMockRes();
    await controller.create(
      {
        user: mgrAlpha,
        body: {
          name: 'Mgr Created Self Lead',
          mobile: '9830000002',
          projectName: 'Skyline Crest',
          assignedToId: mgrAlphaId.toString(),
          description: '3 BHK East facing',
          remark: 'VIP client prefers WhatsApp brochure first'
        }
      } as any,
      createWithRemarkRes
    );
    check(
      createWithRemarkRes.statusCode === 201 &&
        createWithRemarkRes.body?.data?.enquiry?.remark === 'VIP client prefers WhatsApp brochure first' &&
        createWithRemarkRes.body?.data?.enquiry?.description === '3 BHK East facing',
      'Task 1: Controller + Service createEnquiry persists optional remark alongside description'
    );
    const createdLeadId1 = createWithRemarkRes.body.data.enquiry._id.toString();

    // 3. Create enquiry WITHOUT remark succeeds seamlessly
    const createNoRemarkRes = makeMockRes();
    await controller.create(
      {
        user: mgrAlpha,
        body: {
          name: 'Mgr Created Team Lead',
          mobile: '9830000003',
          projectName: 'Emerald Heights',
          assignedToId: agentA1Id.toString()
        }
      } as any,
      createNoRemarkRes
    );
    check(
      createNoRemarkRes.statusCode === 201 && createNoRemarkRes.body?.data?.enquiry?.remark === undefined,
      'Task 1: Creating enquiry without remark succeeds cleanly'
    );

    // 4. PATCH /:id edit remark (Controller + Service) with strict RBAC
    const editByMgrRes = makeMockRes();
    await controller.update(
      {
        user: mgrAlpha,
        params: { id: createdLeadId1 },
        body: { remark: 'Updated remark: site visit after 5 PM' }
      } as any,
      editByMgrRes
    );
    check(
      editByMgrRes.statusCode === 200 &&
        editByMgrRes.body?.data?.enquiry?.remark === 'Updated remark: site visit after 5 PM' &&
        editByMgrRes.body?.data?.enquiry?.description === '3 BHK East facing',
      'Task 1: Manager edits remark via PATCH /:id without overwriting description'
    );

    // Assigned sales agent can edit own assigned lead remark
    const editOwnSalesRes = makeMockRes();
    await controller.update(
      {
        user: agentA1,
        params: { id: legacyId.toString() },
        body: { remark: 'Agent added profile remark on legacy lead' }
      } as any,
      editOwnSalesRes
    );
    check(
      editOwnSalesRes.statusCode === 200 &&
        editOwnSalesRes.body?.data?.enquiry?.remark === 'Agent added profile remark on legacy lead',
      'Task 1: Assigned Sales Agent can edit remark on own assigned lead'
    );

    // Cross-agent & cross-team edits blocked with 403 Forbidden
    const crossSalesEdit = makeMockRes();
    await controller.update(
      { user: agentB1, params: { id: legacyId.toString() }, body: { remark: 'Hack attempt' } } as any,
      crossSalesEdit
    );
    const crossMgrEdit = makeMockRes();
    await controller.update(
      { user: mgrBeta, params: { id: createdLeadId1 }, body: { remark: 'Cross team hack' } } as any,
      crossMgrEdit
    );
    check(
      crossSalesEdit.statusCode === 403 && crossMgrEdit.statusCode === 403,
      'Task 1 RBAC: Cross-agent and cross-team PATCH /:id remark edits return 403 Forbidden'
    );

    // Too-long remark (>2000 chars) returns 400 validation error
    const tooLongRes = makeMockRes();
    await controller.update(
      { user: adminUser, params: { id: createdLeadId1 }, body: { remark: 'a'.repeat(2005) } } as any,
      tooLongRes
    );
    check(tooLongRes.statusCode === 400, 'Task 1 Validation: Over-length remark rejected with HTTP 400');

    // =========================================================================
    // TASK 2B TESTS: Manager's Leads (`createdByMe=true`) vs Assigned Leads
    // =========================================================================
    // Seed 3 more leads:
    // - Manager Alpha created unassigned lead (MUST appear in Manager's Leads, NOT Assigned Leads)
    enquiryStore.push({
      _id: new Types.ObjectId(),
      name: 'Mgr Created Unassigned Lead',
      mobile: '9830000004',
      normalizedMobile: '+919830000004',
      projectName: 'Skyline Crest',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'MEETING_PLAN',
      assignedTo: null,
      managerId: mgrAlphaId,
      createdById: mgrAlphaId,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    // - Admin created lead assigned to Agent A1 (MUST appear in Alpha's Assigned Leads, NOT Manager's Leads)
    enquiryStore.push({
      _id: new Types.ObjectId(),
      name: 'Admin Created Alpha Team Lead',
      mobile: '9830000005',
      normalizedMobile: '+919830000005',
      projectName: 'Lotus Enclave',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: agentA1Id,
      managerId: null,
      createdById: adminId,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    // - Manager Beta created lead assigned to Agent B1 (MUST NOT appear for Manager Alpha anywhere)
    enquiryStore.push({
      _id: new Types.ObjectId(),
      name: 'Other Manager Created Lead',
      mobile: '9830000006',
      normalizedMobile: '+919830000006',
      projectName: 'Beta Plaza',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: agentB1Id,
      managerId: mgrBetaId,
      createdById: mgrBetaId,
      createdAt: new Date(),
      updatedAt: new Date()
    });

    // Query Manager's Leads via Controller (`?createdByMe=true`)
    const mgrLeadsRes = makeMockRes();
    await controller.list(
      {
        user: mgrAlpha,
        query: { createdByMe: 'true', excludeCompletedDeals: 'false', page: '1', limit: '10' }
      } as any,
      mgrLeadsRes
    );
    assert.strictEqual(mgrLeadsRes.statusCode, 200);
    const mgrLeadNames = (mgrLeadsRes.body.data.enquiries || []).map((e: any) => e.name).sort();
    assert.deepStrictEqual(mgrLeadNames, [
      'Mgr Created Self Lead',
      'Mgr Created Team Lead',
      'Mgr Created Unassigned Lead'
    ]);
    check(
      true,
      "Task 2B: Manager's Leads (createdByMe=true) returns strictly all 3 Manager Alpha created leads (self, team, unassigned)"
    );

    // Verify Sales Agent-created lead (Legacy Lead created by agentA1) NEVER appears in Manager's Leads
    check(
      !mgrLeadNames.includes('Legacy Lead') &&
        !mgrLeadNames.includes('Admin Created Alpha Team Lead') &&
        !mgrLeadNames.includes('Other Manager Created Lead'),
      "Task 2B Fix: Sales Agent, Admin, and other Manager leads are excluded from Manager's Leads"
    );

    // Search + Stage filter + Pagination on Manager's Leads
    const mgrSearchRes = await service.listEnquiries(
      { createdByMe: true, excludeCompletedDeals: false, search: 'Unassigned', currentStage: 'MEETING_PLAN' },
      mgrAlpha
    );
    check(
      mgrSearchRes.enquiries.length === 1 &&
        mgrSearchRes.enquiries[0].name === 'Mgr Created Unassigned Lead',
      "Task 2B: Search + Stage filter work cleanly inside Manager's Leads"
    );

    const mgrPageRes = await service.listEnquiries(
      { createdByMe: true, excludeCompletedDeals: false, page: 2, limit: 2 },
      mgrAlpha
    );
    check(
      mgrPageRes.pagination.total === 3 && mgrPageRes.pagination.totalPages === 2 && mgrPageRes.enquiries.length === 1,
      "Task 2B: Pagination works cleanly across Manager's Leads pages"
    );

    // Assign Manager Alpha's unassigned created lead to Agent A1 -> preserves createdById, records history, stays in Manager's Leads
    const unassignedMgrLead = enquiryStore.find((e) => e.name === 'Mgr Created Unassigned Lead');
    assert.ok(unassignedMgrLead, 'Expected unassigned Manager-created lead in store');
    const assignRes = await service.assignEnquiry(
      unassignedMgrLead._id.toString(),
      agentA1Id.toString(),
      mgrAlpha
    );
    const assignedEnquiry = assignRes.success ? assignRes.enquiry : undefined;
    const assignedTargetId =
      ((assignedEnquiry?.assignedTo as any)?._id || assignedEnquiry?.assignedTo)?.toString();
    check(
      assignRes.success === true &&
        assignedTargetId === agentA1Id.toString() &&
        assignedEnquiry?.createdById?.toString() === mgrAlphaId.toString() &&
        activityStore.some(
          (a) =>
            a.type === 'ASSIGNMENT_CHANGED' &&
            a.enquiryId?.toString() === unassignedMgrLead._id.toString()
        ),
      'Task 2B Fix: assignEnquiry updates assignedTo while preserving createdById and assignment history on Manager-created lead'
    );
    const mgrLeadsAfterAssign = await service.listEnquiries(
      { createdByMe: true, excludeCompletedDeals: false },
      mgrAlpha
    );
    check(
      mgrLeadsAfterAssign.enquiries.some((e: any) => e.name === 'Mgr Created Unassigned Lead'),
      "Task 2B Fix: Assigning Manager-created lead to Sales Agent keeps it visible in Manager's Leads"
    );

    // Even if a Manager-created lead is assigned outside active teamMembers (e.g. reassigned to external agentB1 or deactivated agent),
    // createdById === mgrAlphaId still keeps it in Manager's Leads because creator filtering never depends on teamIds/assignedTo
    enquiryStore.push({
      _id: new Types.ObjectId(),
      name: 'Mgr Created Reassigned Out Lead',
      mobile: '9830000007',
      normalizedMobile: '+919830000007',
      projectName: 'Horizon Tower',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: agentB1Id,
      managerId: mgrAlphaId,
      createdById: mgrAlphaId,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    const mgrLeadsStrictCreator = await service.listEnquiries(
      { createdByMe: true, excludeCompletedDeals: false },
      mgrAlpha
    );
    check(
      mgrLeadsStrictCreator.enquiries.some((e: any) => e.name === 'Mgr Created Reassigned Out Lead') &&
        mgrLeadsStrictCreator.enquiries.every((e: any) => e.createdById?.toString() === mgrAlphaId.toString()),
      "Task 2B Fix: Manager's Leads matches strictly createdById regardless of assignedTo/teamIds"
    );

    // Verify Assigned Leads tab query returns only subordinate team-assigned leads (excluding Manager self-held leads)
    const assignedLeadsRes = await service.listEnquiries(
      { assignedOnly: true, unassigned: false, status: 'ACTIVE', excludeCompletedDeals: true },
      mgrAlpha
    );
    const assignedNames = assignedLeadsRes.enquiries.map((e: any) => e.name).sort();
    assert.deepStrictEqual(assignedNames, [
      'Admin Created Alpha Team Lead',
      'Legacy Lead',
      'Mgr Created Team Lead',
      'Mgr Created Unassigned Lead'
    ]);
    check(
      !assignedNames.includes('Mgr Created Self Lead'),
      'Task 2B: Assigned Leads excludes Manager self-owned leads while keeping team-assigned leads'
    );

    // Sales Agent role isolation on createdByMe=true
    const salesCreatedRes = await service.listEnquiries(
      { createdByMe: true, excludeCompletedDeals: false },
      agentA1
    );
    check(
      salesCreatedRes.enquiries.length === 1 && salesCreatedRes.enquiries[0].name === 'Legacy Lead',
      'Task 2B Security: Sales Agent cannot view Manager or Admin created leads via createdByMe=true'
    );

    // Manager Beta isolation on createdByMe=true
    const mgrBetaRes = await service.listEnquiries(
      { createdByMe: true, excludeCompletedDeals: false },
      mgrBeta
    );
    check(
      mgrBetaRes.enquiries.length === 1 && mgrBetaRes.enquiries[0].name === 'Other Manager Created Lead',
      'Task 2B Security: Manager Beta sees strictly own created leads, zero cross-team leakage'
    );

    console.log('\n========================================================================');
    console.log(`Master Update Backend Results: ${passed} Passed, ${total - passed} Failed (Total: ${total})`);
    console.log('========================================================================\n');
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findOne = origEnquiryFindOne;
    (Enquiry as any).findById = origEnquiryFindById;
    (Enquiry as any).countDocuments = origEnquiryCount;
    Enquiry.prototype.save = origEnquirySave;
    Enquiry.prototype.populate = origEnquiryPopulate;
    (FollowUpTask as any).find = origTaskFind;
    FollowUpTask.prototype.save = origTaskSave;
    (EnquiryActivity as any).find = origActivityFind;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (DoNotContact as any).findOne = origDncFindOne;
    (PropertyMapping as any).find = origPropFind;
    (notificationService as any).dispatchCrmEvent = origDispatch;
    (notificationService as any).createNotification = origCreateNotif;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
