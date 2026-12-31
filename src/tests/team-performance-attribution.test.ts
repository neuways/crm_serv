/**
 * Neuways CRM - Hierarchy-Based Team Performance, Assignment Attribution & Security Test Suite
 *
 * Covers Section 15 acceptance criteria:
 *  1. ADMIN sees all Managers, Team Leaders & Sales Agents
 *  2. MANAGER sees own hierarchy (direct Sales + TLs + TL nested Sales) and NEVER another Manager's team
 *  3. TEAM_LEADER sees only directly reporting Sales Agents (blocked from sibling TL)
 *  4. SALES can access only own performance & gets HTTP 403 on team list or another agent's ID
 *  5. 4 Rahul-created leads owned by Rahul + 1 transferred-out Rahul-created lead => 5 created, 8 currently assigned
 *  6. Reassignment updates current owner (`assignedTo`) without altering `createdById`
 *  7. Assignment breakdown sums ALWAYS equal `totalCurrentlyAssignedLeads` with individual assigner names
 *  8. 5 follow-ups on 1 lead => 1 unique lead followed up & 5 total follow-up activities
 *  9. System / automatic (`isSystem: true` / `SYSTEM`) updates NEVER inflate manual employee update counts
 * 10. Deal Done counts match confirmed deals (`dealDone.isConfirmed === true`) with explicit denominator formula
 * 11. Period date filters (`today`, `yesterday`, `week`, `last_week`, `month`, `last_month`, `custom`, `all`) work cleanly
 * 12. Drill-down counts & lead lists match displayed summary & breakdown counts identically
 * 13. Legacy records lacking historical assigner info classify explicitly under `UNKNOWN_LEGACY` (never `createdById`)
 * 14. Manager / Team Leader `personal` and `team` performance remain strictly separate
 * 15. Unauthorized employee IDs / URL tampering return HTTP 403; transferred-out leads mask customer PII
 * 16. Lead creation, assignment, and idempotent `LeadAssignmentHistory` suppress duplicate retries
 * 17. Existing follow-up buckets (Pending / Today / Future) remain intact
 * 18. Lead updates log manual `LEAD_UPDATED` activity (excluding SYSTEM) for accurate update tracking
 */

import http from 'http';
import mongoose, { Types } from 'mongoose';
import { createApp } from '../app.js';
import { User } from '../models/user.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { LeadAssignmentHistory } from '../models/lead-assignment-history.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { authService } from '../services/auth.service.js';
import { notificationService } from '../services/notification.service.js';
import {
  recordAssignmentHistoryIdempotent,
  resolveAssignmentAttribution,
} from '../services/hierarchy-auth.service.js';

let passed = 0;
let failed = 0;

function assert(condition: boolean, name: string, detail?: string): void {
  if (condition) {
    console.log(`[PASS] ${name}`);
    passed += 1;
  } else {
    console.error(`[FAIL] ${name}${detail ? ` -> ${detail}` : ''}`);
    failed += 1;
  }
}

function normalizeId(val: unknown): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (val instanceof Types.ObjectId) return val.toString();
  const obj = val as { _id?: unknown; toString?: () => string };
  if (obj._id) return normalizeId(obj._id);
  return obj.toString?.() || '';
}

function getNestedValue(obj: any, pathStr: string): any {
  const parts = pathStr.split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

function matchesCondition(docVal: any, cond: any): boolean {
  if (cond === null) return docVal === null || docVal === undefined;
  if (cond instanceof RegExp) return typeof docVal === 'string' && cond.test(docVal);
  if (typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
    const ops = ['$exists', '$ne', '$in', '$nin', '$not', '$gte', '$lte', '$gt', '$lt'];
    if (ops.some((op) => op in cond)) {
      if ('$exists' in cond) {
        const exists = docVal !== undefined && docVal !== null;
        if ((cond.$exists ? exists : !exists) === false) return false;
      }
      if ('$ne' in cond) {
        const neVal = cond.$ne instanceof Types.ObjectId ? cond.$ne.toString() : cond.$ne;
        const curStr = normalizeId(docVal) || docVal;
        if (neVal === null) {
          if (curStr === null || curStr === undefined || curStr === '') return false;
        } else if (curStr === neVal) {
          return false;
        }
      }
      if ('$in' in cond) {
        const vals = (cond.$in || []).map((v: any) =>
          v instanceof Types.ObjectId ? v.toString() : v instanceof RegExp ? v : String(v)
        );
        const docStr = normalizeId(docVal) || String(docVal ?? '');
        if (!vals.some((v: any) => (v instanceof RegExp ? v.test(docStr) : docStr === v))) {
          return false;
        }
      }
      if ('$nin' in cond) {
        const vals = (cond.$nin || []).map((v: any) =>
          v instanceof Types.ObjectId ? v.toString() : String(v)
        );
        const docStr = normalizeId(docVal) || String(docVal ?? '');
        if (vals.includes(docStr)) return false;
      }
      if ('$gte' in cond || '$lte' in cond || '$gt' in cond || '$lt' in cond) {
        const num = docVal instanceof Date ? docVal.getTime() : docVal;
        if (num === undefined || num === null) return false;
        if ('$gte' in cond && num < (cond.$gte instanceof Date ? cond.$gte.getTime() : cond.$gte)) {
          return false;
        }
        if ('$lte' in cond && num > (cond.$lte instanceof Date ? cond.$lte.getTime() : cond.$lte)) {
          return false;
        }
      }
      return true;
    }
  }
  return (normalizeId(docVal) || docVal) === (normalizeId(cond) || cond);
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
    if (!matchesCondition(getNestedValue(doc, key), value)) return false;
  }
  return true;
}

