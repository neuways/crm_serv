/**
 * Verifies all 7 Manager & Team Leader creation, assignment, own-leads, and
 * assigned-leads scenarios + assignment lock invariants via real HTTP routes.
 */

import http from 'http';
import mongoose, { Types } from 'mongoose';
import { createApp } from '../app.js';
import { User } from '../models/user.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { DoNotContact } from '../models/do-not-contact.model.js';
import { authService } from '../services/auth.service.js';
import { notificationService } from '../services/notification.service.js';

let passed = 0;
let failed = 0;

function check(cond: boolean, label: string, detail?: string) {
  if (cond) {
    console.log(`[PASS] ${label}`);
    passed++;
  } else {
    console.error(`[FAIL] ${label}${detail ? ` -> ${detail}` : ''}`);
    failed++;
  }
}

function norm(val: any): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (val._id) return val._id.toString();
  if (val.id) return val.id.toString();
  return typeof val.toString === 'function' ? val.toString() : '';
}

function getPath(obj: any, p: string): any {
  return p.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

function matchCond(docVal: any, cond: any): boolean {
  if (cond === null) return docVal === null || docVal === undefined;
  if (cond instanceof RegExp) return typeof docVal === 'string' && cond.test(docVal);
  if (typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
    const ops = ['$exists', '$ne', '$in', '$nin'];
    if (ops.some((op) => op in cond)) {
      if ('$exists' in cond) {
        const ex = docVal !== undefined && docVal !== null;
        if (cond.$exists ? !ex : ex) return false;
      }
      if ('$ne' in cond) {
        const rhs = norm(cond.$ne);
        const lhs = norm(docVal);
        if (cond.$ne === null ? docVal === null || docVal === undefined : lhs === rhs) return false;
      }
      if ('$in' in cond) {
        const vals = (cond.$in || []).map((v: any) => (v instanceof RegExp ? v : norm(v)));
        const dv = norm(docVal);
        if (!vals.some((v: any) => (v instanceof RegExp ? v.test(dv) : dv === v))) return false;
      }
      if ('$nin' in cond) {
        const vals = (cond.$nin || []).map((v: any) => norm(v));
        const dv = norm(docVal);
        if (vals.includes(dv)) return false;
      }
      return true;
    }
  }
  return norm(docVal) === norm(cond);
}

function matchFilter(doc: any, filter: any = {}): boolean {
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$and') {
      if (!(v as any[]).every((sub) => matchFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$or') {
      if (!(v as any[]).some((sub) => matchFilter(doc, sub))) return false;
      continue;
    }
    if (!matchCond(getPath(doc, k), v)) return false;
  }
  return true;
}

function makeChain(rowsFn: () => any[], resolvePop?: (doc: any, specs: any[]) => any) {
  let skipN = 0;
  let limitN: number | null = null;
  const specs: any[] = [];
  const exec = async () => {
    let rows = rowsFn().map((d) => (resolvePop ? resolvePop({ ...d }, specs) : d));
    if (skipN > 0) rows = rows.slice(skipN);
    if (limitN !== null) rows = rows.slice(0, limitN);
    return rows;
  };
  const chain: any = {
    populate(s: any) { specs.push(s); return chain; },
    sort() { return chain; },
    select() { return chain; },
    skip(n: number) { skipN = n; return chain; },
    limit(n: number) { limitN = n; return chain; },
    lean() { return chain; },
    exec,
    then(res: any, rej: any) { return exec().then(res, rej); }
  };
  return chain;
}

async function reqJson(base: string, method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function runTests() {
  const adminId = new Types.ObjectId();
  const muskanId = new Types.ObjectId();
  const santoshId = new Types.ObjectId();
  const vijayId = new Types.ObjectId();
  const otherMgrId = new Types.ObjectId();
  const otherTlId = new Types.ObjectId();

  const users = [
    { _id: adminId, name: 'Admin Root', email: 'admin@test.local', role: 'ADMIN', isActive: true, managerId: null },
    { _id: muskanId, name: 'Muskan Verma', email: 'muskan@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: santoshId, name: 'Santosh Kumar', email: 'santosh@test.local', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: muskanId },
    { _id: vijayId, name: 'Vijay', email: 'vijay@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: santoshId },
    { _id: otherMgrId, name: 'Other Manager', email: 'othermgr@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: otherTlId, name: 'Other TL', email: 'othertl@test.local', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: otherMgrId }
  ];

  const enquiries: any[] = [];

  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origDb = (mongoose.connection as any).db;
  const origUserFind = User.find;
  const origUserFindById = User.findById;
  const origEnquiryFind = Enquiry.find;
  const origEnquiryFindById = Enquiry.findById;
  const origEnquiryFindOneAndUpdate = Enquiry.findOneAndUpdate;
  const origEnquiryCount = Enquiry.countDocuments;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = Enquiry.prototype.populate;
  const origTaskFind = FollowUpTask.find;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActFind = EnquiryActivity.find;
  const origActSave = EnquiryActivity.prototype.save;
  const origPropFind = PropertyMapping.find;
  const origDncFindOne = DoNotContact.findOne;
  const origNotify = notificationService.createNotification;
  const origDispatch = notificationService.dispatchCrmEvent;

  let server: http.Server | null = null;

  try {
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
    (mongoose.connection as any).db = { mock: true };

    const resolvePop = (doc: any, specs: any[]) => {
      if (specs.some((s) => s === 'assignedTo' || s?.path === 'assignedTo') && doc.assignedTo) {
        const uid = norm(doc.assignedTo);
        const u = users.find((x) => x._id.toString() === uid);
        if (u) {
          const sup1 = u.managerId ? users.find((x) => x._id.toString() === norm(u.managerId)) : null;
          const sup2 = sup1?.managerId ? users.find((x) => x._id.toString() === norm(sup1.managerId)) : null;
          doc.assignedTo = {
            _id: u._id,
            id: u._id.toString(),
            name: u.name,
            email: u.email,
            role: u.role,
            managerId: sup1
              ? {
                  _id: sup1._id,
                  id: sup1._id.toString(),
                  name: sup1.name,
                  role: sup1.role,
                  managerId: sup2 ? { _id: sup2._id, id: sup2._id.toString(), name: sup2.name, role: sup2.role } : null
                }
              : null
          };
        }
      }
      return doc;
    };

    const hydrate = (doc: any) => {
      doc.save = async () => {
        const idx = enquiries.findIndex((e) => e._id.toString() === doc._id.toString());
        if (idx >= 0) enquiries[idx] = doc;
        else enquiries.push(doc);
        return doc;
      };
      doc.populate = async (spec: any) => resolvePop(doc, [spec]);
      doc.toObject = () => ({ ...doc });
      return doc;
    };

    (Enquiry.prototype as any).populate = async function (spec: any) {
      return resolvePop(this, [spec]);
    };

    (Enquiry.prototype as any).save = async function () {
      const plain: any = {
        ...this.toObject(),
        _id: this._id || new Types.ObjectId(),
        createdAt: this.createdAt || new Date(),
        updatedAt: new Date()
      };
      plain.id = plain._id.toString();
      hydrate(plain);
      enquiries.push(plain);
      this._id = plain._id;
      this.assignedTo = plain.assignedTo;
      return plain;
    };

    (User as any).findById = (id: any) => {
      const uid = norm(id);
      const u = users.find((x) => x._id.toString() === uid) || null;
      const chain: any = {
        select: () => chain,
        lean: () => chain,
        exec: async () => u,
        then: (res: any, rej: any) => Promise.resolve(u).then(res, rej)
      };
      return chain;
    };
    (User as any).find = (f: any = {}) => makeChain(() => users.filter((u) => matchFilter(u, f)));
    (Enquiry as any).find = (f: any = {}) => makeChain(() => enquiries.filter((e) => matchFilter(e, f)), resolvePop);
    (Enquiry as any).findById = (id: any) => {
      const d = enquiries.find((e) => e._id.toString() === norm(id)) || null;
      const chain: any = {
        populate: (spec: any) => (d ? makeChain(() => [d], resolvePop).populate(spec) : chain),
        exec: async () => (d ? hydrate(d) : null),
        then: (res: any, rej: any) => Promise.resolve(d ? hydrate(d) : null).then(res, rej)
      };
      return chain;
    };
    (Enquiry as any).findOneAndUpdate = () => ({ populate: async () => null });
    (Enquiry as any).countDocuments = async (f: any = {}) => enquiries.filter((e) => matchFilter(e, f)).length;
    (FollowUpTask as any).find = () => makeChain(() => []);
    (FollowUpTask as any).countDocuments = async () => 0;
    (FollowUpTask.prototype as any).save = async function () { return this; };
    (EnquiryActivity as any).find = () => makeChain(() => []);
    (EnquiryActivity.prototype as any).save = async function () { return this; };
    (PropertyMapping as any).find = () => makeChain(() => []);
    (DoNotContact as any).findOne = () => ({
      sort: () => Promise.resolve(null),
      lean: () => Promise.resolve(null),
      then: (res: any, rej: any) => Promise.resolve(null).then(res, rej)
    });
    notificationService.createNotification = async () => null as any;
    notificationService.dispatchCrmEvent = async () => {};

    const adminToken = authService.generateToken({ id: adminId.toString(), email: 'admin@test.local', role: 'ADMIN' });
    const muskanToken = authService.generateToken({ id: muskanId.toString(), email: 'muskan@test.local', role: 'MANAGER' });
    const santoshToken = authService.generateToken({ id: santoshId.toString(), email: 'santosh@test.local', role: 'TEAM_LEADER' });

    const app = createApp();
    server = app.listen(0);
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}/api/v1`;

    // Seed one unassigned lead belonging to Muskan Verma for Scenario 3
    const unassignedForMgrId = new Types.ObjectId();
    enquiries.push(hydrate({
      _id: unassignedForMgrId,
      name: 'Unassigned Pool Lead',
      mobile: '9111111100',
      normalizedMobile: '9111111100',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: null,
      managerId: muskanId,
      createdById: adminId,
      createdAt: new Date()
    }));

    // Scenario 1: Admin creates & assigns a lead directly to Manager Muskan
    const s1 = await reqJson(base, 'POST', '/enquiries', adminToken, {
      name: 'Scenario 1 Lead',
      mobile: '9800000001',
      assignedToId: muskanId.toString()
    });
    const s1Id = s1.body?.data?.enquiry?._id?.toString();
    check(s1.status === 201 && Boolean(s1Id), 'Scenario 1 created', JSON.stringify(s1.body));

    // Scenario 2: Admin creates & assigns a lead directly to TL Santosh
    const s2 = await reqJson(base, 'POST', '/enquiries', adminToken, {
      name: 'Scenario 2 Lead',
      mobile: '9800000002',
      assignedToId: santoshId.toString()
    });
    const s2Id = s2.body?.data?.enquiry?._id?.toString();
    check(s2.status === 201 && Boolean(s2Id), 'Scenario 2 created');

    // Scenario 3: Manager assigns unassigned lead to TL Santosh
    const s3 = await reqJson(base, 'PATCH', `/enquiries/${unassignedForMgrId}/assign`, muskanToken, {
      assignedToId: santoshId.toString()
    });
    const s3Id = unassignedForMgrId.toString();
    check(s3.status === 200, 'Scenario 3 assigned to TL by Manager');

    // Scenario 4: TL creates a lead and assigns it to themselves
    const s4 = await reqJson(base, 'POST', '/enquiries', santoshToken, {
      name: 'Scenario 4 Self TL',
      mobile: '9800000004',
      assignedToId: santoshId.toString()
    });
    const s4Id = s4.body?.data?.enquiry?._id?.toString();
    check(s4.status === 201 && Boolean(s4Id), 'Scenario 4 TL self-created & self-assigned');

    // Scenario 5: Manager creates a lead and assigns it to themselves
    const s5 = await reqJson(base, 'POST', '/enquiries', muskanToken, {
      name: 'Scenario 5 Self Mgr',
      mobile: '9800000005',
      assignedToId: muskanId.toString()
    });
    const s5Id = s5.body?.data?.enquiry?._id?.toString();
    check(s5.status === 201 && Boolean(s5Id), 'Scenario 5 Manager self-created & self-assigned');

    // Scenario 6: TL creates a lead and assigns it to their Sales Agent Vijay
    const s6 = await reqJson(base, 'POST', '/enquiries', santoshToken, {
      name: 'Scenario 6 TL to Sales',
      mobile: '9800000006',
      assignedToId: vijayId.toString()
    });
    const s6Id = s6.body?.data?.enquiry?._id?.toString();
    check(s6.status === 201 && Boolean(s6Id), 'Scenario 6 TL created & assigned to Sales Agent');

    // Scenario 7: Manager creates a lead and assigns it to TL Santosh
    const s7 = await reqJson(base, 'POST', '/enquiries', muskanToken, {
      name: 'Scenario 7 Mgr to TL',
      mobile: '9800000007',
      assignedToId: santoshId.toString()
    });
    const s7Id = s7.body?.data?.enquiry?._id?.toString();
    check(s7.status === 201 && Boolean(s7Id), 'Scenario 7 Manager created & assigned to TL');

    // Query Santosh's Team Leader's Leads and Assigned Leads
    const tlOwnRes = await reqJson(base, 'GET', '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&limit=50', santoshToken);
    const tlAssignedRes = await reqJson(base, 'GET', '/enquiries?assignedOnly=true&unassigned=false&status=ACTIVE&excludeCompletedDeals=true&limit=50', santoshToken);
    const tlOwnIds = new Set((tlOwnRes.body?.data?.enquiries || []).map((e: any) => e._id.toString()));
    const tlAssignedIds = new Set((tlAssignedRes.body?.data?.enquiries || []).map((e: any) => e._id.toString()));

    check(
      tlOwnIds.has(s2Id) && tlOwnIds.has(s3Id) && tlOwnIds.has(s4Id) && tlOwnIds.has(s7Id) &&
        !tlOwnIds.has(s1Id) && !tlOwnIds.has(s5Id) && !tlOwnIds.has(s6Id) &&
        tlOwnRes.body?.data?.pagination?.total === 4,
      "TL Own Leads contains Scenarios 2, 3, 4, 7 ONLY (total = 4)",
      `got ${Array.from(tlOwnIds)}`
    );
    check(
      tlAssignedIds.has(s6Id) &&
        !tlAssignedIds.has(s2Id) && !tlAssignedIds.has(s3Id) && !tlAssignedIds.has(s4Id) && !tlAssignedIds.has(s7Id) &&
        tlAssignedRes.body?.data?.pagination?.total === 1,
      "TL Assigned Leads contains Scenario 6 ONLY (total = 1) with zero overlap"
    );

    // Query Muskan's Manager's Leads and Assigned Leads
    const mgrOwnRes = await reqJson(base, 'GET', '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&limit=50', muskanToken);
    const mgrAssignedRes = await reqJson(base, 'GET', '/enquiries?assignedOnly=true&unassigned=false&status=ACTIVE&excludeCompletedDeals=true&limit=50', muskanToken);
    const mgrOwnIds = new Set((mgrOwnRes.body?.data?.enquiries || []).map((e: any) => e._id.toString()));
    const mgrAssignedIds = new Set((mgrAssignedRes.body?.data?.enquiries || []).map((e: any) => e._id.toString()));

    check(
      mgrOwnIds.has(s1Id) && mgrOwnIds.has(s5Id) &&
        !mgrOwnIds.has(s2Id) && !mgrOwnIds.has(s3Id) && !mgrOwnIds.has(s4Id) && !mgrOwnIds.has(s6Id) && !mgrOwnIds.has(s7Id) &&
        mgrOwnRes.body?.data?.pagination?.total === 2,
      "Manager Own Leads contains Scenarios 1 & 5 ONLY (total = 2)"
    );
    check(
      mgrAssignedIds.has(s2Id) && mgrAssignedIds.has(s3Id) && mgrAssignedIds.has(s4Id) && mgrAssignedIds.has(s6Id) && mgrAssignedIds.has(s7Id) &&
        !mgrAssignedIds.has(s1Id) && !mgrAssignedIds.has(s5Id) &&
        mgrAssignedRes.body?.data?.pagination?.total === 5,
      "Manager Assigned Leads contains Scenarios 2, 3, 4, 6, 7 ONLY (total = 5) with zero overlap"
    );

    // Assignment Lock preserved: TL cannot reassign Admin-assigned or Manager-assigned lead; Manager cannot reassign Sales-assigned lead
    const tlReassignLock = await reqJson(base, 'PATCH', `/enquiries/${s2Id}/assign`, santoshToken, { assignedToId: vijayId.toString() });
    const mgrReassignLock = await reqJson(base, 'PATCH', `/enquiries/${s6Id}/assign`, muskanToken, { assignedToId: santoshId.toString() });
    const tlCrossTeamCreate = await reqJson(base, 'POST', '/enquiries', santoshToken, { name: 'Bad Cross', mobile: '9800000099', assignedToId: otherTlId.toString() });
    check(
      tlReassignLock.status === 403 && mgrReassignLock.status === 403 && tlCrossTeamCreate.status >= 400,
      'Assignment lock (403) and hierarchy create isolation remain enforced'
    );
  } finally {
    if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
    (mongoose.connection as any).db = origDb;
    User.find = origUserFind;
    User.findById = origUserFindById;
    Enquiry.find = origEnquiryFind;
    Enquiry.findById = origEnquiryFindById;
    Enquiry.findOneAndUpdate = origEnquiryFindOneAndUpdate;
    Enquiry.countDocuments = origEnquiryCount;
    (Enquiry.prototype as any).save = origEnquirySave;
    (Enquiry.prototype as any).populate = origEnquiryPopulate;
    FollowUpTask.find = origTaskFind;
    (FollowUpTask.prototype as any).save = origTaskSave;
    EnquiryActivity.find = origActFind;
    (EnquiryActivity.prototype as any).save = origActSave;
    PropertyMapping.find = origPropFind;
    (DoNotContact as any).findOne = origDncFindOne;
    notificationService.createNotification = origNotify;
    notificationService.dispatchCrmEvent = origDispatch;
    if (server) server.close();
  }

  console.log(`\nManager & TL Scenario Results: ${passed} Passed, ${failed} Failed`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
