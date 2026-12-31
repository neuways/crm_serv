import mongoose, { Types } from 'mongoose';
import {
  Enquiry,
  EnquiryActivity,
  FollowUpTask,
  PropertyMapping,
  formatLeadSourceLabel,
} from '../models/index.js';
import { AuthUser } from '../types/auth.types.js';
import { sanitizeErrorMessage } from '../config/db.js';
import {
  UNCONFIRMED_AUTOMATION_ENQUIRY_MATCH,
  isUnconfirmedAutomationEnquiryDoc,
} from './enquiry.service.js';
import {
  DirectoryUserNode,
  loadEmployeeDirectoryMap,
  resolveCallerHierarchyScope,
  resolveSupervisorChainForUser,
} from './hierarchy-auth.service.js';
import {
  getBusinessTimezone,
  getZonedDateTimeParts,
  zonedDateTimeToUtcDate,
} from '../utils/followUpSchedule.js';
import {
  isEnquiryDocEligibleForNewLeads,
  isQualifyingFollowUpActivityForNewLeads,
  isQualifyingFollowUpTaskForNewLeads,
} from '../utils/newLeadEligibility.js';
import {
  LeadStageTaskState,
  buildStageTaskStateMap,
  resolveCurrentOperationalStage,
} from '../utils/currentStageResolver.js';
import {
  AllLeadsExcelRow,
  LeadExportStatus,
  buildAllLeadsFilename,
  buildStyledAllLeadsWorkbook,
} from '../utils/styledExcelBuilder.js';

export const EXPORT_BATCH_SIZE = 250;

export class LeadExportHttpError extends Error {
  statusCode: number;
  code?: string;
  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.name = 'LeadExportHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const OUTCOME_DISPLAY_LABELS: Record<string, string> = {
  CONNECTED: 'Connected & Discussed',
  DETAILS_SHARED: 'Details Shared',
  NO_ANSWER: 'No Answer / Busy',
  SWITCHED_OFF: 'Switched Off / Not Reachable',
  CALL_BACK_REQUESTED: 'Call Back Requested',
  MEETING_SCHEDULED: 'Meeting Agreed',
  MEETING_DONE: 'Meeting Done',
  SITE_VISIT_PLANNED: 'Site Visit Planned',
  SITE_VISIT_COMPLETED: 'Site Visit Completed',
  NEGOTIATION: 'Negotiation',
  DEAL_DONE: 'Deal Done',
  NOT_INTERESTED: 'Not Interested',
  JUNK: 'Junk',
  DEAL_LOST: 'Deal Lost',
  BOOKED_OUTER_SIDE: 'Booked Outside',
  OTHER: 'Other',
};

const ACTIVE_TASK_STATUSES = ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] as const;

// Genuine follow-up interaction activity types (excludes assignments, duplicates, work reports, DNC, system updates)
const FOLLOW_UP_INTERACTION_TYPES = new Set<string>([
  'CALL_ATTEMPT',
  'REMARK_ADDED',
  'REMARK',
  'MEETING_PLANNED',
  'MEETING_COMPLETED',
  'MEETING_CANCELLED',
  'SITE_VISIT_PLANNED',
  'SITE_VISIT_COMPLETED',
  'SITE_VISIT_CANCELLED',
  'DEAL_COMPLETED',
  'LEAD_REJECTED',
  'DEAL_LOST',
]);

// Activity types explicitly counted for Total Follow-up Count (excludes cancellations/system events)
const COUNTED_FOLLOW_UP_ACTIVITY_TYPES = new Set<string>([
  'CALL_ATTEMPT',
  'REMARK_ADDED',
  'REMARK',
  'MEETING_PLANNED',
  'MEETING_COMPLETED',
  'SITE_VISIT_PLANNED',
  'SITE_VISIT_COMPLETED',
  'DEAL_COMPLETED',
  'LEAD_REJECTED',
  'DEAL_LOST',
]);

const CREATION_REMARK_ACTIVITY_TYPES = new Set<string>([
  'ENQUIRY_CREATED',
  'INITIAL_REMARK',
  'LEAD_CREATED',
]);

const ENQUIRY_EXPORT_PROJECTION = [
  '_id',
  'name',
  'mobile',
  'normalizedMobile',
  'email',
  'normalizedEmail',
  'source',
  'projectName',
  'requirement',
  'budgetMin',
  'budgetMax',
  'preferredLocation',
  'description',
  'remark',
  'createdById',
  'createdByName',
  'assignedTo',
  'assignedBy',
  'assignedByName',
  'assignedByRole',
  'assignmentMethod',
  'teamLeaderId',
  'managerId',
  'currentStage',
  'status',
  'isActive',
  'isDoNotContact',
  'lastFollowUpOutcome',
  'lastFollowUpAt',
  'nextFollowUpDate',
  'nextFollowUpTime',
  'nextFollowUpAt',
  'qualification',
  'journeyProgress',
  'journeyMilestones',
  'meetingPlan',
  'siteVisitPlan',
  'dealDone',
  'negotiation',
  'rejection',
  'isReEnquiry',
  'previousEnquiryId',
  'leadOrigin',
  'automationMetadata',
  'unassignedReason',
  'createdAt',
  'updatedAt',
].join(' ');

export const toIdString = (raw: unknown): string => {
  if (!raw) return '';
  if (typeof raw === 'string') return raw.trim();
  if (raw instanceof Types.ObjectId) return raw.toString();
  const obj = raw as { _id?: unknown; id?: unknown; toHexString?: () => string; toString?: () => string };
  if (typeof obj.toHexString === 'function') return obj.toHexString();
  if (obj._id && obj._id !== raw) return toIdString(obj._id);
  if (typeof obj.id === 'string' && obj.id.trim()) return obj.id.trim();
  if (typeof obj.toString === 'function') {
    const str = obj.toString();
    return str && str !== '[object Object]' ? str : '';
  }
  return '';
};

export const toValidDate = (raw: unknown): Date | null => {
  if (!raw) return null;
  const d = raw instanceof Date ? raw : new Date(raw as string | number);
  return isNaN(d.getTime()) ? null : d;
};

const escapeRegex = (raw: string): string =>
  raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function formatOutcomeLabel(outcome?: string | null): string {
  if (!outcome || typeof outcome !== 'string') return '';
  const upper = outcome.trim().toUpperCase();
  if (!upper) return '';
  return (
    OUTCOME_DISPLAY_LABELS[upper] ||
    upper
      .toLowerCase()
      .split('_')
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  );
}

