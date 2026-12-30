import { Types } from 'mongoose';

/**
 * Single authoritative read-time operational stage resolver for Neuways CRM.
 *
 * Strictly separates THREE independent concepts:
 *  A. Current Operational Stage (this module) — live business state of an enquiry
 *  B. Historical Activity — EnquiryActivity logs performed during a period
 *  C. Customer Journey Progress — permanent forward-only highest achieved milestone
 *
 * Never mutates DB records or historical logs.
 */

export type CanonicalStageBucket =
  | 'newLead'
  | 'connected'
  | 'detailsShared'
  | 'meetingPlan'
  | 'meetingDone'
  | 'siteVisitPlan'
  | 'siteVisitCompleted'
  | 'negotiation'
  | 'dealDone'
  | 'dealLost'
  | 'notInterested'
  | 'junk'
  | 'rejected'
  | 'bookedOutside'
  | 'dnc'
  | 'otherOutcomes';

export type CanonicalOperationalStageCode =
  | 'NEW_LEAD'
  | 'FOLLOW_UP'
  | 'NO_ANSWER'
  | 'SWITCHED_OFF'
  | 'CALL_BACK_REQUESTED'
  | 'CONNECTED'
  | 'DETAILS_SHARED'
  | 'MEETING_PLAN'
  | 'MEETING_DONE'
  | 'SITE_VISIT_PLAN'
  | 'SITE_VISIT_COMPLETED'
  | 'NEGOTIATION'
  | 'DEAL_DONE'
  | 'DEAL_LOST'
  | 'NOT_INTERESTED'
  | 'JUNK'
  | 'REJECTED'
  | 'BOOKED_OUTER_SIDE'
  | 'DNC';

export type CanonicalMmStageKey =
  | 'NEW_NO_INTERACTION'
  | 'NO_ANSWER'
  | 'SWITCHED_OFF'
  | 'CALL_BACK_REQUESTED'
  | 'CONNECTED'
  | 'DETAILS_SHARED'
  | 'MEETING_SCHEDULED'
  | 'MEETING_DONE'
  | 'SITE_VISIT_PLANNED'
  | 'SITE_VISIT_COMPLETED'
  | 'NEGOTIATION'
  | 'NOT_INTERESTED'
  | 'JUNK'
  | 'DEAL_DONE'
  | 'DEAL_LOST'
  | 'BOOKED_OUTER_SIDE';

export interface LeadStageTaskState {
  hasAnyMeetingTask: boolean;
  activeMeetingTask: any | null;
  hasAnySiteVisitTask: boolean;
  activeSiteVisitTask: any | null;
}

export interface ResolvedOperationalStage {
  bucket: CanonicalStageBucket;
  stageCode: CanonicalOperationalStageCode;
  displayLabel: string;
  mmStageKey: CanonicalMmStageKey;
  isOutstandingMeeting: boolean;
  isOutstandingSiteVisit: boolean;
}

export const ACTIVE_FOLLOW_UP_TASK_STATUSES = new Set([
  'PENDING',
  'IN_PROGRESS',
  'RESCHEDULED',
]);

const EARLY_OUTCOMES = new Set([
  'NO_ANSWER',
  'SWITCHED_OFF',
  'CALL_BACK_REQUESTED',
  'CONNECTED',
  'DETAILS_SHARED',
]);

const toIdStr = (raw: unknown): string | null => {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (raw instanceof Types.ObjectId) return raw.toString();
  const obj = raw as { _id?: unknown; id?: unknown; toString?: () => string };
  if (obj._id) return toIdStr(obj._id);
  if (obj.id) return toIdStr(obj.id);
  if (typeof obj.toString === 'function') {
    const str = obj.toString();
    return str && str !== '[object Object]' ? str : null;
  }
  return null;
};

export function isMilestoneCancelled(
  plan?: { isCancelled?: boolean; status?: string } | null
): boolean {
  return Boolean(plan && (plan.isCancelled === true || plan.status === 'CANCELLED'));
}

export function isMilestoneCompleted(
  plan?: { isCompleted?: boolean; status?: string } | null
): boolean {
  return Boolean(plan && (plan.isCompleted === true || plan.status === 'COMPLETED'));
}

