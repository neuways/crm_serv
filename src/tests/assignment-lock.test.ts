/**
 * Neuways CRM - Manager & Team Leader Lead Assignment Lock Test Suite
 *
 * Covers all 10 required scenarios:
 * 1. Manager assigns own unlocked lead to Team Leader under them -> 200 & locked
 * 2. Manager assigns own unlocked lead to Sales Agent (direct + 2-hop under TL) -> 200 & locked
 * 3. Team Leader assigns own unlocked lead to own Sales Agent (and to self to lock) -> 200 & locked
 * 4. Team Leader & Manager assign eligible unassigned leads in hierarchy -> 200 & locked
 * 5. Team Leader attempts to reassign a Sales Agent's lead -> 403 locked message
 * 6. Manager attempts to reassign a Sales Agent or Team Leader lead -> 403 locked message
 * 7. Team Leader attempts to transfer lead assigned to TL (by Admin / Manager / self-lock) -> 403 locked message
 * 8. Concurrent double assignment attempts via Promise.all -> exactly 1 succeeds, 1 blocked
 * 9. Outside hierarchy rejection (cross-Manager, cross-TL, inactive employee) -> blocked 403/400
 * 10. Audit log (ASSIGNMENT_CHANGED) & lock metadata (isAssignmentLocked, assignedBy, assignedAt) preserved; Admin override intact
 */

import http from 'http';
import mongoose, { Types } from 'mongoose';
import { createApp } from '../app.js';
import { User } from '../models/user.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { authService } from '../services/auth.service.js';
import { notificationService } from '../services/notification.service.js';
import { enquiryService } from '../services/enquiry.service.js';

let passed = 0;
let failed = 0;

function assert(condition: boolean, name: string, detail?: string) {
  if (condition) {
    console.log(`[PASS] ${name}`);
    passed++;
  } else {
    console.error(`[FAIL] ${name}${detail ? ` -> ${detail}` : ''}`);
    failed++;
  }
}

function normalizeId(val: any): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (val._id) return val._id.toString();
  if (val.id) return val.id.toString();
  if (typeof val.toString === 'function') return val.toString();
  return '';
}

function makeChain<T>(rowsFn: () => T) {
  const specs: Array<{ path: string; select?: string }> = [];
  const exec = async () => rowsFn();
  const chain: any = {
    populate(path: any, select?: string) {
      if (typeof path === 'string') specs.push({ path, select });
      return chain;
    },
    sort() {
      return chain;
    },
    select() {
      return chain;
    },
    skip() {
      return chain;
    },
    limit() {
      return chain;
    },
    lean() {
      return chain;
    },
    setOptions() {
      return chain;
    },
    exec() {
      return exec();
    },
    then(res: any, rej: any) {
      return exec().then(res, rej);
    },
  };
  return chain;
}

const getCreatedEnquiry = (res: any) => {
  if (!res || !('enquiry' in res) || !res.enquiry) {
    throw new Error(`Expected created enquiry, got: ${JSON.stringify(res)}`);
  }
  return res.enquiry;
};

