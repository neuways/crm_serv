import mongoose, { Types } from "mongoose";
import * as xlsx from "xlsx";
import {
  Enquiry,
  FollowUpOutcome,
  normalizeLeadSource,
} from "../models/enquiry.model.js";
import {
  ActivityType,
  EnquiryActivity,
} from "../models/enquiry-activity.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { User, UserRole } from "../models/user.model.js";
import { AuthUser } from "../types/auth.types.js";
import {
  AUTOMATION_ORIGIN_OR_CLAUSES,
  UNCONFIRMED_AUTOMATION_ENQUIRY_MATCH,
  enquiryService,
  isAutomationEnquiryDoc,
  isUnconfirmedAutomationEnquiryDoc,
} from "./enquiry.service.js";
import {
  DirectoryUserNode,
  loadEmployeeDirectoryMap,
  recordAssignmentHistoryIdempotent,
  resolveAssignmentAttribution,
  resolveSupervisorChainForUser,
} from "./hierarchy-auth.service.js";
import { notificationService } from "./notification.service.js";
import {
  getIstDateKey,
  getIstRangeBounds,
  isValidIstDateKey,
  IST_TIMEZONE,
} from "../utils/istDate.js";
import {
  buildStageTaskStateMap,
  isTerminalOrRejectedLead,
  LeadStageTaskState,
  resolveCurrentOperationalStage,
} from "../utils/currentStageResolver.js";
import {
  QUALIFICATION_MATRIX_ACTIVE_PERCENT_VALUES,
  resolveQualificationFromStage,
} from "../utils/stageQualification.js";
import {
  classifyFollowUpBucket,
  computeNextTransitionAtIso,
  getDefaultInitialFollowUpTime,
  MATRIX_QUALIFICATION_PERCENT_VALUES,
  resolveJourneyProgressForOutcome,
  resolveLeadJourneySnapshot,
  resolveMatrixCategoryForProgress,
  shiftCalendarDateKey,
  zonedDateTimeToUtcDate,
} from "../utils/followUpSchedule.js";
import { propertyMappingService } from "./property-mapping.service.js";
import { PropertyMapping } from "../models/property-mapping.model.js";
import { withOptionalTransaction } from "../config/db.js";
import { normalizeEmail, normalizeMobile } from "../utils/normalization.js";
import {
  NewLeadEligibilityError,
  findHistoricallyProcessedEnquiryIds,
  isEnquiryDocEligibleForNewLeads,
} from "../utils/newLeadEligibility.js";

export const MASKED_MOBILE = "**********";
export const MASKED_EMAIL = "****";

export const SALES_HIERARCHY_ROLES = [
  "MANAGER",
  "TEAM_LEADER",
  "SALES",
] as const;
export type SalesHierarchyRole = (typeof SALES_HIERARCHY_ROLES)[number];

export const MM_OUTCOME_COLUMNS = [
  { key: "NO_ANSWER", label: "No Answer" },
  { key: "SWITCHED_OFF", label: "Switched Off / Not Reachable" },
  { key: "CALL_BACK_REQUESTED", label: "Call Back Requested" },
  { key: "CONNECTED", label: "Connected & Discussed" },
  { key: "DETAILS_SHARED", label: "Details Shared" },
  { key: "MEETING_SCHEDULED", label: "Meeting Planned" },
  { key: "SITE_VISIT_PLANNED", label: "Site Visit Planned" },
  { key: "MEETING_DONE", label: "Meeting Done" },
  { key: "SITE_VISIT_COMPLETED", label: "Site Visit Done" },
  { key: "NOT_INTERESTED", label: "Not Interested" },
  { key: "JUNK", label: "Junk" },
  { key: "DEAL_LOST", label: "Deal Lost" },
  { key: "NEGOTIATION", label: "Negotiation" },
  { key: "DEAL_DONE", label: "Deal Done" },
  { key: "BOOKED_OUTER_SIDE", label: "Booked in Outer Side" },
] as const;

export type MmOutcomeKey = (typeof MM_OUTCOME_COLUMNS)[number]["key"];
const MM_OUTCOME_SET = new Set<string>(MM_OUTCOME_COLUMNS.map((c) => c.key));

export const MM_DASHBOARD_STAGE_ROWS = [
  { key: "NEW_NO_INTERACTION", label: "New / No Interaction" },
  ...MM_OUTCOME_COLUMNS,
] as const;

export type MmDashboardStageKey =
  (typeof MM_DASHBOARD_STAGE_ROWS)[number]["key"];
export const MM_DASHBOARD_METRICS = [
  "NEW_LEADS",
  "TODAYS_LEADS",
  "PENDING_LEADS",
  "FUTURE_LEADS",
  "QUALIFICATION",
] as const;
export type MmDashboardMetric = (typeof MM_DASHBOARD_METRICS)[number];
export type MmQualCategory = "HOT" | "WARM" | "COLD" | "COMPLETED";
const MM_STAGE_LABEL_MAP = new Map<string, string>(
  MM_DASHBOARD_STAGE_ROWS.map((r) => [r.key, r.label]),
);

export interface MmDashboardNewLeadRow {
  srNo: number;
  id: string;
  leadId: string;
  customerName: string;
  mobile: string;
  email: string;
  assignedToName: string | null;
  assignedToRole: SalesHierarchyRole | null;
  teamLeaderName: string | null;
  managerName: string | null;
  source: string;
  assignmentStatus: "ASSIGNED" | "UNASSIGNED";
  canAssign: boolean;
  pool: MmLeadPool | null;
  status: string;
  createdAt: string | null;
}

export interface MmNewLeadsSummaryRow {
  srNo: number;
  employeeId: string;
  employeeName: string;
  employeeRole: SalesHierarchyRole | "UNASSIGNED";
  reportingManager: string | null;
  reportingTeamLeader: string | null;
  newLeadsCount: number;
  isUnassigned: boolean;
}

export interface MmNewLeadsSummaryResponse {
  period: {
    preset: MmDatePreset;
    timeZone: string;
    startDateKey: string;
    endDateKey: string;
    todayKey: string;
  };
  total: number;
  rows: MmNewLeadsSummaryRow[];
}

export interface MmTodaysFollowUpsSummaryRow {
  srNo: number;
  employeeId: string;
  employeeName: string;
  employeeRole: SalesHierarchyRole;
  reportingManager: string | null;
  reportingTeamLeader: string | null;
  todaysFollowUpsCount: number;
}

export interface MmTodaysFollowUpsSummaryResponse {
  todayKey: string;
  timeZone: string;
  total: number;
  rows: MmTodaysFollowUpsSummaryRow[];
}

export interface MmTodaysFollowUpDetailRow {
  srNo: number;
  id: string;
  leadId: string;
  customerName: string;
  assignedEmployee: string;
  assignedEmployeeRole: SalesHierarchyRole;
  mobile: string;
  email: string;
  leadSource: string;
  currentStage: string;
  currentStageLabel: string;
  previousOutcome: string | null;
  previousOutcomeLabel: string;
  stageKey: MmDashboardStageKey;
  stageLabel: string;
  scheduledDate: string | null;
  scheduledTime: string | null;
}

export type MmWorkloadCategory = "NEW" | "PENDING" | "TODAY" | "FUTURE";

export interface MmCombinedWorkloadSummaryRow {
  srNo: number;
  employeeId: string;
  employeeName: string;
  employeeRole: SalesHierarchyRole | "UNASSIGNED";
  reportingManager: string | null;
  reportingTeamLeader: string | null;
  newLeadsCount: number;
  pendingCount: number;
  todayCount: number;
  futureCount: number;
  isUnassigned: boolean;
}

export interface MmCombinedWorkloadSummaryResponse {
  period: {
    preset: MmDatePreset;
    timeZone: string;
    startDateKey: string;
    endDateKey: string;
    todayKey: string;
  };
  evaluatedAt: string;
  nextTransitionAt: string;
  totals: {
    newLeads: number;
    pending: number;
    today: number;
    future: number;
  };
  rows: MmCombinedWorkloadSummaryRow[];
}

export interface MmWorkloadDetailRow {
  srNo: number;
  id: string;
  leadId: string;
  customerName: string;
  assignedEmployee: string;
  assignedEmployeeRole: SalesHierarchyRole | "UNASSIGNED";
  mobile: string;
  email: string;
  leadSource: string;
  currentStage: string;
  currentStageLabel: string;
  previousOutcome: string | null;
  previousOutcomeLabel: string;
  stageKey: MmDashboardStageKey;
  stageLabel: string;
  scheduledDate: string | null;
  scheduledTime: string | null;
  overdueDurationLabel: string | null;
  createdAt: string | null;
}

export interface MmWorkloadDetailsResponse {
  employee: {
    id: string;
    name: string;
    role: SalesHierarchyRole | "UNASSIGNED";
  } | null;
  type: MmWorkloadCategory;
  todayKey: string;
  timeZone: string;
  evaluatedAt: string;
  nextTransitionAt: string;
  counts: {
    newLeads: number;
    pending: number;
    today: number;
    future: number;
  };
  stages: Array<{ key: MmDashboardStageKey; label: string; count: number }>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  rows: MmWorkloadDetailRow[];
}

export interface MmTodaysFollowUpsResponse {
  employee: { id: string; name: string; role: SalesHierarchyRole } | null;
  todayKey: string;
  timeZone: string;
  employeeTotal: number;
  stages: Array<{ key: MmDashboardStageKey; label: string; count: number }>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  rows: MmTodaysFollowUpDetailRow[];
}

export interface MmEmployeeBreakdownRow {
  srNo: number;
  employeeId: string;
  employeeName: string;
  employeeRole: SalesHierarchyRole | "UNASSIGNED";
  reportingManager: string | null;
  reportingTeamLeader: string | null;
  matchingCount: number;
  isUnassigned: boolean;
}

export interface MmDashboardSectionsResponse {
  period: {
    preset: MmDatePreset;
    timeZone: string;
    startDateKey: string;
    endDateKey: string;
    todayKey: string;
  };
  newLeadsTotal: number;
  pending: {
    total: number;
    stages: Array<{ key: MmDashboardStageKey; label: string; count: number }>;
  };
  today: {
    total: number;
    timeZone: string;
    stages: Array<{ key: MmDashboardStageKey; label: string; count: number }>;
  };
  future: {
    total: number;
    stages: Array<{ key: MmDashboardStageKey; label: string; count: number }>;
  };
  qualification: {
    totalHot: number;
    totalWarm: number;
    totalCold: number;
    totalCompletedDeals: number;
    matrix: {
      HOT: Record<number, number>;
      WARM: Record<number, number>;
      COLD: Record<number, number>;
      COMPLETED: Record<number, number>;
    };
  };
}

export interface MmDashboardMatrixRow {
  stageKey: MmDashboardStageKey;
  stageLabel: string;
  newLeads: number;
  todaysLeads: number;
  pendingLeads: number;
  futureLeads: number;
}

export interface MmDashboardOverviewResponse {
  period: {
    preset: MmDatePreset;
    timeZone: string;
    startDateKey: string;
    endDateKey: string;
    todayKey: string;
  };
  semantics: {
    newLeads: string;
    todaysLeads: string;
    pendingLeads: string;
    futureLeads: string;
  };
  rows: MmDashboardMatrixRow[];
  totals: {
    newLeads: number;
    todaysLeads: number;
    pendingLeads: number;
    futureLeads: number;
  };
}

export interface MmDashboardLeadRow {
  srNo: number;
  id: string;
  leadId: string;
  customerName: string;
  mobile: string;
  email: string;
  assignedEmployee: string;
  employeeRole: SalesHierarchyRole | "UNASSIGNED";
  performedByName: string | null;
  interactionOutcome: MmDashboardStageKey;
  interactionOutcomeLabel: string;
  currentStage: string;
  currentStageLabel: string;
  qualCategory?: MmQualCategory;
  qualPct?: number;
  leadStatus: string;
  assignedDate: string | null;
  followUpDateTime: string | null;
}

export const MM_CURRENT_STAGE_COLUMNS = [
  { key: "CURRENT_MEETING_SCHEDULED", field: "meetingScheduled", stageCode: "MEETING_PLAN", label: "Meeting Appts (Live)" },
  { key: "CURRENT_SITE_VISIT_PLANNED", field: "siteVisitPlanned", stageCode: "SITE_VISIT_PLAN", label: "Site Visit Appts (Live)" },
  { key: "CURRENT_CONNECTED", field: "connected", stageCode: "CONNECTED", label: "Connected & Discussed" },
  { key: "CURRENT_DETAILS_SHARED", field: "detailsShared", stageCode: "DETAILS_SHARED", label: "Details Shared" },
  { key: "CURRENT_MEETING_PLAN", field: "meetingPlan", stageCode: "MEETING_PLAN", label: "Meeting Planned" },
  { key: "CURRENT_SITE_VISIT_PLAN", field: "siteVisitPlan", stageCode: "SITE_VISIT_PLAN", label: "Site Visit Planned" },
  { key: "CURRENT_MEETING_DONE", field: "meetingDone", stageCode: "MEETING_DONE", label: "Meeting Done" },
  { key: "CURRENT_SITE_VISIT_COMPLETED", field: "siteVisitCompleted", stageCode: "SITE_VISIT_COMPLETED", label: "Site Visit Done" },
  { key: "CURRENT_NEGOTIATION", field: "negotiation", stageCode: "NEGOTIATION", label: "Negotiation" },
  { key: "CURRENT_DEAL_DONE", field: "dealDone", stageCode: "DEAL_DONE", label: "Deal Done" },
  { key: "CURRENT_REJECTED", field: "rejected", stageCode: "REJECTED", label: "Rejected (All)" },
  { key: "CURRENT_JUNK", field: "junk", stageCode: "JUNK", label: "Junk" },
  { key: "CURRENT_NOT_INTERESTED", field: "notInterested", stageCode: "NOT_INTERESTED", label: "Not Interested" },
  { key: "CURRENT_DEAL_LOST", field: "dealLost", stageCode: "DEAL_LOST", label: "Deal Lost" },
  { key: "CURRENT_BOOKED_OTHER", field: "bookedOther", stageCode: "BOOKED_OTHER", label: "Booked Other" },
  { key: "CURRENT_BOOKED_BY_SOMEONE", field: "bookedBySomeone", stageCode: "BOOKED_BY_SOMEONE", label: "Booked by Someone" },
  { key: "CURRENT_DNC", field: "dnc", stageCode: "DNC", label: "Do Not Contact" },
] as const;

export type MmCurrentStageMetric = (typeof MM_CURRENT_STAGE_COLUMNS)[number]["key"];
export type MmCurrentStageField = (typeof MM_CURRENT_STAGE_COLUMNS)[number]["field"];
export type MmCurrentStageCounts = Record<MmCurrentStageField, number>;

const MM_CURRENT_STAGE_SET = new Set<string>(
  MM_CURRENT_STAGE_COLUMNS.map((c) => c.key),
);
const MM_CURRENT_STAGE_BY_KEY = new Map<string, (typeof MM_CURRENT_STAGE_COLUMNS)[number]>(
  MM_CURRENT_STAGE_COLUMNS.map((c) => [c.key, c]),
);

export const MM_SUMMARY_METRICS = [
  "TOTAL_ASSIGNED",
  "NEW_LEADS",
  "PENDING_FOLLOW_UPS",
  "TODAYS_FOLLOW_UPS",
  "FUTURE_FOLLOW_UPS",
  "COMPLETED_FOLLOW_UPS",
] as const;

export type MmSummaryMetric = (typeof MM_SUMMARY_METRICS)[number];
export type MmDrilldownMetric = MmSummaryMetric | MmOutcomeKey | MmCurrentStageMetric;
export type MmLeadPool = "MANUAL" | "BULK_UPLOADED";
export type MmDatePreset = "all" | "today" | "yesterday" | "week" | "month" | "custom";

export const MM_UNIFIED_PIPELINE_COLUMNS = [
  { key: "CURRENT_CONNECTED", field: "connected", label: "Connected & Discussed" },
  { key: "CURRENT_DETAILS_SHARED", field: "detailsShared", label: "Details Shared" },
  { key: "CURRENT_MEETING_PLAN", field: "meetingPlan", label: "Meeting Planned" },
  { key: "CURRENT_SITE_VISIT_PLAN", field: "siteVisitPlan", label: "Site Visit Planned" },
  { key: "CURRENT_MEETING_DONE", field: "meetingDone", label: "Meeting Done" },
  { key: "CURRENT_SITE_VISIT_COMPLETED", field: "siteVisitCompleted", label: "Site Visit Done" },
  { key: "CURRENT_NEGOTIATION", field: "negotiation", label: "Negotiation" },
  { key: "CURRENT_DEAL_DONE", field: "dealDone", label: "Deal Done" },
] as const;

export const MM_UNIFIED_REJECTION_COLUMNS = [
  { key: "CURRENT_NOT_INTERESTED", field: "notInterested", label: "Not Interested" },
  { key: "CURRENT_DEAL_LOST", field: "dealLost", label: "Deal Lost" },
  { key: "CURRENT_JUNK", field: "junk", label: "Junk" },
  { key: "CURRENT_BOOKED_OTHER", field: "bookedOther", label: "Booked Other" },
  { key: "CURRENT_BOOKED_BY_SOMEONE", field: "bookedBySomeone", label: "Booked by Someone" },
] as const;

export interface MmRowReconciliation {
  olderUntouchedNewLeads: number;
  legacyRejected: number;
  dnc: number;
  unexplainedDifference: number;
}

export class MarketingManagerHttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "MarketingManagerHttpError";
    this.statusCode = statusCode;
  }
}

export interface MmPeriodBounds {
  preset: MmDatePreset;
  isAllTime?: boolean;
  timeZone: string;
  startDateKey: string;
  endDateKey: string;
  todayKey: string;
  referenceNow: Date;
  rangeStart: Date;
  rangeEndExclusive: Date;
}

export interface MmHierarchyOption {
  id: string;
  name: string;
  role: SalesHierarchyRole;
  managerId: string | null;
  teamLeaderId: string | null;
  isActive: boolean;
}

export interface MmMetricsCounts {
  totalAssignedLeads: number;
  newLeads: number;
  pendingFollowUps: number;
  todaysFollowUps: number;
  futureFollowUps: number;
  completedFollowUps: number;
  currentStages: MmCurrentStageCounts;
  outcomes: Record<MmOutcomeKey, number>;
  reconciliation?: MmRowReconciliation;
}

export interface MmEmployeeRow extends MmMetricsCounts {
  srNo: number;
  employeeId: string;
  name: string;
  role: SalesHierarchyRole;
  managerId: string | null;
  teamLeaderId: string | null;
  rowType: "EMPLOYEE" | "TEAM_TOTAL";
  depth: number;
  parentId: string | null;
  hasChildren: boolean;
}

export interface MmDashboardSummary {
  totalAssignedLeads: number;
  availableUnassignedLeads: number;
  manualUnassignedLeads: number;
  bulkUploadedUnassignedLeads: number;
  totalPendingFollowUps: number;
  todaysFollowUps: number;
  futureFollowUps: number;
  completedFollowUps: number;
  currentMeetingScheduled: number;
  currentSiteVisitPlanned: number;
  totalDealDone: number;
  totalRejectedLeads: number;
  totalDealLost: number;
  period: {
    preset: MmDatePreset;
    timeZone: string;
    startDateKey: string;
    endDateKey: string;
  };
}

export interface MmStageDrilldownRow {
  srNo: number;
  id: string;
  leadId: string;
  customerName: string;
  mobile: string;
  email: string;
  currentStage: string;
  currentStageLabel?: string;
  isRejected?: boolean;
  rejectionReasonCode?: string | null;
  leadStatus: string;
  statusLabel?: string;
  lastFollowUpOutcome?: string | null;
  lastFollowUpAt?: string | null;
  assignedDate: string | null;
  followUpDateTime: string | null;
  interactionOutcome: string | null;
  interactionAt: string | null;
}

export interface MmUnassignedLeadRow {
  id: string;
  leadId: string;
  customerName: string;
  mobile: string;
  email: string;
  leadSource: string;
  pool: MmLeadPool;
  createdDate: string | null;
  assignmentStatus: "UNASSIGNED";
}

const EXCLUDED_ACTIVITY_TYPES = new Set<string>([
  "ASSIGNMENT_CHANGED",
  "WORK_REPORT_SUBMITTED",
  "DUPLICATE_MATCH_DETECTED",
  "DUPLICATE_ATTEMPT",
]);

const COMPLETED_INTERACTION_TYPES = new Set<string>([
  "CALL_ATTEMPT",
  "REMARK_ADDED",
  "REMARK",
  "WORKFLOW_STAGE_CHANGED",
  "MEETING_PLANNED",
  "MEETING_COMPLETED",
  "MEETING_CANCELLED",
  "SITE_VISIT_PLANNED",
  "SITE_VISIT_COMPLETED",
  "SITE_VISIT_CANCELLED",
  "DEAL_COMPLETED",
  "LEAD_REJECTED",
  "DEAL_LOST",
  "DO_NOT_CONTACT_ENABLED",
  "DO_NOT_CONTACT_REVOKED",
  "TASK_STATUS_CHANGED",
  "STATUS_CHANGED",
  "STATUS_CHANGE",
]);

const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const completedIdempotencyResults = new Map<
  string,
  { expiresAt: number; result: any }
>();

const pruneIdempotencyCache = () => {
  const now = Date.now();
  for (const [key, entry] of completedIdempotencyResults.entries()) {
    if (entry.expiresAt <= now) {
      completedIdempotencyResults.delete(key);
    }
  }
};

const toIdStr = (raw: unknown): string | null => {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (raw instanceof Types.ObjectId) return raw.toString();
  const obj = raw as { _id?: unknown; id?: unknown; toString?: () => string };
  if (obj._id) return toIdStr(obj._id);
  if (obj.id) return toIdStr(obj.id);
  if (typeof obj.toString === "function") {
    const str = obj.toString();
    return str && str !== "[object Object]" ? str : null;
  }
  return null;
};

const formatLeadCode = (doc: {
  _id?: unknown;
  id?: unknown;
  enquiryId?: unknown;
}): string => {
  const explicit =
    typeof doc.enquiryId === "string" && doc.enquiryId.trim()
      ? doc.enquiryId.trim()
      : null;
  if (explicit) return explicit;
  const id = toIdStr(doc._id ?? doc.id) || "";
  return id ? `NW-${id.slice(-6).toUpperCase()}` : "NW-UNKNOWN";
};

export const createEmptyOutcomeCounts = (): Record<MmOutcomeKey, number> => ({
  NO_ANSWER: 0,
  SWITCHED_OFF: 0,
  CALL_BACK_REQUESTED: 0,
  CONNECTED: 0,
  DETAILS_SHARED: 0,
  MEETING_SCHEDULED: 0,
  SITE_VISIT_PLANNED: 0,
  MEETING_DONE: 0,
  SITE_VISIT_COMPLETED: 0,
  NOT_INTERESTED: 0,
  JUNK: 0,
  DEAL_LOST: 0,
  NEGOTIATION: 0,
  DEAL_DONE: 0,
  BOOKED_OUTER_SIDE: 0,
});

export const createEmptyCurrentStageCounts = (): MmCurrentStageCounts => ({
  meetingScheduled: 0,
  siteVisitPlanned: 0,
  connected: 0,
  detailsShared: 0,
  meetingPlan: 0,
  siteVisitPlan: 0,
  meetingDone: 0,
  siteVisitCompleted: 0,
  negotiation: 0,
  dealDone: 0,
  rejected: 0,
  junk: 0,
  notInterested: 0,
  dealLost: 0,
  bookedOther: 0,
  bookedBySomeone: 0,
  dnc: 0,
});

export const createEmptyMetricsCounts = (): MmMetricsCounts => ({
  totalAssignedLeads: 0,
  newLeads: 0,
  pendingFollowUps: 0,
  todaysFollowUps: 0,
  futureFollowUps: 0,
  completedFollowUps: 0,
  currentStages: createEmptyCurrentStageCounts(),
  outcomes: createEmptyOutcomeCounts(),
  reconciliation: {
    olderUntouchedNewLeads: 0,
    legacyRejected: 0,
    dnc: 0,
    unexplainedDifference: 0,
  },
});

/**
 * Matches the CRM's canonical untouched New Leads definition while excluding
 * unconfirmed automation contacts, closed/rejected/deal-done leads, and DNC.
 */
function isRawPoolContact(doc: any): boolean {
  return (
    isUnconfirmedAutomationEnquiryDoc(doc) ||
    (doc?.unassignedReason === "AUTOMATION_POOL" &&
      !doc.automationMetadata?.convertedAt)
  );
}

