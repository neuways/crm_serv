import { Types } from 'mongoose';
import * as xlsx from 'xlsx';
import { Enquiry } from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { AuthUser } from '../types/auth.types.js';
import { UserRole } from '../models/user.model.js';
import {
  DirectoryUserNode,
  HierarchyScopeResolution,
  resolveCallerHierarchyScope,
  resolveSupervisorChainForUser,
} from './hierarchy-auth.service.js';
import {
  formatBudgetRange,
  isUnconfirmedAutomationEnquiryDoc,
} from './enquiry.service.js';
import {
  MASKED_EMAIL,
  MASKED_MOBILE,
  sanitizeContactText,
} from './marketing-manager.service.js';
import {
  ACTIVE_FOLLOW_UP_TASK_STATUSES,
  buildStageTaskStateMap,
  isMilestoneCancelled,
  isMilestoneCompleted,
  isTaskSupersededByCancellation,
  isTaskSupersededByCompletion,
  isTerminalOrRejectedLead,
  resolveCurrentOperationalStage,
} from '../utils/currentStageResolver.js';
import {
  FollowUpBucket,
  classifyFollowUpBucket,
  extractScheduleDateKey,
  formatOverdueDurationLabel,
  getBusinessTimezone,
  getZonedDateTimeParts,
  parseTimeToMinutes,
  shiftCalendarDateKey,
  zonedDateTimeToUtcDate,
} from '../utils/followUpSchedule.js';
import {
  NewLeadEligibilityError,
  findHistoricallyProcessedEnquiryIds,
  isEnquiryDocEligibleForNewLeads,
  isQualifyingFollowUpActivityForNewLeads,
} from '../utils/newLeadEligibility.js';
import {
  IST_TIMEZONE,
  getIstRangeBounds,
  isValidIstDateKey,
} from '../utils/istDate.js';
import {
  formatIstFilenameDate,
  readZipEntries,
  readZipEntryXml,
  replaceZipEntryXml,
  sanitizeExcelText,
  setNumberCell,
  setTextCell,
  writeZipEntries,
} from '../utils/styledExcelBuilder.js';

export type CalendarScope = 'team' | 'my';
export type CalendarStageMode = 'current' | 'historical';
export type CalendarStatusFilter =
  | 'ALL_RECORDS'
  | 'OUTSTANDING'
  | 'NEW_LEAD'
  | 'PENDING'
  | 'TODAY'
  | 'FUTURE'
  | 'COMPLETED';

export type CalendarStageCode =
  | 'NEW_LEAD'
  | 'CONNECTED'
  | 'DETAILS_SHARED'
  | 'MEETING_PLAN'
  | 'MEETING_DONE'
  | 'SITE_VISIT_PLAN'
  | 'SITE_VISIT_COMPLETED'
  | 'NEGOTIATION'
  | 'DEAL_DONE'
  | 'REJECTED';

export type CalendarRejectionReasonKey =
  | 'NOT_INTERESTED'
  | 'JUNK'
  | 'DEAL_LOST'
  | 'BOOKED_OTHER'
  | 'BOOKED_BY_SOMEONE'
  | 'REJECTED';

export const CALENDAR_STAGE_DEFINITIONS: ReadonlyArray<{
  stageCode: CalendarStageCode;
  label: string;
  shortLabel: string;
  order: number;
}> = [
  { stageCode: 'NEW_LEAD', label: 'New Lead', shortLabel: 'New Lead', order: 1 },
  { stageCode: 'CONNECTED', label: 'Connected & Discussed', shortLabel: 'Connected', order: 2 },
  { stageCode: 'DETAILS_SHARED', label: 'Details Shared', shortLabel: 'Details Shared', order: 3 },
  { stageCode: 'MEETING_PLAN', label: 'Meeting Planned', shortLabel: 'Meeting Plan', order: 4 },
  { stageCode: 'MEETING_DONE', label: 'Meeting Done', shortLabel: 'Meeting Done', order: 5 },
  { stageCode: 'SITE_VISIT_PLAN', label: 'Site Visit Planned', shortLabel: 'Visit Planned', order: 6 },
  { stageCode: 'SITE_VISIT_COMPLETED', label: 'Site Visit Done', shortLabel: 'Visit Done', order: 7 },
  { stageCode: 'NEGOTIATION', label: 'Negotiation', shortLabel: 'Negotiation', order: 8 },
  { stageCode: 'DEAL_DONE', label: 'Deal Done', shortLabel: 'Deal Done', order: 9 },
  { stageCode: 'REJECTED', label: 'Rejected', shortLabel: 'Rejected', order: 10 },
];

export const CALENDAR_REJECTION_REASON_DEFINITIONS: ReadonlyArray<{
  code: CalendarRejectionReasonKey;
  label: string;
}> = [
  { code: 'NOT_INTERESTED', label: 'Not Interested' },
  { code: 'JUNK', label: 'Junk' },
  { code: 'DEAL_LOST', label: 'Deal Lost' },
  { code: 'BOOKED_OTHER', label: 'Booked Other' },
  { code: 'BOOKED_BY_SOMEONE', label: 'Booked by Someone' },
  { code: 'REJECTED', label: 'Legacy Rejected' },
];

const STAGE_LABEL_BY_CODE = new Map<string, string>(
  CALENDAR_STAGE_DEFINITIONS.map((d) => [d.stageCode, d.label]),
);
const STAGE_ORDER_BY_CODE = new Map<string, number>(
  CALENDAR_STAGE_DEFINITIONS.map((d) => [d.stageCode, d.order]),
);

const STAGE_ALIAS_TO_CODE: Record<string, CalendarStageCode> = {
  NEW_LEAD: 'NEW_LEAD',
  NEW: 'NEW_LEAD',
  CONNECTED: 'CONNECTED',
  DETAILS_SHARED: 'DETAILS_SHARED',
  MEETING_PLAN: 'MEETING_PLAN',
  MEETING_SCHEDULED: 'MEETING_PLAN',
  MEETING_PLANNED: 'MEETING_PLAN',
  MEETING_DONE: 'MEETING_DONE',
  SITE_VISIT_PLAN: 'SITE_VISIT_PLAN',
  SITE_VISIT_PLANNED: 'SITE_VISIT_PLAN',
  SITE_VISIT_COMPLETED: 'SITE_VISIT_COMPLETED',
  SITE_VISIT_DONE: 'SITE_VISIT_COMPLETED',
  NEGOTIATION: 'NEGOTIATION',
  DEAL_DONE: 'DEAL_DONE',
  REJECTED: 'REJECTED',
};

const REJECTION_REASON_SET = new Set<string>(
  CALENDAR_REJECTION_REASON_DEFINITIONS.map((r) => r.code),
);

export class CalendarHttpError extends Error {
  statusCode: number;
  code?: string;
  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.name = 'CalendarHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface CalendarPermissions {
  role: UserRole;
  defaultScope: CalendarScope;
  allowedScopes: CalendarScope[];
  canUseTeamScope: boolean;
  canUseMyScope: boolean;
  canFilterManagers: boolean;
  canFilterTeamLeaders: boolean;
  canFilterSalesAgents: boolean;
  canViewLeadDetails: boolean;
  canEditFollowUp: boolean;
  isContactMasked: boolean;
}

export interface CalendarCounts {
  totalOutstanding: number;
  pending: number;
  today: number;
  future: number;
}

export interface CalendarSummaryTotals extends CalendarCounts {
  newLeads: number;
  completed: number;
  totalUniqueLeads: number;
  totalActivities: number;
  unresolvedCount: number;
}

export interface CalendarStageSummaryItem {
  stageCode: CalendarStageCode;
  label: string;
  shortLabel: string;
  count: number;
}

export interface CalendarRejectionReasonSummaryItem {
  code: CalendarRejectionReasonKey;
  label: string;
  count: number;
}

export interface CalendarDayBucket extends CalendarCounts {
  dateKey: string;
  newLeads: number;
  completed: number;
  uniqueLeads: number;
  activities: number;
  stages: Record<string, number>;
  sortedStages: Array<{ stageCode: string; label: string; count: number }>;
}

export interface CalendarFilterOption {
  id: string;
  name: string;
  role: UserRole;
  managerId: string | null;
  teamLeaderId: string | null;
  isActive: boolean;
}

export interface CalendarLeadRecord {
  enquiryId: string;
  leadId: string;
  taskId: string | null;
  customerName: string;
  mobile: string;
  email: string;
  projectName: string;
  budget: string;
  budgetMin: number | null;
  budgetMax: number | null;
  isNewLead: boolean;
  createdAtDate: string | null;
  createdAtTime: string | null;
  scheduledDate: string;
  scheduledTime: string;
  actualActivityTime: string | null;
  isAnytime: boolean;
  timeSortMinutes: number;
  timeGroupKey: string;
  followUpStatus: FollowUpBucket | 'NEW_LEAD' | 'COMPLETED' | 'HISTORICAL';
  overdueLabel: string | null;
  currentStageKey: string;
  currentStageCode: string;
  currentStageLabel: string;
  historicalStageCode: string | null;
  historicalStageLabel: string | null;
  rejectionReasonCode: string | null;
  latestInteractionCode: string | null;
  latestInteractionLabel: string;
  assignedToId: string;
  assignedToName: string;
  assignedToRole: UserRole | null;
  teamLeaderId: string | null;
  teamLeaderName: string;
  managerId: string | null;
  managerName: string;
  latestRemark: string;
  hasMeeting: boolean;
  meetingDate: string | null;
  meetingTime: string | null;
  hasSiteVisit: boolean;
  siteVisitDate: string | null;
  siteVisitTime: string | null;
  taskPurpose: string | null;
  taskStatus: string | null;
  source: string;
  canViewLeadDetails: boolean;
  canEditFollowUp: boolean;
}

export interface CalendarCompletedRecord {
  taskId: string;
  enquiryId: string;
  customerName: string;
  mobile: string;
  email: string;
  projectName: string;
  purpose: string;
  outcome: string;
  outcomeLabel: string;
  completedDate: string;
  completedTime: string;
  scheduledDate: string | null;
  scheduledTime: string | null;
  performedById: string | null;
  performedByName: string;
  assignedToId: string;
  assignedToName: string;
  teamLeaderName: string;
  managerName: string;
  currentStageLabel: string;
  notes: string;
  canViewLeadDetails: boolean;
}

export interface CalendarTimeGroup {
  timeKey: string;
  label: string;
  isAnytime: boolean;
  sortMinutes: number;
  counts: CalendarCounts;
  leads: CalendarLeadRecord[];
}

export interface CalendarEmployeeBreakdownNode {
  employeeId: string;
  employeeName: string;
  role: UserRole;
  managerId: string | null;
  teamLeaderId: string | null;
  isDirectAgent: boolean;
  isActive: boolean;
  personalCounts: CalendarSummaryTotals;
  teamCounts: CalendarSummaryTotals;
  uniqueEnquiryIdsCount: number;
  hasChildren: boolean;
  children: CalendarEmployeeBreakdownNode[];
}

export interface CalendarStageBreakdownRow {
  stageCode: CalendarStageCode;
  label: string;
  count: number;
  employees: Array<{
    employeeId: string;
    employeeName: string;
    role: UserRole;
    count: number;
  }>;
  rejectionReasons?: CalendarRejectionReasonSummaryItem[];
}

export interface CalendarQueryInput {
  scope?: string;
  stageMode?: string;
  startDate?: string;
  endDate?: string;
  selectedDate?: string;
  managerId?: string;
  teamLeaderId?: string;
  employeeId?: string;
  currentStage?: string;
  rejectionReason?: string;
  status?: string;
  search?: string;
  page?: number;
  limit?: number;
  referenceNow?: Date;
}

const QUERY_CHUNK_SIZE = 1000;
const MAX_RANGE_DAYS = 120;

const LATEST_INTERACTION_LABELS: Record<string, string> = {
  CONNECTED: 'Connected & Discussed',
  DETAILS_SHARED: 'Details Shared',
  NO_ANSWER: 'No Answer',
  SWITCHED_OFF: 'Switched Off',
  CALL_BACK_REQUESTED: 'Callback Requested',
  MEETING_SCHEDULED: 'Meeting Planned',
  MEETING_DONE: 'Meeting Done',
  SITE_VISIT_PLANNED: 'Site Visit Planned',
  SITE_VISIT_COMPLETED: 'Site Visit Done',
  NEGOTIATION: 'Negotiation',
  DEAL_DONE: 'Deal Done',
  NOT_INTERESTED: 'Not Interested',
  JUNK: 'Junk',
  DEAL_LOST: 'Deal Lost',
  BOOKED_OUTER_SIDE: 'Booked Outside',
  OTHER: 'Other',
};

const toIdStr = (raw: unknown): string | null => {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const t = raw.trim();
    return t || null;
  }
  if (raw instanceof Types.ObjectId) return raw.toString();
  const obj = raw as { _id?: unknown; id?: unknown; toString?: () => string };
  if (obj._id) return toIdStr(obj._id);
  if (obj.id) return toIdStr(obj.id);
  if (typeof obj.toString === 'function') {
    const s = obj.toString();
    return s && s !== '[object Object]' ? s : null;
  }
  return null;
};

