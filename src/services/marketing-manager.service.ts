import mongoose, { Types } from 'mongoose';
import {
  Enquiry,
  FollowUpOutcome,
  normalizeLeadSource,
} from '../models/enquiry.model.js';
import {
  ActivityType,
  EnquiryActivity,
} from '../models/enquiry-activity.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { User, UserRole } from '../models/user.model.js';
import { AuthUser } from '../types/auth.types.js';
import {
  AUTOMATION_ORIGIN_OR_CLAUSES,
  enquiryService,
  isAutomationEnquiryDoc,
} from './enquiry.service.js';
import {
  DirectoryUserNode,
  loadEmployeeDirectoryMap,
  recordAssignmentHistoryIdempotent,
  resolveAssignmentAttribution,
  resolveSupervisorChainForUser,
} from './hierarchy-auth.service.js';
import { notificationService } from './notification.service.js';
import {
  getIstDateKey,
  getIstRangeBounds,
  isValidIstDateKey,
  IST_TIMEZONE,
} from '../utils/istDate.js';
import {
  classifyFollowUpBucket,
  getDefaultInitialFollowUpTime,
  MATRIX_QUALIFICATION_PERCENT_VALUES,
  resolveJourneyProgressForOutcome,
  resolveLeadJourneySnapshot,
  resolveMatrixCategoryForProgress,
  shiftCalendarDateKey,
  zonedDateTimeToUtcDate,
} from '../utils/followUpSchedule.js';
import { propertyMappingService } from './property-mapping.service.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { withOptionalTransaction } from '../config/db.js';
import { normalizeEmail, normalizeMobile } from '../utils/normalization.js';

export const MASKED_MOBILE = '**********';
export const MASKED_EMAIL = '****';

export const SALES_HIERARCHY_ROLES = ['MANAGER', 'TEAM_LEADER', 'SALES'] as const;
export type SalesHierarchyRole = (typeof SALES_HIERARCHY_ROLES)[number];

export const MM_OUTCOME_COLUMNS = [
  { key: 'NO_ANSWER', label: 'No Answer' },
  { key: 'SWITCHED_OFF', label: 'Switched Off / Not Reachable' },
  { key: 'CALL_BACK_REQUESTED', label: 'Call Back Requested' },
  { key: 'CONNECTED', label: 'Connected & Discussed' },
  { key: 'DETAILS_SHARED', label: 'Details Shared' },
  { key: 'MEETING_SCHEDULED', label: 'Meeting Planned' },
  { key: 'SITE_VISIT_PLANNED', label: 'Site Visit Planned' },
  { key: 'MEETING_DONE', label: 'Meeting Done' },
  { key: 'SITE_VISIT_COMPLETED', label: 'Site Visit Done' },
  { key: 'NOT_INTERESTED', label: 'Not Interested' },
  { key: 'JUNK', label: 'Junk' },
  { key: 'DEAL_LOST', label: 'Deal Lost' },
  { key: 'NEGOTIATION', label: 'Negotiation' },
  { key: 'DEAL_DONE', label: 'Deal Done' },
  { key: 'BOOKED_OUTER_SIDE', label: 'Booked in Outer Side' },
] as const;

export type MmOutcomeKey = (typeof MM_OUTCOME_COLUMNS)[number]['key'];
const MM_OUTCOME_SET = new Set<string>(MM_OUTCOME_COLUMNS.map((c) => c.key));

export const MM_DASHBOARD_STAGE_ROWS = [
  { key: 'NEW_NO_INTERACTION', label: 'New / No Interaction' },
  ...MM_OUTCOME_COLUMNS,
] as const;

export type MmDashboardStageKey = (typeof MM_DASHBOARD_STAGE_ROWS)[number]['key'];
export const MM_DASHBOARD_METRICS = [
  'NEW_LEADS',
  'TODAYS_LEADS',
  'PENDING_LEADS',
  'FUTURE_LEADS',
  'QUALIFICATION',
] as const;
export type MmDashboardMetric = (typeof MM_DASHBOARD_METRICS)[number];
export type MmQualCategory = 'HOT' | 'WARM' | 'COLD' | 'COMPLETED';
const MM_STAGE_LABEL_MAP = new Map<string, string>(
  MM_DASHBOARD_STAGE_ROWS.map((r) => [r.key, r.label])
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
  assignmentStatus: 'ASSIGNED' | 'UNASSIGNED';
  canAssign: boolean;
  pool: MmLeadPool | null;
  currentStage: string;
  currentStageLabel: string;
  status: string;
  lastFollowUpOutcome: string | null;
  lastFollowUpOutcomeLabel: string | null;
  nextFollowUpDateTime: string | null;
  assignedDate: string | null;
  createdAt: string | null;
}

export interface MmEmployeeBreakdownRow {
  srNo: number;
  employeeId: string;
  employeeName: string;
  employeeRole: SalesHierarchyRole | 'UNASSIGNED';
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
  employeeRole: SalesHierarchyRole | 'UNASSIGNED';
  performedByName: string | null;
  interactionOutcome: MmDashboardStageKey;
  interactionOutcomeLabel: string;
  currentStage: string;
  currentStageLabel: string;
  leadStatus: string;
  assignedDate: string | null;
  followUpDateTime: string | null;
}

export const MM_SUMMARY_METRICS = [
  'TOTAL_ASSIGNED',
  'PENDING_FOLLOW_UPS',
  'TODAYS_FOLLOW_UPS',
  'FUTURE_FOLLOW_UPS',
  'COMPLETED_FOLLOW_UPS',
] as const;

export type MmSummaryMetric = (typeof MM_SUMMARY_METRICS)[number];
export type MmDrilldownMetric = MmSummaryMetric | MmOutcomeKey;
export type MmLeadPool = 'MANUAL' | 'BULK_UPLOADED';
export type MmDatePreset = 'today' | 'yesterday' | 'week' | 'month' | 'custom';

export class MarketingManagerHttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'MarketingManagerHttpError';
    this.statusCode = statusCode;
  }
}

export interface MmPeriodBounds {
  preset: MmDatePreset;
  timeZone: string;
  startDateKey: string;
  endDateKey: string;
  todayKey: string;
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
  pendingFollowUps: number;
  todaysFollowUps: number;
  futureFollowUps: number;
  completedFollowUps: number;
  outcomes: Record<MmOutcomeKey, number>;
}

export interface MmEmployeeRow extends MmMetricsCounts {
  srNo: number;
  employeeId: string;
  name: string;
  role: SalesHierarchyRole;
  managerId: string | null;
  teamLeaderId: string | null;
  rowType: 'EMPLOYEE' | 'TEAM_TOTAL';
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
  leadStatus: string;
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
  assignmentStatus: 'UNASSIGNED';
}

const EXCLUDED_ACTIVITY_TYPES = new Set<string>([
  'ASSIGNMENT_CHANGED',
  'WORK_REPORT_SUBMITTED',
  'DUPLICATE_MATCH_DETECTED',
  'DUPLICATE_ATTEMPT',
]);

const COMPLETED_INTERACTION_TYPES = new Set<string>([
  'CALL_ATTEMPT',
  'REMARK_ADDED',
  'REMARK',
  'WORKFLOW_STAGE_CHANGED',
  'MEETING_PLANNED',
  'MEETING_COMPLETED',
  'MEETING_CANCELLED',
  'SITE_VISIT_PLANNED',
  'SITE_VISIT_COMPLETED',
  'SITE_VISIT_CANCELLED',
  'DEAL_COMPLETED',
  'LEAD_REJECTED',
  'DEAL_LOST',
  'DO_NOT_CONTACT_ENABLED',
  'DO_NOT_CONTACT_REVOKED',
  'TASK_STATUS_CHANGED',
  'STATUS_CHANGED',
  'STATUS_CHANGE',
]);

const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const completedIdempotencyResults = new Map<string, { expiresAt: number; result: any }>();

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