async function queryFollowUpHistorySafe<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof MarketingManagerHttpError) throw err;
    if (err instanceof NewLeadEligibilityError) {
      throw new MarketingManagerHttpError(err.statusCode, err.message);
    }
    throw new MarketingManagerHttpError(
      503,
      "Unable to verify follow-up history right now. Please try again.",
    );
  }
}

export function isUntouchedNewLeadForMm(doc: any): boolean {
  return isEnquiryDocEligibleForNewLeads(doc, {
    isUnconfirmedAutomation: isRawPoolContact,
  });
}

function sanitizeExcelCellText(value: unknown): string {
  const str = String(value ?? "").trim();
  if (!str) return "";
  return /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
}

/**
 * Strips phone numbers and email addresses from free-text diagnostic/validation strings
 * so Marketing Manager responses never leak confidential contact values.
 */
export function sanitizeContactText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, MASKED_EMAIL)
    .replace(/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}/g, MASKED_MOBILE)
    .replace(/\b\d{7,15}\b/g, MASKED_MOBILE);
}

/**
 * Sanitizes bulk-import preview/status payloads for Marketing Manager.
 * By default, NEVER returns raw previewRows, customer mobile, email, or customerIdentifier.
 * When `allowUploaderOwnPreImportPreview` is explicitly true (ONLY for the authenticated
 * uploader's active PENDING_CONFIRMATION upload/preview response), preserves the uploader's
 * own uploaded file sample values while still sanitizing duplicate/error reason strings so
 * existing CRM contact information can never leak.
 */
export function sanitizeBulkImportPayload(
  payload: any,
  options?: { allowUploaderOwnPreImportPreview?: boolean },
): any {
  if (!payload || typeof payload !== "object") return payload;
  const allowOwnPreview =
    options?.allowUploaderOwnPreImportPreview === true &&
    (payload.status === undefined || payload.status === "PENDING_CONFIRMATION");
  const totalRows = Number(payload.totalRows ?? 0);
  const importedCount = Number(payload.importedCount ?? payload.validRows ?? 0);
  const duplicateCount = Number(
    payload.duplicateCount ?? payload.duplicateRows ?? 0,
  );
  const invalidCount = Number(payload.invalidCount ?? payload.invalidRows ?? 0);
  const failedCount = Number(payload.failedCount ?? 0);

  const sanitizeOwnPreviewRows = (
    rows: unknown,
  ): Array<Record<string, string | number | boolean | null>> => {
    if (!allowOwnPreview || !Array.isArray(rows)) return [];
    return rows.slice(0, 5).map((row: any) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return {};
      const cleanRow: Record<string, string | number | boolean | null> = {};
      for (const [key, value] of Object.entries(row)) {
        if (key === "_originalRowNumber") continue;
        if (
          value === null ||
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
        ) {
          cleanRow[key] = value;
        } else if (value !== undefined) {
          cleanRow[key] = String(value);
        }
      }
      return cleanRow;
    });
  };

  const sanitizeRowErrors = (
    errors: unknown,
  ): Array<{
    rowNumber: number;
    category: string;
    field: string | null;
    reason: string;
  }> => {
    if (!Array.isArray(errors)) return [];
    return errors.map((e: any) => ({
      rowNumber: Number(e?.rowNumber ?? 0),
      category: String(e?.category || "INVALID"),
      field:
        typeof e?.field === "string" && e.field.trim() ? e.field.trim() : null,
      reason: sanitizeContactText(e?.reason || "Validation failed"),
    }));
  };

  const sanitizeSampleRows = (
    rows: unknown,
  ): Array<{
    rowNumber: number;
    name: string;
    customerName: string;
    mobile: string;
    email: string;
    projectName?: string;
    status: string;
    reason?: string;
    assignToRaw?: string;
    matchedEmployeeName?: string;
    matchedEmployeeRole?: string;
    assignmentStatus?: string;
  }> => {
    if (!Array.isArray(rows)) return [];
    return rows.map((r: any, idx: number) => {
      const safeName =
        typeof r?.name === "string" && r.name.trim()
          ? r.name.trim()
          : typeof r?.customerName === "string" && r.customerName.trim()
            ? r.customerName.trim()
            : "Record";
      const rawMobile =
        typeof r?.mobile === "string"
          ? r.mobile.trim()
          : typeof r?.mobile === "number"
            ? String(r.mobile)
            : "";
      const rawEmail = typeof r?.email === "string" ? r.email.trim() : "";
      const rawProject =
        typeof r?.projectName === "string" ? r.projectName.trim() : "";
      return {
        rowNumber: Number(r?.rowNumber ?? idx + 2),
        name: safeName,
        customerName: safeName,
        mobile: allowOwnPreview ? rawMobile : MASKED_MOBILE,
        email: allowOwnPreview ? rawEmail : MASKED_EMAIL,
        ...(rawProject
          ? {
              projectName: allowOwnPreview
                ? rawProject
                : sanitizeContactText(rawProject),
            }
          : {}),
        status: String(r?.status || "VALID"),
        ...(r?.reason ? { reason: sanitizeContactText(r.reason) } : {}),
        ...(allowOwnPreview && typeof r?.assignToRaw === "string" && r.assignToRaw.trim()
          ? { assignToRaw: r.assignToRaw.trim() }
          : {}),
        ...(typeof r?.matchedEmployeeName === "string" && r.matchedEmployeeName.trim()
          ? { matchedEmployeeName: r.matchedEmployeeName.trim() }
          : {}),
        ...(typeof r?.matchedEmployeeRole === "string" && r.matchedEmployeeRole.trim()
          ? { matchedEmployeeRole: r.matchedEmployeeRole.trim() }
          : {}),
        ...(typeof r?.assignmentStatus === "string" && r.assignmentStatus.trim()
          ? { assignmentStatus: r.assignmentStatus.trim() }
          : {}),
      };
    });
  };

  return {
    importId: payload.importId,
    status: payload.status,
    originalFilename: payload.originalFilename,
    fileSize: payload.fileSize,
    totalRows,
    processedRows: Number(payload.processedRows ?? 0),
    importedCount,
    duplicateCount,
    invalidCount,
    failedCount,
    validRows: importedCount,
    duplicateRows: duplicateCount,
    invalidRows: invalidCount,
    ...(payload.invalidAssignmentRows !== undefined
      ? { invalidAssignmentRows: Number(payload.invalidAssignmentRows) }
      : {}),
    ...(payload.hasAssignToColumn !== undefined
      ? { hasAssignToColumn: Boolean(payload.hasAssignToColumn) }
      : {}),
    unassignedCount: Number(payload.unassignedCount ?? importedCount),
    assignedCount: 0,
    previewRows: sanitizeOwnPreviewRows(payload.previewRows),
    assignmentSummary: {
      assignedTarget: "Bulk Uploaded Unassigned Leads Pool",
      willAssignCount: 0,
      willBeUnassignedCount: importedCount,
      assignedCount: 0,
      unassignedCount: importedCount,
    },
    missingPropertyRows:
      payload.missingPropertyRows !== undefined
        ? Number(payload.missingPropertyRows)
        : undefined,
    detectedHeaders: Array.isArray(payload.detectedHeaders)
      ? payload.detectedHeaders
      : undefined,
    suggestedMapping:
      payload.suggestedMapping && typeof payload.suggestedMapping === "object"
        ? payload.suggestedMapping
        : undefined,
    currentBatch:
      payload.currentBatch !== undefined
        ? Number(payload.currentBatch)
        : undefined,
    totalBatches:
      payload.totalBatches !== undefined
        ? Number(payload.totalBatches)
        : undefined,
    startedAt: payload.startedAt || null,
    completedAt: payload.completedAt || null,
    createdAt: payload.createdAt || null,
    errorMessage: payload.errorMessage
      ? sanitizeContactText(payload.errorMessage)
      : null,
    rowErrors: sanitizeRowErrors(payload.rowErrors),
    sampleValidatedRows: Array.isArray(payload.sampleValidatedRows)
      ? sanitizeSampleRows(payload.sampleValidatedRows)
      : [],
  };
}

export function resolveMmPeriodBounds(params: {
  period?: string;
  startDate?: string;
  endDate?: string;
  referenceNow?: Date;
}): MmPeriodBounds {
  const now = params.referenceNow ?? new Date();
  const todayKey = getIstDateKey(now);
  const rawPreset =
    typeof params.period === "string"
      ? params.period.trim().toLowerCase()
      : "month";

  let preset: MmDatePreset = "month";
  let startDateKey = todayKey;
  let endDateKey = todayKey;

  if (rawPreset === "all" || rawPreset === "all_time") {
    return {
      preset: "all",
      isAllTime: true,
      timeZone: IST_TIMEZONE,
      startDateKey: "ALL",
      endDateKey: "ALL",
      todayKey,
      referenceNow: now,
      rangeStart: new Date(0),
      rangeEndExclusive: new Date("9999-12-31T23:59:59.999Z"),
    };
  }

  if (rawPreset === "today") {
    preset = "today";
    startDateKey = todayKey;
    endDateKey = todayKey;
  } else if (rawPreset === "yesterday") {
    preset = "yesterday";
    const y = shiftCalendarDateKey(todayKey, -1);
    startDateKey = y;
    endDateKey = y;
  } else if (rawPreset === "week" || rawPreset === "this_week") {
    preset = "week";
    const [yy, mm, dd] = todayKey.split("-").map((n) => parseInt(n, 10));
    const utcDay = new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay(); // 0=Sun..6=Sat
    const daysSinceMonday = (utcDay + 6) % 7;
    startDateKey = shiftCalendarDateKey(todayKey, -daysSinceMonday);
    endDateKey = todayKey;
  } else if (rawPreset === "custom") {
    preset = "custom";
    const s =
      typeof params.startDate === "string" ? params.startDate.trim() : "";
    const e = typeof params.endDate === "string" ? params.endDate.trim() : "";
    if (!isValidIstDateKey(s) || !isValidIstDateKey(e)) {
      throw new MarketingManagerHttpError(
        400,
        "Custom date range requires valid YYYY-MM-DD startDate and endDate.",
      );
    }
    if (s > e) {
      throw new MarketingManagerHttpError(
        400,
        "Start date cannot be later than end date.",
      );
    }
    startDateKey = s;
    endDateKey = e;
  } else {
    preset = "month";
    startDateKey = `${todayKey.slice(0, 7)}-01`;
    endDateKey = todayKey;
  }

  const { startUtc, endExclusiveUtc } = getIstRangeBounds(
    startDateKey,
    endDateKey,
  );
  return {
    preset,
    timeZone: IST_TIMEZONE,
    startDateKey,
    endDateKey,
    todayKey,
    referenceNow: now,
    rangeStart: startUtc,
    rangeEndExclusive: endExclusiveUtc,
  };
}

const MM_OUTCOME_ALIAS_MAP: Record<string, MmOutcomeKey> = {
  NO_ANSWER: "NO_ANSWER",
  "NO ANSWER": "NO_ANSWER",
  "NO ANSWER / BUSY": "NO_ANSWER",
  NO_ANSWER_BUSY: "NO_ANSWER",
  SWITCHED_OFF: "SWITCHED_OFF",
  "SWITCHED OFF": "SWITCHED_OFF",
  "SWITCHED OFF / NOT REACHABLE": "SWITCHED_OFF",
  "NOT REACHABLE": "SWITCHED_OFF",
  CALL_BACK_REQUESTED: "CALL_BACK_REQUESTED",
  "CALL BACK REQUESTED": "CALL_BACK_REQUESTED",
  "CALL BACK": "CALL_BACK_REQUESTED",
  CALLBACK: "CALL_BACK_REQUESTED",
  CONNECTED: "CONNECTED",
  "CONNECTED & DISCUSSED": "CONNECTED",
  "CONNECTED AND DISCUSSED": "CONNECTED",
  DETAILS_SHARED: "DETAILS_SHARED",
  "DETAILS SHARED": "DETAILS_SHARED",
  "DETAIL SHARED": "DETAILS_SHARED",
  MEETING_SCHEDULED: "MEETING_SCHEDULED",
  MEETING_PLAN: "MEETING_SCHEDULED",
  "MEETING PLAN": "MEETING_SCHEDULED",
  "MEETING PLANNED": "MEETING_SCHEDULED",
  "MEETING AGREED": "MEETING_SCHEDULED",
  "02. MEETING PLAN": "MEETING_SCHEDULED",
  "02. MEETING_PLAN": "MEETING_SCHEDULED",
  SITE_VISIT_PLANNED: "SITE_VISIT_PLANNED",
  SITE_VISIT_PLAN: "SITE_VISIT_PLANNED",
  "SITE VISIT PLAN": "SITE_VISIT_PLANNED",
  "SITE VISIT PLANNED": "SITE_VISIT_PLANNED",
  "VISIT PLANNED": "SITE_VISIT_PLANNED",
  "03. SITE VISIT PLAN": "SITE_VISIT_PLANNED",
  "03. SITE_VISIT_PLAN": "SITE_VISIT_PLANNED",
  MEETING_DONE: "MEETING_DONE",
  "MEETING DONE": "MEETING_DONE",
  "MEETING COMPLETED": "MEETING_DONE",
  SITE_VISIT_COMPLETED: "SITE_VISIT_COMPLETED",
  SITE_VISIT_DONE: "SITE_VISIT_COMPLETED",
  "SITE VISIT DONE": "SITE_VISIT_COMPLETED",
  "SITE VISIT COMPLETED": "SITE_VISIT_COMPLETED",
  NOT_INTERESTED: "NOT_INTERESTED",
  "NOT INTERESTED": "NOT_INTERESTED",
  "NOT INTERESTED / LOST": "NOT_INTERESTED",
  JUNK: "JUNK",
  "JUNK LEAD": "JUNK",
  DEAL_LOST: "DEAL_LOST",
  "DEAL LOST": "DEAL_LOST",
  NEGOTIATION: "NEGOTIATION",
  "IN NEGOTIATION": "NEGOTIATION",
  DEAL_DONE: "DEAL_DONE",
  "DEAL DONE": "DEAL_DONE",
  "04. DEAL DONE": "DEAL_DONE",
  "04. DEAL_DONE": "DEAL_DONE",
  BOOKED_OUTER_SIDE: "BOOKED_OUTER_SIDE",
  "BOOKED IN OUTER SIDE": "BOOKED_OUTER_SIDE",
  "OUTER SIDE": "BOOKED_OUTER_SIDE",
};

function normalizeMmOutcomeToken(raw: unknown): MmOutcomeKey | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toUpperCase().replace(/\s+/g, " ");
  if (!cleaned) return null;
  if (MM_OUTCOME_SET.has(cleaned)) return cleaned as MmOutcomeKey;
  return MM_OUTCOME_ALIAS_MAP[cleaned] || null;
}

/**
 * Classifies an EnquiryActivity into one of the 15 canonical FollowUpOutcome keys,
 * returning null for non-outcome or system-generated events.
 */
export function resolveActivityCanonicalOutcome(act: any): MmOutcomeKey | null {
  if (!act || act.isSystem === true || act.actorRole === "SYSTEM") return null;
  if (EXCLUDED_ACTIVITY_TYPES.has(String(act.type || ""))) return null;

  const candidates = [
    act.outcome,
    act.metadata?.outcome,
    act.metadata?.interactionOutcome,
    act.metadata?.followUpOutcome,
    act.metadata?.newOutcome,
  ];
  for (const cand of candidates) {
    const mapped = normalizeMmOutcomeToken(cand);
    if (mapped) return mapped;
  }

  switch (act.type) {
    case "MEETING_PLANNED":
      return "MEETING_SCHEDULED";
    case "MEETING_COMPLETED":
      return "MEETING_DONE";
    case "SITE_VISIT_PLANNED":
      return "SITE_VISIT_PLANNED";
    case "SITE_VISIT_COMPLETED":
      return "SITE_VISIT_COMPLETED";
    case "DEAL_COMPLETED":
      return "DEAL_DONE";
    case "DEAL_LOST":
      return "DEAL_LOST";
    case "LEAD_REJECTED": {
      const ct = String(act.metadata?.closureType || "")
        .trim()
        .toUpperCase();
      if (ct === "DEAL_LOST") return "DEAL_LOST";
      if (ct === "JUNK") return "JUNK";
      if (ct === "BOOKED_OUTER_SIDE") return "BOOKED_OUTER_SIDE";
      return null;
    }
    default:
      return null;
  }
}

export function isEligibleManualUnassignedDoc(doc: any): boolean {
  if (!doc || typeof doc !== "object") return false;
  if (
    doc.assignedTo !== null &&
    doc.assignedTo !== undefined &&
    String(doc.assignedTo) !== ""
  )
    return false;
  if (doc.status !== "ACTIVE") return false;
  if (doc.isActive === false) return false;
  if (doc.isDoNotContact === true) return false;
  if (doc.leadOrigin !== "MANUAL") return false;
  if (isAutomationEnquiryDoc(doc)) return false;
  if (typeof doc.importId === "string" && doc.importId.trim().length > 0)
    return false;
  return true;
}

export function isEligibleBulkUnassignedDoc(doc: any): boolean {
  if (!doc || typeof doc !== "object") return false;
  if (
    doc.assignedTo !== null &&
    doc.assignedTo !== undefined &&
    String(doc.assignedTo) !== ""
  )
    return false;
  if (doc.status !== "ACTIVE") return false;
  if (doc.isActive === false) return false;
  if (doc.isDoNotContact === true) return false;
  if (doc.leadOrigin !== "MANUAL") return false;
  if (isAutomationEnquiryDoc(doc)) return false;
  if (typeof doc.importId !== "string" || doc.importId.trim().length === 0)
    return false;
  return true;
}

export function buildEligiblePoolMongoFilter(
  pool: MmLeadPool,
): Record<string, any> {
  const base: Record<string, any> = {
    assignedTo: null,
    status: "ACTIVE",
    isActive: { $ne: false },
    isDoNotContact: { $ne: true },
    leadOrigin: "MANUAL",
    $nor: AUTOMATION_ORIGIN_OR_CLAUSES,
  };
  if (pool === "BULK_UPLOADED") {
    base.importId = { $type: "string", $ne: "" };
  } else {
    base.$or = [
      { importId: { $exists: false } },
      { importId: null },
      { importId: "" },
    ];
  }
  return base;
}

function isInDateRange(raw: unknown, bounds: MmPeriodBounds): boolean {
  if (bounds.isAllTime || bounds.preset === "all") return true;
  if (!raw) return false;
  const dt = raw instanceof Date ? raw : new Date(String(raw));
  if (isNaN(dt.getTime())) return false;
  return dt >= bounds.rangeStart && dt < bounds.rangeEndExclusive;
}

function getTaskIstDateKey(task: {
  followUpDate?: Date | string | null;
}): string | null {
  if (!task?.followUpDate) return null;
  const dt =
    task.followUpDate instanceof Date
      ? task.followUpDate
      : new Date(String(task.followUpDate));
  if (isNaN(dt.getTime())) return null;
  return getIstDateKey(dt);
}

function assertMarketingManager(actor?: AuthUser): asserts actor is AuthUser {
  if (!actor || actor.role !== "MARKETING_MANAGER") {
    throw new MarketingManagerHttpError(
      403,
      "Access denied: Marketing Manager role required.",
    );
  }
}

const isTaskParentIneligible = (parentLead: any): boolean => {
  if (!parentLead) return true;
  if (isRawPoolContact(parentLead)) return true;
  return isTerminalOrRejectedLead(parentLead);
};

function selectFollowUps(
  tasks: any[],
  leadById: Map<string, any>,
  empIdSet: Set<string>,
  now: Date,
) {
  // Group active tasks by unique eligible enquiryId and classify ONE authoritative
  // actionable bucket per lead (priority: PENDING overdue -> TODAY remaining -> FUTURE).
  // Guarantees: Pending/Today/Future unique leads are mutually exclusive and ALWAYS <= totalAssignedLeads.
  const referenceNow = now;
  const seenTaskIds = new Set<string>();
  const bestTaskByLead = new Map<
    string,
    {
      ownerId: string;
      bucket: "PENDING" | "TODAY" | "FUTURE";
      sortTs: number;
      task: any;
    }
  >();
  const bucketRank: Record<"PENDING" | "TODAY" | "FUTURE", number> = {
    PENDING: 0,
    TODAY: 1,
    FUTURE: 2,
  };

  for (const task of tasks) {
    const status = String(task.status || "");
    if (
      status !== "PENDING" &&
      status !== "IN_PROGRESS" &&
      status !== "RESCHEDULED"
    )
      continue;
    const eid = toIdStr(task.enquiryId);
    if (!eid) continue;
    const parentLead = leadById.get(eid);
    if (isTaskParentIneligible(parentLead)) continue;

    const ownerId = toIdStr(parentLead.assignedTo);
    if (!ownerId || !empIdSet.has(ownerId)) continue;
    const taskId = toIdStr(task._id ?? task.id);
    if (taskId) {
      if (seenTaskIds.has(taskId)) continue;
      seenTaskIds.add(taskId);
    }

    const bucket = classifyFollowUpBucket(
      task.followUpDate,
      task.followUpTime,
      referenceNow,
      IST_TIMEZONE,
    );
    if (!bucket) continue;

    const scheduledUtc = zonedDateTimeToUtcDate(
      task.followUpDate,
      task.followUpTime,
      IST_TIMEZONE,
    );
    const sortTs = scheduledUtc
      ? scheduledUtc.getTime()
      : task.followUpDate
        ? new Date(task.followUpDate).getTime()
        : Number.MAX_SAFE_INTEGER;

    const prev = bestTaskByLead.get(eid);
    if (
      !prev ||
      bucketRank[bucket] < bucketRank[prev.bucket] ||
      (bucketRank[bucket] === bucketRank[prev.bucket] && sortTs < prev.sortTs)
    ) {
      bestTaskByLead.set(eid, { ownerId, bucket, sortTs, task });
    }
  }

  return bestTaskByLead;
}