/**
 * Masks customer mobile number strictly for roles not authorized to receive full numbers (SALES).
 */
export function maskMobileForSalesExport(rawMobile?: string | null): string {
  if (!rawMobile) return '';
  const trimmed = String(rawMobile).trim();
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length <= 4) return 'XXXX';
  const last4 = digits.slice(-4);
  const maskedBody = 'X'.repeat(Math.max(4, digits.length - 4));
  return trimmed.startsWith('+') ? `+${maskedBody}${last4}` : `${maskedBody}${last4}`;
}

/**
 * Scrubs accidental raw mobile numbers and email addresses from free-text remarks
 * when exporting for SALES so masking rules cannot be bypassed via nested text.
 */
export function scrubContactDetailsForSales(
  text: string,
  rawMobile?: string | null,
  rawEmail?: string | null,
): string {
  if (!text) return text;
  let cleaned = text;
  if (rawMobile) {
    const digits = String(rawMobile).replace(/\D/g, '');
    const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
    if (last10.length >= 7) {
      const pattern = new RegExp(
        `(?:\\+?91[\\s\\-]*)?${last10.split('').join('[\\s\\-]*')}`,
        'g',
      );
      cleaned = cleaned.replace(pattern, '[Hidden Contact]');
    }
  }
  cleaned = cleaned.replace(
    /(?:(?:\+91|91|0)[-\s.]*)?[6-9]\d{4}[-\s.]*\d{5}\b/g,
    '[Hidden Contact]',
  );
  cleaned = cleaned.replace(
    /(?:(?:\+91|91|0)[-\s.]*)?[6-9]\d{2}[-\s.]*\d{3}[-\s.]*\d{4}\b/g,
    '[Hidden Contact]',
  );
  if (rawEmail && rawEmail.trim()) {
    cleaned = cleaned.replace(
      new RegExp(escapeRegex(rawEmail.trim()), 'gi'),
      '[Hidden Email]',
    );
  }
  cleaned = cleaned.replace(
    /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g,
    '[Hidden Email]',
  );
  return cleaned;
}

const PURE_BOILERPLATE_PATTERNS: readonly RegExp[] = [
  /^Logged quick (?:call|whatsapp|email|meeting|site[\s_-]*visit|other) attempt\s*:.*$/i,
  /^Scheduled callback\s*:\s*Logged quick .*$/i,
  /^System initialized pending follow-up task(?:\s*\(Bulk Upload\))?\.?$/i,
  /^Enquiry (?:automatically |self-)?assigned to .+$/i,
  /^Enquiry reassigned (?:from .+ )?to .+$/i,
  /^Status changed from (?:ACTIVE|CLOSED) to (?:ACTIVE|CLOSED)(?:\.\s*Reason:.*)?$/i,
  /^Bulk upload detected duplicate row\s*:.*$/i,
  /^Do Not Contact (?:enabled|revoked)\s*:.*$/i,
  /^Meeting planned \([^)]*\)\s+on\s+\S+(?:\s+\S+(?:\s*(?:AM|PM))?)?\.?$/i,
  /^Site visit planned \([^)]*\)\s+at\s+.+\s+on\s+\S+(?:\s+\S+(?:\s*(?:AM|PM))?)?\.?$/i,
  /^Task status (?:changed|updated)\b.*$/i,
  /^\[Daily Work Report\].*$/i,
  /^\[Admin Journey Correction\].*$/i,
  /^Duplicate enquiry reopened as new lead.*$/i,
  /^No previous remarks?\.?$/i,
];

/**
 * Extracts only the employee-entered manual remark from an activity note.
 * Strips system-generated prefixes like "[Quick Log: CALL | Details Shared (2m 15s)]"
 * and rejects known autogenerated boilerplate. Preserves Hindi/Unicode/special characters.
 * Returns null if no manual remark exists.
 */
export function extractManualFollowUpRemark(
  rawNote: string | null | undefined,
): string | null {
  if (!rawNote || typeof rawNote !== 'string') return null;
  let cleaned = rawNote.trim();
  if (!cleaned) return null;

  // Strip Quick Log prefix (with optional duration suffix), repeatable if ever nested
  cleaned = cleaned.replace(/^\[Quick Log:[^\]]*\]\s*/i, '').trim();

  // Extract manual remark from Lead Rejected / Deal Lost structured notes
  const rejMatch = /^(?:\[Lead Rejected \/ Lost\]|Lead marked as Rejected\.|\[Deal Lost\]|Opportunity marked as Deal Lost\.)[\s\S]*?(?:\|\s*|\s+)Remarks:\s*([\s\S]+)$/i.exec(
    cleaned,
  );
  if (rejMatch && rejMatch[1]) {
    cleaned = rejMatch[1].trim();
  }

  // Strip Meeting planned (...): <manual remark> prefix when followed by colon
  const meetingWithNote = /^Meeting planned \([^)]*\)\s*:\s*([\s\S]+)$/i.exec(cleaned);
  if (meetingWithNote && meetingWithNote[1]) {
    cleaned = meetingWithNote[1].trim();
  }

  // Strip Site visit planned (...): <manual remark> prefix when followed by colon
  const visitWithNote = /^Site visit planned \([^)]*\)\s*:\s*([\s\S]+)$/i.exec(cleaned);
  if (visitWithNote && visitWithNote[1]) {
    cleaned = visitWithNote[1].trim();
  }

  // Strip Scheduled callback: prefix if followed by manual text
  const callbackWithNote = /^Scheduled callback\s*:\s*([\s\S]+)$/i.exec(cleaned);
  if (callbackWithNote && callbackWithNote[1]) {
    cleaned = callbackWithNote[1].trim();
  }

  // Strip Arrangement: ... | prefix from siteVisitPlan remarks
  cleaned = cleaned.replace(/^Arrangement:\s*[^|]+\|\s*/i, '').trim();

  if (!cleaned) return null;

  for (const pattern of PURE_BOILERPLATE_PATTERNS) {
    if (pattern.test(cleaned)) {
      return null;
    }
  }

  return cleaned;
}

/**
 * Resolves the Lead Creation Remark strictly from initial creation sources
 * (creation activity -> enquiry.description -> non-automated enquiry.remark).
 * Never substitutes subsequent follow-up remarks.
 */