function createQueryChain<T extends Record<string, any>>(rows: T[]) {
  let limitVal: number | null = null;
  let sortSpec: Record<string, 1 | -1> | null = null;
  const exec = async () => {
    let out = rows.map((r) => ({ ...r }));
    if (sortSpec) {
      const entries = Object.entries(sortSpec);
      out.sort((a, b) => {
        for (const [f, d] of entries) {
          const av = getNestedValue(a, f);
          const bv = getNestedValue(b, f);
          const ca = av instanceof Date ? av.getTime() : String(av ?? '');
          const cb = bv instanceof Date ? bv.getTime() : String(bv ?? '');
          if (ca < cb) return -1 * d;
          if (ca > cb) return 1 * d;
        }
        return 0;
      });
    }
    if (limitVal !== null) out = out.slice(0, limitVal);
    return out;
  };
  const chain: any = {
    select: () => chain,
    populate: () => chain,
    sort: (s: Record<string, 1 | -1>) => {
      sortSpec = s;
      return chain;
    },
    skip: () => chain,
    limit: (n: number) => {
      limitVal = n;
      return chain;
    },
    lean: () => exec(),
    then: (res: any, rej: any) => exec().then(res, rej),
  };
  return chain;
}

interface TeamPerformanceApiData {
  employees?: Array<{ employeeId: string }>;
  personal?: {
    attributionMetrics?: {
      totalLeadsCreatedByEmployee?: number;
      totalCurrentlyAssignedLeads?: number;
      leadsCreatedAndAssignedToSelf?: number;
      leadsTransferredToOtherEmployees?: number;
      leadsAssignedByAdmin?: number;
      leadsAssignedByTeamLeader?: number;
      leadsAssignedAutomatically?: number;
      unknownLegacyAssignmentSources?: number;
    };
    assignmentBreakdown?: Array<{
      assignedByName?: string;
      leadCount: number;
      filterValue: string;
    }>;
    followUpAndActivity?: {
      uniqueLeadsFollowedUp?: number;
      totalFollowUpActivities?: number;
      leadsUpdated?: number;
      totalUpdateActivities?: number;
      pendingFollowUps?: number;
      overdueFollowUps?: number;
      futureFollowUps?: number;
    };
    performanceSummary?: {
      dealDone?: number;
      conversionNumerator?: number;
      conversionDenominator?: number;
      conversionFormula?: string;
    };
    stageBreakdown?: {
      currentStages?: Record<string, number | undefined> & {
        connected?: number;
        detailsShared?: number;
        otherOutcomes?: number;
        followUp?: number;
      };
    };
  };
  team?: {
    attributionMetrics?: {
      totalCurrentlyAssignedLeads?: number;
    };
  };
  leads?: Array<{
    leadId?: string;
    currentStage?: string;
    lastFollowUpOutcome?: string | null;
    isAccessRestricted?: boolean;
    mobile?: string | null;
    canViewWorkflow?: boolean;
  }>;
  pagination?: {
    total?: number;
    totalRecords?: number;
    totalPages?: number;
    currentPage?: number;
    limit?: number;
  };
}

interface TeamPerformanceApiResponse {
  success?: boolean;
  data?: TeamPerformanceApiData;
  message?: string;
}

async function apiReq(
  baseUrl: string,
  method: string,
  path: string,
  token: string
): Promise<{ status: number; body: TeamPerformanceApiResponse | null }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });
  const body = (await res.json().catch(() => null)) as TeamPerformanceApiResponse | null;
  return { status: res.status, body };
}