export function createEmptyCalendarCounts(): CalendarCounts {
  return { totalOutstanding: 0, pending: 0, today: 0, future: 0 };
}

export function createEmptySummaryTotals(): CalendarSummaryTotals {
  return {
    totalOutstanding: 0,
    newLeads: 0,
    pending: 0,
    today: 0,
    future: 0,
    completed: 0,
    totalUniqueLeads: 0,
    totalActivities: 0,
    unresolvedCount: 0,
  };
}

function addOutstandingToCounts(counts: CalendarCounts, record: CalendarLeadRecord): void {
  if (record.isNewLead) return;
  if (record.followUpStatus !== 'PENDING' && record.followUpStatus !== 'TODAY' && record.followUpStatus !== 'FUTURE') {
    return;
  }
  counts.totalOutstanding += 1;
  if (record.followUpStatus === 'PENDING') counts.pending += 1;
  else if (record.followUpStatus === 'TODAY') counts.today += 1;
  else if (record.followUpStatus === 'FUTURE') counts.future += 1;
}

function formatMinutesTo12Hour(minuteOfDay: number): string {
  const clamped = Math.max(0, Math.min(1439, minuteOfDay));
  const h24 = Math.floor(clamped / 60);
  const min = clamped % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, '0')}:${String(min).padStart(2, '0')} ${period}`;
}

export function resolveCalendarPermissionsForRole(role: UserRole): CalendarPermissions {
  if (role === 'ADMIN') {
    return {
      role,
      defaultScope: 'team',
      allowedScopes: ['team', 'my'],
      canUseTeamScope: true,
      canUseMyScope: true,
      canFilterManagers: true,
      canFilterTeamLeaders: true,
      canFilterSalesAgents: true,
      canViewLeadDetails: true,
      canEditFollowUp: true,
      isContactMasked: false,
    };
  }
  if (role === 'MANAGER') {
    return {
      role,
      defaultScope: 'team',
      allowedScopes: ['team', 'my'],
      canUseTeamScope: true,
      canUseMyScope: true,
      canFilterManagers: false,
      canFilterTeamLeaders: true,
      canFilterSalesAgents: true,
      canViewLeadDetails: true,
      canEditFollowUp: true,
      isContactMasked: false,
    };
  }
  if (role === 'TEAM_LEADER') {
    return {
      role,
      defaultScope: 'team',
      allowedScopes: ['team', 'my'],
      canUseTeamScope: true,
      canUseMyScope: true,
      canFilterManagers: false,
      canFilterTeamLeaders: false,
      canFilterSalesAgents: true,
      canViewLeadDetails: true,
      canEditFollowUp: true,
      isContactMasked: false,
    };
  }
  if (role === 'MARKETING_MANAGER') {
    return {
      role,
      defaultScope: 'team',
      allowedScopes: ['team'],
      canUseTeamScope: true,
      canUseMyScope: false,
      canFilterManagers: true,
      canFilterTeamLeaders: true,
      canFilterSalesAgents: true,
      canViewLeadDetails: false,
      canEditFollowUp: false,
      isContactMasked: true,
    };
  }
  return {
    role: 'SALES',
    defaultScope: 'my',
    allowedScopes: ['my'],
    canUseTeamScope: false,
    canUseMyScope: true,
    canFilterManagers: false,
    canFilterTeamLeaders: false,
    canFilterSalesAgents: false,
    canViewLeadDetails: true,
    canEditFollowUp: true,
    isContactMasked: false,
  };
}

function normalizeScope(raw: string | undefined, perms: CalendarPermissions): CalendarScope {
  if (!raw || !raw.trim()) return perms.defaultScope;
  const lower = raw.trim().toLowerCase();
  if (lower !== 'team' && lower !== 'my') {
    throw new CalendarHttpError(400, `Invalid calendar scope "${raw}". Allowed values: team, my.`, 'INVALID_SCOPE');
  }
  if (!perms.allowedScopes.includes(lower)) {
    throw new CalendarHttpError(
      403,
      lower === 'team'
        ? 'Access denied: You do not have permission to view team calendar data.'
        : 'Access denied: Personal calendar ownership scope is not enabled for your role.',
      'SCOPE_FORBIDDEN',
    );
  }
  return lower;
}

function normalizeStageMode(raw?: string): CalendarStageMode {
  if (!raw || !raw.trim()) return 'current';
  const lower = raw.trim().toLowerCase();
  if (lower === 'current' || lower === 'historical') return lower;
  throw new CalendarHttpError(400, `Invalid stageMode "${raw}". Allowed values: current, historical.`, 'INVALID_STAGE_MODE');
}

function normalizeStatusFilter(raw?: string): CalendarStatusFilter {
  if (!raw || !raw.trim()) return 'ALL_RECORDS';
  const upper = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (upper === 'ALL_RECORDS' || upper === 'ALL') return 'ALL_RECORDS';
  if (upper === 'OUTSTANDING' || upper === 'ALL_OUTSTANDING') return 'OUTSTANDING';
  if (upper === 'NEW_LEAD' || upper === 'NEW_LEADS' || upper === 'NEW') return 'NEW_LEAD';
  if (upper === 'PENDING' || upper === 'OVERDUE') return 'PENDING';
  if (upper === 'TODAY' || upper === 'TODAYS') return 'TODAY';
  if (upper === 'FUTURE' || upper === 'UPCOMING') return 'FUTURE';
  if (upper === 'COMPLETED' || upper === 'HISTORY' || upper === 'COMPLETED_HISTORY') return 'COMPLETED';
  throw new CalendarHttpError(400, `Invalid follow-up status filter "${raw}".`, 'INVALID_STATUS');
}

function normalizeStageFilter(raw?: string): CalendarStageCode | null {
  if (!raw || !raw.trim()) return null;
  const upper = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (upper === 'ALL') return null;
  const mapped = STAGE_ALIAS_TO_CODE[upper];
  if (!mapped) {
    throw new CalendarHttpError(400, `Invalid currentStage filter "${raw}".`, 'INVALID_STAGE');
  }
  return mapped;
}

function normalizeRejectionReasonFilter(raw?: string): CalendarRejectionReasonKey | null {
  if (!raw || !raw.trim()) return null;
  const upper = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (upper === 'ALL') return null;
  if (!REJECTION_REASON_SET.has(upper)) {
    throw new CalendarHttpError(400, `Invalid rejectionReason filter "${raw}".`, 'INVALID_REJECTION_REASON');
  }
  return upper as CalendarRejectionReasonKey;
}

function parseValidatedDateRange(input: CalendarQueryInput, timeZone: string) {
  const now =
    input.referenceNow instanceof Date && !isNaN(input.referenceNow.getTime())
      ? input.referenceNow
      : new Date();
  const nowParts = getZonedDateTimeParts(now, timeZone);
  const todayKey = nowParts.dateKey;

  let startDateKey = '';
  let endDateKey = '';

  if (input.selectedDate && input.selectedDate.trim()) {
    const sel = input.selectedDate.trim();
    if (!isValidIstDateKey(sel)) {
      throw new CalendarHttpError(400, `Invalid selectedDate "${sel}". Expected YYYY-MM-DD.`, 'INVALID_DATE');
    }
    startDateKey = sel;
    endDateKey = sel;
  } else {
    startDateKey = input.startDate?.trim() || '';
    endDateKey = input.endDate?.trim() || '';

    if (!startDateKey && !endDateKey) {
      const lastDay = new Date(Date.UTC(nowParts.year, nowParts.month, 0)).getUTCDate();
      startDateKey = `${nowParts.year}-${String(nowParts.month).padStart(2, '0')}-01`;
      endDateKey = `${nowParts.year}-${String(nowParts.month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    } else {
      if (!isValidIstDateKey(startDateKey) || !isValidIstDateKey(endDateKey)) {
        throw new CalendarHttpError(400, 'Invalid date range. Both startDate and endDate must be valid YYYY-MM-DD dates.', 'INVALID_DATE_RANGE');
      }
      if (startDateKey > endDateKey) {
        throw new CalendarHttpError(400, 'startDate cannot be after endDate.', 'INVALID_DATE_RANGE');
      }
      const maxEnd = shiftCalendarDateKey(startDateKey, MAX_RANGE_DAYS);
      if (endDateKey > maxEnd) {
        throw new CalendarHttpError(400, `Date range cannot exceed ${MAX_RANGE_DAYS} days.`, 'RANGE_TOO_LARGE');
      }
    }
  }

  const { startUtc, endExclusiveUtc } = getIstRangeBounds(startDateKey, endDateKey);
  return { startDateKey, endDateKey, todayKey, now, nowParts, startUtc, endExclusiveUtc };
}

function validateObjectIdParam(raw: string | undefined, label: string): string | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.toUpperCase() === 'ALL') return null;
  if (!Types.ObjectId.isValid(trimmed)) {
    throw new CalendarHttpError(400, `Invalid ${label} ID format.`, 'INVALID_FILTER_ID');
  }
  return trimmed;
}

interface AuthorizedCalendarScope {
  perms: CalendarPermissions;
  scope: CalendarScope;
  callerId: string;
  baseTeamOwnerIds: string[];
  effectiveOwnerIds: string[];
  hierarchyScope: HierarchyScopeResolution;
  filterOptions: {
    managers: CalendarFilterOption[];
    teamLeaders: CalendarFilterOption[];
    salesAgents: CalendarFilterOption[];
    currentStages: Array<{ key: string; code: string; label: string }>;
  };
}

function buildFilterOption(
  u: DirectoryUserNode,
  byId: Map<string, DirectoryUserNode>,
): CalendarFilterOption {
  const chain = resolveSupervisorChainForUser(u.id, byId);
  return {
    id: u.id,
    name: u.name,
    role: u.role,
    managerId: chain.manager && chain.manager.id !== u.id ? chain.manager.id : u.managerId,
    teamLeaderId: chain.teamLeader && chain.teamLeader.id !== u.id ? chain.teamLeader.id : null,
    isActive: u.isActive,
  };
}

