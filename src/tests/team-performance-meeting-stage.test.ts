/**
 * Neuways CRM — Team Performance Meeting Scheduled & Current Stage Regression Suite
 *
 * Strictly isolated in-memory mocks — ZERO production DB access, ZERO external calls.
 * Covers all 17 scenarios:
 *  1. Valid outstanding meeting (both explicit MEETING_PLAN and stale FOLLOW_UP)
 *  2. Meeting completed (incl. stale PENDING task created before completedAt)
 *  3. Meeting cancelled (cancelled plan + cancelled task)
 *  4. Meeting followed by rejection (excluded from Meeting Scheduled; Current Stage = REJECTED)
 *  5. Meeting followed by Deal Done
 *  6. Meeting followed by Deal Lost
 *  7. Duplicate meeting activities (never inflate current count; preserved historically)
 *  8. Multiple meeting reschedules (3 active tasks -> counted ONCE)
 *  9. Historical meeting activity without active schedule (excluded from current; kept in milestone)
 * 10. Generic FOLLOW_UP with valid active milestone
 * 11. Current stage after Quick Call Update (stale currentStage: 'FOLLOW_UP')
 * 12. Current stage after Lead Workflow update (including CLOSED without closureType -> REJECTED)
 * 13. Counter === drill-down pagination.total === exact unique enquiry IDs
 * 14. Pagination after stage filtering (filtered total & distinct pages)
 * 15. No matchedActivityCount on current OUTCOME_MEETING_SCHEDULED / OUTCOME_SITE_VISIT_PLANNED
 * 16. Historical activity reporting (milestones, totals, timeline history) preserved intact
 * 17. Role hierarchy & access restrictions preserved (ADMIN, MANAGER, TEAM_LEADER, SALES, MM 403)
 */

import assert from 'node:assert/strict';
import mongoose, { Types } from 'mongoose';
import { User } from '../models/user.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { LeadAssignmentHistory } from '../models/lead-assignment-history.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import {
  teamPerformanceService,
  TeamPerformanceHttpError,
} from '../services/team-performance.service.js';
import { marketingManagerService } from '../services/marketing-manager.service.js';
import { invalidateUserDirectoryCache } from '../utils/user-directory-cache.js';
import type { AuthUser } from '../types/auth.types.js';

const toIdStr = (v: any): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Types.ObjectId) return v.toString();
  if (typeof v === 'object' && v._id) return toIdStr(v._id);
  return String(v);
};

const getNested = (obj: any, path: string): any =>
  path.split('.').reduce((acc, p) => (acc == null ? undefined : acc[p]), obj);

