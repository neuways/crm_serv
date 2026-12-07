/**
 * Neuways CRM - Team Leader (TEAM_LEADER) & 4-Level Hierarchy Test Suite
 *
 * Verifies non-destructively (in-memory Mongoose store + live Express routes):
 * 1. Strict 4-level role hierarchy: ADMIN -> MANAGER -> TEAM_LEADER -> SALES
 * 2. Only ADMIN can create user accounts; MANAGER, TEAM_LEADER, SALES receive HTTP 403
 * 3. Admin can create & assign TEAM_LEADER -> MANAGER and SALES -> TEAM_LEADER / MANAGER / UNASSIGNED
 * 4. Cycle & invalid-parent validation blocks circular or upside-down supervision
 * 5. Manager assigns existing unassigned TEAM_LEADER & organizes SALES under TL (blocked cross-Manager)
 * 6. Manager dashboard/team/leads/deals/followups aggregate own + TL + TL's Sales without seeing other Managers
 * 7. Team Leader claims unassigned SALES agents (blocked cross-team/manager transfer)
 * 8. Team Leader assigns unassigned / TL-held leads to own active SALES agents
 * 9. CRITICAL: Team Leader CANNOT reassign any already-assigned lead (HTTP 403), whereas Manager can within hierarchy
 * 10. Sibling Team Leader isolation & direct ID/URL spoofing blocked (HTTP 403)
 * 11. Sales Agent isolated strictly to own leads & denied management endpoints (HTTP 403)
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

function normalizeId(val: any): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (val._id) return val._id.toString();
  if (val.id) return val.id.toString();
  if (typeof val.toString === 'function') return val.toString();
  return '';
}

function getNestedValue(obj: any, path: string): any {
  const parts = path.split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

function matchesCondition(docVal: any, cond: any): boolean {
  if (cond === null) {
    return docVal === null || docVal === undefined;
  }
  if (cond instanceof RegExp) {
    return typeof docVal === 'string' && cond.test(docVal);
  }
  if (typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
    const ops = ['$exists', '$ne', '$in', '$nin', '$not', '$gte', '$lte', '$gt', '$lt'];
    if (ops.some((op) => op in cond)) {
      if ('$exists' in cond) {
        const exists = docVal !== undefined && docVal !== null;
        if ((cond.$exists ? exists : !exists) === false) return false;
      }
      if ('$ne' in cond) {
        const neVal = cond.$ne instanceof Types.ObjectId ? cond.$ne.toString() : cond.$ne;
        const curStr = docVal instanceof Types.ObjectId ? docVal.toString() : docVal?._id?.toString() ?? docVal;
        if (neVal === null) {
          if (curStr === null || curStr === undefined) return false;
        } else if (curStr === neVal) {
          return false;
        }
      }
      if ('$in' in cond) {
        const vals = (cond.$in || []).map((v: any) =>
          v instanceof Types.ObjectId ? v.toString() : v instanceof RegExp ? v : String(v)
        );
        const matched = Array.isArray(docVal)
          ? docVal.some((dv) =>
              vals.some((v: any) => (v instanceof RegExp ? v.test(String(dv)) : normalizeId(dv) === v))
            )
          : (() => {
              const docStr =
                docVal instanceof Types.ObjectId ? docVal.toString() : docVal?._id?.toString() ?? docVal;
              return vals.some((v: any) =>
                v instanceof RegExp ? v.test(String(docStr || '')) : String(docStr) === v
              );
            })();
        if (!matched) return false;
      }
      if ('$nin' in cond) {
        const vals = (cond.$nin || []).map((v: any) => (v instanceof Types.ObjectId ? v.toString() : String(v)));
        const docStr = docVal instanceof Types.ObjectId ? docVal.toString() : docVal?._id?.toString() ?? docVal;
        if (vals.includes(String(docStr))) return false;
      }
      if ('$not' in cond) {
        if (matchesCondition(docVal, cond.$not)) return false;
      }
      if ('$gte' in cond || '$lte' in cond || '$gt' in cond || '$lt' in cond) {
        const numOrTime = docVal instanceof Date ? docVal.getTime() : docVal;
        if (numOrTime === undefined || numOrTime === null) return false;
        if ('$gte' in cond) {
          const cmp = cond.$gte instanceof Date ? cond.$gte.getTime() : cond.$gte;
          if (numOrTime < cmp) return false;
        }
        if ('$lte' in cond) {
          const cmp = cond.$lte instanceof Date ? cond.$lte.getTime() : cond.$lte;
          if (numOrTime > cmp) return false;
        }
        if ('$gt' in cond) {
          const cmp = cond.$gt instanceof Date ? cond.$gt.getTime() : cond.$gt;
          if (numOrTime <= cmp) return false;
        }
        if ('$lt' in cond) {
          const cmp = cond.$lt instanceof Date ? cond.$lt.getTime() : cond.$lt;
          if (numOrTime >= cmp) return false;
        }
      }
      return true;
    }
  }

  const left = docVal instanceof Types.ObjectId ? docVal.toString() : docVal?._id?.toString() ?? docVal;
  const right = cond instanceof Types.ObjectId ? cond.toString() : cond?._id?.toString() ?? cond;
  return left === right;
}

function matchesFilter(doc: any, filter: any = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;

  for (const [key, value] of Object.entries(filter)) {
    if (key === '$and') {
      if (!(value as any[]).every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === '$or') {
      if (!(value as any[]).some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === '$nor') {
      if ((value as any[]).some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const docVal = getNestedValue(doc, key);
    if (!matchesCondition(docVal, value)) return false;
  }
  return true;
}

function createQueryChain<T extends Record<string, any>>(
  rawRows: T[],
  resolver: (doc: T, populateSpecs: Array<{ path: string; select?: string }>) => any
) {
  let limitVal: number | null = null;
  let skipVal = 0;
  let sortSpec: Record<string, 1 | -1> | null = null;
  const populateSpecs: Array<{ path: string; select?: string }> = [];

  const exec = async () => {
    let rows = rawRows.map((d) => resolver({ ...d }, populateSpecs));
    if (sortSpec) {
      const entries = Object.entries(sortSpec);
      rows.sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = getNestedValue(a, field);
          const bv = getNestedValue(b, field);
          const cmpA = av instanceof Date ? av.getTime() : String(av ?? '');
          const cmpB = bv instanceof Date ? bv.getTime() : String(bv ?? '');
          if (cmpA < cmpB) return -1 * dir;
          if (cmpA > cmpB) return 1 * dir;
        }
        return 0;
      });
    }
    if (skipVal > 0) rows = rows.slice(skipVal);
    if (limitVal !== null) rows = rows.slice(0, limitVal);
    return rows;
  };

  const chain: any = {
    populate(path: any, select?: string) {
      if (typeof path === 'string') {
        populateSpecs.push({ path, select });
      } else if (path && typeof path === 'object' && path.path) {
        populateSpecs.push({ path: path.path, select: path.select });
      }
      return chain;
    },
    sort(spec: Record<string, 1 | -1>) {
      sortSpec = spec;
      return chain;
    },
    select() {
      return chain;
    },
    skip(n: number) {
      skipVal = n;
      return chain;
    },
    limit(n: number) {
      limitVal = n;
      return chain;
    },
    lean() {
      return exec();
    },
    then(resolve: any, reject: any) {
      return exec().then(resolve, reject);
    },
  };
  return chain;
}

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
  console.log('Starting Team Leader (TEAM_LEADER) & 4-Level Hierarchy Test Suite');
  console.log('================================================================\n');

  (mongoose.connection as any).readyState = 1;
  (notificationService as any).createNotification = async () => ({ success: true });

  // Users in 4-level hierarchy:
  // admin -> mgr1 -> tl1 -> sales1 (assigned lead1) & sales2 (assigned lead2)
  //                -> tl2 -> sales3 (assigned lead3)
  //       -> mgr1 -> salesDirect (assigned leadDirect)
  //       -> mgr2 -> tlOther -> salesOther (assigned leadOther)
  // Unassigned pools: tlUnassigned, salesUnassigned
  const adminId = new Types.ObjectId();
  const mgr1Id = new Types.ObjectId();
  const mgr2Id = new Types.ObjectId();
  const tl1Id = new Types.ObjectId();
  const tl2Id = new Types.ObjectId();
  const tlOtherId = new Types.ObjectId();
  const tlUnassignedId = new Types.ObjectId();
  const sales1Id = new Types.ObjectId();
  const sales2Id = new Types.ObjectId();
  const sales3Id = new Types.ObjectId();
  const salesDirectId = new Types.ObjectId();
  const salesOtherId = new Types.ObjectId();
  const salesUnassignedId = new Types.ObjectId();

  const userStore: any[] = [
    {
      _id: adminId,
      name: 'Admin Root',
      email: 'admin@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'ADMIN',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    },
    {
      _id: mgr1Id,
      name: 'Manager One',
      email: 'mgr1@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'MANAGER',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: new Date('2026-01-02T00:00:00Z'),
    },
    {
      _id: mgr2Id,
      name: 'Manager Two',
      email: 'mgr2@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'MANAGER',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: new Date('2026-01-03T00:00:00Z'),
    },
    {
      _id: tl1Id,
      name: 'Team Leader Alpha',
      email: 'tl1@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'TEAM_LEADER',
      isActive: true,
      isTeamActive: true,
      managerId: mgr1Id,
      createdAt: new Date('2026-01-04T00:00:00Z'),
    },
    {
      _id: tl2Id,
      name: 'Team Leader Beta',
      email: 'tl2@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'TEAM_LEADER',
      isActive: true,
      isTeamActive: true,
      managerId: mgr1Id,
      createdAt: new Date('2026-01-05T00:00:00Z'),
    },
    {
      _id: tlOtherId,
      name: 'Team Leader Gamma',
      email: 'tl.other@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'TEAM_LEADER',
      isActive: true,
      isTeamActive: true,
      managerId: mgr2Id,
      createdAt: new Date('2026-01-06T00:00:00Z'),
    },
    {
      _id: tlUnassignedId,
      name: 'Unassigned Team Leader',
      email: 'tl.free@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'TEAM_LEADER',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: new Date('2026-01-07T00:00:00Z'),
    },
    {
      _id: sales1Id,
      name: 'Sales Alpha 1',
      email: 'sales1@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: tl1Id,
      createdAt: new Date('2026-01-08T00:00:00Z'),
    },
    {
      _id: sales2Id,
      name: 'Sales Alpha 2',
      email: 'sales2@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: tl1Id,
      createdAt: new Date('2026-01-09T00:00:00Z'),
    },
    {
      _id: sales3Id,
      name: 'Sales Beta 3',
      email: 'sales3@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: tl2Id,
      createdAt: new Date('2026-01-10T00:00:00Z'),
    },
    {
      _id: salesDirectId,
      name: 'Sales Direct Mgr1',
      email: 'sales.direct@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: mgr1Id,
      createdAt: new Date('2026-01-11T00:00:00Z'),
    },
    {
      _id: salesOtherId,
      name: 'Sales Outside Mgr2',
      email: 'sales.other@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: tlOtherId,
      createdAt: new Date('2026-01-12T00:00:00Z'),
    },
    {
      _id: salesUnassignedId,
      name: 'Unassigned Sales Agent',
      email: 'sales.free@nueways.test',
      passwordHash: '$2a$12$hash',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: new Date('2026-01-13T00:00:00Z'),
    },
  ];

  // Leads:
  const lead1Id = new Types.ObjectId(); // assigned -> sales1 (under tl1 -> mgr1), FOLLOW_UP
  const lead2Id = new Types.ObjectId(); // assigned -> sales2 (under tl1 -> mgr1), DEAL_DONE
  const lead3Id = new Types.ObjectId(); // assigned -> sales3 (under tl2 -> mgr1), MEETING_PLAN
  const leadDirectId = new Types.ObjectId(); // assigned -> salesDirect (under mgr1), FOLLOW_UP
  const leadTl1SelfId = new Types.ObjectId(); // held by tl1 self, FOLLOW_UP
  const leadOtherId = new Types.ObjectId(); // assigned -> salesOther (under tlOther -> mgr2), FOLLOW_UP
  const leadUnassignedId = new Types.ObjectId(); // unassigned pool (created by admin)

  const enquiryStore: any[] = [
    {
      _id: lead1Id,
      name: 'TL1 Alpha Active Lead',
      mobile: '9800000001',
      normalizedMobile: '+919800000001',
      projectName: 'Skyline Residency',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: sales1Id,
      createdBy: adminId,
      createdAt: new Date('2026-02-01T10:00:00Z'),
      updatedAt: new Date('2026-02-01T10:00:00Z'),
    },
    {
      _id: lead2Id,
      name: 'TL1 Alpha Won Deal',
      mobile: '9800000002',
      normalizedMobile: '+919800000002',
      projectName: 'Skyline Residency',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'DEAL_DONE',
      dealDone: { isConfirmed: true, project: 'Skyline Residency', price: 8500000, date: '2026-02-02' },
      assignedTo: sales2Id,
      createdBy: adminId,
      createdAt: new Date('2026-02-02T10:00:00Z'),
      updatedAt: new Date('2026-02-02T10:00:00Z'),
    },
    {
      _id: lead3Id,
      name: 'TL2 Beta Sibling Lead',
      mobile: '9800000003',
      normalizedMobile: '+919800000003',
      projectName: 'Oakwood Villas',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'MEETING_PLAN',
      assignedTo: sales3Id,
      createdBy: adminId,
      createdAt: new Date('2026-02-03T10:00:00Z'),
      updatedAt: new Date('2026-02-03T10:00:00Z'),
    },
    {
      _id: leadDirectId,
      name: 'Mgr1 Direct Agent Lead',
      mobile: '9800000004',
      normalizedMobile: '+919800000004',
      projectName: 'Oakwood Villas',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: salesDirectId,
      createdBy: adminId,
      createdAt: new Date('2026-02-04T10:00:00Z'),
      updatedAt: new Date('2026-02-04T10:00:00Z'),
    },
    {
      _id: leadTl1SelfId,
      name: 'TL1 Self Held Lead',
      mobile: '9800000005',
      normalizedMobile: '+919800000005',
      projectName: 'Skyline Residency',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: tl1Id,
      createdBy: tl1Id,
      createdAt: new Date('2026-02-05T10:00:00Z'),
      updatedAt: new Date('2026-02-05T10:00:00Z'),
    },
    {
      _id: leadOtherId,
      name: 'Mgr2 Outside Hierarchy Lead',
      mobile: '9800000006',
      normalizedMobile: '+919800000006',
      projectName: 'Galaxy Enclave',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: salesOtherId,
      createdBy: adminId,
      createdAt: new Date('2026-02-06T10:00:00Z'),
      updatedAt: new Date('2026-02-06T10:00:00Z'),
    },
    {
      _id: leadUnassignedId,
      name: 'Unassigned Prospect',
      mobile: '9800000007',
      normalizedMobile: '+919800000007',
      projectName: 'Skyline Residency',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: null,
      createdBy: adminId,
      createdAt: new Date('2026-02-07T10:00:00Z'),
      updatedAt: new Date('2026-02-07T10:00:00Z'),
    },
  ];

  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const yesterdayStr = yesterday.toISOString().split('T')[0];
  const taskStore: any[] = [
    {
      _id: new Types.ObjectId(),
      enquiryId: lead1Id,
      assignedTo: sales1Id,
      status: 'PENDING',
      purpose: 'CALL',
      followUpDate: yesterdayStr,
      followUpTime: '11:00',
      scheduledAt: yesterday,
      remarks: 'Follow up with TL1 prospect',
      createdAt: yesterday,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: lead3Id,
      assignedTo: sales3Id,
      status: 'PENDING',
      purpose: 'CALL',
      followUpDate: yesterdayStr,
      followUpTime: '12:00',
      scheduledAt: yesterday,
      remarks: 'Follow up with TL2 prospect',
      createdAt: yesterday,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: leadOtherId,
      assignedTo: salesOtherId,
      status: 'PENDING',
      purpose: 'CALL',
      followUpDate: yesterdayStr,
      followUpTime: '14:00',
      scheduledAt: yesterday,
      remarks: 'Outside follow up',
      createdAt: yesterday,
    },
  ];

  const activityStore: any[] = [];
  const propertyMappingsStore: any[] = [
    {
      _id: new Types.ObjectId(),
      projectName: 'Skyline Residency',
      normalizedName: 'skyline residency',
      agentIds: [sales1Id, sales2Id],
      isActive: true,
    },
  ];

  const runMockAggregate = (source: any[], pipeline: any[]) => {
    let rows = [...source];
    for (const stage of pipeline || []) {
      if (stage.$match) {
        rows = rows.filter((r) => matchesFilter(r, stage.$match));
      } else if (stage.$group) {
        const groups = new Map<string, any>();
        for (const r of rows) {
          const groupSpec = stage.$group._id;
          let keyVal: any = null;
          if (typeof groupSpec === 'string' && groupSpec.startsWith('$')) {
            keyVal = getNestedValue(r, groupSpec.slice(1));
          } else if (groupSpec && typeof groupSpec === 'object') {
            keyVal = {};
            for (const [k, expr] of Object.entries<any>(groupSpec)) {
              const rawV = typeof expr === 'string' && expr.startsWith('$') ? getNestedValue(r, expr.slice(1)) : expr;
              keyVal[k] = rawV instanceof Types.ObjectId ? rawV.toString() : rawV;
            }
          }
          const mapKey = JSON.stringify(keyVal instanceof Types.ObjectId ? keyVal.toString() : keyVal);
          if (!groups.has(mapKey)) {
            groups.set(mapKey, { _id: keyVal, count: 0 });
          }
          groups.get(mapKey).count += 1;
        }
        rows = Array.from(groups.values());
      }
    }
    return rows;
  };

  const resolveUserPopulate = (u: any, specs: Array<{ path: string; select?: string }>) => {
    const out = { ...u, id: u._id.toString() };
    for (const spec of specs) {
      if (spec.path === 'managerId' && out.managerId) {
        const mgr = userStore.find((x) => x._id.toString() === normalizeId(out.managerId));
        if (mgr) {
          out.managerId = { _id: mgr._id, id: mgr._id.toString(), name: mgr.name, email: mgr.email, role: mgr.role };
        }
      }
    }
    return out;
  };

  const resolveEnquiryPopulate = (e: any, specs: Array<{ path: string; select?: string }>) => {
    const out = { ...e, id: e._id.toString() };
    for (const spec of specs) {
      if (spec.path === 'assignedTo' && out.assignedTo) {
        const assignee = userStore.find((x) => x._id.toString() === normalizeId(out.assignedTo));
        if (assignee) {
          const mgr = assignee.managerId
            ? userStore.find((m) => m._id.toString() === normalizeId(assignee.managerId))
            : null;
          out.assignedTo = {
            _id: assignee._id,
            id: assignee._id.toString(),
            name: assignee.name,
            email: assignee.email,
            role: assignee.role,
            managerId: mgr ? { _id: mgr._id, id: mgr._id.toString(), name: mgr.name, role: mgr.role } : assignee.managerId,
          };
        }
      }
    }
    return out;
  };

  const resolveTaskPopulate = (t: any, specs: Array<{ path: string; select?: string }>) => {
    const out = { ...t, id: t._id.toString() };
    for (const spec of specs) {
      if (spec.path === 'assignedTo' && out.assignedTo) {
        const assignee = userStore.find((x) => x._id.toString() === normalizeId(out.assignedTo));
        if (assignee) {
          out.assignedTo = { _id: assignee._id, id: assignee._id.toString(), name: assignee.name, role: assignee.role };
        }
      } else if (spec.path === 'enquiryId' && out.enquiryId) {
        const enq = enquiryStore.find((x) => x._id.toString() === normalizeId(out.enquiryId));
        if (enq) out.enquiryId = { ...enq, id: enq._id.toString() };
      }
    }
    return out;
  };

  // Wire Mongoose mocks
  (User as any).find = (filter: any = {}) =>
    createQueryChain(userStore.filter((d) => matchesFilter(d, filter)), resolveUserPopulate);

  (User as any).findOne = (filter: any = {}) => {
    const match = userStore.find((d) => matchesFilter(d, filter)) || null;
    const chain: any = {
      select: () => chain,
      populate: () => chain,
      lean: () => Promise.resolve(match),
      then: (resolve: any, reject: any) => Promise.resolve(match ? { ...match, id: match._id.toString() } : null).then(resolve, reject),
    };
    return chain;
  };

  (User as any).findById = (id: any) => {
    const idStr = normalizeId(id);
    const u = userStore.find((x) => x._id.toString() === idStr) || null;
    const makeDoc = (specs: any[]) => {
      if (!u) return null;
      const doc = resolveUserPopulate(u, specs);
      doc.save = async function () {
        Object.assign(u, {
          ...this,
          managerId: this.managerId && typeof this.managerId === 'object' && this.managerId._id ? this.managerId._id : this.managerId,
        });
        return doc;
      };
      return doc;
    };
    const specs: any[] = [];
    const query: any = {
      populate(path: any, select?: string) {
        if (typeof path === 'string') specs.push({ path, select });
        return query;
      },
      select() {
        return query;
      },
      lean() {
        return Promise.resolve(makeDoc(specs));
      },
      then(resolve: any, reject: any) {
        return Promise.resolve(makeDoc(specs)).then(resolve, reject);
      },
    };
    return query;
  };

  (User as any).updateMany = async (filter: any, update: any) => {
    let modified = 0;
    for (const u of userStore) {
      if (matchesFilter(u, filter)) {
        if (update.$set) Object.assign(u, update.$set);
        modified++;
      }
    }
    return { modifiedCount: modified };
  };

  (User as any).create = async (data: any) => {
    const doc = {
      _id: new Types.ObjectId(),
      isActive: true,
      isTeamActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...data,
    };
    userStore.push(doc);
    return { ...doc, id: doc._id.toString() };
  };

  (User as any).prototype.save = async function (this: any) {
    if (!this._id) this._id = new Types.ObjectId();
    const plain = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    const idx = userStore.findIndex((u) => u._id.toString() === this._id.toString());
    if (idx >= 0) Object.assign(userStore[idx], plain);
    else userStore.push({ ...plain, _id: this._id, isActive: plain.isActive ?? true, isTeamActive: plain.isTeamActive ?? true });
    return this;
  };

  (User as any).deleteOne = async (filter: any) => {
    const idx = userStore.findIndex((u) => matchesFilter(u, filter));
    if (idx >= 0) {
      userStore.splice(idx, 1);
      return { deletedCount: 1 };
    }
    return { deletedCount: 0 };
  };

  (User as any).countDocuments = async (filter: any = {}) =>
    userStore.filter((u) => matchesFilter(u, filter)).length;

  (Enquiry as any).find = (filter: any = {}) =>
    createQueryChain(enquiryStore.filter((d) => matchesFilter(d, filter)), resolveEnquiryPopulate);

  (Enquiry as any).findOne = (filter: any = {}) => {
    const match = enquiryStore.find((d) => matchesFilter(d, filter)) || null;
    const chain: any = {
      populate: () => chain,
      select: () => chain,
      lean: () => Promise.resolve(match ? { ...match, id: match._id.toString() } : null),
      then: (resolve: any, reject: any) => Promise.resolve(match ? { ...match, id: match._id.toString() } : null).then(resolve, reject),
    };
    return chain;
  };

  (Enquiry as any).prototype.save = async function (this: any) {
    if (!this._id) this._id = new Types.ObjectId();
    const plain = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
    if (idx >= 0) Object.assign(enquiryStore[idx], plain);
    else enquiryStore.push({ ...plain, _id: this._id });
    return this;
  };

  (Enquiry as any).findById = (id: any) => {
    const idStr = normalizeId(id);
    const e = enquiryStore.find((x) => x._id.toString() === idStr) || null;
    const specs: any[] = [];
    const makeDoc = () => {
      if (!e) return null;
      const doc = resolveEnquiryPopulate(e, specs);
      doc.save = async function () {
        Object.assign(e, {
          ...this,
          assignedTo:
            this.assignedTo && typeof this.assignedTo === 'object' && this.assignedTo._id
              ? this.assignedTo._id
              : this.assignedTo,
        });
        return doc;
      };
      doc.populate = async function (path: any, select?: string) {
        if (typeof path === 'string') {
          specs.push({ path, select });
          Object.assign(doc, resolveEnquiryPopulate(e, specs));
        }
        return doc;
      };
      return doc;
    };
    const query: any = {
      populate(path: any, select?: string) {
        if (typeof path === 'string') specs.push({ path, select });
        return query;
      },
      select() {
        return query;
      },
      then(resolve: any, reject: any) {
        return Promise.resolve(makeDoc()).then(resolve, reject);
      },
    };
    return query;
  };

  (Enquiry as any).countDocuments = async (filter: any = {}) =>
    enquiryStore.filter((d) => matchesFilter(d, filter)).length;

  (Enquiry as any).aggregate = async (pipeline: any[]) => runMockAggregate(enquiryStore, pipeline);

  (FollowUpTask as any).find = (filter: any = {}) =>
    createQueryChain(taskStore.filter((d) => matchesFilter(d, filter)), resolveTaskPopulate);

  (FollowUpTask as any).countDocuments = async (filter: any = {}) =>
    taskStore.filter((d) => matchesFilter(d, filter)).length;

  (FollowUpTask as any).aggregate = async (pipeline: any[]) => runMockAggregate(taskStore, pipeline);

  (FollowUpTask as any).prototype.save = async function (this: any) {
    if (!this._id) this._id = new Types.ObjectId();
    const plain = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    const idx = taskStore.findIndex((t) => t._id.toString() === this._id.toString());
    if (idx >= 0) Object.assign(taskStore[idx], plain);
    else taskStore.push({ ...plain, _id: this._id });
    return this;
  };

  (FollowUpTask as any).updateMany = async (filter: any, update: any) => {
    let modified = 0;
    for (const t of taskStore) {
      if (matchesFilter(t, filter)) {
        if (update.$set) Object.assign(t, update.$set);
        modified++;
      }
    }
    return { modifiedCount: modified };
  };

  (EnquiryActivity as any).find = (filter: any = {}) =>
    createQueryChain(activityStore.filter((d) => matchesFilter(d, filter)), (d) => ({ ...d, id: d._id.toString() }));

  (EnquiryActivity as any).countDocuments = async (filter: any = {}) =>
    activityStore.filter((d) => matchesFilter(d, filter)).length;

  (EnquiryActivity as any).aggregate = async (pipeline: any[]) => runMockAggregate(activityStore, pipeline);

  (EnquiryActivity as any).create = async (data: any) => {
    const doc = { _id: new Types.ObjectId(), createdAt: new Date(), ...data };
    activityStore.push(doc);
    return doc;
  };

  (EnquiryActivity as any).prototype.save = async function (this: any) {
    if (!this._id) this._id = new Types.ObjectId();
    const plain = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    activityStore.push({ ...plain, _id: this._id, createdAt: plain.createdAt || new Date() });
    return this;
  };

  (PropertyMapping as any).find = (filter: any = {}) =>
    createQueryChain(propertyMappingsStore.filter((d) => matchesFilter(d, filter)), (d) => d);

  // Boot Express app on ephemeral localhost port
  const app = createApp();
  let server: http.Server | undefined;
  let baseUrl = '';

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server!.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const adminToken = authService.generateToken({ id: adminId.toString(), email: 'admin@nueways.test', role: 'ADMIN' });
  const mgr1Token = authService.generateToken({ id: mgr1Id.toString(), email: 'mgr1@nueways.test', role: 'MANAGER' });
  const mgr2Token = authService.generateToken({ id: mgr2Id.toString(), email: 'mgr2@nueways.test', role: 'MANAGER' });
  const tl1Token = authService.generateToken({ id: tl1Id.toString(), email: 'tl1@nueways.test', role: 'TEAM_LEADER' });
  const tl2Token = authService.generateToken({ id: tl2Id.toString(), email: 'tl2@nueways.test', role: 'TEAM_LEADER' });
  const tlUnassignedToken = authService.generateToken({
    id: tlUnassignedId.toString(),
    email: 'tl.free@nueways.test',
    role: 'TEAM_LEADER',
  });
  const sales1Token = authService.generateToken({ id: sales1Id.toString(), email: 'sales1@nueways.test', role: 'SALES' });

  try {
    // -----------------------------------------------------------------------
    // 1. User Provisioning & Role Creation Restrictions
    // -----------------------------------------------------------------------
    const tlCreateUserAttempt = await apiRequest(baseUrl, 'POST', '/api/v1/users', tl1Token, {
      name: 'Illegal Agent',
      email: 'illegal.tl@nueways.test',
      role: 'SALES',
      temporaryPassword: 'Password@123',
    });
    assert(tlCreateUserAttempt.status === 403, 'TEAM_LEADER cannot create user accounts (HTTP 403)');

    const mgrCreateUserAttempt = await apiRequest(baseUrl, 'POST', '/api/v1/users', mgr1Token, {
      name: 'Illegal Agent Mgr',
      email: 'illegal.mgr@nueways.test',
      role: 'TEAM_LEADER',
      temporaryPassword: 'Password@123',
    });
    assert(mgrCreateUserAttempt.status === 403, 'MANAGER cannot create user accounts (HTTP 403)');

    const salesCreateUserAttempt = await apiRequest(baseUrl, 'POST', '/api/v1/users', sales1Token, {
      name: 'Illegal Agent Sales',
      email: 'illegal.sales@nueways.test',
      role: 'SALES',
      temporaryPassword: 'Password@123',
    });
    assert(salesCreateUserAttempt.status === 403, 'SALES cannot create user accounts (HTTP 403)');

    const invalidTlUnderTl = await apiRequest(baseUrl, 'POST', '/api/v1/users', adminToken, {
      name: 'Bad Nested TL',
      email: 'bad.tl@nueways.test',
      role: 'TEAM_LEADER',
      managerId: tl1Id.toString(),
      temporaryPassword: 'Password@123',
    });
    assert(invalidTlUnderTl.status === 400, 'Admin cannot assign TEAM_LEADER under another TEAM_LEADER (HTTP 400)');

    const validTlCreate = await apiRequest(baseUrl, 'POST', '/api/v1/users', adminToken, {
      name: 'Created Team Leader',
      email: 'created.tl@nueways.test',
      phone: '9876500001',
      role: 'TEAM_LEADER',
      managerId: mgr1Id.toString(),
      temporaryPassword: 'Password@123',
    });
    assert(
      validTlCreate.status === 201 && validTlCreate.data?.data?.role === 'TEAM_LEADER',
      'ADMIN can create TEAM_LEADER assigned under a MANAGER (HTTP 201)',
      `status=${validTlCreate.status} body=${JSON.stringify(validTlCreate.data)}`
    );

    const validSalesUnderTl = await apiRequest(baseUrl, 'POST', '/api/v1/users', adminToken, {
      name: 'Created Sales Under TL',
      email: 'created.sales@nueways.test',
      phone: '9876500002',
      role: 'SALES',
      managerId: tl1Id.toString(),
      temporaryPassword: 'Password@123',
    });
    assert(
      validSalesUnderTl.status === 201 &&
        validSalesUnderTl.data?.data?.role === 'SALES' &&
        validSalesUnderTl.data?.data?.managerId === tl1Id.toString(),
      'ADMIN can create SALES assigned under TEAM_LEADER (HTTP 201)',
      `status=${validSalesUnderTl.status} body=${JSON.stringify(validSalesUnderTl.data)}`
    );
    const createdSalesIdStr = validSalesUnderTl.data?.data?.id;

    // -----------------------------------------------------------------------
    // 2. Team Leader Dashboard, Team, Enquiries, Deals, Follow-ups Isolation
    // -----------------------------------------------------------------------
    const tl1SummaryRes = await apiRequest(baseUrl, 'GET', '/api/v1/enquiries/dashboard-summary', tl1Token);
    assert(
      tl1SummaryRes.status === 200 &&
        tl1SummaryRes.data?.data?.completedDealsCount === 1 &&
        tl1SummaryRes.data?.data?.activePipelineCount === 2, // lead1 (sales1) + leadTl1Self (tl1)
      'TL1 Dashboard Summary sees ONLY TL1 + TL1 sales agents (2 active pipeline + 1 deal done)',
      `status=${tl1SummaryRes.status} body=${JSON.stringify(tl1SummaryRes.data)}`
    );

    const tl1ListRes = await apiRequest(baseUrl, 'GET', '/api/v1/enquiries?limit=50', tl1Token);
    const tl1LeadIds = new Set((tl1ListRes.data?.data?.enquiries || []).map((e: any) => e._id?.toString() || e.id));
    assert(
      tl1ListRes.status === 200 &&
        tl1LeadIds.has(lead1Id.toString()) &&
        tl1LeadIds.has(leadTl1SelfId.toString()) &&
        !tl1LeadIds.has(lead3Id.toString()) &&
        !tl1LeadIds.has(leadDirectId.toString()) &&
        !tl1LeadIds.has(leadOtherId.toString()),
      'TL1 Enquiry List strictly excludes sibling TL2 leads, Manager direct leads, and Manager Two leads'
    );

    const tl1TeamRes = await apiRequest(baseUrl, 'GET', '/api/v1/enquiries/team', tl1Token);
    const tl1TeamIds = new Set((tl1TeamRes.data?.data?.team || []).map((m: any) => m.id));
    assert(
      tl1TeamRes.status === 200 &&
        tl1TeamIds.has(sales1Id.toString()) &&
        tl1TeamIds.has(sales2Id.toString()) &&
        !tl1TeamIds.has(sales3Id.toString()) &&
        !tl1TeamIds.has(salesDirectId.toString()) &&
        !tl1TeamIds.has(salesOtherId.toString()),
      'TL1 Team Performance includes only TL1 sales agents',
      `status=${tl1TeamRes.status} body=${JSON.stringify(tl1TeamRes.data)}`
    );

    const tl1PendingRes = await apiRequest(
      baseUrl,
      'GET',
      '/api/v1/enquiries/follow-ups/manager-pending',
      tl1Token
    );
    const tl1PendingEnqIds = new Set((tl1PendingRes.data?.data?.items || []).map((i: any) => i.enquiryId));
    assert(
      tl1PendingRes.status === 200 &&
        tl1PendingEnqIds.has(lead1Id.toString()) &&
        !tl1PendingEnqIds.has(lead3Id.toString()) &&
        !tl1PendingEnqIds.has(leadOtherId.toString()),
      'TL1 Pending Follow-ups scoped strictly to TL1 hierarchy',
      `status=${tl1PendingRes.status} ids=${JSON.stringify([...tl1PendingEnqIds])} body=${JSON.stringify(tl1PendingRes.data)}`
    );

    const tl1SpoofSiblingLead = await apiRequest(baseUrl, 'GET', `/api/v1/enquiries/${lead3Id}`, tl1Token);
    assert(
      tl1SpoofSiblingLead.status === 403,
      'TL1 blocked (HTTP 403) from direct access to sibling TL2 lead by ID'
    );

    const tl1SpoofOtherMgrLead = await apiRequest(baseUrl, 'GET', `/api/v1/enquiries/${leadOtherId}`, tl1Token);
    assert(
      tl1SpoofOtherMgrLead.status === 403,
      'TL1 blocked (HTTP 403) from direct access to Manager Two lead by ID'
    );

    // -----------------------------------------------------------------------
    // 3. Unassigned Team Leader Isolation
    // -----------------------------------------------------------------------
    const tlFreeSummary = await apiRequest(
      baseUrl,
      'GET',
      '/api/v1/enquiries/dashboard-summary',
      tlUnassignedToken
    );
    assert(
      tlFreeSummary.status === 200 &&
        tlFreeSummary.data?.data?.activePipelineCount === 0 &&
        tlFreeSummary.data?.data?.completedDealsCount === 0,
      'Unassigned TL has isolated zeroed dashboard summary with zero data leak',
      `status=${tlFreeSummary.status} body=${JSON.stringify(tlFreeSummary.data)}`
    );

    // -----------------------------------------------------------------------
    // 4. Manager 2-Hop Hierarchy Visibility & Organization
    // -----------------------------------------------------------------------
    const mgr1SummaryRes = await apiRequest(
      baseUrl,
      'GET',
      '/api/v1/enquiries/dashboard-summary',
      mgr1Token
    );
    assert(
      mgr1SummaryRes.status === 200 &&
        mgr1SummaryRes.data?.data?.completedDealsCount === 1 &&
        mgr1SummaryRes.data?.data?.activePipelineCount === 4, // lead1 + lead3 + leadDirect + leadTl1Self
      'Manager 1 Dashboard aggregates own + TL1 + TL2 + direct + nested Sales Agents (4 active, 1 deal), excluding Mgr2',
      `status=${mgr1SummaryRes.status} body=${JSON.stringify(mgr1SummaryRes.data)}`
    );

    const mgr1ListRes = await apiRequest(baseUrl, 'GET', '/api/v1/enquiries?limit=50', mgr1Token);
    const mgr1LeadIds = new Set((mgr1ListRes.data?.data?.enquiries || []).map((e: any) => e._id?.toString() || e.id));
    assert(
      mgr1ListRes.status === 200 &&
        mgr1LeadIds.has(lead1Id.toString()) &&
        mgr1LeadIds.has(lead3Id.toString()) &&
        mgr1LeadIds.has(leadDirectId.toString()) &&
        mgr1LeadIds.has(leadTl1SelfId.toString()) &&
        !mgr1LeadIds.has(leadOtherId.toString()),
      'Manager 1 Enquiry List spans full 2-hop hierarchy and strictly excludes Manager 2 leads'
    );

    const mgr1TeamRes = await apiRequest(baseUrl, 'GET', '/api/v1/enquiries/team', mgr1Token);
    const mgr1TeamIds = new Set((mgr1TeamRes.data?.data?.team || []).map((m: any) => m.id));
    assert(
      mgr1TeamRes.status === 200 &&
        mgr1TeamIds.has(tl1Id.toString()) &&
        mgr1TeamIds.has(tl2Id.toString()) &&
        mgr1TeamIds.has(sales1Id.toString()) &&
        mgr1TeamIds.has(sales3Id.toString()) &&
        mgr1TeamIds.has(salesDirectId.toString()) &&
        !mgr1TeamIds.has(tlOtherId.toString()) &&
        !mgr1TeamIds.has(salesOtherId.toString()),
      'Manager 1 Team Performance includes TLs and nested Sales Agents without leaking Manager 2 hierarchy',
      `status=${mgr1TeamRes.status} body=${JSON.stringify(mgr1TeamRes.data)}`
    );

    // Manager claims unassigned Team Leader under Manager 1
    const mgr1ClaimTlRes = await apiRequest(baseUrl, 'POST', '/api/v1/enquiries/team/assign', mgr1Token, {
      agentId: tlUnassignedId.toString(),
    });
    assert(
      mgr1ClaimTlRes.status === 200 &&
        normalizeId(userStore.find((u) => u._id.toString() === tlUnassignedId.toString())?.managerId) === mgr1Id.toString(),
      'Manager 1 can assign existing unassigned TEAM_LEADER under their management'
    );

    // Manager CANNOT claim Manager 2's Team Leader
    const mgr1StealTlRes = await apiRequest(baseUrl, 'POST', '/api/v1/enquiries/team/assign', mgr1Token, {
      agentId: tlOtherId.toString(),
    });
    assert(
      mgr1StealTlRes.status === 409 || mgr1StealTlRes.status === 403,
      'Manager 1 blocked from stealing Manager 2 Team Leader'
    );

    // Manager organizes own direct Sales Agent under TL2 (`supervisorId = tl2Id`)
    const mgr1MoveSalesRes = await apiRequest(baseUrl, 'POST', '/api/v1/enquiries/team/assign', mgr1Token, {
      agentId: salesDirectId.toString(),
      supervisorId: tl2Id.toString(),
    });
    assert(
      mgr1MoveSalesRes.status === 200 &&
        normalizeId(userStore.find((u) => u._id.toString() === salesDirectId.toString())?.managerId) === tl2Id.toString(),
      'Manager 1 can organize own Sales Agent under one of Manager 1 Team Leaders (TL2)'
    );

    // -----------------------------------------------------------------------
    // 5. Team Leader Builds Team From Unassigned Sales + Lead Assignment Rules
    // -----------------------------------------------------------------------
    // TL1 claims unassigned sales agent
    const tl1ClaimSalesRes = await apiRequest(baseUrl, 'POST', '/api/v1/enquiries/team/assign', tl1Token, {
      agentId: salesUnassignedId.toString(),
    });
    assert(
      tl1ClaimSalesRes.status === 200 &&
        normalizeId(userStore.find((u) => u._id.toString() === salesUnassignedId.toString())?.managerId) === tl1Id.toString(),
      'Team Leader can build team by assigning existing unassigned Sales Agent'
    );

    // TL1 CANNOT steal already-assigned Sales Agent from another team
    const tl1StealSalesRes = await apiRequest(baseUrl, 'POST', '/api/v1/enquiries/team/assign', tl1Token, {
      agentId: sales3Id.toString(),
    });
    assert(
      tl1StealSalesRes.status === 409 || tl1StealSalesRes.status === 403,
      'Team Leader blocked from assigning Sales Agent already belonging to another TL'
    );

    // TL1 CAN assign unassigned lead to TL1's Sales Agent (sales1)
    const tl1AssignUnassignedRes = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${leadUnassignedId}/assign`,
      tl1Token,
      { assignedToId: sales1Id.toString() }
    );
    assert(
      tl1AssignUnassignedRes.status === 200 &&
        normalizeId(enquiryStore.find((e) => e._id.toString() === leadUnassignedId.toString())?.assignedTo) ===
          sales1Id.toString(),
      'Team Leader can assign unassigned lead to their own Sales Agent',
      `status=${tl1AssignUnassignedRes.status} body=${JSON.stringify(tl1AssignUnassignedRes.data)}`
    );

    // TL1 CAN assign TL1 self-held lead to TL1's Sales Agent (sales2)
    const tl1AssignSelfHeldRes = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${leadTl1SelfId}/assign`,
      tl1Token,
      { assignedToId: sales2Id.toString() }
    );
    assert(
      tl1AssignSelfHeldRes.status === 200 &&
        normalizeId(enquiryStore.find((e) => e._id.toString() === leadTl1SelfId.toString())?.assignedTo) ===
          sales2Id.toString(),
      'Team Leader can assign TL self-held lead to their own Sales Agent',
      `status=${tl1AssignSelfHeldRes.status} body=${JSON.stringify(tl1AssignSelfHeldRes.data)}`
    );

    // CRITICAL: TL1 CANNOT reassign a lead ALREADY assigned to sales1 -> sales2!
    const tl1ReassignBlockedRes = await apiRequest(
      baseUrl,
      'PATCH',
      `/api/v1/enquiries/${lead1Id}/assign`,
      tl1Token,
      { assignedToId: sales2Id.toString(), reason: 'Trying to reassign' }
    );
    assert(
      tl1ReassignBlockedRes.status === 403 &&
        /already assigned and cannot be reassigned/i.test(tl1ReassignBlockedRes.data?.message || ''),
      'CRITICAL: Team Leader receives HTTP 403 attempting to reassign an already-assigned lead',
      `status=${tl1ReassignBlockedRes.status} body=${JSON.stringify(tl1ReassignBlockedRes.data)}`
    );

    // CRITICAL: TL1 bulk-assign also returns HTTP 403 when attempting to reassign already-assigned lead
    const tl1BulkReassignBlocked = await apiRequest(baseUrl, 'POST', '/api/v1/enquiries/bulk-assign', tl1Token, {
      enquiryIds: [lead1Id.toString()],
      assignedToId: sales2Id.toString(),
      method: 'MANUAL',
    });
    assert(
      tl1BulkReassignBlocked.status === 403 &&
        /already assigned and cannot be reassigned/i.test(tl1BulkReassignBlocked.data?.message || ''),
      'CRITICAL: Team Leader bulk-assign rejects already-assigned leads with HTTP 403',
      `status=${tl1BulkReassignBlocked.status} body=${JSON.stringify(tl1BulkReassignBlocked.data)}`
    );

    // CRITICAL: Manager CANNOT reassign an already-assigned lead even within own 2-hop hierarchy!
    const mgr1ReassignRes = await apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${lead1Id}/assign`, mgr1Token, {
      assignedToId: sales2Id.toString(),
      reason: 'Manager balancing load',
    });
    assert(
      mgr1ReassignRes.status === 403 &&
        /already assigned and cannot be reassigned/i.test(mgr1ReassignRes.data?.message || '') &&
        normalizeId(enquiryStore.find((e) => e._id.toString() === lead1Id.toString())?.assignedTo) === sales1Id.toString(),
      'CRITICAL: Manager is also blocked with HTTP 403 attempting to reassign an already-assigned lead',
      `status=${mgr1ReassignRes.status} body=${JSON.stringify(mgr1ReassignRes.data)}`
    );

    // -----------------------------------------------------------------------
    // 6. Sales Agent Isolation & Notification Hierarchy Walk
    // -----------------------------------------------------------------------
    const salesRosterDeny = await apiRequest(baseUrl, 'GET', '/api/v1/enquiries/team/roster', sales1Token);
    assert(
      salesRosterDeny.status === 403,
      'SALES receives HTTP 403 accessing /team/roster',
      `status=${salesRosterDeny.status}`
    );

    const salesPendingDeny = await apiRequest(
      baseUrl,
      'GET',
      '/api/v1/enquiries/follow-ups/manager-pending',
      sales1Token
    );
    assert(
      salesPendingDeny.status === 403,
      'SALES receives HTTP 403 accessing /follow-ups/manager-pending',
      `status=${salesPendingDeny.status}`
    );

    const salesAssignDeny = await apiRequest(baseUrl, 'PATCH', `/api/v1/enquiries/${lead1Id}/assign`, sales1Token, {
      assignedToId: sales2Id.toString(),
    });
    assert(salesAssignDeny.status === 403, 'SALES receives HTTP 403 attempting lead assignment');

    // Notification upward chain: sales1 & createdSalesIdStr -> tl1 + mgr1 + admin
    const recipients = await (notificationService as any).resolveHierarchicalRecipients({
      id: sales1Id.toString(),
      role: 'SALES',
    });
    const recipientSet = new Set(recipients || []);
    assert(
      recipientSet.has(tl1Id.toString()) &&
        recipientSet.has(mgr1Id.toString()) &&
        recipientSet.has(adminId.toString()) &&
        !recipientSet.has(mgr2Id.toString()),
      '2-hop Notification walk notifies Team Leader, parent Manager, and Admin (excludes Manager Two)',
      `recipients=${JSON.stringify([...recipientSet])}`
    );

    const createdSalesRecipients = await (notificationService as any).resolveHierarchicalRecipients({
      id: createdSalesIdStr,
      role: 'SALES',
    });
    const createdSalesRecSet = new Set(createdSalesRecipients || []);
    assert(
      createdSalesRecSet.has(tl1Id.toString()) && createdSalesRecSet.has(mgr1Id.toString()),
      'Newly provisioned Sales under TL propagates notifications up to TL and parent Manager'
    );

    // Completed Deals & Team Roster hierarchy verification
    const tl1DealsRes = await apiRequest(baseUrl, 'GET', '/api/v1/enquiries/completed-deals', tl1Token);
    const tl1DealIds = new Set((tl1DealsRes.data?.data?.deals || tl1DealsRes.data?.data?.enquiries || []).map((d: any) => d._id?.toString() || d.id));
    assert(
      tl1DealsRes.status === 200 && tl1DealIds.has(lead2Id.toString()) && !tl1DealIds.has(leadOtherId.toString()),
      'TL1 Completed Deals returns TL1 team deals only'
    );

    const mgr1RosterRes = await apiRequest(baseUrl, 'GET', '/api/v1/enquiries/team/roster', mgr1Token);
    const mgr1TlRosterIds = new Set((mgr1RosterRes.data?.data?.teamLeaders || []).map((t: any) => t.id));
    assert(
      mgr1RosterRes.status === 200 &&
        mgr1TlRosterIds.has(tl1Id.toString()) &&
        mgr1TlRosterIds.has(tl2Id.toString()) &&
        !mgr1TlRosterIds.has(tlOtherId.toString()),
      'Manager 1 team roster returns Manager 1 TLs without leaking Manager 2 TLs'
    );

    // Circular/invalid supervisor update rejected by Admin user update endpoint
    const badCycleRes = await apiRequest(baseUrl, 'PATCH', `/api/v1/users/${tl1Id}`, adminToken, {
      managerId: sales1Id.toString(),
    });
    assert(
      badCycleRes.status === 400,
      'Cycle / downward supervisor assignment (TL reporting to own Sales Agent) rejected (HTTP 400)',
      `status=${badCycleRes.status} body=${JSON.stringify(badCycleRes.data)}`
    );

    // Manager Two remains completely isolated
    const mgr2ListRes = await apiRequest(baseUrl, 'GET', '/api/v1/enquiries?limit=50', mgr2Token);
    const mgr2LeadIds = new Set((mgr2ListRes.data?.data?.enquiries || []).map((e: any) => e._id?.toString() || e.id));
    assert(
      mgr2ListRes.status === 200 && mgr2LeadIds.has(leadOtherId.toString()) && !mgr2LeadIds.has(lead1Id.toString()),
      'Manager Two sees only own hierarchy leadOther and never Manager One hierarchy leads'
    );
  } finally {
    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal error in team-leader-hierarchy.test.ts:', err);
  process.exit(1);
});