async function resolveAuthorizedCalendarScope(
  caller: AuthUser,
  input: CalendarQueryInput,
): Promise<AuthorizedCalendarScope> {
  const perms = resolveCalendarPermissionsForRole(caller.role);
  const scope = normalizeScope(input.scope, perms);
  const hierarchyScope = await resolveCallerHierarchyScope(caller, {
    includeInactiveForAdmin: true,
  });
  const byId = hierarchyScope.byId;
  const callerId = hierarchyScope.callerId;

  const managerFilterId = validateObjectIdParam(input.managerId, 'managerId');
  const tlFilterId = validateObjectIdParam(input.teamLeaderId, 'teamLeaderId');
  const employeeFilterId = validateObjectIdParam(input.employeeId, 'employeeId');

  if (scope === 'my') {
    if (managerFilterId || tlFilterId) {
      throw new CalendarHttpError(403, 'Hierarchy filters are not permitted in personal (My) calendar scope.', 'FILTER_FORBIDDEN');
    }
    if (employeeFilterId && employeeFilterId !== callerId) {
      throw new CalendarHttpError(403, 'Access denied: You can only view your own records in personal (My) scope.', 'FILTER_FORBIDDEN');
    }
    return {
      perms,
      scope,
      callerId,
      baseTeamOwnerIds: callerId ? [callerId] : [],
      effectiveOwnerIds: callerId ? [callerId] : [],
      hierarchyScope,
      filterOptions: {
        managers: [],
        teamLeaders: [],
        salesAgents: [],
        currentStages: CALENDAR_STAGE_DEFINITIONS.map((d) => ({
          key: d.stageCode,
          code: d.stageCode,
          label: d.label,
        })),
      },
    };
  }

  let baseTeamOwnerIds: string[] = [];
  let allowedManagers: DirectoryUserNode[] = [];
  let allowedTeamLeaders: DirectoryUserNode[] = [];
  let allowedSalesAgents: DirectoryUserNode[] = [];

  if (caller.role === 'ADMIN') {
    const orgUsers = Array.from(byId.values()).filter((u) =>
      ['ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES', 'MARKETING_MANAGER'].includes(u.role),
    );
    const idSet = new Set<string>(orgUsers.map((u) => u.id));
    if (callerId && Types.ObjectId.isValid(callerId)) idSet.add(callerId);
    baseTeamOwnerIds = Array.from(idSet);
    allowedManagers = orgUsers.filter((u) => u.role === 'MANAGER').sort((a, b) => a.name.localeCompare(b.name));
    allowedTeamLeaders = orgUsers.filter((u) => u.role === 'TEAM_LEADER').sort((a, b) => a.name.localeCompare(b.name));
    allowedSalesAgents = orgUsers.filter((u) => u.role === 'SALES').sort((a, b) => a.name.localeCompare(b.name));
  } else if (caller.role === 'MARKETING_MANAGER') {
    const salesOrgUsers = Array.from(byId.values()).filter(
      (u) => ['MANAGER', 'TEAM_LEADER', 'SALES'].includes(u.role) && u.isActive && u.isTeamActive !== false,
    );
    baseTeamOwnerIds = salesOrgUsers.map((u) => u.id);
    allowedManagers = salesOrgUsers.filter((u) => u.role === 'MANAGER').sort((a, b) => a.name.localeCompare(b.name));
    allowedTeamLeaders = salesOrgUsers.filter((u) => u.role === 'TEAM_LEADER').sort((a, b) => a.name.localeCompare(b.name));
    allowedSalesAgents = salesOrgUsers.filter((u) => u.role === 'SALES').sort((a, b) => a.name.localeCompare(b.name));
  } else if (caller.role === 'MANAGER') {
    const subIds = hierarchyScope.subordinateIds.filter((id) => id !== callerId);
    baseTeamOwnerIds = Array.from(new Set(subIds));
    const subUsers = baseTeamOwnerIds
      .map((id) => byId.get(id))
      .filter((u): u is DirectoryUserNode => Boolean(u));
    allowedTeamLeaders = subUsers.filter((u) => u.role === 'TEAM_LEADER').sort((a, b) => a.name.localeCompare(b.name));
    allowedSalesAgents = subUsers.filter((u) => u.role === 'SALES').sort((a, b) => a.name.localeCompare(b.name));
  } else if (caller.role === 'TEAM_LEADER') {
    const directIds = hierarchyScope.directSalesIds.filter((id) => id !== callerId);
    baseTeamOwnerIds = Array.from(new Set(directIds));
    const subUsers = baseTeamOwnerIds
      .map((id) => byId.get(id))
      .filter((u): u is DirectoryUserNode => Boolean(u));
    allowedSalesAgents = subUsers.filter((u) => u.role === 'SALES').sort((a, b) => a.name.localeCompare(b.name));
  }

  const baseOwnerSet = new Set(baseTeamOwnerIds);
  const allowedManagerSet = new Set(allowedManagers.map((u) => u.id));
  const allowedTlSet = new Set(allowedTeamLeaders.map((u) => u.id));

  if (managerFilterId && (!perms.canFilterManagers || !allowedManagerSet.has(managerFilterId))) {
    throw new CalendarHttpError(403, 'Access denied: Requested manager filter is outside your authorized hierarchy.', 'FILTER_FORBIDDEN');
  }
  if (tlFilterId && (!perms.canFilterTeamLeaders || !allowedTlSet.has(tlFilterId))) {
    throw new CalendarHttpError(403, 'Access denied: Requested team leader filter is outside your authorized hierarchy.', 'FILTER_FORBIDDEN');
  }
  if (employeeFilterId && !baseOwnerSet.has(employeeFilterId)) {
    throw new CalendarHttpError(403, 'Access denied: Requested employee is outside your authorized reporting hierarchy.', 'FILTER_FORBIDDEN');
  }

  let effectiveSet = new Set(baseTeamOwnerIds);

  if (managerFilterId) {
    const underManager = new Set<string>([managerFilterId]);
    const tlUnderManager = new Set<string>();
    for (const u of byId.values()) {
      if (u.managerId === managerFilterId && baseOwnerSet.has(u.id)) {
        underManager.add(u.id);
        if (u.role === 'TEAM_LEADER') tlUnderManager.add(u.id);
      }
    }
    if (tlUnderManager.size > 0) {
      for (const u of byId.values()) {
        if (u.managerId && tlUnderManager.has(u.managerId) && baseOwnerSet.has(u.id)) {
          underManager.add(u.id);
        }
      }
    }
    effectiveSet = new Set(Array.from(effectiveSet).filter((id) => underManager.has(id)));
  }

  if (tlFilterId) {
    const underTl = new Set<string>([tlFilterId]);
    for (const u of byId.values()) {
      if (u.managerId === tlFilterId && baseOwnerSet.has(u.id)) underTl.add(u.id);
    }
    effectiveSet = new Set(Array.from(effectiveSet).filter((id) => underTl.has(id)));
  }

  if (employeeFilterId) {
    effectiveSet = effectiveSet.has(employeeFilterId) ? new Set([employeeFilterId]) : new Set<string>();
  }

  return {
    perms,
    scope,
    callerId,
    baseTeamOwnerIds,
    effectiveOwnerIds: Array.from(effectiveSet),
    hierarchyScope,
    filterOptions: {
      managers: allowedManagers.map((u) => buildFilterOption(u, byId)),
      teamLeaders: allowedTeamLeaders.map((u) => buildFilterOption(u, byId)),
      salesAgents: allowedSalesAgents.map((u) => buildFilterOption(u, byId)),
      currentStages: CALENDAR_STAGE_DEFINITIONS.map((d) => ({
        key: d.stageCode,
        code: d.stageCode,
        label: d.label,
      })),
    },
  };
}

function isRawAutomationPoolDoc(doc: any): boolean {
  return (
    isUnconfirmedAutomationEnquiryDoc(doc) ||
    (doc?.unassignedReason === 'AUTOMATION_POOL' && !doc?.automationMetadata?.convertedAt)
  );
}

function taskRankTimestamp(t: any): number {
  const candidates = [t?.statusChangedAt, t?.updatedAt, t?.createdAt, t?.followUpDate];
  for (const c of candidates) {
    if (c) {
      const ms = new Date(c).getTime();
      if (!Number.isNaN(ms)) return ms;
    }
  }
  return 0;
}

function normalizeTimeDisplay(rawTime: string | null | undefined) {
  const parsed = parseTimeToMinutes(rawTime);
  if (!parsed) {
    return { label: 'Anytime', isAnytime: true, sortMinutes: 9999, timeGroupKey: 'ANYTIME' };
  }
  return {
    label: formatMinutesTo12Hour(parsed.minuteOfDay),
    isAnytime: false,
    sortMinutes: parsed.minuteOfDay,
    timeGroupKey: parsed.normalized24,
  };
}

function bucketPriority(bucket: FollowUpBucket): number {
  if (bucket === 'PENDING') return 0;
  if (bucket === 'TODAY') return 1;
  return 2;
}

function formatBudgetDisplay(lead: any): string {
  const formatted = formatBudgetRange(lead?.budgetMin, lead?.budgetMax);
  return formatted && formatted !== '—' ? formatted : 'Not specified';
}

/**
 * Maps genuine timestamped stage evidence (activity type/outcome or journey milestone)
 * to a CalendarStageCode strictly without inventing stages.
 */
function mapActivityOrMilestoneToStageCode(rawKey: string | null | undefined): CalendarStageCode | null {
  if (!rawKey) return null;
  const u = String(rawKey).trim().toUpperCase();
  if (u === 'DEAL_COMPLETED' || u === 'DEAL_DONE') return 'DEAL_DONE';
  if (u === 'LEAD_REJECTED' || u === 'DEAL_LOST' || u === 'NOT_INTERESTED' || u === 'JUNK' || u === 'BOOKED_OUTER_SIDE' || u === 'REJECTED') return 'REJECTED';
  if (u === 'NEGOTIATION') return 'NEGOTIATION';
  if (u === 'SITE_VISIT_COMPLETED' || u === 'SITE_VISIT_DONE') return 'SITE_VISIT_COMPLETED';
  if (u === 'SITE_VISIT_PLANNED' || u === 'SITE_VISIT_PLAN') return 'SITE_VISIT_PLAN';
  if (u === 'MEETING_COMPLETED' || u === 'MEETING_DONE') return 'MEETING_DONE';
  if (u === 'MEETING_PLANNED' || u === 'MEETING_SCHEDULED' || u === 'MEETING_PLAN') return 'MEETING_PLAN';
  if (u === 'DETAILS_SHARED') return 'DETAILS_SHARED';
  if (u === 'CONNECTED' || u === 'NO_ANSWER' || u === 'SWITCHED_OFF' || u === 'CALL_BACK_REQUESTED') return 'CONNECTED';
  return null;
}

/**
 * Reconstructs an enquiry's stage as of `cutoffUtc` strictly from timestamped
 * `journeyMilestones` and qualifying `EnquiryActivity` records.
 * Returns null if no reliable timestamped evidence exists (NEVER invents stages).
 */
function reconstructHistoricalStageAsOf(
  lead: any,
  cutoffUtc: Date,
  activitiesForLead: ReadonlyArray<any>,
): { stageCode: CalendarStageCode; label: string } | null {
  const cutoffMs = cutoffUtc.getTime();
  let bestStage: CalendarStageCode | null = null;
  let bestOrder = -1;

  const consider = (code: CalendarStageCode | null) => {
    if (!code) return;
    const ord = STAGE_ORDER_BY_CODE.get(code) ?? -1;
    if (code === 'REJECTED' || code === 'DEAL_DONE') {
      bestStage = code;
      bestOrder = 100;
      return;
    }
    if (bestOrder < 100 && ord > bestOrder) {
      bestStage = code;
      bestOrder = ord;
    }
  };

  // 1. Genuine timestamped journey milestones up to cutoffUtc
  if (Array.isArray(lead?.journeyMilestones)) {
    for (const m of lead.journeyMilestones) {
      if (!m?.completedAt) continue;
      const ms = new Date(m.completedAt).getTime();
      if (Number.isNaN(ms) || ms > cutoffMs) continue;
      consider(mapActivityOrMilestoneToStageCode(m.key));
    }
  }

  // 2. Genuine timestamped qualifying EnquiryActivity records up to cutoffUtc
  for (const a of activitiesForLead) {
    if (!a?.createdAt) continue;
    const ms = new Date(a.createdAt).getTime();
    if (Number.isNaN(ms) || ms > cutoffMs) continue;
    if (!isQualifyingFollowUpActivityForNewLeads(a)) continue;
    consider(mapActivityOrMilestoneToStageCode(a.type));
    consider(mapActivityOrMilestoneToStageCode(a.outcome));
    if (a.metadata?.newStage) consider(mapActivityOrMilestoneToStageCode(String(a.metadata.newStage)));
  }

  if (bestStage) {
    return { stageCode: bestStage, label: STAGE_LABEL_BY_CODE.get(bestStage) || bestStage };
  }

  // If created on or before cutoff and zero interactions happened yet
  if (lead?.createdAt) {
    const createdMs = new Date(lead.createdAt).getTime();
    if (!Number.isNaN(createdMs) && createdMs <= cutoffMs && !lead.lastFollowUpAt) {
      return { stageCode: 'NEW_LEAD', label: 'New Lead' };
    }
  }

  return null;
}

const ENQUIRY_CALENDAR_PROJECTION = [
  '_id', 'name', 'mobile', 'normalizedMobile', 'email', 'projectName', 'preferredLocation',
  'requirement', 'budgetMin', 'budgetMax', 'description', 'remark', 'source', 'status',
  'isActive', 'isDoNotContact', 'assignedTo', 'managerId', 'teamLeaderId', 'currentStage',
  'meetingPlan', 'siteVisitPlan', 'dealDone', 'negotiation', 'qualification',
  'journeyProgress', 'journeyProgressStage', 'journeyMilestones', 'rejection',
  'lastFollowUpOutcome', 'lastFollowUpAt', 'nextFollowUpDate', 'nextFollowUpTime',
  'nextFollowUpAt', 'leadOrigin', 'automationMetadata', 'unassignedReason', 'createdAt', 'updatedAt',
].join(' ');

interface LoadedCalendarDataset {
  authScope: AuthorizedCalendarScope;
  stageMode: CalendarStageMode;
  stageFilter: CalendarStageCode | null;
  rejectionReasonFilter: CalendarRejectionReasonKey | null;
  statusFilter: CalendarStatusFilter;
  startDateKey: string;
  endDateKey: string;
  todayKey: string;
  now: Date;
  nowParts: ReturnType<typeof getZonedDateTimeParts>;
  timeZone: string;
  outstandingRecords: CalendarLeadRecord[];
  newLeadRecords: CalendarLeadRecord[];
  completedRecords: CalendarCompletedRecord[];
  participatingRecords: CalendarLeadRecord[]; // Unique participating leads in range (deduped by enquiryId)
  dailyParticipatingByDate: Map<string, Map<string, CalendarLeadRecord>>; // dateKey -> enquiryId -> record
  dailyActivityCounts: Map<string, number>;
  totalActivities: number;
  unresolvedCount: number;
}

