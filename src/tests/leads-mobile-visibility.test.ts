/**
 * Neuways CRM - Backend Leads / Enquiries Mobile Visibility & Role Isolation Tests
 *
 * Strictly synthetic records, zero production MongoDB connections, CommonJS-compatible.
 * Verifies enquiryService.listEnquiries returns complete, unmasked mobile numbers
 * (preserving country codes and formatting) strictly within each role's authorized
 * hierarchy scope, with zero cross-team or same-team peer leakage.
 */

import { Types } from 'mongoose';
import { User } from '../models/user.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { enquiryService } from '../services/enquiry.service.js';
import { invalidateUserDirectoryCache } from '../utils/user-directory-cache.js';
import type { AuthUser } from '../types/auth.types.js';

let passed = 0;
let failed = 0;

function check(cond: boolean, name: string, detail?: string): void {
  if (cond) {
    passed += 1;
    console.log(`[PASS] ${name}`);
  } else {
    failed += 1;
    console.error(`[FAIL] ${name}${detail ? ` -> ${detail}` : ''}`);
  }
}

function idStr(v: any): string {
  if (!v) return '';
  if (typeof v === 'string') return v;
  if (v instanceof Types.ObjectId) return v.toString();
  if (v._id) return idStr(v._id);
  return String(v);
}

function matchesFilter(doc: any, filter: any): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$and') {
      if (!(cond as any[]).every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$or') {
      if (!(cond as any[]).some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const val = k.includes('.')
      ? k.split('.').reduce((acc, p) => (acc == null ? undefined : acc[p]), doc)
      : doc[k];
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof RegExp)) {
      const c = cond as Record<string, any>;
      if ('$in' in c) {
        const list = (c.$in as any[]).map((x) => (x instanceof RegExp ? x : idStr(x)));
        if (!list.some((x) => (x instanceof RegExp ? x.test(String(val ?? '')) : x === idStr(val)))) {
          return false;
        }
      }
      if ('$nin' in c) {
        const list = (c.$nin as any[]).map((x) => idStr(x));
        if (list.includes(idStr(val))) return false;
      }
      if ('$ne' in c && idStr(val) === idStr(c.$ne)) return false;
      if ('$exists' in c && (val !== undefined && val !== null) !== Boolean(c.$exists)) return false;
    } else if (cond === null) {
      if (val !== null && val !== undefined) return false;
    } else if (idStr(val) !== idStr(cond)) {
      return false;
    }
  }
  return true;
}

function makeChainQuery(rowsFactory: () => any) {
  let _skip = 0;
  let _limit: number | null = null;
  const q: any = {
    select: () => q,
    sort: () => q,
    populate: () => q,
    skip: (n: number) => {
      _skip = n;
      return q;
    },
    limit: (n: number) => {
      _limit = n;
      return q;
    },
    lean: async () => {
      const rows = rowsFactory();
      if (!Array.isArray(rows)) return rows;
      const sliced = _skip > 0 ? rows.slice(_skip) : rows;
      return _limit !== null ? sliced.slice(0, _limit) : sliced;
    },
    then: (resolve: any, reject: any) => q.lean().then(resolve, reject),
  };
  return q;
}