const formatLeadCode = (doc: { _id?: unknown; id?: unknown; enquiryId?: unknown }): string => {
  const explicit = typeof doc.enquiryId === 'string' && doc.enquiryId.trim() ? doc.enquiryId.trim() : null;
  if (explicit) return explicit;
  const id = toIdStr(doc._id ?? doc.id) || '';
  return id ? `NW-${id.slice(-6).toUpperCase()}` : 'NW-UNKNOWN';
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

export const createEmptyMetricsCounts = (): MmMetricsCounts => ({
  totalAssignedLeads: 0,
  pendingFollowUps: 0,
  todaysFollowUps: 0,
  futureFollowUps: 0,
  completedFollowUps: 0,
  outcomes: createEmptyOutcomeCounts(),
});

/**
 * Strips phone numbers and email addresses from free-text diagnostic/validation strings
 * so Marketing Manager responses never leak confidential contact values.
 */
export function sanitizeContactText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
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
  options?: { allowUploaderOwnPreImportPreview?: boolean }
): any {
  if (!payload || typeof payload !== 'object') return payload;
  const allowOwnPreview =
    options?.allowUploaderOwnPreImportPreview === true &&
    (payload.status === undefined || payload.status === 'PENDING_CONFIRMATION');
  const totalRows = Number(payload.totalRows ?? 0);
  const importedCount = Number(payload.importedCount ?? payload.validRows ?? 0);
  const duplicateCount = Number(payload.duplicateCount ?? payload.duplicateRows ?? 0);
  const invalidCount = Number(payload.invalidCount ?? payload.invalidRows ?? 0);
  const failedCount = Number(payload.failedCount ?? 0);

  const sanitizeOwnPreviewRows = (
    rows: unknown
  ): Array<Record<string, string | number | boolean | null>> => {
    if (!allowOwnPreview || !Array.isArray(rows)) return [];
    return rows.slice(0, 5).map((row: any) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return {};
      const cleanRow: Record<string, string | number | boolean | null> = {};
      for (const [key, value] of Object.entries(row)) {
        if (key === '_originalRowNumber') continue;
        if (
          value === null ||
          typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean'
        ) {
          cleanRow[key] = value;
        } else if (value !== undefined) {
          cleanRow[key] = String(value);
        }
      }
      return cleanRow;
    });
  };

  const sanitizeRowErrors = (errors: unknown): Array<{
    rowNumber: number;
    category: string;
    field: string | null;
    reason: string;
  }> => {
    if (!Array.isArray(errors)) return [];
    return errors.map((e: any) => ({
      rowNumber: Number(e?.rowNumber ?? 0),
      category: String(e?.category || 'INVALID'),
      field: typeof e?.field === 'string' && e.field.trim() ? e.field.trim() : null,
      reason: sanitizeContactText(e?.reason || 'Validation failed'),
    }));
  };

  const sanitizeSampleRows = (rows: unknown): Array<{
    rowNumber: number;
    name: string;
    customerName: string;
    mobile: string;
    email: string;
    projectName?: string;
    status: string;
    reason?: string;
  }> => {
    if (!Array.isArray(rows)) return [];
    return rows.map((r: any, idx: number) => {
      const safeName =
        typeof r?.name === 'string' && r.name.trim()
          ? r.name.trim()
          : typeof r?.customerName === 'string' && r.customerName.trim()
            ? r.customerName.trim()
            : 'Record';
      const rawMobile =
        typeof r?.mobile === 'string'
          ? r.mobile.trim()
          : typeof r?.mobile === 'number'
            ? String(r.mobile)
            : '';
      const rawEmail = typeof r?.email === 'string' ? r.email.trim() : '';
      const rawProject = typeof r?.projectName === 'string' ? r.projectName.trim() : '';
      return {
        rowNumber: Number(r?.rowNumber ?? idx + 2),
        name: safeName,
        customerName: safeName,
        mobile: allowOwnPreview ? rawMobile : MASKED_MOBILE,
        email: allowOwnPreview ? rawEmail : MASKED_EMAIL,
        ...(rawProject
          ? { projectName: allowOwnPreview ? rawProject : sanitizeContactText(rawProject) }
          : {}),
        status: String(r?.status || 'VALID'),
        ...(r?.reason ? { reason: sanitizeContactText(r.reason) } : {}),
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
    unassignedCount: Number(payload.unassignedCount ?? importedCount),
    assignedCount: 0,
    previewRows: sanitizeOwnPreviewRows(payload.previewRows),
    assignmentSummary: {
      assignedTarget: 'Bulk Uploaded Unassigned Leads Pool',
      willAssignCount: 0,
      willBeUnassignedCount: importedCount,
    },
    missingPropertyRows: payload.missingPropertyRows !== undefined ? Number(payload.missingPropertyRows) : undefined,
    detectedHeaders: Array.isArray(payload.detectedHeaders) ? payload.detectedHeaders : undefined,
    suggestedMapping: payload.suggestedMapping && typeof payload.suggestedMapping === 'object'
      ? payload.suggestedMapping
      : undefined,
    currentBatch: payload.currentBatch !== undefined ? Number(payload.currentBatch) : undefined,
    totalBatches: payload.totalBatches !== undefined ? Number(payload.totalBatches) : undefined,
    startedAt: payload.startedAt || null,
    completedAt: payload.completedAt || null,
    createdAt: payload.createdAt || null,
    errorMessage: payload.errorMessage ? sanitizeContactText(payload.errorMessage) : null,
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
  const rawPreset = typeof params.period === 'string' ? params.period.trim().toLowerCase() : 'month';

  let preset: MmDatePreset = 'month';
  let startDateKey = todayKey;
  let endDateKey = todayKey;

  if (rawPreset === 'today') {
    preset = 'today';
    startDateKey = todayKey;
    endDateKey = todayKey;
  } else if (rawPreset === 'yesterday') {
    preset = 'yesterday';
    const y = shiftCalendarDateKey(todayKey, -1);
    startDateKey = y;
    endDateKey = y;
  } else if (rawPreset === 'week' || rawPreset === 'this_week') {
    preset = 'week';
    const [yy, mm, dd] = todayKey.split('-').map((n) => parseInt(n, 10));
    const utcDay = new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay(); // 0=Sun..6=Sat
    const daysSinceMonday = (utcDay + 6) % 7;
    startDateKey = shiftCalendarDateKey(todayKey, -daysSinceMonday);
    endDateKey = todayKey;
  } else if (rawPreset === 'custom') {
    preset = 'custom';
    const s = typeof params.startDate === 'string' ? params.startDate.trim() : '';
    const e = typeof params.endDate === 'string' ? params.endDate.trim() : '';
    if (!isValidIstDateKey(s) || !isValidIstDateKey(e)) {
      throw new MarketingManagerHttpError(400, 'Custom date range requires valid YYYY-MM-DD startDate and endDate.');
    }
    if (s > e) {
      throw new MarketingManagerHttpError(400, 'Start date cannot be later than end date.');
    }
    startDateKey = s;
    endDateKey = e;
  } else {
    preset = 'month';
    startDateKey = `${todayKey.slice(0, 7)}-01`;
    endDateKey = todayKey;
  }

  const { startUtc, endExclusiveUtc } = getIstRangeBounds(startDateKey, endDateKey);
  return {
    preset,
    timeZone: IST_TIMEZONE,
    startDateKey,
    endDateKey,
    todayKey,
    rangeStart: startUtc,
    rangeEndExclusive: endExclusiveUtc,
  };
}

/**
 * Classifies an EnquiryActivity into one of the 15 canonical FollowUpOutcome keys,
 * returning null for non-outcome or system-generated events.
 */
export function resolveActivityCanonicalOutcome(act: any): MmOutcomeKey | null {
  if (!act || act.isSystem === true || act.actorRole === 'SYSTEM') return null;
  if (EXCLUDED_ACTIVITY_TYPES.has(String(act.type || ''))) return null;

  const rawOutcome = typeof act.outcome === 'string' ? act.outcome.trim().toUpperCase() : '';
  if (MM_OUTCOME_SET.has(rawOutcome)) {
    return rawOutcome as MmOutcomeKey;
  }

  const metaOutcome =
    typeof act.metadata?.outcome === 'string' ? act.metadata.outcome.trim().toUpperCase() : '';
  if (MM_OUTCOME_SET.has(metaOutcome)) {
    return metaOutcome as MmOutcomeKey;
  }

  switch (act.type) {
    case 'MEETING_PLANNED':
      return 'MEETING_SCHEDULED';
    case 'MEETING_COMPLETED':
      return 'MEETING_DONE';
    case 'SITE_VISIT_PLANNED':
      return 'SITE_VISIT_PLANNED';
    case 'SITE_VISIT_COMPLETED':
      return 'SITE_VISIT_COMPLETED';
    case 'DEAL_COMPLETED':
      return 'DEAL_DONE';
    case 'DEAL_LOST':
      return 'DEAL_LOST';
    case 'LEAD_REJECTED': {
      const ct = String(act.metadata?.closureType || '').trim().toUpperCase();
      if (ct === 'DEAL_LOST') return 'DEAL_LOST';
      if (ct === 'JUNK') return 'JUNK';
      if (ct === 'BOOKED_OUTER_SIDE') return 'BOOKED_OUTER_SIDE';
      return null;
    }
    default:
      return null;
  }
}

export function isEligibleManualUnassignedDoc(doc: any): boolean {
  if (!doc || typeof doc !== 'object') return false;
  if (doc.assignedTo !== null && doc.assignedTo !== undefined && String(doc.assignedTo) !== '') return false;
  if (doc.status !== 'ACTIVE') return false;
  if (doc.isActive === false) return false;
  if (doc.isDoNotContact === true) return false;
  if (doc.leadOrigin !== 'MANUAL') return false;
  if (isAutomationEnquiryDoc(doc)) return false;
  if (typeof doc.importId === 'string' && doc.importId.trim().length > 0) return false;
  return true;
}

export function isEligibleBulkUnassignedDoc(doc: any): boolean {
  if (!doc || typeof doc !== 'object') return false;
  if (doc.assignedTo !== null && doc.assignedTo !== undefined && String(doc.assignedTo) !== '') return false;
  if (doc.status !== 'ACTIVE') return false;
  if (doc.isActive === false) return false;
  if (doc.isDoNotContact === true) return false;
  if (doc.leadOrigin !== 'MANUAL') return false;
  if (isAutomationEnquiryDoc(doc)) return false;
  if (typeof doc.importId !== 'string' || doc.importId.trim().length === 0) return false;
  return true;
}

export function buildEligiblePoolMongoFilter(pool: MmLeadPool): Record<string, any> {
  const base: Record<string, any> = {
    assignedTo: null,
    status: 'ACTIVE',
    isActive: { $ne: false },
    isDoNotContact: { $ne: true },
    leadOrigin: 'MANUAL',
    $nor: AUTOMATION_ORIGIN_OR_CLAUSES,
  };
  if (pool === 'BULK_UPLOADED') {
    base.importId = { $type: 'string', $ne: '' };
  } else {
    base.$or = [
      { importId: { $exists: false } },
      { importId: null },
      { importId: '' },
    ];
  }
  return base;
}

function isInDateRange(raw: unknown, bounds: MmPeriodBounds): boolean {
  if (!raw) return false;
  const dt = raw instanceof Date ? raw : new Date(String(raw));
  if (isNaN(dt.getTime())) return false;
  return dt >= bounds.rangeStart && dt < bounds.rangeEndExclusive;
}

function getTaskIstDateKey(task: { followUpDate?: Date | string | null }): string | null {
  if (!task?.followUpDate) return null;
  const dt = task.followUpDate instanceof Date ? task.followUpDate : new Date(String(task.followUpDate));
  if (isNaN(dt.getTime())) return null;
  return getIstDateKey(dt);
}

function assertMarketingManager(actor?: AuthUser): asserts actor is AuthUser {
  if (!actor || actor.role !== 'MARKETING_MANAGER') {
    throw new MarketingManagerHttpError(403, 'Access denied: Marketing Manager role required.');
  }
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
        (u.role === 'MANAGER' || u.role === 'TEAM_LEADER' || u.role === 'SALES')
    );

    const nodes: MmHierarchyOption[] = rawSalesNodes
      .map((u) => {
        const chain = resolveSupervisorChainForUser(u.id, dirMap);
        const managerId =
          u.role === 'MANAGER'
            ? null
            : chain.manager && chain.manager.role === 'MANAGER' && chain.manager.isActive !== false
              ? chain.manager.id
              : null;
        const teamLeaderId =
          u.role === 'SALES' &&
          chain.teamLeader &&
          chain.teamLeader.role === 'TEAM_LEADER' &&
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
      managers: nodes.filter((n) => n.role === 'MANAGER'),
      teamLeaders: nodes.filter((n) => n.role === 'TEAM_LEADER'),
      salesAgents: nodes.filter((n) => n.role === 'SALES'),
    };
  }

  private filterScopedEmployees(
    nodes: MmHierarchyOption[],
    filters: { managerId?: string; teamLeaderId?: string; salesAgentId?: string; search?: string }
  ): MmHierarchyOption[] {
    let scoped = nodes;

    if (filters.managerId && filters.managerId !== 'ALL') {
      const mId = filters.managerId.trim();
      scoped = scoped.filter(
        (n) => n.id === mId || n.managerId === mId
      );
    }

    if (filters.teamLeaderId && filters.teamLeaderId !== 'ALL') {
      const tlId = filters.teamLeaderId.trim();
      scoped = scoped.filter(
        (n) => n.id === tlId || n.teamLeaderId === tlId
      );
    }

    if (filters.salesAgentId && filters.salesAgentId !== 'ALL') {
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
    pendingTasksByEmp: Map<string, any[]>;
    todaysTasksByEmp: Map<string, any[]>;
    futureTasksByEmp: Map<string, any[]>;
    completedActivitiesByEmp: Map<string, any[]>;
    outcomeActivitiesByEmp: Map<string, Map<MmOutcomeKey, any[]>>;
    countsByEmp: Map<string, MmMetricsCounts>;
  }> {
    const assignedLeadsByEmp = new Map<string, any[]>();
    const pendingTasksByEmp = new Map<string, any[]>();
    const todaysTasksByEmp = new Map<string, any[]>();
    const futureTasksByEmp = new Map<string, any[]>();
    const completedActivitiesByEmp = new Map<string, any[]>();
    const outcomeActivitiesByEmp = new Map<string, Map<MmOutcomeKey, any[]>>();
    const countsByEmp = new Map<string, MmMetricsCounts>();

    for (const empId of params.employeeIds) {
      assignedLeadsByEmp.set(empId, []);
      pendingTasksByEmp.set(empId, []);
      todaysTasksByEmp.set(empId, []);
      futureTasksByEmp.set(empId, []);
      completedActivitiesByEmp.set(empId, []);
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
        pendingTasksByEmp,
        todaysTasksByEmp,
        futureTasksByEmp,
        completedActivitiesByEmp,
        outcomeActivitiesByEmp,
        countsByEmp,
      };
    }

    const findLean = async (model: any, filter: Record<string, any>, select?: string) => {
      let q: any = model.find(filter);
      if (select && typeof q?.select === 'function') q = q.select(select);
      if (typeof q?.lean === 'function') q = q.lean();
      return (await q) || [];
    };

    const [leads, tasks, activities] = await Promise.all([
      findLean(
        Enquiry,
        { assignedTo: { $in: objIds } },
        '_id enquiryId name assignedTo assignedAt currentStage status nextFollowUpDate nextFollowUpTime lastFollowUpOutcome dealDone rejection createdAt updatedAt'
      ),
      findLean(
        FollowUpTask,
        {
          assignedTo: { $in: objIds },
          status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] },
        },
        '_id enquiryId assignedTo status followUpDate followUpTime purpose'
      ),
      findLean(
        EnquiryActivity,
        {
          performedBy: { $in: objIds },
          isSystem: { $ne: true },
          actorRole: { $ne: 'SYSTEM' },
          createdAt: {
            $gte: params.bounds.rangeStart,
            $lt: params.bounds.rangeEndExclusive,
          },
        },
        '_id enquiryId performedBy actorRole isSystem type outcome metadata createdAt'
      ),
    ]);

    for (const lead of leads) {
      const ownerId = toIdStr(lead.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      assignedLeadsByEmp.get(ownerId)!.push(lead);
      countsByEmp.get(ownerId)!.totalAssignedLeads += 1;
    }

    const seenTaskIds = new Set<string>();
    for (const task of tasks) {
      const ownerId = toIdStr(task.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      const status = String(task.status || '');
      if (status !== 'PENDING' && status !== 'IN_PROGRESS' && status !== 'RESCHEDULED') continue;
      const taskId = toIdStr(task._id ?? task.id);
      if (taskId) {
        if (seenTaskIds.has(taskId)) continue;
        seenTaskIds.add(taskId);
      }

      pendingTasksByEmp.get(ownerId)!.push(task);
      countsByEmp.get(ownerId)!.pendingFollowUps += 1;

      const istKey = getTaskIstDateKey(task);
      if (istKey && istKey === params.bounds.todayKey) {
        todaysTasksByEmp.get(ownerId)!.push(task);
        countsByEmp.get(ownerId)!.todaysFollowUps += 1;
      } else if (istKey && istKey > params.bounds.todayKey) {
        futureTasksByEmp.get(ownerId)!.push(task);
        countsByEmp.get(ownerId)!.futureFollowUps += 1;
      }
    }

    // Deduplicate linked task/activity records and exclude system/auto/background events
    const seenActivityIds = new Set<string>();
    const seenTaskCompletionKeys = new Set<string>();
    const seenTaskOutcomeKeys = new Set<string>();

    for (const act of activities) {
      const actorId = toIdStr(act.performedBy);
      if (!actorId || !empIdSet.has(actorId)) continue;
      if (act.isSystem === true || act.actorRole === 'SYSTEM') continue;
      const actType = String(act.type || '');
      if (EXCLUDED_ACTIVITY_TYPES.has(actType)) continue;
      if (!isInDateRange(act.createdAt, params.bounds)) continue;
      if (!act.enquiryId) continue;

      const actId = toIdStr(act._id ?? act.id);
      if (actId) {
        if (seenActivityIds.has(actId)) continue;
        seenActivityIds.add(actId);
      }

      const metaTaskId = toIdStr(act.metadata?.taskId);
      const outcome = resolveActivityCanonicalOutcome(act);
      const isInteraction = COMPLETED_INTERACTION_TYPES.has(actType) || Boolean(outcome);

      if (isInteraction) {
        const compKey = metaTaskId ? `${actorId}::${metaTaskId}` : null;
        if (!compKey || !seenTaskCompletionKeys.has(compKey)) {
          if (compKey) seenTaskCompletionKeys.add(compKey);
          completedActivitiesByEmp.get(actorId)!.push(act);
          countsByEmp.get(actorId)!.completedFollowUps += 1;
        }
      }

      if (outcome) {
        const outKey = metaTaskId ? `${actorId}::${outcome}::${metaTaskId}` : null;
        if (!outKey || !seenTaskOutcomeKeys.has(outKey)) {
          if (outKey) seenTaskOutcomeKeys.add(outKey);
          outcomeActivitiesByEmp.get(actorId)!.get(outcome)!.push(act);
          countsByEmp.get(actorId)!.outcomes[outcome] += 1;
        }
      }
    }

    return {
      assignedLeadsByEmp,
      pendingTasksByEmp,
      todaysTasksByEmp,
      futureTasksByEmp,
      completedActivitiesByEmp,
      outcomeActivitiesByEmp,
      countsByEmp,
    };
  }

  private async countEligibleUnassignedPools(): Promise<{
    manualUnassignedLeads: number;
    bulkUploadedUnassignedLeads: number;
  }> {
    const manualFilter = buildEligiblePoolMongoFilter('MANUAL');
    const bulkFilter = buildEligiblePoolMongoFilter('BULK_UPLOADED');

    if (typeof Enquiry.countDocuments === 'function') {
      const [manualCount, bulkCount] = await Promise.all([
        Enquiry.countDocuments(manualFilter),
        Enquiry.countDocuments(bulkFilter),
      ]);
      return {
        manualUnassignedLeads: Number(manualCount || 0),
        bulkUploadedUnassignedLeads: Number(bulkCount || 0),
      };
    }

    const allUnassigned = await Enquiry.find({ assignedTo: null, status: 'ACTIVE' }).lean();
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
      if (typeof q?.select === 'function') q = q.select('_id propertyName');
      if (typeof q?.sort === 'function') q = q.sort({ propertyName: 1 });
      if (typeof q?.lean === 'function') q = q.lean();
      const docs = (await q) || [];
      return {
        properties: docs
          .filter((d: any) => typeof d?.propertyName === 'string' && d.propertyName.trim())
          .map((d: any) => ({
            id: toIdStr(d._id ?? d.id) || '',
            propertyName: d.propertyName.trim(),
          })),
      };
    } catch {
      return { properties: [] };
    }
  }

  /**
   * Resolves a unique lead's applicable current genuine interaction stage key.
   * Untouched new leads ALWAYS map to NEW_NO_INTERACTION (never NO_ANSWER).
   */
  private resolveLeadStageKey(lead: any): MmDashboardStageKey {
    if (!lead || typeof lead !== 'object') return 'NEW_NO_INTERACTION';
    if (lead.dealDone?.isConfirmed) return 'DEAL_DONE';
    const rawOut = typeof lead.lastFollowUpOutcome === 'string'
      ? lead.lastFollowUpOutcome.trim().toUpperCase()
      : '';
    if (MM_OUTCOME_SET.has(rawOut)) return rawOut as MmOutcomeKey;
    if (lead.status === 'CLOSED') {
      const ct = String(lead.rejection?.closureType || '').trim().toUpperCase();
      if (ct === 'DEAL_LOST') return 'DEAL_LOST';
      if (ct === 'JUNK') return 'JUNK';
      if (ct === 'BOOKED_OUTER_SIDE') return 'BOOKED_OUTER_SIDE';
      if (String(lead.rejection?.reason || '').toLowerCase().includes('not interested')) {
        return 'NOT_INTERESTED';
      }
    }
    if (lead.siteVisitPlan?.isCompleted) return 'SITE_VISIT_COMPLETED';
    if (lead.meetingPlan?.isCompleted) return 'MEETING_DONE';
    if (lead.currentStage === 'SITE_VISIT_PLAN') return 'SITE_VISIT_PLANNED';
    if (lead.currentStage === 'MEETING_PLAN') return 'MEETING_SCHEDULED';
    if (lead.currentStage === 'DEAL_DONE') return 'DEAL_DONE';
    return 'NEW_NO_INTERACTION';
  }

  private isTerminalLead(lead: any): boolean {
    if (!lead || typeof lead !== 'object') return false;
    return lead.status === 'CLOSED' || Boolean(lead.dealDone?.isConfirmed);
  }

  /**
   * Single shared database-backed loader & stage classifier used by BOTH
   * GET /dashboard/overview and GET /dashboard/leads so clicked count === drill-down total.
   */
  private async loadAndClassifyDashboardMatrix(params: {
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
    buckets: Record<
      Exclude<MmDashboardMetric, 'QUALIFICATION'>,
      Map<
        MmDashboardStageKey,
        Array<{
          enquiryId: string;
          leadDoc?: any;
          outcome: MmDashboardStageKey;
          followUpDateTime: string | null;
        }>
      >
    >;
  }> {
    const now = params.referenceNow ?? new Date();
    const bounds = resolveMmPeriodBounds({
      period: params.period,
      startDate: params.dateFrom,
      endDate: params.dateTo,
      referenceNow: now,
    });
    const todayIstKey = getIstDateKey(now);
    const todayBounds = getIstRangeBounds(todayIstKey, todayIstKey);

    const { nodes } = await this.loadSalesOrgHierarchy();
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

    const makeStageMap = () => {
      const m = new Map<
        MmDashboardStageKey,
        Array<{
          enquiryId: string;
          leadDoc?: any;
          outcome: MmDashboardStageKey;
          followUpDateTime: string | null;
        }>
      >();
      for (const r of MM_DASHBOARD_STAGE_ROWS) m.set(r.key, []);
      return m;
    };

    const buckets = {
      NEW_LEADS: makeStageMap(),
      TODAYS_LEADS: makeStageMap(),
      PENDING_LEADS: makeStageMap(),
      FUTURE_LEADS: makeStageMap(),
    };

    if (objIds.length === 0) {
      return { bounds, buckets };
    }

    const findLean = async (model: any, filter: Record<string, any>, select?: string) => {
      let q: any = model.find(filter);
      if (select && typeof q?.select === 'function') q = q.select(select);
      if (typeof q?.lean === 'function') q = q.lean();
      return (await q) || [];
    };

    const leadSelect =
      '_id enquiryId name assignedTo assignedAt currentStage status lastFollowUpOutcome dealDone rejection meetingPlan siteVisitPlan nextFollowUpDate nextFollowUpTime createdAt updatedAt';

    const [scopedLeads, todayConfirmedDeals, activeTasks, todayActivities] = await Promise.all([
      findLean(Enquiry, { assignedTo: { $in: objIds } }, leadSelect),
      findLean(
        Enquiry,
        {
          assignedTo: { $in: objIds },
          'dealDone.isConfirmed': true,
          'dealDone.confirmedAt': {
            $gte: todayBounds.startUtc,
            $lt: todayBounds.endExclusiveUtc,
          },
        },
        leadSelect
      ),
      findLean(
        FollowUpTask,
        {
          assignedTo: { $in: objIds },
          status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] },
        },
        '_id enquiryId assignedTo status followUpDate followUpTime purpose'
      ),
      findLean(
        EnquiryActivity,
        {
          performedBy: { $in: objIds },
          isSystem: { $ne: true },
          actorRole: { $ne: 'SYSTEM' },
          createdAt: {
            $gte: todayBounds.startUtc,
            $lt: todayBounds.endExclusiveUtc,
          },
        },
        '_id enquiryId performedBy actorRole isSystem type outcome metadata createdAt'
      ),
    ]);

    const leadById = new Map<string, any>();
    for (const l of scopedLeads || []) {
      const lid = toIdStr(l._id ?? l.id);
      if (lid) leadById.set(lid, l);
    }

    // 1. NEW_LEADS: unique leads owned by scoped employees created inside selected IST reporting period
    const seenNewLeadIds = new Set<string>();
    for (const l of scopedLeads || []) {
      const ownerId = toIdStr(l.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      if (!isInDateRange(l.createdAt, bounds)) continue;
      const lid = toIdStr(l._id ?? l.id);
      if (!lid || seenNewLeadIds.has(lid)) continue;
      seenNewLeadIds.add(lid);
      const stage = this.resolveLeadStageKey(l);
      buckets.NEW_LEADS.get(stage)!.push({
        enquiryId: lid,
        leadDoc: l,
        outcome: stage,
        followUpDateTime: l.nextFollowUpDate
          ? `${getIstDateKey(new Date(l.nextFollowUpDate))}${l.nextFollowUpTime ? ` ${l.nextFollowUpTime}` : ''}`
          : null,
      });
    }

    // 2. TODAYS_LEADS: genuine interactions & confirmed deals recorded TODAY in Asia/Kolkata
    const seenTodayActIds = new Set<string>();
    const seenTodayTaskKeys = new Set<string>();
    const dealDoneEnquiryIdsToday = new Set<string>();

    for (const act of todayActivities || []) {
      const actorId = toIdStr(act.performedBy);
      if (!actorId || !empIdSet.has(actorId)) continue;
      if (act.isSystem === true || act.actorRole === 'SYSTEM') continue;
      if (EXCLUDED_ACTIVITY_TYPES.has(String(act.type || ''))) continue;
      const dt = act.createdAt ? new Date(act.createdAt) : null;
      if (!dt || isNaN(dt.getTime()) || dt < todayBounds.startUtc || dt >= todayBounds.endExclusiveUtc) continue;
      const eid = toIdStr(act.enquiryId);
      if (!eid) continue;
      const outcome = resolveActivityCanonicalOutcome(act);
      if (!outcome) continue;

      const aid = toIdStr(act._id ?? act.id);
      if (aid) {
        if (seenTodayActIds.has(aid)) continue;
        seenTodayActIds.add(aid);
      }
      const metaTaskId = toIdStr(act.metadata?.taskId);
      const taskKey = metaTaskId ? `${actorId}::${outcome}::${metaTaskId}` : null;
      if (taskKey) {
        if (seenTodayTaskKeys.has(taskKey)) continue;
        seenTodayTaskKeys.add(taskKey);
      }
      if (outcome === 'DEAL_DONE') dealDoneEnquiryIdsToday.add(eid);

      buckets.TODAYS_LEADS.get(outcome)!.push({
        enquiryId: eid,
        leadDoc: leadById.get(eid),
        outcome,
        followUpDateTime: dt.toISOString(),
      });
    }

    // Include confirmed deals recorded today IST without duplicating existing DEAL_DONE activity
    for (const d of todayConfirmedDeals || []) {
      const eid = toIdStr(d._id ?? d.id);
      const ownerId = toIdStr(d.assignedTo);
      if (!eid || !ownerId || !empIdSet.has(ownerId)) continue;
      if (!d.dealDone?.isConfirmed) continue;
      const cAt = d.dealDone.confirmedAt ? new Date(d.dealDone.confirmedAt) : null;
      if (!cAt || isNaN(cAt.getTime()) || cAt < todayBounds.startUtc || cAt >= todayBounds.endExclusiveUtc) continue;
      if (dealDoneEnquiryIdsToday.has(eid)) continue;
      dealDoneEnquiryIdsToday.add(eid);
      buckets.TODAYS_LEADS.get('DEAL_DONE')!.push({
        enquiryId: eid,
        leadDoc: d,
        outcome: 'DEAL_DONE',
        followUpDateTime: cAt.toISOString(),
      });
    }

    // 3 & 4. PENDING_LEADS & FUTURE_LEADS via canonical classifyFollowUpBucket (IST)
    // Exclude tasks belonging to terminal closed / deal-done leads so we never fabricate active follow-ups.
    const seenTaskIds = new Set<string>();
    const missingTaskLeadIds = new Set<string>();
    const validActiveTasks: any[] = [];
    for (const t of activeTasks || []) {
      const ownerId = toIdStr(t.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      const status = String(t.status || '');
      if (status !== 'PENDING' && status !== 'IN_PROGRESS' && status !== 'RESCHEDULED') continue;
      const tid = toIdStr(t._id ?? t.id);
      if (tid) {
        if (seenTaskIds.has(tid)) continue;
        seenTaskIds.add(tid);
      }
      const eid = toIdStr(t.enquiryId);
      if (!eid) continue;
      if (!leadById.has(eid) && Types.ObjectId.isValid(eid)) {
        missingTaskLeadIds.add(eid);
      }
      validActiveTasks.push(t);
    }

    if (missingTaskLeadIds.size > 0) {
      const extras = await findLean(
        Enquiry,
        { _id: { $in: Array.from(missingTaskLeadIds).map((id) => new Types.ObjectId(id)) } },
        leadSelect
      );
      for (const e of extras || []) {
        const lid = toIdStr(e._id ?? e.id);
        if (lid) leadById.set(lid, e);
      }
    }

    for (const t of validActiveTasks) {
      const eid = toIdStr(t.enquiryId);
      if (!eid) continue;
      const parentLead = leadById.get(eid);
      if (parentLead && this.isTerminalLead(parentLead)) continue;

      const bucket = classifyFollowUpBucket(t.followUpDate, t.followUpTime, now, IST_TIMEZONE);
      if (bucket !== 'PENDING' && bucket !== 'FUTURE') continue;

      const stage = this.resolveLeadStageKey(parentLead);
      const fuLabel = t.followUpDate
        ? `${getIstDateKey(new Date(t.followUpDate))}${t.followUpTime ? ` ${t.followUpTime}` : ''}`
        : null;
      const target = bucket === 'PENDING' ? buckets.PENDING_LEADS : buckets.FUTURE_LEADS;
      target.get(stage)!.push({
        enquiryId: eid,
        leadDoc: parentLead,
        outcome: stage,
        followUpDateTime: fuLabel,
      });
    }

    return { bounds, buckets };
  }

  /**
   * GET /api/v1/marketing-manager/dashboard/overview
   * Returns 16 stage rows + totals across New Leads, Today's Leads, Pending Leads, and Future Leads.
   */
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
    }
  ): Promise<MmDashboardOverviewResponse> {
    assertMarketingManager(actor);
    const { bounds, buckets } = await this.loadAndClassifyDashboardMatrix({
      actor,
      period: query.period,
      dateFrom: query.dateFrom || query.startDate,
      dateTo: query.dateTo || query.endDate,
      managerId: query.managerId,
      teamLeaderId: query.teamLeaderId,
      assignedTo: query.assignedTo || query.salesAgentId,
    });

    const totals = { newLeads: 0, todaysLeads: 0, pendingLeads: 0, futureLeads: 0 };
    const rows: MmDashboardMatrixRow[] = MM_DASHBOARD_STAGE_ROWS.map((r) => {
      const newLeads = buckets.NEW_LEADS.get(r.key)!.length;
      const todaysLeads = buckets.TODAYS_LEADS.get(r.key)!.length;
      const pendingLeads = buckets.PENDING_LEADS.get(r.key)!.length;
      const futureLeads = buckets.FUTURE_LEADS.get(r.key)!.length;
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
        newLeads: 'Unique leads created within the selected IST period, grouped by current outcome.',
        todaysLeads: "Genuine interactions & confirmed deals recorded today (IST) — independent of historical date range.",
        pendingLeads: 'Active overdue follow-up tasks per CRM IST scheduling rules (excluding terminal leads).',
        futureLeads: 'Active upcoming follow-up tasks scheduled after today (IST) (excluding terminal leads).',
      },
      rows,
      totals,
    };
  }

  /**
   * Resolves a lead's canonical qualification category & percentage using existing
   * followUpSchedule.ts helpers (zero custom qualification rules invented).
   */
  private resolveLeadQualification(lead: any): {
    category: MmQualCategory;
    percentage: number;
  } | null {
    if (!lead || typeof lead !== 'object') return null;
    if (lead.dealDone?.isConfirmed || lead.currentStage === 'DEAL_DONE' || lead.lastFollowUpOutcome === 'DEAL_DONE') {
      return { category: 'COMPLETED', percentage: 100 };
    }
    if (lead.status === 'CLOSED') return null;

    let pct: number | null = null;
    try {
      const snap = resolveLeadJourneySnapshot(lead);
      if (snap && typeof snap.journeyProgress === 'number') {
        pct = snap.journeyProgress;
      }
    } catch {
      // Fallback to explicit fields below
    }
    if (pct === null && typeof lead.journeyProgress === 'number' && Number.isFinite(lead.journeyProgress)) {
      pct = lead.journeyProgress;
    }
    if (pct === null && lead.lastFollowUpOutcome) {
      const info = resolveJourneyProgressForOutcome(lead.lastFollowUpOutcome);
      if (info) pct = info.percentage;
    }
    if (pct === null) return null;

    // Snap strictly to canonical matrix percentage bucket
    const cat = resolveMatrixCategoryForProgress(pct, false);
    if (!cat) return null;
    return { category: cat, percentage: pct };
  }

  private formatWorkflowStageLabel(stage: string): string {
    switch (stage) {
      case 'DEAL_DONE':
        return 'Deal Done';
      case 'SITE_VISIT_PLAN':
        return 'Site Visit Planned';
      case 'MEETING_PLAN':
        return 'Meeting Planned';
      case 'FOLLOW_UP':
        return 'Follow-up';
      default:
        return stage || 'Follow-up';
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
    }>;
    todayItems: Array<{
      enquiryId: string;
      leadDoc: any;
      ownerId: string | null;
      performedById: string | null;
      outcome: MmDashboardStageKey;
      followUpDateTime: string | null;
    }>;
    futureItems: Array<{
      enquiryId: string;
      leadDoc: any;
      ownerId: string | null;
      performedById: string | null;
      outcome: MmDashboardStageKey;
      followUpDateTime: string | null;
    }>;
    qualificationItems: Array<{
      enquiryId: string;
      leadDoc: any;
      ownerId: string | null;
      performedById: string | null;
      outcome: MmDashboardStageKey;
      qualCategory: MmQualCategory;
      qualPct: number;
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
    const todayBounds = getIstRangeBounds(todayIstKey, todayIstKey);

    const { nodes, nodeById } = await this.loadSalesOrgHierarchy();
    const hasHierarchyFilter = Boolean(
      (params.managerId && params.managerId !== 'ALL') ||
      (params.teamLeaderId && params.teamLeaderId !== 'ALL') ||
      (params.assignedTo && params.assignedTo !== 'ALL')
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

    const findLean = async (model: any, filter: Record<string, any>, select?: string) => {
      let q: any = model.find(filter);
      if (select && typeof q?.select === 'function') q = q.select(select);
      if (typeof q?.lean === 'function') q = q.lean();
      return (await q) || [];
    };

    const leadSelect =
      '_id enquiryId name assignedTo assignedAt currentStage status source importId leadOrigin isActive isDoNotContact automationMetadata unassignedReason lastFollowUpOutcome journeyProgress journeyMilestones dealDone rejection meetingPlan siteVisitPlan nextFollowUpDate nextFollowUpTime createdAt updatedAt';

    const assignedFilter: Record<string, any> = hasHierarchyFilter
      ? { assignedTo: { $in: objIds }, $nor: AUTOMATION_ORIGIN_OR_CLAUSES }
      : {
          $or: [
            { assignedTo: { $in: objIds } },
            buildEligiblePoolMongoFilter('MANUAL'),
            buildEligiblePoolMongoFilter('BULK_UPLOADED'),
          ],
          $nor: AUTOMATION_ORIGIN_OR_CLAUSES,
        };

    const [scopedLeads, todayConfirmedDeals, activeTasks, todayActivities] = await Promise.all([
      objIds.length === 0 && hasHierarchyFilter
        ? Promise.resolve([])
        : findLean(Enquiry, assignedFilter, leadSelect),
      objIds.length === 0
        ? Promise.resolve([])
        : findLean(
            Enquiry,
            {
              assignedTo: { $in: objIds },
              'dealDone.isConfirmed': true,
              'dealDone.confirmedAt': {
                $gte: todayBounds.startUtc,
                $lt: todayBounds.endExclusiveUtc,
              },
            },
            leadSelect
          ),
      objIds.length === 0
        ? Promise.resolve([])
        : findLean(
            FollowUpTask,
            {
              assignedTo: { $in: objIds },
              status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] },
            },
            '_id enquiryId assignedTo status followUpDate followUpTime purpose'
          ),
      objIds.length === 0
        ? Promise.resolve([])
        : findLean(
            EnquiryActivity,
            {
              performedBy: { $in: objIds },
              isSystem: { $ne: true },
              actorRole: { $ne: 'SYSTEM' },
              createdAt: {
                $gte: todayBounds.startUtc,
                $lt: todayBounds.endExclusiveUtc,
              },
            },
            '_id enquiryId performedBy actorRole isSystem type outcome metadata createdAt'
          ),
    ]);

    const leadById = new Map<string, any>();
    for (const l of scopedLeads || []) {
      const lid = toIdStr(l._id ?? l.id);
      if (lid && !isAutomationEnquiryDoc(l)) leadById.set(lid, l);
    }

    // 1. NEW LEADS (unique non-automation leads inside selected IST range)
    const newLeadItems: any[] = [];
    const seenNewIds = new Set<string>();
    for (const l of leadById.values()) {
      if (!isInDateRange(l.createdAt, bounds)) continue;
      const ownerId = toIdStr(l.assignedTo);
      if (ownerId && !empIdSet.has(ownerId)) continue;
      if (!ownerId) {
        if (hasHierarchyFilter) continue;
        if (!isEligibleManualUnassignedDoc(l) && !isEligibleBulkUnassignedDoc(l)) continue;
      }
      const lid = toIdStr(l._id ?? l.id)!;
      if (seenNewIds.has(lid)) continue;
      seenNewIds.add(lid);
      newLeadItems.push({
        enquiryId: lid,
        leadDoc: l,
        ownerId: ownerId || null,
        performedById: null,
        outcome: this.resolveLeadStageKey(l),
        followUpDateTime: l.nextFollowUpDate
          ? `${getIstDateKey(new Date(l.nextFollowUpDate))}${l.nextFollowUpTime ? ` ${l.nextFollowUpTime}` : ''}`
          : null,
      });
    }

    // 2. TODAY'S LEADS (genuine non-system interactions & confirmed deals recorded TODAY IST)
    const todayItems: any[] = [];
    const seenTodayActIds = new Set<string>();
    const seenTodayTaskKeys = new Set<string>();
    const dealDoneTodayIds = new Set<string>();

    for (const act of todayActivities || []) {
      const actorId = toIdStr(act.performedBy);
      if (!actorId || !empIdSet.has(actorId)) continue;
      if (act.isSystem === true || act.actorRole === 'SYSTEM') continue;
      if (EXCLUDED_ACTIVITY_TYPES.has(String(act.type || ''))) continue;
      const dt = act.createdAt ? new Date(act.createdAt) : null;
      if (!dt || isNaN(dt.getTime()) || dt < todayBounds.startUtc || dt >= todayBounds.endExclusiveUtc) continue;
      const eid = toIdStr(act.enquiryId);
      if (!eid) continue;
      const outcome = resolveActivityCanonicalOutcome(act);
      if (!outcome) continue;

      const aid = toIdStr(act._id ?? act.id);
      if (aid) {
        if (seenTodayActIds.has(aid)) continue;
        seenTodayActIds.add(aid);
      }
      const metaTaskId = toIdStr(act.metadata?.taskId);
      const taskKey = metaTaskId ? `${actorId}::${outcome}::${metaTaskId}` : null;
      if (taskKey) {
        if (seenTodayTaskKeys.has(taskKey)) continue;
        seenTodayTaskKeys.add(taskKey);
      }
      if (outcome === 'DEAL_DONE') dealDoneTodayIds.add(eid);

      const parent = leadById.get(eid);
      todayItems.push({
        enquiryId: eid,
        leadDoc: parent || null,
        ownerId: toIdStr(parent?.assignedTo) || actorId,
        performedById: actorId,
        outcome,
        followUpDateTime: dt.toISOString(),
      });
    }

    for (const d of todayConfirmedDeals || []) {
      if (isAutomationEnquiryDoc(d)) continue;
      const eid = toIdStr(d._id ?? d.id);
      const ownerId = toIdStr(d.assignedTo);
      if (!eid || !ownerId || !empIdSet.has(ownerId)) continue;
      if (!d.dealDone?.isConfirmed) continue;
      const cAt = d.dealDone.confirmedAt ? new Date(d.dealDone.confirmedAt) : null;
      if (!cAt || isNaN(cAt.getTime()) || cAt < todayBounds.startUtc || cAt >= todayBounds.endExclusiveUtc) continue;
      if (dealDoneTodayIds.has(eid)) continue;
      dealDoneTodayIds.add(eid);
      if (!leadById.has(eid)) leadById.set(eid, d);
      todayItems.push({
        enquiryId: eid,
        leadDoc: d,
        ownerId,
        performedById: ownerId,
        outcome: 'DEAL_DONE',
        followUpDateTime: cAt.toISOString(),
      });
    }

    // 3 & 4. PENDING & FUTURE LEADS via canonical classifyFollowUpBucket (IST)
    const pendingItems: any[] = [];
    const futureItems: any[] = [];
    const seenTaskIds = new Set<string>();
    const missingIds = new Set<string>();
    const validTasks: any[] = [];

    for (const t of activeTasks || []) {
      const ownerId = toIdStr(t.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      const status = String(t.status || '');
      if (status !== 'PENDING' && status !== 'IN_PROGRESS' && status !== 'RESCHEDULED') continue;
      const tid = toIdStr(t._id ?? t.id);
      if (tid) {
        if (seenTaskIds.has(tid)) continue;
        seenTaskIds.add(tid);
      }
      const eid = toIdStr(t.enquiryId);
      if (!eid) continue;
      if (!leadById.has(eid) && Types.ObjectId.isValid(eid)) missingIds.add(eid);
      validTasks.push(t);
    }

    // Also include missing enquiries referenced by todayItems
    for (const it of todayItems) {
      if (!leadById.has(it.enquiryId) && Types.ObjectId.isValid(it.enquiryId)) {
        missingIds.add(it.enquiryId);
      }
    }

    if (missingIds.size > 0) {
      const extras = await findLean(
        Enquiry,
        { _id: { $in: Array.from(missingIds).map((id) => new Types.ObjectId(id)) } },
        leadSelect
      );
      for (const e of extras || []) {
        const lid = toIdStr(e._id ?? e.id);
        if (lid && !isAutomationEnquiryDoc(e)) leadById.set(lid, e);
      }
    }

    for (const t of validTasks) {
      const eid = toIdStr(t.enquiryId);
      if (!eid) continue;
      const parent = leadById.get(eid);
      if (parent && this.isTerminalLead(parent)) continue;
      const bucket = classifyFollowUpBucket(t.followUpDate, t.followUpTime, now, IST_TIMEZONE);
      if (bucket !== 'PENDING' && bucket !== 'FUTURE') continue;
      const ownerId = toIdStr(t.assignedTo);
      const fuLabel = t.followUpDate
        ? `${getIstDateKey(new Date(t.followUpDate))}${t.followUpTime ? ` ${t.followUpTime}` : ''}`
        : null;
      const row = {
        enquiryId: eid,
        leadDoc: parent || null,
        ownerId: ownerId || null,
        performedById: null,
        outcome: this.resolveLeadStageKey(parent),
        followUpDateTime: fuLabel,
      };
      if (bucket === 'PENDING') pendingItems.push(row);
      else futureItems.push(row);
    }

    // 5. QUALIFICATION MATRIX ITEMS (scoped non-automation assigned leads using canonical helpers)
    const qualificationItems: any[] = [];
    for (const l of leadById.values()) {
      const ownerId = toIdStr(l.assignedTo);
      if (!ownerId || !empIdSet.has(ownerId)) continue;
      const qual = this.resolveLeadQualification(l);
      if (!qual) continue;
      qualificationItems.push({
        enquiryId: toIdStr(l._id ?? l.id)!,
        leadDoc: l,
        ownerId,
        performedById: null,
        outcome: this.resolveLeadStageKey(l),
        qualCategory: qual.category,
        qualPct: qual.percentage,
        followUpDateTime: l.nextFollowUpDate
          ? `${getIstDateKey(new Date(l.nextFollowUpDate))}${l.nextFollowUpTime ? ` ${l.nextFollowUpTime}` : ''}`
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
    }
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
      COLD: { 0: 0, 5: 0, 10: 0 } as Record<number, number>,
      COMPLETED: { 100: 0 } as Record<number, number>,
    };
    for (const pct of MATRIX_QUALIFICATION_PERCENT_VALUES) {
      matrix.HOT[pct] = 0;
      matrix.WARM[pct] = 0;
      matrix.COLD[pct] = 0;
    }

    let totalHot = 0;
    let totalWarm = 0;
    let totalCold = 0;
    let totalCompletedDeals = 0;

    for (const q of data.qualificationItems) {
      if (q.qualCategory === 'HOT') {
        totalHot += 1;
        matrix.HOT[q.qualPct] = (matrix.HOT[q.qualPct] || 0) + 1;
      } else if (q.qualCategory === 'WARM') {
        totalWarm += 1;
        matrix.WARM[q.qualPct] = (matrix.WARM[q.qualPct] || 0) + 1;
      } else if (q.qualCategory === 'COLD') {
        totalCold += 1;
        matrix.COLD[q.qualPct] = (matrix.COLD[q.qualPct] || 0) + 1;
      } else if (q.qualCategory === 'COMPLETED') {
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
   * GET /api/v1/marketing-manager/dashboard/new-leads
   * Server-side paginated New Leads Table with strictly masked contacts & no automation leads.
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
      search?: string;
      outcome?: string;
      status?: string;
      page?: number;
      limit?: number;
    }
  ): Promise<{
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

    let items = [...data.newLeadItems].sort((a, b) => {
      const tA = a.leadDoc?.createdAt ? new Date(a.leadDoc.createdAt).getTime() : 0;
      const tB = b.leadDoc?.createdAt ? new Date(b.leadDoc.createdAt).getTime() : 0;
      if (tA !== tB) return tB - tA;
      return String(b.enquiryId).localeCompare(String(a.enquiryId));
    });

    if (query.outcome && query.outcome !== 'ALL') {
      const outUpper = query.outcome.trim().toUpperCase();
      items = items.filter((it) => it.outcome === outUpper);
    }
    if (query.status && query.status !== 'ALL') {
      const stUpper = query.status.trim().toUpperCase();
      items = items.filter((it) => String(it.leadDoc?.status || 'ACTIVE').toUpperCase() === stUpper);
    }
    if (query.search && query.search.trim()) {
      const q = query.search.trim().toLowerCase();
      items = items.filter(
        (it) =>
          String(it.leadDoc?.name || '').toLowerCase().includes(q) ||
          formatLeadCode(it.leadDoc || { _id: it.enquiryId }).toLowerCase().includes(q)
      );
    }

    const allowedLimits = new Set([10, 25, 50]);
    const parsedLimit = Number(query.limit || 10);
    const limit = allowedLimits.has(parsedLimit) ? parsedLimit : 10;
    const page = Math.max(1, Number.parseInt(String(query.page || '1'), 10) || 1);
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * limit;
    const slice = items.slice(startIdx, startIdx + limit);

    const rows: MmDashboardNewLeadRow[] = slice.map((it, idx) => {
      const d = it.leadDoc || {};
      const node = it.ownerId ? data.nodeById.get(it.ownerId) : null;
      const tlNode = node?.teamLeaderId ? data.nodeById.get(node.teamLeaderId) : null;
      const mgrNode = node?.managerId ? data.nodeById.get(node.managerId) : null;
      const isBulk = typeof d.importId === 'string' && d.importId.trim().length > 0;
      const isUnassigned = !it.ownerId;
      const canAssign =
        isUnassigned && (isEligibleManualUnassignedDoc(d) || isEligibleBulkUnassignedDoc(d));
      const lastOut = typeof d.lastFollowUpOutcome === 'string' && d.lastFollowUpOutcome.trim()
        ? d.lastFollowUpOutcome.trim().toUpperCase()
        : null;

      return {
        srNo: startIdx + idx + 1,
        id: it.enquiryId,
        leadId: formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId }),
        customerName: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : 'Customer',
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        assignedToName: node?.name || null,
        assignedToRole: node?.role || null,
        teamLeaderName: tlNode?.name || null,
        managerName: mgrNode?.name || null,
        source: typeof d.source === 'string' && d.source.trim() ? d.source.trim() : 'Direct',
        assignmentStatus: isUnassigned ? 'UNASSIGNED' : 'ASSIGNED',
        canAssign,
        pool: isUnassigned ? (isBulk ? 'BULK_UPLOADED' : 'MANUAL') : null,
        currentStage: String(d.currentStage || 'FOLLOW_UP'),
        currentStageLabel: this.formatWorkflowStageLabel(String(d.currentStage || 'FOLLOW_UP')),
        status: String(d.status || 'ACTIVE'),
        lastFollowUpOutcome: lastOut,
        lastFollowUpOutcomeLabel: lastOut ? MM_STAGE_LABEL_MAP.get(lastOut) || lastOut : null,
        nextFollowUpDateTime: it.followUpDateTime,
        assignedDate: d.assignedAt ? new Date(d.assignedAt).toISOString() : null,
        createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null,
      };
    });

    return { total, page: safePage, limit, totalPages, rows };
  }

  private filterUnifiedMetricItems(
    data: Awaited<ReturnType<MarketingManagerService['loadDashboardUnifiedItems']>>,
    query: {
      metric?: string;
      outcome?: string;
      qualCategory?: string;
      qualPct?: string | number;
      employeeId?: string;
    }
  ): {
    metric: MmDashboardMetric;
    metricLabel: string;
    filterLabel: string;
    items: any[];
  } {
    const rawMetric = String(query.metric || '').trim().toUpperCase();
    if (!(MM_DASHBOARD_METRICS as readonly string[]).includes(rawMetric)) {
      throw new MarketingManagerHttpError(400, 'Invalid metric parameter.');
    }
    const metric = rawMetric as MmDashboardMetric;
    const metricLabels: Record<MmDashboardMetric, string> = {
      NEW_LEADS: 'New Leads',
      TODAYS_LEADS: "Today's Leads",
      PENDING_LEADS: 'Pending Leads',
      FUTURE_LEADS: 'Future Leads',
      QUALIFICATION: 'Lead Qualification',
    };

    let items: any[] = [];
    let filterLabel = 'All Stages';

    if (metric === 'QUALIFICATION') {
      const cat = String(query.qualCategory || 'ALL').trim().toUpperCase();
      items = data.qualificationItems;
      if (cat && cat !== 'ALL') {
        if (!['HOT', 'WARM', 'COLD', 'COMPLETED'].includes(cat)) {
          throw new MarketingManagerHttpError(400, 'Invalid qualification category.');
        }
        items = items.filter((it) => it.qualCategory === cat);
        const catNames: Record<string, string> = {
          HOT: 'Hot Leads',
          WARM: 'Warm Leads',
          COLD: 'Cold Leads',
          COMPLETED: 'Completed Deals',
        };
        filterLabel = catNames[cat] || cat;
      }
      if (query.qualPct !== undefined && query.qualPct !== '' && query.qualPct !== 'ALL') {
        const pct = Number(query.qualPct);
        if (!Number.isFinite(pct)) {
          throw new MarketingManagerHttpError(400, 'Invalid qualification percentage.');
        }
        items = items.filter((it) => it.qualPct === pct);
        filterLabel = `${filterLabel} (${pct}%)`;
      }
    } else {
      items =
        metric === 'NEW_LEADS'
          ? data.newLeadItems
          : metric === 'TODAYS_LEADS'
            ? data.todayItems
            : metric === 'PENDING_LEADS'
              ? data.pendingItems
              : data.futureItems;

      const rawOutcome = String(query.outcome || 'ALL').trim().toUpperCase();
      if (rawOutcome && rawOutcome !== 'ALL') {
        if (rawOutcome !== 'NEW_NO_INTERACTION' && !MM_OUTCOME_SET.has(rawOutcome)) {
          throw new MarketingManagerHttpError(400, 'Invalid outcome parameter.');
        }
        items = items.filter((it) => it.outcome === rawOutcome);
        filterLabel = MM_STAGE_LABEL_MAP.get(rawOutcome) || rawOutcome;
      }
    }

    if (query.employeeId && query.employeeId.trim() && query.employeeId !== 'ALL') {
      const targetEmp = query.employeeId.trim();
      if (targetEmp === 'UNASSIGNED') {
        items = items.filter((it) => {
          const groupKey = metric === 'TODAYS_LEADS' ? it.performedById : it.ownerId;
          return !groupKey;
        });
      } else {
        items = items.filter((it) => {
          const groupKey = metric === 'TODAYS_LEADS' ? it.performedById : it.ownerId;
          return groupKey === targetEmp;
        });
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
    }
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
      const groupKey =
        filtered.metric === 'TODAYS_LEADS'
          ? it.performedById || 'UNASSIGNED'
          : it.ownerId || 'UNASSIGNED';
      counts.set(groupKey, (counts.get(groupKey) || 0) + 1);
    }

    const rows: MmEmployeeBreakdownRow[] = [];
    for (const [key, count] of counts.entries()) {
      if (key === 'UNASSIGNED') continue;
      const node = data.nodeById.get(key);
      const mgrNode = node?.managerId ? data.nodeById.get(node.managerId) : null;
      const tlNode = node?.teamLeaderId ? data.nodeById.get(node.teamLeaderId) : null;
      rows.push({
        srNo: 0,
        employeeId: key,
        employeeName: node?.name || 'Sales Employee',
        employeeRole: node?.role || 'SALES',
        reportingManager: mgrNode?.name || null,
        reportingTeamLeader: tlNode?.name || null,
        matchingCount: count,
        isUnassigned: false,
      });
    }

    rows.sort((a, b) => b.matchingCount - a.matchingCount || a.employeeName.localeCompare(b.employeeName));

    if (counts.has('UNASSIGNED')) {
      rows.push({
        srNo: 0,
        employeeId: 'UNASSIGNED',
        employeeName: 'Unassigned Pool',
        employeeRole: 'UNASSIGNED',
        reportingManager: null,
        reportingTeamLeader: null,
        matchingCount: counts.get('UNASSIGNED') || 0,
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
    }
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
    const page = Math.max(1, Number.parseInt(String(query.page || '1'), 10) || 1);
    const total = filtered.items.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * limit;
    const slice = filtered.items.slice(startIdx, startIdx + limit);

    const rows: MmDashboardLeadRow[] = slice.map((it, idx) => {
      const d = it.leadDoc || {};
      const ownerNode = it.ownerId ? data.nodeById.get(it.ownerId) : null;
      const actorNode =
        it.performedById && it.performedById !== it.ownerId
          ? data.nodeById.get(it.performedById)
          : null;
      const curStage = String(d.currentStage || 'FOLLOW_UP');
      return {
        srNo: startIdx + idx + 1,
        id: it.enquiryId,
        leadId: formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId }),
        customerName: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : 'Customer',
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        assignedEmployee: ownerNode?.name || 'Unassigned',
        employeeRole: ownerNode?.role || 'UNASSIGNED',
        performedByName: actorNode?.name || null,
        interactionOutcome: it.outcome,
        interactionOutcomeLabel: MM_STAGE_LABEL_MAP.get(it.outcome) || it.outcome,
        currentStage: curStage,
        currentStageLabel: this.formatWorkflowStageLabel(curStage),
        leadStatus: String(d.status || 'ACTIVE'),
        assignedDate: d.assignedAt ? new Date(d.assignedAt).toISOString() : null,
        followUpDateTime: it.followUpDateTime || null,
      };
    });

    const empName =
      query.employeeId === 'UNASSIGNED'
        ? 'Unassigned Pool'
        : query.employeeId
          ? data.nodeById.get(query.employeeId)?.name || null
          : null;

    return {
      metric: filtered.metric,
      metricLabel: filtered.metricLabel,
      outcome: String(query.outcome || query.qualCategory || 'ALL').toUpperCase(),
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
    }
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

      const empLeads = perfData.assignedLeadsByEmp.get(empId) || [];
      for (const lead of empLeads) {
        if (
          lead.dealDone?.isConfirmed &&
          isInDateRange(lead.dealDone.confirmedAt || lead.updatedAt || lead.createdAt, bounds)
        ) {
          totalDealDone += 1;
        }
        if (lead.status === 'CLOSED') {
          const closedAt = lead.rejection?.rejectedAt || lead.updatedAt || lead.createdAt;
          if (!isInDateRange(closedAt, bounds)) continue;
          const ct = String(lead.rejection?.closureType || '').toUpperCase();
          if (ct === 'DEAL_LOST' || lead.lastFollowUpOutcome === 'DEAL_LOST') {
            totalDealLost += 1;
          } else if (ct === 'REJECTED' || ct === 'JUNK' || ct === 'NOT_INTERESTED') {
            totalRejectedLeads += 1;
          }
        }
      }
    }

    return {
      totalAssignedLeads,
      availableUnassignedLeads: pools.manualUnassignedLeads + pools.bulkUploadedUnassignedLeads,
      manualUnassignedLeads: pools.manualUnassignedLeads,
      bulkUploadedUnassignedLeads: pools.bulkUploadedUnassignedLeads,
      totalPendingFollowUps,
      todaysFollowUps,
      futureFollowUps,
      completedFollowUps,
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
      total.pendingFollowUps += c.pendingFollowUps;
      total.todaysFollowUps += c.todaysFollowUps;
      total.futureFollowUps += c.futureFollowUps;
      total.completedFollowUps += c.completedFollowUps;
      for (const col of MM_OUTCOME_COLUMNS) {
        total.outcomes[col.key] += c.outcomes[col.key];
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
    }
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

    const pushEmployee = (n: MmHierarchyOption, depth: number, parentId: string | null, hasChildren: boolean) => {
      srNo += 1;
      const counts = perfData.countsByEmp.get(n.id) || createEmptyMetricsCounts();
      rows.push({
        srNo,
        employeeId: n.id,
        name: n.name,
        role: n.role,
        managerId: n.managerId,
        teamLeaderId: n.teamLeaderId,
        rowType: 'EMPLOYEE',
        depth,
        parentId,
        hasChildren,
        ...counts,
      });
    };

    const managers = scoped.filter((n) => n.role === 'MANAGER');
    const teamLeaders = scoped.filter((n) => n.role === 'TEAM_LEADER');
    const salesAgents = scoped.filter((n) => n.role === 'SALES');

    const emittedIds = new Set<string>();

    for (const mgr of managers) {
      const mgrTls = teamLeaders.filter((tl) => tl.managerId === mgr.id);
      const directSales = salesAgents.filter((sa) => sa.managerId === mgr.id && !sa.teamLeaderId);
      const nestedSales = salesAgents.filter((sa) => sa.managerId === mgr.id && Boolean(sa.teamLeaderId));
      const hasChildren = mgrTls.length > 0 || directSales.length > 0 || nestedSales.length > 0;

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
              (id) => perfData.countsByEmp.get(id) || createEmptyMetricsCounts()
            )
          );
          rows.push({
            srNo: 0,
            employeeId: `${tl.id}::TEAM_TOTAL`,
            name: `${tl.name} — Team Total`,
            role: 'TEAM_LEADER',
            managerId: tl.managerId,
            teamLeaderId: tl.id,
            rowType: 'TEAM_TOTAL',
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
            (id) => perfData.countsByEmp.get(id) || createEmptyMetricsCounts()
          )
        );
        rows.push({
          srNo: 0,
          employeeId: `${mgr.id}::TEAM_TOTAL`,
          name: `${mgr.name} — Team Total`,
          role: 'MANAGER',
          managerId: null,
          teamLeaderId: null,
          rowType: 'TEAM_TOTAL',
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
      const tlSales = salesAgents.filter((sa) => sa.teamLeaderId === tl.id && !emittedIds.has(sa.id));
      pushEmployee(tl, 0, null, tlSales.length > 0);
      emittedIds.add(tl.id);
      for (const sa of tlSales) {
        pushEmployee(sa, 1, tl.id, false);
        emittedIds.add(sa.id);
      }
      if (tlSales.length > 0) {
        const tlTotal = this.sumCounts(
          [tl.id, ...tlSales.map((s) => s.id)].map(
            (id) => perfData.countsByEmp.get(id) || createEmptyMetricsCounts()
          )
        );
        rows.push({
          srNo: 0,
          employeeId: `${tl.id}::TEAM_TOTAL`,
          name: `${tl.name} — Team Total`,
          role: 'TEAM_LEADER',
          managerId: tl.managerId,
          teamLeaderId: tl.id,
          rowType: 'TEAM_TOTAL',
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
      Array.from(scopedIds).map((id) => perfData.countsByEmp.get(id) || createEmptyMetricsCounts())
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
      page?: number;
      limit?: number;
    }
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
    const empId = String(query.employeeId || '').trim();
    if (!empId || !Types.ObjectId.isValid(empId)) {
      throw new MarketingManagerHttpError(400, 'Valid employeeId is required.');
    }

    const rawMetric = String(query.metric || '').trim().toUpperCase();
    const isSummary = (MM_SUMMARY_METRICS as readonly string[]).includes(rawMetric);
    const isOutcome = MM_OUTCOME_SET.has(rawMetric);
    if (!isSummary && !isOutcome) {
      throw new MarketingManagerHttpError(400, 'Invalid metric specified.');
    }
    const metric = rawMetric as MmDrilldownMetric;

    const { nodeById } = await this.loadSalesOrgHierarchy();
    const emp = nodeById.get(empId);
    if (!emp) {
      throw new MarketingManagerHttpError(404, 'Sales employee not found.');
    }

    const bounds = resolveMmPeriodBounds(query);
    const perfData = await this.loadAndClassifyPerformanceData({
      employeeIds: [empId],
      bounds,
    });

    const allowedLimits = new Set([10, 25, 50]);
    const parsedLimit = Number(query.limit || 10);
    const limit = allowedLimits.has(parsedLimit) ? parsedLimit : 10;
    const page = Math.max(1, Number.parseInt(String(query.page || '1'), 10) || 1);

    let items: Array<{
      enquiryId: string;
      leadDoc?: any;
      followUpDateTime?: string | null;
      interactionOutcome?: string | null;
      interactionAt?: string | null;
    }> = [];

    if (metric === 'TOTAL_ASSIGNED') {
      const leads = perfData.assignedLeadsByEmp.get(empId) || [];
      items = leads.map((l) => ({
        enquiryId: toIdStr(l._id ?? l.id) || '',
        leadDoc: l,
        followUpDateTime: l.nextFollowUpDate ? new Date(l.nextFollowUpDate).toISOString() : null,
      }));
    } else if (
      metric === 'PENDING_FOLLOW_UPS' ||
      metric === 'TODAYS_FOLLOW_UPS' ||
      metric === 'FUTURE_FOLLOW_UPS'
    ) {
      const tasks =
        metric === 'PENDING_FOLLOW_UPS'
          ? perfData.pendingTasksByEmp.get(empId) || []
          : metric === 'TODAYS_FOLLOW_UPS'
            ? perfData.todaysTasksByEmp.get(empId) || []
            : perfData.futureTasksByEmp.get(empId) || [];
      items = tasks.map((t) => ({
        enquiryId: toIdStr(t.enquiryId) || '',
        followUpDateTime: t.followUpDate
          ? `${getIstDateKey(new Date(t.followUpDate))}${t.followUpTime ? ` ${t.followUpTime}` : ''}`
          : null,
      }));
    } else if (metric === 'COMPLETED_FOLLOW_UPS') {
      const acts = perfData.completedActivitiesByEmp.get(empId) || [];
      items = acts.map((a) => ({
        enquiryId: toIdStr(a.enquiryId) || '',
        interactionOutcome: resolveActivityCanonicalOutcome(a),
        interactionAt: a.createdAt ? new Date(a.createdAt).toISOString() : null,
      }));
    } else {
      const acts = perfData.outcomeActivitiesByEmp.get(empId)?.get(metric as MmOutcomeKey) || [];
      items = acts.map((a) => ({
        enquiryId: toIdStr(a.enquiryId) || '',
        interactionOutcome: metric,
        interactionAt: a.createdAt ? new Date(a.createdAt).toISOString() : null,
      }));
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
          .filter((it) => !it.leadDoc && it.enquiryId && Types.ObjectId.isValid(it.enquiryId))
          .map((it) => it.enquiryId)
      )
    );

    const leadMap = new Map<string, any>();
    if (missingEnquiryIds.length > 0) {
      let q: any = Enquiry.find({ _id: { $in: missingEnquiryIds.map((id) => new Types.ObjectId(id)) } });
      if (typeof q?.select === 'function') {
        q = q.select('_id enquiryId name currentStage status assignedAt nextFollowUpDate nextFollowUpTime');
      }
      if (typeof q?.lean === 'function') q = q.lean();
      const docs = (await q) || [];
      for (const d of docs) {
        const key = toIdStr(d._id ?? d.id);
        if (key) leadMap.set(key, d);
      }
    }

    const rows: MmStageDrilldownRow[] = pageItems.map((it, idx) => {
      const d = it.leadDoc || leadMap.get(it.enquiryId) || {};
      const defaultFollowUp = d.nextFollowUpDate
        ? `${getIstDateKey(new Date(d.nextFollowUpDate))}${d.nextFollowUpTime ? ` ${d.nextFollowUpTime}` : ''}`
        : null;
      return {
        srNo: startIdx + idx + 1,
        id: it.enquiryId,
        leadId: formatLeadCode({ _id: it.enquiryId, enquiryId: d.enquiryId }),
        customerName: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : 'Customer',
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        currentStage: String(d.currentStage || 'FOLLOW_UP'),
        leadStatus: String(d.status || 'ACTIVE'),
        assignedDate: d.assignedAt ? new Date(d.assignedAt).toISOString() : null,
        followUpDateTime: it.followUpDateTime ?? defaultFollowUp,
        interactionOutcome: it.interactionOutcome ?? null,
        interactionAt: it.interactionAt ?? null,
      };
    });

    const summaryLabels: Record<MmSummaryMetric, string> = {
      TOTAL_ASSIGNED: 'Total Assigned Leads',
      PENDING_FOLLOW_UPS: 'Pending Follow-ups',
      TODAYS_FOLLOW_UPS: "Today's Follow-ups",
      FUTURE_FOLLOW_UPS: 'Future Follow-ups',
      COMPLETED_FOLLOW_UPS: 'Completed Follow-ups',
    };
    const outcomeDef = MM_OUTCOME_COLUMNS.find((c) => c.key === metric);

    return {
      employee: { id: emp.id, name: emp.name, role: emp.role },
      metric,
      metricLabel: outcomeDef ? outcomeDef.label : summaryLabels[metric as MmSummaryMetric],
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
      preferredContactMethod?: 'CALL' | 'WHATSAPP' | 'EMAIL';
      preferredContactTiming?: string;
      assignmentMethod?: 'ROUND_ROBIN' | 'MANUAL';
      assignedToId?: string | null;
    }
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
      assignmentStatus: 'ASSIGNED' | 'UNASSIGNED';
      isUnassigned: boolean;
      assigneeName: string | null;
      createdAt: string;
    };
  }> {
    assertMarketingManager(actor);

    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const mobile = typeof input.mobile === 'string' ? input.mobile.trim() : '';
    if (!name || name.length < 2) {
      throw new MarketingManagerHttpError(400, 'Customer name is required (min 2 characters).');
    }
    if (!mobile) {
      throw new MarketingManagerHttpError(400, 'Mobile number is required.');
    }

    const normalizedMobile = normalizeMobile(mobile);
    const normalizedEmail = normalizeEmail(input.email);

    // Reuse existing duplicate detection; NEVER return matched contact info, remarks, budgets, or owner PII
    const matches = await enquiryService.findDuplicates(normalizedMobile, normalizedEmail);
    if (Array.isArray(matches) && matches.length > 0) {
      const hasEmployee = matches.some((m: any) => Boolean(m._isEmployeeMatch));
      return {
        created: false,
        duplicate: true,
        message: hasEmployee
          ? 'This contact matches an existing employee record and cannot be added as a lead.'
          : 'A lead with matching contact details already exists in the CRM.',
      };
    }

    const safeBudgetMin =
      typeof input.budgetMin === 'number' && Number.isFinite(input.budgetMin) ? input.budgetMin : undefined;
    const safeBudgetMax =
      typeof input.budgetMax === 'number' && Number.isFinite(input.budgetMax) ? input.budgetMax : undefined;
    if (safeBudgetMin !== undefined && safeBudgetMax !== undefined && safeBudgetMin > safeBudgetMax) {
      throw new MarketingManagerHttpError(400, 'Minimum budget cannot exceed maximum budget.');
    }

    // Resolve assignment strictly for NEW lead creation only (never reassignment)
    let resolvedRecipient: {
      id: string;
      name: string;
      role: SalesHierarchyRole;
      managerId: string | null;
    } | null = null;
    let resolvedMethod: 'ROUND_ROBIN' | 'MANUAL' = 'MANUAL';
    let unassignedReason: string | null = 'Pending Marketing Manager distribution';

    if (input.assignmentMethod === 'ROUND_ROBIN') {
      resolvedMethod = 'ROUND_ROBIN';
      const rrResult = await propertyMappingService
        .getNextRoundRobinAgent(input.projectName?.trim() || null)
        .catch(() => ({ success: false, assignedAgent: undefined as any }));
      if (rrResult?.success && rrResult.assignedAgent?.id) {
        try {
          resolvedRecipient = await this.validateAssignmentRecipient(rrResult.assignedAgent.id);
          unassignedReason = null;
        } catch {
          resolvedRecipient = null;
          unassignedReason = 'No eligible active Sales Agent';
        }
      } else {
        unassignedReason = 'No eligible active Sales Agent';
      }
    } else if (input.assignmentMethod === 'MANUAL' && input.assignedToId) {
      resolvedMethod = 'MANUAL';
      resolvedRecipient = await this.validateAssignmentRecipient(String(input.assignedToId).trim());
      unassignedReason = null;
    } else if (input.assignedToId) {
      resolvedMethod = 'MANUAL';
      resolvedRecipient = await this.validateAssignmentRecipient(String(input.assignedToId).trim());
      unassignedReason = null;
    }

    const isDnc = await enquiryService.isMobileDncRestricted(normalizedMobile).catch(() => false);
    const safeSource = normalizeLeadSource(input.source) || 'Direct';
    const now = new Date();
    const dirMap = resolvedRecipient ? await loadEmployeeDirectoryMap().catch(() => undefined) : undefined;
    const attribution = resolvedRecipient
      ? resolveAssignmentAttribution({
          actor: resolvedMethod === 'ROUND_ROBIN' ? null : actor,
          assigneeId: resolvedRecipient.id,
          assigneeManagerId: resolvedRecipient.managerId,
          previousAssignedTo: null,
          method: resolvedMethod,
          trigger: 'CREATE',
          byId: dirMap,
        })
      : null;

    const initFollowUpDate = resolvedRecipient && !isDnc ? now : undefined;
    const initFollowUpTime =
      initFollowUpDate
        ? input.preferredContactTiming?.trim() || getDefaultInitialFollowUpTime(initFollowUpDate)
        : undefined;
    const initFollowUpAt =
      initFollowUpDate && initFollowUpTime
        ? zonedDateTimeToUtcDate(initFollowUpDate, initFollowUpTime) || initFollowUpDate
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
      preferredContactMethod: input.preferredContactMethod || 'CALL',
      preferredContactTiming: input.preferredContactTiming?.trim() || undefined,
      status: 'ACTIVE',
      isActive: true,
      isDoNotContact: Boolean(isDnc),
      currentStage: 'FOLLOW_UP',
      assignedTo: resolvedRecipient ? new Types.ObjectId(resolvedRecipient.id) : null,
      isAssignmentLocked: Boolean(resolvedRecipient),
      assignedBy: attribution && !attribution.isSystem ? new Types.ObjectId(actor.id) : null,
      assignedByName: attribution ? (attribution.isSystem ? 'System' : actor.name) : undefined,
      assignedByRole: attribution ? (attribution.isSystem ? 'SYSTEM' : 'MARKETING_MANAGER') : undefined,
      assignmentSource: attribution?.assignmentSource,
      assignmentType: attribution?.assignmentType,
      assignmentMethod: resolvedRecipient ? resolvedMethod : undefined,
      assignedAt: resolvedRecipient ? now : null,
      teamLeaderId: attribution?.teamLeaderId || null,
      managerId: attribution?.managerId || null,
      unassignedReason,
      createdById: new Types.ObjectId(actor.id),
      createdByName: actor.name,
      leadOrigin: 'MANUAL',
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
        reason: resolvedMethod === 'ROUND_ROBIN' ? 'MARKETING_MANAGER_ROUND_ROBIN' : 'MARKETING_MANAGER_MANUAL_CREATE',
        assignedAt: now,
      });

      if (!isDnc) {
        try {
          const task = new FollowUpTask({
            enquiryId: enquiry._id,
            assignedTo: new Types.ObjectId(resolvedRecipient.id),
            purpose:
              input.preferredContactMethod === 'EMAIL'
                ? 'EMAIL'
                : input.preferredContactMethod === 'WHATSAPP'
                  ? 'WHATSAPP'
                  : 'CALL',
            followUpDate: initFollowUpDate || now,
            followUpTime: initFollowUpTime || getDefaultInitialFollowUpTime(now),
            notes: 'Initial pending follow-up task (Marketing Manager lead creation)',
            status: 'PENDING',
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
          type: 'LEAD_ASSIGNED',
          title: 'New Lead Assigned',
          message: `Lead ${formatLeadCode(enquiry)} (${enquiry.name}) has been assigned to you.`,
        })
        .catch(() => undefined);
    }

    return {
      created: true,
      message: resolvedRecipient
        ? `Lead created and assigned to ${resolvedRecipient.name}.`
        : 'Lead created successfully and added to the Manual Unassigned Leads pool.',
      lead: {
        id: toIdStr(enquiry._id) || '',
        leadId: formatLeadCode(enquiry),
        customerName: enquiry.name,
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        leadSource: safeSource,
        assignmentStatus: resolvedRecipient ? 'ASSIGNED' : 'UNASSIGNED',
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
    }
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
      String(query.pool || 'MANUAL').trim().toUpperCase() === 'BULK_UPLOADED'
        ? 'BULK_UPLOADED'
        : 'MANUAL';

    const allowedLimits = new Set([10, 25, 50]);
    const parsedLimit = Number(query.limit || 10);
    const limit = allowedLimits.has(parsedLimit) ? parsedLimit : 10;
    const page = Math.max(1, Number.parseInt(String(query.page || '1'), 10) || 1);

    const poolFilter = buildEligiblePoolMongoFilter(pool);
    const andClauses: Record<string, any>[] = [poolFilter];

    if (query.customerName && query.customerName.trim()) {
      const escaped = query.customerName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      andClauses.push({ name: { $regex: escaped, $options: 'i' } });
    }
    if (query.leadSource && query.leadSource.trim()) {
      const escaped = query.leadSource.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      andClauses.push({ source: { $regex: escaped, $options: 'i' } });
    }
    if (query.startDate && isValidIstDateKey(query.startDate) && query.endDate && isValidIstDateKey(query.endDate)) {
      const bounds = getIstRangeBounds(query.startDate, query.endDate);
      andClauses.push({ createdAt: { $gte: bounds.startUtc, $lt: bounds.endExclusiveUtc } });
    }

    const mongoQuery = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

    let q: any = Enquiry.find(mongoQuery);
    if (typeof q?.select === 'function') {
      q = q.select('_id enquiryId name source importId leadOrigin status isActive isDoNotContact assignedTo createdAt automationMetadata unassignedReason');
    }
    if (typeof q?.sort === 'function') {
      q = q.sort({ createdAt: 1, _id: 1 });
    }
    if (typeof q?.lean === 'function') q = q.lean();

    const [rawDocs, poolCounts] = await Promise.all([
      q,
      this.countEligibleUnassignedPools(),
    ]);

    // Defensive post-filter guarantees mock/legacy safety (never leak automation or unverified origin)
    let eligible = (rawDocs || []).filter((doc: any) =>
      pool === 'BULK_UPLOADED'
        ? isEligibleBulkUnassignedDoc(doc)
        : isEligibleManualUnassignedDoc(doc)
    );

    if (query.leadId && query.leadId.trim()) {
      const qLeadId = query.leadId.trim().toLowerCase();
      eligible = eligible.filter((d: any) => formatLeadCode(d).toLowerCase().includes(qLeadId));
    }

    if (query.customerName && query.customerName.trim()) {
      const qName = query.customerName.trim().toLowerCase();
      eligible = eligible.filter((d: any) => String(d.name || '').toLowerCase().includes(qName));
    }

    if (query.leadSource && query.leadSource.trim()) {
      const qSrc = query.leadSource.trim().toLowerCase();
      eligible = eligible.filter((d: any) => String(d.source || '').toLowerCase().includes(qSrc));
    }

    if (query.startDate && isValidIstDateKey(query.startDate) && query.endDate && isValidIstDateKey(query.endDate)) {
      const bounds = getIstRangeBounds(query.startDate, query.endDate);
      eligible = eligible.filter((d: any) => {
        const dt = d.createdAt ? new Date(d.createdAt) : null;
        return Boolean(dt && !isNaN(dt.getTime()) && dt >= bounds.startUtc && dt < bounds.endExclusiveUtc);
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
        totalAvailable: poolCounts.manualUnassignedLeads + poolCounts.bulkUploadedUnassignedLeads,
      },
      total,
      page: safePage,
      limit,
      totalPages,
      rows: slice.map((d: any) => ({
        id: toIdStr(d._id ?? d.id) || '',
        leadId: formatLeadCode(d),
        customerName: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : 'Customer',
        mobile: MASKED_MOBILE,
        email: MASKED_EMAIL,
        leadSource: typeof d.source === 'string' && d.source.trim() ? d.source.trim() : 'Direct',
        pool,
        createdDate: d.createdAt ? new Date(d.createdAt).toISOString() : null,
        assignmentStatus: 'UNASSIGNED',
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
      throw new MarketingManagerHttpError(400, 'Invalid recipient employee ID.');
    }

    const doc: any = await User.findById(recipientId).select('_id name role isActive managerId').lean();
    if (!doc) {
      throw new MarketingManagerHttpError(404, 'Recipient employee not found.');
    }
    if (doc.isActive === false) {
      throw new MarketingManagerHttpError(400, 'Cannot assign leads to an inactive employee.');
    }
    if (doc.role !== 'MANAGER' && doc.role !== 'TEAM_LEADER' && doc.role !== 'SALES') {
      throw new MarketingManagerHttpError(
        403,
        'Leads can only be assigned to active Managers, Team Leaders, or Sales Agents.'
      );
    }

    return {
      id: toIdStr(doc._id ?? doc.id) || recipientId,
      name: doc.name || 'Employee',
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
    recipient: { id: string; name: string; role: SalesHierarchyRole; managerId: string | null };
    dirMap: Map<string, DirectoryUserNode>;
    method: 'MANUAL' | 'BULK_ASSIGN';
    idempotencyKey?: string;
    pool?: MmLeadPool;
  }): Promise<'ASSIGNED' | 'SKIPPED' | 'DENIED'> {
    const { actor, leadId, recipient, dirMap, method, idempotencyKey, pool } = params;
    if (!Types.ObjectId.isValid(leadId)) return 'DENIED';

    // Pre-check origin and unassigned status so we return clear DENIED for automation/assigned
    const existing: any = await Enquiry.findById(leadId)
      .select('_id name assignedTo status isActive isDoNotContact leadOrigin importId automationMetadata source unassignedReason')
      .lean();
    if (!existing) return 'SKIPPED';
    if (existing.assignedTo) return 'DENIED';
    if (isAutomationEnquiryDoc(existing)) return 'DENIED';
    if (existing.leadOrigin !== 'MANUAL') return 'DENIED';
    if (existing.status !== 'ACTIVE' || existing.isActive === false || existing.isDoNotContact === true) {
      return 'DENIED';
    }
    const isBulk = typeof existing.importId === 'string' && existing.importId.trim().length > 0;
    if (pool === 'MANUAL' && isBulk) return 'DENIED';
    if (pool === 'BULK_UPLOADED' && !isBulk) return 'DENIED';

    const resolvedPool: MmLeadPool = isBulk ? 'BULK_UPLOADED' : 'MANUAL';
    const poolFilter = buildEligiblePoolMongoFilter(resolvedPool);
    const now = new Date();
    const attribution = resolveAssignmentAttribution({
      actor,
      assigneeId: recipient.id,
      assigneeManagerId: recipient.managerId,
      previousAssignedTo: null,
      method,
      trigger: method === 'BULK_ASSIGN' ? 'BULK_ASSIGN' : 'ASSIGN',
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
            assignedByRole: 'MARKETING_MANAGER',
            assignmentSource: attribution.assignmentSource,
            assignmentType: attribution.assignmentType,
            assignmentMethod: method,
            assignedAt: now,
            teamLeaderId: attribution.teamLeaderId,
            managerId: attribution.managerId,
            unassignedReason: null,
          },
        },
        opts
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
        reason: 'MARKETING_MANAGER_DISTRIBUTION',
        assignedAt: now,
        idempotencyKey: idempotencyKey ? `${idempotencyKey}:${leadId}` : undefined,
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
          purpose: 'CALL',
          followUpDate: initDate,
          followUpTime: initTime,
          notes: 'Initial pending follow-up task (Marketing Manager assignment)',
          status: 'PENDING',
          isInitialTask: true,
        });
        await task.save(sessionOpt);
        await Enquiry.updateOne(
          { _id: updated._id, nextFollowUpAt: { $exists: false } },
          { $set: { nextFollowUpDate: initDate, nextFollowUpTime: initTime, nextFollowUpAt: initAt } },
          sessionOpt
        ).catch(() => undefined);
      } catch {
        // Ignore duplicate initial task races
      }

      try {
        const act = new EnquiryActivity({
          enquiryId: updated._id,
          performedBy: new Types.ObjectId(actor.id),
          performedByName: actor.name,
          actorRole: 'MARKETING_MANAGER',
          isSystem: false,
          managerId: attribution.managerId,
          type: 'ASSIGNMENT_CHANGED',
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

    if (!claimed) return 'SKIPPED';

    // Best-effort notification without any raw contact PII
    await notificationService
      .createNotification({
        recipient: recipient.id,
        type: 'LEAD_ASSIGNED',
        title: 'New Lead Assigned',
        message: `Lead ${formatLeadCode(existing)} (${existing.name}) has been assigned to you by ${actor.name}.`,
      })
      .catch(() => undefined);

    return 'ASSIGNED';
  }

  /**
   * POST /api/v1/marketing-manager/assignments/single
   */
  async assignSingleLead(
    actor: AuthUser,
    input: { leadId: string; recipientId: string; idempotencyKey?: string }
  ): Promise<{ assigned: boolean; message: string; leadId: string }> {
    assertMarketingManager(actor);
    pruneIdempotencyCache();
    if (input.idempotencyKey && completedIdempotencyResults.has(`${actor.id}:single:${input.idempotencyKey}`)) {
      return completedIdempotencyResults.get(`${actor.id}:single:${input.idempotencyKey}`)!.result;
    }

    const recipient = await this.validateAssignmentRecipient(input.recipientId);
    const dirMap = await loadEmployeeDirectoryMap();
    const outcome = await this.claimSingleLeadAtomically({
      actor,
      leadId: input.leadId,
      recipient,
      dirMap,
      method: 'MANUAL',
      idempotencyKey: input.idempotencyKey,
    });

    if (outcome === 'DENIED') {
      throw new MarketingManagerHttpError(
        403,
        'Lead is not eligible for assignment. Assigned, automation, closed, or legacy unverified leads cannot be assigned or reassigned.'
      );
    }
    if (outcome === 'SKIPPED') {
      throw new MarketingManagerHttpError(
        409,
        'Lead is no longer available (already assigned by another user).'
      );
    }

    const result = {
      assigned: true,
      leadId: input.leadId,
      message: `Lead assigned successfully to ${recipient.name}.`,
    };
    if (input.idempotencyKey) {
      completedIdempotencyResults.set(`${actor.id}:single:${input.idempotencyKey}`, {
        expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
        result,
      });
    }
    return result;
  }

  /**
   * POST /api/v1/marketing-manager/assignments/selected
   */
  async assignSelectedLeads(
    actor: AuthUser,
    input: { leadIds: string[]; recipientId: string; pool?: MmLeadPool; idempotencyKey?: string }
  ): Promise<{
    requestedCount: number;
    assignedCount: number;
    skippedCount: number;
    failedCount: number;
    recipientName: string;
  }> {
    assertMarketingManager(actor);
    pruneIdempotencyCache();
    const cacheKey = input.idempotencyKey ? `${actor.id}:selected:${input.idempotencyKey}` : null;
    if (cacheKey && completedIdempotencyResults.has(cacheKey)) {
      return completedIdempotencyResults.get(cacheKey)!.result;
    }

    if (!Array.isArray(input.leadIds) || input.leadIds.length === 0) {
      throw new MarketingManagerHttpError(400, 'Please select at least one lead.');
    }

    const uniqueIds = Array.from(new Set(input.leadIds.map((id) => String(id).trim()).filter(Boolean)));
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
          method: 'BULK_ASSIGN',
          idempotencyKey: input.idempotencyKey,
          pool: input.pool,
        });
        if (res === 'ASSIGNED') assignedCount += 1;
        else if (res === 'SKIPPED') skippedCount += 1;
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
    }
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
    const cacheKey = input.idempotencyKey ? `${actor.id}:qty:${input.idempotencyKey}` : null;
    if (cacheKey && completedIdempotencyResults.has(cacheKey)) {
      return completedIdempotencyResults.get(cacheKey)!.result;
    }

    const pool: MmLeadPool = input.pool === 'BULK_UPLOADED' ? 'BULK_UPLOADED' : 'MANUAL';
    if (!Array.isArray(input.allocations) || input.allocations.length === 0) {
      throw new MarketingManagerHttpError(400, 'At least one employee allocation row is required.');
    }

    const seenRecipients = new Set<string>();
    const validatedAllocs: Array<{
      recipient: { id: string; name: string; role: SalesHierarchyRole; managerId: string | null };
      quantity: number;
    }> = [];
    let totalRequested = 0;

    for (const row of input.allocations) {
      const rId = String(row?.recipientId || '').trim();
      const qty = Number(row?.quantity);
      if (!rId) {
        throw new MarketingManagerHttpError(400, 'Every allocation row must specify an employee.');
      }
      if (seenRecipients.has(rId)) {
        throw new MarketingManagerHttpError(400, 'Duplicate recipient rows are not allowed.');
      }
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new MarketingManagerHttpError(400, 'Quantities must be positive whole numbers.');
      }
      seenRecipients.add(rId);
      const recipient = await this.validateAssignmentRecipient(rId);
      validatedAllocs.push({ recipient, quantity: qty });
      totalRequested += qty;
    }

    // Never trust frontend availability — fetch real FIFO eligible pool now
    const poolFilter = buildEligiblePoolMongoFilter(pool);
    let q: any = Enquiry.find(poolFilter);
    if (typeof q?.select === 'function') {
      q = q.select('_id createdAt leadOrigin importId status isActive isDoNotContact assignedTo automationMetadata source unassignedReason');
    }
    if (typeof q?.sort === 'function') {
      q = q.sort({ createdAt: 1, _id: 1 });
    }
    if (typeof q?.lean === 'function') q = q.lean();

    const rawCandidates = (await q) || [];
    const eligibleDocs = rawCandidates
      .filter((d: any) =>
        pool === 'BULK_UPLOADED'
          ? isEligibleBulkUnassignedDoc(d)
          : isEligibleManualUnassignedDoc(d)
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
        `Requested quantity (${totalRequested}) exceeds available eligible ${pool === 'BULK_UPLOADED' ? 'Bulk Uploaded' : 'Manual'} leads (${eligibleDocs.length}).`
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
        const leadId = toIdStr(candidate._id ?? candidate.id) || '';
        const res = await this.claimSingleLeadAtomically({
          actor,
          leadId,
          recipient: alloc.recipient,
          dirMap,
          method: 'BULK_ASSIGN',
          idempotencyKey: input.idempotencyKey,
          pool,
        });
        if (res === 'ASSIGNED') {
          assigned += 1;
          totalAssigned += 1;
        } else if (res === 'SKIPPED') {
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
      pool === 'BULK_UPLOADED' ? poolsAfter.bulkUploadedUnassignedLeads : poolsAfter.manualUnassignedLeads;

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