async function loadCalendarDataset(
  caller: AuthUser,
  input: CalendarQueryInput,
): Promise<LoadedCalendarDataset> {
  const timeZone = getBusinessTimezone() || IST_TIMEZONE;
  const { startDateKey, endDateKey, todayKey, now, nowParts, startUtc, endExclusiveUtc } =
    parseValidatedDateRange(input, timeZone);
  const authScope = await resolveAuthorizedCalendarScope(caller, input);
  const stageMode = normalizeStageMode(input.stageMode);
  const statusFilter = normalizeStatusFilter(input.status);
  const stageFilter = normalizeStageFilter(input.currentStage);
  const rejectionReasonFilter = normalizeRejectionReasonFilter(input.rejectionReason);
  const searchTerm = (input.search || '').trim().toLowerCase();

  if (authScope.effectiveOwnerIds.length === 0) {
    return {
      authScope, stageMode, stageFilter, rejectionReasonFilter, statusFilter,
      startDateKey, endDateKey, todayKey, now, nowParts, timeZone,
      outstandingRecords: [], newLeadRecords: [], completedRecords: [],
      participatingRecords: [], dailyParticipatingByDate: new Map(),
      dailyActivityCounts: new Map(), totalActivities: 0, unresolvedCount: 0,
    };
  }

  const ownerObjIds = authScope.effectiveOwnerIds
    .filter((id) => Types.ObjectId.isValid(id))
    .map((id) => new Types.ObjectId(id));

  if (ownerObjIds.length === 0) {
    return {
      authScope, stageMode, stageFilter, rejectionReasonFilter, statusFilter,
      startDateKey, endDateKey, todayKey, now, nowParts, timeZone,
      outstandingRecords: [], newLeadRecords: [], completedRecords: [],
      participatingRecords: [], dailyParticipatingByDate: new Map(),
      dailyActivityCounts: new Map(), totalActivities: 0, unresolvedCount: 0,
    };
  }

  const isMm = authScope.perms.isContactMasked;
  const effectiveOwnerSet = new Set(authScope.effectiveOwnerIds);
  const byId = authScope.hierarchyScope.byId;
  const canEdit = !isMm && authScope.perms.canEditFollowUp;
  const isOrgWideTeam =
    authScope.scope === 'team' && (caller.role === 'ADMIN' || caller.role === 'MARKETING_MANAGER');

  // 1. Load ALL active enquiries owned by authorized owners (for outstanding + New Leads)
  //    AND enquiries created in [startUtc, endExclusiveUtc) (even if later closed/won/rejected!)
  const [activeOwnedRaw, createdInRangeRaw, completedTasksRaw, rangeActivitiesRaw] = await Promise.all([
    (async () => {
      let eq: any = Enquiry.find({
        assignedTo: { $in: ownerObjIds },
        status: 'ACTIVE',
        isActive: { $ne: false },
        isDoNotContact: { $ne: true },
        currentStage: { $ne: 'DEAL_DONE' },
        'dealDone.isConfirmed': { $ne: true },
      });
      if (typeof eq?.select === 'function') eq = eq.select(ENQUIRY_CALENDAR_PROJECTION);
      if (typeof eq?.lean === 'function') eq = eq.lean();
      return ((await eq) || []) as any[];
    })(),
    (async () => {
      let cq: any = Enquiry.find({
        createdAt: { $gte: startUtc, $lt: endExclusiveUtc },
      });
      if (typeof cq?.select === 'function') cq = cq.select(ENQUIRY_CALENDAR_PROJECTION);
      if (typeof cq?.lean === 'function') cq = cq.lean();
      return ((await cq) || []) as any[];
    })(),
    (async () => {
      let tq: any = FollowUpTask.find({ status: 'COMPLETED' });
      if (typeof tq?.select === 'function') {
        tq = tq.select(
          '_id enquiryId assignedTo purpose followUpDate followUpTime notes status outcome completedAt completedBy statusChangedAt updatedAt',
        );
      }
      if (typeof tq?.lean === 'function') tq = tq.lean();
      return ((await tq) || []) as any[];
    })(),
    (async () => {
      if (typeof EnquiryActivity.find !== 'function') return [] as any[];
      let aq: any = EnquiryActivity.find({
        createdAt: { $gte: startUtc, $lt: endExclusiveUtc },
        isSystem: { $ne: true },
      });
      if (typeof aq?.select === 'function') {
        aq = aq.select('_id enquiryId performedBy createdById actorRole isSystem type outcome note metadata createdAt');
      }
      if (typeof aq?.lean === 'function') aq = aq.lean();
      return ((await aq) || []) as any[];
    })(),
  ]);

  // Index active owned leads
  const leadById = new Map<string, any>();
  const activeOwnedIds: string[] = [];
  for (const lead of activeOwnedRaw) {
    const eid = toIdStr(lead?._id ?? lead?.id);
    if (!eid) continue;
    const ownerId = toIdStr(lead?.assignedTo);
    if (!ownerId || !effectiveOwnerSet.has(ownerId)) continue;
    if (isTerminalOrRejectedLead(lead)) continue;
    if (isMm ? isRawAutomationPoolDoc(lead) : isUnconfirmedAutomationEnquiryDoc(lead)) continue;
    if (!leadById.has(eid)) {
      leadById.set(eid, lead);
      activeOwnedIds.push(eid);
    }
  }

  // Index created-in-range leads (including later Deal Done / Rejected!)
  for (const lead of createdInRangeRaw) {
    const eid = toIdStr(lead?._id ?? lead?.id);
    if (!eid) continue;
    if (isMm ? isRawAutomationPoolDoc(lead) : isUnconfirmedAutomationEnquiryDoc(lead)) continue;
    if (!leadById.has(eid)) leadById.set(eid, lead);
  }

  // Filter completed tasks to [startUtc, endExclusiveUtc) IST
  const inRangeCompletedTasks: Array<{ task: any; dateKey: string; minuteOfDay: number }> = [];
  const seenCompletedTaskIds = new Set<string>();
  const extraEnqIdsNeeded = new Set<string>();

  for (const t of completedTasksRaw) {
    const tid = toIdStr(t?._id ?? t?.id);
    if (!tid || seenCompletedTaskIds.has(tid)) continue;
    const rawDt = t.completedAt || t.statusChangedAt || t.updatedAt;
    if (!rawDt) continue;
    const dt = new Date(rawDt);
    if (Number.isNaN(dt.getTime()) || dt < startUtc || dt >= endExclusiveUtc) continue;
    const parts = getZonedDateTimeParts(dt, timeZone);
    if (parts.dateKey < startDateKey || parts.dateKey > endDateKey) continue;
    seenCompletedTaskIds.add(tid);
    inRangeCompletedTasks.push({ task: t, dateKey: parts.dateKey, minuteOfDay: parts.minuteOfDay });
    const eid = toIdStr(t.enquiryId);
    if (eid && !leadById.has(eid)) extraEnqIdsNeeded.add(eid);
  }

  // Filter genuine qualifying activities in [startUtc, endExclusiveUtc) IST
  const genuineRangeActs: Array<{ act: any; dateKey: string; minuteOfDay: number }> = [];
  const actsByLeadId = new Map<string, any[]>();
  for (const a of rangeActivitiesRaw) {
    if (!a?.enquiryId || !a.createdAt) continue;
    if (!isQualifyingFollowUpActivityForNewLeads(a)) continue;
    const dt = new Date(a.createdAt);
    if (Number.isNaN(dt.getTime()) || dt < startUtc || dt >= endExclusiveUtc) continue;
    const parts = getZonedDateTimeParts(dt, timeZone);
    if (parts.dateKey < startDateKey || parts.dateKey > endDateKey) continue;
    genuineRangeActs.push({ act: a, dateKey: parts.dateKey, minuteOfDay: parts.minuteOfDay });
    const eid = toIdStr(a.enquiryId);
    if (eid) {
      const arr = actsByLeadId.get(eid) || [];
      arr.push(a);
      actsByLeadId.set(eid, arr);
      if (!leadById.has(eid)) extraEnqIdsNeeded.add(eid);
    }
  }

  // Batch-load any historical/closed/rejected/reassigned enquiries referenced by range tasks/activities
  const missingIds = Array.from(extraEnqIdsNeeded);
  for (let i = 0; i < missingIds.length; i += QUERY_CHUNK_SIZE) {
    const chunkObjIds = missingIds
      .slice(i, i + QUERY_CHUNK_SIZE)
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (chunkObjIds.length === 0) continue;
    let meq: any = Enquiry.find({ _id: { $in: chunkObjIds } });
    if (typeof meq?.select === 'function') meq = meq.select(ENQUIRY_CALENDAR_PROJECTION);
    if (typeof meq?.lean === 'function') meq = meq.lean();
    const extraDocs: any[] = (await meq) || [];
    for (const d of extraDocs) {
      const eid = toIdStr(d?._id ?? d?.id);
      if (eid && !leadById.has(eid)) leadById.set(eid, d);
    }
  }

  // 2. Authoritative untouched New Leads eligibility (fail-closed)
  const newLeadCandidateIds: string[] = [];
  for (const eid of activeOwnedIds) {
    const lead = leadById.get(eid);
    if (!lead) continue;
    if (
      isEnquiryDocEligibleForNewLeads(lead, {
        isUnconfirmedAutomation: isMm ? isRawAutomationPoolDoc : isUnconfirmedAutomationEnquiryDoc,
      })
    ) {
      newLeadCandidateIds.push(eid);
    }
  }

  let processedCandidateIds = new Set<string>();
  if (newLeadCandidateIds.length > 0) {
    try {
      processedCandidateIds = await findHistoricallyProcessedEnquiryIds(newLeadCandidateIds, {
        EnquiryActivity,
        FollowUpTask,
      });
    } catch (err) {
      if (err instanceof NewLeadEligibilityError) {
        throw new CalendarHttpError(err.statusCode, err.message, err.code);
      }
      throw new CalendarHttpError(503, 'Unable to verify follow-up history right now. Please try again.', 'HISTORY_UNAVAILABLE');
    }
  }

  const untouchedNewLeadIds = new Set<string>();
  for (const cid of newLeadCandidateIds) {
    if (!processedCandidateIds.has(cid)) untouchedNewLeadIds.add(cid);
  }

  // 3. Batch-load FollowUpTasks for all known active owned non-New enquiries (by enquiryId, immune to stale task.assignedTo)
  const activeFollowUpLeadIds = activeOwnedIds.filter((id) => !untouchedNewLeadIds.has(id));
  const allTasksForActiveLeads: any[] = [];
  for (let i = 0; i < activeFollowUpLeadIds.length; i += QUERY_CHUNK_SIZE) {
    const chunkObjIds = activeFollowUpLeadIds
      .slice(i, i + QUERY_CHUNK_SIZE)
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (chunkObjIds.length === 0) continue;
    let tq: any = FollowUpTask.find({ enquiryId: { $in: chunkObjIds } });
    if (typeof tq?.select === 'function') {
      tq = tq.select(
        '_id enquiryId assignedTo purpose customPurpose followUpDate followUpTime notes status outcome isInitialTask previousFollowUpDate previousFollowUpTime statusChangedAt createdAt updatedAt',
      );
    }
    if (typeof tq?.lean === 'function') tq = tq.lean();
    const rows: any[] = (await tq) || [];
    for (const r of rows) allTasksForActiveLeads.push(r);
  }

  const stageTaskStateByLeadId = buildStageTaskStateMap(allTasksForActiveLeads, leadById);
  const activeTasksByLeadId = new Map<string, any[]>();
  for (const t of allTasksForActiveLeads) {
    const eid = toIdStr(t?.enquiryId);
    if (!eid || untouchedNewLeadIds.has(eid)) continue;
    const lead = leadById.get(eid);
    if (!lead) continue;
    const statusUpper = String(t?.status || '').trim().toUpperCase();
    if (!ACTIVE_FOLLOW_UP_TASK_STATUSES.has(statusUpper)) continue;
    const purposeUpper = String(t?.purpose || '').trim().toUpperCase();
    if (purposeUpper === 'MEETING') {
      if (isTaskSupersededByCompletion(t, lead.meetingPlan, lead) || isTaskSupersededByCancellation(t, lead.meetingPlan)) continue;
    } else if (purposeUpper === 'SITE_VISIT') {
      if (isTaskSupersededByCompletion(t, lead.siteVisitPlan, lead) || isTaskSupersededByCancellation(t, lead.siteVisitPlan)) continue;
    }
    const arr = activeTasksByLeadId.get(eid) || [];
    arr.push(t);
    activeTasksByLeadId.set(eid, arr);
  }

  // Helper to construct a CalendarLeadRecord consistently from an enquiry + metadata
  const buildLeadRecord = (params: {
    eid: string;
    lead: any;
    task: any | null;
    scheduledDate: string;
    rawTime: string | null;
    actualActivityTime?: string | null;
    followUpStatus: CalendarLeadRecord['followUpStatus'];
    isNewLead: boolean;
    asOfDateKey: string;
    remarkOverride?: string;
  }): CalendarLeadRecord => {
    const { eid, lead, task, scheduledDate, rawTime, actualActivityTime, followUpStatus, isNewLead, asOfDateKey, remarkOverride } = params;
    const ownerId = toIdStr(lead.assignedTo) || '';
    const chain = resolveSupervisorChainForUser(ownerId, byId);
    const assignedNode = chain.user;
    const teamLeaderName =
      chain.teamLeader && chain.teamLeader.id !== ownerId
        ? chain.teamLeader.name
        : assignedNode?.role === 'TEAM_LEADER' ? assignedNode.name : '—';
    const managerName =
      chain.manager && chain.manager.id !== ownerId
        ? chain.manager.name
        : assignedNode?.role === 'MANAGER' ? assignedNode.name : '—';

    const resolved = resolveCurrentOperationalStage(lead, {
      isUntouchedNewLead: isNewLead || untouchedNewLeadIds.has(eid),
      taskState: stageTaskStateByLeadId.get(eid),
    });

    const stageCode: CalendarStageCode =
      resolved.stageCode === 'DNC'
        ? 'REJECTED'
        : resolved.isRejected
          ? 'REJECTED'
          : (resolved.stageCode as CalendarStageCode);
    const stageLabel = STAGE_LABEL_BY_CODE.get(stageCode) || resolved.displayLabel;
    const rejReason = resolved.isRejected
      ? (resolved.rejectionReasonCode || 'REJECTED')
      : null;

    // Historical stage reconstruction (only when genuine timestamped evidence exists)
    let histCode: string | null = null;
    let histLabel: string | null = null;
    if (stageMode === 'historical') {
      const endOfDayUtc = zonedDateTimeToUtcDate(asOfDateKey, '23:59', timeZone);
      const recon = endOfDayUtc
        ? reconstructHistoricalStageAsOf(lead, new Date(endOfDayUtc.getTime() + 59_999), actsByLeadId.get(eid) || [])
        : null;
      if (recon) {
        histCode = recon.stageCode;
        histLabel = recon.label;
      } else {
        histCode = 'UNAVAILABLE';
        histLabel = 'Historical stage unavailable';
      }
    }

    const timeInfo = isNewLead
      ? { label: '—', isAnytime: false, sortMinutes: 9999, timeGroupKey: 'NEW_LEAD' }
      : normalizeTimeDisplay(rawTime);

    let overdueLabel: string | null = null;
    if (followUpStatus === 'PENDING') {
      const schedUtc = zonedDateTimeToUtcDate(scheduledDate, timeInfo.isAnytime ? '23:59' : timeInfo.label, timeZone);
      overdueLabel = schedUtc && schedUtc.getTime() < now.getTime()
        ? formatOverdueDurationLabel(now.getTime() - schedUtc.getTime())
        : 'Pending';
    }

    const latestOutcomeRaw = lead.lastFollowUpOutcome ? String(lead.lastFollowUpOutcome).trim().toUpperCase() : null;
    const latestInteractionLabel = isNewLead
      ? 'Untouched'
      : latestOutcomeRaw
        ? LATEST_INTERACTION_LABELS[latestOutcomeRaw] || latestOutcomeRaw.replace(/_/g, ' ')
        : '—';

    const createdObj = lead.createdAt ? new Date(lead.createdAt) : null;
    const createdParts = createdObj && !Number.isNaN(createdObj.getTime())
      ? getZonedDateTimeParts(createdObj, timeZone)
      : null;

    const rawRemark =
      remarkOverride ||
      (typeof task?.notes === 'string' && task.notes.trim()) ||
      (typeof lead.remark === 'string' && lead.remark.trim()) ||
      (typeof lead.description === 'string' && lead.description.trim()) ||
      '—';

    return {
      enquiryId: eid,
      leadId: eid.slice(-6).toUpperCase(),
      taskId: task ? toIdStr(task._id ?? task.id) : null,
      customerName: String(lead.name || 'Unnamed Lead'),
      mobile: isMm ? MASKED_MOBILE : String(lead.mobile || '—'),
      email: isMm ? MASKED_EMAIL : String(lead.email || ''),
      projectName: String(lead.projectName || lead.requirement || '—'),
      budget: formatBudgetDisplay(lead),
      budgetMin: typeof lead.budgetMin === 'number' ? lead.budgetMin : null,
      budgetMax: typeof lead.budgetMax === 'number' ? lead.budgetMax : null,
      isNewLead,
      createdAtDate: createdParts ? createdParts.dateKey : null,
      createdAtTime: createdParts ? formatMinutesTo12Hour(createdParts.minuteOfDay) : null,
      scheduledDate,
      scheduledTime: timeInfo.label,
      actualActivityTime: actualActivityTime || null,
      isAnytime: timeInfo.isAnytime,
      timeSortMinutes: isNewLead && createdParts ? createdParts.minuteOfDay : timeInfo.sortMinutes,
      timeGroupKey: timeInfo.timeGroupKey,
      followUpStatus,
      overdueLabel,
      currentStageKey: stageCode,
      currentStageCode: stageCode,
      currentStageLabel: stageLabel,
      historicalStageCode: histCode,
      historicalStageLabel: histLabel,
      rejectionReasonCode: rejReason,
      latestInteractionCode: latestOutcomeRaw,
      latestInteractionLabel,
      assignedToId: ownerId,
      assignedToName: assignedNode?.name || 'Unassigned',
      assignedToRole: assignedNode?.role || null,
      teamLeaderId: chain.teamLeader?.id || null,
      teamLeaderName,
      managerId: chain.manager?.id || null,
      managerName,
      latestRemark: isMm ? sanitizeContactText(rawRemark) : rawRemark,
      hasMeeting: Boolean(resolved.isOutstandingMeeting),
      meetingDate: lead.meetingPlan?.meetingDate || null,
      meetingTime: lead.meetingPlan?.meetingTime || null,
      hasSiteVisit: Boolean(resolved.isOutstandingSiteVisit),
      siteVisitDate: lead.siteVisitPlan?.siteVisitDate || null,
      siteVisitTime: lead.siteVisitPlan?.siteVisitTime || null,
      taskPurpose: task?.purpose ? String(task.purpose) : null,
      taskStatus: task?.status ? String(task.status) : null,
      source: String(lead.source || '—'),
      canViewLeadDetails: authScope.perms.canViewLeadDetails,
      canEditFollowUp: canEdit && !isTerminalOrRejectedLead(lead),
    };
  };

  // Build authorized New Lead records (strictly by original createdAt IST)
  const rawNewLeadRecords: CalendarLeadRecord[] = [];
  for (const eid of untouchedNewLeadIds) {
    const lead = leadById.get(eid);
    if (!lead?.createdAt) continue;
    const createdObj = new Date(lead.createdAt);
    if (Number.isNaN(createdObj.getTime())) continue;
    const parts = getZonedDateTimeParts(createdObj, timeZone);
    if (parts.dateKey < startDateKey || parts.dateKey > endDateKey) continue;
    rawNewLeadRecords.push(
      buildLeadRecord({
        eid,
        lead,
        task: null,
        scheduledDate: parts.dateKey,
        rawTime: null,
        actualActivityTime: formatMinutesTo12Hour(parts.minuteOfDay),
        followUpStatus: 'NEW_LEAD',
        isNewLead: true,
        asOfDateKey: parts.dateKey,
      }),
    );
  }

  // Build authoritative Outstanding records (1 unique enquiry per lead)
  const rawOutstandingRecords: CalendarLeadRecord[] = [];
  const outstandingByLeadId = new Map<string, CalendarLeadRecord>();

  for (const eid of activeFollowUpLeadIds) {
    const lead = leadById.get(eid);
    if (!lead) continue;
    const leadTasks = activeTasksByLeadId.get(eid) || [];
    let bestSchedule: {
      task: any | null;
      dateKey: string;
      rawTime: string | null;
      bucket: FollowUpBucket;
      rankMinutes: number;
      rankTs: number;
    } | null = null;

    const consider = (candTask: any | null, rawDate: Date | string | undefined | null, rawTime: string | null | undefined) => {
      if (!rawDate) return;
      const dateKey = extractScheduleDateKey(rawDate, timeZone);
      if (!dateKey) return;
      const bucket = classifyFollowUpBucket(rawDate, rawTime, now, timeZone);
      if (!bucket) return;
      const parsed = parseTimeToMinutes(rawTime);
      const rankMinutes = parsed ? parsed.minuteOfDay : 9999;
      const rankTs = candTask ? taskRankTimestamp(candTask) : 0;
      if (
        !bestSchedule ||
        bucketPriority(bucket) < bucketPriority(bestSchedule.bucket) ||
        (bucketPriority(bucket) === bucketPriority(bestSchedule.bucket) &&
          (dateKey < bestSchedule.dateKey ||
            (dateKey === bestSchedule.dateKey &&
              (rankMinutes < bestSchedule.rankMinutes ||
                (rankMinutes === bestSchedule.rankMinutes && rankTs > bestSchedule.rankTs)))))
      ) {
        bestSchedule = { task: candTask, dateKey, rawTime: rawTime || null, bucket, rankMinutes, rankTs };
      }
    };

    for (const t of leadTasks) {
      let effDate: any = t.followUpDate;
      let effTime: string | null = typeof t.followUpTime === 'string' && t.followUpTime.trim() ? t.followUpTime.trim() : null;
      const pUp = String(t.purpose || '').trim().toUpperCase();
      if (pUp === 'MEETING' && lead.meetingPlan?.meetingDate && !isMilestoneCancelled(lead.meetingPlan) && !isMilestoneCompleted(lead.meetingPlan)) {
        const planMs = lead.meetingPlan.updatedAt ? new Date(lead.meetingPlan.updatedAt).getTime() : 0;
        const tMs = Math.max(t.statusChangedAt ? new Date(t.statusChangedAt).getTime() : 0, t.createdAt ? new Date(t.createdAt).getTime() : 0);
        if (planMs >= tMs) { effDate = lead.meetingPlan.meetingDate; if (lead.meetingPlan.meetingTime) effTime = lead.meetingPlan.meetingTime; }
      } else if (pUp === 'SITE_VISIT' && lead.siteVisitPlan?.siteVisitDate && !isMilestoneCancelled(lead.siteVisitPlan) && !isMilestoneCompleted(lead.siteVisitPlan)) {
        const planMs = lead.siteVisitPlan.updatedAt ? new Date(lead.siteVisitPlan.updatedAt).getTime() : 0;
        const tMs = Math.max(t.statusChangedAt ? new Date(t.statusChangedAt).getTime() : 0, t.createdAt ? new Date(t.createdAt).getTime() : 0);
        if (planMs >= tMs) { effDate = lead.siteVisitPlan.siteVisitDate; if (lead.siteVisitPlan.siteVisitTime) effTime = lead.siteVisitPlan.siteVisitTime; }
      }
      consider(t, effDate, effTime);
    }

    if (!bestSchedule && lead.nextFollowUpDate) {
      consider(null, lead.nextFollowUpDate, lead.nextFollowUpTime || null);
    }
    if (!bestSchedule) continue;
    const chosen = bestSchedule as { task: any | null; dateKey: string; rawTime: string | null; bucket: FollowUpBucket };
    if (chosen.dateKey < startDateKey || chosen.dateKey > endDateKey) continue;

    const latestAct = (actsByLeadId.get(eid) || [])
      .slice()
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];

    const rec = buildLeadRecord({
      eid,
      lead,
      task: chosen.task,
      scheduledDate: chosen.dateKey,
      rawTime: chosen.rawTime,
      actualActivityTime: latestAct?.createdAt
        ? formatMinutesTo12Hour(getZonedDateTimeParts(new Date(latestAct.createdAt), timeZone).minuteOfDay)
        : null,
      followUpStatus: chosen.bucket,
      isNewLead: false,
      asOfDateKey: chosen.dateKey,
      remarkOverride: latestAct?.note ? String(latestAct.note).trim() : undefined,
    });
    rawOutstandingRecords.push(rec);
    outstandingByLeadId.set(eid, rec);
  }

  // Build authorized Completed History records
  const rawCompletedRecords: CalendarCompletedRecord[] = [];
  for (const entry of inRangeCompletedTasks) {
    const t = entry.task;
    const eid = toIdStr(t.enquiryId) || '';
    const enq = leadById.get(eid);
    if (enq && (isMm ? isRawAutomationPoolDoc(enq) : isUnconfirmedAutomationEnquiryDoc(enq))) continue;

    const performerId = toIdStr(t.completedBy) || toIdStr(t.assignedTo);
    const currentOwnerId = toIdStr(enq?.assignedTo) || toIdStr(t.assignedTo) || '';

    if (authScope.scope === 'my') {
      const ok =
        (performerId && performerId === authScope.callerId) ||
        (!t.completedBy && currentOwnerId === authScope.callerId);
      if (!ok) continue;
    } else if (isOrgWideTeam) {
      if (!((performerId && effectiveOwnerSet.has(performerId)) || (currentOwnerId && effectiveOwnerSet.has(currentOwnerId)))) continue;
    } else {
      const inPerf = Boolean(performerId && effectiveOwnerSet.has(performerId));
      const inOwn = Boolean(!t.completedBy && currentOwnerId && effectiveOwnerSet.has(currentOwnerId));
      if (!inPerf && !inOwn) continue;
    }

    const ownerChain = resolveSupervisorChainForUser(currentOwnerId, byId);
    const performerNode = performerId ? byId.get(performerId) : null;
    const outcomeUpper = t.outcome ? String(t.outcome).trim().toUpperCase() : '';
    const rawNotes = typeof t.notes === 'string' && t.notes.trim() ? t.notes.trim() : '—';
    const resolvedStage = enq ? resolveCurrentOperationalStage(enq) : null;

    rawCompletedRecords.push({
      taskId: toIdStr(t._id ?? t.id) || '',
      enquiryId: eid,
      customerName: String(enq?.name || 'Customer'),
      mobile: isMm ? MASKED_MOBILE : String(enq?.mobile || '—'),
      email: isMm ? MASKED_EMAIL : String(enq?.email || ''),
      projectName: String(enq?.projectName || enq?.requirement || '—'),
      purpose: String(t.purpose || 'CALL'),
      outcome: outcomeUpper,
      outcomeLabel: outcomeUpper ? LATEST_INTERACTION_LABELS[outcomeUpper] || outcomeUpper.replace(/_/g, ' ') : 'Completed',
      completedDate: entry.dateKey,
      completedTime: formatMinutesTo12Hour(entry.minuteOfDay),
      scheduledDate: t.followUpDate ? extractScheduleDateKey(t.followUpDate, timeZone) : null,
      scheduledTime: t.followUpTime ? String(t.followUpTime) : null,
      performedById: performerId,
      performedByName: performerNode?.name || 'Employee',
      assignedToId: currentOwnerId,
      assignedToName: ownerChain.user?.name || '—',
      teamLeaderName: ownerChain.teamLeader && ownerChain.teamLeader.id !== currentOwnerId ? ownerChain.teamLeader.name : '—',
      managerName: ownerChain.manager && ownerChain.manager.id !== currentOwnerId ? ownerChain.manager.name : '—',
      currentStageLabel: resolvedStage?.displayLabel || '—',
      notes: isMm ? sanitizeContactText(rawNotes) : rawNotes,
      canViewLeadDetails: authScope.perms.canViewLeadDetails && Boolean(enq),
    });
  }

  // Build daily participating unique leads map (creations + qualifying activities + completed + scheduled)
  const dailyParticipatingByDate = new Map<string, Map<string, CalendarLeadRecord>>();
  const dailyActivityCounts = new Map<string, number>();
  const unresolvedEnquiryIds = new Set<string>();
  let totalActivities = 0;

  const ensureDayMap = (dk: string) => {
    let m = dailyParticipatingByDate.get(dk);
    if (!m) { m = new Map<string, CalendarLeadRecord>(); dailyParticipatingByDate.set(dk, m); }
    return m;
  };

  const canAccessEnquiryForHistory = (lead: any, actorId?: string | null): boolean => {
    const ownerId = toIdStr(lead?.assignedTo);
    if (authScope.scope === 'my') {
      return actorId === authScope.callerId || ownerId === authScope.callerId;
    }
    if (isOrgWideTeam) {
      return Boolean((actorId && effectiveOwnerSet.has(actorId)) || (ownerId && effectiveOwnerSet.has(ownerId)));
    }
    return Boolean((actorId && effectiveOwnerSet.has(actorId)) || (ownerId && effectiveOwnerSet.has(ownerId)));
  };

  // A. Add New Leads on their creation date
  for (const nl of rawNewLeadRecords) {
    ensureDayMap(nl.createdAtDate || nl.scheduledDate).set(nl.enquiryId, nl);
  }

  // B. Add Outstanding leads on their scheduled date
  for (const out of rawOutstandingRecords) {
    ensureDayMap(out.scheduledDate).set(out.enquiryId, out);
  }

  // C. Add created-in-range historical enquiries (even if subsequently Deal Done / Rejected!)
  for (const lead of createdInRangeRaw) {
    const eid = toIdStr(lead?._id ?? lead?.id);
    if (!eid || !lead.createdAt) continue;
    if (isMm ? isRawAutomationPoolDoc(lead) : isUnconfirmedAutomationEnquiryDoc(lead)) continue;
    if (untouchedNewLeadIds.has(eid)) continue;
    if (!canAccessEnquiryForHistory(lead, toIdStr(lead.assignedTo))) continue;
    const parts = getZonedDateTimeParts(new Date(lead.createdAt), timeZone);
    if (parts.dateKey < startDateKey || parts.dateKey > endDateKey) continue;
    const dm = ensureDayMap(parts.dateKey);
    if (!dm.has(eid)) {
      const baseOut = outstandingByLeadId.get(eid);
      dm.set(
        eid,
        baseOut ||
          buildLeadRecord({
            eid,
            lead,
            task: null,
            scheduledDate: parts.dateKey,
            rawTime: null,
            actualActivityTime: formatMinutesTo12Hour(parts.minuteOfDay),
            followUpStatus: 'HISTORICAL',
            isNewLead: false,
            asOfDateKey: parts.dateKey,
          }),
      );
    }
  }

  // D. Add genuine completed follow-ups on their completion date
  for (const comp of rawCompletedRecords) {
    const lead = leadById.get(comp.enquiryId);
    if (!lead) {
      unresolvedEnquiryIds.add(comp.enquiryId);
      continue;
    }
    const dm = ensureDayMap(comp.completedDate);
    if (!dm.has(comp.enquiryId)) {
      dm.set(
        comp.enquiryId,
        buildLeadRecord({
          eid: comp.enquiryId,
          lead,
          task: null,
          scheduledDate: comp.completedDate,
          rawTime: comp.scheduledTime,
          actualActivityTime: comp.completedTime,
          followUpStatus: 'COMPLETED',
          isNewLead: false,
          asOfDateKey: comp.completedDate,
          remarkOverride: comp.notes !== '—' ? comp.notes : undefined,
        }),
      );
    }
  }

  // E. Add genuine historical activities on their activity date
  for (const entry of genuineRangeActs) {
    const a = entry.act;
    const eid = toIdStr(a.enquiryId);
    if (!eid) continue;
    const actorId = toIdStr(a.performedBy) || toIdStr(a.createdById);
    const lead = leadById.get(eid);
    if (!lead) {
      if (actorId && effectiveOwnerSet.has(actorId)) unresolvedEnquiryIds.add(eid);
      continue;
    }
    if (isMm ? isRawAutomationPoolDoc(lead) : isUnconfirmedAutomationEnquiryDoc(lead)) continue;
    if (!canAccessEnquiryForHistory(lead, actorId)) continue;

    totalActivities += 1;
    dailyActivityCounts.set(entry.dateKey, (dailyActivityCounts.get(entry.dateKey) || 0) + 1);

    const dm = ensureDayMap(entry.dateKey);
    if (!dm.has(eid)) {
      dm.set(
        eid,
        buildLeadRecord({
          eid,
          lead,
          task: null,
          scheduledDate: entry.dateKey,
          rawTime: null,
          actualActivityTime: formatMinutesTo12Hour(entry.minuteOfDay),
          followUpStatus: 'HISTORICAL',
          isNewLead: false,
          asOfDateKey: entry.dateKey,
          remarkOverride: typeof a.note === 'string' && a.note.trim() ? a.note.trim() : undefined,
        }),
      );
    }
  }

  // Helper filters (stage, rejection reason, search)
  const matchesStageAndReason = (rec: CalendarLeadRecord) => {
    const activeCode = stageMode === 'historical' ? rec.historicalStageCode : rec.currentStageCode;
    if (stageFilter && activeCode !== stageFilter) return false;
    if (rejectionReasonFilter && rec.rejectionReasonCode !== rejectionReasonFilter) return false;
    return true;
  };
  const matchesSearch = (parts: Array<string | null | undefined>) => {
    if (!searchTerm) return true;
    return parts.some((p) => String(p || '').toLowerCase().includes(searchTerm));
  };
  const matchesLeadSearch = (rec: CalendarLeadRecord) =>
    matchesSearch([
      rec.customerName,
      rec.projectName,
      rec.assignedToName,
      rec.currentStageLabel,
      rec.source,
      ...(isMm ? [] : [rec.mobile, rec.email]),
    ]);

  // Apply stage/reason/search filters across daily map & build unique month-wide participating list
  const filteredDailyMap = new Map<string, Map<string, CalendarLeadRecord>>();
  const uniqueParticipatingMap = new Map<string, CalendarLeadRecord>();

  for (const [dk, dm] of dailyParticipatingByDate.entries()) {
    const outM = new Map<string, CalendarLeadRecord>();
    for (const [eid, rec] of dm.entries()) {
      if (!matchesStageAndReason(rec) || !matchesLeadSearch(rec)) continue;
      outM.set(eid, rec);
      if (!uniqueParticipatingMap.has(eid) || (!uniqueParticipatingMap.get(eid)!.taskId && rec.taskId)) {
        uniqueParticipatingMap.set(eid, rec);
      }
    }
    if (outM.size > 0) filteredDailyMap.set(dk, outM);
  }

  const outstandingRecords = rawOutstandingRecords.filter((rec) => {
    if (!matchesStageAndReason(rec) || !matchesLeadSearch(rec)) return false;
    if (statusFilter === 'PENDING' && rec.followUpStatus !== 'PENDING') return false;
    if (statusFilter === 'TODAY' && rec.followUpStatus !== 'TODAY') return false;
    if (statusFilter === 'FUTURE' && rec.followUpStatus !== 'FUTURE') return false;
    return true;
  });

  const newLeadRecords = rawNewLeadRecords.filter((rec) => {
    if (stageFilter && stageFilter !== 'NEW_LEAD') return false;
    if (rejectionReasonFilter) return false;
    return matchesLeadSearch(rec);
  });

  const completedRecords = rawCompletedRecords.filter((rec) =>
    matchesSearch([
      rec.customerName,
      rec.projectName,
      rec.performedByName,
      rec.assignedToName,
      rec.outcomeLabel,
      ...(isMm ? [] : [rec.mobile, rec.email]),
    ]),
  );

  const participatingRecords = Array.from(uniqueParticipatingMap.values()).sort((a, b) => {
    if (a.scheduledDate !== b.scheduledDate) return a.scheduledDate.localeCompare(b.scheduledDate);
    if (a.timeSortMinutes !== b.timeSortMinutes) return a.timeSortMinutes - b.timeSortMinutes;
    return a.customerName.localeCompare(b.customerName);
  });

  return {
    authScope,
    stageMode,
    stageFilter,
    rejectionReasonFilter,
    statusFilter,
    startDateKey,
    endDateKey,
    todayKey,
    now,
    nowParts,
    timeZone,
    outstandingRecords,
    newLeadRecords,
    completedRecords,
    participatingRecords,
    dailyParticipatingByDate: filteredDailyMap,
    dailyActivityCounts,
    totalActivities,
    unresolvedCount: unresolvedEnquiryIds.size,
  };
}