export function resolveLeadCreationRemark(
  enquiry: any,
  activities: any[],
): string {
  // 1. Explicit initial creation activity if recorded
  const createdTimeMs = toValidDate(enquiry?.createdAt)?.getTime() ?? 0;
  const creationAct = activities.find((act) => {
    const type = String(act?.type || '').toUpperCase();
    if (CREATION_REMARK_ACTIVITY_TYPES.has(type)) return true;
    if (act?.metadata?.isInitialRemark === true) return true;
    if (act?.metadata?.source === 'CREATE' && (type === 'REMARK_ADDED' || type === 'REMARK')) {
      return true;
    }
    return false;
  });
  if (creationAct?.note) {
    const extracted = extractManualFollowUpRemark(String(creationAct.note));
    if (extracted) return extracted;
  }

  // 2. Check immutable/creation description field (used by Bulk Import & enquiry forms)
  if (typeof enquiry?.description === 'string' && enquiry.description.trim()) {
    const cleanedDesc = extractManualFollowUpRemark(enquiry.description);
    if (cleanedDesc) return cleanedDesc;
  }

  // 3. Check enquiry.remark strictly if it is NOT a quick log / automated follow-up string
  if (typeof enquiry?.remark === 'string' && enquiry.remark.trim()) {
    const raw = enquiry.remark.trim();
    const isFollowUpPrefix = /^\[Quick Log:/i.test(raw);
    if (!isFollowUpPrefix) {
      const cleanedRemark = extractManualFollowUpRemark(raw);
      if (cleanedRemark) return cleanedRemark;
    }
  }

  // 4. Fallback: earliest non-system REMARK activity recorded within 10s of creation (legacy records)
  if (createdTimeMs > 0) {
    const earliest = [...activities]
      .filter((act) => {
        if (act?.isSystem || act?.actorRole === 'SYSTEM') return false;
        const type = String(act?.type || '').toUpperCase();
        if (type !== 'REMARK_ADDED' && type !== 'REMARK') return false;
        if (act?.metadata?.isQuickLog === true) return false;
        const actMs = toValidDate(act?.createdAt)?.getTime() ?? 0;
        return actMs > 0 && Math.abs(actMs - createdTimeMs) <= 10_000;
      })
      .sort(
        (a, b) =>
          (toValidDate(a?.createdAt)?.getTime() ?? 0) -
          (toValidDate(b?.createdAt)?.getTime() ?? 0),
      )[0];
    if (earliest?.note) {
      const cleaned = extractManualFollowUpRemark(String(earliest.note));
      if (cleaned) return cleaned;
    }
  }

  return 'Not Recorded';
}

function isDealDoneDoc(enquiry: any): boolean {
  const stageUpper = String(enquiry?.currentStage || '').trim().toUpperCase();
  const isStageDealDone = stageUpper === 'DEAL_DONE' || stageUpper === '04. DEAL DONE';
  const hasClosure = Boolean(
    enquiry?.rejection?.closureType &&
      ['REJECTED', 'DEAL_LOST', 'JUNK', 'BOOKED_OUTER_SIDE'].includes(
        String(enquiry.rejection.closureType).toUpperCase(),
      ),
  );
  return (
    !hasClosure &&
    enquiry?.status !== 'CLOSED' &&
    (enquiry?.dealDone?.isConfirmed === true || isStageDealDone)
  );
}

/**
 * Resolves authoritative Lead Status respecting existing status precedence and DNC restrictions.
 */
export function resolveAuthoritativeLeadStatus(enquiry: any): LeadExportStatus {
  if (enquiry?.isDoNotContact === true) {
    return 'DNC';
  }
  if (isDealDoneDoc(enquiry)) {
    return 'DEAL DONE';
  }
  const closureType = String(enquiry?.rejection?.closureType || '').trim().toUpperCase();
  const hasRejectionReason = Boolean(
    typeof enquiry?.rejection?.reason === 'string' && enquiry.rejection.reason.trim(),
  );
  if (
    enquiry?.status === 'CLOSED' ||
    enquiry?.isActive === false ||
    hasRejectionReason ||
    Boolean(closureType)
  ) {
    if (closureType === 'DEAL_LOST') return 'DEAL LOST';
    if (closureType === 'JUNK') return 'JUNK';
    if (closureType === 'BOOKED_OUTER_SIDE') return 'BOOKED OUTSIDE';
    if (closureType === 'REJECTED' || hasRejectionReason) return 'REJECTED';
    return 'INACTIVE';
  }
  if (String(enquiry?.status || '').trim().toUpperCase() === 'PENDING') {
    return 'PENDING';
  }
  return 'ACTIVE';
}

/**
 * Resolves authoritative human-readable Current Stage strictly by delegating to
 * the single CRM operational stage resolver (`src/utils/currentStageResolver.ts`).
 *
 * Guarantees exact Website === Excel parity:
 * - Never outputs generic "Follow-up", "Meeting Completed", or "Site Visit Completed".
 * - Preserves exact 9 sales stages (mapping NEW_LEAD -> "New Lead" for Excel readability).
 * - Displays specific rejection reasons (Junk, Not Interested, Deal Lost, Booked Other,
 *   Booked by Someone), falling back to "Rejected" only for legacy records without a reason.
 */
export function resolveAuthoritativeCurrentStage(
  enquiry: any,
  hasFollowUpHistory = false,
  options?: {
    isUntouchedNewLead?: boolean;
    taskState?: LeadStageTaskState;
  },
): string {
  const isUntouchedNewLead =
    options?.isUntouchedNewLead ??
    (!hasFollowUpHistory &&
      isEnquiryDocEligibleForNewLeads(enquiry, {
        isUnconfirmedAutomation: isUnconfirmedAutomationEnquiryDoc,
      }));

  const resolved = resolveCurrentOperationalStage(enquiry, {
    isUntouchedNewLead,
    taskState: options?.taskState,
  });

  if (
    enquiry?.isActive === false &&
    resolved.stageCode !== 'DEAL_DONE' &&
    resolved.stageCode !== 'DNC' &&
    !resolved.isRejected
  ) {
    return 'Inactive';
  }

  if (resolved.stageCode === 'NEW_LEAD') {
    return 'New Lead';
  }

  return resolved.displayLabel;
}

function formatPlanDateLabel(
  dateStr?: string | Date | null,
  timeStr?: string | null,
  businessTz: string = getBusinessTimezone(),
): string {
  const dt = zonedDateTimeToUtcDate(dateStr, timeStr, businessTz) || toValidDate(dateStr);
  if (!dt) {
    return [dateStr ? String(dateStr).trim() : '', timeStr ? String(timeStr).trim() : '']
      .filter(Boolean)
      .join(' ');
  }
  const p = getZonedDateTimeParts(dt, businessTz);
  const dd = String(p.day).padStart(2, '0');
  const mm = String(p.month).padStart(2, '0');
  const mer = p.hour >= 12 ? 'PM' : 'AM';
  const h12 = String(p.hour % 12 === 0 ? 12 : p.hour % 12).padStart(2, '0');
  const min = String(p.minute).padStart(2, '0');
  return `${dd}/${mm}/${p.year} ${h12}:${min} ${mer}`;
}

export function formatPlanStatus(
  plan: any,
  kind: 'MEETING' | 'SITE_VISIT',
  businessTz: string = getBusinessTimezone(),
): string {
  if (!plan || typeof plan !== 'object') return 'Not Scheduled';
  const statusUpper = String(plan.status || '').trim().toUpperCase();
  if (plan.isCancelled === true || statusUpper === 'CANCELLED') {
    const reason =
      typeof plan.cancellationReason === 'string' && plan.cancellationReason.trim()
        ? ` (${plan.cancellationReason.trim()})`
        : '';
    return `Cancelled${reason}`;
  }
  if (plan.isCompleted === true || statusUpper === 'COMPLETED') {
    return 'Completed';
  }
  const dateVal = kind === 'MEETING' ? plan.meetingDate : plan.siteVisitDate;
  const timeVal = kind === 'MEETING' ? plan.meetingTime : plan.siteVisitTime;
  if (dateVal) {
    const label = formatPlanDateLabel(dateVal, timeVal, businessTz);
    return label ? `Scheduled (${label})` : 'Scheduled';
  }
  return 'Not Scheduled';
}

function getOutcomeFromActivity(act: any): string | null {
  const raw = typeof act?.outcome === 'string' ? act.outcome.trim().toUpperCase() : '';
  if (raw) return raw;
  const metaOutcome =
    typeof act?.metadata?.outcome === 'string'
      ? act.metadata.outcome.trim().toUpperCase()
      : '';
  if (metaOutcome) return metaOutcome;
  const type = String(act?.type || '').toUpperCase();
  if (type === 'MEETING_PLANNED') return 'MEETING_SCHEDULED';
  if (type === 'MEETING_COMPLETED') return 'MEETING_DONE';
  if (type === 'SITE_VISIT_PLANNED') return 'SITE_VISIT_PLANNED';
  if (type === 'SITE_VISIT_COMPLETED') return 'SITE_VISIT_COMPLETED';
  if (type === 'DEAL_COMPLETED') return 'DEAL_DONE';
  if (type === 'DEAL_LOST') return 'DEAL_LOST';
  if (type === 'LEAD_REJECTED') return 'NOT_INTERESTED';
  return null;
}

function sortActivitiesNewestFirst(activities: any[]): any[] {
  return [...activities].sort((a, b) => {
    const ta = toValidDate(a?.createdAt)?.getTime() ?? 0;
    const tb = toValidDate(b?.createdAt)?.getTime() ?? 0;
    if (tb !== ta) return tb - ta;
    return toIdString(b?._id ?? b?.id).localeCompare(toIdString(a?._id ?? a?.id));
  });
}

function isValidFollowUpActivity(act: any): boolean {
  if (!act || typeof act !== 'object') return false;
  if (act.isSystem === true) return false;
  if (String(act.actorRole || '').toUpperCase() === 'SYSTEM') return false;
  const type = String(act.type || '').toUpperCase();
  if (!FOLLOW_UP_INTERACTION_TYPES.has(type)) return false;
  if (act.metadata?.isInitialRemark === true) return false;
  return true;
}

export interface LeadFollowUpSnapshot {
  latestOutcomeLabel: string;
  latestRemark: string;
  lastFollowUpAt: Date | null;
  nextFollowUpAt: Date | null;
  totalFollowUpCount: number;
  lastUpdatedBy: string | null;
}

/**
 * Computes authoritative follow-up fields for a single lead using its Enquiry document,
 * all EnquiryActivity records, and all FollowUpTask records (deduplicating overlaps).
 */
export function computeLeadFollowUpSnapshot(
  enquiry: any,
  activities: any[],
  tasks: any[],
  businessTz: string = getBusinessTimezone(),
): LeadFollowUpSnapshot {
  const sortedActs = sortActivitiesNewestFirst(activities);
  const validFollowUpActs = sortedActs.filter(isValidFollowUpActivity);
  const completedTasks = tasks
    .filter((t) => String(t?.status || '').toUpperCase() === 'COMPLETED')
    .sort((a, b) => {
      const ta = toValidDate(a?.completedAt || a?.statusChangedAt || a?.updatedAt || a?.followUpDate)?.getTime() ?? 0;
      const tb = toValidDate(b?.completedAt || b?.statusChangedAt || b?.updatedAt || b?.followUpDate)?.getTime() ?? 0;
      if (tb !== ta) return tb - ta;
      return toIdString(b?._id ?? b?.id).localeCompare(toIdString(a?._id ?? a?.id));
    });

  // Collect task IDs already linked to a genuine activity to avoid double counting
  const linkedTaskIds = new Set<string>();
  const actMinuteOutcomeKeys = new Set<string>();
  for (const act of validFollowUpActs) {
    const meta = act.metadata || {};
    const tid1 = toIdString(meta.completedTaskId);
    const tid2 = toIdString(meta.followUpId);
    if (tid1) linkedTaskIds.add(tid1);
    if (tid2) linkedTaskIds.add(tid2);
    const actTs = toValidDate(act.createdAt)?.getTime() ?? 0;
    const actOut = getOutcomeFromActivity(act) || '';
    if (actTs > 0 && actOut) {
      actMinuteOutcomeKeys.add(`${Math.floor(actTs / 60_000)}::${actOut}`);
    }
  }

  // Deduplicated count of genuine completed/logged follow-up interactions
  const countedActIds = new Set<string>();
  let totalFollowUpCount = 0;
  for (const act of validFollowUpActs) {
    const type = String(act.type || '').toUpperCase();
    if (!COUNTED_FOLLOW_UP_ACTIVITY_TYPES.has(type)) continue;
    const aid = toIdString(act._id ?? act.id) || `idx:${totalFollowUpCount}:${act.createdAt}`;
    if (countedActIds.has(aid)) continue;
    countedActIds.add(aid);
    totalFollowUpCount += 1;
  }

  const countedTaskIds = new Set<string>();
  for (const task of completedTasks) {
    const tid = toIdString(task._id ?? task.id);
    if (tid && (linkedTaskIds.has(tid) || countedTaskIds.has(tid))) continue;
    const taskTs =
      toValidDate(task.completedAt || task.statusChangedAt || task.followUpDate)?.getTime() ?? 0;
    const taskOut = String(task.outcome || '').trim().toUpperCase();
    if (taskTs > 0 && taskOut && actMinuteOutcomeKeys.has(`${Math.floor(taskTs / 60_000)}::${taskOut}`)) {
      continue;
    }
    if (tid) countedTaskIds.add(tid);
    totalFollowUpCount += 1;
  }

  // Most recent genuine interaction (activity vs unlinked completed task)
  const newestAct = validFollowUpActs[0] || null;
  const newestActTs = newestAct ? toValidDate(newestAct.createdAt) : null;
  const newestTask = completedTasks[0] || null;
  const newestTaskTs = newestTask
    ? toValidDate(newestTask.completedAt || newestTask.statusChangedAt || newestTask.followUpDate)
    : null;

  const useTaskAsLatest =
    Boolean(newestTask) &&
    (!newestActTs || (newestTaskTs && newestTaskTs.getTime() > newestActTs.getTime()));

  let latestOutcomeCode: string | null = null;
  let latestRemark = 'Not Recorded';
  let lastFollowUpAt: Date | null = null;

  if (useTaskAsLatest && newestTask) {
    latestOutcomeCode =
      (typeof newestTask.outcome === 'string' && newestTask.outcome.trim().toUpperCase()) ||
      (typeof enquiry?.lastFollowUpOutcome === 'string' && enquiry.lastFollowUpOutcome.trim().toUpperCase()) ||
      null;
    lastFollowUpAt = newestTaskTs;
    latestRemark = extractManualFollowUpRemark(newestTask.notes) || 'Not Recorded';
  } else if (newestAct) {
    latestOutcomeCode =
      getOutcomeFromActivity(newestAct) ||
      (typeof enquiry?.lastFollowUpOutcome === 'string' && enquiry.lastFollowUpOutcome.trim().toUpperCase()) ||
      null;
    lastFollowUpAt = newestActTs;
    // STRICT RULE (Phase 5): If the SINGLE latest interaction has no manual remark,
    // display "Not Recorded" instead of walking back to show an older remark.
    latestRemark = extractManualFollowUpRemark(newestAct.note) || 'Not Recorded';
  } else {
    // No activity/task rows — fall back only to authoritative Enquiry follow-up metadata
    latestOutcomeCode =
      typeof enquiry?.lastFollowUpOutcome === 'string' && enquiry.lastFollowUpOutcome.trim()
        ? enquiry.lastFollowUpOutcome.trim().toUpperCase()
        : null;
    lastFollowUpAt = toValidDate(enquiry?.lastFollowUpAt);
    latestRemark = 'Not Recorded';
  }

  // Authoritative pending actionable Next Follow-up Date & Time
  const status = resolveAuthoritativeLeadStatus(enquiry);
  const isTerminalClosed =
    status === 'REJECTED' ||
    status === 'DEAL LOST' ||
    status === 'JUNK' ||
    status === 'BOOKED OUTSIDE' ||
    status === 'DEAL DONE' ||
    status === 'DNC' ||
    status === 'INACTIVE';

  let nextFollowUpAt: Date | null = null;

  if (!isTerminalClosed) {
    const actionableTasks = tasks.filter((t) =>
      ACTIVE_TASK_STATUSES.includes(String(t?.status || '').toUpperCase() as any),
    );
    const nonInitialTasks = actionableTasks.filter((t) => t?.isInitialTask !== true);
    const candidateTasks = nonInitialTasks.length > 0 ? nonInitialTasks : actionableTasks;

    if (candidateTasks.length > 0) {
      let bestMs = Number.POSITIVE_INFINITY;
      let bestDate: Date | null = null;
      for (const task of candidateTasks) {
        if (!task?.followUpDate) continue;
        const resolved =
          zonedDateTimeToUtcDate(task.followUpDate, task.followUpTime, businessTz) ||
          toValidDate(task.followUpDate);
        if (resolved && resolved.getTime() < bestMs) {
          bestMs = resolved.getTime();
          bestDate = resolved;
        }
      }
      nextFollowUpAt = bestDate;
    } else if (
      enquiry?.meetingPlan?.meetingDate &&
      !enquiry.meetingPlan.isCancelled &&
      enquiry.meetingPlan.status !== 'CANCELLED' &&
      !enquiry.meetingPlan.isCompleted &&
      enquiry.meetingPlan.status !== 'COMPLETED'
    ) {
      nextFollowUpAt =
        zonedDateTimeToUtcDate(
          enquiry.meetingPlan.meetingDate,
          enquiry.meetingPlan.meetingTime,
          businessTz,
        ) || toValidDate(enquiry.meetingPlan.meetingDate);
    } else if (
      enquiry?.siteVisitPlan?.siteVisitDate &&
      !enquiry.siteVisitPlan.isCancelled &&
      enquiry.siteVisitPlan.status !== 'CANCELLED' &&
      !enquiry.siteVisitPlan.isCompleted &&
      enquiry.siteVisitPlan.status !== 'COMPLETED'
    ) {
      nextFollowUpAt =
        zonedDateTimeToUtcDate(
          enquiry.siteVisitPlan.siteVisitDate,
          enquiry.siteVisitPlan.siteVisitTime,
          businessTz,
        ) || toValidDate(enquiry.siteVisitPlan.siteVisitDate);
    } else if (tasks.length === 0 && enquiry?.nextFollowUpDate) {
      // Legacy fallback only when no FollowUpTask records exist at all (never revive cancelled tasks)
      nextFollowUpAt =
        zonedDateTimeToUtcDate(
          enquiry.nextFollowUpDate,
          enquiry.nextFollowUpTime,
          businessTz,
        ) || toValidDate(enquiry.nextFollowUpDate);
    }
  }

  const latestAnyAct = sortedActs[0] || null;
  const lastUpdatedBy =
    (typeof latestAnyAct?.performedByName === 'string' && latestAnyAct.performedByName.trim()) ||
    (typeof latestAnyAct?.createdByName === 'string' && latestAnyAct.createdByName.trim()) ||
    (typeof enquiry?.rejection?.rejectedByName === 'string' &&
      enquiry.rejection.rejectedByName.trim()) ||
    (typeof enquiry?.negotiation?.updatedByName === 'string' &&
      enquiry.negotiation.updatedByName.trim()) ||
    null;

  return {
    latestOutcomeLabel: formatOutcomeLabel(latestOutcomeCode),
    latestRemark,
    lastFollowUpAt,
    nextFollowUpAt,
    totalFollowUpCount,
    lastUpdatedBy,
  };
}

function formatRejectionReason(enquiry: any): string {
  const rej = enquiry?.rejection;
  if (!rej) return '';
  const reason = typeof rej.reason === 'string' ? rej.reason.trim() : '';
  const remarks = typeof rej.remarks === 'string' ? rej.remarks.trim() : '';
  if (!reason && !remarks) return '';
  if (reason && remarks && remarks.toLowerCase() !== reason.toLowerCase()) {
    const cleaned = extractManualFollowUpRemark(remarks);
    if (cleaned && cleaned.toLowerCase() !== reason.toLowerCase()) {
      return `${reason} - ${cleaned}`;
    }
  }
  return reason || remarks;
}

/**
 * Pure row mapper converting authorized enquiries + related activities/tasks into
 * exact 30-column AllLeadsExcelRow records with strict role-based mobile masking.
 */
export function buildLeadExportRows(params: {
  enquiries: any[];
  activitiesByEnquiry: Map<string, any[]>;
  tasksByEnquiry: Map<string, any[]>;
  directoryMap: Map<string, DirectoryUserNode>;
  actorRole: AuthUser['role'];
  businessTz?: string;
}): AllLeadsExcelRow[] {
  const {
    enquiries,
    activitiesByEnquiry,
    tasksByEnquiry,
    directoryMap,
    actorRole,
    businessTz = getBusinessTimezone(),
  } = params;
  const shouldMaskMobile = actorRole === 'SALES';
  const seenIds = new Set<string>();
  const enquiryById = new Map<string, any>();
  const stageTasksFlat: any[] = [];
  for (const enq of enquiries) {
    const eid = toIdString(enq?._id ?? enq?.id);
    if (!eid || enquiryById.has(eid)) continue;
    enquiryById.set(eid, enq);
    for (const task of tasksByEnquiry.get(eid) || []) {
      const purpose = String(task?.purpose || '').trim().toUpperCase();
      if (purpose === 'MEETING' || purpose === 'SITE_VISIT') {
        stageTasksFlat.push(task);
      }
    }
  }
  const stageTaskStateByLead = buildStageTaskStateMap(stageTasksFlat, enquiryById);
  const rows: AllLeadsExcelRow[] = [];

  for (const enq of enquiries) {
    const eid = toIdString(enq?._id ?? enq?.id);
    if (!eid || seenIds.has(eid)) continue;
    seenIds.add(eid);

    const acts = activitiesByEnquiry.get(eid) || [];
    const tasks = tasksByEnquiry.get(eid) || [];
    const snap = computeLeadFollowUpSnapshot(enq, acts, tasks, businessTz);

    const assignedId = toIdString(enq.assignedTo);
    const createdById = toIdString(enq.createdById);
    const assignedById = toIdString(enq.assignedBy);

    const chain = assignedId
      ? resolveSupervisorChainForUser(assignedId, directoryMap)
      : { user: null, teamLeader: null, manager: null };

    const assignedAgentName =
      (typeof enq.assignedTo === 'object' && enq.assignedTo?.name) ||
      chain.user?.name ||
      (assignedId ? 'Assigned Employee' : 'Unassigned');

    const explicitTlNode = toIdString(enq.teamLeaderId)
      ? directoryMap.get(toIdString(enq.teamLeaderId))
      : null;
    const explicitMgrNode = toIdString(enq.managerId)
      ? directoryMap.get(toIdString(enq.managerId))
      : null;

    const teamLeaderName =
      chain.teamLeader?.name ||
      (explicitTlNode?.role === 'TEAM_LEADER' ? explicitTlNode.name : '') ||
      '';
    const reportingManagerName =
      chain.manager?.name ||
      (explicitMgrNode?.role === 'MANAGER' ? explicitMgrNode.name : '') ||
      '';

    const createdByName =
      (typeof enq.createdByName === 'string' && enq.createdByName.trim()) ||
      directoryMap.get(createdById)?.name ||
      'Not Recorded';

    const assignedByName =
      (typeof enq.assignedByName === 'string' && enq.assignedByName.trim()) ||
      directoryMap.get(assignedById)?.name ||
      (enq.assignmentMethod === 'ROUND_ROBIN'
        ? 'System (Round Robin)'
        : assignedId
          ? 'Not Recorded'
          : 'Unassigned');

    const rawMobile = typeof enq.mobile === 'string' ? enq.mobile.trim() : '';
    const rawEmail = typeof enq.email === 'string' ? enq.email.trim() : '';
    const exportedMobile = shouldMaskMobile
      ? maskMobileForSalesExport(rawMobile || enq.normalizedMobile)
      : rawMobile || enq.normalizedMobile || '';

    let creationRemark = resolveLeadCreationRemark(enq, acts);
    let latestRemark = snap.latestRemark;
    let rejectionReason = formatRejectionReason(enq);

    if (shouldMaskMobile) {
      creationRemark = scrubContactDetailsForSales(creationRemark, rawMobile, rawEmail);
      latestRemark = scrubContactDetailsForSales(latestRemark, rawMobile, rawEmail);
      rejectionReason = scrubContactDetailsForSales(rejectionReason, rawMobile, rawEmail);
    }

    const minBudget =
      typeof enq.budgetMin === 'number' && Number.isFinite(enq.budgetMin) && enq.budgetMin >= 0
        ? enq.budgetMin
        : null;
    const maxBudget =
      typeof enq.budgetMax === 'number' && Number.isFinite(enq.budgetMax) && enq.budgetMax >= 0
        ? enq.budgetMax
        : null;

    const leadStatus = resolveAuthoritativeLeadStatus(enq);
    const hasQualifyingActivity = acts.some(isQualifyingFollowUpActivityForNewLeads);
    const hasQualifyingTask = tasks.some(isQualifyingFollowUpTaskForNewLeads);
    const isUntouchedNewLead =
      isEnquiryDocEligibleForNewLeads(enq, {
        isUnconfirmedAutomation: isUnconfirmedAutomationEnquiryDoc,
      }) &&
      !hasQualifyingActivity &&
      !hasQualifyingTask;
    const hasFollowUpHistory =
      hasQualifyingActivity ||
      hasQualifyingTask ||
      snap.totalFollowUpCount > 0 ||
      Boolean(snap.lastFollowUpAt);
    const currentStage = resolveAuthoritativeCurrentStage(enq, hasFollowUpHistory, {
      isUntouchedNewLead,
      taskState: stageTaskStateByLead.get(eid),
    });
    const lastUpdatedBy =
      snap.lastUpdatedBy ||
      (assignedByName !== 'Unassigned' && assignedByName !== 'Not Recorded'
        ? assignedByName
        : createdByName);

    rows.push({
      srNo: rows.length + 1,
      leadId: eid,
      leadName: typeof enq.name === 'string' ? enq.name.trim() : '',
      mobileNumber: exportedMobile,
      emailAddress: shouldMaskMobile ? '' : rawEmail,
      leadSource: (() => {
        const base = formatLeadSourceLabel(enq.source) || '';
        const meta = (enq as any).automationMetadata;
        const engine = typeof meta?.searchEngine === 'string' ? meta.searchEngine.trim() : '';
        if (engine) {
          const providerLabel =
            base ||
            (typeof meta?.provider === 'string' && meta.provider.toLowerCase() === 'serpapi'
              ? 'SerpApi'
              : meta?.provider || 'Automation');
          return `${providerLabel} · ${engine}`;
        }
        return base;
      })(),
      interestedProject:
        (typeof enq.projectName === 'string' && enq.projectName.trim()) ||
        (typeof enq.siteVisitPlan?.projectName === 'string' &&
          enq.siteVisitPlan.projectName.trim()) ||
        (typeof enq.dealDone?.project === 'string' && enq.dealDone.project.trim()) ||
        '',
      requirement:
        (typeof enq.requirement === 'string' && enq.requirement.trim()) ||
        (typeof enq.dealDone?.propertyType === 'string' &&
          enq.dealDone.propertyType.trim()) ||
        '',
      minimumBudget: minBudget,
      maximumBudget: maxBudget,
      preferredLocation:
        typeof enq.preferredLocation === 'string' ? enq.preferredLocation.trim() : '',
      createdBy: createdByName,
      createdAt: toValidDate(enq.createdAt),
      assignedAgent: assignedAgentName,
      assignedBy: assignedByName,
      teamLeader: teamLeaderName,
      reportingManager: reportingManagerName,
      currentStage,
      leadStatus,
      leadCreationRemark: creationRemark,
      latestFollowUpOutcome: snap.latestOutcomeLabel,
      latestFollowUpRemark: latestRemark,
      lastFollowUpAt: snap.lastFollowUpAt,
      nextFollowUpAt: snap.nextFollowUpAt,
      totalFollowUpCount: snap.totalFollowUpCount,
      meetingStatus: formatPlanStatus(enq.meetingPlan, 'MEETING', businessTz),
      siteVisitStatus: formatPlanStatus(enq.siteVisitPlan, 'SITE_VISIT', businessTz),
      rejectionReason,
      lastUpdatedBy,
      lastUpdatedAt: toValidDate(enq.updatedAt),
    });
  }

  return rows;
}

export class LeadExportService {
  /**
   * Builds the strict server-side MongoDB authorization filter for exporting ALL
   * authorized company leads across every status (ACTIVE, CLOSED, DEAL_DONE, DNC, Inactive,
   * Assigned, Unassigned) without applying any frontend UI filters.
   * Restricted strictly to ADMIN.
   */
  async buildAuthorizedExportFilter(
    actor: AuthUser,
    directoryMap?: Map<string, DirectoryUserNode>,
  ): Promise<{
    filter: Record<string, any>;
    directoryMap: Map<string, DirectoryUserNode>;
  }> {
    if (!actor || !actor.id || !Types.ObjectId.isValid(actor.id)) {
      throw new LeadExportHttpError(401, 'Authenticated user identity is required.', 'UNAUTHORIZED');
    }

    if (actor.role !== 'ADMIN') {
      throw new LeadExportHttpError(
        403,
        'Only Administrators are authorized to export leads.',
        'FORBIDDEN',
      );
    }

    const scope = await resolveCallerHierarchyScope(actor, {
      includeInactiveForAdmin: true,
    });
    const byId = directoryMap || scope.byId;

    // Exclude soft-deleted, archived, duplicate-marker, and unconfirmed legacy automation records
    // while preserving genuinely assigned, interacted, or converted automation-origin CRM enquiries.
    const baseFilter: Record<string, any> = {
      isDeleted: { $ne: true },
      isArchived: { $ne: true },
      isDuplicate: { $ne: true },
      $nor: [UNCONFIRMED_AUTOMATION_ENQUIRY_MATCH],
    };

    return { filter: baseFilter, directoryMap: byId };
  }

  /**
   * Fetches all authorized enquiries using deterministic keyset batching (no silent truncation,
   * no duplicate/skipped rows between batches), batch-loads activities and tasks (no N+1),
   * builds styled .xlsx workbook, and records a PII-free audit event.
   */
  async exportAllLeads(
    actor: AuthUser,
    options?: { referenceNow?: Date },
  ): Promise<{ buffer: Buffer; filename: string; exportedCount: number }> {
    if (!actor || !actor.id) {
      throw new LeadExportHttpError(401, 'Authentication required.', 'UNAUTHORIZED');
    }

    if (actor.role !== 'ADMIN') {
      throw new LeadExportHttpError(
        403,
        'Only Administrators are authorized to export leads.',
        'FORBIDDEN',
      );
    }

    const now = options?.referenceNow ?? new Date();
    const businessTz = getBusinessTimezone();

    let directoryMap: Map<string, DirectoryUserNode>;
    let exportFilter: Record<string, any>;

    try {
      directoryMap = await loadEmployeeDirectoryMap();
      const built = await this.buildAuthorizedExportFilter(actor, directoryMap);
      exportFilter = built.filter;
      directoryMap = built.directoryMap;
    } catch (err) {
      if (err instanceof LeadExportHttpError) throw err;
      throw new LeadExportHttpError(
        503,
        `Unable to verify export authorization right now: ${sanitizeErrorMessage(err)}`,
        'EXPORT_AUTH_UNAVAILABLE',
      );
    }

    const hasRealDb =
      mongoose.connection.readyState === 1 &&
      Boolean((mongoose.connection as any).db) &&
      !(mongoose.connection as any).db?.mock;

    // Fetch all authorized actual enquiries deterministically in batches
    const seenIds = new Set<string>();
    const enquiries: any[] = [];
    let initialSnapshotCount = 0;

    try {
      initialSnapshotCount = await Enquiry.countDocuments(exportFilter);

      let skip = 0;
      let cursorCreatedAt: Date | null = null;
      let cursorId: Types.ObjectId | null = null;

      while (true) {
        let batchFilter: Record<string, any> = exportFilter;
        if (hasRealDb && cursorCreatedAt && cursorId) {
          batchFilter = {
            $and: [
              exportFilter,
              {
                $or: [
                  { createdAt: { $lt: cursorCreatedAt } },
                  { createdAt: cursorCreatedAt, _id: { $lt: cursorId } },
                ],
              },
            ],
          };
        }

        let q: any = Enquiry.find(batchFilter);
        if (typeof q?.select === 'function') q = q.select(ENQUIRY_EXPORT_PROJECTION);
        if (typeof q?.sort === 'function') q = q.sort({ createdAt: -1, _id: -1 });
        if (!hasRealDb && typeof q?.skip === 'function') q = q.skip(skip);
        if (typeof q?.limit === 'function') q = q.limit(EXPORT_BATCH_SIZE);
        if (typeof q?.lean === 'function') q = q.lean();

        const batch: any[] = await q;
        if (!Array.isArray(batch)) {
          throw new Error('Unexpected database response while retrieving leads for export.');
        }
        if (batch.length === 0) break;

        for (const doc of batch) {
          if (isUnconfirmedAutomationEnquiryDoc(doc)) continue;
          const eid = toIdString(doc?._id ?? doc?.id);
          if (!eid || seenIds.has(eid)) continue;
          seenIds.add(eid);
          enquiries.push(doc);
        }

        if (batch.length < EXPORT_BATCH_SIZE) break;

        const lastDoc = batch[batch.length - 1];
        const lastDate = toValidDate(lastDoc?.createdAt);
        const lastIdStr = toIdString(lastDoc?._id ?? lastDoc?.id);
        if (hasRealDb && lastDate && Types.ObjectId.isValid(lastIdStr)) {
          cursorCreatedAt = lastDate;
          cursorId = new Types.ObjectId(lastIdStr);
        } else {
          skip += batch.length;
        }
      }
    } catch (err) {
      if (err instanceof LeadExportHttpError) throw err;
      throw new LeadExportHttpError(
        503,
        `Database error while retrieving leads for export: ${sanitizeErrorMessage(err)}`,
        'EXPORT_QUERY_FAILED',
      );
    }

    // Batch-load EnquiryActivity & FollowUpTask for all exported enquiries (zero N+1)
    const activitiesByEnquiry = new Map<string, any[]>();
    const tasksByEnquiry = new Map<string, any[]>();

    try {
      const enquiryObjIds = enquiries
        .map((e) => toIdString(e?._id ?? e?.id))
        .filter((id) => Types.ObjectId.isValid(id))
        .map((id) => new Types.ObjectId(id));

      for (let i = 0; i < enquiryObjIds.length; i += EXPORT_BATCH_SIZE) {
        const chunkIds = enquiryObjIds.slice(i, i + EXPORT_BATCH_SIZE);

        let actQ: any = EnquiryActivity.find({ enquiryId: { $in: chunkIds } });
        if (typeof actQ?.select === 'function') {
          actQ = actQ.select(
            '_id enquiryId type note outcome purpose actorRole isSystem performedBy performedByName createdByName metadata createdAt',
          );
        }
        if (typeof actQ?.sort === 'function') actQ = actQ.sort({ createdAt: -1, _id: -1 });
        if (typeof actQ?.lean === 'function') actQ = actQ.lean();

        let taskQ: any = FollowUpTask.find({ enquiryId: { $in: chunkIds } });
        if (typeof taskQ?.select === 'function') {
          taskQ = taskQ.select(
            '_id enquiryId purpose followUpDate followUpTime notes status outcome isInitialTask cancellationReason previousStatus previousFollowUpDate previousFollowUpTime rescheduledDate rescheduledTime completedAt completedBy statusChangedAt statusChangedBy updatedAt createdAt',
          );
        }
        if (typeof taskQ?.sort === 'function') taskQ = taskQ.sort({ followUpDate: 1, createdAt: 1 });
        if (typeof taskQ?.lean === 'function') taskQ = taskQ.lean();

        const [chunkActivities, chunkTasks] = await Promise.all([actQ, taskQ]);

        if (!Array.isArray(chunkActivities) || !Array.isArray(chunkTasks)) {
          throw new Error('Unexpected database response while loading follow-up history.');
        }

        for (const act of chunkActivities) {
          const eid = toIdString(act?.enquiryId);
          if (!eid) continue;
          const list = activitiesByEnquiry.get(eid) || [];
          list.push(act);
          activitiesByEnquiry.set(eid, list);
        }
        for (const task of chunkTasks) {
          const eid = toIdString(task?.enquiryId);
          if (!eid) continue;
          const list = tasksByEnquiry.get(eid) || [];
          list.push(task);
          tasksByEnquiry.set(eid, list);
        }
      }
    } catch (err) {
      if (err instanceof LeadExportHttpError) throw err;
      throw new LeadExportHttpError(
        503,
        `Database error while loading follow-up details for export: ${sanitizeErrorMessage(err)}`,
        'EXPORT_HISTORY_QUERY_FAILED',
      );
    }

    const rows = buildLeadExportRows({
      enquiries,
      activitiesByEnquiry,
      tasksByEnquiry,
      directoryMap,
      actorRole: actor.role,
      businessTz,
    });

    const filename = buildAllLeadsFilename(now);
    const buffer = buildStyledAllLeadsWorkbook(rows);

    // Record PII-free export audit log (never logs customer names, mobiles, emails, or remarks)
    console.info(
      '[LeadExportAudit]',
      JSON.stringify({
        event: 'LEADS_EXPORT_ALL',
        actorId: actor.id,
        actorRole: actor.role,
        exportedCount: rows.length,
        initialSnapshotCount,
        maskedContacts: false,
        filename,
        exportedAt: now.toISOString(),
      }),
    );

    return {
      buffer,
      filename,
      exportedCount: rows.length,
    };
  }
}

export const leadExportService = new LeadExportService();