export function isTaskSupersededByCompletion(
  task: any,
  plan?: { isCompleted?: boolean; status?: string; completedAt?: Date | string } | null,
  lead?: { lastFollowUpOutcome?: string | null; lastFollowUpAt?: Date | string | null } | null
): boolean {
  if (!task || !isMilestoneCompleted(plan)) return false;
  const taskCreatedMs = new Date(task.createdAt || 0).getTime();
  if (plan?.completedAt) {
    const completedMs = new Date(plan.completedAt).getTime();
    return (
      !Number.isNaN(completedMs) &&
      !Number.isNaN(taskCreatedMs) &&
      taskCreatedMs > 0 &&
      taskCreatedMs <= completedMs
    );
  }
  // Legacy completed milestone without completedAt: treat tasks created on/before lastFollowUpAt as stale
  if (lead?.lastFollowUpAt) {
    const lastMs = new Date(lead.lastFollowUpAt).getTime();
    if (!Number.isNaN(lastMs) && !Number.isNaN(taskCreatedMs) && taskCreatedMs > 0 && taskCreatedMs <= lastMs) {
      return true;
    }
  }
  return false;
}

export function isTaskSupersededByCancellation(
  task: any,
  plan?: {
    isCancelled?: boolean;
    status?: string;
    cancelledAt?: Date | string;
    meetingDate?: string;
    siteVisitDate?: string;
    visitDate?: string;
  } | null
): boolean {
  if (!task || !isMilestoneCancelled(plan)) return false;
  const taskCreatedMs = new Date(task.createdAt || 0).getTime();
  if (plan?.cancelledAt) {
    const cancelledMs = new Date(plan.cancelledAt).getTime();
    return (
      !Number.isNaN(cancelledMs) &&
      !Number.isNaN(taskCreatedMs) &&
      taskCreatedMs > 0 &&
      taskCreatedMs <= cancelledMs
    );
  }
  // If cancelled without a new scheduled date/time, treat any remaining pending task as stale
  return !plan?.meetingDate && !plan?.siteVisitDate && !plan?.visitDate;
}

/**
 * Returns true if the enquiry is terminal or disqualified (won, closed, DNC,
 * Deal Lost, Junk, Booked Outside, Rejected, or Not Interested) and must be
 * excluded from active follow-up queues, outstanding meetings, and site visits.
 */
export function isTerminalOrRejectedLead(lead: any): boolean {
  if (!lead || typeof lead !== 'object') return true;
  if (lead.status === 'CLOSED' || lead.isActive === false) return true;
  if (lead.isDoNotContact === true) return true;
  if (lead.dealDone?.isConfirmed === true || lead.currentStage === 'DEAL_DONE') return true;
  if (lead.rejection?.closureType || lead.rejection?.reason) return true;
  const outcome = normalizeOutcomeUpper(lead.lastFollowUpOutcome);
  return (
    outcome === 'DEAL_DONE' ||
    outcome === 'DEAL_LOST' ||
    outcome === 'JUNK' ||
    outcome === 'BOOKED_OUTER_SIDE' ||
    outcome === 'NOT_INTERESTED' ||
    outcome === 'REJECTED'
  );
}

function pickPreferredActiveTask(existing: any | null, candidate: any): any {
  if (!existing) return candidate;
  const existingMs = new Date(existing.followUpDate || existing.createdAt || 0).getTime();
  const candidateMs = new Date(candidate.followUpDate || candidate.createdAt || 0).getTime();
  if (candidateMs && (!existingMs || candidateMs < existingMs)) return candidate;
  return existing;
}

/**
 * Builds per-enquiry active/historical state for MEETING and SITE_VISIT tasks.
 * Works regardless of stale `task.assignedTo` after lead reassignment.
 */