function buildStageSummaryAndRejectionReasons(records: ReadonlyArray<CalendarLeadRecord>, mode: CalendarStageMode) {
  const counts = new Map<CalendarStageCode, number>();
  for (const d of CALENDAR_STAGE_DEFINITIONS) counts.set(d.stageCode, 0);
  const rejCounts = new Map<CalendarRejectionReasonKey, number>();
  for (const r of CALENDAR_REJECTION_REASON_DEFINITIONS) rejCounts.set(r.code, 0);

  for (const rec of records) {
    const code = (mode === 'historical' ? rec.historicalStageCode : rec.currentStageCode) as CalendarStageCode | null;
    if (code && counts.has(code)) {
      counts.set(code, (counts.get(code) || 0) + 1);
    }
    if (code === 'REJECTED') {
      const rKey = (rec.rejectionReasonCode && REJECTION_REASON_SET.has(rec.rejectionReasonCode)
        ? rec.rejectionReasonCode
        : 'REJECTED') as CalendarRejectionReasonKey;
      rejCounts.set(rKey, (rejCounts.get(rKey) || 0) + 1);
    }
  }

  const stageSummary: CalendarStageSummaryItem[] = CALENDAR_STAGE_DEFINITIONS.map((d) => ({
    stageCode: d.stageCode,
    label: d.label,
    shortLabel: d.shortLabel,
    count: counts.get(d.stageCode) || 0,
  }));

  const rejectionReasons: CalendarRejectionReasonSummaryItem[] = CALENDAR_REJECTION_REASON_DEFINITIONS.map((r) => ({
    code: r.code,
    label: r.label,
    count: rejCounts.get(r.code) || 0,
  }));

  return { stageSummary, rejectionReasons };
}