async function runTests(): Promise<void> {
  console.log('===================================================================');
  console.log('Team Performance, Hierarchy & Assignment Attribution Test Suite');
  console.log('===================================================================\n');

  (mongoose.connection as any).readyState = 1;
  (mongoose.connection as any).db = { mock: true };
  (notificationService as any).createNotification = async () => ({ success: true });

  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const adminId = new Types.ObjectId();
  const mgr1Id = new Types.ObjectId();
  const mgr2Id = new Types.ObjectId();
  const tl1Id = new Types.ObjectId();
  const tl2Id = new Types.ObjectId();
  const tlOtherId = new Types.ObjectId();
  const rahulId = new Types.ObjectId();
  const salesDirectId = new Types.ObjectId();
  const salesOtherId = new Types.ObjectId();

  const userStore: any[] = [
    { _id: adminId, name: 'Admin Root', email: 'admin@test.local', role: 'ADMIN', isActive: true, isTeamActive: true, managerId: null, createdAt: now },
    { _id: mgr1Id, name: 'Amit Manager', email: 'amit@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null, createdAt: now },
    { _id: mgr2Id, name: 'Other Manager', email: 'mgr2@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null, createdAt: now },
    { _id: tl1Id, name: 'Rohit TL', email: 'rohit@test.local', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgr1Id, createdAt: now },
    { _id: tl2Id, name: 'Prakash TL', email: 'prakash@test.local', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgr1Id, createdAt: now },
    { _id: tlOtherId, name: 'Gamma TL', email: 'gamma@test.local', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgr2Id, createdAt: now },
    { _id: rahulId, name: 'Rahul Agent', email: 'rahul@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: tl1Id, createdAt: now },
    { _id: salesDirectId, name: 'Neha Direct', email: 'neha@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: mgr1Id, createdAt: now },
    { _id: salesOtherId, name: 'Other Sales', email: 'other@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: tlOtherId, createdAt: now },
  ];

  // Lead Setup matching Acceptance Criteria 5, 6, 7, 10, 12, 13, 14, 15:
  // - Rahul currently owns 8 leads:
  //   1..3: createdById = rahul, assignedBy = rahul (SELF)
  //   4: createdById = rahul, assignedBy = admin (ADMIN) [Rahul created 4, transferred 1 out = lead5]
  //   5 (below, owned by salesOther): createdById = rahul, TRANSFERRED OUT -> PII MUST be masked when Amit/Rohit/Rahul inspect
  //   6: createdById = tl1, assignedBy = tl1 (TEAM_LEADER Rohit)
  //   7: createdById = admin, assignedBy = admin (ADMIN) -> Deal Done confirmed
  //   8: createdById = mgr1, assignedBy = null (AUTOMATIC ROUND_ROBIN)
  //   9: createdById = mgr1, NO assignedBy metadata -> UNKNOWN_LEGACY (never falls back to createdById!)
  // - Amit Manager personally owns 1 lead (assignedBy = admin) to prove Personal != Team!
  const lead1Id = new Types.ObjectId();
  const lead2Id = new Types.ObjectId();
  const lead3Id = new Types.ObjectId();
  const lead4Id = new Types.ObjectId();
  const leadTransferredId = new Types.ObjectId();
  const lead6Id = new Types.ObjectId();
  const lead7DealId = new Types.ObjectId();
  const lead8AutoId = new Types.ObjectId();
  const lead9LegacyId = new Types.ObjectId();
  const leadMgrPersonalId = new Types.ObjectId();

  const enquiryStore: any[] = [
    { _id: lead1Id, name: 'Cust One', mobile: '9900110001', normalizedMobile: '919900110001', projectName: 'Skyline', source: 'Website', status: 'ACTIVE', currentStage: 'FOLLOW_UP', createdById: rahulId, createdByName: 'Rahul Agent', assignedTo: rahulId, assignedBy: rahulId, assignedByName: 'Rahul Agent', assignedByRole: 'SALES', assignmentSource: 'SELF', assignmentType: 'SELF_ASSIGNMENT', assignmentMethod: 'MANUAL', assignedAt: now, managerId: mgr1Id, teamLeaderId: tl1Id, createdAt: now },
    { _id: lead2Id, name: 'Cust Two', mobile: '9900110002', normalizedMobile: '919900110002', projectName: 'Skyline', source: 'Call', status: 'ACTIVE', currentStage: 'FOLLOW_UP', createdById: rahulId, createdByName: 'Rahul Agent', assignedTo: rahulId, assignedBy: rahulId, assignedByName: 'Rahul Agent', assignedByRole: 'SALES', assignmentSource: 'SELF', assignmentType: 'SELF_ASSIGNMENT', assignmentMethod: 'MANUAL', assignedAt: now, managerId: mgr1Id, teamLeaderId: tl1Id, createdAt: now },
    { _id: lead3Id, name: 'Cust Three', mobile: '9900110003', normalizedMobile: '919900110003', projectName: 'Greens', source: 'Referral', status: 'ACTIVE', currentStage: 'FOLLOW_UP', createdById: rahulId, createdByName: 'Rahul Agent', assignedTo: rahulId, assignedBy: rahulId, assignedByName: 'Rahul Agent', assignedByRole: 'SALES', assignmentSource: 'SELF', assignmentType: 'SELF_ASSIGNMENT', assignmentMethod: 'MANUAL', assignedAt: now, managerId: mgr1Id, teamLeaderId: tl1Id, createdAt: now },
    { _id: lead4Id, name: 'Cust Four', mobile: '9900110004', normalizedMobile: '919900110004', projectName: 'Greens', source: 'FB Ads', status: 'ACTIVE', currentStage: 'FOLLOW_UP', createdById: rahulId, createdByName: 'Rahul Agent', assignedTo: rahulId, assignedBy: adminId, assignedByName: 'Admin Root', assignedByRole: 'ADMIN', assignmentSource: 'ADMIN', assignmentType: 'REASSIGNMENT', assignmentMethod: 'MANUAL', assignedAt: now, managerId: mgr1Id, teamLeaderId: tl1Id, createdAt: now },
    { _id: lead6Id, name: 'Cust Six', mobile: '9900110006', normalizedMobile: '919900110006', projectName: 'Apex', source: 'Portal', status: 'ACTIVE', currentStage: 'MEETING_PLAN', lastFollowUpOutcome: 'MEETING_SCHEDULED', lastFollowUpAt: now, createdById: tl1Id, createdByName: 'Rohit TL', assignedTo: rahulId, assignedBy: tl1Id, assignedByName: 'Rohit TL', assignedByRole: 'TEAM_LEADER', assignmentSource: 'TEAM_LEADER', assignmentType: 'MANUAL_ASSIGNMENT', assignmentMethod: 'MANUAL', assignedAt: now, managerId: mgr1Id, teamLeaderId: tl1Id, createdAt: now },
    { _id: lead7DealId, name: 'Deal Winner', mobile: '9900110007', normalizedMobile: '919900110007', projectName: 'Crown', source: 'FB Ads', status: 'CLOSED', currentStage: 'DEAL_DONE', lastFollowUpOutcome: 'DEAL_DONE', lastFollowUpAt: now, dealDone: { isConfirmed: true, confirmedAt: now, price: 8500000 }, createdById: adminId, createdByName: 'Admin Root', assignedTo: rahulId, assignedBy: adminId, assignedByName: 'Admin Root', assignedByRole: 'ADMIN', assignmentSource: 'ADMIN', assignmentType: 'MANUAL_ASSIGNMENT', assignmentMethod: 'MANUAL', assignedAt: now, managerId: mgr1Id, teamLeaderId: tl1Id, createdAt: now },
    { _id: lead8AutoId, name: 'Auto Lead', mobile: '9900110008', normalizedMobile: '919900110008', projectName: 'Aura', source: 'Webhook', status: 'ACTIVE', currentStage: 'FOLLOW_UP', createdById: mgr1Id, createdByName: 'Amit Manager', assignedTo: rahulId, assignedBy: null, assignedByName: 'System', assignedByRole: 'SYSTEM', assignmentSource: 'AUTOMATIC', assignmentType: 'ROUND_ROBIN', assignmentMethod: 'ROUND_ROBIN', assignedAt: now, managerId: mgr1Id, teamLeaderId: tl1Id, createdAt: now },
    { _id: lead9LegacyId, name: 'Legacy NoMeta', mobile: '9900110009', normalizedMobile: '919900110009', projectName: 'OldProject', source: 'Import', status: 'ACTIVE', currentStage: 'FOLLOW_UP', createdById: mgr1Id, createdByName: 'Amit Manager', assignedTo: rahulId, createdBy: rahulId, assignedBy: null, assignedByName: undefined, assignedByRole: undefined, assignmentSource: undefined, assignmentAt: yesterday, managerId: mgr1Id, teamLeaderId: tl1Id, createdAt: yesterday },
    { _id: leadTransferredId, name: 'Secret Transferred Cust', mobile: '9988776655', normalizedMobile: '919988776655', projectName: 'OtherHierarchyTower', source: 'Direct', status: 'ACTIVE', currentStage: 'FOLLOW_UP', createdById: rahulId, createdByName: 'Rahul Agent', assignedTo: salesOtherId, assignedBy: adminId, assignedByName: 'Admin Root', assignedByRole: 'ADMIN', assignmentSource: 'ADMIN', assignmentType: 'TRANSFER', assignmentMethod: 'TRANSFER', assignedAt: now, managerId: mgr2Id, teamLeaderId: tlOtherId, createdAt: now },
    { _id: leadMgrPersonalId, name: 'Mgr Personal Lead', mobile: '9900220001', normalizedMobile: '919900220001', projectName: 'MgrVIP', source: 'Direct', status: 'ACTIVE', currentStage: 'FOLLOW_UP', createdById: adminId, assignedTo: mgr1Id, assignedBy: adminId, assignedByName: 'Admin Root', assignedByRole: 'ADMIN', assignmentSource: 'ADMIN', assignmentType: 'MANUAL_ASSIGNMENT', assignmentMethod: 'MANUAL', assignedAt: now, managerId: mgr1Id, createdAt: now },
  ];

  // FollowUpTask: 1 overdue pending task on lead1Id for Rahul
  const taskStore: any[] = [
    {
      _id: new Types.ObjectId(),
      enquiryId: lead1Id,
      assignedTo: rahulId,
      status: 'PENDING',
      followUpDate: yesterday,
      followUpTime: '10:00 AM',
      createdAt: yesterday,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: lead2Id,
      assignedTo: rahulId,
      status: 'PENDING',
      followUpDate: tomorrow,
      followUpTime: '11:00 AM',
      createdAt: now,
    },
  ];

  // Activity Store:
  // - 5 manual follow-up activities by Rahul on the SAME lead (lead1Id) -> Unique = 1, Total = 5!
  // - 2 manual LEAD_UPDATED activities by Rahul on lead2Id -> Unique Updated = 1, Total Updates = 2!
  // - 1 SYSTEM LEAD_UPDATED activity referencing Rahul -> MUST BE EXCLUDED!
  const activityStore: any[] = [
    ...Array.from({ length: 5 }).map((_, i) => ({
      _id: new Types.ObjectId(),
      enquiryId: lead1Id,
      performedBy: rahulId,
      performedByName: 'Rahul Agent',
      actorRole: 'SALES',
      isSystem: false,
      type: 'CALL_ATTEMPT',
      purpose: i === 0 ? 'WHATSAPP' : 'CALL',
      outcome: 'CONNECTED',
      note: `Follow-up call #${i + 1}`,
      createdAt: now,
    })),
    {
      _id: new Types.ObjectId(),
      enquiryId: lead2Id,
      performedBy: rahulId,
      performedByName: 'Rahul Agent',
      actorRole: 'SALES',
      isSystem: false,
      type: 'LEAD_UPDATED',
      note: 'Updated budget and project note #1',
      createdAt: now,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: lead2Id,
      performedBy: rahulId,
      performedByName: 'Rahul Agent',
      actorRole: 'SALES',
      isSystem: false,
      type: 'LEAD_UPDATED',
      note: 'Updated source #2',
      createdAt: now,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: lead3Id,
      performedBy: rahulId,
      performedByName: 'System',
      actorRole: 'SYSTEM',
      isSystem: true,
      type: 'LEAD_UPDATED',
      note: 'Automated system sync update',
      createdAt: now,
    },
  ];

  const historyStore: any[] = [
    {
      _id: new Types.ObjectId(),
      enquiryId: leadTransferredId,
      previousAssignedTo: rahulId,
      previousAssignedToName: 'Rahul Agent',
      assignedTo: salesOtherId,
      assignedToName: 'Other Sales',
      assignedBy: adminId,
      assignedByName: 'Admin Root',
      assignedByRole: 'ADMIN',
      assignmentSource: 'ADMIN',
      assignmentType: 'TRANSFER',
      assignmentMethod: 'TRANSFER',
      assignedAt: now,
      createdAt: now,
    },
  ];

  // Mock Mongoose Models cleanly
  (User as any).find = (filter: any = {}) =>
    createQueryChain(userStore.filter((u) => matchesFilter(u, filter)));
  (User as any).findById = (id: any) => {
    const sid = normalizeId(id);
    const found = userStore.find((u) => normalizeId(u._id) === sid) || null;
    const singleChain: any = {
      select: () => singleChain,
      lean: async () => (found ? { ...found } : null),
      then: (res: any, rej: any) => Promise.resolve(found ? { ...found } : null).then(res, rej),
    };
    return singleChain;
  };
  (Enquiry as any).find = (filter: any = {}) =>
    createQueryChain(enquiryStore.filter((e) => matchesFilter(e, filter)));
  (FollowUpTask as any).find = (filter: any = {}) =>
    createQueryChain(taskStore.filter((t) => matchesFilter(t, filter)));
  (EnquiryActivity as any).find = (filter: any = {}) =>
    createQueryChain(activityStore.filter((a) => matchesFilter(a, filter)));
  (LeadAssignmentHistory as any).find = (filter: any = {}) =>
    createQueryChain(historyStore.filter((h) => matchesFilter(h, filter)));
  (LeadAssignmentHistory as any)._isMocked = true;
  (LeadAssignmentHistory as any).prototype.save = async function () {
    const doc = this.toObject ? this.toObject() : this;
    if (
      doc.idempotencyKey &&
      historyStore.some((h) => h.idempotencyKey === doc.idempotencyKey)
    ) {
      const dupErr: any = new Error('Duplicate idempotencyKey');
      dupErr.code = 11000;
      throw dupErr;
    }
    historyStore.push({ _id: new Types.ObjectId(), ...doc, createdAt: new Date() });
    return doc;
  };
  (PropertyMapping as any).find = () => createQueryChain([]);

  const adminToken = authService.generateToken({ id: adminId.toString(), email: 'admin@test.local', role: 'ADMIN' });
  const mgr1Token = authService.generateToken({ id: mgr1Id.toString(), email: 'amit@test.local', role: 'MANAGER' });
  const tl1Token = authService.generateToken({ id: tl1Id.toString(), email: 'rohit@test.local', role: 'TEAM_LEADER' });
  const rahulToken = authService.generateToken({ id: rahulId.toString(), email: 'rahul@test.local', role: 'SALES' });

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Admin list sees all 8 non-Admin employees (Managers, TLs, Sales)
    const adminList = await apiReq(baseUrl, 'GET', '/api/v1/team-performance/employees?period=all', adminToken);
    assert(
      adminList.status === 200 && adminList.body?.data?.employees?.length === 8,
      '1. ADMIN sees all Managers, Team Leaders and Sales Agents',
      `got ${adminList.body?.data?.employees?.length}`
    );

    // 2. Manager list sees own hierarchy only (tl1, tl2, rahul, salesDirect = 4), never mgr2 / tlOther / salesOther
    const mgrList = await apiReq(baseUrl, 'GET', '/api/v1/team-performance/employees?period=all', mgr1Token);
    const mgrIds = (mgrList.body?.data?.employees || []).map((e: any) => e.employeeId);
    assert(
      mgrList.status === 200 &&
        mgrIds.includes(tl1Id.toString()) &&
        mgrIds.includes(tl2Id.toString()) &&
        mgrIds.includes(rahulId.toString()) &&
        mgrIds.includes(salesDirectId.toString()) &&
        !mgrIds.includes(salesOtherId.toString()) &&
        !mgrIds.includes(mgr2Id.toString()),
      '2. MANAGER sees direct Sales + TLs + nested Sales and zero cross-Manager leakage'
    );

    // 3. Team Leader list sees ONLY direct reporting Sales (Rahul)
    const tlList = await apiReq(baseUrl, 'GET', '/api/v1/team-performance/employees?period=all', tl1Token);
    const tlEmpIds = (tlList.body?.data?.employees || []).map((e: any) => e.employeeId);
    assert(
      tlList.status === 200 && tlEmpIds.length === 1 && tlEmpIds[0] === rahulId.toString(),
      '3. TEAM_LEADER sees strictly own direct Sales Agents'
    );

    // 4. Sales denied Team List & another employee (HTTP 403)
    const salesList = await apiReq(baseUrl, 'GET', '/api/v1/team-performance/employees', rahulToken);
    const salesOther = await apiReq(baseUrl, 'GET', `/api/v1/team-performance/employees/${salesDirectId.toString()}`, rahulToken);
    assert(
      salesList.status === 403 && salesOther.status === 403,
      '4. SALES denied Team Performance list and peer details (HTTP 403)'
    );

    // 5 & 15: Unauthorized cross-hierarchy employee ID blocked with 403
    const crossMgrAccess = await apiReq(baseUrl, 'GET', `/api/v1/team-performance/employees/${salesOtherId.toString()}`, mgr1Token);
    const crossTlAccess = await apiReq(baseUrl, 'GET', `/api/v1/team-performance/employees/${salesDirectId.toString()}`, tl1Token);
    assert(
      crossMgrAccess.status === 403 && crossTlAccess.status === 403,
      '15. Cross-hierarchy Manager/TL URL tampering returns HTTP 403'
    );

    // Inspect Rahul's full Employee Details
    const rahulDetails = await apiReq(baseUrl, 'GET', `/api/v1/team-performance/employees/${rahulId.toString()}?period=month`, adminToken);
    const rPers = rahulDetails.body?.data?.personal;
    const attr = rPers?.attributionMetrics;
    const breakdown: any[] = rPers?.assignmentBreakdown || [];
    const breakdownSum = breakdown.reduce((s, r) => s + r.leadCount, 0);

    // 5 & 6 & 7: Created vs Assigned + Breakdown sum === Total Currently Assigned
    assert(
      attr?.totalLeadsCreatedByEmployee === 5 &&
        attr?.totalCurrentlyAssignedLeads === 8 &&
        attr?.leadsCreatedAndAssignedToSelf === 4 &&
        attr?.leadsTransferredToOtherEmployees === 1 &&
        attr?.leadsAssignedByAdmin === 2 &&
        attr?.leadsAssignedByTeamLeader === 1 &&
        attr?.leadsAssignedAutomatically === 1 &&
        attr?.unknownLegacyAssignmentSources === 1 &&
        breakdownSum === attr?.totalCurrentlyAssignedLeads,
      '5/6/7/13. Created (5 = 4 owned + 1 transferred out), Assigned (8), Created & Self-Owned (4), Breakdown sums to 8, Unknown/Legacy separated without using createdById',
      JSON.stringify({ attr, breakdownSum })
    );

    // Check actual assigner names on Breakdown
    const hasNamedAdmin = breakdown.some((r) => r.assignedByName === 'Admin Root' && r.leadCount === 2);
    const hasNamedTl = breakdown.some((r) => r.assignedByName === 'Rohit TL' && r.leadCount === 1);
    assert(
      hasNamedAdmin && hasNamedTl,
      '7b. Breakdown shows individual assigner names (Admin Root: 2, Rohit TL: 1)'
    );

    // 8 & 9 & 18: 5 follow-ups on 1 lead -> 1 unique, 5 total; system update excluded; manual updates counted
    const fu = rPers?.followUpAndActivity;
    assert(
      fu?.uniqueLeadsFollowedUp === 1 &&
        fu?.totalFollowUpActivities === 5 &&
        fu?.leadsUpdated === 1 &&
        fu?.totalUpdateActivities === 2 &&
        fu?.pendingFollowUps === 1 &&
        fu?.overdueFollowUps === 1 &&
        fu?.futureFollowUps === 1,
      '8/9/17/18. 5 follow-ups on 1 lead = 1 unique & 5 total; SYSTEM updates excluded; manual updates & schedule buckets accurate',
      JSON.stringify(fu)
    );

    // 10. Deal Done & Conversion Denominator
    const perf = rPers?.performanceSummary;
    assert(
      perf?.dealDone === 1 &&
        perf?.conversionNumerator === 1 &&
        (perf?.conversionDenominator ?? 0) >= 7 &&
        Boolean(perf?.conversionFormula),
      '10. Deal Done confirmed count & explicit conversion formula returned'
    );

    // 12. Drilldown count matches Breakdown count
    const adminFilterRow = breakdown.find((r) => r.assignedByName === 'Admin Root');
    const drillAdmin = await apiReq(
      baseUrl,
      'GET',
      `/api/v1/team-performance/employees/${rahulId.toString()}/drilldown?period=all&metricType=ASSIGNMENT_SOURCE&filterValue=${encodeURIComponent(adminFilterRow?.filterValue || '')}`,
      adminToken
    );
    assert(
      drillAdmin.status === 200 && drillAdmin.body?.data?.pagination?.total === 2,
      '12. Drill-down lead count (2) equals Admin Root breakdown count (2)'
    );

    // 14. Manager Personal vs Team remain strictly separate
    const mgrPersonal = await apiReq(
      baseUrl,
      'GET',
      `/api/v1/team-performance/employees/${mgr1Id.toString()}?period=all&viewMode=personal`,
      adminToken
    );
    assert(
      mgrPersonal.body?.data?.personal?.attributionMetrics?.totalCurrentlyAssignedLeads === 1 &&
        mgrPersonal.body?.data?.team?.attributionMetrics?.totalCurrentlyAssignedLeads === 8,
      '14. Manager personal (1) and subordinate team (8) performance strictly separated'
    );

    // 15b. Transferred-out lead PII is masked when caller no longer owns target lead
    const transferDrill = await apiReq(
      baseUrl,
      'GET',
      `/api/v1/team-performance/employees/${rahulId.toString()}/drilldown?period=all&metricType=TRANSFERRED_OUT`,
      tl1Token
    );
    const tRow = transferDrill.body?.data?.leads?.[0];
    assert(
      tRow?.isAccessRestricted === true &&
        tRow?.mobile === null &&
        tRow?.canViewWorkflow === false,
      '15b. Out-of-hierarchy transferred lead PII masked & workflow disabled for previous TL'
    );

    // 11. Date filter preset check (`yesterday` returns Legacy lead assigned yesterday, excluding Today leads on received)
    const yestDetails = await apiReq(
      baseUrl,
      'GET',
      `/api/v1/team-performance/employees/${rahulId.toString()}?period=yesterday`,
      adminToken
    );
    assert(
      yestDetails.status === 200 &&
        yestDetails.body?.data?.personal?.followUpAndActivity?.totalFollowUpActivities === 0,
      '11. Date filter preset `yesterday` excludes today manual activities cleanly'
    );

    // 16. Idempotent LeadAssignmentHistory suppresses concurrent duplicate retries
    const attribution = resolveAssignmentAttribution({
      actor: { id: adminId.toString(), name: 'Admin Root', role: 'ADMIN' },
      assigneeId: rahulId.toString(),
      method: 'MANUAL',
      trigger: 'ASSIGN',
    });
    const beforeCount = historyStore.length;
    await Promise.all([
      recordAssignmentHistoryIdempotent({
        enquiryId: lead4Id,
        assignedTo: rahulId,
        assignedToName: 'Rahul Agent',
        assignedToRole: 'SALES',
        attribution,
        idempotencyKey: 'concurrent-retry-key-1',
      }),
      recordAssignmentHistoryIdempotent({
        enquiryId: lead4Id,
        assignedTo: rahulId,
        assignedToName: 'Rahul Agent',
        assignedToRole: 'SALES',
        attribution,
        idempotencyKey: 'concurrent-retry-key-1',
      }),
    ]);
    assert(
      historyStore.length === beforeCount + 1,
      '16. Idempotent history recording inserts exactly once under concurrent retry'
    );

    // 17. MANAGER sees Team Leader details, nested Sales Agent details & Admin-assigned leads under Rahul's breakdown
    const mgrTlDetails = await apiReq(baseUrl, 'GET', `/api/v1/team-performance/employees/${tl1Id.toString()}?period=all`, mgr1Token);
    const mgrRahulDetails = await apiReq(baseUrl, 'GET', `/api/v1/team-performance/employees/${rahulId.toString()}?period=all`, mgr1Token);
    const mgrRahulAdminRow = (mgrRahulDetails.body?.data?.personal?.assignmentBreakdown || []).find(
      (r: any) => r.assignedByName === 'Admin Root'
    );
    assert(
      mgrTlDetails.status === 200 &&
        mgrRahulDetails.status === 200 &&
        mgrRahulAdminRow?.leadCount === 2,
      '17. MANAGER inspects own TL & nested Sales Agent details and sees Admin-assigned leads (2) under breakdown'
    );

    // 18. TEAM_LEADER inspects direct Sales Agent details & Admin-assigned drill-down, blocked from sibling TL
    const tlRahulDetails = await apiReq(baseUrl, 'GET', `/api/v1/team-performance/employees/${rahulId.toString()}?period=all`, tl1Token);
    const tlRahulDrill = await apiReq(
      baseUrl,
      'GET',
      `/api/v1/team-performance/employees/${rahulId.toString()}/drilldown?period=all&metricType=ASSIGNMENT_SOURCE&filterValue=${encodeURIComponent(adminFilterRow?.filterValue || '')}`,
      tl1Token
    );
    const tlSiblingBlock = await apiReq(baseUrl, 'GET', `/api/v1/team-performance/employees/${tl2Id.toString()}`, tl1Token);
    assert(
      tlRahulDetails.status === 200 &&
        tlRahulDrill.status === 200 &&
        tlRahulDrill.body?.data?.pagination?.total === 2 &&
        tlRahulDrill.body?.data?.leads?.[0]?.canViewWorkflow === true &&
        tlSiblingBlock.status === 403,
      '18. TEAM_LEADER inspects own Sales Agent & Admin-assigned drilldown (2 leads, full access) while blocked from sibling TL (HTTP 403)'
    );

    // 19 & 20. Add 8 leads to Rahul (8 -> 16 total) covering CONNECTED, DETAILS_SHARED, NO_ANSWER, SWITCHED_OFF & 10-per-page pagination
    const sharedTs = new Date(now.getTime() - 1000);
    const extraOutcomes: Array<{ outcome: string; stage: string }> = [
      { outcome: 'CONNECTED', stage: 'FOLLOW_UP' },
      { outcome: 'CONNECTED', stage: 'FOLLOW_UP' },
      { outcome: 'DETAILS_SHARED', stage: 'FOLLOW_UP' },
      { outcome: 'NO_ANSWER', stage: 'FOLLOW_UP' },
      { outcome: 'SWITCHED_OFF', stage: 'FOLLOW_UP' },
      { outcome: 'CONNECTED', stage: 'MEETING_PLAN' }, // progressed to Meeting Plan -> must NOT count under Connected / Discuss
      { outcome: 'NEGOTIATION', stage: 'FOLLOW_UP' },
      { outcome: 'DETAILS_SHARED', stage: 'FOLLOW_UP' },
    ];
    const extraIds: string[] = [];
    for (let i = 0; i < extraOutcomes.length; i += 1) {
      const extraId = new Types.ObjectId();
      extraIds.push(extraId.toString());
      enquiryStore.push({
        _id: extraId,
        name: `Extra Lead ${i + 1}`,
        mobile: `99110000${10 + i}`,
        normalizedMobile: `9199110000${10 + i}`,
        projectName: 'PaginateTower',
        source: 'Website',
        status: 'ACTIVE',
        currentStage: extraOutcomes[i].stage,
        lastFollowUpOutcome: extraOutcomes[i].outcome,
        lastFollowUpAt: sharedTs,
        createdById: rahulId,
        createdByName: 'Rahul Agent',
        assignedTo: rahulId,
        assignedBy: adminId,
        assignedByName: 'Admin Root',
        assignedByRole: 'ADMIN',
        assignmentSource: 'ADMIN',
        assignmentType: 'MANUAL_ASSIGNMENT',
        assignmentMethod: 'MANUAL',
        assignedAt: sharedTs,
        managerId: mgr1Id,
        teamLeaderId: tl1Id,
        createdAt: sharedTs,
      });
    }

    const stageCheckRes = await apiReq(
      baseUrl,
      'GET',
      `/api/v1/team-performance/employees/${rahulId.toString()}?period=all`,
      mgr1Token
    );
    const curStages = stageCheckRes.body?.data?.personal?.stageBreakdown?.currentStages;
    const stageSum = Object.values(curStages || {}).reduce(
      (s: number, v: any) => s + Number(v || 0),
      0
    );
    const connectedDrill = await apiReq(
      baseUrl,
      'GET',
      `/api/v1/team-performance/employees/${rahulId.toString()}/drilldown?period=all&metricType=STAGE_CONNECTED&page=1&limit=10`,
      tl1Token
    );
    const detailsSharedDrill = await apiReq(
      baseUrl,
      'GET',
      `/api/v1/team-performance/employees/${rahulId.toString()}/drilldown?period=all&metricType=STAGE_DETAILS_SHARED&page=1&limit=10`,
      adminToken
    );
    const expectedConnectedIds = [
      lead1Id.toString(),
      lead2Id.toString(),
      extraIds[0], // CONNECTED
      extraIds[1], // CONNECTED
      extraIds[3], // NO_ANSWER -> Rule A Connected & Discussed
      extraIds[4], // SWITCHED_OFF -> Rule A Connected & Discussed
    ].sort();
    const expectedDetailsSharedIds = [
      extraIds[2], // DETAILS_SHARED
      extraIds[7], // DETAILS_SHARED
    ].sort();
    const actualConnectedIds = (connectedDrill.body?.data?.leads || [])
      .map((l) => l.leadId || '')
      .sort();
    const actualDetailsSharedIds = (detailsSharedDrill.body?.data?.leads || [])
      .map((l) => l.leadId || '')
      .sort();
    const noAnswerRow = (connectedDrill.body?.data?.leads || []).find(
      (l) => l.leadId === extraIds[3]
    );
    const switchedOffRow = (connectedDrill.body?.data?.leads || []).find(
      (l) => l.leadId === extraIds[4]
    );
    assert(
      curStages?.newLead === 4 &&
        curStages?.connected === 6 &&
        curStages?.detailsShared === 2 &&
        curStages?.meetingPlan === 2 &&
        curStages?.negotiation === 1 &&
        curStages?.dealDone === 1 &&
        curStages?.otherOutcomes === 0 &&
        curStages?.followUp === undefined &&
        stageSum === 16 &&
        connectedDrill.body?.data?.pagination?.totalRecords === 6 &&
        detailsSharedDrill.body?.data?.pagination?.totalRecords === 2 &&
        JSON.stringify(actualConnectedIds) === JSON.stringify(expectedConnectedIds) &&
        JSON.stringify(actualDetailsSharedIds) === JSON.stringify(expectedDetailsSharedIds) &&
        noAnswerRow?.currentStage === 'CONNECTED' &&
        noAnswerRow?.lastFollowUpOutcome === 'NO_ANSWER' &&
        switchedOffRow?.currentStage === 'CONNECTED' &&
        switchedOffRow?.lastFollowUpOutcome === 'SWITCHED_OFF',
      '19. Section E maps touched/NO_ANSWER/SWITCHED_OFF to Connected & Discussed (6 exact IDs), Details Shared (2 exact IDs), Other Outcomes (0), preserves lastFollowUpOutcome & advanced stages, sum === 16',
      JSON.stringify({ curStages, stageSum, actualConnectedIds, expectedConnectedIds, actualDetailsSharedIds, expectedDetailsSharedIds, noAnswerRow, switchedOffRow })
    );

    for (const [roleName, roleToken] of [
      ['ADMIN', adminToken],
      ['MANAGER', mgr1Token],
      ['TEAM_LEADER', tl1Token],
    ] as const) {
      const p1 = await apiReq(
        baseUrl,
        'GET',
        `/api/v1/team-performance/employees/${rahulId.toString()}/drilldown?period=all&metricType=TOTAL_CURRENTLY_ASSIGNED&page=1&limit=10`,
        roleToken
      );
      const p2 = await apiReq(
        baseUrl,
        'GET',
        `/api/v1/team-performance/employees/${rahulId.toString()}/drilldown?period=all&metricType=TOTAL_CURRENTLY_ASSIGNED&page=2&limit=10`,
        roleToken
      );
      const ids1: string[] = (p1.body?.data?.leads || []).map((l) => l.leadId || '');
      const ids2: string[] = (p2.body?.data?.leads || []).map((l) => l.leadId || '');
      const uniqueUnion = new Set([...ids1, ...ids2]);
      assert(
        p1.status === 200 &&
          p2.status === 200 &&
          ids1.length === 10 &&
          ids2.length === 6 &&
          uniqueUnion.size === 16 &&
          p1.body?.data?.pagination?.totalRecords === 16 &&
          p1.body?.data?.pagination?.totalPages === 2 &&
          p1.body?.data?.pagination?.currentPage === 1 &&
          p1.body?.data?.pagination?.limit === 10 &&
          p2.body?.data?.pagination?.currentPage === 2,
        `20. ${roleName}: Section F returns 10 on page 1, 6 on page 2, 16 unique totalRecords across 2 pages with stable tie-break sort`
      );
    }
  } finally {
    server.close();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test failure:', err);
  process.exit(1);
});
