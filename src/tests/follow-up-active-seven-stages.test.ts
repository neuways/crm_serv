/**
 * Neuways CRM — Authoritative 7 Current Stage Follow-up Breakdown Regression Suite
 *
 * Verifies Pending, Today's, and Future Follow-up breakdowns + Dashboard KPIs:
 * 1. Exact 7 Current Stages only (Connected & Discussed, Details Shared, Meeting Planned,
 *    Meeting Done, Site Visit Planned, Site Visit Done, Negotiation).
 * 2. Untouched New Leads (with or without auto-generated initial tasks) are excluded from
 *    Pending, Today's, and Future breakdowns and KPIs, reported in excludedUntouchedNewLeadsCount.
 * 3. First NO_ANSWER / SWITCHED_OFF / CALL_BACK_REQUESTED resolves to Connected & Discussed.
 * 4. Advanced Current Stages are NEVER downgraded by subsequent unsuccessful call attempts.
 * 5. Multiple overdue tasks for one lead collapse to 1 unique enquiry ID.
 * 6. Reassigned leads attribute to current assignedTo.
 * 7. Completed, cancelled, closed, rejected, DNC, and Deal Done leads are excluded.
 * 8. Full count reconciliation: KPI === Breakdown Total === Sum(7 Cards) === Employee Sum === Drill-down.
 * 9. Separate Current Stage & Latest Interaction labels on every returned item.
 * 10. Role & hierarchy scoping (ADMIN, MANAGER, SALES, MARKETING_MANAGER denied 403).
 */

import assert from 'node:assert/strict';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { AuthUser } from '../types/auth.types.js';
import {
  FOLLOW_UP_ACTIVE_CURRENT_STAGE_DEFINITIONS,
  resolveActiveFollowUpCurrentStage,
} from '../utils/followUpSchedule.js';

let passed = 0;
let failed = 0;