const matchesMongo = (doc: any, filter: any = {}): boolean => {
  if (!filter || typeof filter !== 'object') return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$and' && Array.isArray(cond)) {
      if (!cond.every((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (k === '$nor' && Array.isArray(cond)) {
      if (cond.some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    const val = k.includes('.') ? getNested(doc, k) : doc[k];
    if (cond === null) {
      if (val !== null && val !== undefined) return false;
      continue;
    }
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof Date) && !(cond instanceof RegExp)) {
      if ('$in' in cond && Array.isArray((cond as any).$in)) {
        if (!(cond as any).$in.some((item: any) => toIdStr(val) === toIdStr(item))) return false;
      }
      if ('$nin' in cond && Array.isArray((cond as any).$nin)) {
        if ((cond as any).$nin.some((item: any) => toIdStr(val) === toIdStr(item))) return false;
      }
      if ('$ne' in cond) {
        const ne = (cond as any).$ne;
        if (ne === null) {
          if (val === null || val === undefined) return false;
        } else if (toIdStr(val) === toIdStr(ne)) {
          return false;
        }
      }
      if ('$exists' in cond) {
        const exists = val !== undefined && val !== null;
        if (exists !== Boolean((cond as any).$exists)) return false;
      }
      if ('$type' in cond) {
        const expectedType = (cond as any).$type;
        if (expectedType === 'string' && typeof val !== 'string') return false;
        if (expectedType === 'number' && typeof val !== 'number') return false;
        if (expectedType === 'boolean' && typeof val !== 'boolean') return false;
      }
      if ('$gte' in cond && !(new Date(val) >= new Date((cond as any).$gte))) return false;
      if ('$lte' in cond && !(new Date(val) <= new Date((cond as any).$lte))) return false;
      continue;
    }
    if (toIdStr(val) !== toIdStr(cond)) return false;
  }
  return true;
};

const makeChain = <T,>(rows: T) => {
  let skipCount = 0;
  let limitCount: number | null = null;
  const resolveResult = (): T => {
    if (!Array.isArray(rows)) return rows;
    const end = limitCount !== null ? skipCount + limitCount : undefined;
    return rows.slice(skipCount, end) as unknown as T;
  };
  const chain: any = {
    select: () => chain,
    populate: () => chain,
    sort: () => chain,
    skip: (n: number) => {
      skipCount = Math.max(0, Math.floor(Number(n) || 0));
      return chain;
    },
    limit: (n: number) => {
      const p = Math.floor(Number(n));
      limitCount = Number.isFinite(p) && p > 0 ? p : null;
      return chain;
    },
    lean: async () => resolveResult(),
    exec: async () => resolveResult(),
    then: (res: any, rej: any) => Promise.resolve(resolveResult()).then(res, rej),
  };
  return chain;
};

async function runTests() {
  console.log('=========================================================================');
  console.log('Neuways CRM — Team Performance Meeting Scheduled & Current Stage Tests');
  console.log('=========================================================================\n');

  const prevReady = mongoose.connection.readyState;
  const prevDb = (mongoose.connection as any).db;
  const orig = {
    UserFind: (User as any).find,
    UserFindById: (User as any).findById,
    EnqFind: (Enquiry as any).find,
    EnqCountDocuments: (Enquiry as any).countDocuments,
    TaskFind: (FollowUpTask as any).find,
    ActFind: (EnquiryActivity as any).find,
    HistFind: (LeadAssignmentHistory as any).find,
    PropFind: (PropertyMapping as any).find,
  };

  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.ok(cond, label);
    passed += 1;
    console.log(`[PASS] ${label}`);
  };

  try {
    (mongoose.connection as any).readyState = 1;
    (mongoose.connection as any).db = { mock: true };

    const adminId = new Types.ObjectId();
    const mgrId = new Types.ObjectId();
    const otherMgrId = new Types.ObjectId();
    const tlId = new Types.ObjectId();
    const agentId = new Types.ObjectId();
    const otherAgentId = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: 'Admin', email: 'a@t.local', role: 'ADMIN' };
    const mgrActor: AuthUser = { id: mgrId.toString(), name: 'Manager A', email: 'm@t.local', role: 'MANAGER' };
    const otherMgrActor: AuthUser = { id: otherMgrId.toString(), name: 'Manager B', email: 'm2@t.local', role: 'MANAGER' };
    const tlActor: AuthUser = { id: tlId.toString(), name: 'TL A', email: 'tl@t.local', role: 'TEAM_LEADER' };
    const agentActor: AuthUser = { id: agentId.toString(), name: 'Sales A', email: 's@t.local', role: 'SALES' };
    const mmActor: AuthUser = { id: new Types.ObjectId().toString(), name: 'MM', email: 'mm@t.local', role: 'MARKETING_MANAGER' };

    const users: any[] = [
      { _id: adminId, name: 'Admin', email: 'a@t.local', role: 'ADMIN', isActive: true, managerId: null },
      { _id: mgrId, name: 'Manager A', email: 'm@t.local', role: 'MANAGER', isActive: true, managerId: null },
      { _id: otherMgrId, name: 'Manager B', email: 'm2@t.local', role: 'MANAGER', isActive: true, managerId: null },
      { _id: tlId, name: 'TL A', email: 'tl@t.local', role: 'TEAM_LEADER', isActive: true, managerId: mgrId },
      { _id: agentId, name: 'Sales A', email: 's@t.local', role: 'SALES', isActive: true, managerId: tlId },
      { _id: otherAgentId, name: 'Sales B', email: 's2@t.local', role: 'SALES', isActive: true, managerId: otherMgrId },
    ];

    const now = new Date();
    const earlier = new Date(now.getTime() - 2 * 86400000);
    const completedAt = new Date(now.getTime() - 86400000);
    const tomorrow = new Date(now.getTime() + 86400000);
    const nextWeek = new Date(now.getTime() + 7 * 86400000);

    const mkLead = (name: string, extra: Record<string, any> = {}) => ({
      _id: new Types.ObjectId(),
      name,
      mobile: '9800000001',
      projectName: 'Skyline',
      source: 'Direct',
      status: 'ACTIVE',
      isActive: true,
      isDoNotContact: false,
      currentStage: 'FOLLOW_UP',
      assignedTo: agentId,
      assignedBy: mgrId,
      assignedByName: 'Manager A',
      assignedByRole: 'MANAGER',
      assignmentSource: 'MANAGER',
      assignedAt: now,
      managerId: mgrId,
      teamLeaderId: tlId,
      createdById: mgrId,
      createdAt: earlier,
      updatedAt: now,
      ...extra,
    });

    // 1. Valid outstanding meeting (explicit MEETING_PLAN)
    const mValidExplicit = mkLead('Meeting Valid Explicit', {
      currentStage: 'MEETING_PLAN',
      lastFollowUpOutcome: 'MEETING_SCHEDULED',
      lastFollowUpAt: earlier,
      meetingPlan: { meetingDate: '2026-12-31', meetingTime: '11:00 AM', isCompleted: false, status: 'SCHEDULED' },
    });
    // 2. Valid outstanding meeting (stale FOLLOW_UP stage + active MEETING task with stale task.assignedTo = tlId)
    const mValidStaleStage = mkLead('Meeting Stale Stage', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'MEETING_SCHEDULED',
      lastFollowUpAt: earlier,
    });
    // 3. Meeting rescheduled 3 times (must count as ONE unique lead!)
    const mRescheduled3x = mkLead('Meeting Rescheduled 3x', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'MEETING_SCHEDULED',
      lastFollowUpAt: earlier,
    });
    // 4. Meeting completed (with stale PENDING task created BEFORE completedAt -> excluded from Meeting Scheduled!)
    const mCompleted = mkLead('Meeting Completed', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'MEETING_DONE',
      lastFollowUpAt: completedAt,
      meetingPlan: { isCompleted: true, completedAt, status: 'COMPLETED' },
    });
    // 5. Meeting cancelled (cancelled plan + CANCELLED task -> excluded!)
    const mCancelled = mkLead('Meeting Cancelled', {
      currentStage: 'MEETING_PLAN',
      lastFollowUpOutcome: 'MEETING_SCHEDULED',
      lastFollowUpAt: earlier,
      meetingPlan: { isCompleted: false, isCancelled: true, status: 'CANCELLED' },
    });
    // 6. Meeting followed by rejection (CLOSED, REJECTED, even with stale PENDING task -> excluded!)
    const mRejected = mkLead('Meeting Rejected', {
      status: 'CLOSED',
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'NOT_INTERESTED',
      rejection: { closureType: 'REJECTED', reason: 'Location issue', rejectedAt: now },
    });
    // 7. Meeting followed by Deal Done -> excluded!
    const mDealDone = mkLead('Meeting Deal Done', {
      status: 'CLOSED',
      currentStage: 'DEAL_DONE',
      lastFollowUpOutcome: 'DEAL_DONE',
      dealDone: { isConfirmed: true, confirmedAt: now },
    });
    // 8. Meeting followed by Deal Lost -> excluded!
    const mDealLost = mkLead('Meeting Deal Lost', {
      status: 'CLOSED',
      currentStage: 'MEETING_PLAN',
      lastFollowUpOutcome: 'DEAL_LOST',
      rejection: { closureType: 'DEAL_LOST', reason: 'Pricing issue', rejectedAt: now },
    });
    // 9. Historical meeting activity ONLY (old task COMPLETED, current stage CONNECTED) -> excluded from current!
    const mHistoricalOnly = mkLead('Meeting Historical Only', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'CONNECTED',
      lastFollowUpAt: now,
    });
    // 10. Lead moved to NEGOTIATION with stale pending meeting task -> excluded from Meeting Scheduled!
    const mSupersededByNeg = mkLead('Meeting Superseded Negotiation', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'NEGOTIATION',
      lastFollowUpAt: now,
    });
    // 11. CLOSED lead with NO closureType (legacy) -> must display REJECTED (never FOLLOW_UP)!
    const mClosedLegacyNoType = mkLead('Closed Legacy No ClosureType', {
      status: 'CLOSED',
      currentStage: 'FOLLOW_UP',
      rejection: { reason: 'Budget mismatch', rejectedAt: now },
    });
    // 12. Valid outstanding Site Visit with stale FOLLOW_UP stage
    const svValidStaleStage = mkLead('Site Visit Stale Stage', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'SITE_VISIT_PLANNED',
      lastFollowUpAt: earlier,
    });

    const enquiries: any[] = [
      mValidExplicit,
      mValidStaleStage,
      mRescheduled3x,
      mCompleted,
      mCancelled,
      mRejected,
      mDealDone,
      mDealLost,
      mHistoricalOnly,
      mSupersededByNeg,
      mClosedLegacyNoType,
      svValidStaleStage,
    ];

    const tasks: any[] = [
      { _id: new Types.ObjectId(), enquiryId: mValidExplicit._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: tomorrow, followUpTime: '11:00 AM', createdAt: earlier },
      // Stale task.assignedTo = tlId proves reassigned lead still resolves active meeting task
      { _id: new Types.ObjectId(), enquiryId: mValidStaleStage._id, assignedTo: tlId, purpose: 'MEETING', status: 'PENDING', followUpDate: tomorrow, followUpTime: '02:00 PM', createdAt: earlier },
      // 3 rescheduled/pending meeting tasks on SAME lead -> counts ONCE
      { _id: new Types.ObjectId(), enquiryId: mRescheduled3x._id, assignedTo: agentId, purpose: 'MEETING', status: 'RESCHEDULED', followUpDate: tomorrow, followUpTime: '03:00 PM', createdAt: earlier },
      { _id: new Types.ObjectId(), enquiryId: mRescheduled3x._id, assignedTo: agentId, purpose: 'MEETING', status: 'RESCHEDULED', followUpDate: nextWeek, followUpTime: '04:00 PM', createdAt: earlier },
      { _id: new Types.ObjectId(), enquiryId: mRescheduled3x._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: nextWeek, followUpTime: '05:00 PM', createdAt: earlier },
      // Stale pending meeting task created BEFORE completedAt -> superseded by completion!
      { _id: new Types.ObjectId(), enquiryId: mCompleted._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: earlier, followUpTime: '10:00 AM', createdAt: earlier },
      // Cancelled task
      { _id: new Types.ObjectId(), enquiryId: mCancelled._id, assignedTo: agentId, purpose: 'MEETING', status: 'CANCELLED', followUpDate: tomorrow, followUpTime: '10:00 AM', createdAt: earlier },
      // Stale pending task left behind on REJECTED lead -> must be excluded!
      { _id: new Types.ObjectId(), enquiryId: mRejected._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: tomorrow, followUpTime: '10:00 AM', createdAt: earlier },
      // Historical only: task completed
      { _id: new Types.ObjectId(), enquiryId: mHistoricalOnly._id, assignedTo: agentId, purpose: 'MEETING', status: 'COMPLETED', followUpDate: earlier, followUpTime: '10:00 AM', createdAt: earlier },
      // Stale meeting task superseded by NEGOTIATION
      { _id: new Types.ObjectId(), enquiryId: mSupersededByNeg._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: tomorrow, followUpTime: '10:00 AM', createdAt: earlier },
      // Valid outstanding site visit
      { _id: new Types.ObjectId(), enquiryId: svValidStaleStage._id, assignedTo: agentId, purpose: 'SITE_VISIT', status: 'PENDING', followUpDate: tomorrow, followUpTime: '01:00 PM', createdAt: earlier },
    ];

    // Historical meeting activities across 9 leads (simulating the exact production symptom!)
    // Including duplicate MEETING_PLANNED activities on mValidExplicit!
    const meetingActLeads = [
      mValidExplicit,
      mValidExplicit, // duplicate!
      mValidStaleStage,
      mRescheduled3x,
      mCompleted,
      mCancelled,
      mRejected,
      mDealDone,
      mDealLost,
      mHistoricalOnly,
    ];
    const activities: any[] = meetingActLeads.map((l) => ({
      _id: new Types.ObjectId(),
      enquiryId: l._id,
      performedBy: agentId,
      performedByName: 'Sales A',
      actorRole: 'SALES',
      isSystem: false,
      type: 'MEETING_PLANNED',
      outcome: 'MEETING_SCHEDULED',
      note: 'Scheduled meeting log',
      createdAt: now,
    }));

    let activeEnquiries: any[] = enquiries;
    (User as any).find = (f: any = {}) => makeChain(users.filter((u) => matchesMongo(u, f)));
    (User as any).findById = (id: any) => makeChain(users.find((u) => toIdStr(u._id) === toIdStr(id)) || null);
    (Enquiry as any).find = (f: any = {}) => makeChain(activeEnquiries.filter((e) => matchesMongo(e, f)));
    (Enquiry as any).countDocuments = async (f: any = {}) => activeEnquiries.filter((e) => matchesMongo(e, f)).length;
    (FollowUpTask as any).find = (f: any = {}) => makeChain(tasks.filter((t) => matchesMongo(t, f)));
    (EnquiryActivity as any).find = (f: any = {}) => makeChain(activities.filter((a) => matchesMongo(a, f)));
    (LeadAssignmentHistory as any).find = () => makeChain([]);
    (PropertyMapping as any).find = () => makeChain([]);

    invalidateUserDirectoryCache();

    const expectedMeetingIds = [
      mValidExplicit._id.toString(),
      mValidStaleStage._id.toString(),
      mRescheduled3x._id.toString(),
    ].sort();

    // 1. Details counters
    const details = await teamPerformanceService.getEmployeePerformanceDetails(
      adminActor,
      agentId.toString(),
      { period: 'month' },
    );
    const fu = details.personal.followUpAndActivity;
    const st = details.personal.stageBreakdown.currentStages;
    const hm = details.personal.stageBreakdown.historicalMilestones;

    check(
      fu.meetingScheduled === 3 && st.meetingPlan === 4,
      `01. Current Meeting Scheduled outstanding=3, Meeting Planned stage=4 incl. cancelled (got fu=${fu.meetingScheduled}, stage=${st.meetingPlan})`,
    );
    check(
      fu.siteVisitPlanned === 1 && st.siteVisitPlan === 1,
      `02. Current Site Visit Planned count is 1 unique valid lead (got fu=${fu.siteVisitPlanned}, stage=${st.siteVisitPlan})`,
    );
    check(
      st.meetingDone === 1 &&
        st.negotiation === 1 &&
        st.dealDone === 1 &&
        st.dealLost === 1 &&
        st.notInterested === 1 &&
        st.rejected === 3,
      `03. Mutually exclusive current stages count Rejected parent=3 (NOT_INTERESTED=1, DEAL_LOST=1, legacy=1) without double-counting (got ${JSON.stringify(st)})`,
    );
    check(
      hm.meetingScheduled === 9 && fu.totalFollowUpActivities === 10,
      `04. Historical meeting milestone (9 unique) and total follow-up activities (10 incl. duplicate) remain preserved`,
    );

    // 2. OUTCOME_MEETING_SCHEDULED drill-down reconciles identically with counter & has NO matchedActivityCount
    const drillMeeting = await teamPerformanceService.getEmployeeDrilldown(
      adminActor,
      agentId.toString(),
      { period: 'month', metricType: 'OUTCOME_MEETING_SCHEDULED', page: 1, limit: 10 },
    );
    check(
      drillMeeting.pagination.total === 3 &&
        drillMeeting.leads.length === 3 &&
        JSON.stringify(drillMeeting.leads.map((l) => l.leadId).sort()) === JSON.stringify(expectedMeetingIds),
      '05. OUTCOME_MEETING_SCHEDULED drill-down returns exact 3 unique valid meeting enquiry IDs',
    );
    check(
      drillMeeting.leads.every((l) => l.currentStage === 'MEETING_PLAN' && l.matchedActivityCount === undefined),
      '06. Current Meeting Scheduled rows display MEETING_PLAN (not FOLLOW_UP) and omit "matching activity" badge',
    );

    // 3. STAGE_MEETING_PLAN & OUTCOME_SITE_VISIT_PLANNED reconcile identically
    const drillStageMeeting = await teamPerformanceService.getEmployeeDrilldown(
      adminActor,
      agentId.toString(),
      { period: 'month', metricType: 'STAGE_MEETING_PLAN', page: 1, limit: 10 },
    );
    const drillSv = await teamPerformanceService.getEmployeeDrilldown(
      adminActor,
      agentId.toString(),
      { period: 'month', metricType: 'OUTCOME_SITE_VISIT_PLANNED', page: 1, limit: 10 },
    );
    check(
      drillStageMeeting.pagination.total === 4 &&
        expectedMeetingIds.every((id) => drillStageMeeting.leads.some((l) => l.leadId === id)) &&
        drillStageMeeting.leads.some((l) => l.leadId === mCancelled._id.toString()) &&
        drillSv.pagination.total === 1 &&
        drillSv.leads[0].leadId === svValidStaleStage._id.toString() &&
        drillSv.leads[0].currentStage === 'SITE_VISIT_PLAN',
      '07. STAGE_MEETING_PLAN includes cancelled (4 per Rule E) while OUTCOME_SITE_VISIT_PLANNED reconciles identically (1)',
    );

    // 4. Historical milestone drill-down preserves all 9 leads with ACCURATE resolved currentStage!
    const drillMilestone = await teamPerformanceService.getEmployeeDrilldown(
      adminActor,
      agentId.toString(),
      { period: 'month', metricType: 'MILESTONE_MEETING_SCHEDULED', page: 1, limit: 20 },
    );
    const stageByLead = new Map(drillMilestone.leads.map((l) => [l.leadId, l.currentStage]));
    check(
      drillMilestone.pagination.total === 9 &&
        stageByLead.get(mValidStaleStage._id.toString()) === 'MEETING_PLAN' &&
        stageByLead.get(mCancelled._id.toString()) === 'MEETING_PLAN' &&
        stageByLead.get(mCompleted._id.toString()) === 'MEETING_DONE' &&
        stageByLead.get(mRejected._id.toString()) === 'NOT_INTERESTED' &&
        stageByLead.get(mDealDone._id.toString()) === 'DEAL_DONE' &&
        stageByLead.get(mDealLost._id.toString()) === 'DEAL_LOST' &&
        stageByLead.get(mHistoricalOnly._id.toString()) === 'CONNECTED',
      '08. Historical milestone drill-down preserves all 9 leads while resolving exact currentStage (specific rejection reason + Rule E)',
    );

    // 5. Pagination AFTER stage filtering
    const page1 = await teamPerformanceService.getEmployeeDrilldown(
      adminActor,
      agentId.toString(),
      { period: 'month', metricType: 'OUTCOME_MEETING_SCHEDULED', stage: 'MEETING_PLAN', page: 1, limit: 2 },
    );
    const page2 = await teamPerformanceService.getEmployeeDrilldown(
      adminActor,
      agentId.toString(),
      { period: 'month', metricType: 'OUTCOME_MEETING_SCHEDULED', stage: 'MEETING_PLAN', page: 2, limit: 2 },
    );
    check(
      page1.pagination.total === 3 &&
        page1.pagination.totalPages === 2 &&
        page1.leads.length === 2 &&
        page2.leads.length === 1 &&
        !page1.leads.some((l) => l.leadId === page2.leads[0].leadId),
      '09. Stage filtering and deduplication execute BEFORE pagination (total=3, p1=2, p2=1 distinct)',
    );

    // 6. Legacy CLOSED without closureType resolves to REJECTED; stage=REJECTED matches all 3 rejected leads
    const drillClosed = await teamPerformanceService.getEmployeeDrilldown(
      adminActor,
      agentId.toString(),
      { period: 'month', metricType: 'CLOSED_LEADS', stage: 'REJECTED', page: 1, limit: 10 },
    );
    check(
      drillClosed.pagination.total === 3 &&
        drillClosed.leads.some((l) => l.leadId === mClosedLegacyNoType._id.toString()) &&
        drillClosed.leads.some((l) => l.leadId === mRejected._id.toString()) &&
        drillClosed.leads.some((l) => l.leadId === mDealLost._id.toString()) &&
        drillClosed.leads.every((l) => l.isRejected === true && l.parentCategory === 'REJECTED'),
      '10. stage=REJECTED matches all 3 rejected leads (legacy REJECTED, NOT_INTERESTED, DEAL_LOST)',
    );

    // 7. History timeline preserved
    const hist = await teamPerformanceService.getEmployeeHistory(
      adminActor,
      agentId.toString(),
      { period: 'month', type: 'ACTIVITY', page: 1, limit: 25 },
    );
    check(hist.pagination.total === 10, `11. Section G activity history preserves all 10 records (got ${hist.pagination.total})`);

    // 8. Role hierarchy & RBAC preserved
    const mgrView = await teamPerformanceService.getEmployeePerformanceDetails(mgrActor, agentId.toString(), { period: 'month' });
    const tlView = await teamPerformanceService.getEmployeePerformanceDetails(tlActor, agentId.toString(), { period: 'month' });
    const selfView = await teamPerformanceService.getEmployeePerformanceDetails(agentActor, agentId.toString(), { period: 'month' });
    check(
      mgrView.personal.followUpAndActivity.meetingScheduled === 3 &&
        tlView.personal.followUpAndActivity.meetingScheduled === 3 &&
        selfView.personal.followUpAndActivity.meetingScheduled === 3,
      '12. MANAGER, TEAM_LEADER, and SALES self view all return identical reconciled count (3)',
    );

    let crossMgrDenied = false;
    try {
      await teamPerformanceService.getEmployeePerformanceDetails(otherMgrActor, agentId.toString(), { period: 'month' });
    } catch (err) {
      crossMgrDenied = err instanceof TeamPerformanceHttpError && err.statusCode === 403;
    }
    let mmDenied = false;
    try {
      await teamPerformanceService.getTeamPerformanceList(mmActor, { period: 'month' });
    } catch (err) {
      mmDenied = err instanceof TeamPerformanceHttpError && err.statusCode === 403;
    }
    check(crossMgrDenied && mmDenied, '13. Cross-hierarchy Manager and MARKETING_MANAGER remain denied (403)');

    // =========================================================================
    // Sub-suite B: Exact 9-Lead Production Fixture + Reminder Call + MM Sync
    // =========================================================================
    // Simulates the exact reported production scenario:
    // 9 leads with historical MEETING_SCHEDULED activities:
    //  - 2 genuinely outstanding meetings (1 explicit + 1 reminder NO_ANSWER with active MEETING task)
    //  - 2 rejected (1 explicit REJECTED + 1 legacy CLOSED without closureType)
    //  - 1 completed (stale PENDING task created before completedAt)
    //  - 1 cancelled (cancelled plan + CANCELLED task)
    //  - 1 superseded by CALL_BACK_REQUESTED (old meeting task CANCELLED)
    //  - 1 superseded by NO_ANSWER retry (old meeting task CANCELLED, new CALL task PENDING)
    //  - 1 Deal Done
    const fixRefNow = new Date('2026-12-28T10:00:00.000Z'); // 28 Dec 2026, 03:30 PM IST
    const fixEarlier = new Date('2026-12-26T10:00:00.000Z');
    const fixCompletedAt = new Date('2026-12-27T10:00:00.000Z');
    const fixFuture = new Date('2026-12-29T06:00:00.000Z'); // 29 Dec 2026, 11:30 AM IST

    const mkNineLead = (name: string, extra: Record<string, any> = {}) =>
      mkLead(name, {
        leadOrigin: 'MANUAL',
        createdAt: fixEarlier,
        updatedAt: fixRefNow,
        assignedAt: fixEarlier,
        ...extra,
      });

    const fValid1 = mkNineLead('9L Valid Meeting', {
      currentStage: 'MEETING_PLAN',
      lastFollowUpOutcome: 'MEETING_SCHEDULED',
      lastFollowUpAt: fixEarlier,
      meetingPlan: { meetingDate: '2026-12-29', meetingTime: '11:30 AM', isCompleted: false, status: 'SCHEDULED' },
    });
    const fValid2Reminder = mkNineLead('9L Valid Meeting After Reminder No Answer', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'NO_ANSWER',
      lastFollowUpAt: fixRefNow,
      meetingPlan: { meetingDate: '2026-12-29', meetingTime: '02:00 PM', isCompleted: false, status: 'SCHEDULED' },
    });
    const fRejected1 = mkNineLead('9L Rejected Explicit', {
      status: 'CLOSED',
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'NOT_INTERESTED',
      lastFollowUpAt: fixRefNow,
      rejection: { closureType: 'REJECTED', reason: 'Budget issue', rejectedAt: fixRefNow },
    });
    const fRejected2 = mkNineLead('9L Rejected Legacy Closed', {
      status: 'CLOSED',
      currentStage: 'FOLLOW_UP',
      lastFollowUpAt: fixRefNow,
      rejection: { reason: 'No response', rejectedAt: fixRefNow },
    });
    const fCompleted = mkNineLead('9L Meeting Completed', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'MEETING_DONE',
      lastFollowUpAt: fixCompletedAt,
      meetingPlan: { isCompleted: true, completedAt: fixCompletedAt, status: 'COMPLETED' },
    });
    const fCancelled = mkNineLead('9L Meeting Cancelled', {
      currentStage: 'MEETING_PLAN',
      lastFollowUpOutcome: 'MEETING_SCHEDULED',
      lastFollowUpAt: fixEarlier,
      meetingPlan: { isCompleted: false, isCancelled: true, status: 'CANCELLED' },
    });
    const fCallbackReplaced = mkNineLead('9L Superseded By Callback', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'CALL_BACK_REQUESTED',
      lastFollowUpAt: fixRefNow,
    });
    const fNoAnswerRetry = mkNineLead('9L Superseded By No Answer Retry', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'NO_ANSWER',
      lastFollowUpAt: fixRefNow,
    });
    const fDealDone = mkNineLead('9L Deal Done', {
      status: 'CLOSED',
      currentStage: 'DEAL_DONE',
      lastFollowUpOutcome: 'DEAL_DONE',
      lastFollowUpAt: fixRefNow,
      dealDone: { isConfirmed: true, confirmedAt: fixRefNow },
    });

    const nineLeads: any[] = [
      fValid1,
      fValid2Reminder,
      fRejected1,
      fRejected2,
      fCompleted,
      fCancelled,
      fCallbackReplaced,
      fNoAnswerRetry,
      fDealDone,
    ];

    const nineTasks: any[] = [
      { _id: new Types.ObjectId(), enquiryId: fValid1._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: fixFuture, followUpTime: '11:30 AM', createdAt: fixEarlier },
      // Valid active MEETING task still exists despite reminder call NO_ANSWER
      { _id: new Types.ObjectId(), enquiryId: fValid2Reminder._id, assignedTo: tlId, purpose: 'MEETING', status: 'PENDING', followUpDate: fixFuture, followUpTime: '02:00 PM', createdAt: fixEarlier },
      // Stale task on rejected lead
      { _id: new Types.ObjectId(), enquiryId: fRejected1._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: fixFuture, followUpTime: '03:00 PM', createdAt: fixEarlier },
      // Stale task created before completion
      { _id: new Types.ObjectId(), enquiryId: fCompleted._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: fixEarlier, followUpTime: '10:00 AM', createdAt: fixEarlier },
      // Cancelled task
      { _id: new Types.ObjectId(), enquiryId: fCancelled._id, assignedTo: agentId, purpose: 'MEETING', status: 'CANCELLED', followUpDate: fixFuture, followUpTime: '10:00 AM', createdAt: fixEarlier },
      // Superseded by callback: old meeting cancelled + callback CALL active
      { _id: new Types.ObjectId(), enquiryId: fCallbackReplaced._id, assignedTo: agentId, purpose: 'MEETING', status: 'CANCELLED', followUpDate: fixEarlier, followUpTime: '10:00 AM', createdAt: fixEarlier },
      { _id: new Types.ObjectId(), enquiryId: fCallbackReplaced._id, assignedTo: agentId, purpose: 'CALL', status: 'PENDING', followUpDate: fixFuture, followUpTime: '04:00 PM', createdAt: fixRefNow },
      // Superseded by No Answer retry: old meeting cancelled + retry CALL active
      { _id: new Types.ObjectId(), enquiryId: fNoAnswerRetry._id, assignedTo: agentId, purpose: 'MEETING', status: 'CANCELLED', followUpDate: fixEarlier, followUpTime: '10:00 AM', createdAt: fixEarlier },
      { _id: new Types.ObjectId(), enquiryId: fNoAnswerRetry._id, assignedTo: agentId, purpose: 'CALL', status: 'PENDING', followUpDate: fixFuture, followUpTime: '05:00 PM', createdAt: fixRefNow },
    ];

    const nineActivities: any[] = nineLeads.map((l) => ({
      _id: new Types.ObjectId(),
      enquiryId: l._id,
      performedBy: agentId,
      performedByName: 'Sales A',
      actorRole: 'SALES',
      isSystem: false,
      type: 'MEETING_PLANNED',
      outcome: 'MEETING_SCHEDULED',
      note: 'Historical meeting scheduled',
      createdAt: fixEarlier,
    }));

    activeEnquiries = nineLeads;
    (FollowUpTask as any).find = (f: any = {}) => makeChain(nineTasks.filter((t) => matchesMongo(t, f)));
    (EnquiryActivity as any).find = (f: any = {}) => makeChain(nineActivities.filter((a) => matchesMongo(a, f)));

    const ninePeriod = { period: 'custom', startDate: '2026-12-25', endDate: '2026-12-30' } as const;
    const expectedTwoIds = [fValid1._id.toString(), fValid2Reminder._id.toString()].sort();

    const nineDetails = await teamPerformanceService.getEmployeePerformanceDetails(
      adminActor,
      agentId.toString(),
      ninePeriod,
    );
    const nineDrillCurrent = await teamPerformanceService.getEmployeeDrilldown(
      adminActor,
      agentId.toString(),
      { ...ninePeriod, metricType: 'OUTCOME_MEETING_SCHEDULED', page: 1, limit: 20 },
    );
    check(
      nineDetails.personal.followUpAndActivity.meetingScheduled === 2 &&
        nineDetails.personal.stageBreakdown.currentStages.meetingPlan === 3 &&
        nineDetails.personal.stageBreakdown.historicalMilestones.meetingScheduled === 9 &&
        nineDrillCurrent.pagination.total === 2 &&
        JSON.stringify(nineDrillCurrent.leads.map((l) => l.leadId).sort()) === JSON.stringify(expectedTwoIds) &&
        nineDrillCurrent.leads.every((l) => l.currentStage === 'MEETING_PLAN' && l.matchedActivityCount === undefined),
      '14. 9-lead fixture: Current Meeting Scheduled outstanding = 2, Meeting Planned stage = 3 (incl. cancelled), historical = 9',
    );

    const nineDrillMilestone = await teamPerformanceService.getEmployeeDrilldown(
      adminActor,
      agentId.toString(),
      { ...ninePeriod, metricType: 'MILESTONE_MEETING_SCHEDULED', page: 1, limit: 20 },
    );
    const nineTpStage = new Map(nineDrillMilestone.leads.map((l) => [l.leadId, l.currentStage]));
    check(
      nineDrillMilestone.pagination.total === 9 &&
        nineTpStage.get(fValid1._id.toString()) === 'MEETING_PLAN' &&
        nineTpStage.get(fValid2Reminder._id.toString()) === 'MEETING_PLAN' &&
        nineTpStage.get(fCancelled._id.toString()) === 'MEETING_PLAN' &&
        nineTpStage.get(fRejected1._id.toString()) === 'NOT_INTERESTED' &&
        nineTpStage.get(fRejected2._id.toString()) === 'REJECTED' &&
        nineTpStage.get(fCompleted._id.toString()) === 'MEETING_DONE' &&
        nineTpStage.get(fCallbackReplaced._id.toString()) === 'CONNECTED' &&
        nineTpStage.get(fNoAnswerRetry._id.toString()) === 'CONNECTED' &&
        nineTpStage.get(fDealDone._id.toString()) === 'DEAL_DONE',
      '15. 9-lead fixture: Rule A/D/E resolve exact stages (NOT_INTERESTED, legacy REJECTED, cancelled MEETING_PLAN, callback/no-answer -> CONNECTED)',
    );

    // Marketing Manager: Team Performance Matrix live current stages vs historical outcomes
    const mmMatrix = await marketingManagerService.getTeamPerformanceMatrix(mmActor, {
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmAgentRow = mmMatrix.rows.find((r) => r.employeeId === agentId.toString());
    const mmDashSummary = await marketingManagerService.getDashboardSummary(mmActor, {
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    check(
      Boolean(mmAgentRow) &&
        mmAgentRow!.currentStages.meetingScheduled === 2 &&
        mmAgentRow!.currentStages.meetingPlan === 3 &&
        mmMatrix.grandTotal.currentStages.meetingScheduled === 2 &&
        mmDashSummary.currentMeetingScheduled === 2 &&
        mmAgentRow!.outcomes.MEETING_SCHEDULED === 9 &&
        mmAgentRow!.currentStages.rejected === 2 &&
        mmAgentRow!.currentStages.notInterested === 1 &&
        mmAgentRow!.currentStages.meetingDone === 1 &&
        mmAgentRow!.currentStages.connected === 2 &&
        mmAgentRow!.currentStages.dealDone === 1,
      '16. Marketing Manager live meetingScheduled=2, meetingPlan=3 (Rule E), rejected=2 (notInterested=1), connected=2 (Rule A), historical=9',
    );

    // Marketing Manager CURRENT_MEETING_SCHEDULED drill-down (employee, TEAM_TOTAL & ALL)
    const mmCurrentMeetingDrill = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'CURRENT_MEETING_SCHEDULED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
      page: 1,
      limit: 25,
    });
    const mmCurrentMeetingOrg = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: 'ALL',
      metric: 'CURRENT_MEETING_SCHEDULED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
      page: 1,
      limit: 25,
    });
    const mmCurrentMeetingTeam = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: `${tlId.toString()}::TEAM_TOTAL`,
      metric: 'CURRENT_MEETING_SCHEDULED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
      page: 1,
      limit: 25,
    });
    const mmCurIds = mmCurrentMeetingDrill.rows.map((r) => r.id);
    const mmCurUniqueIds = new Set(mmCurIds);
    const rejectedInCurrent = mmCurrentMeetingDrill.rows.filter(
      (r) => r.currentStage === 'REJECTED' || r.currentStage === 'NOT_INTERESTED' || r.leadStatus === 'CLOSED',
    ).length;
    check(
      mmCurrentMeetingDrill.total === 2 &&
        mmCurrentMeetingDrill.isOutcomeDrilldown === false &&
        mmCurrentMeetingOrg.total === 2 &&
        mmCurrentMeetingTeam.total === 2 &&
        mmCurUniqueIds.size === mmCurIds.length &&
        rejectedInCurrent === 0 &&
        JSON.stringify([...mmCurIds].sort()) === JSON.stringify(expectedTwoIds) &&
        mmCurrentMeetingDrill.rows.every(
          (r) => r.currentStage === 'MEETING_PLAN' && r.mobile === '**********' && r.email === '****',
        ),
      '17. MM CURRENT_MEETING_SCHEDULED drill-down (employee, team, org) = 2 exact unique IDs, 0 rejected/closed, 0 duplicates, masked PII',
    );

    // Equivalent MM CURRENT_REJECTED, CURRENT_NOT_INTERESTED, CURRENT_CONNECTED, CURRENT_MEETING_PLAN drill-downs
    const mmCurRejected = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'CURRENT_REJECTED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmCurNotInt = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'CURRENT_NOT_INTERESTED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmCurConnected = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'CURRENT_CONNECTED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmCurMeetingPlan = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'CURRENT_MEETING_PLAN',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmCurRejectedIds = mmCurRejected.rows.map((r) => r.id).sort();
    const expectedRejectedIds = [fRejected1._id.toString(), fRejected2._id.toString()].sort();
    check(
      mmCurRejected.total === 2 &&
        JSON.stringify(mmCurRejectedIds) === JSON.stringify(expectedRejectedIds) &&
        mmCurRejected.rows.every((r) => r.isRejected === true) &&
        mmCurNotInt.total === 1 &&
        mmCurNotInt.rows[0].id === fRejected1._id.toString() &&
        mmCurNotInt.rows[0].currentStage === 'NOT_INTERESTED' &&
        mmCurConnected.total === 2 &&
        mmCurConnected.rows.some((r) => r.id === fCallbackReplaced._id.toString() && r.lastFollowUpOutcome === 'CALL_BACK_REQUESTED') &&
        mmCurConnected.rows.some((r) => r.id === fNoAnswerRetry._id.toString() && r.lastFollowUpOutcome === 'NO_ANSWER') &&
        mmCurMeetingPlan.total === 3,
      '18. MM CURRENT_REJECTED (2), CURRENT_NOT_INTERESTED (1), CURRENT_CONNECTED (2, Rule A), and CURRENT_MEETING_PLAN (3, Rule E) reconcile 1:1',
    );

    // Historical Marketing Manager Stage Drilldown: preserved separately (9) with resolved live currentStage!
    const mmStageDrill = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'MEETING_SCHEDULED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
      page: 1,
      limit: 25,
    });
    const mmStageById = new Map(mmStageDrill.rows.map((r) => [r.id, r.currentStage]));
    check(
      mmStageDrill.total === 9 &&
        mmStageDrill.isOutcomeDrilldown === true &&
        mmStageDrill.rows.every((r) => r.mobile === '**********' && r.email === '****') &&
        mmStageById.get(fValid1._id.toString()) === 'MEETING_PLAN' &&
        mmStageById.get(fValid2Reminder._id.toString()) === 'MEETING_PLAN' &&
        mmStageById.get(fCancelled._id.toString()) === 'MEETING_PLAN' &&
        mmStageById.get(fRejected1._id.toString()) === 'NOT_INTERESTED' &&
        mmStageById.get(fRejected2._id.toString()) === 'REJECTED' &&
        mmStageById.get(fCompleted._id.toString()) === 'MEETING_DONE' &&
        mmStageById.get(fCallbackReplaced._id.toString()) === 'CONNECTED' &&
        mmStageById.get(fNoAnswerRetry._id.toString()) === 'CONNECTED' &&
        mmStageById.get(fDealDone._id.toString()) === 'DEAL_DONE',
      '19. MM historical MEETING_SCHEDULED drill-down stays 9 (isOutcomeDrilldown=true), masks PII, and resolves exact live stages',
    );

    // Equivalent MM CURRENT_SITE_VISIT_PLANNED counter & drill-down verification (Sub-suite A fixture)
    const svOnlyLead = mkNineLead('SV Live Valid', {
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'SITE_VISIT_PLANNED',
      lastFollowUpAt: fixEarlier,
    });
    const svRejectedLead = mkNineLead('SV Rejected', {
      status: 'CLOSED',
      currentStage: 'SITE_VISIT_PLAN',
      lastFollowUpOutcome: 'SITE_VISIT_PLANNED',
      rejection: { closureType: 'REJECTED', reason: 'Cancelled', rejectedAt: fixRefNow },
    });
    activeEnquiries = [svOnlyLead, svRejectedLead];
    (FollowUpTask as any).find = (f: any = {}) =>
      makeChain([
        { _id: new Types.ObjectId(), enquiryId: svOnlyLead._id, assignedTo: agentId, purpose: 'SITE_VISIT', status: 'PENDING', followUpDate: fixFuture, followUpTime: '11:00 AM', createdAt: fixEarlier },
        { _id: new Types.ObjectId(), enquiryId: svRejectedLead._id, assignedTo: agentId, purpose: 'SITE_VISIT', status: 'PENDING', followUpDate: fixFuture, followUpTime: '12:00 PM', createdAt: fixEarlier },
      ].filter((t) => matchesMongo(t, f)));
    (EnquiryActivity as any).find = () => makeChain([]);
    const mmSvMatrix = await marketingManagerService.getTeamPerformanceMatrix(mmActor, {
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmSvDrill = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'CURRENT_SITE_VISIT_PLANNED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    check(
      mmSvMatrix.grandTotal.currentStages.siteVisitPlanned === 1 &&
        mmSvDrill.total === 1 &&
        mmSvDrill.isOutcomeDrilldown === false &&
        mmSvDrill.rows[0].id === svOnlyLead._id.toString() &&
        mmSvDrill.rows[0].currentStage === 'SITE_VISIT_PLAN',
      '20. MM CURRENT_SITE_VISIT_PLANNED counter=1 and drill-down=1 exact valid ID (rejected excluded)',
    );

    // Restore 9-lead fixture for Workload Details check
    activeEnquiries = nineLeads;
    (FollowUpTask as any).find = (f: any = {}) => makeChain(nineTasks.filter((t) => matchesMongo(t, f)));
    (EnquiryActivity as any).find = (f: any = {}) => makeChain(nineActivities.filter((a) => matchesMongo(a, f)));

    // Marketing Manager Workload Details (FUTURE): verifies live currentStage & currentStageLabel!
    const mmWorkloadFuture = await marketingManagerService.getDashboardWorkloadDetails(mmActor, {
      employeeId: agentId.toString(),
      type: 'FUTURE',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
      referenceNow: fixRefNow,
      page: 1,
      limit: 25,
    });
    const mmWlById = new Map(mmWorkloadFuture.rows.map((r) => [r.id, r]));
    check(
      mmWlById.get(fValid1._id.toString())?.currentStage === 'MEETING_PLAN' &&
        mmWlById.get(fValid1._id.toString())?.currentStageLabel === 'Meeting Planned' &&
        mmWlById.get(fValid2Reminder._id.toString())?.currentStage === 'MEETING_PLAN' &&
        mmWlById.get(fCallbackReplaced._id.toString())?.currentStage === 'CONNECTED' &&
        mmWlById.get(fNoAnswerRetry._id.toString())?.currentStage === 'CONNECTED',
      '21. Marketing Manager workload details resolve live currentStage & label (Meeting Planned / Connected & Discussed)',
    );

    // =========================================================================
    // Sub-suite C: Independent NOT_INTERESTED -> REJECTED, Stale Cancelled Task,
    //              Generic CALL Task, Overdue Valid Meeting & All 5 Roles Parity
    // =========================================================================
    const niActiveLead = mkNineLead('NI Active Lead With Stale Meeting Task', {
      status: 'ACTIVE',
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'NOT_INTERESTED',
      lastFollowUpAt: fixRefNow,
    });
    const niClosedLead = mkNineLead('NI Closed Lead', {
      status: 'CLOSED',
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'NOT_INTERESTED',
      lastFollowUpAt: fixRefNow,
      rejection: { reason: 'Not interested', rejectedAt: fixRefNow },
    });
    const callOnlyLead = mkNineLead('Generic Pending Call Only Lead', {
      status: 'ACTIVE',
      currentStage: 'FOLLOW_UP',
      lastFollowUpOutcome: 'CONNECTED',
      lastFollowUpAt: fixEarlier,
    });
    const cancelledStaleLead = mkNineLead('Cancelled Meeting With Stale Pending Task', {
      status: 'ACTIVE',
      currentStage: 'MEETING_PLAN',
      lastFollowUpOutcome: 'MEETING_SCHEDULED',
      lastFollowUpAt: fixEarlier,
      meetingPlan: { isCompleted: false, isCancelled: true, cancelledAt: fixRefNow, status: 'CANCELLED' },
    });
    const overdueValidMeeting = mkNineLead('Overdue Genuine Meeting', {
      status: 'ACTIVE',
      currentStage: 'MEETING_PLAN',
      lastFollowUpOutcome: 'MEETING_SCHEDULED',
      lastFollowUpAt: fixEarlier,
      meetingPlan: { meetingDate: '2026-12-27', meetingTime: '11:00 AM', isCompleted: false, status: 'SCHEDULED' },
    });
    const futureValidMeeting = mkNineLead('Future Genuine Meeting', {
      status: 'ACTIVE',
      currentStage: 'MEETING_PLAN',
      lastFollowUpOutcome: 'MEETING_SCHEDULED',
      lastFollowUpAt: fixEarlier,
      meetingPlan: { meetingDate: '2026-12-29', meetingTime: '11:00 AM', isCompleted: false, status: 'SCHEDULED' },
    });

    const subCLeads: any[] = [
      niActiveLead,
      niClosedLead,
      callOnlyLead,
      cancelledStaleLead,
      overdueValidMeeting,
      futureValidMeeting,
    ];
    const subCTasks: any[] = [
      // Stale MEETING task on ACTIVE NOT_INTERESTED lead -> must be excluded from meetings & active workload!
      { _id: new Types.ObjectId(), enquiryId: niActiveLead._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: fixFuture, followUpTime: '10:00 AM', createdAt: fixEarlier },
      // Generic PENDING CALL task -> must NEVER qualify as a meeting!
      { _id: new Types.ObjectId(), enquiryId: callOnlyLead._id, assignedTo: agentId, purpose: 'CALL', status: 'PENDING', followUpDate: fixFuture, followUpTime: '11:00 AM', createdAt: fixEarlier },
      // Stale PENDING MEETING task created BEFORE cancelledAt -> superseded by cancellation!
      { _id: new Types.ObjectId(), enquiryId: cancelledStaleLead._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: fixFuture, followUpTime: '12:00 PM', createdAt: fixEarlier },
      // Overdue genuine outstanding meeting -> INCLUDED!
      { _id: new Types.ObjectId(), enquiryId: overdueValidMeeting._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: new Date('2026-12-27T05:30:00.000Z'), followUpTime: '11:00 AM', createdAt: fixEarlier },
      // Future genuine outstanding meeting -> INCLUDED!
      { _id: new Types.ObjectId(), enquiryId: futureValidMeeting._id, assignedTo: agentId, purpose: 'MEETING', status: 'PENDING', followUpDate: fixFuture, followUpTime: '11:00 AM', createdAt: fixEarlier },
    ];
    const subCActivities: any[] = [
      {
        _id: new Types.ObjectId(),
        enquiryId: niActiveLead._id,
        performedBy: agentId,
        performedByName: 'Sales A',
        actorRole: 'SALES',
        isSystem: false,
        type: 'CALL_ATTEMPT',
        outcome: 'NOT_INTERESTED',
        note: 'Customer not interested',
        createdAt: fixRefNow,
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: niClosedLead._id,
        performedBy: agentId,
        performedByName: 'Sales A',
        actorRole: 'SALES',
        isSystem: false,
        type: 'CALL_ATTEMPT',
        outcome: 'NOT_INTERESTED',
        note: 'Closed not interested',
        createdAt: fixRefNow,
      },
    ];

    activeEnquiries = subCLeads;
    (FollowUpTask as any).find = (f: any = {}) => makeChain(subCTasks.filter((t) => matchesMongo(t, f)));
    (EnquiryActivity as any).find = (f: any = {}) => makeChain(subCActivities.filter((a) => matchesMongo(a, f)));

    const expectedSubCMeetings = [overdueValidMeeting._id.toString(), futureValidMeeting._id.toString()].sort();
    const expectedSubCRejected = [niActiveLead._id.toString(), niClosedLead._id.toString()].sort();

    // Verify ADMIN, MANAGER, TEAM_LEADER, SALES
    for (const [roleName, actor] of [
      ['ADMIN', adminActor],
      ['MANAGER', mgrActor],
      ['TEAM_LEADER', tlActor],
      ['SALES', agentActor],
    ] as const) {
      const det = await teamPerformanceService.getEmployeePerformanceDetails(actor, agentId.toString(), ninePeriod);
      const meetDrill = await teamPerformanceService.getEmployeeDrilldown(actor, agentId.toString(), {
        ...ninePeriod,
        metricType: 'OUTCOME_MEETING_SCHEDULED',
      });
      const rejDrill = await teamPerformanceService.getEmployeeDrilldown(actor, agentId.toString(), {
        ...ninePeriod,
        metricType: 'STAGE_REJECTED',
      });
      check(
        det.personal.followUpAndActivity.meetingScheduled === 2 &&
          det.personal.stageBreakdown.currentStages.meetingPlan === 3 &&
          det.personal.stageBreakdown.currentStages.rejected === 2 &&
          det.personal.stageBreakdown.currentStages.notInterested === 2 &&
          det.personal.followUpAndActivity.notInterested === 2 &&
          meetDrill.pagination.total === 2 &&
          JSON.stringify(meetDrill.leads.map((l) => l.leadId).sort()) === JSON.stringify(expectedSubCMeetings) &&
          rejDrill.pagination.total === 2 &&
          JSON.stringify(rejDrill.leads.map((l) => l.leadId).sort()) === JSON.stringify(expectedSubCRejected) &&
          rejDrill.leads.every((l) => l.currentStage === 'NOT_INTERESTED' && l.isRejected === true && l.parentCategory === 'REJECTED'),
        `22-${roleName}. NOT_INTERESTED rolls into REJECTED parent (2) with visible reason=NOT_INTERESTED, meetings outstanding=2 (stage=3 incl. cancelled)`,
      );
    }

    // Verify MARKETING_MANAGER + active workload exclusion
    const mmSubCMatrix = await marketingManagerService.getTeamPerformanceMatrix(mmActor, {
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmSubCRow = mmSubCMatrix.rows.find((r) => r.employeeId === agentId.toString())!;
    const mmSubCMeet = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'CURRENT_MEETING_SCHEDULED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmSubCRej = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'CURRENT_REJECTED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmSubCRejAlias = await marketingManagerService.getStageDrilldown(mmActor, {
      employeeId: agentId.toString(),
      metric: 'CURRENT_NOT_INTERESTED',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
    });
    const mmSubCFuture = await marketingManagerService.getDashboardWorkloadDetails(mmActor, {
      employeeId: agentId.toString(),
      type: 'FUTURE',
      period: 'custom',
      startDate: '2026-12-25',
      endDate: '2026-12-30',
      referenceNow: fixRefNow,
    });
    check(
      mmSubCRow.currentStages.meetingScheduled === 2 &&
        mmSubCRow.currentStages.meetingPlan === 3 &&
        mmSubCRow.currentStages.rejected === 2 &&
        mmSubCRow.currentStages.notInterested === 2 &&
        mmSubCRow.outcomes.NOT_INTERESTED === 2 &&
        mmSubCMeet.total === 2 &&
        JSON.stringify(mmSubCMeet.rows.map((r) => r.id).sort()) === JSON.stringify(expectedSubCMeetings) &&
        mmSubCRej.total === 2 &&
        mmSubCRejAlias.total === 2 &&
        JSON.stringify(mmSubCRej.rows.map((r) => r.id).sort()) === JSON.stringify(expectedSubCRejected) &&
        mmSubCRejAlias.rows.every((r) => r.currentStage === 'NOT_INTERESTED' && r.isRejected === true) &&
        !mmSubCFuture.rows.some((r) => r.id === niActiveLead._id.toString() || r.id === niClosedLead._id.toString()),
      '23. MARKETING_MANAGER: NOT_INTERESTED inside REJECTED parent (2), excluded from workload, CURRENT_MEETING_SCHEDULED=2, historical NOT_INTERESTED=2 preserved',
    );

    console.log(`\n=========================================================================`);
    console.log(`Meeting Scheduled & Current Stage Suite: ${passed} Passed, 0 Failed`);
    console.log(`=========================================================================\n`);
  } finally {
    (mongoose.connection as any).readyState = prevReady;
    (mongoose.connection as any).db = prevDb;
    (User as any).find = orig.UserFind;
    (User as any).findById = orig.UserFindById;
    (Enquiry as any).find = orig.EnqFind;
    (Enquiry as any).countDocuments = orig.EnqCountDocuments;
    (FollowUpTask as any).find = orig.TaskFind;
    (EnquiryActivity as any).find = orig.ActFind;
    (LeadAssignmentHistory as any).find = orig.HistFind;
    (PropertyMapping as any).find = orig.PropFind;
    invalidateUserDirectoryCache();
  }
}

runTests().catch((err) => {
  console.error('[team-performance-meeting-stage] FAILED:', err);
  process.exit(1);
});
