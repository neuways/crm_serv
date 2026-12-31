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
  | 'CONNECTED'
  | 'DETAILS_SHARED'
  | 'MEETING_PLAN'
  | 'SITE_VISIT_PLAN'
  | 'MEETING_DONE'
  | 'SITE_VISIT_COMPLETED'
  | 'NEGOTIATION'
  | 'DEAL_DONE'
  | 'JUNK'
  | 'NOT_INTERESTED'
  | 'DEAL_LOST'
  | 'BOOKED_OTHER'
  | 'BOOKED_BY_SOMEONE'
  | 'REJECTED'
  | 'DNC';

export type CanonicalRejectionReasonCode =
  | 'JUNK'
  | 'NOT_INTERESTED'
  | 'DEAL_LOST'
  | 'BOOKED_OTHER'
  | 'BOOKED_BY_SOMEONE';

export type CanonicalParentCategory = 'PIPELINE' | 'WON' | 'REJECTED' | 'DNC';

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
  parentCategory: CanonicalParentCategory;
  isRejected: boolean;
  rejectionReasonCode: CanonicalRejectionReasonCode | null;
  statusLabel: 'Active' | 'Deal Done' | 'Rejected' | 'DNC';
  isOutstandingMeeting: boolean;
  isOutstandingSiteVisit: boolean;
}

export const REJECTED_STAGE_CODES = new Set<string>([
  'JUNK',
  'NOT_INTERESTED',
  'DEAL_LOST',
  'BOOKED_OTHER',
  'BOOKED_BY_SOMEONE',
  'BOOKED_OUTER_SIDE',
  'REJECTED',
]);

