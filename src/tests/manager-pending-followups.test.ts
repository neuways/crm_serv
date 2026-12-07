import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/index.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { AuthUser } from '../types/auth.types.js';
import {
  MANAGER_PENDING_STAGE_DEFINITIONS,
  resolveManagerPendingSixStage
} from '../utils/followUpSchedule.js';

let passed = 0;
function check(cond: boolean, label: string) {
  if (!cond) throw new Error(`Assertion failed: ${label}`);
  passed++;
  console.log(`[PASS] ${label}`);
}

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Manager Pending Follow-ups Overdue & 6-Stage Agent Tests');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnvTz = process.env.CRM_TIMEZONE;
  const origEnquiryFind = (Enquiry as any).find;
  const origTaskFind = (FollowUpTask as any).find;
  const origActivityFind = (EnquiryActivity as any).find;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origDncFindOne = (DoNotContact as any).findOne;

  try {
    process.env.CRM_TIMEZONE = 'Asia/Kolkata';

    // Pure 6-stage classifier checks
    check(
      MANAGER_PENDING_STAGE_DEFINITIONS.length === 6,
      'Supports all 6 required stages (Connected, Details Shared, Meeting Planned, Meeting Done, Site Visit Planned, Site Visit Done)'
    );
    check(
      resolveManagerPendingSixStage({
        taskPurpose: 'CALL',
        latestRelevantOutcome: 'DETAILS_SHARED',
        lastFollowUpOutcome: 'NO_ANSWER',
        canonicalLeadStage: 'FOLLOW_UP'
      }).stageKey === 'DETAILS_SHARED',
      'Uses latest relevant interaction outcome (Details Shared) even after later NO_ANSWER and regardless of broad Lead Stage'
    );
    check(
      resolveManagerPendingSixStage({
        taskPurpose: 'CALL',
        latestRelevantOutcome: 'MEETING_DONE',
        lastFollowUpOutcome: 'CALL_BACK_REQUESTED',
        canonicalLeadStage: 'MEETING_PLAN'
      }).stageKey === 'MEETING_DONE',
      'Distinguishes Meeting Done cleanly from Meeting Planned'
    );
    check(
      resolveManagerPendingSixStage({
        taskPurpose: 'CALL',
        latestRelevantOutcome: 'SITE_VISIT_COMPLETED',
        lastFollowUpOutcome: 'CONNECTED',
        canonicalLeadStage: 'SITE_VISIT_PLAN'
      }).stageKey === 'SITE_VISIT_COMPLETED',
      'Distinguishes Site Visit Done cleanly from Site Visit Planned'
    );

    (mongoose.connection as any).readyState = 1;

    const mgrAlphaId = new Types.ObjectId();
    const mgrBetaId = new Types.ObjectId();
    const rahulId = new Types.ObjectId();
    const vikashId = new Types.ObjectId();
    const otherAgentId = new Types.ObjectId();

    const mgrAlphaActor: AuthUser = { id: mgrAlphaId.toString(), name: 'Manager Alpha', email: 'alpha@mgr.local', role: 'MANAGER' };
    const rahulActor: AuthUser = { id: rahulId.toString(), name: 'Rahul Sharma', email: 'rahul@sales.local', role: 'SALES' };

    const users = [
      { _id: mgrAlphaId, id: mgrAlphaId.toString(), name: 'Manager Alpha', role: 'MANAGER', isActive: true },
      { _id: mgrBetaId, id: mgrBetaId.toString(), name: 'Manager Beta', role: 'MANAGER', isActive: true },
      { _id: rahulId, id: rahulId.toString(), name: 'Rahul Sharma', role: 'SALES', managerId: mgrAlphaId, isActive: true },
      { _id: vikashId, id: vikashId.toString(), name: 'Vikash Sharma', role: 'SALES', managerId: mgrAlphaId, isActive: true },
      { _id: otherAgentId, id: otherAgentId.toString(), name: 'Other Team Agent', role: 'SALES', managerId: mgrBetaId, isActive: true }
    ];

    // Evaluate at 5 Dec 2026 12:00 PM IST (= 06:30 UTC)
    const refNow = new Date('2026-12-05T06:30:00.000Z');

    const enqConnectedOldestId = new Types.ObjectId();
    const enqDetailsId = new Types.ObjectId();
    const enqMeetPlannedId = new Types.ObjectId();
    const enqMeetDoneId = new Types.ObjectId();
    const enqVisitPlannedId = new Types.ObjectId();
    const enqVisitDoneId = new Types.ObjectId();
    const enqCompletedExcludedId = new Types.ObjectId();
    const enqFutureExcludedId = new Types.ObjectId();
    const enqCancelledVisitExcludedId = new Types.ObjectId();
    const enqClosedExcludedId = new Types.ObjectId();
    const enqOtherTeamExcludedId = new Types.ObjectId();

    const enquiries: any[] = [
      { _id: enqConnectedOldestId, name: 'Cust 1 Connected', mobile: '+919000000001', projectName: 'Alpha Residency', assignedTo: rahulId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CONNECTED' },
      { _id: enqDetailsId, name: 'Cust 2 Details', mobile: '+919000000002', projectName: 'Beta Enclave', assignedTo: rahulId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'NO_ANSWER' },
      { _id: enqMeetPlannedId, name: 'Cust 3 Meet Planned', mobile: '+919000000003', projectName: 'Gamma Heights', assignedTo: vikashId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'MEETING_PLAN', lastFollowUpOutcome: 'MEETING_SCHEDULED' },
      { _id: enqMeetDoneId, name: 'Cust 4 Meet Done', mobile: '+919000000004', projectName: 'Delta Plaza', assignedTo: rahulId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'MEETING_PLAN', lastFollowUpOutcome: 'MEETING_DONE' },
      { _id: enqVisitPlannedId, name: 'Cust 5 Visit Planned', mobile: '+919000000005', projectName: 'Omega Villas', assignedTo: vikashId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'SITE_VISIT_PLAN', lastFollowUpOutcome: 'SITE_VISIT_PLANNED' },
      { _id: enqVisitDoneId, name: 'Cust 6 Visit Done', mobile: '+919000000006', projectName: 'Sigma Park', assignedTo: vikashId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'SITE_VISIT_PLAN', lastFollowUpOutcome: 'SITE_VISIT_COMPLETED' },
      { _id: enqCompletedExcludedId, name: 'Cust 7 Completed', mobile: '+919000000007', projectName: 'Alpha', assignedTo: rahulId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CONNECTED' },
      { _id: enqFutureExcludedId, name: 'Cust 8 Future', mobile: '+919000000008', projectName: 'Alpha', assignedTo: rahulId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CONNECTED' },
      { _id: enqCancelledVisitExcludedId, name: 'Cust 9 Cancelled', mobile: '+919000000009', projectName: 'Alpha', assignedTo: rahulId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'SITE_VISIT_PLAN', siteVisitPlan: { isCancelled: true, isCompleted: false, siteVisitDate: '2026-12-03', siteVisitTime: '10:00 AM' } },
      { _id: enqClosedExcludedId, name: 'Cust 10 Closed', mobile: '+919000000010', projectName: 'Alpha', assignedTo: rahulId, managerId: mgrAlphaId, status: 'CLOSED', isActive: false, currentStage: 'FOLLOW_UP' },
      { _id: enqOtherTeamExcludedId, name: 'Cust 11 Other Team', mobile: '+919000000011', projectName: 'Beta', assignedTo: otherAgentId, managerId: mgrBetaId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CONNECTED' }
    ];

    const tasks: any[] = [
      // Missed Dec 1 10:00 AM (oldest!) + duplicate task Dec 3 for same enquiry -> dedupes to oldest Dec 1
      { _id: new Types.ObjectId(), enquiryId: enqConnectedOldestId, assignedTo: rahulId, purpose: 'CALL', followUpDate: new Date('2026-12-01'), followUpTime: '10:00 AM', status: 'PENDING', notes: 'Initial missed task' },
      { _id: new Types.ObjectId(), enquiryId: enqConnectedOldestId, assignedTo: rahulId, purpose: 'CALL', followUpDate: new Date('2026-12-03'), followUpTime: '11:00 AM', status: 'PENDING', notes: 'Duplicate task' },
      // Missed Dec 4 10:00 AM (Prompt exact example: 4 Dec 10:00 AM evaluated on 5 Dec!)
      { _id: new Types.ObjectId(), enquiryId: enqDetailsId, assignedTo: rahulId, purpose: 'CALL', followUpDate: new Date('2026-12-04'), followUpTime: '10:00 AM', status: 'PENDING', notes: 'Details sent follow-up' },
      // Same-day earlier missed time: 5 Dec 09:30 AM (< 12:00 PM IST -> overdue!)
      { _id: new Types.ObjectId(), enquiryId: enqMeetPlannedId, assignedTo: vikashId, purpose: 'MEETING', followUpDate: new Date('2026-12-05'), followUpTime: '09:30 AM', status: 'PENDING', notes: 'Morning meeting missed' },
      // Dec 2 03:00 PM
      { _id: new Types.ObjectId(), enquiryId: enqMeetDoneId, assignedTo: rahulId, purpose: 'CALL', followUpDate: new Date('2026-12-02'), followUpTime: '03:00 PM', status: 'IN_PROGRESS', notes: 'Post meeting follow-up' },
      // Dec 3 11:00 AM
      { _id: new Types.ObjectId(), enquiryId: enqVisitPlannedId, assignedTo: vikashId, purpose: 'SITE_VISIT', followUpDate: new Date('2026-12-03'), followUpTime: '11:00 AM', status: 'RESCHEDULED', notes: 'Site visit pending' },
      // Dec 4 04:00 PM
      { _id: new Types.ObjectId(), enquiryId: enqVisitDoneId, assignedTo: vikashId, purpose: 'CALL', followUpDate: new Date('2026-12-04'), followUpTime: '04:00 PM', status: 'PENDING', notes: 'Post visit check-in' },
      // Excluded: Completed follow-up
      { _id: new Types.ObjectId(), enquiryId: enqCompletedExcludedId, assignedTo: rahulId, purpose: 'CALL', followUpDate: new Date('2026-12-01'), followUpTime: '10:00 AM', status: 'COMPLETED', outcome: 'CONNECTED' },
      // Excluded: Future scheduled follow-up (6 Dec) + today later (5 Dec 04:00 PM)
      { _id: new Types.ObjectId(), enquiryId: enqFutureExcludedId, assignedTo: rahulId, purpose: 'CALL', followUpDate: new Date('2026-12-06'), followUpTime: '10:00 AM', status: 'PENDING' },
      // Excluded: Cancelled site visit task
      { _id: new Types.ObjectId(), enquiryId: enqCancelledVisitExcludedId, assignedTo: rahulId, purpose: 'SITE_VISIT', followUpDate: new Date('2026-12-03'), followUpTime: '10:00 AM', status: 'PENDING' },
      // Excluded: Other team overdue task
      { _id: new Types.ObjectId(), enquiryId: enqOtherTeamExcludedId, assignedTo: otherAgentId, purpose: 'CALL', followUpDate: new Date('2026-12-01'), followUpTime: '09:00 AM', status: 'PENDING' }
    ];

    const activities: any[] = [
      // Cust 2 had DETAILS_SHARED first, then NO_ANSWER later -> still classifies under DETAILS_SHARED!
      { enquiryId: enqDetailsId, outcome: 'DETAILS_SHARED', type: 'CALL_ATTEMPT', note: 'Shared floor plan brochure', createdAt: new Date('2026-12-03T06:00:00Z') },
      { enquiryId: enqDetailsId, outcome: 'NO_ANSWER', type: 'CALL_ATTEMPT', note: 'No answer today', createdAt: new Date('2026-12-04T09:00:00Z') }
    ];

    (User as any).find = (filter: any = {}) => {
      const matched = users.filter((u) => {
        if (filter.role && u.role !== filter.role) return false;
        if (filter.isActive !== undefined && u.isActive !== filter.isActive) return false;
        if (filter.managerId && u.managerId?.toString() !== filter.managerId.toString()) return false;
        if (filter._id?.$in && !filter._id.$in.some((id: any) => id.toString() === u._id.toString())) return false;
        return true;
      });
      const chain: any = {
        select: () => chain,
        lean: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn)
      };
      return chain;
    };
    (User as any).findById = (id: any) => {
      const u = users.find((x) => x._id.toString() === id?.toString()) || null;
      const chain: any = { select: () => chain, lean: async () => u, then: (fn: any) => Promise.resolve(u).then(fn) };
      return chain;
    };
    (DoNotContact as any).findOne = () => ({ lean: async () => null, then: (fn: any) => Promise.resolve(null).then(fn) });
    (Enquiry as any).find = (filter: any = {}) => {
      const matched = enquiries.filter((e) => {
        if (filter.status && e.status !== filter.status) return false;
        if (filter.isActive?.$ne === false && e.isActive === false) return false;
        if (filter.assignedTo?.$in) {
          const allowed = filter.assignedTo.$in.map((x: any) => x.toString());
          if (!allowed.includes(e.assignedTo?.toString())) return false;
        }
        return true;
      });
      const chain: any = { select: () => chain, lean: async () => matched, then: (fn: any) => Promise.resolve(matched).then(fn) };
      return chain;
    };
    (FollowUpTask as any).find = (filter: any = {}) => {
      const matched = tasks.filter((t) => {
        if (filter.status && typeof filter.status === 'string' && t.status !== filter.status) return false;
        if (filter.status?.$in && !filter.status.$in.includes(t.status)) return false;
        if (filter.enquiryId?.$in) {
          const ids = filter.enquiryId.$in.map((x: any) => x.toString());
          if (!ids.includes(t.enquiryId?.toString())) return false;
        }
        return true;
      });
      const chain: any = { sort: () => chain, select: () => chain, lean: async () => matched, then: (fn: any) => Promise.resolve(matched).then(fn) };
      return chain;
    };
    (EnquiryActivity as any).find = (filter: any = {}) => {
      const ids = filter.enquiryId?.$in ? filter.enquiryId.$in.map((x: any) => x.toString()) : null;
      const matched = activities.filter((a) => !ids || ids.includes(a.enquiryId?.toString()));
      const chain: any = { sort: () => chain, select: () => chain, lean: async () => matched, then: (fn: any) => Promise.resolve(matched).then(fn) };
      return chain;
    };

    const service = new EnquiryService();

    // Test RBAC: Sales Agent blocked with 403
    const salesDenied = await service.getManagerPendingFollowUps(rahulActor, { referenceNow: refNow });
    check(salesDenied.success === false && salesDenied.statusCode === 403, '9b. Sales role receives 403 Forbidden');

    // Manager query across all overdue team records
    const res = await service.getManagerPendingFollowUps(mgrAlphaActor, { referenceNow: refNow });
    check(res.success === true && Boolean(res.data), 'Manager Pending Follow-ups query succeeds');

    const data = res.data!;
    check(data.totalOverdueCount === 6 && data.items.length === 6, '1,4,5,9,10. Returns exact 6 overdue deduplicated team leads excluding completed, future, cancelled, closed & other teams');

    // Oldest missed follow-up first ordering: Dec 1 -> Dec 2 -> Dec 3 -> Dec 4 10am -> Dec 4 4pm -> Dec 5 9:30am
    check(
      data.items[0].enquiryId === enqConnectedOldestId.toString() &&
        data.items[0].scheduledDate === '2026-12-01' &&
        data.items[0].assignedAgentName === 'Rahul Sharma' &&
        data.items[1].enquiryId === enqMeetDoneId.toString() &&
        data.items[3].enquiryId === enqDetailsId.toString() &&
        data.items[3].scheduledDate === '2026-12-04' &&
        data.items[3].scheduledTime === '10:00 AM' &&
        data.items[5].enquiryId === enqMeetPlannedId.toString(),
      '2,3. Sorts oldest missed follow-up first with accurate overdue schedule & assigned Sales Agent name'
    );

    // All 6 interaction categories represented cleanly
    const stageCounts = Object.fromEntries(data.stages.map((s) => [s.stageKey, s.totalPending]));
    check(
      stageCounts.CONNECTED === 1 &&
        stageCounts.DETAILS_SHARED === 1 &&
        stageCounts.MEETING_SCHEDULED === 1 &&
        stageCounts.MEETING_DONE === 1 &&
        stageCounts.SITE_VISIT_PLANNED === 1 &&
        stageCounts.SITE_VISIT_COMPLETED === 1,
      '6,7. All 6 interaction stages accurately counted from database records'
    );

    // Clicking a specific (stageKey, agentId) cell returns exact matching filtered leads
    const filteredDetailsRahul = await service.getManagerPendingFollowUps(mgrAlphaActor, {
      stageKey: 'DETAILS_SHARED',
      agentId: rahulId.toString(),
      referenceNow: refNow
    });
    check(
      filteredDetailsRahul.success === true &&
        filteredDetailsRahul.data!.items.length === 1 &&
        filteredDetailsRahul.data!.items[0].enquiryId === enqDetailsId.toString() &&
        filteredDetailsRahul.data!.pagination.total === 1,
      '8. Filtering by (DETAILS_SHARED, Rahul Sharma) returns exact matching overdue lead'
    );

    // Pagination check
    const pagedRes = await service.getManagerPendingFollowUps(mgrAlphaActor, { page: 2, limit: 2, referenceNow: refNow });
    check(
      pagedRes.success === true &&
        pagedRes.data!.items.length === 2 &&
        pagedRes.data!.pagination.total === 6 &&
        pagedRes.data!.pagination.totalPages === 3,
      'Efficient server pagination preserves total and slice consistency'
    );

    console.log(`\nManager Pending Follow-ups Tests Passed: ${passed} Passed, 0 Failed`);
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    if (origEnvTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = origEnvTz;
    (Enquiry as any).find = origEnquiryFind;
    (FollowUpTask as any).find = origTaskFind;
    (EnquiryActivity as any).find = origActivityFind;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (DoNotContact as any).findOne = origDncFindOne;
  }
}

runTests().catch((err) => {
  console.error('Manager Pending Follow-ups test failed:', err);
  process.exit(1);
});
