/**
 * Neuways CRM - Team Leader's Own Leads & Assigned Leads Reproduction Test Suite
 *
 * Covers all 8 verification scenarios for Team Leader & Manager lead visibility:
 * 1. Two leads assigned directly to TL (by Admin / Manager / self) both appear in Team Leader's Leads.
 * 2. Team Leader's Leads count shows 2 (supports both ObjectId and string assignedTo).
 * 3. Assigned Leads count remains 0 when no Sales Agent under TL has leads.
 * 4. Assigning a new eligible lead to TL's Sales Agent shows it under Assigned Leads without altering TL's Own Leads.
 * 5. Zero duplicate leads across Team Leader's Leads and Assigned Leads.
 * 6. Parent Manager sees own leads under Manager's Leads and combined hierarchy (TL + Sales) under Assigned Leads.
 * 7. Sibling TL and other Manager cannot see or access these leads.
 * 8. Pagination, project/stage/search filters, and sorting return consistent totals and rows.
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

function norm(val: any): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (val._id) return val._id.toString();
  if (val.id) return val.id.toString();
  return typeof val.toString === 'function' ? val.toString() : '';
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
        const rhs = cond.$ne instanceof Types.ObjectId ? cond.$ne.toString() : cond.$ne;
        const lhs = docVal instanceof Types.ObjectId ? docVal.toString() : docVal?._id?.toString() ?? docVal;
        if (rhs === null ? lhs === null || lhs === undefined : lhs === rhs) return false;
      }
      if ('$in' in cond) {
        const vals = (cond.$in || []).map((v: any) => (v instanceof Types.ObjectId ? v.toString() : v instanceof RegExp ? v : String(v)));
        const dv = docVal instanceof Types.ObjectId ? docVal.toString() : docVal?._id?.toString() ?? docVal;
        if (!vals.some((v: any) => (v instanceof RegExp ? v.test(String(dv || '')) : String(dv) === v))) return false;
      }
      if ('$nin' in cond) {
        const vals = (cond.$nin || []).map((v: any) => (v instanceof Types.ObjectId ? v.toString() : String(v)));
        const dv = docVal instanceof Types.ObjectId ? docVal.toString() : docVal?._id?.toString() ?? docVal;
        if (vals.includes(String(dv))) return false;
      }
      return true;
    }
  }
  const l = docVal instanceof Types.ObjectId ? docVal.toString() : docVal?._id?.toString() ?? docVal;
  const r = cond instanceof Types.ObjectId ? cond.toString() : cond?._id?.toString() ?? cond;
  return l === r;
}

function getPath(obj: any, p: string): any {
  return p.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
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
  let sortSpec: Record<string, 1 | -1> | null = null;
  const specs: any[] = [];
  const exec = async () => {
    let rows = rowsFn().map((d) => (resolvePop ? resolvePop({ ...d }, specs) : d));
    if (sortSpec) {
      const entries = Object.entries(sortSpec);
      rows.sort((a, b) => {
        for (const [f, dir] of entries) {
          const av = getPath(a, f);
          const bv = getPath(b, f);
          const ca = av instanceof Date ? av.getTime() : String(av ?? '');
          const cb = bv instanceof Date ? bv.getTime() : String(bv ?? '');
          if (ca < cb) return -1 * dir;
          if (ca > cb) return 1 * dir;
        }
        return 0;
      });
    }
    if (skipN > 0) rows = rows.slice(skipN);
    if (limitN !== null) rows = rows.slice(0, limitN);
    return rows;
  };
  const chain: any = {
    populate(spec: any) {
      specs.push(spec);
      return chain;
    },
    sort(s: any) {
      sortSpec = s;
      return chain;
    },
    select() {
      return chain;
    },
    skip(n: number) {
      skipN = n;
      return chain;
    },
    limit(n: number) {
      limitN = n;
      return chain;
    },
    lean() {
      return chain;
    },
    exec,
    then(res: any, rej: any) {
      return exec().then(res, rej);
    },
  };
  return chain;
}

async function apiGet(baseUrl: string, path: string, token: string) {
  const res = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json()) as any };
}

async function apiPatch(baseUrl: string, path: string, token: string, payload: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function runTests() {
  console.log('================================================================');
  console.log("Team Leader's Own Leads & Assigned Leads Verification Suite");
  console.log('================================================================\n');

  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origDb = (mongoose.connection as any).db;
  const origUserFind = User.find;
  const origUserFindById = User.findById;
  const origEnquiryFind = Enquiry.find;
  const origEnquiryFindById = Enquiry.findById;
  const origEnquiryCount = Enquiry.countDocuments;
  const origTaskFind = FollowUpTask.find;
  const origTaskCount = FollowUpTask.countDocuments;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActFind = EnquiryActivity.find;
  const origActSave = EnquiryActivity.prototype.save;
  const origPropFind = PropertyMapping.find;
  const origNotify = notificationService.createNotification;
  const origDispatch = notificationService.dispatchCrmEvent;

  let server: http.Server | null = null;

  try {
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    (notificationService as any).createNotification = async () => ({ success: true });
    (notificationService as any).dispatchCrmEvent = async () => {};

    const adminId = new Types.ObjectId();
    const muskanId = new Types.ObjectId();
    const otherMgrId = new Types.ObjectId();
    const santoshId = new Types.ObjectId();
    const otherTlId = new Types.ObjectId();
    const vijayId = new Types.ObjectId();

    const users: any[] = [
      { _id: adminId, name: 'Admin Root', email: 'admin@test.local', role: 'ADMIN', isActive: true, isTeamActive: true, managerId: null },
      { _id: muskanId, name: 'Muskan Verma', email: 'muskan@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
      { _id: otherMgrId, name: 'Other Manager', email: 'other.mgr@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
      { _id: santoshId, name: 'santosh kumar', email: 'santosh@test.local', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: muskanId },
      { _id: otherTlId, name: 'Sibling TL', email: 'other.tl@test.local', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: muskanId },
      { _id: vijayId, name: 'vijay', email: 'vijay@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: santoshId },
    ];

    const lead1Id = new Types.ObjectId();
    const lead2Id = new Types.ObjectId();
    const mgrOwnLeadId = new Types.ObjectId();
    const unassignedTlLeadId = new Types.ObjectId();

    // Two leads assigned to santosh kumar (Lead 1 Admin-assigned, Lead 2 Manager-assigned) + Muskan own lead + TL-scoped unassigned lead
    const enquiries: any[] = [
      {
        _id: lead1Id,
        name: 'munna sharma',
        mobile: '6789098767',
        normalizedMobile: '+916789098767',
        projectName: 'saya',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: santoshId,
        isAssignmentLocked: true,
        assignedBy: adminId,
        managerId: muskanId,
        createdById: adminId,
        dealDone: { isConfirmed: false },
        createdAt: new Date('2026-12-07T05:53:12Z'),
        updatedAt: new Date('2026-12-07T05:53:12Z'),
      },
      {
        _id: lead2Id,
        name: 'mohan das',
        mobile: '8909090989',
        normalizedMobile: '+918909090989',
        projectName: 'skyline',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        assignedTo: santoshId,
        isAssignmentLocked: true,
        assignedBy: muskanId,
        managerId: muskanId,
        createdById: muskanId,
        dealDone: { isConfirmed: false },
        createdAt: new Date('2026-12-07T06:43:20Z'),
        updatedAt: new Date('2026-12-07T06:44:20Z'),
      },
      {
        _id: mgrOwnLeadId,
        name: 'Muskan Own Lead',
        mobile: '9111111111',
        normalizedMobile: '+919111111111',
        projectName: 'emerald',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: muskanId,
        isAssignmentLocked: false,
        managerId: muskanId,
        createdById: muskanId,
        dealDone: { isConfirmed: false },
        createdAt: new Date('2026-12-07T04:00:00Z'),
        updatedAt: new Date('2026-12-07T04:00:00Z'),
      },
      {
        _id: unassignedTlLeadId,
        name: 'Fresh Unassigned Lead',
        mobile: '9222222222',
        normalizedMobile: '+919222222222',
        projectName: 'saya',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: null,
        isAssignmentLocked: false,
        managerId: santoshId,
        createdById: santoshId,
        dealDone: { isConfirmed: false },
        createdAt: new Date('2026-12-07T07:00:00Z'),
        updatedAt: new Date('2026-12-07T07:00:00Z'),
      },
    ];

    const resolvePop = (doc: any, specs: any[]) => {
      for (const spec of specs) {
        const p = typeof spec === 'string' ? spec : spec?.path;
        if (p === 'assignedTo' && doc.assignedTo) {
          const uid = norm(doc.assignedTo);
          const u = users.find((x) => x._id.toString() === uid);
          if (u) {
            const mgr = u.managerId ? users.find((x) => x._id.toString() === norm(u.managerId)) : null;
            doc.assignedTo = {
              _id: u._id,
              id: u._id.toString(),
              name: u.name,
              email: u.email,
              role: u.role,
              managerId: mgr ? { _id: mgr._id, id: mgr._id.toString(), name: mgr.name, role: mgr.role } : u.managerId,
            };
          }
        }
      }
      return doc;
    };

    const hydrate = (doc: any) => {
      const proxy = doc;
      proxy.save = async () => {
        const idx = enquiries.findIndex((e) => e._id.toString() === doc._id.toString());
        if (idx >= 0) enquiries[idx] = proxy;
        else enquiries.push(proxy);
        return proxy;
      };
      proxy.populate = async (path: any) => resolvePop(proxy, [path]);
      proxy.toObject = () => ({ ...proxy });
      return proxy;
    };

    (User as any).findById = (id: any) => {
      const uid = norm(id);
      const u = users.find((x) => x._id.toString() === uid) || null;
      const chain: any = {
        select: () => chain,
        lean: () => chain,
        exec: async () => u,
        then: (res: any, rej: any) => Promise.resolve(u).then(res, rej),
      };
      return chain;
    };
    (User as any).find = (f: any = {}) => makeChain(() => users.filter((u) => matchFilter(u, f)));
    (Enquiry as any).find = (f: any = {}) => makeChain(() => enquiries.filter((e) => matchFilter(e, f)), resolvePop);
    (Enquiry as any).findById = (id: any) => {
      const d = enquiries.find((e) => e._id.toString() === norm(id)) || null;
      const chain: any = {
        populate: () => chain,
        exec: async () => (d ? hydrate(d) : null),
        then: (res: any, rej: any) => Promise.resolve(d ? hydrate(d) : null).then(res, rej),
      };
      return chain;
    };
    (Enquiry as any).countDocuments = async (f: any = {}) => enquiries.filter((e) => matchFilter(e, f)).length;
    (FollowUpTask as any).find = () => makeChain(() => []);
    (FollowUpTask as any).countDocuments = async () => 1;
    (FollowUpTask.prototype as any).save = async function () {
      return this;
    };
    (EnquiryActivity as any).find = () => makeChain(() => []);
    (EnquiryActivity.prototype as any).save = async function () {
      return this;
    };
    (PropertyMapping as any).find = () => makeChain(() => []);

    const santoshToken = authService.generateToken({ id: santoshId.toString(), email: 'santosh@test.local', role: 'TEAM_LEADER' });
    const muskanToken = authService.generateToken({ id: muskanId.toString(), email: 'muskan@test.local', role: 'MANAGER' });
    const otherTlToken = authService.generateToken({ id: otherTlId.toString(), email: 'other.tl@test.local', role: 'TEAM_LEADER' });
    const otherMgrToken = authService.generateToken({ id: otherMgrId.toString(), email: 'other.mgr@test.local', role: 'MANAGER' });

    const app = createApp();
    server = app.listen(0);
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}/api/v1`;

    // 1 & 2. Both leads appear in Team Leader's Leads and count = 2
    const tlOwn1 = await apiGet(base, '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&page=1&limit=10', santoshToken);
    assert(
      tlOwn1.status === 200 &&
        tlOwn1.body?.data?.pagination?.total === 2 &&
        tlOwn1.body?.data?.enquiries?.length === 2,
      "1 & 2. Both leads assigned to santosh kumar appear under Team Leader's Leads (count = 2)"
    );

    // 3. Assigned Leads count remains 0 before any Sales Agent receives a lead
    const tlAssigned0 = await apiGet(base, '/enquiries?assignedOnly=true&unassigned=false&status=ACTIVE&excludeCompletedDeals=true&page=1&limit=10', santoshToken);
    assert(
      tlAssigned0.status === 200 &&
        tlAssigned0.body?.data?.pagination?.total === 0 &&
        tlAssigned0.body?.data?.enquiries?.length === 0,
      '3. Assigned Leads remains 0 when no Sales Agent under TL has received a lead'
    );

    // 4 & 5. Assigning eligible unassigned lead to TL Sales Agent (vijay) moves it into Assigned Leads with zero duplication
    const assignToVijay = await apiPatch(base, `/enquiries/${unassignedTlLeadId}/assign`, santoshToken, {
      assignedToId: vijayId.toString(),
    });
    const tlOwnAfter = await apiGet(base, '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&page=1&limit=10', santoshToken);
    const tlAssignedAfter = await apiGet(base, '/enquiries?assignedOnly=true&unassigned=false&status=ACTIVE&excludeCompletedDeals=true&page=1&limit=10', santoshToken);
    const ownIds = new Set((tlOwnAfter.body?.data?.enquiries || []).map((e: any) => e._id.toString()));
    const assignedIds = new Set((tlAssignedAfter.body?.data?.enquiries || []).map((e: any) => e._id.toString()));
    const hasOverlap = [...ownIds].some((id) => assignedIds.has(id));
    assert(
      assignToVijay.status === 200 &&
        tlOwnAfter.body?.data?.pagination?.total === 2 &&
        tlAssignedAfter.body?.data?.pagination?.total === 1 &&
        assignedIds.has(unassignedTlLeadId.toString()) &&
        !hasOverlap,
      "4 & 5. Sales Agent lead appears under Assigned Leads (1) while TL's Own Leads stays 2 with zero overlap"
    );

    // 6. Parent Manager Muskan Verma sees own lead under Manager's Leads and TL + Sales hierarchy leads under Assigned Leads
    const mgrOwn = await apiGet(base, '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&page=1&limit=10', muskanToken);
    const mgrAssigned = await apiGet(base, '/enquiries?assignedOnly=true&unassigned=false&status=ACTIVE&excludeCompletedDeals=true&page=1&limit=10', muskanToken);
    const mgrAssignedIds = new Set((mgrAssigned.body?.data?.enquiries || []).map((e: any) => e._id.toString()));
    assert(
      mgrOwn.body?.data?.pagination?.total === 1 &&
        mgrOwn.body?.data?.enquiries?.[0]?._id?.toString() === mgrOwnLeadId.toString() &&
        mgrAssigned.body?.data?.pagination?.total === 3 &&
        mgrAssignedIds.has(lead1Id.toString()) &&
        mgrAssignedIds.has(lead2Id.toString()) &&
        mgrAssignedIds.has(unassignedTlLeadId.toString()),
      "6. Manager sees own lead under Manager's Leads (1) and combined TL + Sales hierarchy under Assigned Leads (3)"
    );

    // 7. Sibling TL and Other Manager cannot access santosh kumar leads
    const otherTlOwn = await apiGet(base, '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true', otherTlToken);
    const otherTlAssigned = await apiGet(base, '/enquiries?assignedOnly=true&unassigned=false&status=ACTIVE&excludeCompletedDeals=true', otherTlToken);
    const otherMgrAssigned = await apiGet(base, '/enquiries?assignedOnly=true&unassigned=false&status=ACTIVE&excludeCompletedDeals=true', otherMgrToken);
    const otherMgrDirect = await apiGet(base, `/enquiries/${lead1Id}`, otherMgrToken);
    const otherTlDirect = await apiGet(base, `/enquiries/${lead1Id}`, otherTlToken);
    assert(
      otherTlOwn.body?.data?.pagination?.total === 0 &&
        otherTlAssigned.body?.data?.pagination?.total === 0 &&
        otherMgrAssigned.body?.data?.pagination?.total === 0 &&
        otherMgrDirect.status === 403 &&
        otherTlDirect.status === 403,
      '7. Sibling TL and Other Manager cannot see or directly access these leads'
    );

    // 8. Pagination, stage/project/search filters, and sorting consistency on Team Leader's Leads
    const page1 = await apiGet(base, '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&page=1&limit=1&sortBy=createdAt&sortOrder=desc', santoshToken);
    const page2 = await apiGet(base, '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&page=2&limit=1&sortBy=createdAt&sortOrder=desc', santoshToken);
    const filteredProject = await apiGet(base, '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&project=skyline', santoshToken);
    const filteredSearch = await apiGet(base, '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&search=munna', santoshToken);
    const filteredStage = await apiGet(base, '/enquiries?managerLeadsOnly=true&status=ACTIVE&excludeCompletedDeals=true&currentStage=MEETING_PLAN', santoshToken);
    assert(
      page1.body?.data?.pagination?.total === 2 &&
        page2.body?.data?.pagination?.total === 2 &&
        page1.body?.data?.enquiries?.[0]?._id !== page2.body?.data?.enquiries?.[0]?._id &&
        filteredProject.body?.data?.pagination?.total === 1 &&
        filteredSearch.body?.data?.pagination?.total === 1 &&
        filteredStage.body?.data?.pagination?.total === 1,
      "8. Pagination, project/search/stage filters, and sorting work consistently on Team Leader's Leads"
    );
  } finally {
    if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
    (mongoose.connection as any).db = origDb;
    User.find = origUserFind;
    User.findById = origUserFindById;
    Enquiry.find = origEnquiryFind;
    Enquiry.findById = origEnquiryFindById;
    Enquiry.countDocuments = origEnquiryCount;
    FollowUpTask.find = origTaskFind;
    FollowUpTask.countDocuments = origTaskCount;
    FollowUpTask.prototype.save = origTaskSave;
    EnquiryActivity.find = origActFind;
    EnquiryActivity.prototype.save = origActSave;
    PropertyMapping.find = origPropFind;
    notificationService.createNotification = origNotify;
    notificationService.dispatchCrmEvent = origDispatch;
    if (server) server.close();
  }

  console.log('\n================================================================');
  console.log(`TL Own Leads Test Results: ${passed} Passed, ${failed} Failed`);
  console.log('================================================================');
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Unhandled TL own leads test error:', err);
  process.exit(1);
});