async function runCase(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  FAIL: ${name}\n    ${err?.stack || err}`);
  }
}

function getNested(obj: any, key: string): any {
  return key.split('.').reduce((acc, part) => (acc != null ? acc[part] : undefined), obj);
}

function matchesSimple(doc: any, filter: any = {}): boolean {
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesSimple(doc, sub))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesSimple(doc, sub))) return false;
      continue;
    }
    if (k === '$nor' && Array.isArray(cond)) {
      if (cond.some((sub) => matchesSimple(doc, sub))) return false;
      continue;
    }
    const rawVal = k.includes('.') ? getNested(doc, k) : doc[k];
    if (cond === null) {
      if (rawVal !== undefined && rawVal !== null) return false;
      continue;
    }
    if (
      cond &&
      typeof cond === 'object' &&
      !(cond instanceof Types.ObjectId) &&
      !(cond instanceof Date) &&
      !(cond instanceof RegExp)
    ) {
      if ('$in' in cond) {
        const s = rawVal?.toString?.() ?? rawVal;
        if (!(cond as any).$in.some((v: any) => (v?.toString?.() ?? v) === s)) return false;
      }
      if ('$nin' in cond) {
        const s = rawVal?.toString?.() ?? rawVal;
        if ((cond as any).$nin.some((v: any) => (v?.toString?.() ?? v) === s)) return false;
      }
      if ('$ne' in cond) {
        const s = rawVal?.toString?.() ?? rawVal;
        const cmp = (cond as any).$ne?.toString?.() ?? (cond as any).$ne;
        if (s === cmp) return false;
      }
      if ('$exists' in cond) {
        if ((rawVal !== undefined && rawVal !== null) !== Boolean((cond as any).$exists)) return false;
      }
      if ('$lte' in cond) {
        if (!rawVal || new Date(rawVal).getTime() > new Date((cond as any).$lte).getTime()) return false;
      }
      if ('$gte' in cond) {
        if (!rawVal || new Date(rawVal).getTime() < new Date((cond as any).$gte).getTime()) return false;
      }
      continue;
    }
    const s = rawVal?.toString?.() ?? rawVal;
    const cmp = (cond as any)?.toString?.() ?? cond;
    if (s !== cmp) return false;
  }
  return true;
}

function makeChain(rows: any[]) {
  const q: any = {
    select: () => q,
    populate: () => q,
    sort: () => q,
    limit: () => q,
    skip: () => q,
    lean: async () => rows,
    exec: async () => rows,
    then: (res: any, rej: any) => Promise.resolve(rows).then(res, rej),
  };
  return q;
}

function toIstDate(dateStr: string): Date {
  return new Date(`${dateStr}T00:00:00+05:30`);
}

async function main() {
  console.log('\n=== Authoritative 7 Current Stage Follow-up Breakdown Suite ===\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnvTz = process.env.CRM_TIMEZONE;
  const orig = {
    EnqFind: (Enquiry as any).find,
    EnqCount: (Enquiry as any).countDocuments,
    EnqAgg: (Enquiry as any).aggregate,
    TaskFind: (FollowUpTask as any).find,
    ActFind: (EnquiryActivity as any).find,
    UserFind: (User as any).find,
    UserFindById: (User as any).findById,
  };

  try {
    process.env.CRM_TIMEZONE = 'Asia/Kolkata';
    (mongoose.connection as any).readyState = 1;

    // Fixed reference time: 2026-12-31 12:00 IST
    const refNow = new Date('2026-12-31T12:00:00+05:30');
    const overdueDate = toIstDate('2026-12-29'); // 2 days overdue
    const todayDate = toIstDate('2026-12-31');   // Later today at 18:00 IST
    const futureDate = toIstDate('2027-01-03');  // 3 days ahead

    const adminId = new Types.ObjectId();
    const mgrAId = new Types.ObjectId();
    const mgrBId = new Types.ObjectId();
    const agentAId = new Types.ObjectId();
    const agentBId = new Types.ObjectId();
    const mmId = new Types.ObjectId();

    const admin: AuthUser = { id: adminId.toString(), name: 'Admin', email: 'admin@t.local', role: 'ADMIN' };
    const mgrA: AuthUser = { id: mgrAId.toString(), name: 'Mgr A', email: 'mgra@t.local', role: 'MANAGER' };
    const agentA: AuthUser = { id: agentAId.toString(), name: 'Agent A', email: 'agenta@t.local', role: 'SALES' };
    const mm: AuthUser = { id: mmId.toString(), name: 'MM User', email: 'mm@t.local', role: 'MARKETING_MANAGER' };

    const users = [
      { _id: adminId, name: 'Admin', role: 'ADMIN', isActive: true },
      { _id: mgrAId, name: 'Mgr A', role: 'MANAGER', isActive: true },
      { _id: mgrBId, name: 'Mgr B', role: 'MANAGER', isActive: true },
      { _id: agentAId, name: 'Agent A', role: 'SALES', managerId: mgrAId, isActive: true },
      { _id: agentBId, name: 'Agent B', role: 'SALES', managerId: mgrBId, isActive: true },
      { _id: mmId, name: 'MM User', role: 'MARKETING_MANAGER', isActive: true },
    ];

    // Enquiries fixture (covering all 7 stages + untouched New Leads + excluded closed/won/DNC)
    const mkId = () => new Types.ObjectId();
    const ids = {
      untouchedNoTask: mkId(),
      untouchedInitialOverdue: mkId(),
      untouchedInitialToday: mkId(),
      untouchedInitialFuture: mkId(),
      firstNoAnswer: mkId(),
      firstSwitchedOff: mkId(),
      firstCallback: mkId(),
      detailsNoAnswer: mkId(),
      meetingPlanCallback: mkId(),
      meetingDoneSwitchedOff: mkId(),
      siteVisitPlanNoAnswer: mkId(),
      siteVisitDoneCallback: mkId(),
      negotiationNoAnswer: mkId(),
      multiOverdueDup: mkId(),
      reassignedLead: mkId(),
      closedRejected: mkId(),
      dealDoneWon: mkId(),
      dncLead: mkId(),
      todayMeetingPlanned: mkId(),
      futureNegotiation: mkId(),
    };

    const enquiries: any[] = [
      // Untouched New Leads (MUST be excluded from Pending, Today's & Future!)
      { _id: ids.untouchedNoTask, name: 'Untouched No Task', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', assignedTo: agentAId, managerId: mgrAId, createdAt: overdueDate },
      { _id: ids.untouchedInitialOverdue, name: 'Untouched Init Overdue', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', assignedTo: agentAId, managerId: mgrAId, createdAt: overdueDate },
      { _id: ids.untouchedInitialToday, name: 'Untouched Init Today', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', assignedTo: agentAId, managerId: mgrAId, createdAt: todayDate },
      { _id: ids.untouchedInitialFuture, name: 'Untouched Init Future', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', assignedTo: agentAId, managerId: mgrAId, createdAt: todayDate },

      // Initial unsuccessful interactions -> MUST resolve to Connected & Discussed
      { _id: ids.firstNoAnswer, name: 'First No Answer', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'NO_ANSWER', lastFollowUpAt: overdueDate, assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.firstSwitchedOff, name: 'First Switched Off', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'SWITCHED_OFF', lastFollowUpAt: overdueDate, assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.firstCallback, name: 'First Callback', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CALL_BACK_REQUESTED', lastFollowUpAt: overdueDate, assignedTo: agentAId, managerId: mgrAId },

      // Advanced stages with unsuccessful calls -> MUST preserve Current Stage
      { _id: ids.detailsNoAnswer, name: 'Details + No Answer', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'NO_ANSWER', lastFollowUpAt: overdueDate, journeyMilestones: [{ key: 'DETAILS_SHARED' }], assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.meetingPlanCallback, name: 'Meeting Plan + Callback', status: 'ACTIVE', isActive: true, currentStage: 'MEETING_PLAN', lastFollowUpOutcome: 'CALL_BACK_REQUESTED', lastFollowUpAt: overdueDate, meetingPlan: { meetingDate: '2026-12-29', meetingTime: '11:00 AM', status: 'SCHEDULED' }, journeyMilestones: [{ key: 'MEETING_SCHEDULED' }], assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.meetingDoneSwitchedOff, name: 'Meeting Done + Switched Off', status: 'ACTIVE', isActive: true, currentStage: 'MEETING_PLAN', lastFollowUpOutcome: 'SWITCHED_OFF', lastFollowUpAt: overdueDate, meetingPlan: { isCompleted: true, status: 'COMPLETED' }, journeyMilestones: [{ key: 'MEETING_DONE' }], assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.siteVisitPlanNoAnswer, name: 'SV Plan + No Answer', status: 'ACTIVE', isActive: true, currentStage: 'SITE_VISIT_PLAN', lastFollowUpOutcome: 'NO_ANSWER', lastFollowUpAt: overdueDate, siteVisitPlan: { siteVisitDate: '2026-12-29', siteVisitTime: '11:00 AM', status: 'SCHEDULED' }, journeyMilestones: [{ key: 'SITE_VISIT_PLANNED' }], assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.siteVisitDoneCallback, name: 'SV Done + Callback', status: 'ACTIVE', isActive: true, currentStage: 'SITE_VISIT_PLAN', lastFollowUpOutcome: 'CALL_BACK_REQUESTED', lastFollowUpAt: overdueDate, siteVisitPlan: { isCompleted: true, status: 'COMPLETED' }, journeyMilestones: [{ key: 'SITE_VISIT_COMPLETED' }], assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.negotiationNoAnswer, name: 'Negotiation + No Answer', status: 'ACTIVE', isActive: true, currentStage: 'SITE_VISIT_PLAN', lastFollowUpOutcome: 'NO_ANSWER', lastFollowUpAt: overdueDate, negotiation: { quotedPrice: 9500000, updatedAt: overdueDate }, journeyMilestones: [{ key: 'NEGOTIATION' }], assignedTo: agentAId, managerId: mgrAId },

      // Multiple overdue tasks for one lead -> MUST count once
      { _id: ids.multiOverdueDup, name: 'Multi Overdue Lead', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CONNECTED', lastFollowUpAt: overdueDate, assignedTo: agentAId, managerId: mgrAId },

      // Reassigned from agentB -> agentA (task still references agentB, enquiry is agentA)
      { _id: ids.reassignedLead, name: 'Reassigned Lead', status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'DETAILS_SHARED', lastFollowUpAt: overdueDate, journeyMilestones: [{ key: 'DETAILS_SHARED' }], assignedTo: agentAId, managerId: mgrAId },

      // Excluded terminal records
      { _id: ids.closedRejected, name: 'Closed Rejected', status: 'CLOSED', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'NOT_INTERESTED', rejection: { reason: 'Not Interested', closureType: 'REJECTED' }, assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.dealDoneWon, name: 'Deal Done Won', status: 'ACTIVE', isActive: true, currentStage: 'DEAL_DONE', dealDone: { isConfirmed: true }, lastFollowUpOutcome: 'DEAL_DONE', assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.dncLead, name: 'DNC Lead', status: 'ACTIVE', isActive: true, isDoNotContact: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CONNECTED', assignedTo: agentAId, managerId: mgrAId },

      // Today & Future active eligible leads
      { _id: ids.todayMeetingPlanned, name: 'Today Meeting Lead', status: 'ACTIVE', isActive: true, currentStage: 'MEETING_PLAN', lastFollowUpOutcome: 'NO_ANSWER', lastFollowUpAt: overdueDate, meetingPlan: { meetingDate: '2026-12-31', meetingTime: '18:00', status: 'SCHEDULED' }, journeyMilestones: [{ key: 'MEETING_SCHEDULED' }], assignedTo: agentAId, managerId: mgrAId },
      { _id: ids.futureNegotiation, name: 'Future Negotiation Lead', status: 'ACTIVE', isActive: true, currentStage: 'SITE_VISIT_PLAN', lastFollowUpOutcome: 'CALL_BACK_REQUESTED', lastFollowUpAt: overdueDate, negotiation: { quotedPrice: 8000000, updatedAt: overdueDate }, journeyMilestones: [{ key: 'NEGOTIATION' }], assignedTo: agentBId, managerId: mgrBId },
    ];

    const tasks: any[] = [
      // Untouched auto-generated initial tasks (schema default outcome: 'CONNECTED', status: 'PENDING', isInitialTask: true)
      { _id: mkId(), enquiryId: ids.untouchedInitialOverdue, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '10:00 AM', status: 'PENDING', outcome: 'CONNECTED', isInitialTask: true, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.untouchedInitialToday, assignedTo: agentAId, purpose: 'CALL', followUpDate: todayDate, followUpTime: '18:00', status: 'PENDING', outcome: 'CONNECTED', isInitialTask: true, createdAt: todayDate },
      { _id: mkId(), enquiryId: ids.untouchedInitialFuture, assignedTo: agentAId, purpose: 'CALL', followUpDate: futureDate, followUpTime: '11:00 AM', status: 'PENDING', outcome: 'CONNECTED', isInitialTask: true, createdAt: todayDate },

      // Eligible overdue leads (1 task each)
      { _id: mkId(), enquiryId: ids.firstNoAnswer, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '10:00 AM', status: 'PENDING', outcome: 'NO_ANSWER', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.firstSwitchedOff, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '10:30 AM', status: 'PENDING', outcome: 'SWITCHED_OFF', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.firstCallback, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '11:00 AM', status: 'PENDING', outcome: 'CALL_BACK_REQUESTED', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.detailsNoAnswer, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '11:15 AM', status: 'PENDING', outcome: 'NO_ANSWER', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.meetingPlanCallback, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '11:30 AM', status: 'PENDING', outcome: 'CALL_BACK_REQUESTED', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.meetingDoneSwitchedOff, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '11:45 AM', status: 'PENDING', outcome: 'SWITCHED_OFF', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.siteVisitPlanNoAnswer, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '12:00 PM', status: 'PENDING', outcome: 'NO_ANSWER', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.siteVisitDoneCallback, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '12:15 PM', status: 'PENDING', outcome: 'CALL_BACK_REQUESTED', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.negotiationNoAnswer, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '12:30 PM', status: 'PENDING', outcome: 'NO_ANSWER', isInitialTask: false, createdAt: overdueDate },

      // Duplicate overdue tasks + completed/cancelled tasks on multiOverdueDup
      { _id: mkId(), enquiryId: ids.multiOverdueDup, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '09:00 AM', status: 'PENDING', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.multiOverdueDup, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '13:00', status: 'RESCHEDULED', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.multiOverdueDup, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '08:00 AM', status: 'COMPLETED', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.multiOverdueDup, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '08:30 AM', status: 'CANCELLED', isInitialTask: false, createdAt: overdueDate },

      // Reassigned lead: task still points to agentB, enquiry is owned by agentA
      { _id: mkId(), enquiryId: ids.reassignedLead, assignedTo: agentBId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '10:00 AM', status: 'PENDING', isInitialTask: false, createdAt: overdueDate },

      // Stale tasks on terminal leads
      { _id: mkId(), enquiryId: ids.closedRejected, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '10:00 AM', status: 'PENDING', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.dealDoneWon, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '10:00 AM', status: 'PENDING', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.dncLead, assignedTo: agentAId, purpose: 'CALL', followUpDate: overdueDate, followUpTime: '10:00 AM', status: 'PENDING', isInitialTask: false, createdAt: overdueDate },

      // Today & Future active eligible leads
      { _id: mkId(), enquiryId: ids.todayMeetingPlanned, assignedTo: agentAId, purpose: 'CALL', followUpDate: todayDate, followUpTime: '18:00', status: 'PENDING', outcome: 'NO_ANSWER', isInitialTask: false, createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.futureNegotiation, assignedTo: agentBId, purpose: 'CALL', followUpDate: futureDate, followUpTime: '11:00 AM', status: 'PENDING', outcome: 'CALL_BACK_REQUESTED', isInitialTask: false, createdAt: overdueDate },
    ];

    const activities: any[] = [
      // Untouched leads have only system assignment events
      { _id: mkId(), enquiryId: ids.untouchedInitialOverdue, type: 'LEAD_ASSIGNED', isSystem: true, actorRole: 'SYSTEM', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.untouchedInitialToday, type: 'LEAD_ASSIGNED', isSystem: true, actorRole: 'SYSTEM', createdAt: todayDate },
      { _id: mkId(), enquiryId: ids.untouchedInitialFuture, type: 'LEAD_ASSIGNED', isSystem: true, actorRole: 'SYSTEM', createdAt: todayDate },

      // Genuine call attempts
      { _id: mkId(), enquiryId: ids.firstNoAnswer, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.firstSwitchedOff, type: 'CALL_ATTEMPT', outcome: 'SWITCHED_OFF', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.firstCallback, type: 'CALL_ATTEMPT', outcome: 'CALL_BACK_REQUESTED', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.detailsNoAnswer, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.meetingPlanCallback, type: 'CALL_ATTEMPT', outcome: 'CALL_BACK_REQUESTED', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.meetingDoneSwitchedOff, type: 'CALL_ATTEMPT', outcome: 'SWITCHED_OFF', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.siteVisitPlanNoAnswer, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.siteVisitDoneCallback, type: 'CALL_ATTEMPT', outcome: 'CALL_BACK_REQUESTED', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.negotiationNoAnswer, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.multiOverdueDup, type: 'CALL_ATTEMPT', outcome: 'CONNECTED', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.reassignedLead, type: 'CALL_ATTEMPT', outcome: 'DETAILS_SHARED', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.todayMeetingPlanned, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', createdAt: overdueDate },
      { _id: mkId(), enquiryId: ids.futureNegotiation, type: 'CALL_ATTEMPT', outcome: 'CALL_BACK_REQUESTED', createdAt: overdueDate },
    ];

    (Enquiry as any).find = (filter: any = {}) => makeChain(enquiries.filter((e) => matchesSimple(e, filter)));
    (Enquiry as any).countDocuments = async (filter: any = {}) => enquiries.filter((e) => matchesSimple(e, filter)).length;
    (Enquiry as any).aggregate = async () => [];
    (FollowUpTask as any).find = (filter: any = {}) => makeChain(tasks.filter((t) => matchesSimple(t, filter)));
    (EnquiryActivity as any).find = (filter: any = {}) => makeChain(activities.filter((a) => matchesSimple(a, filter)));
    (User as any).find = (filter: any = {}) => makeChain(users.filter((u) => matchesSimple(u, filter)));
    (User as any).findById = (id: any) => {
      const hit = users.find((u) => u._id.toString() === id?.toString?.());
      return makeChain(hit ? [hit] : []);
    };

    const service = new EnquiryService();

    await runCase('01. Unit: FOLLOW_UP_ACTIVE_CURRENT_STAGE_DEFINITIONS has exact 7 approved Current Stages', () => {
      assert.deepEqual(
        FOLLOW_UP_ACTIVE_CURRENT_STAGE_DEFINITIONS.map((d) => d.stageKey),
        [
          'CONNECTED',
          'DETAILS_SHARED',
          'MEETING_SCHEDULED',
          'MEETING_DONE',
          'SITE_VISIT_PLANNED',
          'SITE_VISIT_COMPLETED',
          'NEGOTIATION',
        ],
      );
      assert.equal(resolveActiveFollowUpCurrentStage(enquiries[0], { isUntouchedNewLead: true }), null);
      assert.equal(resolveActiveFollowUpCurrentStage(enquiries.find((e) => e._id === ids.dealDoneWon)), null);
      assert.equal(resolveActiveFollowUpCurrentStage(enquiries.find((e) => e._id === ids.closedRejected)), null);
      assert.equal(resolveActiveFollowUpCurrentStage(enquiries.find((e) => e._id === ids.dncLead)), null);
      assert.equal(resolveActiveFollowUpCurrentStage(enquiries.find((e) => e._id === ids.firstNoAnswer), { isUntouchedNewLead: false })?.stageKey, 'CONNECTED');
      assert.equal(resolveActiveFollowUpCurrentStage(enquiries.find((e) => e._id === ids.meetingPlanCallback), { isUntouchedNewLead: false })?.stageKey, 'MEETING_SCHEDULED');
      assert.equal(resolveActiveFollowUpCurrentStage(enquiries.find((e) => e._id === ids.negotiationNoAnswer), { isUntouchedNewLead: false })?.stageKey, 'NEGOTIATION');
    });

    await runCase('02. Pending Overdue Breakdown groups strictly by 7 Current Stages, excludes untouched New Leads & reconciles 1:1', async () => {
      const res = await service.getPendingOverdueFollowUps(admin, { referenceNow: refNow, limit: 100 });
      assert.equal(res.success, true);
      const data = res.data!;

      assert.equal(data.stages.length, 7);
      assert.equal(data.excludedUntouchedNewLeadsCount, 1);

      const stageMap = new Map(data.stages.map((s) => [s.stageKey, s.totalPending]));
      // Connected: firstNoAnswer + firstSwitchedOff + firstCallback + multiOverdueDup = 4
      assert.equal(stageMap.get('CONNECTED'), 4);
      // Details Shared: detailsNoAnswer + reassignedLead = 2
      assert.equal(stageMap.get('DETAILS_SHARED'), 2);
      assert.equal(stageMap.get('MEETING_SCHEDULED'), 1);
      assert.equal(stageMap.get('MEETING_DONE'), 1);
      assert.equal(stageMap.get('SITE_VISIT_PLANNED'), 1);
      assert.equal(stageMap.get('SITE_VISIT_COMPLETED'), 1);
      assert.equal(stageMap.get('NEGOTIATION'), 1);

      const sumStages = data.stages.reduce((acc, s) => acc + s.totalPending, 0);
      const sumAgents = data.agentBreakdown.reduce((acc, r) => acc + r.pendingCount, 0);
      const uniqueIds = new Set(data.items.map((i) => i.enquiryId));
      assert.equal(data.totalOverdueCount, 11);
      assert.equal(sumStages, 11);
      assert.equal(sumAgents, 11);
      assert.equal(uniqueIds.size, 11);

      // Untouched, closed, Deal Done, DNC must NOT appear
      for (const excludedId of [ids.untouchedNoTask, ids.untouchedInitialOverdue, ids.closedRejected, ids.dealDoneWon, ids.dncLead]) {
        assert.equal(uniqueIds.has(excludedId.toString()), false);
      }

      // Reassigned lead attributed to current assigned employee (Agent A, not Agent B)
      const reassigned = data.items.find((i) => i.enquiryId === ids.reassignedLead.toString());
      assert.equal(reassigned?.assignedAgentId, agentAId.toString());
      assert.equal(reassigned?.assignedAgentName, 'Agent A');

      // Current Stage and Latest Interaction returned separately
      const mtg = data.items.find((i) => i.enquiryId === ids.meetingPlanCallback.toString());
      assert.equal(mtg?.stageKey, 'MEETING_SCHEDULED');
      assert.equal(mtg?.currentStageLabel, 'Meeting Planned');
      assert.equal(mtg?.lastFollowUpOutcome, 'CALL_BACK_REQUESTED');
      assert.notEqual(mtg?.lastFollowUpOutcomeLabel, mtg?.currentStageLabel);
    });

    await runCase('03. Pending drill-down matches card count identically for every stage', async () => {
      const overview = await service.getPendingOverdueFollowUps(admin, { referenceNow: refNow, limit: 100 });
      for (const stage of overview.data!.stages) {
        const drilled = await service.getPendingOverdueFollowUps(admin, {
          referenceNow: refNow,
          stageKey: stage.stageKey,
          limit: 100,
        });
        assert.equal(drilled.data!.pagination.total, stage.totalPending);
        for (const item of drilled.data!.items) {
          assert.equal(item.stageKey, stage.stageKey);
        }
      }
    });

    await runCase('04. getFollowUpSchedule reconciles Pending, Today & Future across 7 Current Stages and excludes untouched New Leads', async () => {
      const sched = await service.getFollowUpSchedule(admin, {
        referenceNow: refNow,
        stageMode: 'categories',
        classificationMode: 'manager_activity',
      });
      assert.equal(sched.success, true);
      const d = sched.data!;

      assert.equal(d.excludedUntouchedNewLeadsCount?.pending, 1);
      assert.equal(d.excludedUntouchedNewLeadsCount?.today, 1);
      assert.equal(d.excludedUntouchedNewLeadsCount?.future, 1);

      assert.equal(d.counts.pending, 11);
      assert.equal(d.outcomeStageCounts?.totals.pending, 11);
      assert.equal(d.activeCurrentStageCounts?.totals.pending, 11);
      assert.equal(d.pending.length, 11);

      assert.equal(d.counts.today, 1);
      assert.equal(d.outcomeStageCounts?.totals.today, 1);
      assert.equal(d.activeCurrentStageCounts?.totals.today, 1);
      assert.equal(d.activeCurrentStageCounts?.today.meetingPlanned, 1);

      assert.equal(d.counts.future, 1);
      assert.equal(d.outcomeStageCounts?.totals.future, 1);
      assert.equal(d.activeCurrentStageCounts?.totals.future, 1);
      assert.equal(d.activeCurrentStageCounts?.future.negotiation, 1);

      // No NO_ANSWER / CALL_BACK_REQUESTED / DEAL_DONE leakage
      assert.equal(d.outcomeStageCounts?.pending.noAnswer, 0);
      assert.equal(d.outcomeStageCounts?.pending.callBackRequested, 0);
      assert.equal(d.outcomeStageCounts?.today.noAnswer, 0);
      assert.equal(d.outcomeStageCounts?.today.callBackRequested, 0);
      assert.equal(d.outcomeStageCounts?.today.dealDone, 0);
      assert.equal(d.outcomeStageCounts?.future.noAnswer, 0);
      assert.equal(d.outcomeStageCounts?.future.callBackRequested, 0);

      // Drill-down check on Future NEGOTIATION
      const drilledFuture = await service.getFollowUpSchedule(admin, {
        referenceNow: refNow,
        bucket: 'FUTURE',
        stageMode: 'categories',
        outcomeStageKey: 'NEGOTIATION',
        classificationMode: 'manager_activity',
      });
      assert.equal(drilledFuture.data!.future.length, 1);
      assert.equal(drilledFuture.data!.future[0].enquiryId, ids.futureNegotiation.toString());
      assert.equal(drilledFuture.data!.future[0].currentStageLabel, 'Negotiation');
    });

    await runCase('05. Role & hierarchy scoping strictly enforced', async () => {
      const salesRes = await service.getPendingOverdueFollowUps(agentA, { referenceNow: refNow, limit: 100 });
      assert.equal(salesRes.data!.totalOverdueCount, 11);

      const mgrRes = await service.getPendingOverdueFollowUps(mgrA, { referenceNow: refNow, limit: 100 });
      assert.equal(mgrRes.data!.totalOverdueCount, 11);

      const mgrFuture = await service.getFollowUpSchedule(mgrA, { referenceNow: refNow, bucket: 'FUTURE', stageMode: 'categories' });
      assert.equal(mgrFuture.data!.counts.future, 0, 'Mgr A must not see Mgr B future negotiation lead');

      const mmRes = await service.getPendingOverdueFollowUps(mm, { referenceNow: refNow });
      assert.equal(mmRes.success, false);
      assert.equal(mmRes.statusCode, 403);
    });
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    if (origEnvTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = origEnvTz;
    (Enquiry as any).find = orig.EnqFind;
    (Enquiry as any).countDocuments = orig.EnqCount;
    (Enquiry as any).aggregate = orig.EnqAgg;
    (FollowUpTask as any).find = orig.TaskFind;
    (EnquiryActivity as any).find = orig.ActFind;
    (User as any).find = orig.UserFind;
    (User as any).findById = orig.UserFindById;
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