export class MarketingManagerService {
  /**
   * Loads active Sales organization hierarchy (MANAGER, TEAM_LEADER, SALES ONLY).
   * Explicitly excludes ADMIN and MARKETING_MANAGER and strips all employee PII.
   */
  private async loadSalesOrgHierarchy(): Promise<{
    nodes: MmHierarchyOption[];
    nodeById: Map<string, MmHierarchyOption>;
    dirMap: Map<string, DirectoryUserNode>;
  }> {
    const dirMap = await loadEmployeeDirectoryMap();
    const rawSalesNodes = Array.from(dirMap.values()).filter(
      (u) =>
        u.isActive !== false &&
        (u.role === "MANAGER" ||
          u.role === "TEAM_LEADER" ||
          u.role === "SALES"),
    );

    const nodes: MmHierarchyOption[] = rawSalesNodes
      .map((u) => {
        const chain = resolveSupervisorChainForUser(u.id, dirMap);
        const managerId =
          u.role === "MANAGER"
            ? null
            : chain.manager &&
                chain.manager.role === "MANAGER" &&
                chain.manager.isActive !== false
              ? chain.manager.id
              : null;
        const teamLeaderId =
          u.role === "SALES" &&
          chain.teamLeader &&
          chain.teamLeader.role === "TEAM_LEADER" &&
          chain.teamLeader.isActive !== false
            ? chain.teamLeader.id
            : null;
        return {
          id: u.id,
          name: u.name,
          role: u.role as SalesHierarchyRole,
          managerId,
          teamLeaderId,
          isActive: true,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const nodeById = new Map<string, MmHierarchyOption>();
    for (const n of nodes) nodeById.set(n.id, n);
    return { nodes, nodeById, dirMap };
  }

  /**
   * Returns sanitized dropdown options for cascading Manager -> TL -> Sales filters
   * and assignment recipient selection. Zero employee email/phone exposed.
   */
  async getHierarchyOptions(actor: AuthUser): Promise<{
    managers: MmHierarchyOption[];
    teamLeaders: MmHierarchyOption[];
    salesAgents: MmHierarchyOption[];
  }> {
    assertMarketingManager(actor);
    const { nodes } = await this.loadSalesOrgHierarchy();
    return {
      managers: nodes.filter((n) => n.role === "MANAGER"),
      teamLeaders: nodes.filter((n) => n.role === "TEAM_LEADER"),
      salesAgents: nodes.filter((n) => n.role === "SALES"),
    };
  }

  private filterScopedEmployees(
    nodes: MmHierarchyOption[],
    filters: {
      managerId?: string;
      teamLeaderId?: string;
      salesAgentId?: string;
      search?: string;
    },
  ): MmHierarchyOption[] {
    let scoped = nodes;

    if (filters.managerId && filters.managerId !== "ALL") {
      const mId = filters.managerId.trim();
      scoped = scoped.filter((n) => n.id === mId || n.managerId === mId);
    }

    if (filters.teamLeaderId && filters.teamLeaderId !== "ALL") {
      const tlId = filters.teamLeaderId.trim();
      scoped = scoped.filter((n) => n.id === tlId || n.teamLeaderId === tlId);
    }

    if (filters.salesAgentId && filters.salesAgentId !== "ALL") {
      const saId = filters.salesAgentId.trim();
      scoped = scoped.filter((n) => n.id === saId);
    }

    if (filters.search && filters.search.trim()) {
      const q = filters.search.trim().toLowerCase();
      scoped = scoped.filter((n) => n.name.toLowerCase().includes(q));
    }

    return scoped;
  }

  /**
   * Single shared data loader & deduplicating calculator used by Dashboard,
   * Team Performance Matrix, and Stage Details drill-down so counts ALWAYS match.
   */
  private async loadAndClassifyPerformanceData(params: {
    employeeIds: string[];
    bounds: MmPeriodBounds;
  }): Promise<{
    assignedLeadsByEmp: Map<string, any[]>;
    newLeadsByEmp: Map<string, any[]>;
    pendingTasksByEmp: Map<string, any[]>;
    todaysTasksByEmp: Map<string, any[]>;
    futureTasksByEmp: Map<string, any[]>;
    completedActivitiesByEmp: Map<string, any[]>;
    currentStageLeadsByEmp: Map<string, Map<MmCurrentStageMetric, any[]>>;
    outcomeActivitiesByEmp: Map<string, Map<MmOutcomeKey, any[]>>;
    countsByEmp: Map<string, MmMetricsCounts>;
  }> {
    const assignedLeadsByEmp = new Map<string, any[]>();
    const newLeadsByEmp = new Map<string, any[]>();
    const pendingTasksByEmp = new Map<string, any[]>();
    const todaysTasksByEmp = new Map<string, any[]>();
    const futureTasksByEmp = new Map<string, any[]>();
    const completedActivitiesByEmp = new Map<string, any[]>();
    const currentStageLeadsByEmp = new Map<string, Map<MmCurrentStageMetric, any[]>>();
    const outcomeActivitiesByEmp = new Map<string, Map<MmOutcomeKey, any[]>>();
    const countsByEmp = new Map<string, MmMetricsCounts>();

    for (const empId of params.employeeIds) {
      assignedLeadsByEmp.set(empId, []);
      newLeadsByEmp.set(empId, []);
      pendingTasksByEmp.set(empId, []);
      todaysTasksByEmp.set(empId, []);
      futureTasksByEmp.set(empId, []);
      completedActivitiesByEmp.set(empId, []);
      const cm = new Map<MmCurrentStageMetric, any[]>();
      for (const col of MM_CURRENT_STAGE_COLUMNS) cm.set(col.key, []);
      currentStageLeadsByEmp.set(empId, cm);
      const om = new Map<MmOutcomeKey, any[]>();
      for (const col of MM_OUTCOME_COLUMNS) om.set(col.key, []);
      outcomeActivitiesByEmp.set(empId, om);
      countsByEmp.set(empId, createEmptyMetricsCounts());
    }

    const empIdSet = new Set(params.employeeIds);
    const objIds = params.employeeIds
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));

    if (objIds.length === 0) {
      return {
        assignedLeadsByEmp,
        newLeadsByEmp,
        pendingTasksByEmp,
        todaysTasksByEmp,
        futureTasksByEmp,
        completedActivitiesByEmp,
        currentStageLeadsByEmp,
        outcomeActivitiesByEmp,
        countsByEmp,
      };
    }

    const findLean = async (
      model: any,
      filter: Record<string, any>,
      select?: string,
    ) => {
      let q: any = model.find(filter);
      if (select && typeof q?.select === "function") q = q.select(select);
      if (typeof q?.lean === "function") q = q.lean();
      return (await q) || [];
    };

    const isNativeEnq =
      Boolean((Enquiry as any).db?.readyState === 1) &&
      (Enquiry as any).find === (mongoose.Model as any).find;

    const leadFilter: Record<string, any> = isNativeEnq
      ? {
          assignedTo: { $in: objIds },
          $nor: [UNCONFIRMED_AUTOMATION_ENQUIRY_MATCH],
        }
      : { assignedTo: { $in: objIds } };

    const activityQueryFilter: Record<string, any> = {
      $or: [
        { performedBy: { $in: objIds } },
        { createdById: { $in: objIds } },
      ],
      isSystem: { $ne: true },
      actorRole: { $ne: "SYSTEM" },
    };
    if (!params.bounds.isAllTime && params.bounds.preset !== "all") {
      activityQueryFilter.createdAt = {
        $gte: params.bounds.rangeStart,
        $lt: params.bounds.rangeEndExclusive,
      };
    }

    const [leads, activities] = await Promise.all([
      findLean(
        Enquiry,
        leadFilter,
        "_id enquiryId name assignedTo assignedAt currentStage status isActive isDoNotContact nextFollowUpDate nextFollowUpTime lastFollowUpOutcome lastFollowUpAt journeyProgress qualification meetingPlan siteVisitPlan negotiation dealDone rejection leadOrigin automationMetadata source unassignedReason createdAt updatedAt",
      ),
      queryFollowUpHistorySafe(() =>
        findLean(
          EnquiryActivity,
          activityQueryFilter,
          "_id enquiryId performedBy createdById actorRole isSystem type outcome metadata createdAt",
        ),
      ),
    ]);

    const leadById = new Map<string, any>();
    const excludedAutoLeadIds = new Set<string>();
    const seenAssignedLeadIds = new Set<string>();
    const eligibleActiveLeadObjIds: Types.ObjectId[] = [];
    // Evaluate ALL untouched candidates (not period-truncated) so older untouched leads
    // are NEVER falsely misclassified as "Connected & Discussed" in Current Sales Pipeline.
    const newLeadCandidates: Array<{ lid: string; ownerId: string; lead: any; inPeriod: boolean }> = [];
    for (const lead of leads) {
      const lid = toIdStr(lead._id ?? lead.id);
      if (isRawPoolContact(lead)) {
        if (lid) excludedAutoLeadIds.add(lid);
        continue;
      }
      if (lid) {
        leadById.set(lid, lead);
        if (seenAssignedLeadIds.has(lid)) continue;
        seenAssignedLeadIds.add(lid);
      }
      const ownerId = toIdStr(lead.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      assignedLeadsByEmp.get(ownerId)!.push(lead);
      countsByEmp.get(ownerId)!.totalAssignedLeads += 1;

      if (lid && isUntouchedNewLeadForMm(lead)) {
        newLeadCandidates.push({
          lid,
          ownerId,
          lead,
          inPeriod: isInDateRange(lead.createdAt, params.bounds),
        });
      }

      if (!isTaskParentIneligible(lead) && lid && Types.ObjectId.isValid(lid)) {
        eligibleActiveLeadObjIds.push(new Types.ObjectId(lid));
      }
    }

    // Authoritative ALL-TIME historical check for New Leads (no date range, fail closed)
    const untouchedNewLeadIds = new Set<string>();
    if (newLeadCandidates.length > 0) {
      let processedNewLeadIds: Set<string>;
      try {
        processedNewLeadIds = await findHistoricallyProcessedEnquiryIds(
          newLeadCandidates.map((c) => c.lid),
          { EnquiryActivity, FollowUpTask },
        );
      } catch (err) {
        if (err instanceof NewLeadEligibilityError) {
          throw new MarketingManagerHttpError(err.statusCode, err.message);
        }
        throw new MarketingManagerHttpError(
          503,
          "Unable to verify New Leads follow-up history right now. Please try again.",
        );
      }
      for (const candidate of newLeadCandidates) {
        if (processedNewLeadIds.has(candidate.lid)) continue;
        untouchedNewLeadIds.add(candidate.lid);
        if (candidate.inPeriod) {
          newLeadsByEmp.get(candidate.ownerId)!.push(candidate.lead);
          countsByEmp.get(candidate.ownerId)!.newLeads += 1;
        } else {
          countsByEmp.get(candidate.ownerId)!.reconciliation!.olderUntouchedNewLeads += 1;
        }
      }
    }

    // Load active follow-up tasks AND all MEETING/SITE_VISIT stage tasks strictly by
    // currently owned eligible leads so stale task.assignedTo after reassignment NEVER
    // diverges between matrix, live current-stage counts, and drill-down.
    const [tasks, stageTasks] =
      eligibleActiveLeadObjIds.length > 0
        ? await Promise.all([
            queryFollowUpHistorySafe(() =>
              findLean(
                FollowUpTask,
                {
                  enquiryId: { $in: eligibleActiveLeadObjIds },
                  status: { $in: ["PENDING", "IN_PROGRESS", "RESCHEDULED"] },
                },
                "_id enquiryId assignedTo status followUpDate followUpTime purpose",
              ),
            ),
            queryFollowUpHistorySafe(() =>
              findLean(
                FollowUpTask,
                {
                  enquiryId: { $in: eligibleActiveLeadObjIds },
                  purpose: { $in: ["MEETING", "SITE_VISIT"] },
                },
                "_id enquiryId assignedTo purpose status followUpDate followUpTime createdAt",
              ),
            ),
          ])
        : [[], []];

    // Classify every currently assigned unique lead using shared currentStageResolver.ts:
    //  - Outstanding appointments (meetingScheduled / siteVisitPlanned) are strictly independent
    //    from pipeline stage (meetingPlan / siteVisitPlan — cancelled keeps stage).
    //  - Rejected parent (rejected) counts ALL 5 rejection reasons + legacy fallback exactly once,
    //    while each reason stays individually reportable.
    const stageTaskStateByLead = buildStageTaskStateMap(stageTasks, leadById);
    for (const [lid, lead] of leadById.entries()) {
      const ownerId = toIdStr(lead.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      const resolvedStage = resolveCurrentOperationalStage(lead, {
        isUntouchedNewLead: untouchedNewLeadIds.has(lid),
        taskState: stageTaskStateByLead.get(lid),
      });
      const pushCur = (key: MmCurrentStageMetric, field: MmCurrentStageField) => {
        currentStageLeadsByEmp.get(ownerId)!.get(key)!.push(lead);
        countsByEmp.get(ownerId)!.currentStages[field] += 1;
      };
      if (resolvedStage.isOutstandingMeeting) {
        pushCur("CURRENT_MEETING_SCHEDULED", "meetingScheduled");
      }
      if (resolvedStage.isOutstandingSiteVisit) {
        pushCur("CURRENT_SITE_VISIT_PLANNED", "siteVisitPlanned");
      }
      if (resolvedStage.isRejected) {
        pushCur("CURRENT_REJECTED", "rejected");
        if (resolvedStage.rejectionReasonCode === "JUNK") pushCur("CURRENT_JUNK", "junk");
        else if (resolvedStage.rejectionReasonCode === "NOT_INTERESTED") pushCur("CURRENT_NOT_INTERESTED", "notInterested");
        else if (resolvedStage.rejectionReasonCode === "DEAL_LOST") pushCur("CURRENT_DEAL_LOST", "dealLost");
        else if (resolvedStage.rejectionReasonCode === "BOOKED_OTHER") pushCur("CURRENT_BOOKED_OTHER", "bookedOther");
        else if (resolvedStage.rejectionReasonCode === "BOOKED_BY_SOMEONE") pushCur("CURRENT_BOOKED_BY_SOMEONE", "bookedBySomeone");
        else countsByEmp.get(ownerId)!.reconciliation!.legacyRejected += 1;
      } else if (resolvedStage.stageCode === "CONNECTED") {
        pushCur("CURRENT_CONNECTED", "connected");
      } else if (resolvedStage.stageCode === "DETAILS_SHARED") {
        pushCur("CURRENT_DETAILS_SHARED", "detailsShared");
      } else if (resolvedStage.stageCode === "MEETING_PLAN") {
        pushCur("CURRENT_MEETING_PLAN", "meetingPlan");
      } else if (resolvedStage.stageCode === "SITE_VISIT_PLAN") {
        pushCur("CURRENT_SITE_VISIT_PLAN", "siteVisitPlan");
      } else if (resolvedStage.stageCode === "MEETING_DONE") {
        pushCur("CURRENT_MEETING_DONE", "meetingDone");
      } else if (resolvedStage.stageCode === "SITE_VISIT_COMPLETED") {
        pushCur("CURRENT_SITE_VISIT_COMPLETED", "siteVisitCompleted");
      } else if (resolvedStage.stageCode === "NEGOTIATION") {
        pushCur("CURRENT_NEGOTIATION", "negotiation");
      } else if (resolvedStage.stageCode === "DEAL_DONE") {
        pushCur("CURRENT_DEAL_DONE", "dealDone");
      } else if (resolvedStage.stageCode === "DNC") {
        pushCur("CURRENT_DNC", "dnc");
        countsByEmp.get(ownerId)!.reconciliation!.dnc += 1;
      }
    }

    // Compute exact per-employee mathematical reconciliation
    for (const c of countsByEmp.values()) {
      const rec = c.reconciliation!;
      const cs = c.currentStages;
      const explained =
        c.newLeads +
        rec.olderUntouchedNewLeads +
        cs.connected +
        cs.detailsShared +
        cs.meetingPlan +
        cs.siteVisitPlan +
        cs.meetingDone +
        cs.siteVisitCompleted +
        cs.negotiation +
        cs.dealDone +
        cs.notInterested +
        cs.dealLost +
        cs.junk +
        cs.bookedOther +
        cs.bookedBySomeone +
        rec.legacyRejected +
        rec.dnc;
      rec.unexplainedDifference = c.totalAssignedLeads - explained;
    }

    // Check historical performers' leads outside current ownership in one batch.
    const missing = new Set<string>();
    for (const act of activities) {
      const id = toIdStr(act.enquiryId);
      if (
        id &&
        Types.ObjectId.isValid(id) &&
        !leadById.has(id) &&
        !excludedAutoLeadIds.has(id)
      )
        missing.add(id);
    }
    if (missing.size) {
      const extras = await findLean(
        Enquiry,
        { _id: { $in: Array.from(missing, (id) => new Types.ObjectId(id)) } },
        "_id assignedTo leadOrigin automationMetadata source unassignedReason",
      );
      for (const lead of extras) {
        const id = toIdStr(lead._id);
        if (id && isRawPoolContact(lead)) excludedAutoLeadIds.add(id);
      }
    }
    const bestTaskByLead = selectFollowUps(
      tasks,
      leadById,
      empIdSet,
      params.bounds.referenceNow,
    );
    for (const entry of bestTaskByLead.values()) {
      if (entry.bucket === "PENDING") {
        pendingTasksByEmp.get(entry.ownerId)!.push(entry.task);
        countsByEmp.get(entry.ownerId)!.pendingFollowUps += 1;
      } else if (entry.bucket === "TODAY") {
        todaysTasksByEmp.get(entry.ownerId)!.push(entry.task);
        countsByEmp.get(entry.ownerId)!.todaysFollowUps += 1;
      } else {
        futureTasksByEmp.get(entry.ownerId)!.push(entry.task);
        countsByEmp.get(entry.ownerId)!.futureFollowUps += 1;
      }
    }

    // Deduplicate linked task/activity records and exclude system/auto/background events
    const seenActivityIds = new Set<string>();
    const seenTaskCompletionKeys = new Set<string>();
    const seenTaskOutcomeKeys = new Set<string>();

    for (const act of activities) {
      const actorId = toIdStr(act.performedBy ?? act.createdById);
      if (!actorId || !empIdSet.has(actorId)) continue;
      if (act.isSystem === true || act.actorRole === "SYSTEM") continue;
      const actType = String(act.type || "");
      if (EXCLUDED_ACTIVITY_TYPES.has(actType)) continue;
      if (!isInDateRange(act.createdAt, params.bounds)) continue;
      const actEnqId = toIdStr(act.enquiryId);
      if (!actEnqId || excludedAutoLeadIds.has(actEnqId)) continue;

      const actId = toIdStr(act._id ?? act.id);
      if (actId) {
        if (seenActivityIds.has(actId)) continue;
        seenActivityIds.add(actId);
      }

      const metaTaskId = toIdStr(act.metadata?.taskId);
      const outcome = resolveActivityCanonicalOutcome(act);
      const isInteraction =
        COMPLETED_INTERACTION_TYPES.has(actType) || Boolean(outcome);

      if (isInteraction) {
        const compKey = metaTaskId ? `${actorId}::${metaTaskId}` : null;
        if (!compKey || !seenTaskCompletionKeys.has(compKey)) {
          if (compKey) seenTaskCompletionKeys.add(compKey);
          completedActivitiesByEmp.get(actorId)!.push(act);
          countsByEmp.get(actorId)!.completedFollowUps += 1;
        }
      }

      if (outcome) {
        const outKey = metaTaskId
          ? `${actorId}::${outcome}::${metaTaskId}`
          : null;
        if (!outKey || !seenTaskOutcomeKeys.has(outKey)) {
          if (outKey) seenTaskOutcomeKeys.add(outKey);
          outcomeActivitiesByEmp.get(actorId)!.get(outcome)!.push(act);
          countsByEmp.get(actorId)!.outcomes[outcome] += 1;
        }
      }
    }

    return {
      assignedLeadsByEmp,
      newLeadsByEmp,
      pendingTasksByEmp,
      todaysTasksByEmp,
      futureTasksByEmp,
      completedActivitiesByEmp,
      currentStageLeadsByEmp,
      outcomeActivitiesByEmp,
      countsByEmp,
    };
  }

  private async countEligibleUnassignedPools(): Promise<{
    manualUnassignedLeads: number;
    bulkUploadedUnassignedLeads: number;
  }> {
    const manualFilter = buildEligiblePoolMongoFilter("MANUAL");
    const bulkFilter = buildEligiblePoolMongoFilter("BULK_UPLOADED");

    if (typeof Enquiry.countDocuments === "function") {
      const [manualCount, bulkCount] = await Promise.all([
        Enquiry.countDocuments(manualFilter),
        Enquiry.countDocuments(bulkFilter),
      ]);
      return {
        manualUnassignedLeads: Number(manualCount || 0),
        bulkUploadedUnassignedLeads: Number(bulkCount || 0),
      };
    }

    const allUnassigned = await Enquiry.find({
      assignedTo: null,
      status: "ACTIVE",
    }).lean();
    let manual = 0;
    let bulk = 0;
    for (const doc of allUnassigned || []) {
      if (isEligibleManualUnassignedDoc(doc)) manual += 1;
      else if (isEligibleBulkUnassignedDoc(doc)) bulk += 1;
    }
    return {
      manualUnassignedLeads: manual,
      bulkUploadedUnassignedLeads: bulk,
    };
  }

  /**
   * Returns sanitized property names ONLY for NewEnquiryModal Round Robin dropdown.
   * Zero agent contact info or internal pointer metadata exposed.
   */
  async getPropertyOptions(actor: AuthUser): Promise<{
    properties: Array<{ id: string; propertyName: string }>;
  }> {
    assertMarketingManager(actor);
    try {
      let q: any = PropertyMapping.find({ isActive: { $ne: false } });
      if (typeof q?.select === "function") q = q.select("_id propertyName");
      if (typeof q?.sort === "function") q = q.sort({ propertyName: 1 });
      if (typeof q?.lean === "function") q = q.lean();
      const docs = (await q) || [];
      return {
        properties: docs
          .filter(
            (d: any) =>
              typeof d?.propertyName === "string" && d.propertyName.trim(),
          )
          .map((d: any) => ({
            id: toIdStr(d._id ?? d.id) || "",
            propertyName: d.propertyName.trim(),
          })),
      };
    } catch {
      return { properties: [] };
    }
  }

  /**
   * Resolves a unique lead's applicable current genuine interaction stage key
   * using the single canonical operational stage resolver.
   * Untouched new leads ALWAYS map to NEW_NO_INTERACTION (never NO_ANSWER).
   */
  private resolveLeadStageKey(
    lead: any,
    taskState?: LeadStageTaskState,
  ): MmDashboardStageKey {
    if (!lead || typeof lead !== "object") return "NEW_NO_INTERACTION";
    return resolveCurrentOperationalStage(lead, { taskState }).mmStageKey;
  }

  /**
   * Resolves the stage category of an outstanding scheduled follow-up task:
   * 1. Authoritative active non-superseded scheduled milestones (SITE_VISIT -> SITE_VISIT_PLANNED, MEETING -> MEETING_SCHEDULED)
   * 2. Otherwise resolved current operational stage (never schema-default CONNECTED on untouched initial tasks)
   */
  private resolveScheduledFollowUpStageKey(
    lead: any,
    task?: any,
    taskState?: LeadStageTaskState,
  ): MmDashboardStageKey {
    const purpose = String(task?.purpose || "").trim().toUpperCase();
    const resolved = resolveCurrentOperationalStage(lead, { taskState });
    if (purpose === "SITE_VISIT" && resolved.isOutstandingSiteVisit) {
      return "SITE_VISIT_PLANNED";
    }
    if (purpose === "MEETING" && resolved.isOutstandingMeeting) {
      return "MEETING_SCHEDULED";
    }
    return resolved.mmStageKey;
  }

  private async loadStageTaskStateForLeads(
    leadDocs: ReadonlyArray<any>,
  ): Promise<Map<string, LeadStageTaskState>> {
    const leadMap = new Map<string, any>();
    for (const d of leadDocs) {
      const lid = toIdStr(d?._id ?? d?.id);
      if (lid && !leadMap.has(lid)) leadMap.set(lid, d);
    }
    const objIds = Array.from(leadMap.keys())
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (objIds.length === 0) return new Map();
    const stageTasks = await queryFollowUpHistorySafe(async () => {
      let q: any = FollowUpTask.find({
        enquiryId: { $in: objIds },
        purpose: { $in: ["MEETING", "SITE_VISIT"] },
      });
      if (typeof q?.select === "function") {
        q = q.select("_id enquiryId assignedTo purpose status followUpDate followUpTime createdAt");
      }
      if (typeof q?.lean === "function") q = q.lean();
      return (await q) || [];
    });
    return buildStageTaskStateMap(stageTasks, leadMap);
  }

  async getDashboardOverviewMatrix(
    actor: AuthUser,
    query: {
      period?: string;
      dateFrom?: string;
      dateTo?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
    },
  ): Promise<MmDashboardOverviewResponse> {
    assertMarketingManager(actor);
    const { bounds, newLeadItems, todayItems, pendingItems, futureItems } =
      await this.loadDashboardUnifiedItems({
        actor,
        period: query.period,
        dateFrom: query.dateFrom || query.startDate,
        dateTo: query.dateTo || query.endDate,
        managerId: query.managerId,
        teamLeaderId: query.teamLeaderId,
        assignedTo: query.assignedTo || query.salesAgentId,
      });

    const totals = {
      newLeads: 0,
      todaysLeads: 0,
      pendingLeads: 0,
      futureLeads: 0,
    };
    const rows: MmDashboardMatrixRow[] = MM_DASHBOARD_STAGE_ROWS.map((r) => {
      const newLeads = newLeadItems.filter(
        (item) => item.outcome === r.key,
      ).length;
      const todaysLeads = todayItems.filter(
        (item) => item.outcome === r.key,
      ).length;
      const pendingLeads = pendingItems.filter(
        (item) => item.outcome === r.key,
      ).length;
      const futureLeads = futureItems.filter(
        (item) => item.outcome === r.key,
      ).length;
      totals.newLeads += newLeads;
      totals.todaysLeads += todaysLeads;
      totals.pendingLeads += pendingLeads;
      totals.futureLeads += futureLeads;
      return {
        stageKey: r.key,
        stageLabel: r.label,
        newLeads,
        todaysLeads,
        pendingLeads,
        futureLeads,
      };
    });

    return {
      period: {
        preset: bounds.preset,
        timeZone: bounds.timeZone,
        startDateKey: bounds.startDateKey,
        endDateKey: bounds.endDateKey,
        todayKey: bounds.todayKey,
      },
      semantics: {
        newLeads:
          "Untouched CRM leads created in the selected IST period, including eligible unassigned leads when unfiltered.",
        todaysLeads:
          "Unique eligible leads with remaining outstanding follow-ups scheduled for today (IST) — independent of historical date range.",
        pendingLeads:
          "Unique leads with overdue follow-ups per CRM IST scheduling rules (excluding terminal leads).",
        futureLeads:
          "Unique leads with upcoming follow-ups scheduled after today (IST) (excluding terminal leads).",
      },
      rows,
      totals,
    };
  }

  /**
   * Resolves a lead's authoritative Lead Qualification Matrix category & percentage
   * exclusively from its resolved Current Operational Stage.
   * Rejected/terminal non-converted stages and DNC return null (excluded).
   */
  private resolveLeadQualification(
    lead: any,
    options?: {
      isUntouchedNewLead?: boolean;
      taskState?: LeadStageTaskState;
    },
  ): {
    category: MmQualCategory;
    percentage: number;
    stageCode: string;
    stageLabel: string;
  } | null {
    if (!lead || typeof lead !== "object") return null;
    if (lead.isActive === false || isRawPoolContact(lead)) return null;
    const resolvedStage = resolveCurrentOperationalStage(lead, {
      isUntouchedNewLead: options?.isUntouchedNewLead,
      taskState: options?.taskState,
    });
    const qual = resolveQualificationFromStage(resolvedStage);
    if (!qual) return null;
    return {
      category: qual.category,
      percentage: qual.percentage,
      stageCode: qual.stageCode,
      stageLabel: qual.stageLabel,
    };
  }

  private formatWorkflowStageLabel(stage: string): string {
    switch (stage) {
      case "DEAL_DONE":
        return "Deal Done";
      case "SITE_VISIT_PLAN":
        return "Site Visit Planned";
      case "MEETING_PLAN":
        return "Meeting Planned";
      case "FOLLOW_UP":
        return "Follow-up";
      default:
        return stage || "Follow-up";
    }
  }

  /**
   * Shared dataset loader for Dashboard Sections, New Leads Table, Employee Breakdown,
   * Qualification Matrix, and Restricted Matching Leads Drill-Down.
   * Guarantees: Dashboard Count === Sum(Employee Breakdown) === Matching Leads Total.
   */
  private async loadDashboardUnifiedItems(params: {
    actor: AuthUser;
    period?: string;
    dateFrom?: string;
    dateTo?: string;
    managerId?: string;
    teamLeaderId?: string;
    assignedTo?: string;
    referenceNow?: Date;
  }): Promise<{
    bounds: MmPeriodBounds;
    todayIstKey: string;
    nodeById: Map<string, MmHierarchyOption>;
    hasHierarchyFilter: boolean;
    newLeadItems: Array<{
      enquiryId: string;
      leadDoc: any;
      ownerId: string | null;
      performedById: string | null;
      outcome: MmDashboardStageKey;
      followUpDateTime: string | null;
    }>;
    pendingItems: Array<{
      enquiryId: string;
      leadDoc: any;
      ownerId: string | null;
      performedById: string | null;
      outcome: MmDashboardStageKey;
      followUpDateTime: string | null;
      scheduledDateKey?: string | null;
      scheduledTime?: string | null;
      sortTs?: number;
    }>;
    todayItems: Array<{
      enquiryId: string;
      leadDoc: any;
      ownerId: string | null;
      performedById: string | null;
      outcome: MmDashboardStageKey;
      followUpDateTime: string | null;
      scheduledDateKey?: string | null;
      scheduledTime?: string | null;
      sortTs?: number;
    }>;
    futureItems: Array<{
      enquiryId: string;
      leadDoc: any;
      ownerId: string | null;
      performedById: string | null;
      outcome: MmDashboardStageKey;
      followUpDateTime: string | null;
      scheduledDateKey?: string | null;
      scheduledTime?: string | null;
      sortTs?: number;
    }>;
    qualificationItems: Array<{
      enquiryId: string;
      leadDoc: any;
      ownerId: string | null;
      performedById: string | null;
      outcome: MmDashboardStageKey;
      qualCategory: MmQualCategory;
      qualPct: number;
      isUntouchedNewLead?: boolean;
      currentStageCode?: string;
      currentStageLabel?: string;
      followUpDateTime: string | null;
    }>;
  }> {
    const now = params.referenceNow ?? new Date();
    const bounds = resolveMmPeriodBounds({
      period: params.period,
      startDate: params.dateFrom,
      endDate: params.dateTo,
      referenceNow: now,
    });
    const todayIstKey = getIstDateKey(now);

    const { nodes, nodeById } = await this.loadSalesOrgHierarchy();
    const hasHierarchyFilter = Boolean(
      (params.managerId && params.managerId !== "ALL") ||
      (params.teamLeaderId && params.teamLeaderId !== "ALL") ||
      (params.assignedTo && params.assignedTo !== "ALL"),
    );
    const scoped = this.filterScopedEmployees(nodes, {
      managerId: params.managerId,
      teamLeaderId: params.teamLeaderId,
      salesAgentId: params.assignedTo,
    });
    const empIds = scoped.map((n) => n.id);
    const empIdSet = new Set(empIds);
    const objIds = empIds
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));

    const findLean = async (
      model: any,
      filter: Record<string, any>,
      select?: string,
    ) => {
      let q: any = model.find(filter);
      if (select && typeof q?.select === "function") q = q.select(select);
      if (typeof q?.lean === "function") q = q.lean();
      return (await q) || [];
    };

    const leadSelect =
      "_id enquiryId name assignedTo assignedAt currentStage status source importId leadOrigin isActive isDoNotContact automationMetadata unassignedReason lastFollowUpOutcome lastFollowUpAt qualification journeyProgress journeyMilestones dealDone rejection meetingPlan siteVisitPlan nextFollowUpDate nextFollowUpTime createdAt updatedAt";

    const assignedFilter: Record<string, any> = hasHierarchyFilter
      ? {
          assignedTo: { $in: objIds },
          $nor: [UNCONFIRMED_AUTOMATION_ENQUIRY_MATCH],
        }
      : {
          $or: [
            { assignedTo: { $in: objIds } },
            buildEligiblePoolMongoFilter("MANUAL"),
            buildEligiblePoolMongoFilter("BULK_UPLOADED"),
          ],
          $nor: [UNCONFIRMED_AUTOMATION_ENQUIRY_MATCH],
        };

    const scopedLeads =
      objIds.length === 0 && hasHierarchyFilter
        ? []
        : await findLean(Enquiry, assignedFilter, leadSelect);

    const leadById = new Map<string, any>();
    for (const l of scopedLeads || []) {
      const lid = toIdStr(l._id ?? l.id);
      if (lid && !isRawPoolContact(l)) leadById.set(lid, l);
    }

    // 1. NEW LEADS (unique untouched non-automation leads inside selected IST range, verified ALL-TIME)
    const newLeadItems: any[] = [];
    const seenNewIds = new Set<string>();
    const newLeadCandidates: Array<{ lid: string; ownerId: string | null; lead: any }> = [];
    for (const l of leadById.values()) {
      if (!isInDateRange(l.createdAt, bounds) || !isUntouchedNewLeadForMm(l))
        continue;
      const ownerId = toIdStr(l.assignedTo);
      if (ownerId && !empIdSet.has(ownerId)) continue;
      if (!ownerId) {
        if (hasHierarchyFilter) continue;
        if (
          !isEligibleManualUnassignedDoc(l) &&
          !isEligibleBulkUnassignedDoc(l)
        )
          continue;
      }
      const lid = toIdStr(l._id ?? l.id)!;
      if (seenNewIds.has(lid)) continue;
      seenNewIds.add(lid);
      newLeadCandidates.push({ lid, ownerId: ownerId || null, lead: l });
    }
    if (newLeadCandidates.length > 0) {
      let processedNewLeadIds: Set<string>;
      try {
        processedNewLeadIds = await findHistoricallyProcessedEnquiryIds(
          newLeadCandidates.map((c) => c.lid),
          { EnquiryActivity, FollowUpTask },
        );
      } catch (err) {
        if (err instanceof NewLeadEligibilityError) {
          throw new MarketingManagerHttpError(err.statusCode, err.message);
        }
        throw new MarketingManagerHttpError(
          503,
          "Unable to verify New Leads follow-up history right now. Please try again.",
        );
      }
      for (const { lid, ownerId, lead: l } of newLeadCandidates) {
        if (processedNewLeadIds.has(lid)) continue;
        newLeadItems.push({
          enquiryId: lid,
          leadDoc: l,
          ownerId,
          performedById: null,
          outcome: this.resolveLeadStageKey(l),
          followUpDateTime: l.nextFollowUpDate
            ? `${getIstDateKey(new Date(l.nextFollowUpDate))}${l.nextFollowUpTime ? ` ${l.nextFollowUpTime}` : ""}`
            : null,
        });
      }
    }

    // 2, 3 & 4. TODAY'S, PENDING & FUTURE OUTSTANDING FOLLOW-UPS via canonical
    // calendar-day classifyFollowUpBucket (Asia/Kolkata) with priority Pending > Today > Future.
    // Completed activities remain strictly in Team Performance / Daily Work Reports.
    const pendingItems: any[] = [];
    const todayItems: any[] = [];
    const futureItems: any[] = [];
    const ids = Array.from(leadById.keys())
      .filter(
        (id) =>
          Types.ObjectId.isValid(id) &&
          !isTaskParentIneligible(leadById.get(id)) &&
          empIdSet.has(toIdStr(leadById.get(id).assignedTo) || ""),
      )
      .map((id) => new Types.ObjectId(id));
    const [tasks, stageTasks] = ids.length
      ? await Promise.all([
          queryFollowUpHistorySafe(() =>
            findLean(
              FollowUpTask,
              {
                enquiryId: { $in: ids },
                status: { $in: ["PENDING", "IN_PROGRESS", "RESCHEDULED"] },
              },
              "_id enquiryId assignedTo status followUpDate followUpTime purpose isInitialTask createdAt",
            ),
          ),
          queryFollowUpHistorySafe(() =>
            findLean(
              FollowUpTask,
              {
                enquiryId: { $in: ids },
                purpose: { $in: ["MEETING", "SITE_VISIT"] },
              },
              "_id enquiryId assignedTo purpose status followUpDate followUpTime createdAt",
            ),
          ),
        ])
      : [[], []];
    const stageTaskStateByLeadId = buildStageTaskStateMap(stageTasks, leadById);

    for (const [
      eid,
      { task: t, bucket, ownerId: currentOwnerId, sortTs },
    ] of selectFollowUps(tasks, leadById, empIdSet, now)) {
      const parent = leadById.get(eid);
      const scheduledDateKey = t.followUpDate
        ? getIstDateKey(new Date(t.followUpDate))
        : null;
      const scheduledTime =
        typeof t.followUpTime === "string" && t.followUpTime.trim()
          ? t.followUpTime.trim()
          : null;
      const fuLabel = scheduledDateKey
        ? `${scheduledDateKey}${scheduledTime ? ` ${scheduledTime}` : ""}`
        : null;
      const row = {
        enquiryId: eid,
        leadDoc: parent,
        ownerId: currentOwnerId,
        performedById: null,
        outcome: this.resolveScheduledFollowUpStageKey(
          parent,
          t,
          stageTaskStateByLeadId.get(eid),
        ),
        followUpDateTime: fuLabel,
        scheduledDateKey,
        scheduledTime,
        sortTs,
      };
      if (bucket === "PENDING") pendingItems.push(row);
      else if (bucket === "TODAY") todayItems.push(row);
      else futureItems.push(row);
    }

    // 5. QUALIFICATION MATRIX ITEMS (scoped non-automation assigned leads using Current Stage)
    const untouchedQualNewLeadIds = new Set<string>();
    const qualNewLeadCandidateIds: string[] = [];
    for (const [lid, l] of leadById.entries()) {
      const ownerId = toIdStr(l.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      if (isUntouchedNewLeadForMm(l)) {
        qualNewLeadCandidateIds.push(lid);
      }
    }
    if (qualNewLeadCandidateIds.length > 0) {
      let processedQualIds: Set<string>;
      try {
        processedQualIds = await findHistoricallyProcessedEnquiryIds(
          qualNewLeadCandidateIds,
          { EnquiryActivity, FollowUpTask },
        );
      } catch (err) {
        if (err instanceof NewLeadEligibilityError) {
          throw new MarketingManagerHttpError(err.statusCode, err.message);
        }
        throw new MarketingManagerHttpError(
          503,
          "Unable to verify Lead Qualification new-lead history right now. Please try again.",
        );
      }
      for (const cid of qualNewLeadCandidateIds) {
        if (!processedQualIds.has(cid)) {
          untouchedQualNewLeadIds.add(cid);
        }
      }
    }

    const qualificationItems: any[] = [];
    const seenQualIds = new Set<string>();
    for (const [lid, l] of leadById.entries()) {
      if (!lid || seenQualIds.has(lid)) continue;
      const ownerId = toIdStr(l.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      const taskState = stageTaskStateByLeadId.get(lid);
      const isUntouchedNew = untouchedQualNewLeadIds.has(lid);
      const qual = this.resolveLeadQualification(l, {
        isUntouchedNewLead: isUntouchedNew,
        taskState,
      });
      if (!qual) continue;
      // Cold 0% matches Dashboard New Leads KPI period (createdAt); older untouched New Leads
      // report in Cold 10% while keeping truthful currentStageCode/Label ("New Lead").
      const effectiveQualPct =
        qual.stageCode === "NEW_LEAD" && !isInDateRange(l.createdAt, bounds)
          ? 10
          : qual.percentage;
      seenQualIds.add(lid);
      qualificationItems.push({
        enquiryId: lid,
        leadDoc: l,
        ownerId,
        performedById: null,
        outcome: this.resolveLeadStageKey(l, taskState),
        qualCategory: qual.category,
        qualPct: effectiveQualPct,
        isUntouchedNewLead: isUntouchedNew,
        currentStageCode: qual.stageCode,
        currentStageLabel: qual.stageLabel,
        followUpDateTime: l.nextFollowUpDate
          ? `${getIstDateKey(new Date(l.nextFollowUpDate))}${l.nextFollowUpTime ? ` ${l.nextFollowUpTime}` : ""}`
          : null,
      });
    }

    return {
      bounds,
      todayIstKey,
      nodeById,
      hasHierarchyFilter,
      newLeadItems,
      pendingItems,
      todayItems,
      futureItems,
      qualificationItems,
    };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/sections
   * Single fast aggregated response for Pending, Today's, Future, Qualification Matrix, and New Leads total.
   */
  async getDashboardSections(
    actor: AuthUser,
    query: {
      period?: string;
      dateFrom?: string;
      dateTo?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
    },
  ): Promise<MmDashboardSectionsResponse> {
    assertMarketingManager(actor);
    const data = await this.loadDashboardUnifiedItems({
      actor,
      period: query.period,
      dateFrom: query.dateFrom || query.startDate,
      dateTo: query.dateTo || query.endDate,
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
    });

    const tallyStages = (items: Array<{ outcome: MmDashboardStageKey }>) => {
      const counts = new Map<MmDashboardStageKey, number>();
      for (const r of MM_DASHBOARD_STAGE_ROWS) counts.set(r.key, 0);
      for (const it of items) {
        counts.set(it.outcome, (counts.get(it.outcome) || 0) + 1);
      }
      return {
        total: items.length,
        stages: MM_DASHBOARD_STAGE_ROWS.map((r) => ({
          key: r.key,
          label: r.label,
          count: counts.get(r.key) || 0,
        })),
      };
    };

    const matrix = {
      HOT: { 40: 0, 60: 0, 80: 0 } as Record<number, number>,
      WARM: { 20: 0, 30: 0, 50: 0 } as Record<number, number>,
      COLD: { 0: 0, 10: 0 } as Record<number, number>,
      COMPLETED: { 100: 0 } as Record<number, number>,
    };
    for (const pct of QUALIFICATION_MATRIX_ACTIVE_PERCENT_VALUES) {
      matrix.HOT[pct] = 0;
      matrix.WARM[pct] = 0;
      matrix.COLD[pct] = 0;
    }

    let totalHot = 0;
    let totalWarm = 0;
    let totalCold = 0;
    let totalCompletedDeals = 0;

    for (const q of data.qualificationItems) {
      if (q.qualCategory === "HOT") {
        totalHot += 1;
        matrix.HOT[q.qualPct] = (matrix.HOT[q.qualPct] || 0) + 1;
      } else if (q.qualCategory === "WARM") {
        totalWarm += 1;
        matrix.WARM[q.qualPct] = (matrix.WARM[q.qualPct] || 0) + 1;
      } else if (q.qualCategory === "COLD") {
        totalCold += 1;
        matrix.COLD[q.qualPct] = (matrix.COLD[q.qualPct] || 0) + 1;
      } else if (q.qualCategory === "COMPLETED") {
        totalCompletedDeals += 1;
        matrix.COMPLETED[100] = (matrix.COMPLETED[100] || 0) + 1;
      }
    }

    return {
      period: {
        preset: data.bounds.preset,
        timeZone: data.bounds.timeZone,
        startDateKey: data.bounds.startDateKey,
        endDateKey: data.bounds.endDateKey,
        todayKey: data.todayIstKey,
      },
      newLeadsTotal: data.newLeadItems.length,
      pending: tallyStages(data.pendingItems),
      today: {
        ...tallyStages(data.todayItems),
        timeZone: IST_TIMEZONE,
      },
      future: tallyStages(data.futureItems),
      qualification: {
        totalHot,
        totalWarm,
        totalCold,
        totalCompletedDeals,
        matrix,
      },
    };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/workload/summary
   * Combined employee-wise Team Follow-up Summary (New Leads, Pending, Today's, Future).
   * - New Leads respects the selected reporting period (creation date).
   * - Pending, Today's, and Future reflect current outstanding workload (date + time IST),
   *   independent of historical reporting period filters.
   * - Includes eligible zero-count employees and directly owned Manager/TL work without double-counting.
   */
  async getDashboardWorkloadSummary(
    actor: AuthUser,
    query: {
      period?: string;
      dateFrom?: string;
      dateTo?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
      referenceNow?: Date;
    },
  ): Promise<MmCombinedWorkloadSummaryResponse> {
    assertMarketingManager(actor);
    const now = query.referenceNow ?? new Date();
    const data = await this.loadDashboardUnifiedItems({
      actor,
      period: query.period,
      dateFrom: query.dateFrom || query.startDate,
      dateTo: query.dateTo || query.endDate,
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
      referenceNow: now,
    });

    const scopedEmployees = this.filterScopedEmployees(
      Array.from(data.nodeById.values()),
      {
        managerId: query.managerId,
        teamLeaderId: query.teamLeaderId,
        salesAgentId: query.assignedTo || query.salesAgentId,
      },
    );

    const rowMap = new Map<string, MmCombinedWorkloadSummaryRow>();
    const ensureRow = (empId: string): MmCombinedWorkloadSummaryRow => {
      const existing = rowMap.get(empId);
      if (existing) return existing;
      const node = data.nodeById.get(empId);
      const mgrNode = node?.managerId ? data.nodeById.get(node.managerId) : null;
      const tlNode = node?.teamLeaderId ? data.nodeById.get(node.teamLeaderId) : null;
      const created: MmCombinedWorkloadSummaryRow = {
        srNo: 0,
        employeeId: empId,
        employeeName: node?.name || "Sales Employee",
        employeeRole: node?.role || "SALES",
        reportingManager: mgrNode?.name || null,
        reportingTeamLeader: tlNode?.name || null,
        newLeadsCount: 0,
        pendingCount: 0,
        todayCount: 0,
        futureCount: 0,
        isUnassigned: false,
      };
      rowMap.set(empId, created);
      return created;
    };

    for (const node of scopedEmployees) {
      ensureRow(node.id);
    }

    let unassignedNewCount = 0;
    const seenNew = new Set<string>();
    for (const it of data.newLeadItems) {
      const eid = String(it.enquiryId || "");
      if (!eid || seenNew.has(eid)) continue;
      seenNew.add(eid);
      if (it.ownerId) ensureRow(it.ownerId).newLeadsCount += 1;
      else unassignedNewCount += 1;
    }

    const seenPending = new Set<string>();
    for (const it of data.pendingItems) {
      const eid = String(it.enquiryId || "");
      if (!eid || seenPending.has(eid) || !it.ownerId) continue;
      seenPending.add(eid);
      ensureRow(it.ownerId).pendingCount += 1;
    }

    const seenToday = new Set<string>();
    for (const it of data.todayItems) {
      const eid = String(it.enquiryId || "");
      if (!eid || seenToday.has(eid) || !it.ownerId) continue;
      seenToday.add(eid);
      ensureRow(it.ownerId).todayCount += 1;
    }

    const seenFuture = new Set<string>();
    for (const it of data.futureItems) {
      const eid = String(it.enquiryId || "");
      if (!eid || seenFuture.has(eid) || !it.ownerId) continue;
      seenFuture.add(eid);
      ensureRow(it.ownerId).futureCount += 1;
    }

    const rows = Array.from(rowMap.values()).sort(
      (a, b) =>
        b.pendingCount + b.todayCount + b.newLeadsCount + b.futureCount -
          (a.pendingCount + a.todayCount + a.newLeadsCount + a.futureCount) ||
        a.employeeName.localeCompare(b.employeeName),
    );

    if (unassignedNewCount > 0) {
      rows.push({
        srNo: 0,
        employeeId: "UNASSIGNED",
        employeeName: "Unassigned Pool",
        employeeRole: "UNASSIGNED",
        reportingManager: null,
        reportingTeamLeader: null,
        newLeadsCount: unassignedNewCount,
        pendingCount: 0,
        todayCount: 0,
        futureCount: 0,
        isUnassigned: true,
      });
    }

    rows.forEach((r, idx) => {
      r.srNo = idx + 1;
    });

    const totals = rows.reduce(
      (acc, r) => {
        acc.newLeads += r.newLeadsCount;
        acc.pending += r.pendingCount;
        acc.today += r.todayCount;
        acc.future += r.futureCount;
        return acc;
      },
      { newLeads: 0, pending: 0, today: 0, future: 0 },
    );

    const nextTransitionAt = computeNextTransitionAtIso(
      data.todayItems.map((it) => ({
        followUpDate: it.scheduledDateKey || undefined,
        followUpTime: it.scheduledTime || undefined,
      })),
      now,
      IST_TIMEZONE,
    );

    return {
      period: {
        preset: data.bounds.preset,
        timeZone: data.bounds.timeZone,
        startDateKey: data.bounds.startDateKey,
        endDateKey: data.bounds.endDateKey,
        todayKey: data.todayIstKey,
      },
      evaluatedAt: now.toISOString(),
      nextTransitionAt,
      totals,
      rows,
    };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/workload
   * Dedicated employee/org workload details API supporting NEW, PENDING, TODAY, and FUTURE
   * with clickable mutually exclusive stage breakdowns, masked contact PII, and server pagination.
   */
  async getDashboardWorkloadDetails(
    actor: AuthUser,
    query: {
      employeeId?: string;
      type?: string;
      stage?: string;
      search?: string;
      period?: string;
      dateFrom?: string;
      dateTo?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
      page?: number;
      limit?: number;
      referenceNow?: Date;
    },
  ): Promise<MmWorkloadDetailsResponse> {
    assertMarketingManager(actor);
    const now = query.referenceNow ?? new Date();
    const rawType = String(query.type || "TODAY").trim().toUpperCase();
    const type: MmWorkloadCategory =
      rawType === "NEW" || rawType === "PENDING" || rawType === "TODAY" || rawType === "FUTURE"
        ? (rawType as MmWorkloadCategory)
        : "TODAY";

    const data = await this.loadDashboardUnifiedItems({
      actor,
      period: query.period,
      dateFrom: query.dateFrom || query.startDate,
      dateTo: query.dateTo || query.endDate,
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
      referenceNow: now,
    });

    const dedupe = (list: any[]) => {
      const seen = new Set<string>();
      return list.filter((it) => {
        const eid = String(it.enquiryId || "");
        if (!eid || seen.has(eid)) return false;
        seen.add(eid);
        return true;
      });
    };

    const rawEmpId = typeof query.employeeId === "string" ? query.employeeId.trim() : "";
    let resolvedEmployee: MmWorkloadDetailsResponse["employee"] = null;
    const matchEmp = (it: any) => {
      if (!rawEmpId || rawEmpId.toUpperCase() === "ALL") return true;
      if (rawEmpId.toUpperCase() === "UNASSIGNED") return !it.ownerId;
      return it.ownerId === rawEmpId;
    };

    if (rawEmpId && rawEmpId.toUpperCase() !== "ALL") {
      if (rawEmpId.toUpperCase() === "UNASSIGNED") {
        resolvedEmployee = { id: "UNASSIGNED", name: "Unassigned Pool", role: "UNASSIGNED" };
      } else {
        const node = data.nodeById.get(rawEmpId);
        resolvedEmployee = {
          id: rawEmpId,
          name: node?.name || "Sales Employee",
          role: node?.role || "SALES",
        };
      }
    }

    const newSet = dedupe(data.newLeadItems).filter(matchEmp);
    const pendingSet = dedupe(data.pendingItems).filter(matchEmp);
    const todaySet = dedupe(data.todayItems).filter(matchEmp);
    const futureSet = dedupe(data.futureItems).filter(matchEmp);

    const activePool =
      type === "NEW"
        ? newSet
        : type === "PENDING"
          ? pendingSet
          : type === "TODAY"
            ? todaySet
            : futureSet;

    const stageCountsMap = new Map<MmDashboardStageKey, number>();
    if (type !== "NEW") {
      for (const r of MM_DASHBOARD_STAGE_ROWS) {
        if (
          r.key === "DEAL_DONE" ||
          r.key === "DEAL_LOST" ||
          r.key === "JUNK" ||
          r.key === "NOT_INTERESTED" ||
          r.key === "BOOKED_OUTER_SIDE"
        ) {
          continue;
        }
        stageCountsMap.set(r.key, 0);
      }
      for (const it of activePool) {
        const key = it.outcome || "NEW_NO_INTERACTION";
        stageCountsMap.set(key, (stageCountsMap.get(key) || 0) + 1);
      }
    }
    const stages =
      type === "NEW"
        ? []
        : MM_DASHBOARD_STAGE_ROWS.filter((r) => stageCountsMap.has(r.key)).map((r) => ({
            key: r.key,
            label: r.label,
            count: stageCountsMap.get(r.key) || 0,
          }));

    let items = activePool;
    const rawStage = typeof query.stage === "string" ? query.stage.trim().toUpperCase() : "";
    if (type !== "NEW" && rawStage && rawStage !== "ALL") {
      items = items.filter((it) => it.outcome === rawStage);
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim().toLowerCase();
      items = items.filter((it) => {
        const d = it.leadDoc || {};
        const node = it.ownerId ? data.nodeById.get(it.ownerId) : null;
        return (
          String(d.name || "").toLowerCase().includes(q) ||
          formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId }).toLowerCase().includes(q) ||
          String(d.source || "").toLowerCase().includes(q) ||
          String(node?.name || "").toLowerCase().includes(q)
        );
      });
    }

    const parseMs = (raw: unknown): number => {
      if (!raw) return -1;
      const dt = raw instanceof Date ? raw : new Date(String(raw));
      const ms = dt.getTime();
      return Number.isNaN(ms) ? -1 : ms;
    };

    items = [...items].sort((a, b) => {
      if (type === "NEW") {
        const tA = parseMs(a.leadDoc?.createdAt);
        const tB = parseMs(b.leadDoc?.createdAt);
        if (tA !== tB) return tB - tA;
        return String(b.enquiryId).localeCompare(String(a.enquiryId));
      }
      const tA = typeof a.sortTs === "number" ? a.sortTs : Number.MAX_SAFE_INTEGER;
      const tB = typeof b.sortTs === "number" ? b.sortTs : Number.MAX_SAFE_INTEGER;
      if (tA !== tB) return tA - tB;
      return String(a.enquiryId).localeCompare(String(b.enquiryId));
    });

    const formatOverdueLabel = (scheduledDateKey?: string | null, scheduledTime?: string | null): string | null => {
      if (type !== "PENDING" || !scheduledDateKey) return null;
      const schedUtc = zonedDateTimeToUtcDate(scheduledDateKey, scheduledTime || undefined, IST_TIMEZONE);
      if (!schedUtc) return null;
      const diffMins = Math.max(1, Math.floor((now.getTime() - schedUtc.getTime()) / 60_000));
      if (diffMins < 60) return `${diffMins}m overdue`;
      const hrs = Math.floor(diffMins / 60);
      if (hrs < 24) return `${hrs}h ${diffMins % 60}m overdue`;
      const days = Math.floor(hrs / 24);
      return `${days}d ${hrs % 24}h overdue`;
    };

    const allowedLimits = new Set([10, 25, 50]);
    const parsedLimit = Number(query.limit || 10);
    const limit = allowedLimits.has(parsedLimit) ? parsedLimit : 10;
    const page = Math.max(1, Number.parseInt(String(query.page || "1"), 10) || 1);
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * limit;
    const slice = items.slice(startIdx, startIdx + limit);
    const wlStageState = await this.loadStageTaskStateForLeads(
      slice.map((it) => it.leadDoc).filter(Boolean),
    );

    const rows: MmWorkloadDetailRow[] = slice.map((it, idx) => {
      const d = it.leadDoc || {};
      const node = it.ownerId ? data.nodeById.get(it.ownerId) : null;
      const prevOut =
        typeof d.lastFollowUpOutcome === "string" && d.lastFollowUpOutcome.trim()
          ? d.lastFollowUpOutcome.trim().toUpperCase()
          : null;
      const stageKey = it.outcome || "NEW_NO_INTERACTION";
      const createdMs = parseMs(d.createdAt);
      const resolvedStage = resolveCurrentOperationalStage(d, {
        isUntouchedNewLead: type === "NEW",
        taskState: wlStageState.get(it.enquiryId),
      });
      return {
        srNo: startIdx + idx + 1,
        id: it.enquiryId,
        leadId: formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId }),
        customerName:
          typeof d.name === "string" && d.name.trim() ? d.name.trim() : "Customer",
        assignedEmployee: node?.name || (it.ownerId ? "Sales Employee" : "Unassigned"),
        assignedEmployeeRole: node?.role || (it.ownerId ? "SALES" : "UNASSIGNED"),
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        leadSource:
          typeof d.source === "string" && d.source.trim() ? d.source.trim() : "Direct",
        currentStage: resolvedStage.stageCode,
        currentStageLabel: resolvedStage.displayLabel,
        previousOutcome: prevOut,
        previousOutcomeLabel: prevOut
          ? MM_STAGE_LABEL_MAP.get(prevOut) || prevOut
          : "No Previous Outcome",
        stageKey,
        stageLabel: MM_STAGE_LABEL_MAP.get(stageKey) || stageKey,
        scheduledDate: type === "NEW" ? null : it.scheduledDateKey || null,
        scheduledTime: type === "NEW" ? null : it.scheduledTime || null,
        overdueDurationLabel: formatOverdueLabel(it.scheduledDateKey, it.scheduledTime),
        createdAt: createdMs >= 0 ? new Date(createdMs).toISOString() : null,
      };
    });

    const nextTransitionAt = computeNextTransitionAtIso(
      data.todayItems.map((it) => ({
        followUpDate: it.scheduledDateKey || undefined,
        followUpTime: it.scheduledTime || undefined,
      })),
      now,
      IST_TIMEZONE,
    );

    return {
      employee: resolvedEmployee,
      type,
      todayKey: data.todayIstKey,
      timeZone: IST_TIMEZONE,
      evaluatedAt: now.toISOString(),
      nextTransitionAt,
      counts: {
        newLeads: newSet.length,
        pending: pendingSet.length,
        today: todaySet.length,
        future: futureSet.length,
      },
      stages,
      total,
      page: safePage,
      limit,
      totalPages,
      rows,
    };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/todays-follow-ups/summary
   * Compact employee-wise Today's Follow-ups summary (remaining outstanding scheduled
   * follow-ups due today IST). Includes zero-count eligible employees and attributes
   * work strictly to current ownership (including Managers/TLs with direct ownership).
   */
  async getDashboardTodaysFollowUpsSummary(
    actor: AuthUser,
    query: {
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
      referenceNow?: Date;
    },
  ): Promise<MmTodaysFollowUpsSummaryResponse> {
    assertMarketingManager(actor);
    const data = await this.loadDashboardUnifiedItems({
      actor,
      period: "today",
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
      referenceNow: query.referenceNow,
    });

    const scopedEmployees = this.filterScopedEmployees(
      Array.from(data.nodeById.values()),
      {
        managerId: query.managerId,
        teamLeaderId: query.teamLeaderId,
        salesAgentId: query.assignedTo || query.salesAgentId,
      },
    );

    const uniqueCountsByOwner = new Map<string, number>();
    const seenEnquiryIds = new Set<string>();
    for (const it of data.todayItems) {
      const eid = String(it.enquiryId || "");
      if (!eid || seenEnquiryIds.has(eid) || !it.ownerId) continue;
      seenEnquiryIds.add(eid);
      uniqueCountsByOwner.set(
        it.ownerId,
        (uniqueCountsByOwner.get(it.ownerId) || 0) + 1,
      );
    }

    const rows: MmTodaysFollowUpsSummaryRow[] = scopedEmployees.map((node) => {
      const mgrNode = node.managerId ? data.nodeById.get(node.managerId) : null;
      const tlNode = node.teamLeaderId
        ? data.nodeById.get(node.teamLeaderId)
        : null;
      return {
        srNo: 0,
        employeeId: node.id,
        employeeName: node.name,
        employeeRole: node.role,
        reportingManager: mgrNode?.name || null,
        reportingTeamLeader: tlNode?.name || null,
        todaysFollowUpsCount: uniqueCountsByOwner.get(node.id) || 0,
      };
    });

    // Defensive: never drop any authorized owner present in todayItems
    const listedIds = new Set(rows.map((r) => r.employeeId));
    for (const [ownerId, count] of uniqueCountsByOwner.entries()) {
      if (listedIds.has(ownerId)) continue;
      const node = data.nodeById.get(ownerId);
      const mgrNode = node?.managerId
        ? data.nodeById.get(node.managerId)
        : null;
      const tlNode = node?.teamLeaderId
        ? data.nodeById.get(node.teamLeaderId)
        : null;
      rows.push({
        srNo: 0,
        employeeId: ownerId,
        employeeName: node?.name || "Sales Employee",
        employeeRole: node?.role || "SALES",
        reportingManager: mgrNode?.name || null,
        reportingTeamLeader: tlNode?.name || null,
        todaysFollowUpsCount: count,
      });
    }

    rows.sort(
      (a, b) =>
        b.todaysFollowUpsCount - a.todaysFollowUpsCount ||
        a.employeeName.localeCompare(b.employeeName),
    );
    rows.forEach((r, idx) => {
      r.srNo = idx + 1;
    });

    const total = rows.reduce((sum, r) => sum + r.todaysFollowUpsCount, 0);
    return {
      todayKey: data.todayIstKey,
      timeZone: IST_TIMEZONE,
      total,
      rows,
    };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/todays-follow-ups
   * Dedicated read-only, contact-masked, paginated Today's Follow-ups details page API.
   * Returns mutually exclusive stage-wise breakdown summing to employeeTotal, chronologically
   * sorted earliest scheduled time first.
   */
  async getDashboardTodaysFollowUpsTable(
    actor: AuthUser,
    query: {
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
      employeeId?: string;
      stage?: string;
      search?: string;
      page?: number;
      limit?: number;
      referenceNow?: Date;
    },
  ): Promise<MmTodaysFollowUpsResponse> {
    assertMarketingManager(actor);
    const data = await this.loadDashboardUnifiedItems({
      actor,
      period: "today",
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
      referenceNow: query.referenceNow,
    });

    const seenEnqIds = new Set<string>();
    let baseItems = data.todayItems.filter((it) => {
      const eid = String(it.enquiryId || "");
      if (!eid || seenEnqIds.has(eid) || !it.ownerId) return false;
      seenEnqIds.add(eid);
      return true;
    });

    let resolvedEmployee: MmTodaysFollowUpsResponse["employee"] = null;
    const rawEmpId =
      typeof query.employeeId === "string" ? query.employeeId.trim() : "";
    if (rawEmpId && rawEmpId.toUpperCase() !== "ALL") {
      const node = data.nodeById.get(rawEmpId);
      resolvedEmployee = {
        id: rawEmpId,
        name: node?.name || "Sales Employee",
        role: node?.role || "SALES",
      };
      baseItems = baseItems.filter((it) => it.ownerId === rawEmpId);
    }

    // Mutually exclusive stage-wise counts computed BEFORE stage/search filter
    const stageCountsMap = new Map<MmDashboardStageKey, number>();
    for (const r of MM_DASHBOARD_STAGE_ROWS) {
      if (r.key === "DEAL_DONE" || r.key === "DEAL_LOST" || r.key === "JUNK" || r.key === "NOT_INTERESTED" || r.key === "BOOKED_OUTER_SIDE") {
        continue;
      }
      stageCountsMap.set(r.key, 0);
    }
    for (const it of baseItems) {
      const key = it.outcome || "NEW_NO_INTERACTION";
      stageCountsMap.set(key, (stageCountsMap.get(key) || 0) + 1);
    }
    const stages = MM_DASHBOARD_STAGE_ROWS.filter((r) => stageCountsMap.has(r.key)).map((r) => ({
      key: r.key,
      label: r.label,
      count: stageCountsMap.get(r.key) || 0,
    }));
    const employeeTotal = baseItems.length;

    let items = baseItems;
    const rawStage =
      typeof query.stage === "string" ? query.stage.trim().toUpperCase() : "";
    if (rawStage && rawStage !== "ALL") {
      items = items.filter((it) => it.outcome === rawStage);
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim().toLowerCase();
      items = items.filter((it) => {
        const d = it.leadDoc || {};
        const node = it.ownerId ? data.nodeById.get(it.ownerId) : null;
        return (
          String(d.name || "").toLowerCase().includes(q) ||
          formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId })
            .toLowerCase()
            .includes(q) ||
          String(d.source || "").toLowerCase().includes(q) ||
          String(node?.name || "").toLowerCase().includes(q)
        );
      });
    }

    // Sort chronologically earliest first
    items = [...items].sort((a, b) => {
      const tA = typeof a.sortTs === "number" ? a.sortTs : Number.MAX_SAFE_INTEGER;
      const tB = typeof b.sortTs === "number" ? b.sortTs : Number.MAX_SAFE_INTEGER;
      if (tA !== tB) return tA - tB;
      return String(a.enquiryId).localeCompare(String(b.enquiryId));
    });

    const allowedLimits = new Set([10, 25, 50]);
    const parsedLimit = Number(query.limit || 10);
    const limit = allowedLimits.has(parsedLimit) ? parsedLimit : 10;
    const page = Math.max(
      1,
      Number.parseInt(String(query.page || "1"), 10) || 1,
    );
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * limit;
    const slice = items.slice(startIdx, startIdx + limit);
    const todayStageState = await this.loadStageTaskStateForLeads(
      slice.map((it) => it.leadDoc).filter(Boolean),
    );

    const rows: MmTodaysFollowUpDetailRow[] = slice.map((it, idx) => {
      const d = it.leadDoc || {};
      const node = it.ownerId ? data.nodeById.get(it.ownerId) : null;
      const prevOut =
        typeof d.lastFollowUpOutcome === "string" && d.lastFollowUpOutcome.trim()
          ? d.lastFollowUpOutcome.trim().toUpperCase()
          : null;
      const stageKey = it.outcome || "NEW_NO_INTERACTION";
      const resolvedStage = resolveCurrentOperationalStage(d, {
        taskState: todayStageState.get(it.enquiryId),
      });
      return {
        srNo: startIdx + idx + 1,
        id: it.enquiryId,
        leadId: formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId }),
        customerName:
          typeof d.name === "string" && d.name.trim()
            ? d.name.trim()
            : "Customer",
        assignedEmployee: node?.name || "Sales Employee",
        assignedEmployeeRole: node?.role || "SALES",
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        leadSource:
          typeof d.source === "string" && d.source.trim()
            ? d.source.trim()
            : "Direct",
        currentStage: resolvedStage.stageCode,
        currentStageLabel: resolvedStage.displayLabel,
        previousOutcome: prevOut,
        previousOutcomeLabel: prevOut
          ? MM_STAGE_LABEL_MAP.get(prevOut) || prevOut
          : "No Previous Outcome",
        stageKey,
        stageLabel: MM_STAGE_LABEL_MAP.get(stageKey) || stageKey,
        scheduledDate: it.scheduledDateKey || null,
        scheduledTime: it.scheduledTime || null,
      };
    });

    return {
      employee: resolvedEmployee,
      todayKey: data.todayIstKey,
      timeZone: IST_TIMEZONE,
      employeeTotal,
      stages,
      total,
      page: safePage,
      limit,
      totalPages,
      rows,
    };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/new-leads/summary
   * Compact employee-wise New Leads summary using the exact same eligibility rules
   * as getDashboardNewLeadsTable and getDashboardSections. Includes zero counts
   * for eligible sales employees inside the active filter scope.
   */
  async getDashboardNewLeadsSummary(
    actor: AuthUser,
    query: {
      period?: string;
      dateFrom?: string;
      dateTo?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
    },
  ): Promise<MmNewLeadsSummaryResponse> {
    assertMarketingManager(actor);
    const data = await this.loadDashboardUnifiedItems({
      actor,
      period: query.period,
      dateFrom: query.dateFrom || query.startDate,
      dateTo: query.dateTo || query.endDate,
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
    });

    const scopedEmployees = this.filterScopedEmployees(
      Array.from(data.nodeById.values()),
      {
        managerId: query.managerId,
        teamLeaderId: query.teamLeaderId,
        salesAgentId: query.assignedTo || query.salesAgentId,
      },
    );

    const uniqueCountsByOwner = new Map<string, number>();
    const seenEnquiryIds = new Set<string>();
    let unassignedCount = 0;

    for (const it of data.newLeadItems) {
      const eid = String(it.enquiryId || "");
      if (!eid || seenEnquiryIds.has(eid)) continue;
      seenEnquiryIds.add(eid);
      if (it.ownerId) {
        uniqueCountsByOwner.set(
          it.ownerId,
          (uniqueCountsByOwner.get(it.ownerId) || 0) + 1,
        );
      } else {
        unassignedCount += 1;
      }
    }

    const rows: MmNewLeadsSummaryRow[] = scopedEmployees.map((node) => {
      const mgrNode = node.managerId ? data.nodeById.get(node.managerId) : null;
      const tlNode = node.teamLeaderId
        ? data.nodeById.get(node.teamLeaderId)
        : null;
      return {
        srNo: 0,
        employeeId: node.id,
        employeeName: node.name,
        employeeRole: node.role,
        reportingManager: mgrNode?.name || null,
        reportingTeamLeader: tlNode?.name || null,
        newLeadsCount: uniqueCountsByOwner.get(node.id) || 0,
        isUnassigned: false,
      };
    });

    // Ensure any owner present in newLeadItems (defensive) is never dropped from total reconciliation
    const listedIds = new Set(rows.map((r) => r.employeeId));
    for (const [ownerId, count] of uniqueCountsByOwner.entries()) {
      if (listedIds.has(ownerId)) continue;
      const node = data.nodeById.get(ownerId);
      const mgrNode = node?.managerId
        ? data.nodeById.get(node.managerId)
        : null;
      const tlNode = node?.teamLeaderId
        ? data.nodeById.get(node.teamLeaderId)
        : null;
      rows.push({
        srNo: 0,
        employeeId: ownerId,
        employeeName: node?.name || "Sales Employee",
        employeeRole: node?.role || "SALES",
        reportingManager: mgrNode?.name || null,
        reportingTeamLeader: tlNode?.name || null,
        newLeadsCount: count,
        isUnassigned: false,
      });
    }

    rows.sort(
      (a, b) =>
        b.newLeadsCount - a.newLeadsCount ||
        a.employeeName.localeCompare(b.employeeName),
    );

    if (unassignedCount > 0) {
      rows.push({
        srNo: 0,
        employeeId: "UNASSIGNED",
        employeeName: "Unassigned Pool",
        employeeRole: "UNASSIGNED",
        reportingManager: null,
        reportingTeamLeader: null,
        newLeadsCount: unassignedCount,
        isUnassigned: true,
      });
    }

    rows.forEach((r, idx) => {
      r.srNo = idx + 1;
    });

    const total = rows.reduce((sum, r) => sum + r.newLeadsCount, 0);

    return {
      period: {
        preset: data.bounds.preset,
        timeZone: data.bounds.timeZone,
        startDateKey: data.bounds.startDateKey,
        endDateKey: data.bounds.endDateKey,
        todayKey: data.todayIstKey,
      },
      total,
      rows,
    };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/new-leads
   * Server-side paginated New Leads Details Table with strictly masked contacts,
   * original MongoDB createdAt timestamp only (no follow-up dates/outcomes/stages),
   * and no unconfirmed automation leads.
   */
  async getDashboardNewLeadsTable(
    actor: AuthUser,
    query: {
      period?: string;
      dateFrom?: string;
      dateTo?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
      employeeId?: string;
      search?: string;
      source?: string;
      outcome?: string;
      status?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<{
    employeeId: string | null;
    employeeName: string | null;
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    rows: MmDashboardNewLeadRow[];
  }> {
    assertMarketingManager(actor);
    const data = await this.loadDashboardUnifiedItems({
      actor,
      period: query.period,
      dateFrom: query.dateFrom || query.startDate,
      dateTo: query.dateTo || query.endDate,
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
    });

    // Deduplicate strictly by unique enquiryId before sorting/filtering/pagination
    const seenEnqIds = new Set<string>();
    let items = data.newLeadItems.filter((it) => {
      const eid = String(it.enquiryId || "");
      if (!eid || seenEnqIds.has(eid)) return false;
      seenEnqIds.add(eid);
      return true;
    });

    const parseOriginalCreatedMs = (raw: unknown): number => {
      if (!raw) return -1;
      const dt = raw instanceof Date ? raw : new Date(String(raw));
      const ms = dt.getTime();
      return Number.isNaN(ms) ? -1 : ms;
    };

    // Default sort: newest original MongoDB createdAt first; missing timestamps last
    items.sort((a, b) => {
      const tA = parseOriginalCreatedMs(a.leadDoc?.createdAt);
      const tB = parseOriginalCreatedMs(b.leadDoc?.createdAt);
      if (tA !== tB) return tB - tA;
      return String(b.enquiryId).localeCompare(String(a.enquiryId));
    });

    let resolvedEmployeeId: string | null = null;
    let resolvedEmployeeName: string | null = null;
    const rawEmpId =
      typeof query.employeeId === "string" ? query.employeeId.trim() : "";
    if (rawEmpId && rawEmpId.toUpperCase() !== "ALL") {
      if (rawEmpId.toUpperCase() === "UNASSIGNED") {
        resolvedEmployeeId = "UNASSIGNED";
        resolvedEmployeeName = "Unassigned Pool";
        items = items.filter((it) => !it.ownerId);
      } else {
        resolvedEmployeeId = rawEmpId;
        resolvedEmployeeName =
          data.nodeById.get(rawEmpId)?.name || "Sales Employee";
        items = items.filter((it) => it.ownerId === rawEmpId);
      }
    }

    if (query.outcome && query.outcome !== "ALL") {
      const outUpper = query.outcome.trim().toUpperCase();
      items = items.filter((it) => it.outcome === outUpper);
    }
    if (query.status && query.status !== "ALL") {
      const stUpper = query.status.trim().toUpperCase();
      items = items.filter(
        (it) =>
          String(it.leadDoc?.status || "ACTIVE").toUpperCase() === stUpper,
      );
    }
    if (query.source && query.source !== "ALL") {
      const srcLower = query.source.trim().toLowerCase();
      items = items.filter(
        (it) =>
          String(it.leadDoc?.source || "Direct")
            .trim()
            .toLowerCase() === srcLower,
      );
    }
    if (query.search && query.search.trim()) {
      const q = query.search.trim().toLowerCase();
      items = items.filter(
        (it) =>
          String(it.leadDoc?.name || "")
            .toLowerCase()
            .includes(q) ||
          formatLeadCode(it.leadDoc || { _id: it.enquiryId })
            .toLowerCase()
            .includes(q) ||
          String(it.leadDoc?.source || "")
            .toLowerCase()
            .includes(q),
      );
    }

    const allowedLimits = new Set([10, 25, 50]);
    const parsedLimit = Number(query.limit || 10);
    const limit = allowedLimits.has(parsedLimit) ? parsedLimit : 10;
    const page = Math.max(
      1,
      Number.parseInt(String(query.page || "1"), 10) || 1,
    );
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * limit;
    const slice = items.slice(startIdx, startIdx + limit);

    const rows: MmDashboardNewLeadRow[] = slice.map((it, idx) => {
      const d = it.leadDoc || {};
      const node = it.ownerId ? data.nodeById.get(it.ownerId) : null;
      const tlNode = node?.teamLeaderId
        ? data.nodeById.get(node.teamLeaderId)
        : null;
      const mgrNode = node?.managerId
        ? data.nodeById.get(node.managerId)
        : null;
      const isBulk =
        typeof d.importId === "string" && d.importId.trim().length > 0;
      const isUnassigned = !it.ownerId;
      const canAssign =
        isUnassigned &&
        (isEligibleManualUnassignedDoc(d) || isEligibleBulkUnassignedDoc(d));
      const createdMs = parseOriginalCreatedMs(d.createdAt);

      return {
        srNo: startIdx + idx + 1,
        id: it.enquiryId,
        leadId: formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId }),
        customerName:
          typeof d.name === "string" && d.name.trim()
            ? d.name.trim()
            : "Customer",
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        assignedToName: node?.name || null,
        assignedToRole: node?.role || null,
        teamLeaderName: tlNode?.name || null,
        managerName: mgrNode?.name || null,
        source:
          typeof d.source === "string" && d.source.trim()
            ? d.source.trim()
            : "Direct",
        assignmentStatus: isUnassigned ? "UNASSIGNED" : "ASSIGNED",
        canAssign,
        pool: isUnassigned ? (isBulk ? "BULK_UPLOADED" : "MANUAL") : null,
        status: String(d.status || "ACTIVE"),
        createdAt: createdMs >= 0 ? new Date(createdMs).toISOString() : null,
      };
    });

    return {
      employeeId: resolvedEmployeeId,
      employeeName: resolvedEmployeeName,
      total,
      page: safePage,
      limit,
      totalPages,
      rows,
    };
  }

  private filterUnifiedMetricItems(
    data: Awaited<
      ReturnType<MarketingManagerService["loadDashboardUnifiedItems"]>
    >,
    query: {
      metric?: string;
      outcome?: string;
      qualCategory?: string;
      qualPct?: string | number;
      employeeId?: string;
    },
  ): {
    metric: MmDashboardMetric;
    metricLabel: string;
    filterLabel: string;
    items: any[];
  } {
    const rawMetric = String(query.metric || "")
      .trim()
      .toUpperCase();
    if (!(MM_DASHBOARD_METRICS as readonly string[]).includes(rawMetric)) {
      throw new MarketingManagerHttpError(400, "Invalid metric parameter.");
    }
    const metric = rawMetric as MmDashboardMetric;
    const metricLabels: Record<MmDashboardMetric, string> = {
      NEW_LEADS: "New Leads",
      TODAYS_LEADS: "Today's Follow-ups",
      PENDING_LEADS: "Pending Leads",
      FUTURE_LEADS: "Future Leads",
      QUALIFICATION: "Lead Qualification",
    };

    let items: any[] = [];
    let filterLabel = "All Stages";

    if (metric === "QUALIFICATION") {
      const cat = String(query.qualCategory || "ALL")
        .trim()
        .toUpperCase();
      items = data.qualificationItems;
      if (cat && cat !== "ALL") {
        if (!["HOT", "WARM", "COLD", "COMPLETED"].includes(cat)) {
          throw new MarketingManagerHttpError(
            400,
            "Invalid qualification category.",
          );
        }
        items = items.filter((it) => it.qualCategory === cat);
        const catNames: Record<string, string> = {
          HOT: "Hot Leads",
          WARM: "Warm Leads",
          COLD: "Cold Leads",
          COMPLETED: "Completed Deals",
        };
        filterLabel = catNames[cat] || cat;
      }
      if (
        query.qualPct !== undefined &&
        query.qualPct !== "" &&
        query.qualPct !== "ALL"
      ) {
        const pct = Number(query.qualPct);
        if (!Number.isFinite(pct)) {
          throw new MarketingManagerHttpError(
            400,
            "Invalid qualification percentage.",
          );
        }
        items = items.filter((it) => it.qualPct === pct);
        filterLabel = `${filterLabel} (${pct}%)`;
      }
    } else {
      items =
        metric === "NEW_LEADS"
          ? data.newLeadItems
          : metric === "TODAYS_LEADS"
            ? data.todayItems
            : metric === "PENDING_LEADS"
              ? data.pendingItems
              : data.futureItems;

      const rawOutcome = String(query.outcome || "ALL")
        .trim()
        .toUpperCase();
      if (rawOutcome && rawOutcome !== "ALL") {
        if (
          rawOutcome !== "NEW_NO_INTERACTION" &&
          !MM_OUTCOME_SET.has(rawOutcome)
        ) {
          throw new MarketingManagerHttpError(
            400,
            "Invalid outcome parameter.",
          );
        }
        items = items.filter((it) => it.outcome === rawOutcome);
        filterLabel = MM_STAGE_LABEL_MAP.get(rawOutcome) || rawOutcome;
      }
    }

    if (
      query.employeeId &&
      query.employeeId.trim() &&
      query.employeeId !== "ALL"
    ) {
      const targetEmp = query.employeeId.trim();
      if (targetEmp === "UNASSIGNED") {
        items = items.filter((it) => !it.ownerId);
      } else {
        items = items.filter((it) => it.ownerId === targetEmp);
      }
    }

    return { metric, metricLabel: metricLabels[metric], filterLabel, items };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/breakdown
   * First-click employee-wise breakdown reconciling exactly with dashboard count & lead list.
   */
  async getDashboardEmployeeBreakdown(
    actor: AuthUser,
    query: {
      metric?: string;
      outcome?: string;
      qualCategory?: string;
      qualPct?: string | number;
      period?: string;
      dateFrom?: string;
      dateTo?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
    },
  ): Promise<{
    metric: MmDashboardMetric;
    metricLabel: string;
    filterLabel: string;
    total: number;
    rows: MmEmployeeBreakdownRow[];
  }> {
    assertMarketingManager(actor);
    const data = await this.loadDashboardUnifiedItems({
      actor,
      period: query.period,
      dateFrom: query.dateFrom || query.startDate,
      dateTo: query.dateTo || query.endDate,
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
    });

    const filtered = this.filterUnifiedMetricItems(data, {
      metric: query.metric,
      outcome: query.outcome,
      qualCategory: query.qualCategory,
      qualPct: query.qualPct,
    });

    const counts = new Map<string, number>();
    for (const it of filtered.items) {
      const groupKey = it.ownerId || "UNASSIGNED";
      counts.set(groupKey, (counts.get(groupKey) || 0) + 1);
    }

    const rows: MmEmployeeBreakdownRow[] = [];
    for (const [key, count] of counts.entries()) {
      if (key === "UNASSIGNED") continue;
      const node = data.nodeById.get(key);
      const mgrNode = node?.managerId
        ? data.nodeById.get(node.managerId)
        : null;
      const tlNode = node?.teamLeaderId
        ? data.nodeById.get(node.teamLeaderId)
        : null;
      rows.push({
        srNo: 0,
        employeeId: key,
        employeeName: node?.name || "Sales Employee",
        employeeRole: node?.role || "SALES",
        reportingManager: mgrNode?.name || null,
        reportingTeamLeader: tlNode?.name || null,
        matchingCount: count,
        isUnassigned: false,
      });
    }

    rows.sort(
      (a, b) =>
        b.matchingCount - a.matchingCount ||
        a.employeeName.localeCompare(b.employeeName),
    );

    if (counts.has("UNASSIGNED")) {
      rows.push({
        srNo: 0,
        employeeId: "UNASSIGNED",
        employeeName: "Unassigned Pool",
        employeeRole: "UNASSIGNED",
        reportingManager: null,
        reportingTeamLeader: null,
        matchingCount: counts.get("UNASSIGNED") || 0,
        isUnassigned: true,
      });
    }

    rows.forEach((r, i) => {
      r.srNo = i + 1;
    });

    const total = rows.reduce((sum, r) => sum + r.matchingCount, 0);
    return {
      metric: filtered.metric,
      metricLabel: filtered.metricLabel,
      filterLabel: filtered.filterLabel,
      total,
      rows,
    };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/leads
   * Second-click restricted read-only paginated matching lead records (12 safe fields).
   */
  async getDashboardDrilldownLeads(
    actor: AuthUser,
    query: {
      metric?: string;
      outcome?: string;
      qualCategory?: string;
      qualPct?: string | number;
      employeeId?: string;
      period?: string;
      dateFrom?: string;
      dateTo?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      assignedTo?: string;
      salesAgentId?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<{
    metric: MmDashboardMetric;
    metricLabel: string;
    outcome: string;
    outcomeLabel: string;
    employeeName: string | null;
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    rows: MmDashboardLeadRow[];
  }> {
    assertMarketingManager(actor);
    const data = await this.loadDashboardUnifiedItems({
      actor,
      period: query.period,
      dateFrom: query.dateFrom || query.startDate,
      dateTo: query.dateTo || query.endDate,
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
    });

    const filtered = this.filterUnifiedMetricItems(data, {
      metric: query.metric,
      outcome: query.outcome,
      qualCategory: query.qualCategory,
      qualPct: query.qualPct,
      employeeId: query.employeeId,
    });

    const allowedLimits = new Set([10, 25, 50]);
    const parsedLimit = Number(query.limit || 10);
    const limit = allowedLimits.has(parsedLimit) ? parsedLimit : 10;
    const page = Math.max(
      1,
      Number.parseInt(String(query.page || "1"), 10) || 1,
    );
    const total = filtered.items.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * limit;
    const slice = filtered.items.slice(startIdx, startIdx + limit);
    const drillStageState = await this.loadStageTaskStateForLeads(
      slice.map((it) => it.leadDoc).filter(Boolean),
    );

    const rows: MmDashboardLeadRow[] = slice.map((it, idx) => {
      const d = it.leadDoc || {};
      const ownerNode = it.ownerId ? data.nodeById.get(it.ownerId) : null;
      const actorNode =
        it.performedById && it.performedById !== it.ownerId
          ? data.nodeById.get(it.performedById)
          : null;
      const resolvedStage = resolveCurrentOperationalStage(d, {
        isUntouchedNewLead:
          filtered.metric === "NEW_LEADS" || Boolean(it.isUntouchedNewLead),
        taskState: drillStageState.get(it.enquiryId),
      });
      const qualEntry =
        filtered.metric === "QUALIFICATION"
          ? resolveQualificationFromStage(resolvedStage)
          : null;
      return {
        srNo: startIdx + idx + 1,
        id: it.enquiryId,
        leadId: formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId }),
        customerName:
          typeof d.name === "string" && d.name.trim()
            ? d.name.trim()
            : "Customer",
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        assignedEmployee: ownerNode?.name || "Unassigned",
        employeeRole: ownerNode?.role || "UNASSIGNED",
        performedByName: actorNode?.name || null,
        interactionOutcome: it.outcome,
        interactionOutcomeLabel:
          MM_STAGE_LABEL_MAP.get(it.outcome) || it.outcome,
        currentStage: qualEntry?.stageCode || resolvedStage.stageCode,
        currentStageLabel:
          qualEntry?.stageLabel || it.currentStageLabel || resolvedStage.displayLabel,
        qualCategory: qualEntry?.category ?? it.qualCategory,
        qualPct:
          filtered.metric === "QUALIFICATION" && typeof it.qualPct === "number"
            ? it.qualPct
            : qualEntry?.percentage ?? it.qualPct,
        leadStatus: String(d.status || "ACTIVE"),
        assignedDate: d.assignedAt
          ? new Date(d.assignedAt).toISOString()
          : null,
        followUpDateTime: it.followUpDateTime || null,
      };
    });

    const empName =
      query.employeeId === "UNASSIGNED"
        ? "Unassigned Pool"
        : query.employeeId
          ? data.nodeById.get(query.employeeId)?.name || null
          : null;

    return {
      metric: filtered.metric,
      metricLabel: filtered.metricLabel,
      outcome: String(
        query.outcome || query.qualCategory || "ALL",
      ).toUpperCase(),
      outcomeLabel: filtered.filterLabel,
      employeeName: empName,
      total,
      page: safePage,
      limit,
      totalPages,
      rows,
    };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard
   */
  async getDashboardSummary(
    actor: AuthUser,
    query: {
      period?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      salesAgentId?: string;
    },
  ): Promise<MmDashboardSummary> {
    assertMarketingManager(actor);
    const bounds = resolveMmPeriodBounds(query);
    const { nodes } = await this.loadSalesOrgHierarchy();
    const scoped = this.filterScopedEmployees(nodes, query);
    const empIds = scoped.map((n) => n.id);

    const [perfData, pools] = await Promise.all([
      this.loadAndClassifyPerformanceData({ employeeIds: empIds, bounds }),
      this.countEligibleUnassignedPools(),
    ]);

    let totalAssignedLeads = 0;
    let totalPendingFollowUps = 0;
    let todaysFollowUps = 0;
    let futureFollowUps = 0;
    let completedFollowUps = 0;
    let currentMeetingScheduled = 0;
    let currentSiteVisitPlanned = 0;
    let totalDealDone = 0;
    let totalDealLost = 0;
    let totalRejectedLeads = 0;

    for (const empId of empIds) {
      const c = perfData.countsByEmp.get(empId)!;
      totalAssignedLeads += c.totalAssignedLeads;
      totalPendingFollowUps += c.pendingFollowUps;
      todaysFollowUps += c.todaysFollowUps;
      futureFollowUps += c.futureFollowUps;
      completedFollowUps += c.completedFollowUps;
      currentMeetingScheduled += c.currentStages.meetingScheduled;
      currentSiteVisitPlanned += c.currentStages.siteVisitPlanned;

      const empLeads = perfData.assignedLeadsByEmp.get(empId) || [];
      for (const lead of empLeads) {
        if (
          lead.dealDone?.isConfirmed &&
          isInDateRange(
            lead.dealDone.confirmedAt || lead.updatedAt || lead.createdAt,
            bounds,
          )
        ) {
          totalDealDone += 1;
        }
        if (lead.status === "CLOSED") {
          const closedAt =
            lead.rejection?.rejectedAt || lead.updatedAt || lead.createdAt;
          if (!isInDateRange(closedAt, bounds)) continue;
          const ct = String(lead.rejection?.closureType || "").toUpperCase();
          if (ct === "DEAL_LOST" || lead.lastFollowUpOutcome === "DEAL_LOST") {
            totalDealLost += 1;
          } else if (
            ct === "REJECTED" ||
            ct === "JUNK" ||
            ct === "NOT_INTERESTED"
          ) {
            totalRejectedLeads += 1;
          }
        }
      }
    }

    return {
      totalAssignedLeads,
      availableUnassignedLeads:
        pools.manualUnassignedLeads + pools.bulkUploadedUnassignedLeads,
      manualUnassignedLeads: pools.manualUnassignedLeads,
      bulkUploadedUnassignedLeads: pools.bulkUploadedUnassignedLeads,
      totalPendingFollowUps,
      todaysFollowUps,
      futureFollowUps,
      completedFollowUps,
      currentMeetingScheduled,
      currentSiteVisitPlanned,
      totalDealDone,
      totalRejectedLeads,
      totalDealLost,
      period: {
        preset: bounds.preset,
        timeZone: bounds.timeZone,
        startDateKey: bounds.startDateKey,
        endDateKey: bounds.endDateKey,
      },
    };
  }

  private sumCounts(list: MmMetricsCounts[]): MmMetricsCounts {
    const total = createEmptyMetricsCounts();
    for (const c of list) {
      total.totalAssignedLeads += c.totalAssignedLeads;
      total.newLeads += c.newLeads;
      total.pendingFollowUps += c.pendingFollowUps;
      total.todaysFollowUps += c.todaysFollowUps;
      total.futureFollowUps += c.futureFollowUps;
      total.completedFollowUps += c.completedFollowUps;
      for (const col of MM_CURRENT_STAGE_COLUMNS) {
        total.currentStages[col.field] += c.currentStages[col.field];
      }
      for (const col of MM_OUTCOME_COLUMNS) {
        total.outcomes[col.key] += c.outcomes[col.key];
      }
      if (c.reconciliation && total.reconciliation) {
        total.reconciliation.olderUntouchedNewLeads += c.reconciliation.olderUntouchedNewLeads;
        total.reconciliation.legacyRejected += c.reconciliation.legacyRejected;
        total.reconciliation.dnc += c.reconciliation.dnc;
        total.reconciliation.unexplainedDifference += c.reconciliation.unexplainedDifference;
      }
    }
    return total;
  }

  /**
   * GET /api/v1/marketing-manager/team-performance
   * Returns all 23 matrix columns with expandable hierarchy and clearly labeled Team Total rows.
   */
  async getTeamPerformanceMatrix(
    actor: AuthUser,
    query: {
      period?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      salesAgentId?: string;
      search?: string;
    },
  ): Promise<{
    period: {
      preset: MmDatePreset;
      timeZone: string;
      startDateKey: string;
      endDateKey: string;
    };
    columns: {
      outcomes: typeof MM_OUTCOME_COLUMNS;
    };
    rows: MmEmployeeRow[];
    grandTotal: MmMetricsCounts;
  }> {
    assertMarketingManager(actor);
    const bounds = resolveMmPeriodBounds(query);
    const { nodes } = await this.loadSalesOrgHierarchy();
    const scoped = this.filterScopedEmployees(nodes, query);
    const scopedIds = new Set(scoped.map((n) => n.id));
    const perfData = await this.loadAndClassifyPerformanceData({
      employeeIds: scoped.map((n) => n.id),
      bounds,
    });

    const rows: MmEmployeeRow[] = [];
    let srNo = 0;

    const pushEmployee = (
      n: MmHierarchyOption,
      depth: number,
      parentId: string | null,
      hasChildren: boolean,
    ) => {
      srNo += 1;
      const counts =
        perfData.countsByEmp.get(n.id) || createEmptyMetricsCounts();
      rows.push({
        srNo,
        employeeId: n.id,
        name: n.name,
        role: n.role,
        managerId: n.managerId,
        teamLeaderId: n.teamLeaderId,
        rowType: "EMPLOYEE",
        depth,
        parentId,
        hasChildren,
        ...counts,
      });
    };

    const managers = scoped.filter((n) => n.role === "MANAGER");
    const teamLeaders = scoped.filter((n) => n.role === "TEAM_LEADER");
    const salesAgents = scoped.filter((n) => n.role === "SALES");

    const emittedIds = new Set<string>();

    for (const mgr of managers) {
      const mgrTls = teamLeaders.filter((tl) => tl.managerId === mgr.id);
      const directSales = salesAgents.filter(
        (sa) => sa.managerId === mgr.id && !sa.teamLeaderId,
      );
      const nestedSales = salesAgents.filter(
        (sa) => sa.managerId === mgr.id && Boolean(sa.teamLeaderId),
      );
      const hasChildren =
        mgrTls.length > 0 || directSales.length > 0 || nestedSales.length > 0;

      pushEmployee(mgr, 0, null, hasChildren);
      emittedIds.add(mgr.id);

      const mgrTeamMemberIds: string[] = [mgr.id];

      for (const tl of mgrTls) {
        const tlSales = salesAgents.filter((sa) => sa.teamLeaderId === tl.id);
        pushEmployee(tl, 1, mgr.id, tlSales.length > 0);
        emittedIds.add(tl.id);
        mgrTeamMemberIds.push(tl.id);

        for (const sa of tlSales) {
          pushEmployee(sa, 2, tl.id, false);
          emittedIds.add(sa.id);
          mgrTeamMemberIds.push(sa.id);
        }

        if (tlSales.length > 0) {
          const tlTotal = this.sumCounts(
            [tl.id, ...tlSales.map((s) => s.id)].map(
              (id) =>
                perfData.countsByEmp.get(id) || createEmptyMetricsCounts(),
            ),
          );
          rows.push({
            srNo: 0,
            employeeId: `${tl.id}::TEAM_TOTAL`,
            name: `${tl.name} — Team Total`,
            role: "TEAM_LEADER",
            managerId: tl.managerId,
            teamLeaderId: tl.id,
            rowType: "TEAM_TOTAL",
            depth: 1,
            parentId: tl.id,
            hasChildren: false,
            ...tlTotal,
          });
        }
      }

      for (const sa of directSales) {
        pushEmployee(sa, 1, mgr.id, false);
        emittedIds.add(sa.id);
        mgrTeamMemberIds.push(sa.id);
      }

      if (hasChildren) {
        const mgrTotal = this.sumCounts(
          Array.from(new Set(mgrTeamMemberIds)).map(
            (id) => perfData.countsByEmp.get(id) || createEmptyMetricsCounts(),
          ),
        );
        rows.push({
          srNo: 0,
          employeeId: `${mgr.id}::TEAM_TOTAL`,
          name: `${mgr.name} — Team Total`,
          role: "MANAGER",
          managerId: null,
          teamLeaderId: null,
          rowType: "TEAM_TOTAL",
          depth: 0,
          parentId: mgr.id,
          hasChildren: false,
          ...mgrTotal,
        });
      }
    }

    // Remaining TLs whose manager isn't in current scoped view
    for (const tl of teamLeaders) {
      if (emittedIds.has(tl.id)) continue;
      const tlSales = salesAgents.filter(
        (sa) => sa.teamLeaderId === tl.id && !emittedIds.has(sa.id),
      );
      pushEmployee(tl, 0, null, tlSales.length > 0);
      emittedIds.add(tl.id);
      for (const sa of tlSales) {
        pushEmployee(sa, 1, tl.id, false);
        emittedIds.add(sa.id);
      }
      if (tlSales.length > 0) {
        const tlTotal = this.sumCounts(
          [tl.id, ...tlSales.map((s) => s.id)].map(
            (id) => perfData.countsByEmp.get(id) || createEmptyMetricsCounts(),
          ),
        );
        rows.push({
          srNo: 0,
          employeeId: `${tl.id}::TEAM_TOTAL`,
          name: `${tl.name} — Team Total`,
          role: "TEAM_LEADER",
          managerId: tl.managerId,
          teamLeaderId: tl.id,
          rowType: "TEAM_TOTAL",
          depth: 0,
          parentId: tl.id,
          hasChildren: false,
          ...tlTotal,
        });
      }
    }

    // Direct/unassigned Sales Agents not yet emitted
    for (const sa of salesAgents) {
      if (emittedIds.has(sa.id)) continue;
      pushEmployee(sa, 0, null, false);
      emittedIds.add(sa.id);
    }

    // Organization grand total counts ONLY individual EMPLOYEE rows once (never double-counting Team Totals)
    const grandTotal = this.sumCounts(
      Array.from(scopedIds).map(
        (id) => perfData.countsByEmp.get(id) || createEmptyMetricsCounts(),
      ),
    );

    return {
      period: {
        preset: bounds.preset,
        timeZone: bounds.timeZone,
        startDateKey: bounds.startDateKey,
        endDateKey: bounds.endDateKey,
      },
      columns: { outcomes: MM_OUTCOME_COLUMNS },
      rows,
      grandTotal,
    };
  }

  /**
   * GET /api/v1/marketing-manager/team-performance/stage
   * Read-only paginated drill-down sharing exact counting logic with the matrix.
   */
  async getStageDrilldown(
    actor: AuthUser,
    query: {
      employeeId?: string;
      metric?: string;
      period?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      salesAgentId?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<{
    employee: { id: string; name: string; role: SalesHierarchyRole };
    metric: MmDrilldownMetric;
    metricLabel: string;
    isOutcomeDrilldown: boolean;
    period: {
      preset: MmDatePreset;
      timeZone: string;
      startDateKey: string;
      endDateKey: string;
    };
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    rows: MmStageDrilldownRow[];
  }> {
    assertMarketingManager(actor);
    const rawEmpId = String(query.employeeId || "").trim();
    const isOrgScope = rawEmpId === "ALL" || rawEmpId === "ORG_TOTAL";
    const isTeamScope = rawEmpId.endsWith("::TEAM_TOTAL");
    const teamRootId = isTeamScope ? rawEmpId.replace(/::TEAM_TOTAL$/, "") : "";
    if (
      !isOrgScope &&
      !isTeamScope &&
      (!rawEmpId || !Types.ObjectId.isValid(rawEmpId))
    ) {
      throw new MarketingManagerHttpError(400, "Valid employeeId is required.");
    }

    const rawMetricInput = String(query.metric || "")
      .trim()
      .toUpperCase();
    // Legacy alias: BOOKED_OUTER_SIDE maps to BOOKED_OTHER inside the Rejected parent category
    const rawMetric =
      rawMetricInput === "CURRENT_BOOKED_OUTER_SIDE"
        ? "CURRENT_BOOKED_OTHER"
        : rawMetricInput;
    const isSummary = (MM_SUMMARY_METRICS as readonly string[]).includes(
      rawMetric,
    );
    const isCurrentStage = MM_CURRENT_STAGE_SET.has(rawMetric);
    const isOutcome = MM_OUTCOME_SET.has(rawMetric);
    if (!isSummary && !isCurrentStage && !isOutcome) {
      throw new MarketingManagerHttpError(400, "Invalid metric specified.");
    }
    const metric = rawMetric as MmDrilldownMetric;

    const { nodes, nodeById } = await this.loadSalesOrgHierarchy();
    let targetEmployeeIds: string[] = [];
    let empMeta: { id: string; name: string; role: SalesHierarchyRole };

    if (isOrgScope) {
      const scoped = this.filterScopedEmployees(nodes, {
        managerId: query.managerId,
        teamLeaderId: query.teamLeaderId,
        salesAgentId: query.salesAgentId,
        search: query.search,
      });
      targetEmployeeIds = scoped.map((n) => n.id);
      empMeta = { id: "ALL", name: "Organization Total", role: "MANAGER" };
    } else if (isTeamScope) {
      const rootNode = nodeById.get(teamRootId);
      if (!rootNode) {
        throw new MarketingManagerHttpError(
          404,
          "Team leader or manager not found.",
        );
      }
      const scoped = this.filterScopedEmployees(nodes, {
        managerId: rootNode.role === "MANAGER" ? rootNode.id : query.managerId,
        teamLeaderId:
          rootNode.role === "TEAM_LEADER" ? rootNode.id : query.teamLeaderId,
        salesAgentId: query.salesAgentId,
        search: query.search,
      });
      targetEmployeeIds = Array.from(
        new Set([rootNode.id, ...scoped.map((n) => n.id)]),
      );
      empMeta = {
        id: rawEmpId,
        name: `${rootNode.name} — Team Total`,
        role: rootNode.role,
      };
    } else {
      const emp = nodeById.get(rawEmpId);
      if (!emp) {
        throw new MarketingManagerHttpError(404, "Sales employee not found.");
      }
      targetEmployeeIds = [rawEmpId];
      empMeta = { id: emp.id, name: emp.name, role: emp.role };
    }

    const bounds = resolveMmPeriodBounds(query);
    const perfData = await this.loadAndClassifyPerformanceData({
      employeeIds: targetEmployeeIds,
      bounds,
    });

    const allowedLimits = new Set([10, 25, 50]);
    const parsedLimit = Number(query.limit || 10);
    const limit = allowedLimits.has(parsedLimit) ? parsedLimit : 10;
    const page = Math.max(
      1,
      Number.parseInt(String(query.page || "1"), 10) || 1,
    );

    let items: Array<{
      enquiryId: string;
      leadDoc?: any;
      followUpDateTime?: string | null;
      interactionOutcome?: string | null;
      interactionAt?: string | null;
    }> = [];

    for (const eidTarget of targetEmployeeIds) {
      if (metric === "TOTAL_ASSIGNED") {
        const leads = perfData.assignedLeadsByEmp.get(eidTarget) || [];
        items.push(
          ...leads.map((l) => ({
            enquiryId: toIdStr(l._id ?? l.id) || "",
            leadDoc: l,
            followUpDateTime: l.nextFollowUpDate
              ? new Date(l.nextFollowUpDate).toISOString()
              : null,
          })),
        );
      } else if (metric === "NEW_LEADS") {
        const leads = perfData.newLeadsByEmp.get(eidTarget) || [];
        items.push(
          ...leads.map((l) => ({
            enquiryId: toIdStr(l._id ?? l.id) || "",
            leadDoc: l,
            followUpDateTime: l.nextFollowUpDate
              ? new Date(l.nextFollowUpDate).toISOString()
              : null,
          })),
        );
      } else if (
        metric === "PENDING_FOLLOW_UPS" ||
        metric === "TODAYS_FOLLOW_UPS" ||
        metric === "FUTURE_FOLLOW_UPS"
      ) {
        const tasks =
          metric === "PENDING_FOLLOW_UPS"
            ? perfData.pendingTasksByEmp.get(eidTarget) || []
            : metric === "TODAYS_FOLLOW_UPS"
              ? perfData.todaysTasksByEmp.get(eidTarget) || []
              : perfData.futureTasksByEmp.get(eidTarget) || [];
        items.push(
          ...tasks.map((t) => ({
            enquiryId: toIdStr(t.enquiryId) || "",
            followUpDateTime: t.followUpDate
              ? `${getIstDateKey(new Date(t.followUpDate))}${t.followUpTime ? ` ${t.followUpTime}` : ""}`
              : null,
          })),
        );
      } else if (metric === "COMPLETED_FOLLOW_UPS") {
        const acts = perfData.completedActivitiesByEmp.get(eidTarget) || [];
        items.push(
          ...acts.map((a) => ({
            enquiryId: toIdStr(a.enquiryId) || "",
            interactionOutcome: resolveActivityCanonicalOutcome(a),
            interactionAt: a.createdAt
              ? new Date(a.createdAt).toISOString()
              : null,
          })),
        );
      } else if (isCurrentStage) {
        const leads =
          perfData.currentStageLeadsByEmp
            .get(eidTarget)
            ?.get(metric as MmCurrentStageMetric) || [];
        items.push(
          ...leads.map((l) => ({
            enquiryId: toIdStr(l._id ?? l.id) || "",
            leadDoc: l,
            followUpDateTime: l.nextFollowUpDate
              ? `${getIstDateKey(new Date(l.nextFollowUpDate))}${l.nextFollowUpTime ? ` ${l.nextFollowUpTime}` : ""}`
              : null,
          })),
        );
      } else {
        const acts =
          perfData.outcomeActivitiesByEmp
            .get(eidTarget)
            ?.get(metric as MmOutcomeKey) || [];
        items.push(
          ...acts.map((a) => ({
            enquiryId: toIdStr(a.enquiryId) || "",
            interactionOutcome: metric,
            interactionAt: a.createdAt
              ? new Date(a.createdAt).toISOString()
              : null,
          })),
        );
      }
    }

    // Defensive unique-enquiry deduplication BEFORE pagination for all current/lead metrics
    if (isCurrentStage || metric === "TOTAL_ASSIGNED" || metric === "NEW_LEADS") {
      const seenLeadIds = new Set<string>();
      items = items.filter((it) => {
        if (!it.enquiryId || seenLeadIds.has(it.enquiryId)) return false;
        seenLeadIds.add(it.enquiryId);
        return true;
      });
    }

    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * limit;
    const pageItems = items.slice(startIdx, startIdx + limit);

    // Fetch ONLY explicitly allowlisted read-only fields for page enquiries
    const missingEnquiryIds = Array.from(
      new Set(
        pageItems
          .filter(
            (it) =>
              !it.leadDoc &&
              it.enquiryId &&
              Types.ObjectId.isValid(it.enquiryId),
          )
          .map((it) => it.enquiryId),
      ),
    );

    const leadMap = new Map<string, any>();
    if (missingEnquiryIds.length > 0) {
      let q: any = Enquiry.find({
        _id: { $in: missingEnquiryIds.map((id) => new Types.ObjectId(id)) },
      });
      if (typeof q?.select === "function") {
        q = q.select(
          "_id enquiryId name currentStage status assignedAt nextFollowUpDate nextFollowUpTime lastFollowUpOutcome lastFollowUpAt isDoNotContact dealDone rejection meetingPlan siteVisitPlan",
        );
      }
      if (typeof q?.lean === "function") q = q.lean();
      const docs = (await q) || [];
      for (const d of docs) {
        const key = toIdStr(d._id ?? d.id);
        if (key) leadMap.set(key, d);
      }
    }

    const pageLeadDocs = pageItems
      .map((it) => it.leadDoc || leadMap.get(it.enquiryId))
      .filter(Boolean);
    const stageDetailTaskState = await this.loadStageTaskStateForLeads(pageLeadDocs);

    const rows: MmStageDrilldownRow[] = pageItems.map((it, idx) => {
      const d = it.leadDoc || leadMap.get(it.enquiryId) || {};
      const resolvedStage = resolveCurrentOperationalStage(d, {
        isUntouchedNewLead: metric === "NEW_LEADS",
        taskState: stageDetailTaskState.get(it.enquiryId),
      });
      const defaultFollowUp = d.nextFollowUpDate
        ? `${getIstDateKey(new Date(d.nextFollowUpDate))}${d.nextFollowUpTime ? ` ${d.nextFollowUpTime}` : ""}`
        : null;
      return {
        srNo: startIdx + idx + 1,
        id: it.enquiryId,
        leadId: formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId }),
        customerName:
          typeof d.name === "string" && d.name.trim()
            ? d.name.trim()
            : "Customer",
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        currentStage: resolvedStage.stageCode,
        currentStageLabel: resolvedStage.displayLabel,
        isRejected: resolvedStage.isRejected,
        rejectionReasonCode: resolvedStage.rejectionReasonCode,
        leadStatus: String(d.status || "ACTIVE"),
        statusLabel: resolvedStage.statusLabel,
        lastFollowUpOutcome: d.lastFollowUpOutcome || null,
        lastFollowUpAt: d.lastFollowUpAt ? new Date(d.lastFollowUpAt).toISOString() : null,
        assignedDate: d.assignedAt
          ? new Date(d.assignedAt).toISOString()
          : null,
        followUpDateTime: it.followUpDateTime ?? defaultFollowUp,
        interactionOutcome: it.interactionOutcome ?? null,
        interactionAt: it.interactionAt ?? null,
      };
    });

    const summaryLabels: Record<MmSummaryMetric, string> = {
      TOTAL_ASSIGNED: "Total Assigned Leads",
      NEW_LEADS: "New Leads",
      PENDING_FOLLOW_UPS: "Pending Follow-ups",
      TODAYS_FOLLOW_UPS: "Today's Follow-ups",
      FUTURE_FOLLOW_UPS: "Future Follow-ups",
      COMPLETED_FOLLOW_UPS: "Completed Follow-ups",
    };
    const currentStageDef = MM_CURRENT_STAGE_BY_KEY.get(metric);
    const outcomeDef = MM_OUTCOME_COLUMNS.find((c) => c.key === metric);

    return {
      employee: empMeta,
      metric,
      metricLabel: currentStageDef
        ? `${currentStageDef.label} (Current)`
        : outcomeDef
          ? `${outcomeDef.label} (Historical Activity)`
          : summaryLabels[metric as MmSummaryMetric],
      isOutcomeDrilldown: isOutcome,
      period: {
        preset: bounds.preset,
        timeZone: bounds.timeZone,
        startDateKey: bounds.startDateKey,
        endDateKey: bounds.endDateKey,
      },
      total,
      page: safePage,
      limit,
      totalPages,
      rows,
    };
  }

  /**
   * GET /api/v1/marketing-manager/team-performance/export
   * Narrowly scoped aggregate-only Excel (.xlsx) export for Marketing Manager.
   * ZERO customer mobile numbers, emails, lead records, remarks, or private employee PII.
   */
  async exportTeamPerformanceExcel(
    actor: AuthUser,
    query: {
      period?: string;
      startDate?: string;
      endDate?: string;
      managerId?: string;
      teamLeaderId?: string;
      salesAgentId?: string;
      search?: string;
    },
  ): Promise<{ buffer: Buffer; filename: string; rowCount: number }> {
    assertMarketingManager(actor);
    const matrix = await this.getTeamPerformanceMatrix(actor, query);
    const generatedAtIst = new Date().toLocaleString("en-IN", {
      timeZone: IST_TIMEZONE,
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });

    const periodLabel =
      matrix.period.preset === "all"
        ? "Period: ALL TIME (Asia/Kolkata)"
        : `Period: ${matrix.period.preset.toUpperCase()} (${matrix.period.startDateKey} to ${matrix.period.endDateKey} IST)`;

    const filterParts: string[] = [];
    if (query.managerId) filterParts.push(`Manager=${query.managerId}`);
    if (query.teamLeaderId) filterParts.push(`TL=${query.teamLeaderId}`);
    if (query.salesAgentId) filterParts.push(`Agent=${query.salesAgentId}`);
    if (query.search?.trim()) filterParts.push(`Search=${query.search.trim()}`);
    const filterLine = `Filters: ${filterParts.length > 0 ? sanitizeExcelCellText(filterParts.join(", ")) : "All Active Sales Hierarchy"}`;

    const roleLabel = (role: SalesHierarchyRole, isTotal: boolean) =>
      isTotal
        ? "Team Total"
        : role === "TEAM_LEADER"
          ? "Team Leader"
          : role === "SALES"
            ? "Sales Agent"
            : "Manager";

    // Sheet 1: Unified 21-column Team Performance Matrix (matches visible table column order exactly)
    const unifiedHeaders = [
      "Sr. No.",
      "Employee Name",
      "Role",
      "Assigned Leads",
      "New Leads",
      "Pending Leads",
      "Today's Leads",
      "Future Leads",
      ...MM_UNIFIED_PIPELINE_COLUMNS.map((c) => c.label),
      ...MM_UNIFIED_REJECTION_COLUMNS.map((c) => c.label),
    ];

    const unifiedSheetRows: Array<Array<string | number>> = [
      ["Neuways CRM — Marketing Manager Unified Team Performance Matrix (Aggregate Only)"],
      [periodLabel, "", `Generated: ${generatedAtIst} IST`, "", filterLine],
      [],
      unifiedHeaders,
    ];

    for (const r of matrix.rows) {
      const indent = r.depth > 0 ? "  ".repeat(r.depth) : "";
      unifiedSheetRows.push([
        r.rowType === "TEAM_TOTAL" ? "" : r.srNo,
        sanitizeExcelCellText(`${indent}${r.name}`),
        roleLabel(r.role, r.rowType === "TEAM_TOTAL"),
        r.totalAssignedLeads,
        r.newLeads,
        r.pendingFollowUps,
        r.todaysFollowUps,
        r.futureFollowUps,
        ...MM_UNIFIED_PIPELINE_COLUMNS.map((c) => r.currentStages[c.field] ?? 0),
        ...MM_UNIFIED_REJECTION_COLUMNS.map((c) => r.currentStages[c.field] ?? 0),
      ]);
    }

    unifiedSheetRows.push([
      "",
      "Organization Total",
      "All Roles",
      matrix.grandTotal.totalAssignedLeads,
      matrix.grandTotal.newLeads,
      matrix.grandTotal.pendingFollowUps,
      matrix.grandTotal.todaysFollowUps,
      matrix.grandTotal.futureFollowUps,
      ...MM_UNIFIED_PIPELINE_COLUMNS.map((c) => matrix.grandTotal.currentStages[c.field] ?? 0),
      ...MM_UNIFIED_REJECTION_COLUMNS.map((c) => matrix.grandTotal.currentStages[c.field] ?? 0),
    ]);

    const wsUnified = xlsx.utils.aoa_to_sheet(unifiedSheetRows);
    wsUnified["!cols"] = [
      { wch: 8 },
      { wch: 30 },
      { wch: 15 },
      { wch: 15 },
      { wch: 12 },
      { wch: 14 },
      { wch: 14 },
      { wch: 13 },
      ...MM_UNIFIED_PIPELINE_COLUMNS.map(() => ({ wch: 18 })),
      ...MM_UNIFIED_REJECTION_COLUMNS.map(() => ({ wch: 17 })),
    ];
    wsUnified["!autofilter"] = {
      ref: xlsx.utils.encode_range({
        s: { r: 3, c: 0 },
        e: { r: 3 + matrix.rows.length + 1, c: unifiedHeaders.length - 1 },
      }),
    };
    wsUnified["!views"] = [{ state: "frozen", ySplit: 4, xSplit: 3 }];

    // Sheet 2: Preserved Historical Interaction Outcomes (aggregate only, zero customer PII)
    const histHeaders = [
      "Sr. No.",
      "Employee Name",
      "Employee Role",
      "Total Assigned Leads",
      "New Leads",
      "Pending Follow-ups",
      "Today's Follow-ups",
      "Future Follow-ups",
      ...MM_OUTCOME_COLUMNS.map((c) => c.label),
    ];

    const histSheetRows: Array<Array<string | number>> = [
      ["Neuways CRM — Historical Interaction Activity Outcomes (Aggregate Only)"],
      [periodLabel, "", `Generated: ${generatedAtIst} IST`, "", filterLine],
      [],
      histHeaders,
    ];

    for (const r of matrix.rows) {
      const indent = r.depth > 0 ? "  ".repeat(r.depth) : "";
      histSheetRows.push([
        r.rowType === "TEAM_TOTAL" ? "" : r.srNo,
        sanitizeExcelCellText(`${indent}${r.name}`),
        roleLabel(r.role, r.rowType === "TEAM_TOTAL"),
        r.totalAssignedLeads,
        r.newLeads,
        r.pendingFollowUps,
        r.todaysFollowUps,
        r.futureFollowUps,
        ...MM_OUTCOME_COLUMNS.map((c) => r.outcomes[c.key] || 0),
      ]);
    }

    histSheetRows.push([
      "",
      "Organization Total",
      "All Roles",
      matrix.grandTotal.totalAssignedLeads,
      matrix.grandTotal.newLeads,
      matrix.grandTotal.pendingFollowUps,
      matrix.grandTotal.todaysFollowUps,
      matrix.grandTotal.futureFollowUps,
      ...MM_OUTCOME_COLUMNS.map((c) => matrix.grandTotal.outcomes[c.key] || 0),
    ]);

    const wsHist = xlsx.utils.aoa_to_sheet(histSheetRows);
    wsHist["!cols"] = [
      { wch: 8 },
      { wch: 30 },
      { wch: 15 },
      { wch: 16 },
      { wch: 12 },
      { wch: 15 },
      { wch: 15 },
      { wch: 15 },
      ...MM_OUTCOME_COLUMNS.map(() => ({ wch: 15 })),
    ];
    wsHist["!views"] = [{ state: "frozen", ySplit: 4, xSplit: 3 }];

    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, wsUnified, "Team Performance");
    xlsx.utils.book_append_sheet(wb, wsHist, "Historical Activity");
    const buffer = xlsx.write(wb, {
      type: "buffer",
      bookType: "xlsx",
    }) as Buffer;
    const filename =
      matrix.period.preset === "all"
        ? "neuways-team-performance-all-time.xlsx"
        : `neuways-team-performance-${matrix.period.startDateKey}-to-${matrix.period.endDateKey}.xlsx`;
    return { buffer, filename, rowCount: matrix.rows.length };
  }

  /**
   * POST /api/v1/marketing-manager/leads
   * Creates a manual lead reusing existing validation, duplicate checks, Round Robin, and Manual assignment.
   * NEVER assigns ownership to Marketing Manager and NEVER echoes original mobile/email.
   */
  async createManualLead(
    actor: AuthUser,
    input: {
      name?: string;
      mobile?: string;
      email?: string;
      projectName?: string;
      preferredLocation?: string;
      requirement?: string;
      budgetMin?: number;
      budgetMax?: number;
      description?: string;
      remark?: string;
      source?: string;
      preferredContactMethod?: "CALL" | "WHATSAPP" | "EMAIL";
      preferredContactTiming?: string;
      assignmentMethod?: "ROUND_ROBIN" | "MANUAL";
      assignedToId?: string | null;
    },
  ): Promise<{
    created: boolean;
    duplicate?: boolean;
    message: string;
    lead?: {
      id: string;
      leadId: string;
      customerName: string;
      mobile: string;
      email: string;
      leadSource: string;
      assignmentStatus: "ASSIGNED" | "UNASSIGNED";
      isUnassigned: boolean;
      assigneeName: string | null;
      createdAt: string;
    };
  }> {
    assertMarketingManager(actor);

    const name = typeof input.name === "string" ? input.name.trim() : "";
    const mobile = typeof input.mobile === "string" ? input.mobile.trim() : "";
    if (!name || name.length < 2) {
      throw new MarketingManagerHttpError(
        400,
        "Customer name is required (min 2 characters).",
      );
    }
    if (!mobile) {
      throw new MarketingManagerHttpError(400, "Mobile number is required.");
    }

    const normalizedMobile = normalizeMobile(mobile);
    const normalizedEmail = normalizeEmail(input.email);

    // Reuse existing duplicate detection; NEVER return matched contact info, remarks, budgets, or owner PII
    const matches = await enquiryService.findDuplicates(
      normalizedMobile,
      normalizedEmail,
    );
    if (Array.isArray(matches) && matches.length > 0) {
      const hasEmployee = matches.some((m: any) => Boolean(m._isEmployeeMatch));
      return {
        created: false,
        duplicate: true,
        message: hasEmployee
          ? "This contact matches an existing employee record and cannot be added as a lead."
          : "A lead with matching contact details already exists in the CRM.",
      };
    }

    const safeBudgetMin =
      typeof input.budgetMin === "number" && Number.isFinite(input.budgetMin)
        ? input.budgetMin
        : undefined;
    const safeBudgetMax =
      typeof input.budgetMax === "number" && Number.isFinite(input.budgetMax)
        ? input.budgetMax
        : undefined;
    if (
      safeBudgetMin !== undefined &&
      safeBudgetMax !== undefined &&
      safeBudgetMin > safeBudgetMax
    ) {
      throw new MarketingManagerHttpError(
        400,
        "Minimum budget cannot exceed maximum budget.",
      );
    }

    // Resolve assignment strictly for NEW lead creation only (never reassignment)
    let resolvedRecipient: {
      id: string;
      name: string;
      role: SalesHierarchyRole;
      managerId: string | null;
    } | null = null;
    let resolvedMethod: "ROUND_ROBIN" | "MANUAL" = "MANUAL";
    let unassignedReason: string | null =
      "Pending Marketing Manager distribution";

    if (input.assignmentMethod === "ROUND_ROBIN") {
      resolvedMethod = "ROUND_ROBIN";
      const rrResult = await propertyMappingService
        .getNextRoundRobinAgent(input.projectName?.trim() || null)
        .catch(() => ({ success: false, assignedAgent: undefined as any }));
      if (rrResult?.success && rrResult.assignedAgent?.id) {
        try {
          resolvedRecipient = await this.validateAssignmentRecipient(
            rrResult.assignedAgent.id,
          );
          unassignedReason = null;
        } catch {
          resolvedRecipient = null;
          unassignedReason = "No eligible active Sales Agent";
        }
      } else {
        unassignedReason = "No eligible active Sales Agent";
      }
    } else if (input.assignmentMethod === "MANUAL" && input.assignedToId) {
      resolvedMethod = "MANUAL";
      resolvedRecipient = await this.validateAssignmentRecipient(
        String(input.assignedToId).trim(),
      );
      unassignedReason = null;
    } else if (input.assignedToId) {
      resolvedMethod = "MANUAL";
      resolvedRecipient = await this.validateAssignmentRecipient(
        String(input.assignedToId).trim(),
      );
      unassignedReason = null;
    }

    const isDnc = await enquiryService
      .isMobileDncRestricted(normalizedMobile)
      .catch(() => false);
    const safeSource = normalizeLeadSource(input.source) || "Direct";
    const now = new Date();
    const dirMap = resolvedRecipient
      ? await loadEmployeeDirectoryMap().catch(() => undefined)
      : undefined;
    const attribution = resolvedRecipient
      ? resolveAssignmentAttribution({
          actor: resolvedMethod === "ROUND_ROBIN" ? null : actor,
          assigneeId: resolvedRecipient.id,
          assigneeManagerId: resolvedRecipient.managerId,
          previousAssignedTo: null,
          method: resolvedMethod,
          trigger: "CREATE",
          byId: dirMap,
        })
      : null;

    const initFollowUpDate = resolvedRecipient && !isDnc ? now : undefined;
    const initFollowUpTime = initFollowUpDate
      ? input.preferredContactTiming?.trim() ||
        getDefaultInitialFollowUpTime(initFollowUpDate)
      : undefined;
    const initFollowUpAt =
      initFollowUpDate && initFollowUpTime
        ? zonedDateTimeToUtcDate(initFollowUpDate, initFollowUpTime) ||
          initFollowUpDate
        : undefined;

    const enquiry = new Enquiry({
      name,
      mobile,
      normalizedMobile,
      email: normalizedEmail ? String(input.email).trim() : undefined,
      normalizedEmail,
      projectName: input.projectName?.trim() || undefined,
      preferredLocation: input.preferredLocation?.trim() || undefined,
      requirement: input.requirement?.trim() || undefined,
      budgetMin: safeBudgetMin,
      budgetMax: safeBudgetMax,
      remark: input.remark?.trim() || undefined,
      description: input.description?.trim() || undefined,
      source: safeSource,
      preferredContactMethod: input.preferredContactMethod || "CALL",
      preferredContactTiming: input.preferredContactTiming?.trim() || undefined,
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: Boolean(isDnc),
      currentStage: "FOLLOW_UP",
      assignedTo: resolvedRecipient
        ? new Types.ObjectId(resolvedRecipient.id)
        : null,
      isAssignmentLocked: Boolean(resolvedRecipient),
      assignedBy:
        attribution && !attribution.isSystem
          ? new Types.ObjectId(actor.id)
          : null,
      assignedByName: attribution
        ? attribution.isSystem
          ? "System"
          : actor.name
        : undefined,
      assignedByRole: attribution
        ? attribution.isSystem
          ? "SYSTEM"
          : "MARKETING_MANAGER"
        : undefined,
      assignmentSource: attribution?.assignmentSource,
      assignmentType: attribution?.assignmentType,
      assignmentMethod: resolvedRecipient ? resolvedMethod : undefined,
      assignedAt: resolvedRecipient ? now : null,
      teamLeaderId: attribution?.teamLeaderId || null,
      managerId: attribution?.managerId || null,
      unassignedReason,
      createdById: new Types.ObjectId(actor.id),
      createdByName: actor.name,
      leadOrigin: "MANUAL",
      ...(initFollowUpDate
        ? {
            nextFollowUpDate: initFollowUpDate,
            nextFollowUpTime: initFollowUpTime,
            nextFollowUpAt: initFollowUpAt,
          }
        : {}),
    });

    await enquiry.save();

    if (resolvedRecipient && attribution) {
      await recordAssignmentHistoryIdempotent({
        enquiryId: enquiry._id as Types.ObjectId,
        previousAssignedTo: null,
        previousAssignedToName: null,
        assignedTo: resolvedRecipient.id,
        assignedToName: resolvedRecipient.name,
        assignedToRole: resolvedRecipient.role,
        attribution,
        reason:
          resolvedMethod === "ROUND_ROBIN"
            ? "MARKETING_MANAGER_ROUND_ROBIN"
            : "MARKETING_MANAGER_MANUAL_CREATE",
        assignedAt: now,
      });

      if (!isDnc) {
        try {
          const task = new FollowUpTask({
            enquiryId: enquiry._id,
            assignedTo: new Types.ObjectId(resolvedRecipient.id),
            purpose:
              input.preferredContactMethod === "EMAIL"
                ? "EMAIL"
                : input.preferredContactMethod === "WHATSAPP"
                  ? "WHATSAPP"
                  : "CALL",
            followUpDate: initFollowUpDate || now,
            followUpTime:
              initFollowUpTime || getDefaultInitialFollowUpTime(now),
            notes:
              "Initial pending follow-up task (Marketing Manager lead creation)",
            status: "PENDING",
            isInitialTask: true,
          });
          await task.save();
        } catch {
          // Ignore duplicate initial task race
        }
      }

      await notificationService
        .createNotification({
          recipient: resolvedRecipient.id,
          type: "LEAD_ASSIGNED",
          title: "New Lead Assigned",
          message: `Lead ${formatLeadCode(enquiry)} (${enquiry.name}) has been assigned to you.`,
        })
        .catch(() => undefined);
    }

    return {
      created: true,
      message: resolvedRecipient
        ? `Lead created and assigned to ${resolvedRecipient.name}.`
        : "Lead created successfully and added to the Manual Unassigned Leads pool.",
      lead: {
        id: toIdStr(enquiry._id) || "",
        leadId: formatLeadCode(enquiry),
        customerName: enquiry.name,
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        leadSource: safeSource,
        assignmentStatus: resolvedRecipient ? "ASSIGNED" : "UNASSIGNED",
        isUnassigned: !resolvedRecipient,
        assigneeName: resolvedRecipient ? resolvedRecipient.name : null,
        createdAt: (enquiry.createdAt || now).toISOString(),
      },
    };
  }

  /**
   * GET /api/v1/marketing-manager/unassigned-leads
   * Exposes ONLY eligible Manual and Bulk Uploaded unassigned leads with masked contacts.
   * Never supports searching by phone or email.
   */
  async listUnassignedLeads(
    actor: AuthUser,
    query: {
      pool?: string;
      customerName?: string;
      leadId?: string;
      leadSource?: string;
      startDate?: string;
      endDate?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<{
    pool: MmLeadPool;
    counts: {
      manual: number;
      bulkUploaded: number;
      totalAvailable: number;
    };
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    rows: MmUnassignedLeadRow[];
  }> {
    assertMarketingManager(actor);
    const pool: MmLeadPool =
      String(query.pool || "MANUAL")
        .trim()
        .toUpperCase() === "BULK_UPLOADED"
        ? "BULK_UPLOADED"
        : "MANUAL";

    const allowedLimits = new Set([10, 25, 50]);
    const parsedLimit = Number(query.limit || 10);
    const limit = allowedLimits.has(parsedLimit) ? parsedLimit : 10;
    const page = Math.max(
      1,
      Number.parseInt(String(query.page || "1"), 10) || 1,
    );

    const poolFilter = buildEligiblePoolMongoFilter(pool);
    const andClauses: Record<string, any>[] = [poolFilter];

    if (query.customerName && query.customerName.trim()) {
      const escaped = query.customerName
        .trim()
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      andClauses.push({ name: { $regex: escaped, $options: "i" } });
    }
    if (query.leadSource && query.leadSource.trim()) {
      const escaped = query.leadSource
        .trim()
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      andClauses.push({ source: { $regex: escaped, $options: "i" } });
    }
    if (
      query.startDate &&
      isValidIstDateKey(query.startDate) &&
      query.endDate &&
      isValidIstDateKey(query.endDate)
    ) {
      const bounds = getIstRangeBounds(query.startDate, query.endDate);
      andClauses.push({
        createdAt: { $gte: bounds.startUtc, $lt: bounds.endExclusiveUtc },
      });
    }

    const mongoQuery =
      andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

    let q: any = Enquiry.find(mongoQuery);
    if (typeof q?.select === "function") {
      q = q.select(
        "_id enquiryId name source importId leadOrigin status isActive isDoNotContact assignedTo createdAt automationMetadata unassignedReason",
      );
    }
    if (typeof q?.sort === "function") {
      q = q.sort({ createdAt: 1, _id: 1 });
    }
    if (typeof q?.lean === "function") q = q.lean();

    const [rawDocs, poolCounts] = await Promise.all([
      q,
      this.countEligibleUnassignedPools(),
    ]);

    // Defensive post-filter guarantees mock/legacy safety (never leak automation or unverified origin)
    let eligible = (rawDocs || []).filter((doc: any) =>
      pool === "BULK_UPLOADED"
        ? isEligibleBulkUnassignedDoc(doc)
        : isEligibleManualUnassignedDoc(doc),
    );

    if (query.leadId && query.leadId.trim()) {
      const qLeadId = query.leadId.trim().toLowerCase();
      eligible = eligible.filter((d: any) =>
        formatLeadCode(d).toLowerCase().includes(qLeadId),
      );
    }

    if (query.customerName && query.customerName.trim()) {
      const qName = query.customerName.trim().toLowerCase();
      eligible = eligible.filter((d: any) =>
        String(d.name || "")
          .toLowerCase()
          .includes(qName),
      );
    }

    if (query.leadSource && query.leadSource.trim()) {
      const qSrc = query.leadSource.trim().toLowerCase();
      eligible = eligible.filter((d: any) =>
        String(d.source || "")
          .toLowerCase()
          .includes(qSrc),
      );
    }

    if (
      query.startDate &&
      isValidIstDateKey(query.startDate) &&
      query.endDate &&
      isValidIstDateKey(query.endDate)
    ) {
      const bounds = getIstRangeBounds(query.startDate, query.endDate);
      eligible = eligible.filter((d: any) => {
        const dt = d.createdAt ? new Date(d.createdAt) : null;
        return Boolean(
          dt &&
          !isNaN(dt.getTime()) &&
          dt >= bounds.startUtc &&
          dt < bounds.endExclusiveUtc,
        );
      });
    }

    const total = eligible.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const slice = eligible.slice((safePage - 1) * limit, safePage * limit);

    return {
      pool,
      counts: {
        manual: poolCounts.manualUnassignedLeads,
        bulkUploaded: poolCounts.bulkUploadedUnassignedLeads,
        totalAvailable:
          poolCounts.manualUnassignedLeads +
          poolCounts.bulkUploadedUnassignedLeads,
      },
      total,
      page: safePage,
      limit,
      totalPages,
      rows: slice.map((d: any) => ({
        id: toIdStr(d._id ?? d.id) || "",
        leadId: formatLeadCode(d),
        customerName:
          typeof d.name === "string" && d.name.trim()
            ? d.name.trim()
            : "Customer",
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        leadSource:
          typeof d.source === "string" && d.source.trim()
            ? d.source.trim()
            : "Direct",
        pool,
        createdDate: d.createdAt ? new Date(d.createdAt).toISOString() : null,
        assignmentStatus: "UNASSIGNED",
      })),
    };
  }

  private async validateAssignmentRecipient(recipientId: string): Promise<{
    id: string;
    name: string;
    role: SalesHierarchyRole;
    managerId: string | null;
  }> {
    if (!recipientId || !Types.ObjectId.isValid(recipientId)) {
      throw new MarketingManagerHttpError(
        400,
        "Invalid recipient employee ID.",
      );
    }

    const doc: any = await User.findById(recipientId)
      .select("_id name role isActive managerId")
      .lean();
    if (!doc) {
      throw new MarketingManagerHttpError(404, "Recipient employee not found.");
    }
    if (doc.isActive === false) {
      throw new MarketingManagerHttpError(
        400,
        "Cannot assign leads to an inactive employee.",
      );
    }
    if (
      doc.role !== "MANAGER" &&
      doc.role !== "TEAM_LEADER" &&
      doc.role !== "SALES"
    ) {
      throw new MarketingManagerHttpError(
        403,
        "Leads can only be assigned to active Managers, Team Leaders, or Sales Agents.",
      );
    }

    return {
      id: toIdStr(doc._id ?? doc.id) || recipientId,
      name: doc.name || "Employee",
      role: doc.role,
      managerId: toIdStr(doc.managerId),
    };
  }

  /**
   * Atomically claims ONE eligible unassigned lead. Prevents race overwrites & reassignment.
   */
  private async claimSingleLeadAtomically(params: {
    actor: AuthUser;
    leadId: string;
    recipient: {
      id: string;
      name: string;
      role: SalesHierarchyRole;
      managerId: string | null;
    };
    dirMap: Map<string, DirectoryUserNode>;
    method: "MANUAL" | "BULK_ASSIGN";
    idempotencyKey?: string;
    pool?: MmLeadPool;
  }): Promise<"ASSIGNED" | "SKIPPED" | "DENIED"> {
    const { actor, leadId, recipient, dirMap, method, idempotencyKey, pool } =
      params;
    if (!Types.ObjectId.isValid(leadId)) return "DENIED";

    // Pre-check origin and unassigned status so we return clear DENIED for automation/assigned
    const existing: any = await Enquiry.findById(leadId)
      .select(
        "_id name assignedTo status isActive isDoNotContact leadOrigin importId automationMetadata source unassignedReason",
      )
      .lean();
    if (!existing) return "SKIPPED";
    if (existing.assignedTo) return "DENIED";
    if (isAutomationEnquiryDoc(existing)) return "DENIED";
    if (existing.leadOrigin !== "MANUAL") return "DENIED";
    if (
      existing.status !== "ACTIVE" ||
      existing.isActive === false ||
      existing.isDoNotContact === true
    ) {
      return "DENIED";
    }
    const isBulk =
      typeof existing.importId === "string" &&
      existing.importId.trim().length > 0;
    if (pool === "MANUAL" && isBulk) return "DENIED";
    if (pool === "BULK_UPLOADED" && !isBulk) return "DENIED";

    const resolvedPool: MmLeadPool = isBulk ? "BULK_UPLOADED" : "MANUAL";
    const poolFilter = buildEligiblePoolMongoFilter(resolvedPool);
    const now = new Date();
    const attribution = resolveAssignmentAttribution({
      actor,
      assigneeId: recipient.id,
      assigneeManagerId: recipient.managerId,
      previousAssignedTo: null,
      method,
      trigger: method === "BULK_ASSIGN" ? "BULK_ASSIGN" : "ASSIGN",
      byId: dirMap,
    });

    const claimed = await withOptionalTransaction(async (session) => {
      const opts: Record<string, any> = { new: true };
      if (session) opts.session = session;

      const updated: any = await Enquiry.findOneAndUpdate(
        { _id: new Types.ObjectId(leadId), ...poolFilter },
        {
          $set: {
            assignedTo: new Types.ObjectId(recipient.id),
            isAssignmentLocked: true,
            assignedBy: new Types.ObjectId(actor.id),
            assignedByName: actor.name,
            assignedByRole: "MARKETING_MANAGER",
            assignmentSource: attribution.assignmentSource,
            assignmentType: attribution.assignmentType,
            assignmentMethod: method,
            assignedAt: now,
            teamLeaderId: attribution.teamLeaderId,
            managerId: attribution.managerId,
            unassignedReason: null,
          },
        },
        opts,
      );

      if (!updated) return null;

      await recordAssignmentHistoryIdempotent({
        enquiryId: updated._id,
        previousAssignedTo: null,
        previousAssignedToName: null,
        assignedTo: recipient.id,
        assignedToName: recipient.name,
        assignedToRole: recipient.role,
        attribution,
        reason: "MARKETING_MANAGER_DISTRIBUTION",
        assignedAt: now,
        idempotencyKey: idempotencyKey
          ? `${idempotencyKey}:${leadId}`
          : undefined,
        session,
      });

      const sessionOpt = session ? { session } : undefined;
      try {
        const initDate = new Date();
        const initTime = getDefaultInitialFollowUpTime(initDate);
        const initAt = zonedDateTimeToUtcDate(initDate, initTime) || initDate;
        const task = new FollowUpTask({
          enquiryId: updated._id,
          assignedTo: new Types.ObjectId(recipient.id),
          purpose: "CALL",
          followUpDate: initDate,
          followUpTime: initTime,
          notes:
            "Initial pending follow-up task (Marketing Manager assignment)",
          status: "PENDING",
          isInitialTask: true,
        });
        await task.save(sessionOpt);
        await Enquiry.updateOne(
          { _id: updated._id, nextFollowUpAt: { $exists: false } },
          {
            $set: {
              nextFollowUpDate: initDate,
              nextFollowUpTime: initTime,
              nextFollowUpAt: initAt,
            },
          },
          sessionOpt,
        ).catch(() => undefined);
      } catch {
        // Ignore duplicate initial task races
      }

      try {
        const act = new EnquiryActivity({
          enquiryId: updated._id,
          performedBy: new Types.ObjectId(actor.id),
          performedByName: actor.name,
          actorRole: "MARKETING_MANAGER",
          isSystem: false,
          managerId: attribution.managerId,
          type: "ASSIGNMENT_CHANGED",
          note: `Lead assigned to ${recipient.name} by Marketing Manager ${actor.name}`,
          metadata: {
            newAssigneeId: recipient.id,
            newAssigneeName: recipient.name,
            newAssigneeRole: recipient.role,
            assignmentMethod: method,
          },
        });
        await act.save(sessionOpt);
      } catch {
        // Best-effort audit activity
      }

      return updated;
    });

    if (!claimed) return "SKIPPED";

    // Best-effort notification without any raw contact PII
    await notificationService
      .createNotification({
        recipient: recipient.id,
        type: "LEAD_ASSIGNED",
        title: "New Lead Assigned",
        message: `Lead ${formatLeadCode(existing)} (${existing.name}) has been assigned to you by ${actor.name}.`,
      })
      .catch(() => undefined);

    return "ASSIGNED";
  }

  /**
   * POST /api/v1/marketing-manager/assignments/single
   */
  async assignSingleLead(
    actor: AuthUser,
    input: { leadId: string; recipientId: string; idempotencyKey?: string },
  ): Promise<{ assigned: boolean; message: string; leadId: string }> {
    assertMarketingManager(actor);
    pruneIdempotencyCache();
    if (
      input.idempotencyKey &&
      completedIdempotencyResults.has(
        `${actor.id}:single:${input.idempotencyKey}`,
      )
    ) {
      return completedIdempotencyResults.get(
        `${actor.id}:single:${input.idempotencyKey}`,
      )!.result;
    }

    const recipient = await this.validateAssignmentRecipient(input.recipientId);
    const dirMap = await loadEmployeeDirectoryMap();
    const outcome = await this.claimSingleLeadAtomically({
      actor,
      leadId: input.leadId,
      recipient,
      dirMap,
      method: "MANUAL",
      idempotencyKey: input.idempotencyKey,
    });

    if (outcome === "DENIED") {
      throw new MarketingManagerHttpError(
        403,
        "Lead is not eligible for assignment. Assigned, automation, closed, or legacy unverified leads cannot be assigned or reassigned.",
      );
    }
    if (outcome === "SKIPPED") {
      throw new MarketingManagerHttpError(
        409,
        "Lead is no longer available (already assigned by another user).",
      );
    }

    const result = {
      assigned: true,
      leadId: input.leadId,
      message: `Lead assigned successfully to ${recipient.name}.`,
    };
    if (input.idempotencyKey) {
      completedIdempotencyResults.set(
        `${actor.id}:single:${input.idempotencyKey}`,
        {
          expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
          result,
        },
      );
    }
    return result;
  }

  /**
   * POST /api/v1/marketing-manager/assignments/selected
   */
  async assignSelectedLeads(
    actor: AuthUser,
    input: {
      leadIds: string[];
      recipientId: string;
      pool?: MmLeadPool;
      idempotencyKey?: string;
    },
  ): Promise<{
    requestedCount: number;
    assignedCount: number;
    skippedCount: number;
    failedCount: number;
    recipientName: string;
  }> {
    assertMarketingManager(actor);
    pruneIdempotencyCache();
    const cacheKey = input.idempotencyKey
      ? `${actor.id}:selected:${input.idempotencyKey}`
      : null;
    if (cacheKey && completedIdempotencyResults.has(cacheKey)) {
      return completedIdempotencyResults.get(cacheKey)!.result;
    }

    if (!Array.isArray(input.leadIds) || input.leadIds.length === 0) {
      throw new MarketingManagerHttpError(
        400,
        "Please select at least one lead.",
      );
    }

    const uniqueIds = Array.from(
      new Set(input.leadIds.map((id) => String(id).trim()).filter(Boolean)),
    );
    const recipient = await this.validateAssignmentRecipient(input.recipientId);
    const dirMap = await loadEmployeeDirectoryMap();

    let assignedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (const leadId of uniqueIds) {
      try {
        const res = await this.claimSingleLeadAtomically({
          actor,
          leadId,
          recipient,
          dirMap,
          method: "BULK_ASSIGN",
          idempotencyKey: input.idempotencyKey,
          pool: input.pool,
        });
        if (res === "ASSIGNED") assignedCount += 1;
        else if (res === "SKIPPED") skippedCount += 1;
        else failedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    const result = {
      requestedCount: uniqueIds.length,
      assignedCount,
      skippedCount,
      failedCount,
      recipientName: recipient.name,
    };
    if (cacheKey) {
      completedIdempotencyResults.set(cacheKey, {
        expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
        result,
      });
    }
    return result;
  }

  /**
   * POST /api/v1/marketing-manager/assignments/quantity
   * Distributes eligible leads FIFO with deterministic tie-breaker (_id asc).
   */
  async assignByQuantity(
    actor: AuthUser,
    input: {
      pool: MmLeadPool;
      allocations: Array<{ recipientId: string; quantity: number }>;
      idempotencyKey?: string;
    },
  ): Promise<{
    pool: MmLeadPool;
    totalRequested: number;
    assignedCount: number;
    skippedCount: number;
    failedCount: number;
    remainingAvailable: number;
    allocations: Array<{
      recipientId: string;
      recipientName: string;
      requested: number;
      assigned: number;
      skipped: number;
    }>;
  }> {
    assertMarketingManager(actor);
    pruneIdempotencyCache();
    const cacheKey = input.idempotencyKey
      ? `${actor.id}:qty:${input.idempotencyKey}`
      : null;
    if (cacheKey && completedIdempotencyResults.has(cacheKey)) {
      return completedIdempotencyResults.get(cacheKey)!.result;
    }

    const pool: MmLeadPool =
      input.pool === "BULK_UPLOADED" ? "BULK_UPLOADED" : "MANUAL";
    if (!Array.isArray(input.allocations) || input.allocations.length === 0) {
      throw new MarketingManagerHttpError(
        400,
        "At least one employee allocation row is required.",
      );
    }

    const seenRecipients = new Set<string>();
    const validatedAllocs: Array<{
      recipient: {
        id: string;
        name: string;
        role: SalesHierarchyRole;
        managerId: string | null;
      };
      quantity: number;
    }> = [];
    let totalRequested = 0;

    for (const row of input.allocations) {
      const rId = String(row?.recipientId || "").trim();
      const qty = Number(row?.quantity);
      if (!rId) {
        throw new MarketingManagerHttpError(
          400,
          "Every allocation row must specify an employee.",
        );
      }
      if (seenRecipients.has(rId)) {
        throw new MarketingManagerHttpError(
          400,
          "Duplicate recipient rows are not allowed.",
        );
      }
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new MarketingManagerHttpError(
          400,
          "Quantities must be positive whole numbers.",
        );
      }
      seenRecipients.add(rId);
      const recipient = await this.validateAssignmentRecipient(rId);
      validatedAllocs.push({ recipient, quantity: qty });
      totalRequested += qty;
    }

    // Never trust frontend availability — fetch real FIFO eligible pool now
    const poolFilter = buildEligiblePoolMongoFilter(pool);
    let q: any = Enquiry.find(poolFilter);
    if (typeof q?.select === "function") {
      q = q.select(
        "_id createdAt leadOrigin importId status isActive isDoNotContact assignedTo automationMetadata source unassignedReason",
      );
    }
    if (typeof q?.sort === "function") {
      q = q.sort({ createdAt: 1, _id: 1 });
    }
    if (typeof q?.lean === "function") q = q.lean();

    const rawCandidates = (await q) || [];
    const eligibleDocs = rawCandidates
      .filter((d: any) =>
        pool === "BULK_UPLOADED"
          ? isEligibleBulkUnassignedDoc(d)
          : isEligibleManualUnassignedDoc(d),
      )
      .sort((a: any, b: any) => {
        const tA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const tB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        if (tA !== tB) return tA - tB;
        return String(a._id || a.id).localeCompare(String(b._id || b.id));
      });

    if (totalRequested > eligibleDocs.length) {
      throw new MarketingManagerHttpError(
        400,
        `Requested quantity (${totalRequested}) exceeds available eligible ${pool === "BULK_UPLOADED" ? "Bulk Uploaded" : "Manual"} leads (${eligibleDocs.length}).`,
      );
    }

    const dirMap = await loadEmployeeDirectoryMap();
    let cursor = 0;
    let totalAssigned = 0;
    let totalSkipped = 0;
    let totalFailed = 0;
    const summaryRows: Array<{
      recipientId: string;
      recipientName: string;
      requested: number;
      assigned: number;
      skipped: number;
    }> = [];

    for (const alloc of validatedAllocs) {
      let assigned = 0;
      let skipped = 0;

      while (assigned < alloc.quantity && cursor < eligibleDocs.length) {
        const candidate = eligibleDocs[cursor++];
        const leadId = toIdStr(candidate._id ?? candidate.id) || "";
        const res = await this.claimSingleLeadAtomically({
          actor,
          leadId,
          recipient: alloc.recipient,
          dirMap,
          method: "BULK_ASSIGN",
          idempotencyKey: input.idempotencyKey,
          pool,
        });
        if (res === "ASSIGNED") {
          assigned += 1;
          totalAssigned += 1;
        } else if (res === "SKIPPED") {
          skipped += 1;
          totalSkipped += 1;
        } else {
          totalFailed += 1;
        }
      }

      summaryRows.push({
        recipientId: alloc.recipient.id,
        recipientName: alloc.recipient.name,
        requested: alloc.quantity,
        assigned,
        skipped,
      });
    }

    const poolsAfter = await this.countEligibleUnassignedPools();
    const remainingAvailable =
      pool === "BULK_UPLOADED"
        ? poolsAfter.bulkUploadedUnassignedLeads
        : poolsAfter.manualUnassignedLeads;

    const result = {
      pool,
      totalRequested,
      assignedCount: totalAssigned,
      skippedCount: totalSkipped,
      failedCount: totalFailed,
      remainingAvailable,
      allocations: summaryRows,
    };

    if (cacheKey) {
      completedIdempotencyResults.set(cacheKey, {
        expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
        result,
      });
    }
    return result;
  }
}

export const marketingManagerService = new MarketingManagerService();