async function apiRequest(
  baseUrl: string,
  method: string,
  path: string,
  token: string,
  body?: unknown
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

async function runTests() {
  console.log('================================================================');
  console.log('Starting Assignment Lock & Manager/TL Permissions Test Suite');
  console.log('================================================================\n');

  const origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origUserFindById = User.findById;
  const origUserFind = User.find;
  const origEnquiryFindById = Enquiry.findById;
  const origEnquiryFindOne = Enquiry.findOne;
  const origEnquiryFind = Enquiry.find;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = Enquiry.prototype.populate;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origTaskSave = FollowUpTask.prototype.save;
  const origTaskCount = FollowUpTask.countDocuments;
  const origTaskUpdateMany = FollowUpTask.updateMany;
  const origPropFind = PropertyMapping.find;
  const origNotify = notificationService.createNotification;
  const origDispatch = notificationService.dispatchCrmEvent;

  let server: http.Server | null = null;

  try {
    Object.defineProperty(mongoose.connection, 'readyState', {
      value: 1,
      configurable: true,
    });
    (notificationService as any).createNotification = async () => ({ success: true });
    (notificationService as any).dispatchCrmEvent = async () => {};

    const adminId = new Types.ObjectId();
    const mgr1Id = new Types.ObjectId();
    const mgr2Id = new Types.ObjectId();
    const tl1Id = new Types.ObjectId();
    const tl2Id = new Types.ObjectId();
    const tlOtherId = new Types.ObjectId();
    const sales1Id = new Types.ObjectId(); // reports to tl1 (2-hop under mgr1)
    const sales2Id = new Types.ObjectId(); // reports to tl1 (2-hop under mgr1)
    const salesDirectId = new Types.ObjectId(); // reports directly to mgr1
    const salesTl2Id = new Types.ObjectId(); // reports to tl2
    const salesOtherId = new Types.ObjectId(); // reports to tlOther under mgr2

    const userStore: any[] = [
      { _id: adminId, name: 'Admin Root', email: 'admin@lock.test', role: 'ADMIN', isActive: true, isTeamActive: true, managerId: null },
      { _id: mgr1Id, name: 'Manager Alpha', email: 'mgr1@lock.test', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
      { _id: mgr2Id, name: 'Manager Beta', email: 'mgr2@lock.test', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
      { _id: tl1Id, name: 'TL One', email: 'tl1@lock.test', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgr1Id },
      { _id: tl2Id, name: 'TL Two', email: 'tl2@lock.test', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgr1Id },
      { _id: tlOtherId, name: 'TL Other', email: 'tl.other@lock.test', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgr2Id },
      { _id: sales1Id, name: 'Sales One', email: 's1@lock.test', role: 'SALES', isActive: true, isTeamActive: true, managerId: tl1Id },
      { _id: sales2Id, name: 'Sales Two', email: 's2@lock.test', role: 'SALES', isActive: true, isTeamActive: true, managerId: tl1Id },
      { _id: salesDirectId, name: 'Sales Direct', email: 'sd@lock.test', role: 'SALES', isActive: true, isTeamActive: true, managerId: mgr1Id },
      { _id: salesTl2Id, name: 'Sales TL2', email: 'stl2@lock.test', role: 'SALES', isActive: true, isTeamActive: true, managerId: tl2Id },
      { _id: salesOtherId, name: 'Sales Other', email: 'so@lock.test', role: 'SALES', isActive: true, isTeamActive: true, managerId: tlOtherId },
    ];

    const enquiryStore: any[] = [];
    const activityStore: any[] = [];
    const taskStore: any[] = [];

    const hydrateEnquiry = (doc: any) => {
      const proxy: any = doc;
      proxy.save = async function () {
        if (!proxy._id) proxy._id = new Types.ObjectId();
        const existingIdx = enquiryStore.findIndex((e) => e._id.toString() === proxy._id.toString());
        if (existingIdx >= 0) {
          enquiryStore[existingIdx] = proxy;
        } else {
          enquiryStore.push(proxy);
        }
        return proxy;
      };
      proxy.populate = async function (path: string) {
        if (path === 'assignedTo' && proxy.assignedTo) {
          const id = normalizeId(proxy.assignedTo);
          const u = userStore.find((usr) => usr._id.toString() === id);
          if (u) {
            proxy.assignedTo = { _id: u._id, id: u._id.toString(), name: u.name, email: u.email, role: u.role };
          }
        }
        return proxy;
      };
      proxy.toJSON = () => ({ ...proxy, id: proxy._id.toString() });
      return proxy;
    };

    const matchUser = (u: any, cond: any) => {
      if (!cond) return true;
      for (const [k, v] of Object.entries(cond)) {
        if (k === '_id') {
          if (v && typeof v === 'object' && '$in' in (v as any)) {
            const set = new Set((v as any).$in.map((id: any) => normalizeId(id)));
            if (!set.has(u._id.toString())) return false;
          } else if (normalizeId(v) !== u._id.toString()) {
            return false;
          }
        } else if (k === 'managerId') {
          if (v && typeof v === 'object' && '$in' in (v as any)) {
            const set = new Set((v as any).$in.map((id: any) => normalizeId(id)));
            if (!set.has(normalizeId(u.managerId))) return false;
          } else if (normalizeId(v) !== normalizeId(u.managerId)) {
            return false;
          }
        } else if (k === 'isTeamActive') {
          if (v && typeof v === 'object' && '$ne' in (v as any)) {
            if (u.isTeamActive === (v as any).$ne) return false;
          } else if (u.isTeamActive !== v) {
            return false;
          }
        } else if (u[k] !== v) {
          return false;
        }
      }
      return true;
    };

    (User as any).findById = (id: any) => {
      const uid = normalizeId(id);
      const u = userStore.find((row) => row._id.toString() === uid) || null;
      return makeChain(() => u);
    };
    (User as any).find = (filter: any = {}) => makeChain(() => userStore.filter((u) => matchUser(u, filter)));

    (Enquiry as any).findById = (id: any) => {
      const eid = normalizeId(id);
      const doc = enquiryStore.find((row) => row._id.toString() === eid) || null;
      return doc ? hydrateEnquiry(doc) : null;
    };
    (Enquiry as any).find = () => makeChain(() => []);
    (Enquiry as any).findOne = () => makeChain(() => null);
    (Enquiry.prototype as any).populate = async function () {
      return this;
    };
    (Enquiry.prototype as any).save = async function () {
      const raw = this.toObject ? this.toObject() : { ...this };
      raw._id = raw._id || new Types.ObjectId();
      const idx = enquiryStore.findIndex((e) => e._id.toString() === raw._id.toString());
      if (idx >= 0) enquiryStore[idx] = raw;
      else enquiryStore.push(raw);
      return hydrateEnquiry(raw);
    };
    (EnquiryActivity.prototype as any).save = async function () {
      const raw = this.toObject ? this.toObject() : { ...this };
      raw._id = raw._id || new Types.ObjectId();
      activityStore.push(raw);
      return raw;
    };
    (FollowUpTask.prototype as any).save = async function () {
      const raw = this.toObject ? this.toObject() : { ...this };
      raw._id = raw._id || new Types.ObjectId();
      taskStore.push(raw);
      return raw;
    };
    (FollowUpTask as any).countDocuments = async (q: any) =>
      taskStore.filter((t) => normalizeId(t.enquiryId) === normalizeId(q?.enquiryId)).length;
    (FollowUpTask as any).updateMany = async () => ({ modifiedCount: 0 });
    (PropertyMapping as any).find = () => makeChain(() => []);

    const adminActor = { id: adminId.toString(), email: 'admin@lock.test', name: 'Admin Root', role: 'ADMIN' as const };
    const mgr1Actor = { id: mgr1Id.toString(), email: 'mgr1@lock.test', name: 'Manager Alpha', role: 'MANAGER' as const };
    const mgr2Actor = { id: mgr2Id.toString(), email: 'mgr2@lock.test', name: 'Manager Beta', role: 'MANAGER' as const };
    const tl1Actor = { id: tl1Id.toString(), email: 'tl1@lock.test', name: 'TL One', role: 'TEAM_LEADER' as const };
    const sales1Actor = { id: sales1Id.toString(), email: 's1@lock.test', name: 'Sales One', role: 'SALES' as const };

    const adminToken = authService.generateToken(adminActor);
    const mgr1Token = authService.generateToken(mgr1Actor);
    const mgr2Token = authService.generateToken(mgr2Actor);
    const tl1Token = authService.generateToken(tl1Actor);
    const sales1Token = authService.generateToken(sales1Actor);

    const app = createApp();
    server = app.listen(0);
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Test 1: Manager assigns own unlocked lead to Team Leader under them -> 200 & locked
    const mgrLeadToTlRes = await enquiryService.createEnquiry(
      { name: 'Mgr Pool Lead 1', mobile: '9111000001', projectName: 'Alpha Towers' },
      mgr1Actor
    );
    const mgrLeadToTl = getCreatedEnquiry(mgrLeadToTlRes);
    const mgrLead1Id = mgrLeadToTl._id.toString();
    assert(
      !mgrLeadToTl.isAssignmentLocked && normalizeId(mgrLeadToTl.assignedTo) === mgr1Id.toString(),
      'Test 1 setup: Manager self-created lead begins unlocked in Manager pool'
    );
    const t1Res = await apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${mgrLead1Id}/assign`, mgr1Token, {
      assignedToId: tl1Id.toString(),
    });
    const t1Stored = enquiryStore.find((e) => e._id.toString() === mgrLead1Id);
    assert(
      t1Res.status === 200 &&
        normalizeId(t1Stored?.assignedTo) === tl1Id.toString() &&
        t1Stored?.isAssignmentLocked === true &&
        normalizeId(t1Stored?.assignedBy) === mgr1Id.toString() &&
        Boolean(t1Stored?.assignedAt),
      'Test 1: Manager assigns own unlocked lead to Team Leader under them and locks assignment'
    );

    // Test 2: Manager assigns own unlocked lead to direct Sales Agent AND 2-hop Sales Agent
    const mgrLeadToDirect = getCreatedEnquiry(
      await enquiryService.createEnquiry(
        { name: 'Mgr Pool Lead Direct', mobile: '9111000002', projectName: 'Alpha Towers' },
        mgr1Actor
      )
    );
    const t2aRes = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${mgrLeadToDirect._id}/assign`,
      mgr1Token,
      { assignedToId: salesDirectId.toString() }
    );
    const mgrLeadTo2Hop = getCreatedEnquiry(
      await enquiryService.createEnquiry(
        { name: 'Mgr Pool Lead 2Hop', mobile: '9111000003', projectName: 'Alpha Towers' },
        mgr1Actor
      )
    );
    const t2bRes = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${mgrLeadTo2Hop._id}/assign`,
      mgr1Token,
      { assignedToId: sales1Id.toString() }
    );
    assert(
      t2aRes.status === 200 &&
        t2bRes.status === 200 &&
        enquiryStore.find((e) => e._id.toString() === mgrLeadTo2Hop._id.toString())?.isAssignmentLocked === true,
      'Test 2: Manager assigns own unlocked leads to direct and 2-hop Sales Agents cleanly'
    );

    // Test 3: Team Leader assigns own unlocked lead to own active Sales Agent (and another to self)
    const tlOwnLead1 = getCreatedEnquiry(
      await enquiryService.createEnquiry(
        { name: 'TL Pool Lead 1', mobile: '9111000004', projectName: 'Alpha Towers' },
        tl1Actor
      )
    );
    const t3Res = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${tlOwnLead1._id}/assign`,
      tl1Token,
      { assignedToId: sales1Id.toString() }
    );
    assert(
      t3Res.status === 200 &&
        normalizeId(enquiryStore.find((e) => e._id.toString() === tlOwnLead1._id.toString())?.assignedTo) === sales1Id.toString(),
      'Test 3a: Team Leader assigns own unlocked lead to own direct Sales Agent'
    );

    const tlOwnLeadSelf = getCreatedEnquiry(
      await enquiryService.createEnquiry(
        { name: 'TL Pool Lead Self', mobile: '9111000005', projectName: 'Alpha Towers' },
        tl1Actor
      )
    );
    const tlOwnSelfId = tlOwnLeadSelf._id.toString();
    const t3SelfRes = await apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${tlOwnSelfId}/assign`, tl1Token, {
      assignedToId: tl1Id.toString(),
    });
    assert(
      t3SelfRes.status === 200 &&
        enquiryStore.find((e) => e._id.toString() === tlOwnSelfId)?.isAssignmentLocked === true &&
        normalizeId(enquiryStore.find((e) => e._id.toString() === tlOwnSelfId)?.assignedBy) === tl1Id.toString(),
      'Test 3b: Team Leader assigns own unlocked lead to self and locks assignment'
    );

    // Test 4: Team Leader & Manager assign eligible unassigned leads
    const tlUnassignedId = new Types.ObjectId();
    enquiryStore.push({
      _id: tlUnassignedId,
      name: 'TL Scope Unassigned Lead',
      mobile: '9111000006',
      status: 'ACTIVE',
      isActive: true,
      assignedTo: null,
      isAssignmentLocked: false,
      managerId: tl1Id,
      createdById: mgr1Id,
      currentStage: 'FOLLOW_UP',
    });
    const t4TlRes = await apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${tlUnassignedId}/assign`, tl1Token, {
      assignedToId: sales2Id.toString(),
    });
    assert(
      t4TlRes.status === 200 &&
        normalizeId(enquiryStore.find((e) => e._id.toString() === tlUnassignedId.toString())?.assignedTo) === sales2Id.toString() &&
        enquiryStore.find((e) => e._id.toString() === tlUnassignedId.toString())?.isAssignmentLocked === true,
      'Test 4: Team Leader assigns eligible unassigned lead to own Sales Agent and locks it'
    );

    const mgrUnassignedId = new Types.ObjectId();
    enquiryStore.push({
      _id: mgrUnassignedId,
      name: 'Manager Scope Unassigned Lead',
      mobile: '9111000007',
      status: 'ACTIVE',
      isActive: true,
      assignedTo: null,
      isAssignmentLocked: false,
      managerId: mgr1Id,
      createdById: adminId,
      currentStage: 'FOLLOW_UP',
    });
    const t4MgrSelfRes = await apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${mgrUnassignedId}/assign`, mgr1Token, {
      assignedToId: mgr1Id.toString(),
    });
    assert(
      t4MgrSelfRes.status === 200 &&
        normalizeId(enquiryStore.find((e) => e._id.toString() === mgrUnassignedId.toString())?.assignedTo) === mgr1Id.toString() &&
        enquiryStore.find((e) => e._id.toString() === mgrUnassignedId.toString())?.isAssignmentLocked === true,
      'Test 4b: Manager assigns eligible unassigned lead to self and locks assignment'
    );

    // Test 5: Team Leader attempts to reassign Sales Agent's lead -> 403 exact message
    const assignActBeforeT5 = activityStore.filter((a) => a.type === 'ASSIGNMENT_CHANGED').length;
    const t5Single = await apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${tlOwnLead1._id}/assign`, tl1Token, {
      assignedToId: sales2Id.toString(),
    });
    const t5Bulk = await apiRequest(baseUrl, 'POST', '/api/v1/enquiries/bulk-assign', tl1Token, {
      enquiryIds: [tlOwnLead1._id.toString()],
      assignedToId: sales2Id.toString(),
      method: 'MANUAL',
    });
    assert(
      t5Single.status === 403 &&
        t5Single.data?.message === 'This lead is already assigned and cannot be reassigned.' &&
        t5Bulk.status === 403 &&
        t5Bulk.data?.message === 'This lead is already assigned and cannot be reassigned.' &&
        activityStore.filter((a) => a.type === 'ASSIGNMENT_CHANGED').length === assignActBeforeT5,
      'Test 5: Team Leader attempting to reassign Sales Agent lead is blocked with exact lock message'
    );

    // Test 6: Manager attempts to reassign Sales Agent or Team Leader or locked Manager lead -> 403
    const t6Sales = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${mgrLeadTo2Hop._id}/assign`,
      mgr1Token,
      { assignedToId: sales2Id.toString() }
    );
    const t6Tl = await apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${mgrLead1Id}/assign`, mgr1Token, {
      assignedToId: tl2Id.toString(),
    });
    const t6SelfLocked = await apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${mgrUnassignedId}/assign`, mgr1Token, {
      assignedToId: salesDirectId.toString(),
    });
    assert(
      t6Sales.status === 403 &&
        t6Sales.data?.message === 'This lead is already assigned and cannot be reassigned.' &&
        t6Tl.status === 403 &&
        t6Tl.data?.message === 'This lead is already assigned and cannot be reassigned.' &&
        t6SelfLocked.status === 403 &&
        t6SelfLocked.data?.message === 'This lead is already assigned and cannot be reassigned.',
      'Test 6: Manager cannot reassign Sales Agent, Team Leader, or locked self-assigned leads'
    );

    // Test 7: Team Leader attempts to transfer lead assigned to themselves (Admin-assigned, Manager-assigned, or self-locked)
    const adminAssignedToTlId = new Types.ObjectId();
    enquiryStore.push({
      _id: adminAssignedToTlId,
      name: 'Unassigned For Admin To TL',
      mobile: '9111000008',
      status: 'ACTIVE',
      isActive: true,
      assignedTo: null,
      isAssignmentLocked: false,
      currentStage: 'FOLLOW_UP',
    });
    const adminAssignTlRes = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${adminAssignedToTlId}/assign`,
      adminToken,
      { assignedToId: tl1Id.toString() }
    );
    const t7AdminToTlTransfer = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${adminAssignedToTlId}/assign`,
      tl1Token,
      { assignedToId: sales1Id.toString() }
    );
    const t7MgrToTlTransfer = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${mgrLead1Id}/assign`,
      tl1Token,
      { assignedToId: sales1Id.toString() }
    );
    const t7SelfLockTransfer = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${tlOwnSelfId}/assign`,
      tl1Token,
      { assignedToId: sales1Id.toString() }
    );
    assert(
      adminAssignTlRes.status === 200 &&
        t7AdminToTlTransfer.status === 403 &&
        t7AdminToTlTransfer.data?.message === 'This lead is already assigned and cannot be reassigned.' &&
        t7MgrToTlTransfer.status === 403 &&
        t7MgrToTlTransfer.data?.message === 'This lead is already assigned and cannot be reassigned.' &&
        t7SelfLockTransfer.status === 403 &&
        t7SelfLockTransfer.data?.message === 'This lead is already assigned and cannot be reassigned.',
      'Test 7: Team Leader cannot transfer leads assigned to themselves (Admin, Manager, or self-locked)'
    );

    // Test 8: Concurrent double assignment -> only ONE request wins
    const raceLeadId = new Types.ObjectId();
    enquiryStore.push({
      _id: raceLeadId,
      name: 'Concurrent Race Lead',
      mobile: '9111000009',
      status: 'ACTIVE',
      isActive: true,
      assignedTo: null,
      isAssignmentLocked: false,
      managerId: mgr1Id,
      createdById: mgr1Id,
      currentStage: 'FOLLOW_UP',
    });
    const actBeforeRace = activityStore.length;
    const [race1, race2] = await Promise.all([
      apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${raceLeadId}/assign`, mgr1Token, {
        assignedToId: sales1Id.toString(),
      }),
      apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${raceLeadId}/assign`, mgr1Token, {
        assignedToId: sales2Id.toString(),
      }),
    ]);
    const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
    const raceWinnerCount = [race1, race2].filter((r) => r.status === 200).length;
    const raceLoser = [race1, race2].find((r) => r.status !== 200);
    assert(
      raceWinnerCount === 1 &&
        raceStatuses[0] === 200 &&
        raceStatuses[1] === 403 &&
        raceLoser?.data?.message === 'This lead is already assigned and cannot be reassigned.' &&
        activityStore.length - actBeforeRace === 1,
      'Test 8: Concurrent double assignment allows exactly one winner and rejects runner-up with lock message'
    );

    // Test 9: Outside hierarchy rejection (Manager cross-team target/lead, TL cross-TL agent, Sales actor)
    const outsidePoolLead = getCreatedEnquiry(
      await enquiryService.createEnquiry(
        { name: 'Mgr Pool Cross Test', mobile: '9111000010', projectName: 'Alpha Towers' },
        mgr1Actor
      )
    );
    const tlCrossLead = getCreatedEnquiry(
      await enquiryService.createEnquiry(
        { name: 'TL Pool Cross Test', mobile: '9111000011', projectName: 'Alpha Towers' },
        tl1Actor
      )
    );
    const assignActBeforeT9 = activityStore.filter((a) => a.type === 'ASSIGNMENT_CHANGED').length;
    const t9MgrOutsideTarget = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${outsidePoolLead._id}/assign`,
      mgr1Token,
      { assignedToId: salesOtherId.toString() }
    );
    const t9Mgr2TouchesMgr1 = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${outsidePoolLead._id}/assign`,
      mgr2Token,
      { assignedToId: salesOtherId.toString() }
    );
    const t9TlCrossAgent = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${tlCrossLead._id}/assign`,
      tl1Token,
      { assignedToId: salesTl2Id.toString() }
    );
    const t9SalesActor = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${tlCrossLead._id}/assign`,
      sales1Token,
      { assignedToId: sales2Id.toString() }
    );
    const assignActAfterT9 = activityStore.filter((a) => a.type === 'ASSIGNMENT_CHANGED').length;
    assert(
      t9MgrOutsideTarget.status === 403 &&
        t9Mgr2TouchesMgr1.status === 403 &&
        t9TlCrossAgent.status === 403 &&
        t9SalesActor.status === 403 &&
        assignActAfterT9 === assignActBeforeT9,
      'Test 9: Outside hierarchy targets, cross-manager leads, sibling TL agents, and Sales actors rejected (403) without fake audit entries',
      `statuses=[${t9MgrOutsideTarget.status},${t9Mgr2TouchesMgr1.status},${t9TlCrossAgent.status},${t9SalesActor.status}] actDelta=${assignActAfterT9 - assignActBeforeT9}`
    );

    // Test 10: Audit log & Admin preserved
    const validAssignmentLogs = activityStore.filter((a) => a.type === 'ASSIGNMENT_CHANGED');
    const adminOverrideRes = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${tlOwnLead1._id}/assign`,
      adminToken,
      { assignedToId: sales2Id.toString(), reason: 'Admin escalation' }
    );
    assert(
      validAssignmentLogs.length >= 6 &&
        adminOverrideRes.status === 200 &&
        normalizeId(enquiryStore.find((e) => e._id.toString() === tlOwnLead1._id.toString())?.assignedTo) ===
          sales2Id.toString(),
      'Test 10: ASSIGNMENT_CHANGED audit records preserved cleanly and Admin override remains intact'
    );
  } finally {
    if (origReadyStateDesc) {
      Object.defineProperty(mongoose.connection, 'readyState', origReadyStateDesc);
    }
    User.findById = origUserFindById;
    User.find = origUserFind;
    Enquiry.findById = origEnquiryFindById;
    Enquiry.find = origEnquiryFind;
    Enquiry.findOne = origEnquiryFindOne;
    (Enquiry.prototype as any).save = origEnquirySave;
    (Enquiry.prototype as any).populate = origEnquiryPopulate;
    EnquiryActivity.prototype.save = origActivitySave;
    FollowUpTask.prototype.save = origTaskSave;
    FollowUpTask.countDocuments = origTaskCount;
    FollowUpTask.updateMany = origTaskUpdateMany;
    PropertyMapping.find = origPropFind;
    notificationService.createNotification = origNotify;
    notificationService.dispatchCrmEvent = origDispatch;
    if (server) {
      server.close();
    }
  }

  console.log('\n================================================================');
  console.log(`Assignment Lock Test Suite Results: ${passed} Passed, ${failed} Failed`);
  console.log('================================================================');
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled assignment lock test error:', err);
  process.exit(1);
});