export function isRejectedStageCode(code?: string | null): boolean {
  const normalized = String(code || '').trim().toUpperCase().replace(/\s+/g, '_');
  return REJECTED_STAGE_CODES.has(normalized);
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

function hasJourneyMilestone(lead: any, key: string): boolean {
  if (!Array.isArray(lead?.journeyMilestones)) return false;
  return lead.journeyMilestones.some(
    (m: any) => String(m?.key || '').trim().toUpperCase() === key
  );
}

function hasNegotiationData(lead: any): boolean {
  const neg = lead?.negotiation;
  if (!neg || typeof neg !== 'object') return false;
  return Boolean(
    neg.updatedAt ||
      (neg.quotedPrice !== undefined && neg.quotedPrice !== null) ||
      (neg.customerOfferedPrice !== undefined && neg.customerOfferedPrice !== null) ||
      (neg.finalNegotiatedAmount !== undefined && neg.finalNegotiatedAmount !== null)
  );
}

function hasStageSiteVisitEvidence(lead: any, taskState?: LeadStageTaskState): boolean {
  if (taskState?.activeSiteVisitTask) return true;
  if (isMilestoneCompleted(lead?.siteVisitPlan)) return false;
  if (isMilestoneCancelled(lead?.siteVisitPlan)) return true; // Rule E: cancelled keeps stage
  if (
    lead?.siteVisitPlan &&
    (lead.siteVisitPlan.siteVisitDate ||
      lead.siteVisitPlan.visitDate ||
      lead.siteVisitPlan.status === 'SCHEDULED')
  ) {
    return true;
  }
  const outcome = normalizeOutcomeUpper(lead?.lastFollowUpOutcome);
  return (
    lead?.currentStage === 'SITE_VISIT_PLAN' ||
    outcome === 'SITE_VISIT_PLANNED' ||
    hasJourneyMilestone(lead, 'SITE_VISIT_PLANNED')
  );
}

function hasStageMeetingEvidence(lead: any, taskState?: LeadStageTaskState): boolean {
  if (taskState?.activeMeetingTask) return true;
  if (isMilestoneCompleted(lead?.meetingPlan)) return false;
  if (isMilestoneCancelled(lead?.meetingPlan)) return true; // Rule E: cancelled keeps stage
  if (
    lead?.meetingPlan &&
    (lead.meetingPlan.meetingDate || lead.meetingPlan.status === 'SCHEDULED')
  ) {
    return true;
  }
  const outcome = normalizeOutcomeUpper(lead?.lastFollowUpOutcome);
  return (
    lead?.currentStage === 'MEETING_PLAN' ||
    outcome === 'MEETING_SCHEDULED' ||
    hasJourneyMilestone(lead, 'MEETING_SCHEDULED')
  );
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
  NEW_LEAD: 'New',
  CONNECTED: 'Connected & Discussed',
  DETAILS_SHARED: 'Details Shared',
  MEETING_PLAN: 'Meeting Planned',
  SITE_VISIT_PLAN: 'Site Visit Planned',
  MEETING_DONE: 'Meeting Done',
  SITE_VISIT_COMPLETED: 'Site Visit Done',
  NEGOTIATION: 'Negotiation',
  DEAL_DONE: 'Deal Done',
  JUNK: 'Junk',
  NOT_INTERESTED: 'Not Interested',
  DEAL_LOST: 'Deal Lost',
  BOOKED_OTHER: 'Booked Other',
  BOOKED_BY_SOMEONE: 'Booked by Someone',
  REJECTED: 'Rejected',
  DNC: 'Do Not Contact',
};

function resolveRejectedReasonStage(lead: any): ResolvedOperationalStage {
  const outcome = normalizeOutcomeUpper(lead?.lastFollowUpOutcome);
  const ct = normalizeOutcomeUpper(lead?.rejection?.closureType);
  const reason = String(lead?.rejection?.reason || '').trim();

  // 1. Deal Lost
  if (ct === 'DEAL_LOST' || outcome === 'DEAL_LOST') {
    return {
      bucket: 'rejected',
      stageCode: 'DEAL_LOST',
      displayLabel: STAGE_DISPLAY_LABELS.DEAL_LOST,
      mmStageKey: 'DEAL_LOST',
      parentCategory: 'REJECTED',
      isRejected: true,
      rejectionReasonCode: 'DEAL_LOST',
      statusLabel: 'Rejected',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }
  // 2. Junk
  if (ct === 'JUNK' || outcome === 'JUNK' || /\bjunk\b/i.test(reason)) {
    return {
      bucket: 'rejected',
      stageCode: 'JUNK',
      displayLabel: STAGE_DISPLAY_LABELS.JUNK,
      mmStageKey: 'JUNK',
      parentCategory: 'REJECTED',
      isRejected: true,
      rejectionReasonCode: 'JUNK',
      statusLabel: 'Rejected',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }
  // 3. Booked by Someone (explicit closureType or reason match — never invent historical reasons)
  if (
    ct === 'BOOKED_BY_SOMEONE' ||
    /booked\s*by\s*someone|external\s*broker/i.test(reason)
  ) {
    return {
      bucket: 'rejected',
      stageCode: 'BOOKED_BY_SOMEONE',
      displayLabel: STAGE_DISPLAY_LABELS.BOOKED_BY_SOMEONE,
      mmStageKey: 'BOOKED_OUTER_SIDE',
      parentCategory: 'REJECTED',
      isRejected: true,
      rejectionReasonCode: 'BOOKED_BY_SOMEONE',
      statusLabel: 'Rejected',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }
  // 4. Booked Other
  if (
    ct === 'BOOKED_OTHER' ||
    ct === 'BOOKED_OUTER_SIDE' ||
    outcome === 'BOOKED_OTHER' ||
    outcome === 'BOOKED_OUTER_SIDE' ||
    /booked\s*other|booked\s*in\s*outer\s*side|another\s*builder/i.test(reason)
  ) {
    return {
      bucket: 'rejected',
      stageCode: 'BOOKED_OTHER',
      displayLabel: STAGE_DISPLAY_LABELS.BOOKED_OTHER,
      mmStageKey: 'BOOKED_OUTER_SIDE',
      parentCategory: 'REJECTED',
      isRejected: true,
      rejectionReasonCode: 'BOOKED_OTHER',
      statusLabel: 'Rejected',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }
  // 5. Not Interested
  if (outcome === 'NOT_INTERESTED' || /not\s*interested/i.test(reason)) {
    return {
      bucket: 'rejected',
      stageCode: 'NOT_INTERESTED',
      displayLabel: STAGE_DISPLAY_LABELS.NOT_INTERESTED,
      mmStageKey: 'NOT_INTERESTED',
      parentCategory: 'REJECTED',
      isRejected: true,
      rejectionReasonCode: 'NOT_INTERESTED',
      statusLabel: 'Rejected',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }
  // Legacy fallback without reliable specific rejection reason
  return {
    bucket: 'rejected',
    stageCode: 'REJECTED',
    displayLabel: STAGE_DISPLAY_LABELS.REJECTED,
    mmStageKey: 'NOT_INTERESTED',
    parentCategory: 'REJECTED',
    isRejected: true,
    rejectionReasonCode: null,
    statusLabel: 'Rejected',
    isOutstandingMeeting: false,
    isOutstandingSiteVisit: false,
  };
}

/**
 * Resolves the authoritative current operational stage of an enquiry across ALL roles
 * (ADMIN, MANAGER, TEAM_LEADER, SALES, MARKETING_MANAGER).
 *
 * Strictly enforces:
 *  - Exactly 9 Current Sales Stages (New, Connected & Discussed, Details Shared,
 *    Meeting Planned, Site Visit Planned, Meeting Done, Site Visit Done, Negotiation, Deal Done)
 *  - Rejected parent category with 5 specific visible reasons (Junk, Not Interested,
 *    Deal Lost, Booked Other, Booked by Someone) + legacy Rejected fallback
 *  - Rule A: NEW + NO_ANSWER/SWITCHED_OFF/CALL_BACK_REQUESTED -> Connected & Discussed
 *  - Rule B: Unsuccessful calls never downgrade advanced stages
 *  - Rule E: Cancelled appointments preserve stage while excluding from outstanding counts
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
      parentCategory: 'WON',
      isRejected: false,
      rejectionReasonCode: null,
      statusLabel: 'Deal Done',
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
      parentCategory: 'DNC',
      isRejected: false,
      rejectionReasonCode: null,
      statusLabel: 'DNC',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 3. Rejected Parent Category (Rule D — all 5 specific reasons + legacy fallback)
  const isClosedOrRejected =
    lead?.status === 'CLOSED' ||
    Boolean(lead?.rejection?.closureType) ||
    outcome === 'NOT_INTERESTED' ||
    outcome === 'REJECTED' ||
    outcome === 'DEAL_LOST' ||
    outcome === 'JUNK' ||
    outcome === 'BOOKED_OUTER_SIDE';
  if (isClosedOrRejected) {
    return resolveRejectedReasonStage(lead);
  }

  // 4. Negotiation (Rule B & C — never downgraded by unsuccessful calls)
  if (
    outcome === 'NEGOTIATION' ||
    hasNegotiationData(lead) ||
    hasJourneyMilestone(lead, 'NEGOTIATION')
  ) {
    return {
      bucket: 'negotiation',
      stageCode: 'NEGOTIATION',
      displayLabel: STAGE_DISPLAY_LABELS.NEGOTIATION,
      mmStageKey: 'NEGOTIATION',
      parentCategory: 'PIPELINE',
      isRejected: false,
      rejectionReasonCode: null,
      statusLabel: 'Active',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 5. Site Visit Done (Rule B & C — never downgraded by unsuccessful calls)
  if (
    outcome === 'SITE_VISIT_COMPLETED' ||
    isMilestoneCompleted(lead?.siteVisitPlan) ||
    hasJourneyMilestone(lead, 'SITE_VISIT_COMPLETED')
  ) {
    return {
      bucket: 'siteVisitCompleted',
      stageCode: 'SITE_VISIT_COMPLETED',
      displayLabel: STAGE_DISPLAY_LABELS.SITE_VISIT_COMPLETED,
      mmStageKey: 'SITE_VISIT_COMPLETED',
      parentCategory: 'PIPELINE',
      isRejected: false,
      rejectionReasonCode: null,
      statusLabel: 'Active',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 6. Site Visit Planned (Rule B, C & E — cancelled preserves stage, excluded from outstanding)
  if (hasStageSiteVisitEvidence(lead, taskState)) {
    return {
      bucket: 'siteVisitPlan',
      stageCode: 'SITE_VISIT_PLAN',
      displayLabel: STAGE_DISPLAY_LABELS.SITE_VISIT_PLAN,
      mmStageKey: 'SITE_VISIT_PLANNED',
      parentCategory: 'PIPELINE',
      isRejected: false,
      rejectionReasonCode: null,
      statusLabel: 'Active',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: hasValidActiveSiteVisit(lead, taskState),
    };
  }

  // 7. Meeting Done (Rule B & C — never downgraded by unsuccessful calls)
  if (
    outcome === 'MEETING_DONE' ||
    isMilestoneCompleted(lead?.meetingPlan) ||
    hasJourneyMilestone(lead, 'MEETING_DONE')
  ) {
    return {
      bucket: 'meetingDone',
      stageCode: 'MEETING_DONE',
      displayLabel: STAGE_DISPLAY_LABELS.MEETING_DONE,
      mmStageKey: 'MEETING_DONE',
      parentCategory: 'PIPELINE',
      isRejected: false,
      rejectionReasonCode: null,
      statusLabel: 'Active',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 8. Meeting Planned (Rule B, C & E — cancelled preserves stage, excluded from outstanding)
  if (hasStageMeetingEvidence(lead, taskState)) {
    return {
      bucket: 'meetingPlan',
      stageCode: 'MEETING_PLAN',
      displayLabel: STAGE_DISPLAY_LABELS.MEETING_PLAN,
      mmStageKey: 'MEETING_SCHEDULED',
      parentCategory: 'PIPELINE',
      isRejected: false,
      rejectionReasonCode: null,
      statusLabel: 'Active',
      isOutstandingMeeting: hasValidActiveMeeting(lead, taskState),
      isOutstandingSiteVisit: false,
    };
  }

  // 9. Details Shared (Rule B & C — never downgraded by unsuccessful calls)
  if (
    outcome === 'DETAILS_SHARED' ||
    hasJourneyMilestone(lead, 'DETAILS_SHARED')
  ) {
    return {
      bucket: 'detailsShared',
      stageCode: 'DETAILS_SHARED',
      displayLabel: STAGE_DISPLAY_LABELS.DETAILS_SHARED,
      mmStageKey: 'DETAILS_SHARED',
      parentCategory: 'PIPELINE',
      isRejected: false,
      rejectionReasonCode: null,
      statusLabel: 'Active',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 10. Untouched New Lead (Rule A)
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
      parentCategory: 'PIPELINE',
      isRejected: false,
      rejectionReasonCode: null,
      statusLabel: 'Active',
      isOutstandingMeeting: false,
      isOutstandingSiteVisit: false,
    };
  }

  // 11. Rule A: First unsuccessful or connected interaction -> Connected & Discussed
  // Never returns FOLLOW_UP / NO_ANSWER / SWITCHED_OFF / CALL_BACK_REQUESTED as Current Stage
  // and never fabricates a connected call activity or journey milestone.
  // Keep mmStageKey aligned with the actual latest interaction outcome so independent
  // workload/interaction stage breakdowns (NO_ANSWER, SWITCHED_OFF, CALL_BACK_REQUESTED)
  // remain accurate without altering Current Stage (stageCode: 'CONNECTED').
  const mmStageKey: CanonicalMmStageKey =
    outcome === 'NO_ANSWER'
      ? 'NO_ANSWER'
      : outcome === 'SWITCHED_OFF'
        ? 'SWITCHED_OFF'
        : outcome === 'CALL_BACK_REQUESTED'
          ? 'CALL_BACK_REQUESTED'
          : 'CONNECTED';
  return {
    bucket: 'connected',
    stageCode: 'CONNECTED',
    displayLabel: STAGE_DISPLAY_LABELS.CONNECTED,
    mmStageKey,
    parentCategory: 'PIPELINE',
    isRejected: false,
    rejectionReasonCode: null,
    statusLabel: 'Active',
    isOutstandingMeeting: false,
    isOutstandingSiteVisit: false,
  };
}