function buildStageEmployeeBreakdown(
  records: ReadonlyArray<CalendarLeadRecord>,
  mode: CalendarStageMode,
): CalendarStageBreakdownRow[] {
  const stageEmpMap = new Map<CalendarStageCode, Map<string, { employeeId: string; employeeName: string; role: UserRole; count: number }>>();
  const stageCounts = new Map<CalendarStageCode, number>();
  const rejCounts = new Map<CalendarRejectionReasonKey, number>();
  for (const d of CALENDAR_STAGE_DEFINITIONS) {
    stageCounts.set(d.stageCode, 0);
    stageEmpMap.set(d.stageCode, new Map());
  }
  for (const r of CALENDAR_REJECTION_REASON_DEFINITIONS) rejCounts.set(r.code, 0);

  for (const rec of records) {
    const code = (mode === 'historical' ? rec.historicalStageCode : rec.currentStageCode) as CalendarStageCode | null;
    if (!code || !stageEmpMap.has(code)) continue;
    stageCounts.set(code, (stageCounts.get(code) || 0) + 1);
    const emap = stageEmpMap.get(code)!;
    const eid = rec.assignedToId || 'UNASSIGNED';
    const existing = emap.get(eid) || {
      employeeId: eid,
      employeeName: rec.assignedToName || 'Unassigned',
      role: rec.assignedToRole || 'SALES',
      count: 0,
    };
    existing.count += 1;
    emap.set(eid, existing);

    if (code === 'REJECTED') {
      const rKey = (rec.rejectionReasonCode && REJECTION_REASON_SET.has(rec.rejectionReasonCode)
        ? rec.rejectionReasonCode
        : 'REJECTED') as CalendarRejectionReasonKey;
      rejCounts.set(rKey, (rejCounts.get(rKey) || 0) + 1);
    }
  }

  return CALENDAR_STAGE_DEFINITIONS.map((d) => ({
    stageCode: d.stageCode,
    label: d.label,
    count: stageCounts.get(d.stageCode) || 0,
    employees: Array.from(stageEmpMap.get(d.stageCode)!.values()).sort(
      (a, b) => b.count - a.count || a.employeeName.localeCompare(b.employeeName),
    ),
    ...(d.stageCode === 'REJECTED'
      ? {
          rejectionReasons: CALENDAR_REJECTION_REASON_DEFINITIONS.map((r) => ({
            code: r.code,
            label: r.label,
            count: rejCounts.get(r.code) || 0,
          })),
        }
      : {}),
  }));
}