async function runTests(): Promise<void> {
  const adminId = new Types.ObjectId();
  const mgrAId = new Types.ObjectId();
  const mgrBId = new Types.ObjectId();
  const tlAId = new Types.ObjectId();
  const salesA1Id = new Types.ObjectId(); // Reports to TL A (under Mgr A)
  const salesA2Id = new Types.ObjectId(); // Direct under Mgr A (peer in same Mgr A tree)
  const salesB1Id = new Types.ObjectId(); // Reports to Mgr B (cross-team)

  const users = [
    { _id: adminId, name: 'Admin', email: 'admin@test.local', role: 'ADMIN', isActive: true, isTeamActive: true, managerId: null },
    { _id: mgrAId, name: 'Manager Alpha', email: 'mgra@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: mgrBId, name: 'Manager Beta', email: 'mgrb@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: tlAId, name: 'TL Alpha', email: 'tla@test.local', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgrAId },
    { _id: salesA1Id, name: 'Sales A1', email: 'sa1@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: tlAId },
    { _id: salesA2Id, name: 'Sales A2', email: 'sa2@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: mgrAId },
    { _id: salesB1Id, name: 'Sales B1', email: 'sb1@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: mgrBId },
  ];

  const adminActor: AuthUser = { id: adminId.toString(), name: 'Admin', email: 'admin@test.local', role: 'ADMIN' };
  const mgrAActor: AuthUser = { id: mgrAId.toString(), name: 'Manager Alpha', email: 'mgra@test.local', role: 'MANAGER' };
  const tlAActor: AuthUser = { id: tlAId.toString(), name: 'TL Alpha', email: 'tla@test.local', role: 'TEAM_LEADER' };
  const salesA1Actor: AuthUser = { id: salesA1Id.toString(), name: 'Sales A1', email: 'sa1@test.local', role: 'SALES' };

  const mkLead = (name: string, mobile: string, assignedTo: Types.ObjectId | null, extra: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    name,
    mobile,
    normalizedMobile: mobile.replace(/[^\d+]/g, ''),
    status: 'ACTIVE',
    isActive: true,
    currentStage: 'FOLLOW_UP',
    assignedTo,
    createdById: adminId,
    createdAt: new Date(Date.UTC(2026, 11, 20, 6, 0, 0)),
    updatedAt: new Date(Date.UTC(2026, 11, 20, 6, 0, 0)),
    ...extra,
  });

  const enquiries = [
    mkLead('Lead Sales A1 Active', '7838741234', salesA1Id),
    mkLead('Lead Sales A1 Intl', '+1 (415) 555-2671', salesA1Id),
    mkLead('Lead Sales A1 Closed', '+91 98765 43210', salesA1Id, { status: 'CLOSED', isActive: false, rejection: { closureType: 'REJECTED', reason: 'Budget mismatch' } }),
    mkLead('Lead Sales A1 Completed', '09876543219', salesA1Id, { currentStage: 'DEAL_DONE', dealDone: { isConfirmed: true } }),
    mkLead('Lead Sales A2 Direct', '9811112222', salesA2Id),
    mkLead('Lead TL Alpha Own', '+919822223333', tlAId),
    mkLead('Lead Mgr Alpha Own', '9833334444', mgrAId),
    mkLead('Lead Unassigned MgrA', '9844445555', null, { managerId: mgrAId, createdById: mgrAId }),
    mkLead('Lead Sales B1 CrossTeam', '9855556666', salesB1Id),
    mkLead('Lead Unassigned Global', '9866667777', null, { managerId: mgrBId, createdById: mgrBId }),
  ];

  const origUserFind = User.find;
  const origEnqFind = Enquiry.find;
  const origEnqCount = Enquiry.countDocuments;
  const origTaskFind = FollowUpTask.find;
  const origActFind = EnquiryActivity.find;
  const origPmFind = PropertyMapping.find;

  try {
    invalidateUserDirectoryCache();
    (User as any).find = (filter: any = {}) =>
      makeChainQuery(() => users.filter((u) => matchesFilter(u, filter)));
    (PropertyMapping as any).find = () => makeChainQuery(() => []);
    (FollowUpTask as any).find = () => makeChainQuery(() => []);
    (EnquiryActivity as any).find = () => makeChainQuery(() => []);
    (Enquiry as any).countDocuments = async (filter: any) =>
      enquiries.filter((d) => matchesFilter(d, filter)).length;
    (Enquiry as any).find = (filter: any) =>
      makeChainQuery(() => enquiries.filter((d) => matchesFilter(d, filter)));

    // 1. ADMIN sees ALL 10 leads (explicitly including completed deals) with exact full unmasked mobile numbers
    const adminRes = await enquiryService.listEnquiries({ limit: 50, excludeCompletedDeals: false }, adminActor);
    const adminMobiles = new Set((adminRes.enquiries || []).map((e: any) => e.mobile));
    check(
      adminRes.enquiries.length === 10 &&
        adminMobiles.has('7838741234') &&
        adminMobiles.has('+1 (415) 555-2671') &&
        adminMobiles.has('+91 98765 43210') &&
        adminMobiles.has('9844445555') &&
        adminMobiles.has('9855556666') &&
        adminMobiles.has('9866667777'),
      'ADMIN receives full unmasked mobile numbers for all authorized assigned, unassigned, closed & completed leads',
      `count=${adminRes.enquiries.length}`,
    );

    // 2. MANAGER Alpha sees own, direct Sales A2, reporting TL Alpha, nested Sales A1, scoped unassigned — NEVER Manager Beta / Sales B1!
    const mgrRes = await enquiryService.listEnquiries({ limit: 50, excludeCompletedDeals: false }, mgrAActor);
    const mgrMobiles = new Set((mgrRes.enquiries || []).map((e: any) => e.mobile));
    check(
      mgrMobiles.has('7838741234') &&
        mgrMobiles.has('9811112222') &&
        mgrMobiles.has('+919822223333') &&
        mgrMobiles.has('9833334444') &&
        !mgrMobiles.has('9855556666') &&
        !mgrMobiles.has('9866667777'),
      'MANAGER Alpha sees full mobile numbers within own hierarchy only (never Manager Beta / Sales B1)',
      `mobiles=${Array.from(mgrMobiles).join(',')}`,
    );

    // 3. TEAM_LEADER Alpha sees own and direct Sales A1 — NEVER Sales A2, Manager Beta, or Sales B1!
    const tlRes = await enquiryService.listEnquiries({ limit: 50, excludeCompletedDeals: false }, tlAActor);
    const tlMobiles = new Set((tlRes.enquiries || []).map((e: any) => e.mobile));
    check(
      tlMobiles.has('7838741234') &&
        tlMobiles.has('+919822223333') &&
        !tlMobiles.has('9811112222') &&
        !tlMobiles.has('9833334444') &&
        !tlMobiles.has('9855556666'),
      'TEAM_LEADER Alpha sees full mobile numbers for own + direct Sales A1 only (no unrelated team data)',
      `mobiles=${Array.from(tlMobiles).join(',')}`,
    );

    // 4. SALES A1 sees ONLY own assigned leads (active, closed, completed, formatted/intl) — NEVER peer A2 or cross-team B1!
    const salesRes = await enquiryService.listEnquiries({ limit: 50, excludeCompletedDeals: false }, salesA1Actor);
    const salesMobiles = new Set((salesRes.enquiries || []).map((e: any) => e.mobile));
    check(
      salesRes.enquiries.length === 4 &&
        salesMobiles.has('7838741234') &&
        salesMobiles.has('+1 (415) 555-2671') &&
        salesMobiles.has('+91 98765 43210') &&
        salesMobiles.has('09876543219') &&
        !salesMobiles.has('9811112222') &&
        !salesMobiles.has('9855556666') &&
        Array.from(salesMobiles).every((m) => !String(m).includes('•')),
      'SALES A1 sees full formatted mobile numbers strictly for own assigned leads (no peer or cross-team leakage)',
      `count=${salesRes.enquiries.length}, mobiles=${Array.from(salesMobiles).join(',')}`,
    );

    // 5. SALES querying unassigned pool receives empty list (no unassigned mobile exposure)
    const salesUnassigned = await enquiryService.listEnquiries({ unassigned: true }, salesA1Actor);
    check(
      salesUnassigned.enquiries.length === 0,
      'SALES receives zero unassigned leads and zero unassigned mobile numbers',
    );
  } finally {
    (User as any).find = origUserFind;
    (Enquiry as any).find = origEnqFind;
    (Enquiry as any).countDocuments = origEnqCount;
    (FollowUpTask as any).find = origTaskFind;
    (EnquiryActivity as any).find = origActFind;
    (PropertyMapping as any).find = origPmFind;
    invalidateUserDirectoryCache();
  }

  console.log(`\nLeads Mobile Visibility Test Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Leads mobile visibility test crashed:', err);
  process.exit(1);
});