export function buildStageTaskStateMap(
  tasks: ReadonlyArray<any>,
  leadById: Map<string, any>
): Map<string, LeadStageTaskState> {
  const map = new Map<string, LeadStageTaskState>();
  for (const t of tasks || []) {
    const eid = toIdStr(t?.enquiryId);
    if (!eid) continue;
    const purpose = String(t?.purpose || '').trim().toUpperCase();
    if (purpose !== 'MEETING' && purpose !== 'SITE_VISIT') continue;
    const status = String(t?.status || '').trim().toUpperCase();
    const lead = leadById.get(eid);

    let entry = map.get(eid);
    if (!entry) {
      entry = {
        hasAnyMeetingTask: false,
        activeMeetingTask: null,
        hasAnySiteVisitTask: false,
        activeSiteVisitTask: null,
      };
      map.set(eid, entry);
    }

    if (purpose === 'MEETING') {
      entry.hasAnyMeetingTask = true;
      if (
        ACTIVE_FOLLOW_UP_TASK_STATUSES.has(status) &&
        !isTaskSupersededByCompletion(t, lead?.meetingPlan, lead) &&
        !isTaskSupersededByCancellation(t, lead?.meetingPlan)
      ) {
        entry.activeMeetingTask = pickPreferredActiveTask(entry.activeMeetingTask, t);
      }
    } else if (purpose === 'SITE_VISIT') {
      entry.hasAnySiteVisitTask = true;
      if (
        ACTIVE_FOLLOW_UP_TASK_STATUSES.has(status) &&
        !isTaskSupersededByCompletion(t, lead?.siteVisitPlan, lead) &&
        !isTaskSupersededByCancellation(t, lead?.siteVisitPlan)
      ) {
        entry.activeSiteVisitTask = pickPreferredActiveTask(entry.activeSiteVisitTask, t);
      }
    }
  }
  return map;
}