function buildEmployeeHierarchyTree(
  caller: AuthUser,
  authScope: AuthorizedCalendarScope,
  outstandingRecords: CalendarLeadRecord[],
  newLeadRecords: CalendarLeadRecord[],
  completedRecords: CalendarCompletedRecord[],
  participatingRecords: CalendarLeadRecord[],
): CalendarEmployeeBreakdownNode[] {
  const byId = authScope.hierarchyScope.byId;

  const outByOwner = new Map<string, CalendarLeadRecord[]>();
  for (const r of outstandingRecords) {
    const arr = outByOwner.get(r.assignedToId) || [];
    arr.push(r);
    outByOwner.set(r.assignedToId, arr);
  }
  const newByOwner = new Map<string, CalendarLeadRecord[]>();
  for (const r of newLeadRecords) {
    const arr = newByOwner.get(r.assignedToId) || [];
    arr.push(r);
    newByOwner.set(r.assignedToId, arr);
  }
  const partByOwner = new Map<string, CalendarLeadRecord[]>();
  for (const r of participatingRecords) {
    const arr = partByOwner.get(r.assignedToId) || [];
    arr.push(r);
    partByOwner.set(r.assignedToId, arr);
  }
  const compByActor = new Map<string, CalendarCompletedRecord[]>();
  for (const r of completedRecords) {
    const actor = r.performedById || r.assignedToId;
    if (!actor) continue;
    const arr = compByActor.get(actor) || [];
    arr.push(r);
    compByActor.set(actor, arr);
  }

  const collectSubtreeMaps = (node: CalendarEmployeeBreakdownNode) => {
    const outM = new Map<string, CalendarLeadRecord>();
    const newM = new Map<string, CalendarLeadRecord>();
    const partM = new Map<string, CalendarLeadRecord>();
    const compM = new Map<string, CalendarCompletedRecord>();
    for (const r of outByOwner.get(node.employeeId) || []) outM.set(r.enquiryId, r);
    for (const r of newByOwner.get(node.employeeId) || []) newM.set(r.enquiryId, r);
    for (const r of partByOwner.get(node.employeeId) || []) partM.set(r.enquiryId, r);
    for (const r of compByActor.get(node.employeeId) || []) compM.set(r.taskId, r);
    for (const ch of node.children) {
      const sub = collectSubtreeMaps(ch);
      for (const [k, v] of sub.outM.entries()) outM.set(k, v);
      for (const [k, v] of sub.newM.entries()) newM.set(k, v);
      for (const [k, v] of sub.partM.entries()) partM.set(k, v);
      for (const [k, v] of sub.compM.entries()) compM.set(k, v);
    }
    return { outM, newM, partM, compM };
  };

  const toTotals = (
    outM: Map<string, CalendarLeadRecord>,
    newM: Map<string, CalendarLeadRecord>,
    partM: Map<string, CalendarLeadRecord>,
    compM: Map<string, CalendarCompletedRecord>,
  ): CalendarSummaryTotals => {
    const c = createEmptySummaryTotals();
    for (const r of outM.values()) addOutstandingToCounts(c, r);
    c.newLeads = newM.size;
    c.completed = compM.size;
    c.totalUniqueLeads = partM.size;
    return c;
  };

  const makeNode = (
    userId: string,
    children: CalendarEmployeeBreakdownNode[] = [],
    isDirectAgent = false,
  ): CalendarEmployeeBreakdownNode => {
    const u = byId.get(userId);
    const role: UserRole = u?.role || (userId === caller.id ? caller.role : 'SALES');
    const name = u?.name || (userId === caller.id ? caller.name : 'Employee');
    const chain = resolveSupervisorChainForUser(userId, byId);

    const pOut = new Map<string, CalendarLeadRecord>();
    for (const r of outByOwner.get(userId) || []) pOut.set(r.enquiryId, r);
    const pNew = new Map<string, CalendarLeadRecord>();
    for (const r of newByOwner.get(userId) || []) pNew.set(r.enquiryId, r);
    const pPart = new Map<string, CalendarLeadRecord>();
    for (const r of partByOwner.get(userId) || []) pPart.set(r.enquiryId, r);
    const pComp = new Map<string, CalendarCompletedRecord>();
    for (const r of compByActor.get(userId) || []) pComp.set(r.taskId, r);

    const tOut = new Map(pOut);
    const tNew = new Map(pNew);
    const tPart = new Map(pPart);
    const tComp = new Map(pComp);
    for (const ch of children) {
      const sub = collectSubtreeMaps(ch);
      for (const [k, v] of sub.outM.entries()) tOut.set(k, v);
      for (const [k, v] of sub.newM.entries()) tNew.set(k, v);
      for (const [k, v] of sub.partM.entries()) tPart.set(k, v);
      for (const [k, v] of sub.compM.entries()) tComp.set(k, v);
    }

    return {
      employeeId: userId,
      employeeName: name,
      role,
      managerId: chain.manager && chain.manager.id !== userId ? chain.manager.id : u?.managerId || null,
      teamLeaderId: chain.teamLeader && chain.teamLeader.id !== userId ? chain.teamLeader.id : null,
      isDirectAgent,
      isActive: u?.isActive !== false,
      personalCounts: toTotals(pOut, pNew, pPart, pComp),
      teamCounts: toTotals(tOut, tNew, tPart, tComp),
      uniqueEnquiryIdsCount: tPart.size,
      hasChildren: children.length > 0,
      children,
    };
  };

  if (authScope.scope === 'my') {
    return authScope.callerId ? [makeNode(authScope.callerId, [], false)] : [];
  }

  const effectiveUsers = authScope.effectiveOwnerIds
    .map((id) => byId.get(id))
    .filter((u): u is DirectoryUserNode => Boolean(u))
    .sort((a, b) => a.name.localeCompare(b.name));

  const sortNodes = (nodes: CalendarEmployeeBreakdownNode[]) =>
    nodes.sort(
      (a, b) =>
        b.teamCounts.totalUniqueLeads + b.teamCounts.totalOutstanding - (a.teamCounts.totalUniqueLeads + a.teamCounts.totalOutstanding) ||
        a.employeeName.localeCompare(b.employeeName),
    );

  if (caller.role === 'TEAM_LEADER') {
    return sortNodes(effectiveUsers.filter((u) => u.role === 'SALES').map((u) => makeNode(u.id, [], true)));
  }

  if (caller.role === 'MANAGER') {
    const placed = new Set<string>();
    const roots: CalendarEmployeeBreakdownNode[] = [];
    for (const tl of effectiveUsers.filter((u) => u.role === 'TEAM_LEADER')) {
      const childAgents = sortNodes(
        effectiveUsers
          .filter((u) => u.role === 'SALES' && u.managerId === tl.id)
          .map((sa) => { placed.add(sa.id); return makeNode(sa.id, [], false); }),
      );
      placed.add(tl.id);
      roots.push(makeNode(tl.id, childAgents, false));
    }
    for (const sa of effectiveUsers) {
      if (sa.role === 'SALES' && !placed.has(sa.id)) {
        placed.add(sa.id);
        roots.push(makeNode(sa.id, [], true));
      }
    }
    return sortNodes(roots);
  }

  const placed = new Set<string>();
  const roots: CalendarEmployeeBreakdownNode[] = [];
  for (const mgr of effectiveUsers.filter((u) => u.role === 'MANAGER')) {
    const mgrChildren: CalendarEmployeeBreakdownNode[] = [];
    for (const tl of effectiveUsers.filter((u) => u.role === 'TEAM_LEADER' && u.managerId === mgr.id)) {
      const nestedAgents = sortNodes(
        effectiveUsers
          .filter((u) => u.role === 'SALES' && u.managerId === tl.id)
          .map((sa) => { placed.add(sa.id); return makeNode(sa.id, [], false); }),
      );
      placed.add(tl.id);
      mgrChildren.push(makeNode(tl.id, nestedAgents, false));
    }
    for (const sa of effectiveUsers.filter((u) => u.role === 'SALES' && u.managerId === mgr.id && !placed.has(u.id))) {
      placed.add(sa.id);
      mgrChildren.push(makeNode(sa.id, [], true));
    }
    placed.add(mgr.id);
    roots.push(makeNode(mgr.id, sortNodes(mgrChildren), false));
  }
  for (const tl of effectiveUsers.filter((u) => u.role === 'TEAM_LEADER' && !placed.has(u.id))) {
    const nestedAgents = sortNodes(
      effectiveUsers
        .filter((u) => u.role === 'SALES' && u.managerId === tl.id && !placed.has(u.id))
        .map((sa) => { placed.add(sa.id); return makeNode(sa.id, [], false); }),
    );
    placed.add(tl.id);
    roots.push(makeNode(tl.id, nestedAgents, false));
  }
  for (const sa of effectiveUsers) {
    if (sa.role === 'SALES' && !placed.has(sa.id)) {
      placed.add(sa.id);
      roots.push(makeNode(sa.id, [], true));
    }
  }
  for (const u of effectiveUsers) {
    if ((u.role === 'ADMIN' || u.role === 'MARKETING_MANAGER') && !placed.has(u.id)) {
      const hasAny =
        (outByOwner.get(u.id) || []).length > 0 ||
        (newByOwner.get(u.id) || []).length > 0 ||
        (partByOwner.get(u.id) || []).length > 0 ||
        (compByActor.get(u.id) || []).length > 0;
      if (hasAny) {
        placed.add(u.id);
        roots.push(makeNode(u.id, [], false));
      }
    }
  }
  return sortNodes(roots);
}

// ---------------------------------------------------------------------------
// Styled Calendar Excel Export Builder
// ---------------------------------------------------------------------------

const CALENDAR_EXPORT_HEADERS = [
  'Sr. No.', 'Scheduled Date', 'Scheduled Time', 'Customer Name', 'Mobile',
  'Interested Property', 'Budget', 'Current Stage', 'Latest Interaction',
  'Follow-up Status', 'Assigned Employee', 'Team Leader', 'Reporting Manager', 'Latest Remark',
] as const;

const CALENDAR_COL_WIDTHS = [8, 15, 13, 24, 17, 24, 18, 22, 20, 15, 22, 20, 20, 40];

function buildCalendarWorkbookBuffer(records: CalendarLeadRecord[]): Buffer {
  const ws: xlsx.WorkSheet = {};
  CALENDAR_EXPORT_HEADERS.forEach((h, c) => {
    ws[xlsx.utils.encode_cell({ r: 0, c })] = { t: 's', v: h };
  });

  records.forEach((rec, idx) => {
    const r = idx + 1;
    const statusLabel =
      rec.followUpStatus === 'NEW_LEAD'
        ? 'New Lead'
        : rec.followUpStatus === 'PENDING'
          ? 'Pending'
          : rec.followUpStatus === 'TODAY'
            ? "Today's"
            : rec.followUpStatus === 'FUTURE'
              ? 'Future'
              : rec.followUpStatus === 'COMPLETED'
                ? 'Completed'
                : 'Historical';

    const dateParts = rec.scheduledDate.split('-');
    const formattedDate =
      dateParts.length === 3 ? `${dateParts[2]}-${dateParts[1]}-${dateParts[0]}` : rec.scheduledDate;

    setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 0 }), idx + 1, '0');
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 1 }), sanitizeExcelText(formattedDate));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 2 }), sanitizeExcelText(rec.scheduledTime));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 3 }), sanitizeExcelText(rec.customerName));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 4 }), sanitizeExcelText(rec.mobile, { isMobile: true }));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 5 }), sanitizeExcelText(rec.projectName));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 6 }), sanitizeExcelText(rec.budget));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 7 }), sanitizeExcelText(rec.currentStageLabel));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 8 }), sanitizeExcelText(rec.latestInteractionLabel));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 9 }), sanitizeExcelText(statusLabel));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 10 }), sanitizeExcelText(rec.assignedToName));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 11 }), sanitizeExcelText(rec.teamLeaderName));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 12 }), sanitizeExcelText(rec.managerName));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 13 }), sanitizeExcelText(rec.latestRemark));
  });

  ws['!ref'] = xlsx.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: records.length, c: CALENDAR_EXPORT_HEADERS.length - 1 },
  });
  ws['!cols'] = CALENDAR_COL_WIDTHS.map((wch) => ({ wch }));
  ws['!autofilter'] = { ref: ws['!ref'] };

  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, 'Follow-up Calendar');
  const rawBuffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="6">` +
    `<font><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FFDC2626"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FF2563EB"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FF15803D"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FF7C3AED"/><name val="Calibri"/></font>` +
    `</fonts>` +
    `<fills count="8">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/><bgColor indexed="64"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFFEF2F2"/><bgColor indexed="64"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFEFF6FF"/><bgColor indexed="64"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF0FDF4"/><bgColor indexed="64"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF5F3FF"/><bgColor indexed="64"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>` +
    `<border><left style="thin"><color rgb="FFE2E8F0"/></left><right style="thin"><color rgb="FFE2E8F0"/></right><top style="thin"><color rgb="FFE2E8F0"/></top><bottom style="thin"><color rgb="FFE2E8F0"/></bottom><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="9">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    `<xf numFmtId="49" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="2" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="3" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="4" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="5" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

  const rowStatusXf = new Map<number, number>();
  records.forEach((rec, idx) => {
    rowStatusXf.set(
      idx + 2,
      rec.followUpStatus === 'PENDING' ? 5 : rec.followUpStatus === 'TODAY' ? 6 : rec.followUpStatus === 'FUTURE' ? 7 : rec.followUpStatus === 'NEW_LEAD' ? 8 : 2,
    );
  });

  const entries = readZipEntries(rawBuffer).map((entry) => {
    if (entry.name === 'xl/styles.xml') return replaceZipEntryXml(entry, stylesXml);
    if (entry.name === 'xl/worksheets/sheet1.xml') {
      let xml = readZipEntryXml(entry);
      const sheetViews =
        `<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`;
      if (/<sheetViews[\s\S]*?<\/sheetViews>/.test(xml)) xml = xml.replace(/<sheetViews[\s\S]*?<\/sheetViews>/, sheetViews);
      else if (/<dimension[^>]*\/>/.test(xml)) xml = xml.replace(/(<dimension[^>]*\/>)/, `$1${sheetViews}`);
      xml = xml.replace(/<row r="1"([^>]*?)>/, (_m, attrs: string) => `<row r="1"${attrs.replace(/\s*(?:ht|customHeight)="[^"]*"/g, '')} ht="26" customHeight="1">`);
      xml = xml.replace(/<c r="([A-Z]+)(\d+)"([^>]*?)(\/>|>[\s\S]*?<\/c>)/g, (_full, col: string, rowStr: string, rawAttrs: string, tail: string) => {
        const rowNum = Number(rowStr);
        const attrs = rawAttrs.replace(/\s*s="\d+"/, '');
        let xf = rowNum % 2 === 1 ? 3 : 2;
        if (rowNum === 1) xf = 1;
        else if (col === 'E') xf = 4;
        else if (col === 'J') xf = rowStatusXf.get(rowNum) ?? 2;
        return `<c r="${col}${rowStr}" s="${xf}"${attrs}${tail}`;
      });
      return replaceZipEntryXml(entry, xml);
    }
    return entry;
  });

  return writeZipEntries(entries);
}

// ---------------------------------------------------------------------------
// Public CalendarService
// ---------------------------------------------------------------------------

export class CalendarService {
  async getSummary(caller: AuthUser, input: CalendarQueryInput) {
    const ds = await loadCalendarDataset(caller, input);
    const totals = createEmptySummaryTotals();
    const daysMap = new Map<string, CalendarDayBucket>();

    const ensureDay = (dk: string): CalendarDayBucket => {
      let day = daysMap.get(dk);
      if (!day) {
        day = {
          dateKey: dk,
          totalOutstanding: 0,
          newLeads: 0,
          pending: 0,
          today: 0,
          future: 0,
          completed: 0,
          uniqueLeads: 0,
          activities: 0,
          stages: {},
          sortedStages: [],
        };
        daysMap.set(dk, day);
      }
      return day;
    };

    for (const rec of ds.outstandingRecords) {
      addOutstandingToCounts(totals, rec);
      addOutstandingToCounts(ensureDay(rec.scheduledDate), rec);
    }
    for (const rec of ds.newLeadRecords) {
      totals.newLeads += 1;
      ensureDay(rec.createdAtDate || rec.scheduledDate).newLeads += 1;
    }
    for (const rec of ds.completedRecords) {
      totals.completed += 1;
      ensureDay(rec.completedDate).completed += 1;
    }

    // Populate daily unique participating leads & stage breakdowns
    for (const [dk, dm] of ds.dailyParticipatingByDate.entries()) {
      const day = ensureDay(dk);
      day.uniqueLeads = dm.size;
      day.activities = ds.dailyActivityCounts.get(dk) || 0;
      const stageCounts: Record<string, number> = {};
      for (const rec of dm.values()) {
        const code = ds.stageMode === 'historical' ? rec.historicalStageCode : rec.currentStageCode;
        if (!code || code === 'UNAVAILABLE') continue;
        stageCounts[code] = (stageCounts[code] || 0) + 1;
      }
      day.stages = stageCounts;
      day.sortedStages = Object.entries(stageCounts)
        .map(([stageCode, count]) => ({
          stageCode,
          label: STAGE_LABEL_BY_CODE.get(stageCode) || stageCode,
          count,
        }))
        .sort((a, b) => b.count - a.count || (STAGE_ORDER_BY_CODE.get(a.stageCode) || 99) - (STAGE_ORDER_BY_CODE.get(b.stageCode) || 99));
    }

    totals.totalUniqueLeads = ds.participatingRecords.length;
    totals.totalActivities = ds.totalActivities;
    totals.unresolvedCount = ds.unresolvedCount;

    const { stageSummary, rejectionReasons } = buildStageSummaryAndRejectionReasons(
      ds.participatingRecords,
      ds.stageMode,
    );

    const days = Array.from(daysMap.values()).sort((a, b) => a.dateKey.localeCompare(b.dateKey));

    return {
      scope: ds.authScope.scope,
      stageMode: ds.stageMode,
      permissions: ds.authScope.perms,
      range: {
        startDate: ds.startDateKey,
        endDate: ds.endDateKey,
        todayKey: ds.todayKey,
        timeZone: ds.timeZone,
        evaluatedAt: ds.now.toISOString(),
        nowMinuteOfDay: ds.nowParts.minuteOfDay,
        currentTimeLabel: formatMinutesTo12Hour(ds.nowParts.minuteOfDay),
      },
      totals,
      stageSummary,
      rejectionReasons,
      days,
      filterOptions: ds.authScope.filterOptions,
    };
  }

  async getStageBreakdown(caller: AuthUser, input: CalendarQueryInput) {
    const ds = await loadCalendarDataset(caller, input);
    const rows = buildStageEmployeeBreakdown(ds.participatingRecords, ds.stageMode);
    return {
      scope: ds.authScope.scope,
      stageMode: ds.stageMode,
      permissions: ds.authScope.perms,
      range: {
        startDate: ds.startDateKey,
        endDate: ds.endDateKey,
        todayKey: ds.todayKey,
        timeZone: ds.timeZone,
        evaluatedAt: ds.now.toISOString(),
      },
      totalUniqueLeads: ds.participatingRecords.length,
      stages: rows,
    };
  }

  async getSchedule(caller: AuthUser, input: CalendarQueryInput) {
    const ds = await loadCalendarDataset(caller, input);
    const totals = createEmptySummaryTotals();
    const groupMap = new Map<string, CalendarTimeGroup>();

    for (const rec of ds.outstandingRecords) {
      addOutstandingToCounts(totals, rec);
      let group = groupMap.get(rec.timeGroupKey);
      if (!group) {
        group = {
          timeKey: rec.timeGroupKey,
          label: rec.isAnytime ? 'Anytime' : rec.scheduledTime,
          isAnytime: rec.isAnytime,
          sortMinutes: rec.timeSortMinutes,
          counts: createEmptyCalendarCounts(),
          leads: [],
        };
        groupMap.set(rec.timeGroupKey, group);
      }
      addOutstandingToCounts(group.counts, rec);
      group.leads.push(rec);
    }
    totals.newLeads = ds.newLeadRecords.length;
    totals.completed = ds.completedRecords.length;
    totals.totalUniqueLeads = ds.participatingRecords.length;
    totals.totalActivities = ds.totalActivities;

    const groups = Array.from(groupMap.values()).sort((a, b) => a.sortMinutes - b.sortMinutes);

    return {
      scope: ds.authScope.scope,
      stageMode: ds.stageMode,
      permissions: ds.authScope.perms,
      range: {
        startDate: ds.startDateKey,
        endDate: ds.endDateKey,
        selectedDate: input.selectedDate?.trim() || ds.startDateKey,
        todayKey: ds.todayKey,
        timeZone: ds.timeZone,
        evaluatedAt: ds.now.toISOString(),
        nowMinuteOfDay: ds.nowParts.minuteOfDay,
        currentTimeLabel: formatMinutesTo12Hour(ds.nowParts.minuteOfDay),
      },
      totals,
      groups,
    };
  }

  async getEmployees(caller: AuthUser, input: CalendarQueryInput) {
    const ds = await loadCalendarDataset(caller, input);
    const totals = createEmptySummaryTotals();
    for (const rec of ds.outstandingRecords) addOutstandingToCounts(totals, rec);
    totals.newLeads = ds.newLeadRecords.length;
    totals.completed = ds.completedRecords.length;
    totals.totalUniqueLeads = ds.participatingRecords.length;
    totals.totalActivities = ds.totalActivities;

    const employees = buildEmployeeHierarchyTree(
      caller,
      ds.authScope,
      ds.outstandingRecords,
      ds.newLeadRecords,
      ds.completedRecords,
      ds.participatingRecords,
    );

    return {
      scope: ds.authScope.scope,
      stageMode: ds.stageMode,
      permissions: ds.authScope.perms,
      range: {
        startDate: ds.startDateKey,
        endDate: ds.endDateKey,
        todayKey: ds.todayKey,
        timeZone: ds.timeZone,
        evaluatedAt: ds.now.toISOString(),
      },
      totals,
      employees,
    };
  }

  private selectLeadSet(ds: LoadedCalendarDataset): CalendarLeadRecord[] {
    if (ds.statusFilter === 'NEW_LEAD') return ds.newLeadRecords;
    if (
      ds.statusFilter === 'OUTSTANDING' ||
      ds.statusFilter === 'PENDING' ||
      ds.statusFilter === 'TODAY' ||
      ds.statusFilter === 'FUTURE'
    ) {
      return ds.outstandingRecords;
    }
    // ALL_RECORDS: return unique participating leads (already filtered by stage/reason/search!)
    return ds.participatingRecords;
  }

  async getLeads(caller: AuthUser, input: CalendarQueryInput) {
    const ds = await loadCalendarDataset(caller, input);
    const totals = createEmptySummaryTotals();
    for (const rec of ds.outstandingRecords) addOutstandingToCounts(totals, rec);
    totals.newLeads = ds.newLeadRecords.length;
    totals.completed = ds.completedRecords.length;
    totals.totalUniqueLeads = ds.participatingRecords.length;
    totals.totalActivities = ds.totalActivities;

    const selectedRecords = this.selectLeadSet(ds);
    const page = Math.max(1, Number(input.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(input.limit) || 25));
    const total = selectedRecords.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const startIdx = (page - 1) * limit;
    const leads = selectedRecords.slice(startIdx, startIdx + limit);

    return {
      scope: ds.authScope.scope,
      stageMode: ds.stageMode,
      permissions: ds.authScope.perms,
      range: {
        startDate: ds.startDateKey,
        endDate: ds.endDateKey,
        todayKey: ds.todayKey,
        timeZone: ds.timeZone,
        evaluatedAt: ds.now.toISOString(),
      },
      totals,
      leads,
      enquiryIds: selectedRecords.map((r) => r.enquiryId),
      pagination: { page, limit, total, totalPages },
    };
  }

  async getCompletedHistory(caller: AuthUser, input: CalendarQueryInput) {
    const ds = await loadCalendarDataset(caller, input);
    const page = Math.max(1, Number(input.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(input.limit) || 25));
    const total = ds.completedRecords.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const startIdx = (page - 1) * limit;
    const items = ds.completedRecords.slice(startIdx, startIdx + limit);

    return {
      scope: ds.authScope.scope,
      permissions: ds.authScope.perms,
      range: {
        startDate: ds.startDateKey,
        endDate: ds.endDateKey,
        todayKey: ds.todayKey,
        timeZone: ds.timeZone,
        evaluatedAt: ds.now.toISOString(),
      },
      total,
      items,
      taskIds: ds.completedRecords.map((r) => r.taskId),
      pagination: { page, limit, total, totalPages },
    };
  }

  async exportExcel(caller: AuthUser, input: CalendarQueryInput): Promise<{
    buffer: Buffer;
    filename: string;
    count: number;
  }> {
    const ds = await loadCalendarDataset(caller, input);
    const recordsToExport = this.selectLeadSet(ds);
    const buffer = buildCalendarWorkbookBuffer(recordsToExport);
    const scopeLabel = ds.authScope.scope === 'my' ? 'My' : 'AllTeam';
    const rangeLabel =
      ds.startDateKey === ds.endDateKey
        ? ds.startDateKey
        : `${ds.startDateKey}_to_${ds.endDateKey}`;
    const filename = `Neuways_Calendar_${scopeLabel}_${rangeLabel}_${formatIstFilenameDate(ds.now)}.xlsx`;
    return { buffer, filename, count: recordsToExport.length };
  }
}

export const calendarService = new CalendarService();