function normalizeOutcomeUpper(raw?: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

function hasValidActiveSiteVisit(lead: any, taskState?: LeadStageTaskState): boolean {
  if (taskState?.activeSiteVisitTask) return true;
  if (taskState?.hasAnySiteVisitTask) return false;
  if (isMilestoneCompleted(lead?.siteVisitPlan) || isMilestoneCancelled(lead?.siteVisitPlan)) {
    return false;
  }
  const outcome = normalizeOutcomeUpper(lead?.lastFollowUpOutcome);
  if (
    lead?.siteVisitPlan &&
    (lead.siteVisitPlan.siteVisitDate ||
      lead.siteVisitPlan.visitDate ||
      lead.siteVisitPlan.status === 'SCHEDULED')
  ) {
    return !EARLY_OUTCOMES.has(outcome);
  }
  if (EARLY_OUTCOMES.has(outcome)) return false;
  return lead?.currentStage === 'SITE_VISIT_PLAN' || outcome === 'SITE_VISIT_PLANNED';
}

function hasValidActiveMeeting(lead: any, taskState?: LeadStageTaskState): boolean {
  if (taskState?.activeMeetingTask) return true;
  if (taskState?.hasAnyMeetingTask) return false;
  if (isMilestoneCompleted(lead?.meetingPlan) || isMilestoneCancelled(lead?.meetingPlan)) {
    return false;
  }
  const outcome = normalizeOutcomeUpper(lead?.lastFollowUpOutcome);
  if (
    lead?.meetingPlan &&
    (lead.meetingPlan.meetingDate || lead.meetingPlan.status === 'SCHEDULED')
  ) {
    return !EARLY_OUTCOMES.has(outcome);
  }
  if (EARLY_OUTCOMES.has(outcome)) return false;
  return lead?.currentStage === 'MEETING_PLAN' || outcome === 'MEETING_SCHEDULED';
}

export const STAGE_DISPLAY_LABELS: Record<CanonicalOperationalStageCode, string> = {
  NEW_LEAD: 'New Lead',
  FOLLOW_UP: 'Follow-up',
  NO_ANSWER: 'No Answer',
  SWITCHED_OFF: 'Switched Off',
  CALL_BACK_REQUESTED: 'Call Back Requested',
  CONNECTED: 'Connected & Discussed',
  DETAILS_SHARED: 'Details Shared',
  MEETING_PLAN: 'Meeting Scheduled',
  MEETING_DONE: 'Meeting Done',
  SITE_VISIT_PLAN: 'Site Visit Planned',
  SITE_VISIT_COMPLETED: 'Site Visit Done',
  NEGOTIATION: 'Negotiation',
  DEAL_DONE: 'Deal Done',
  DEAL_LOST: 'Deal Lost',
  NOT_INTERESTED: 'Not Interested',
  JUNK: 'Junk',
  REJECTED: 'Rejected',
  BOOKED_OUTER_SIDE: 'Booked in Outer Side',
  DNC: 'Do Not Contact',
};

/**
 * Resolves the authoritative current operational stage of an enquiry across ALL roles
 * (ADMIN, MANAGER, TEAM_LEADER, SALES, MARKETING_MANAGER).
 */
export function resolveCurrentOperationalStage(
  lead: any,
  options?: {
    isUntouchedNewLead?: boolean;
    taskState?: LeadStageTaskState;
  }
): ResolvedOperationalStage {
  const outcome = normalizeOutcomeUpper(lead?.lastFollowUpOutcome);
  const taskState = options?.taskState;

  // 1. Terminal Won
  if (
    lead?.dealDone?.isConfirmed === true ||
    outcome === 'DEAL_DONE' ||
    lead?.currentStage === 'DEAL_DONE'
  ) {
    return {
      bucket: 'dealDone',
      stageCode: 'DEAL_DONE',
      displayLabel: STAGE_DISPLAY_LABELS.DEAL_DONE,
      mmStageKey: 'DEAL_DONE',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 2. Do Not Contact
  if (lead?.isDoNotContact === true) {
    return {
      bucket: 'dnc',
      stageCode: 'DNC',
      displayLabel: STAGE_DISPLAY_LABELS.DNC,
      mmStageKey: 'NOT_INTERESTED',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 3. Terminal Closed / Deal Lost / Junk / Outer Side / Rejected (NOT_INTERESTED merged into REJECTED)
  const isClosedOrRejected =
    lead?.status === 'CLOSED' ||
    Boolean(lead?.rejection?.closureType) ||
    outcome === 'NOT_INTERESTED' ||
    outcome === 'REJECTED' ||
    outcome === 'DEAL_LOST' ||
    outcome === 'JUNK' ||
    outcome === 'BOOKED_OUTER_SIDE';
  if (isClosedOrRejected) {
    const ct = normalizeOutcomeUpper(lead?.rejection?.closureType);
    if (ct === 'DEAL_LOST' || outcome === 'DEAL_LOST') {
      return {
        bucket: 'dealLost',
        stageCode: 'DEAL_LOST',
        displayLabel: STAGE_DISPLAY_LABELS.DEAL_LOST,
        mmStageKey: 'DEAL_LOST',
        isOutstandingMeeting: false,
        isOutstandingSiteVisit: false,
      };
    }
    if (ct === 'JUNK' || outcome === 'JUNK') {
      return {
        bucket: 'junk',
        stageCode: 'JUNK',
        displayLabel: STAGE_DISPLAY_LABELS.JUNK,
        mmStageKey: 'JUNK',
        isOutstandingMeeting: false,
        isOutstandingSiteVisit: false,
      };
    }
    if (ct === 'BOOKED_OUTER_SIDE' || outcome === 'BOOKED_OUTER_SIDE') {
      return {
        bucket: 'bookedOutside',
        stageCode: 'BOOKED_OUTER_SIDE',
        displayLabel: STAGE_DISPLAY_LABELS.BOOKED_OUTER_SIDE,
        mmStageKey: 'BOOKED_OUTER_SIDE',
        isOutstandingMeeting: false,
        isOutstandingSiteVisit: false,
      };
    }
    // Approved CRM rule: NOT_INTERESTED -> REJECTED, REJECTED -> REJECTED, legacy CLOSED -> REJECTED
    return {
      bucket: 'rejected',
      stageCode: 'REJECTED',
      displayLabel: STAGE_DISPLAY_LABELS.REJECTED,
      mmStageKey: 'NOT_INTERESTED',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 4. Negotiation (active latest-stage commercial state supersedes older meetings)
  if (outcome === 'NEGOTIATION') {
    return {
      bucket: 'negotiation',
      stageCode: 'NEGOTIATION',
      displayLabel: STAGE_DISPLAY_LABELS.NEGOTIATION,
      mmStageKey: 'NEGOTIATION',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 5. Active Valid Site Visit Planned
  if (
    hasValidActiveSiteVisit(lead, taskState) &&
    (taskState?.activeSiteVisitTask || !isMilestoneCompleted(lead?.siteVisitPlan))
  ) {
    return {
      bucket: 'siteVisitPlan',
      stageCode: 'SITE_VISIT_PLAN',
      displayLabel: STAGE_DISPLAY_LABELS.SITE_VISIT_PLAN,
      mmStageKey: 'SITE_VISIT_PLANNED',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: true,
    };
  }

  // 6. Site Visit Completed
  if (outcome === 'SITE_VISIT_COMPLETED' || isMilestoneCompleted(lead?.siteVisitPlan)) {
    return {
      bucket: 'siteVisitCompleted',
      stageCode: 'SITE_VISIT_COMPLETED',
      displayLabel: STAGE_DISPLAY_LABELS.SITE_VISIT_COMPLETED,
      mmStageKey: 'SITE_VISIT_COMPLETED',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 7. Active Valid Meeting Scheduled (preserves genuine active meeting even after reminder call)
  if (
    hasValidActiveMeeting(lead, taskState) &&
    (taskState?.activeMeetingTask || !isMilestoneCompleted(lead?.meetingPlan))
  ) {
    return {
      bucket: 'meetingPlan',
      stageCode: 'MEETING_PLAN',
      displayLabel: STAGE_DISPLAY_LABELS.MEETING_PLAN,
      mmStageKey: 'MEETING_SCHEDULED',
      isOutstandingMeeting: true,
      isOutstandingSiteVisit: false,
    };
  }

  // 8. Meeting Done
  if (outcome === 'MEETING_DONE' || isMilestoneCompleted(lead?.meetingPlan)) {
    return {
      bucket: 'meetingDone',
      stageCode: 'MEETING_DONE',
      displayLabel: STAGE_DISPLAY_LABELS.MEETING_DONE,
      mmStageKey: 'MEETING_DONE',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 9. Untouched New Lead
  const isUntouched =
    typeof options?.isUntouchedNewLead === 'boolean'
      ? options.isUntouchedNewLead
      : (lead?.currentStage === 'FOLLOW_UP' || !lead?.currentStage) &&
        !lead?.lastFollowUpAt &&
        !outcome;
  if (isUntouched) {
    return {
      bucket: 'newLead',
      stageCode: 'NEW_LEAD',
      displayLabel: STAGE_DISPLAY_LABELS.NEW_LEAD,
      mmStageKey: 'NEW_NO_INTERACTION',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 10. Specific Active Follow-up Outcomes (never hide behind generic FOLLOW_UP)
  if (outcome === 'CONNECTED') {
    return {
      bucket: 'connected',
      stageCode: 'CONNECTED',
      displayLabel: STAGE_DISPLAY_LABELS.CONNECTED,
      mmStageKey: 'CONNECTED',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }
  if (outcome === 'DETAILS_SHARED') {
    return {
      bucket: 'detailsShared',
      stageCode: 'DETAILS_SHARED',
      displayLabel: STAGE_DISPLAY_LABELS.DETAILS_SHARED,
      mmStageKey: 'DETAILS_SHARED',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }
  if (outcome === 'CALL_BACK_REQUESTED') {
    return {
      bucket: 'otherOutcomes',
      stageCode: 'CALL_BACK_REQUESTED',
      displayLabel: STAGE_DISPLAY_LABELS.CALL_BACK_REQUESTED,
      mmStageKey: 'CALL_BACK_REQUESTED',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }
  if (outcome === 'NO_ANSWER') {
    return {
      bucket: 'otherOutcomes',
      stageCode: 'NO_ANSWER',
      displayLabel: STAGE_DISPLAY_LABELS.NO_ANSWER,
      mmStageKey: 'NO_ANSWER',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }
  if (outcome === 'SWITCHED_OFF') {
    return {
      bucket: 'otherOutcomes',
      stageCode: 'SWITCHED_OFF',
      displayLabel: STAGE_DISPLAY_LABELS.SWITCHED_OFF,
      mmStageKey: 'SWITCHED_OFF',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  return {
    bucket: 'otherOutcomes',
    stageCode: 'FOLLOW_UP',
    displayLabel: STAGE_DISPLAY_LABELS.FOLLOW_UP,
    mmStageKey: 'NEW_NO_INTERACTION',
    isOutstandingMeeting: false,
    isOutstandingSiteVisit: false,
  };
}
