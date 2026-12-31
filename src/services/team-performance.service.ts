import mongoose, { Types } from 'mongoose';
import {
  Enquiry,
  FollowUpOutcome,
} from '../models/enquiry.model.js';
import {
  ActivityType,
  EnquiryActivity,
} from '../models/enquiry-activity.model.js';
import {
  AssignmentActorRole,
  AssignmentSourceType,
  LeadAssignmentHistory,
} from '../models/lead-assignment-history.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { UserRole } from '../models/user.model.js';
import { AuthUser } from '../types/auth.types.js';
import {
  authorizeTargetEmployeeAccess,
  canCallerAccessLeadDetails,
  DirectoryUserNode,
  HierarchyScopeResolution,
  resolveCallerHierarchyScope,
  resolveSubordinateTree,
  resolveSupervisorChainForUser,
} from './hierarchy-auth.service.js';
import {
  classifyFollowUpBucket,
  CrmPeriodBounds,
  CrmPeriodPreset,
  extractScheduleDateKey,
  normalizeReportPeriod,
  resolveCrmCalendarPeriodBounds,
} from '../utils/followUpSchedule.js';
import {
  NewLeadEligibilityError,
  findHistoricallyProcessedEnquiryIds,
  isEnquiryDocEligibleForNewLeads,
} from '../utils/newLeadEligibility.js';
import { isUnconfirmedAutomationEnquiryDoc } from './enquiry.service.js';
import {
  buildStageTaskStateMap,
  isTerminalOrRejectedLead,
  LeadStageTaskState,
  resolveCurrentOperationalStage,
} from '../utils/currentStageResolver.js';

export class TeamPerformanceHttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'TeamPerformanceHttpError';
    this.statusCode = statusCode;
  }
}

export type TeamPerformanceViewMode = 'personal' | 'team';

export interface AssignmentBreakdownRowDto {
  key: string;
  assignedById: string | null;
  assignedByName: string;
  assignedByRole: AssignmentActorRole | 'SELF';
  assignmentSource: AssignmentSourceType;
  leadCount: number;
  percentage: number;
  metricType: 'ASSIGNMENT_SOURCE';
  filterValue: string;
}

export interface LeadAttributionMetricsDto {
  totalLeadsCreatedByEmployee: number;
  totalCurrentlyAssignedLeads: number;
  leadsCreatedAndAssignedToSelf: number;
  leadsAssignedByAdmin: number;
  leadsAssignedByManager: number;
  leadsAssignedByTeamLeader: number;
  leadsAssignedByOtherUsers: number;
  leadsAssignedAutomatically: number;
  leadsReceivedThroughReassignment: number;
  leadsTransferredToOtherEmployees: number;
  currentlyActiveLeads: number;
  closedLeads: number;
  historicalAssignmentEvents: number;
  unknownLegacyAssignmentSources: number;
  periodAssignedLeadsReceived: number;
}

export interface LeadPerformanceSummaryDto {
  totalHandledInPeriod: number;
  currentlyActiveLeads: number;
  closedLeads: number;
  dealDone: number;
  dealLost: number;
  conversionRate: number;
  conversionNumerator: number;
  conversionDenominator: number;
  conversionFormula: string;
  conversionDenominatorLabel: string;
  lastActivityAt: string | null;
}

export interface FollowUpAndActivityMetricsDto {
  totalFollowUpActivities: number;
  uniqueLeadsFollowedUp: number;
  leadsUpdated: number;
  totalUpdateActivities: number;
  newLeadsNotContacted: number;
  pendingFollowUps: number;
  overdueFollowUps: number;
  todaysFollowUps: number;
  futureFollowUps: number;
  completedFollowUps: number;
  rescheduledFollowUps: number;
  connectedCalls: number;
  noAnswer: number;
  switchedOff: number;
  callbackRequested: number;
  detailsShared: number;
  whatsappActivities: number;
  emailActivities: number;
  meetingScheduled: number;
  meetingCompleted: number;
  siteVisitPlanned: number;
  siteVisitCompleted: number;
  negotiation: number;
  dealDone: number;
  dealLost: number;
  notInterested: number;
  junkLeads: number;
  rejectedLeads: number;
  bookedOutside: number;
  doNotContact: number;
  otherOutcomes: number;
}

export interface StageBreakdownMetricsDto {
  currentInventoryTotal: number;
  currentStages: {
    newLead: number;
    connected: number;
    detailsShared: number;
    meetingPlan: number;
    meetingDone: number;
    siteVisitPlan: number;
    siteVisitCompleted: number;
    negotiation: number;
    dealDone: number;
    dealLost: number;
    notInterested: number;
    junk: number;
    rejected: number;
    bookedOutside: number;
    bookedBySomeone: number;
    dnc: number;
    otherOutcomes: number;
  };
  historicalMilestones: {
    connected: number;
    detailsShared: number;
    meetingScheduled: number;
    meetingDone: number;
    siteVisitPlanned: number;
    siteVisitCompleted: number;
    negotiation: number;
    dealDone: number;
  };
}

export interface TeamPerformanceEmployeeRowDto {
  employeeId: string;
  employeeCode: string;
  name: string;
  email: string;
  role: UserRole;
  isActive: boolean;
  reportingManagerId: string | null;
  reportingManagerName: string | null;
  reportingTeamLeaderId: string | null;
  reportingTeamLeaderName: string | null;
  totalCurrentlyAssignedLeads: number;
  selfCreatedLeads: number;
  newLeads: number;
  followUpLeads: number;
  updatedLeads: number;
  pendingFollowUps: number;
  todaysFollowUps: number;
  futureFollowUps: number;
  connected: number;
  detailsShared: number;
  meetingPlanned: number;
  siteVisitPlanned: number;
  meetingDone: number;
  siteVisitDone: number;
  dealDoneCurrent: number;
  rejected: number;
  dncCount: number;
  otherExcludedCount: number;
  rejectedBreakdown: {
    junk: number;
    notInterested: number;
    dealLost: number;
    bookedOther: number;
    bookedBySomeone: number;
    legacyRejected: number;
  };
  meetingScheduled: number;
  siteVisitScheduled: number;
  negotiation: number;
  dealDone: number;
  dealLost: number;
  conversionRate: number;
  conversionNumerator: number;
  conversionDenominator: number;
  lastActivityAt: string | null;
}

export interface EmployeeSnapshotDto {
  scopeMemberCount: number;
  assignmentBreakdown: AssignmentBreakdownRowDto[];
  attributionMetrics: LeadAttributionMetricsDto;
  performanceSummary: LeadPerformanceSummaryDto;
  followUpAndActivity: FollowUpAndActivityMetricsDto;
  stageBreakdown: StageBreakdownMetricsDto;
}

export interface EmployeeDetailsResponseDto {
  period: {
    preset: CrmPeriodPreset;
    label: string;
    timeZone: string;
    startDateKey?: string;
    endDateKey?: string;
    rangeStart?: string;
    rangeEnd?: string;
  };
  viewMode: TeamPerformanceViewMode;
  canToggleTeamView: boolean;
  employee: {
    id: string;
    employeeCode: string;
    name: string;
    email: string;
    phone: string | null;
    role: UserRole;
    isActive: boolean;
    isTeamActive: boolean;
    createdAt: string | null;
    reportingManager: { id: string; name: string; role: UserRole } | null;
    reportingTeamLeader: { id: string; name: string; role: UserRole } | null;
    directSubordinateCount: number;
    totalSubordinateCount: number;
  };
  personal: EmployeeSnapshotDto;
  team: (EmployeeSnapshotDto & {
    subordinates: TeamPerformanceEmployeeRowDto[];
  }) | null;
}

export interface DrilldownLeadRowDto {
  leadId: string;
  customerName: string;
  mobile: string | null;
  projectName: string | null;
  leadSource: string | null;
  createdById: string | null;
  createdByName: string;
  assignedById: string | null;
  assignedByName: string;
  assignedByRole: string;
  assignmentSource: string;
  assignedToId: string | null;
  assignedToName: string;
  assignmentDate: string | null;
  currentStage: string;
  currentStageLabel?: string;
  parentCategory?: 'PIPELINE' | 'WON' | 'REJECTED' | 'DNC';
  isRejected?: boolean;
  rejectionReasonCode?: string | null;
  leadStatus: string;
  statusLabel?: string;
  lastFollowUpAt: string | null;
  lastFollowUpOutcome: string | null;
  lastUpdatedByName: string | null;
  nextFollowUpDate: string | null;
  nextFollowUpTime: string | null;
  dealCompletionAt?: string | null;
  dealCompletionDate?: string | null;
  dealCompletionTime?: string | null;
  dealSubmittedAt?: string | null;
  latestRemark: string | null;
  canViewWorkflow: boolean;
  isAccessRestricted: boolean;
  matchedActivityCount?: number;
  matchedActivities?: Array<{
    activityId: string;
    type: string;
    outcome: string | null;
    purpose: string | null;
    note: string;
    performedByName: string;
    createdAt: string;
  }>;
}

export interface EmployeeTimelineEventDto {
  id: string;
  category: 'ASSIGNMENT' | 'ACTIVITY';
  eventType: string;
  leadId: string | null;
  customerName: string;
  projectName: string | null;
  actorName: string;
  actorRole: string;
  targetEmployeeName: string | null;
  previousEmployeeName: string | null;
  assignmentSource: string | null;
  assignmentMethod: string | null;
  outcome: string | null;
  purpose: string | null;
  note: string;
  timestamp: string;
  canViewWorkflow: boolean;
  isAccessRestricted: boolean;
}

export interface TeamListQueryParams {
  period?: string;
  startDate?: string;
  endDate?: string;
  role?: string;
  employeeId?: string;
  search?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}

export interface EmployeeDetailsQueryParams {
  period?: string;
  startDate?: string;
  endDate?: string;
  viewMode?: string;
}

export interface DrilldownQueryParams {
  period?: string;
  startDate?: string;
  endDate?: string;
  viewMode?: string;
  metricType: string;
  filterValue?: string;
  search?: string;
  stage?: string;
  page?: number;
  limit?: number;
}

export interface HistoryQueryParams {
  period?: string;
  startDate?: string;
  endDate?: string;
  viewMode?: string;
  type?: 'ALL' | 'ASSIGNMENT' | 'ACTIVITY';
  page?: number;
  limit?: number;
}

const PERIOD_LABELS: Record<CrmPeriodPreset, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  week: 'This Week',
  last_week: 'Last Week',
  month: 'This Month',
  last_month: 'Last Month',
  custom: 'Custom Range',
  all: 'All Time',
  '7d': 'Last 7 Days',
};

const ACTIVITY_UPDATE_EXCLUDE_TYPES: ActivityType[] = ['ASSIGNMENT_CHANGED'];

const FOLLOW_UP_TRACKABLE_ACTIVITY_TYPES: ActivityType[] = [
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
];

const MANUAL_OUTCOME_FILTER_MAP: Record<string, FollowUpOutcome[]> = {
  CONNECTED: ['CONNECTED'],
  NO_ANSWER: ['NO_ANSWER'],
  SWITCHED_OFF: ['SWITCHED_OFF'],
  CALLBACK: ['CALL_BACK_REQUESTED'],
  DETAILS_SHARED: ['DETAILS_SHARED'],
  MEETING_SCHEDULED: ['MEETING_SCHEDULED'],
  MEETING_COMPLETED: ['MEETING_DONE'],
  SITE_VISIT_PLANNED: ['SITE_VISIT_PLANNED'],
  SITE_VISIT_COMPLETED: ['SITE_VISIT_COMPLETED'],
  NEGOTIATION: ['NEGOTIATION'],
  DEAL_DONE: ['DEAL_DONE'],
  DEAL_LOST: ['DEAL_LOST'],
  NOT_INTERESTED: ['NOT_INTERESTED'],
  JUNK: ['JUNK'],
  BOOKED_OUTSIDE: ['BOOKED_OUTER_SIDE'],
  OTHER: ['OTHER'],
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

const toObjectIds = (ids: string[]): Types.ObjectId[] =>
  ids.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));

const formatEmployeeCode = (id: string): string =>
  `EMP-${id.slice(-6).toUpperCase()}`;

const emptyFollowUpMetrics = (): FollowUpAndActivityMetricsDto => ({
  totalFollowUpActivities: 0,
  uniqueLeadsFollowedUp: 0,
  leadsUpdated: 0,
  totalUpdateActivities: 0,
  newLeadsNotContacted: 0,
  pendingFollowUps: 0,
  overdueFollowUps: 0,
  todaysFollowUps: 0,
  futureFollowUps: 0,
  completedFollowUps: 0,
  rescheduledFollowUps: 0,
  connectedCalls: 0,
  noAnswer: 0,
  switchedOff: 0,
  callbackRequested: 0,
  detailsShared: 0,
  whatsappActivities: 0,
  emailActivities: 0,
  meetingScheduled: 0,
  meetingCompleted: 0,
  siteVisitPlanned: 0,
  siteVisitCompleted: 0,
  negotiation: 0,
  dealDone: 0,
  dealLost: 0,
  notInterested: 0,
  junkLeads: 0,
  rejectedLeads: 0,
  bookedOutside: 0,
  doNotContact: 0,
  otherOutcomes: 0,
});

const emptyStageMetrics = (): StageBreakdownMetricsDto => ({
  currentInventoryTotal: 0,
  currentStages: {
    newLead: 0,
    connected: 0,
    detailsShared: 0,
    meetingPlan: 0,
    meetingDone: 0,
    siteVisitPlan: 0,
    siteVisitCompleted: 0,
    negotiation: 0,
    dealDone: 0,
    dealLost: 0,
    notInterested: 0,
    junk: 0,
    rejected: 0,
    bookedOutside: 0,
    bookedBySomeone: 0,
    dnc: 0,
    otherOutcomes: 0,
  },
  historicalMilestones: {
    connected: 0,
    detailsShared: 0,
    meetingScheduled: 0,
    meetingDone: 0,
    siteVisitPlanned: 0,
    siteVisitCompleted: 0,
    negotiation: 0,
    dealDone: 0,
  },
});

const isLeadJunk = (lead: {
  rejection?: { closureType?: string; reason?: string } | null;
  lastFollowUpOutcome?: string | null;
}): boolean =>
  lead.rejection?.closureType === 'JUNK' ||
  lead.lastFollowUpOutcome === 'JUNK' ||
  (typeof lead.rejection?.reason === 'string' &&
    lead.rejection.reason.toLowerCase().includes('junk'));

/**
 * Thin wrapper delegating to the single canonical operational stage resolver
 * (`src/utils/currentStageResolver.ts`) so Team Performance and Marketing Manager
 * share identical current-stage logic without drift.
 */
function classifyCurrentStageBucket(
  lead: Parameters<typeof resolveCurrentOperationalStage>[0],
  isUntouchedNewLead?: boolean,
  taskState?: LeadStageTaskState
): keyof StageBreakdownMetricsDto['currentStages'] {
  return resolveCurrentOperationalStage(lead, {
    isUntouchedNewLead,
    taskState,
  }).bucket;
}

function resolveEffectiveCurrentStageDisplay(
  lead: Parameters<typeof resolveCurrentOperationalStage>[0],
  isUntouchedNewLead?: boolean,
  taskState?: LeadStageTaskState
): string {
  return resolveCurrentOperationalStage(lead, {
    isUntouchedNewLead,
    taskState,
  }).stageCode;
}

function isDateWithinBounds(value: unknown, bounds: CrmPeriodBounds): boolean {
  if (bounds.period === 'all' || !bounds.rangeStart || !bounds.rangeEnd) return true;
  if (!value) return false;
  const dt = value instanceof Date ? value : new Date(String(value));
  if (isNaN(dt.getTime())) return false;
  return dt >= bounds.rangeStart && dt <= bounds.rangeEnd;
}

function buildDateFilter(field: string, bounds: CrmPeriodBounds): Record<string, unknown> {
  if (bounds.period === 'all' || !bounds.rangeStart || !bounds.rangeEnd) return {};
  return {
    [field]: {
      $gte: bounds.rangeStart,
      $lte: bounds.rangeEnd,
    },
  };
}

function resolvePeriodContext(
  period?: string,
  startDate?: string,
  endDate?: string
): {
  bounds: CrmPeriodBounds;
  label: string;
  formula: string;
  denominatorLabel: string;
} {
  const preset = normalizeReportPeriod(period || 'all');
  const bounds = resolveCrmCalendarPeriodBounds(preset, {
    startDateStr: startDate,
    endDateStr: endDate,
  });
  const formula = 'Confirmed Deals / Eligible Assigned Leads (excl. Junk) × 100';
  const denominatorLabel =
    bounds.period === 'all'
      ? 'All Currently Assigned Non-Junk Leads'
      : 'Period Assigned or Lifecycle-Resolved Non-Junk Leads';

  return {
    bounds,
    label: PERIOD_LABELS[bounds.period] || 'Selected Period',
    formula,
    denominatorLabel,
  };
}

/**
 * Resolves effective assignment attribution metadata for an existing lead document,
 * explicitly returning UNKNOWN_LEGACY when historical assigner info is absent
 * (never substituting createdById as assignedBy).
 */
function resolveLeadCurrentAttributionKey(
  lead: {
    assignedTo?: unknown;
    assignedBy?: unknown;
    assignedByName?: string | null;
    assignedByRole?: string | null;
    assignmentSource?: string | null;
    assignmentMethod?: string | null;
  },
  byId: Map<string, DirectoryUserNode>
): {
  key: string;
  assignedById: string | null;
  assignedByName: string;
  assignedByRole: AssignmentActorRole | 'SELF';
  assignmentSource: AssignmentSourceType;
  filterValue: string;
} {
  const assigneeId = toIdStr(lead.assignedTo);
  const rawAssignedById = toIdStr(lead.assignedBy);
  const rawSource = lead.assignmentSource as AssignmentSourceType | undefined;
  const rawMethod = lead.assignmentMethod;
  const rawRole = lead.assignedByRole as AssignmentActorRole | undefined;

  if (
    rawSource === 'AUTOMATIC' ||
    rawRole === 'SYSTEM' ||
    rawMethod === 'ROUND_ROBIN' ||
    rawMethod === 'AUTO' ||
    rawMethod === 'SYSTEM'
  ) {
    return {
      key: 'AUTOMATIC::SYSTEM',
      assignedById: null,
      assignedByName: 'System (Automatic)',
      assignedByRole: 'SYSTEM',
      assignmentSource: 'AUTOMATIC',
      filterValue: 'AUTOMATIC',
    };
  }

  if (rawAssignedById) {
    const actorNode = byId.get(rawAssignedById);
    const resolvedName =
      (lead.assignedByName && lead.assignedByName.trim()) ||
      actorNode?.name ||
      'Authorized User';
    const resolvedRole: AssignmentActorRole =
      rawRole && ['ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'].includes(rawRole)
        ? rawRole
        : actorNode?.role || 'SALES';

    const isSelf =
      rawSource === 'SELF' || (Boolean(assigneeId) && rawAssignedById === assigneeId);

    const assignmentSource: AssignmentSourceType = isSelf
      ? 'SELF'
      : rawSource && ['ADMIN', 'MANAGER', 'TEAM_LEADER', 'OTHER_USER'].includes(rawSource)
      ? rawSource
      : resolvedRole === 'ADMIN'
      ? 'ADMIN'
      : resolvedRole === 'MANAGER'
      ? 'MANAGER'
      : resolvedRole === 'TEAM_LEADER'
      ? 'TEAM_LEADER'
      : 'OTHER_USER';

    return {
      key: `${assignmentSource}::${rawAssignedById}`,
      assignedById: rawAssignedById,
      assignedByName: resolvedName,
      assignedByRole: isSelf ? 'SELF' : resolvedRole,
      assignmentSource,
      filterValue: isSelf ? `SELF:${rawAssignedById}` : `USER:${rawAssignedById}:${assignmentSource}`,
    };
  }

  if (rawSource === 'SELF' && assigneeId) {
    const selfNode = byId.get(assigneeId);
    return {
      key: `SELF::${assigneeId}`,
      assignedById: assigneeId,
      assignedByName:
        (lead.assignedByName && lead.assignedByName.trim()) || selfNode?.name || 'Self',
      assignedByRole: 'SELF',
      assignmentSource: 'SELF',
      filterValue: `SELF:${assigneeId}`,
    };
  }

  if (rawRole === 'MANAGER' || rawRole === 'TEAM_LEADER' || rawRole === 'ADMIN') {
    const name = (lead.assignedByName && lead.assignedByName.trim()) || `${rawRole} (Legacy)`;
    const src: AssignmentSourceType = rawRole;
    return {
      key: `${src}::NAME::${name}`,
      assignedById: null,
      assignedByName: name,
      assignedByRole: rawRole,
      assignmentSource: src,
      filterValue: `LEGACY_ROLE:${src}`,
    };
  }

  return {
    key: 'UNKNOWN_LEGACY::UNKNOWN',
    assignedById: null,
    assignedByName: 'Unknown / Legacy',
    assignedByRole: 'UNKNOWN',
    assignmentSource: 'UNKNOWN_LEGACY',
    filterValue: 'UNKNOWN_LEGACY',
  };
}

function isDealInBounds(
  lead: { dealDone?: { isConfirmed?: boolean; confirmedAt?: Date | string } | null; createdAt?: Date | string },
  bounds: CrmPeriodBounds
): boolean {
  if (!lead.dealDone?.isConfirmed) return false;
  if (bounds.period === 'all') return true;
  return isDateWithinBounds(lead.dealDone.confirmedAt || lead.createdAt, bounds);
}

function isDealLostInBounds(
  lead: {
    status?: string;
    lastFollowUpOutcome?: string;
    rejection?: { closureType?: string; rejectedAt?: Date | string };
    updatedAt?: Date | string;
    createdAt?: Date | string;
  },
  bounds: CrmPeriodBounds
): boolean {
  const isLost =
    lead.status === 'CLOSED' &&
    (lead.rejection?.closureType === 'DEAL_LOST' || lead.lastFollowUpOutcome === 'DEAL_LOST');
  if (!isLost) return false;
  if (bounds.period === 'all') return true;
  return isDateWithinBounds(lead.rejection?.rejectedAt || lead.updatedAt || lead.createdAt, bounds);
}

function isLeadEligibleDenominatorInBounds(
  lead: {
    status?: string;
    assignedAt?: Date | string | null;
    createdAt?: Date | string;
    updatedAt?: Date | string;
    lastFollowUpOutcome?: string | null;
    dealDone?: { isConfirmed?: boolean; confirmedAt?: Date | string } | null;
    rejection?: { closureType?: string; reason?: string; rejectedAt?: Date | string } | null;
  },
  bounds: CrmPeriodBounds
): boolean {
  if (isLeadJunk(lead)) return false;
  if (bounds.period === 'all') return true;
  if (isDealInBounds(lead, bounds)) return true;
  if (lead.status === 'CLOSED' && isDateWithinBounds(lead.rejection?.rejectedAt || lead.updatedAt || lead.createdAt, bounds)) {
    return true;
  }
  return isDateWithinBounds(lead.assignedAt || lead.createdAt, bounds);
}

export class TeamPerformanceService {
  /**
   * Computes aggregated performance rows via MongoDB aggregation pipelines (with
   * clean fallback when running under unit test mocks lacking .aggregate).
   */
  private async computeBatchMetricsForEmployees(
    employeeGroups: Map<string, string[]>,
    bounds: CrmPeriodBounds,
    byId: Map<string, DirectoryUserNode>
  ): Promise<Map<string, EmployeeSnapshotDto>> {
    const resultMap = new Map<string, EmployeeSnapshotDto>();
    const allOwnerIds = Array.from(
      new Set<string>(Array.from(employeeGroups.values()).flat())
    );
    const ownerObjectIds = toObjectIds(allOwnerIds);
    const now = new Date();

    if (ownerObjectIds.length === 0) {
      for (const key of employeeGroups.keys()) {
        resultMap.set(key, this.buildEmptySnapshot(0, bounds));
      }
      return resultMap;
    }

    const canUseAggregate =
      mongoose.connection.readyState === 1 &&
      Boolean((mongoose.connection as any).db) &&
      !(mongoose.connection as any).db?.mock &&
      typeof Enquiry.aggregate === 'function';

    if (canUseAggregate) {
      return this.computeBatchMetricsViaMongoAggregate(
        employeeGroups,
        ownerObjectIds,
        bounds,
        now,
        byId
      );
    }

    return this.computeBatchMetricsViaQueryFallback(
      employeeGroups,
      ownerObjectIds,
      bounds,
      now,
      byId
    );
  }

  private buildEmptySnapshot(
    scopeMemberCount: number,
    bounds: CrmPeriodBounds
  ): EmployeeSnapshotDto {
    const formula = 'Confirmed Deals / Eligible Assigned Leads (excl. Junk) × 100';
    const denominatorLabel =
      bounds.period === 'all'
        ? 'All Currently Assigned Non-Junk Leads'
        : 'Period Assigned or Lifecycle-Resolved Non-Junk Leads';

    return {
      scopeMemberCount,
      assignmentBreakdown: [],
      attributionMetrics: {
        totalLeadsCreatedByEmployee: 0,
        totalCurrentlyAssignedLeads: 0,
        leadsCreatedAndAssignedToSelf: 0,
        leadsAssignedByAdmin: 0,
        leadsAssignedByManager: 0,
        leadsAssignedByTeamLeader: 0,
        leadsAssignedByOtherUsers: 0,
        leadsAssignedAutomatically: 0,
        leadsReceivedThroughReassignment: 0,
        leadsTransferredToOtherEmployees: 0,
        currentlyActiveLeads: 0,
        closedLeads: 0,
        historicalAssignmentEvents: 0,
        unknownLegacyAssignmentSources: 0,
        periodAssignedLeadsReceived: 0,
      },
      performanceSummary: {
        totalHandledInPeriod: 0,
        currentlyActiveLeads: 0,
        closedLeads: 0,
        dealDone: 0,
        dealLost: 0,
        conversionRate: 0,
        conversionNumerator: 0,
        conversionDenominator: 0,
        conversionFormula: formula,
        conversionDenominatorLabel: denominatorLabel,
        lastActivityAt: null,
      },
      followUpAndActivity: emptyFollowUpMetrics(),
      stageBreakdown: emptyStageMetrics(),
    };
  }

  private async computeBatchMetricsViaMongoAggregate(
    employeeGroups: Map<string, string[]>,
    ownerObjectIds: Types.ObjectId[],
    bounds: CrmPeriodBounds,
    now: Date,
    byId: Map<string, DirectoryUserNode>
  ): Promise<Map<string, EmployeeSnapshotDto>> {
    const createdMatch: Record<string, unknown> = {
      createdById: { $in: ownerObjectIds },
      ...buildDateFilter('createdAt', bounds),
    };

    const activityMatch: Record<string, unknown> = {
      performedBy: { $in: ownerObjectIds },
      isSystem: { $ne: true },
      actorRole: { $ne: 'SYSTEM' },
      ...buildDateFilter('createdAt', bounds),
    };

    const historyPeriodFilter = buildDateFilter('assignedAt', bounds);
    const receivedHistoryMatch: Record<string, unknown> = {
      assignedTo: { $in: ownerObjectIds },
      ...historyPeriodFilter,
    };
    const transferredOutMatch: Record<string, unknown> = {
      previousAssignedTo: { $in: ownerObjectIds },
      assignmentType: { $in: ['REASSIGNMENT', 'TRANSFER', 'UNASSIGNMENT'] },
      ...historyPeriodFilter,
    };

    const [
      currentLeadSummaries,
      createdCounts,
      activeTasks,
      activityFacets,
      receivedHistoryCounts,
      transferredOutCounts,
    ] = await Promise.all([
      Enquiry.find({ assignedTo: { $in: ownerObjectIds } })
        .select(
          '_id assignedTo assignedBy assignedByName assignedByRole assignmentSource assignmentType assignmentMethod assignedAt createdById status isActive isDoNotContact currentStage lastFollowUpOutcome lastFollowUpAt nextFollowUpDate nextFollowUpTime qualification journeyProgress journeyMilestones negotiation dealDone rejection meetingPlan siteVisitPlan leadOrigin automationMetadata source unassignedReason createdAt updatedAt'
        )
        .lean(),
      Enquiry.aggregate<{ _id: Types.ObjectId; count: number }>([
        { $match: createdMatch },
        { $group: { _id: '$createdById', count: { $sum: 1 } } },
      ]),
      this.runHistoryQuery(() =>
        FollowUpTask.find({
          assignedTo: { $in: ownerObjectIds },
          status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] },
        })
          .select('_id enquiryId assignedTo status purpose followUpDate followUpTime createdAt')
          .lean(),
      ),
      this.runHistoryQuery(() =>
        EnquiryActivity.aggregate<{
          _id: {
            performedBy: Types.ObjectId;
            type: ActivityType;
            outcome: string | null;
            purpose: string | null;
          };
          count: number;
          enquiryIds: Array<Types.ObjectId | null>;
          maxCreatedAt: Date;
        }>([
          { $match: activityMatch },
          {
            $group: {
              _id: {
                performedBy: '$performedBy',
                type: '$type',
                outcome: { $ifNull: ['$outcome', null] },
                purpose: { $ifNull: ['$purpose', null] },
              },
              count: { $sum: 1 },
              enquiryIds: { $addToSet: '$enquiryId' },
              maxCreatedAt: { $max: '$createdAt' },
            },
          },
        ]),
      ),
      LeadAssignmentHistory.aggregate<{
        _id: {
          assignedTo: Types.ObjectId;
          assignmentType: string;
        };
        count: number;
      }>([
        { $match: receivedHistoryMatch },
        {
          $group: {
            _id: {
              assignedTo: '$assignedTo',
              assignmentType: '$assignmentType',
            },
            count: { $sum: 1 },
          },
        },
      ]),
      LeadAssignmentHistory.aggregate<{
        _id: Types.ObjectId;
        count: number;
      }>([
        { $match: transferredOutMatch },
        {
          $match: {
            $expr: { $ne: ['$previousAssignedTo', '$assignedTo'] },
          },
        },
        { $group: { _id: '$previousAssignedTo', count: { $sum: 1 } } },
      ]),
    ]);

    const leadObjIds = toObjectIds(
      currentLeadSummaries.map((l: any) => toIdStr(l._id) || '').filter(Boolean)
    );
    const stageTasks = leadObjIds.length > 0
      ? await this.runHistoryQuery(() =>
          FollowUpTask.find({
            enquiryId: { $in: leadObjIds },
            purpose: { $in: ['MEETING', 'SITE_VISIT'] },
          })
            .select('_id enquiryId assignedTo purpose status followUpDate followUpTime createdAt')
            .lean(),
        )
      : [];

    return this.assembleGroupSnapshots(
      employeeGroups,
      currentLeadSummaries,
      createdCounts.map((c) => [toIdStr(c._id) || '', c.count] as const),
      activeTasks,
      stageTasks,
      activityFacets,
      receivedHistoryCounts,
      transferredOutCounts.map((c) => [toIdStr(c._id) || '', c.count] as const),
      bounds,
      now,
      byId
    );
  }

  private async computeBatchMetricsViaQueryFallback(
    employeeGroups: Map<string, string[]>,
    ownerObjectIds: Types.ObjectId[],
    bounds: CrmPeriodBounds,
    now: Date,
    byId: Map<string, DirectoryUserNode>
  ): Promise<Map<string, EmployeeSnapshotDto>> {
    const ownerIdStrings = new Set(ownerObjectIds.map((o) => o.toString()));

    const findLean = async (model: any, filter: Record<string, unknown>) => {
      let q = model.find(filter);
      if (typeof q?.lean === 'function') q = q.lean();
      return (await q) || [];
    };

    const [leads, createdLeads, tasks, activities, histories] = await Promise.all([
      findLean(Enquiry, { assignedTo: { $in: ownerObjectIds } }),
      findLean(Enquiry, { createdById: { $in: ownerObjectIds } }),
      this.runHistoryQuery(() =>
        findLean(FollowUpTask, {
          assignedTo: { $in: ownerObjectIds },
          status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] },
        }),
      ),
      this.runHistoryQuery(() =>
        findLean(EnquiryActivity, { performedBy: { $in: ownerObjectIds } }),
      ),
      findLean(LeadAssignmentHistory, {}),
    ]);

    const createdMap = new Map<string, number>();
    for (const doc of createdLeads) {
      const cid = toIdStr(doc.createdById);
      if (!cid || !ownerIdStrings.has(cid)) continue;
      if (!isDateWithinBounds(doc.createdAt, bounds)) continue;
      createdMap.set(cid, (createdMap.get(cid) || 0) + 1);
    }

    const activityFacetMap = new Map<
      string,
      {
        _id: {
          performedBy: Types.ObjectId;
          type: ActivityType;
          outcome: string | null;
          purpose: string | null;
        };
        count: number;
        enquiryIdSet: Set<string>;
        maxCreatedAt: Date;
      }
    >();

    for (const act of activities) {
      if (act.isSystem === true || act.actorRole === 'SYSTEM') continue;
      const pid = toIdStr(act.performedBy);
      if (!pid || !ownerIdStrings.has(pid)) continue;
      if (!isDateWithinBounds(act.createdAt, bounds)) continue;

      const type = act.type as ActivityType;
      const outcome = act.outcome ? String(act.outcome) : null;
      const purpose = act.purpose ? String(act.purpose) : null;
      const k = `${pid}::${type}::${outcome || ''}::${purpose || ''}`;
      let entry = activityFacetMap.get(k);
      if (!entry) {
        entry = {
          _id: {
            performedBy: new Types.ObjectId(pid),
            type,
            outcome,
            purpose,
          },
          count: 0,
          enquiryIdSet: new Set<string>(),
          maxCreatedAt: new Date(act.createdAt || now),
        };
        activityFacetMap.set(k, entry);
      }
      entry.count += 1;
      const eid = toIdStr(act.enquiryId);
      if (eid) entry.enquiryIdSet.add(eid);
      const actDate = new Date(act.createdAt || 0);
      if (!isNaN(actDate.getTime()) && actDate > entry.maxCreatedAt) {
        entry.maxCreatedAt = actDate;
      }
    }

    const receivedMap = new Map<
      string,
      { _id: { assignedTo: Types.ObjectId; assignmentType: string }; count: number }
    >();
    const transferredMap = new Map<string, number>();

    for (const h of histories) {
      if (!isDateWithinBounds(h.assignedAt || h.createdAt, bounds)) continue;
      const toId = toIdStr(h.assignedTo);
      const prevId = toIdStr(h.previousAssignedTo);
      if (toId && ownerIdStrings.has(toId)) {
        const key = `${toId}::${h.assignmentType || 'MANUAL_ASSIGNMENT'}`;
        const existing = receivedMap.get(key) || {
          _id: {
            assignedTo: new Types.ObjectId(toId),
            assignmentType: h.assignmentType || 'MANUAL_ASSIGNMENT',
          },
          count: 0,
        };
        existing.count += 1;
        receivedMap.set(key, existing);
      }
      if (
        prevId &&
        ownerIdStrings.has(prevId) &&
        prevId !== toId &&
        ['REASSIGNMENT', 'TRANSFER', 'UNASSIGNMENT'].includes(h.assignmentType)
      ) {
        transferredMap.set(prevId, (transferredMap.get(prevId) || 0) + 1);
      }
    }

    const activityFacets = Array.from(activityFacetMap.values()).map((e) => ({
      _id: e._id,
      count: e.count,
      enquiryIds: Array.from(e.enquiryIdSet).map((id) => new Types.ObjectId(id)),
      maxCreatedAt: e.maxCreatedAt,
    }));

    const leadObjIds = toObjectIds(
      leads.map((l: any) => toIdStr(l._id) || '').filter(Boolean)
    );
    const stageTasks = leadObjIds.length > 0
      ? await this.runHistoryQuery(() =>
          findLean(FollowUpTask, {
            enquiryId: { $in: leadObjIds },
            purpose: { $in: ['MEETING', 'SITE_VISIT'] },
          }),
        )
      : [];

    return this.assembleGroupSnapshots(
      employeeGroups,
      leads,
      Array.from(createdMap.entries()),
      tasks,
      stageTasks,
      activityFacets,
      Array.from(receivedMap.values()),
      Array.from(transferredMap.entries()),
      bounds,
      now,
      byId
    );
  }

  private async runHistoryQuery<T>(fn: () => PromiseLike<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof TeamPerformanceHttpError) throw err;
      if (err instanceof NewLeadEligibilityError) {
        throw new TeamPerformanceHttpError(err.statusCode, err.message);
      }
      throw new TeamPerformanceHttpError(
        503,
        'Unable to verify follow-up history right now. Please try again.',
      );
    }
  }

  private async resolveUntouchedNewLeadIdSet(leads: any[]): Promise<Set<string>> {
    const candidateIds: string[] = [];
    for (const lead of leads) {
      if (
        !isEnquiryDocEligibleForNewLeads(lead, {
          isUnconfirmedAutomation: isUnconfirmedAutomationEnquiryDoc,
        })
      ) {
        continue;
      }
      const lid = toIdStr(lead?._id ?? lead?.id);
      if (lid) candidateIds.push(lid);
    }
    const eligibleSet = new Set<string>(candidateIds);
    if (candidateIds.length === 0) return eligibleSet;

    try {
      const processedIds = await findHistoricallyProcessedEnquiryIds(
        candidateIds,
        { EnquiryActivity, FollowUpTask },
      );
      for (const pid of processedIds) {
        eligibleSet.delete(pid);
      }
    } catch (err) {
      if (err instanceof NewLeadEligibilityError) {
        throw new TeamPerformanceHttpError(err.statusCode, err.message);
      }
      throw new TeamPerformanceHttpError(
        503,
        'Unable to verify New Leads follow-up history right now. Please try again.',
      );
    }
    return eligibleSet;
  }

  private async assembleGroupSnapshots(
    employeeGroups: Map<string, string[]>,
    currentLeads: any[],
    createdEntries: ReadonlyArray<readonly [string, number]>,
    activeTasks: any[],
    stageTasks: any[],
    activityFacets: Array<{
      _id: {
        performedBy: Types.ObjectId;
        type: ActivityType;
        outcome: string | null;
        purpose: string | null;
      };
      count: number;
      enquiryIds: Array<Types.ObjectId | null>;
      maxCreatedAt: Date;
    }>,
    receivedHistoryCounts: Array<{
      _id: { assignedTo: Types.ObjectId; assignmentType: string };
      count: number;
    }>,
    transferredOutEntries: ReadonlyArray<readonly [string, number]>,
    bounds: CrmPeriodBounds,
    now: Date,
    byId: Map<string, DirectoryUserNode>
  ): Promise<Map<string, EmployeeSnapshotDto>> {
    const newLeadEligibleIds = await this.resolveUntouchedNewLeadIdSet(currentLeads);
    const resultMap = new Map<string, EmployeeSnapshotDto>();
    const timeZone = bounds.timeZone;

    const leadsByOwner = new Map<string, any[]>();
    const leadMapById = new Map<string, any>();
    for (const lead of currentLeads) {
      const ownerId = toIdStr(lead.assignedTo);
      const lid = toIdStr(lead._id);
      if (lid) leadMapById.set(lid, lead);
      if (!ownerId) continue;
      const arr = leadsByOwner.get(ownerId) || [];
      arr.push(lead);
      leadsByOwner.set(ownerId, arr);
    }
    const stageTaskStateByLeadId = buildStageTaskStateMap(stageTasks, leadMapById);

    const createdByUser = new Map<string, number>();
    for (const [uid, cnt] of createdEntries) {
      if (uid) createdByUser.set(uid, (createdByUser.get(uid) || 0) + cnt);
    }

    const transferredByUser = new Map<string, number>();
    for (const [uid, cnt] of transferredOutEntries) {
      if (uid) transferredByUser.set(uid, (transferredByUser.get(uid) || 0) + cnt);
    }

    const tasksByOwner = new Map<string, any[]>();
    for (const task of activeTasks) {
      const uid = toIdStr(task.assignedTo);
      if (!uid) continue;
      const arr = tasksByOwner.get(uid) || [];
      arr.push(task);
      tasksByOwner.set(uid, arr);
    }

    const activitiesByUser = new Map<string, typeof activityFacets>();
    for (const facet of activityFacets) {
      const uid = toIdStr(facet._id.performedBy);
      if (!uid) continue;
      const arr = activitiesByUser.get(uid) || [];
      arr.push(facet);
      activitiesByUser.set(uid, arr);
    }

    const historyByUser = new Map<
      string,
      Array<{ assignmentType: string; count: number }>
    >();
    for (const h of receivedHistoryCounts) {
      const uid = toIdStr(h._id.assignedTo);
      if (!uid) continue;
      const arr = historyByUser.get(uid) || [];
      arr.push({ assignmentType: h._id.assignmentType, count: h.count });
      historyByUser.set(uid, arr);
    }

    for (const [groupKey, rawMemberIds] of employeeGroups.entries()) {
      const uniqueMemberIds = Array.from(new Set(rawMemberIds));
      const snapshot = this.buildEmptySnapshot(uniqueMemberIds.length, bounds);

      // Deduplicated leads owned across the group
      const groupLeadMap = new Map<string, any>();
      for (const mid of uniqueMemberIds) {
        for (const lead of leadsByOwner.get(mid) || []) {
          const lid = toIdStr(lead._id);
          if (lid) groupLeadMap.set(lid, lead);
        }
      }
      const groupLeads = Array.from(groupLeadMap.values());

      // Breakdown & Attribution Aggregation
      const breakdownMap = new Map<
        string,
        {
          assignedById: string | null;
          assignedByName: string;
          assignedByRole: AssignmentActorRole | 'SELF';
          assignmentSource: AssignmentSourceType;
          leadCount: number;
          filterValue: string;
        }
      >();

      let selfCreatedFromSameGroupTotal = 0;
      for (const mid of uniqueMemberIds) {
        selfCreatedFromSameGroupTotal += createdByUser.get(mid) || 0;
        snapshot.attributionMetrics.leadsTransferredToOtherEmployees +=
          transferredByUser.get(mid) || 0;
        for (const h of historyByUser.get(mid) || []) {
          snapshot.attributionMetrics.historicalAssignmentEvents += h.count;
          snapshot.attributionMetrics.periodAssignedLeadsReceived += h.count;
          if (h.assignmentType === 'REASSIGNMENT' || h.assignmentType === 'TRANSFER') {
            snapshot.attributionMetrics.leadsReceivedThroughReassignment += h.count;
          }
        }
      }
      snapshot.attributionMetrics.totalLeadsCreatedByEmployee =
        selfCreatedFromSameGroupTotal;

      let eligibleCohortCount = 0;
      let dealDoneCount = 0;
      let dealLostCount = 0;
      let outstandingMeetingCount = 0;
      let outstandingSiteVisitCount = 0;

      // Group pending/today/future follow-up schedule buckets
      const activeTaskByLeadId = new Map<
        string,
        { bucket: 'PENDING' | 'TODAY' | 'FUTURE'; isOverduePriorDay: boolean }
      >();

      const todayKey = bounds.todayKey;

      for (const mid of uniqueMemberIds) {
        for (const t of tasksByOwner.get(mid) || []) {
          const eid = toIdStr(t.enquiryId);
          if (!eid) continue;
          const linkedLead = leadMapById.get(eid);
          if (linkedLead && isTerminalOrRejectedLead(linkedLead)) continue;
          const bucket = classifyFollowUpBucket(t.followUpDate, t.followUpTime, now, timeZone);
          if (!bucket) continue;
          const dateKey = extractScheduleDateKey(t.followUpDate, timeZone) || '';
          const existing = activeTaskByLeadId.get(eid);
          // Prioritize PENDING > TODAY > FUTURE if multiple active tasks somehow exist
          if (
            !existing ||
            (existing.bucket !== 'PENDING' && bucket === 'PENDING') ||
            (existing.bucket === 'FUTURE' && bucket === 'TODAY')
          ) {
            activeTaskByLeadId.set(eid, {
              bucket,
              isOverduePriorDay: bucket === 'PENDING' && Boolean(dateKey && dateKey < todayKey),
            });
          }
        }
      }

      for (const lead of groupLeads) {
        const lid = toIdStr(lead._id) || '';
        const ownerId = toIdStr(lead.assignedTo) || '';
        const creatorId = toIdStr(lead.createdById);

        snapshot.attributionMetrics.totalCurrentlyAssignedLeads += 1;
        if (lead.status === 'ACTIVE') {
          snapshot.attributionMetrics.currentlyActiveLeads += 1;
        } else {
          snapshot.attributionMetrics.closedLeads += 1;
        }

        if (creatorId && ownerId && creatorId === ownerId) {
          snapshot.attributionMetrics.leadsCreatedAndAssignedToSelf += 1;
        }

        const attr = resolveLeadCurrentAttributionKey(lead, byId);
        const existingRow = breakdownMap.get(attr.key) || {
          assignedById: attr.assignedById,
          assignedByName: attr.assignedByName,
          assignedByRole: attr.assignedByRole,
          assignmentSource: attr.assignmentSource,
          leadCount: 0,
          filterValue: attr.filterValue,
        };
        existingRow.leadCount += 1;
        breakdownMap.set(attr.key, existingRow);

        switch (attr.assignmentSource) {
          case 'ADMIN':
            snapshot.attributionMetrics.leadsAssignedByAdmin += 1;
            break;
          case 'MANAGER':
            snapshot.attributionMetrics.leadsAssignedByManager += 1;
            break;
          case 'TEAM_LEADER':
            snapshot.attributionMetrics.leadsAssignedByTeamLeader += 1;
            break;
          case 'SELF':
            // Note: leadsAssignedToSelf tracks manual/self assignments
            break;
          case 'AUTOMATIC':
            snapshot.attributionMetrics.leadsAssignedAutomatically += 1;
            break;
          case 'OTHER_USER':
            snapshot.attributionMetrics.leadsAssignedByOtherUsers += 1;
            break;
          default:
            snapshot.attributionMetrics.unknownLegacyAssignmentSources += 1;
            break;
        }

        const isUntouchedNew = newLeadEligibleIds.has(lid);
        if (isUntouchedNew) {
          snapshot.followUpAndActivity.newLeadsNotContacted += 1;
        }

        // Check schedule bucket for active non-terminal, non-rejected leads
        if (!isTerminalOrRejectedLead(lead)) {
          const taskEntry = activeTaskByLeadId.get(lid);
          if (taskEntry) {
            if (taskEntry.bucket === 'PENDING') {
              snapshot.followUpAndActivity.pendingFollowUps += 1;
              if (taskEntry.isOverduePriorDay) {
                snapshot.followUpAndActivity.overdueFollowUps += 1;
              }
            } else if (taskEntry.bucket === 'TODAY') {
              snapshot.followUpAndActivity.todaysFollowUps += 1;
            } else if (taskEntry.bucket === 'FUTURE') {
              snapshot.followUpAndActivity.futureFollowUps += 1;
            }
          } else if (lead.nextFollowUpDate) {
            const fallbackBucket = classifyFollowUpBucket(
              lead.nextFollowUpDate,
              lead.nextFollowUpTime,
              now,
              timeZone
            );
            if (fallbackBucket === 'PENDING') {
              snapshot.followUpAndActivity.pendingFollowUps += 1;
              const dStr = extractScheduleDateKey(lead.nextFollowUpDate, timeZone) || '';
              if (dStr && dStr < todayKey) {
                snapshot.followUpAndActivity.overdueFollowUps += 1;
              }
            } else if (fallbackBucket === 'TODAY') {
              snapshot.followUpAndActivity.todaysFollowUps += 1;
            } else if (fallbackBucket === 'FUTURE') {
              snapshot.followUpAndActivity.futureFollowUps += 1;
            }
          }
        }

        // Mutually exclusive current stage breakdown + independent outstanding appointment counts
        const resolvedStage = resolveCurrentOperationalStage(lead, {
          isUntouchedNewLead: isUntouchedNew,
          taskState: stageTaskStateByLeadId.get(lid),
        });
        snapshot.stageBreakdown.currentStages[resolvedStage.bucket] += 1;
        // Track individual rejection reasons within the Rejected parent category (without double-counting inventory)
        if (resolvedStage.isRejected) {
          if (resolvedStage.rejectionReasonCode === 'DEAL_LOST') {
            snapshot.stageBreakdown.currentStages.dealLost += 1;
          } else if (resolvedStage.rejectionReasonCode === 'JUNK') {
            snapshot.stageBreakdown.currentStages.junk += 1;
          } else if (resolvedStage.rejectionReasonCode === 'NOT_INTERESTED') {
            snapshot.stageBreakdown.currentStages.notInterested += 1;
          } else if (resolvedStage.rejectionReasonCode === 'BOOKED_OTHER') {
            snapshot.stageBreakdown.currentStages.bookedOutside += 1;
          } else if (resolvedStage.rejectionReasonCode === 'BOOKED_BY_SOMEONE') {
            snapshot.stageBreakdown.currentStages.bookedBySomeone += 1;
          }
        }
        if (resolvedStage.isOutstandingMeeting) outstandingMeetingCount += 1;
        if (resolvedStage.isOutstandingSiteVisit) outstandingSiteVisitCount += 1;
        snapshot.stageBreakdown.currentInventoryTotal += 1;

        // Deal Done / Deal Lost / Conversion Eligible cohort (period-aware)
        if (isDealInBounds(lead, bounds)) dealDoneCount += 1;
        if (isDealLostInBounds(lead, bounds)) dealLostCount += 1;
        if (isLeadEligibleDenominatorInBounds(lead, bounds)) eligibleCohortCount += 1;
      }

      // Build sorted Breakdown Rows whose sum strictly equals totalCurrentlyAssignedLeads
      const totalOwned = snapshot.attributionMetrics.totalCurrentlyAssignedLeads;
      snapshot.assignmentBreakdown = Array.from(breakdownMap.entries())
        .map(([key, row]) => ({
          key,
          assignedById: row.assignedById,
          assignedByName: row.assignedByName,
          assignedByRole: row.assignedByRole,
          assignmentSource: row.assignmentSource,
          leadCount: row.leadCount,
          percentage: totalOwned > 0 ? Number(((row.leadCount / totalOwned) * 100).toFixed(1)) : 0,
          metricType: 'ASSIGNMENT_SOURCE' as const,
          filterValue: row.filterValue,
        }))
        .sort((a, b) => b.leadCount - a.leadCount || a.assignedByName.localeCompare(b.assignedByName));

      // Follow-up & Activity tracking from real manual EnquiryActivity rows
      const followedUpLeadIds = new Set<string>();
      const updatedLeadIds = new Set<string>();
      const milestoneLeadSets = {
        connected: new Set<string>(),
        detailsShared: new Set<string>(),
        meetingScheduled: new Set<string>(),
        meetingDone: new Set<string>(),
        siteVisitPlanned: new Set<string>(),
        siteVisitCompleted: new Set<string>(),
        negotiation: new Set<string>(),
        dealDone: new Set<string>(),
      };

      let maxActivityTime: Date | null = null;

      for (const mid of uniqueMemberIds) {
        for (const facet of activitiesByUser.get(mid) || []) {
          const { type, outcome, purpose } = facet._id;
          const cnt = facet.count;
          const eidStrings = facet.enquiryIds
            .map((eid) => toIdStr(eid))
            .filter((s): s is string => Boolean(s));

          if (facet.maxCreatedAt) {
            const dt = new Date(facet.maxCreatedAt);
            if (!isNaN(dt.getTime()) && (!maxActivityTime || dt > maxActivityTime)) {
              maxActivityTime = dt;
            }
          }

          // Track Update Activities explicitly (`LEAD_UPDATED` or manual non-assignment edits)
          if (type === 'LEAD_UPDATED') {
            snapshot.followUpAndActivity.totalUpdateActivities += cnt;
            eidStrings.forEach((s) => updatedLeadIds.add(s));
            continue;
          }

          if (!ACTIVITY_UPDATE_EXCLUDE_TYPES.includes(type) && FOLLOW_UP_TRACKABLE_ACTIVITY_TYPES.includes(type)) {
            snapshot.followUpAndActivity.totalFollowUpActivities += cnt;
            eidStrings.forEach((s) => followedUpLeadIds.add(s));
          }

          if (type === 'CALL_ATTEMPT' || type === 'WORKFLOW_STAGE_CHANGED') {
            snapshot.followUpAndActivity.completedFollowUps += cnt;
          }
          if (type === 'TASK_STATUS_CHANGED' && purpose === 'RESCHEDULED') {
            snapshot.followUpAndActivity.rescheduledFollowUps += cnt;
          }
          if (type === 'DO_NOT_CONTACT_ENABLED') {
            snapshot.followUpAndActivity.doNotContact += cnt;
          }
          if (type === 'LEAD_REJECTED') {
            snapshot.followUpAndActivity.rejectedLeads += cnt;
          }

          if (purpose === 'WHATSAPP') snapshot.followUpAndActivity.whatsappActivities += cnt;
          if (purpose === 'EMAIL') snapshot.followUpAndActivity.emailActivities += cnt;

          switch (outcome) {
            case 'CONNECTED':
              snapshot.followUpAndActivity.connectedCalls += cnt;
              eidStrings.forEach((s) => milestoneLeadSets.connected.add(s));
              break;
            case 'NO_ANSWER':
              snapshot.followUpAndActivity.noAnswer += cnt;
              break;
            case 'SWITCHED_OFF':
              snapshot.followUpAndActivity.switchedOff += cnt;
              break;
            case 'CALL_BACK_REQUESTED':
              snapshot.followUpAndActivity.callbackRequested += cnt;
              break;
            case 'DETAILS_SHARED':
              snapshot.followUpAndActivity.detailsShared += cnt;
              eidStrings.forEach((s) => milestoneLeadSets.detailsShared.add(s));
              break;
            case 'MEETING_SCHEDULED':
              eidStrings.forEach((s) => milestoneLeadSets.meetingScheduled.add(s));
              break;
            case 'MEETING_DONE':
              snapshot.followUpAndActivity.meetingCompleted += cnt;
              eidStrings.forEach((s) => milestoneLeadSets.meetingDone.add(s));
              break;
            case 'SITE_VISIT_PLANNED':
              eidStrings.forEach((s) => milestoneLeadSets.siteVisitPlanned.add(s));
              break;
            case 'SITE_VISIT_COMPLETED':
              snapshot.followUpAndActivity.siteVisitCompleted += cnt;
              eidStrings.forEach((s) => milestoneLeadSets.siteVisitCompleted.add(s));
              break;
            case 'NEGOTIATION':
              snapshot.followUpAndActivity.negotiation += cnt;
              eidStrings.forEach((s) => milestoneLeadSets.negotiation.add(s));
              break;
            case 'DEAL_DONE':
              snapshot.followUpAndActivity.dealDone += cnt;
              eidStrings.forEach((s) => milestoneLeadSets.dealDone.add(s));
              break;
            case 'DEAL_LOST':
              snapshot.followUpAndActivity.dealLost += cnt;
              break;
            case 'NOT_INTERESTED':
              snapshot.followUpAndActivity.notInterested += cnt;
              break;
            case 'JUNK':
              snapshot.followUpAndActivity.junkLeads += cnt;
              break;
            case 'BOOKED_OUTER_SIDE':
              snapshot.followUpAndActivity.bookedOutside += cnt;
              break;
            case 'OTHER':
              snapshot.followUpAndActivity.otherOutcomes += cnt;
              break;
            default:
              if (type === 'MEETING_PLANNED') {
                eidStrings.forEach((s) => milestoneLeadSets.meetingScheduled.add(s));
              } else if (type === 'MEETING_COMPLETED') {
                snapshot.followUpAndActivity.meetingCompleted += cnt;
                eidStrings.forEach((s) => milestoneLeadSets.meetingDone.add(s));
              } else if (type === 'SITE_VISIT_PLANNED') {
                eidStrings.forEach((s) => milestoneLeadSets.siteVisitPlanned.add(s));
              } else if (type === 'SITE_VISIT_COMPLETED') {
                snapshot.followUpAndActivity.siteVisitCompleted += cnt;
                eidStrings.forEach((s) => milestoneLeadSets.siteVisitCompleted.add(s));
              }
              break;
          }
        }
      }

      snapshot.followUpAndActivity.uniqueLeadsFollowedUp = followedUpLeadIds.size;
      snapshot.followUpAndActivity.leadsUpdated = updatedLeadIds.size;
      // Current outstanding scheduled meetings / site visits are independent from
      // currentStages.meetingPlan / siteVisitPlan (cancelled appointments keep stage
      // but are strictly excluded from outstanding counts) and from historicalMilestones.
      snapshot.followUpAndActivity.meetingScheduled = outstandingMeetingCount;
      snapshot.followUpAndActivity.siteVisitPlanned = outstandingSiteVisitCount;

      // Historical milestones reached across unique leads
      snapshot.stageBreakdown.historicalMilestones = {
        connected: milestoneLeadSets.connected.size,
        detailsShared: milestoneLeadSets.detailsShared.size,
        meetingScheduled: milestoneLeadSets.meetingScheduled.size,
        meetingDone: milestoneLeadSets.meetingDone.size,
        siteVisitPlanned: milestoneLeadSets.siteVisitPlanned.size,
        siteVisitCompleted: milestoneLeadSets.siteVisitCompleted.size,
        negotiation: milestoneLeadSets.negotiation.size,
        dealDone: milestoneLeadSets.dealDone.size,
      };

      const denominator = Math.max(eligibleCohortCount, dealDoneCount);
      snapshot.performanceSummary = {
        totalHandledInPeriod:
          bounds.period === 'all' ? totalOwned : eligibleCohortCount,
        currentlyActiveLeads: snapshot.attributionMetrics.currentlyActiveLeads,
        closedLeads: snapshot.attributionMetrics.closedLeads,
        dealDone: dealDoneCount,
        dealLost: dealLostCount,
        conversionNumerator: dealDoneCount,
        conversionDenominator: denominator,
        conversionRate:
          denominator > 0
            ? Number(((dealDoneCount / denominator) * 100).toFixed(1))
            : 0,
        conversionFormula:
          'Confirmed Deals / Eligible Assigned Leads (excl. Junk) × 100',
        conversionDenominatorLabel:
          bounds.period === 'all'
            ? 'All Currently Assigned Non-Junk Leads'
            : 'Period Assigned or Lifecycle-Resolved Non-Junk Leads',
        lastActivityAt: maxActivityTime ? maxActivityTime.toISOString() : null,
      };

      resultMap.set(groupKey, snapshot);
    }

    return resultMap;
  }

  private buildEmployeeRowFromSnapshot(
    node: DirectoryUserNode,
    snapshot: EmployeeSnapshotDto,
    byId: Map<string, DirectoryUserNode>
  ): TeamPerformanceEmployeeRowDto {
    const chain = resolveSupervisorChainForUser(node.id, byId);
    const manager =
      chain.manager && chain.manager.id !== node.id ? chain.manager : null;
    const tl =
      chain.teamLeader && chain.teamLeader.id !== node.id ? chain.teamLeader : null;

    const cs = snapshot.stageBreakdown.currentStages;
    const knownRejectedReasons =
      cs.junk + cs.notInterested + cs.dealLost + cs.bookedOutside + cs.bookedBySomeone;
    const legacyRejected = Math.max(0, cs.rejected - knownRejectedReasons);

    return {
      employeeId: node.id,
      employeeCode: formatEmployeeCode(node.id),
      name: node.name,
      email: node.email,
      role: node.role,
      isActive: node.isActive,
      reportingManagerId: manager?.id || null,
      reportingManagerName: manager?.name || null,
      reportingTeamLeaderId: tl?.id || null,
      reportingTeamLeaderName: tl?.name || null,
      totalCurrentlyAssignedLeads: snapshot.attributionMetrics.totalCurrentlyAssignedLeads,
      selfCreatedLeads: snapshot.attributionMetrics.totalLeadsCreatedByEmployee,
      newLeads: cs.newLead,
      followUpLeads: cs.connected + cs.detailsShared + cs.otherOutcomes,
      updatedLeads: snapshot.followUpAndActivity.leadsUpdated,
      pendingFollowUps: snapshot.followUpAndActivity.pendingFollowUps,
      todaysFollowUps: snapshot.followUpAndActivity.todaysFollowUps,
      futureFollowUps: snapshot.followUpAndActivity.futureFollowUps,
      connected: cs.connected,
      detailsShared: cs.detailsShared,
      meetingPlanned: cs.meetingPlan,
      siteVisitPlanned: cs.siteVisitPlan,
      meetingDone: cs.meetingDone,
      siteVisitDone: cs.siteVisitCompleted,
      dealDoneCurrent: cs.dealDone,
      rejected: cs.rejected,
      dncCount: cs.dnc,
      otherExcludedCount: cs.otherOutcomes,
      rejectedBreakdown: {
        junk: cs.junk,
        notInterested: cs.notInterested,
        dealLost: cs.dealLost,
        bookedOther: cs.bookedOutside,
        bookedBySomeone: cs.bookedBySomeone,
        legacyRejected,
      },
      meetingScheduled: cs.meetingPlan,
      siteVisitScheduled: cs.siteVisitPlan,
      negotiation: cs.negotiation,
      dealDone: snapshot.performanceSummary.dealDone,
      dealLost: snapshot.performanceSummary.dealLost,
      conversionRate: snapshot.performanceSummary.conversionRate,
      conversionNumerator: snapshot.performanceSummary.conversionNumerator,
      conversionDenominator: snapshot.performanceSummary.conversionDenominator,
      lastActivityAt: snapshot.performanceSummary.lastActivityAt,
    };
  }

  /**
   * GET /api/v1/team-performance/employees
   * Lists hierarchy-authorized employees with 19 columns, sorting, search & pagination.
   */
  async getTeamPerformanceList(
    caller: AuthUser,
    params: TeamListQueryParams
  ): Promise<{
    period: {
      preset: CrmPeriodPreset;
      label: string;
      timeZone: string;
      startDateKey?: string;
      endDateKey?: string;
      rangeStart?: string;
      rangeEnd?: string;
    };
    formula: { formula: string; numeratorLabel: string; denominatorLabel: string };
    employees: TeamPerformanceEmployeeRowDto[];
    summary: {
      totalEmployees: number;
      totalCurrentlyAssignedLeads: number;
      totalSelfCreatedLeads: number;
      totalUpdatedLeads: number;
      totalPendingFollowUps: number;
      totalDealDone: number;
      totalDealLost: number;
      overallConversionRate: number;
    };
    filterOptions: {
      roles: UserRole[];
      employees: Array<{ id: string; name: string; role: UserRole; managerId: string | null }>;
    };
    pagination: {
      total: number;
      page: number;
      limit: number;
      totalPages: number;
    };
  }> {
    if (caller.role === 'SALES') {
      throw new TeamPerformanceHttpError(
        403,
        'Access denied: Sales Agents cannot view Team Performance listings.'
      );
    }
    if (caller.role === 'MARKETING_MANAGER') {
      throw new TeamPerformanceHttpError(
        403,
        'Access denied: Use the dedicated Marketing Manager Team Performance API.'
      );
    }

    const periodCtx = resolvePeriodContext(params.period, params.startDate, params.endDate);
    const scope = await resolveCallerHierarchyScope(caller, {
      includeInactiveForAdmin: true,
    });

    const authorizedNodes = scope.visibleEmployeeIds
      .map((id) => scope.byId.get(id))
      .filter((n): n is DirectoryUserNode => Boolean(n));

    const availableRoles = Array.from(
      new Set<UserRole>(authorizedNodes.map((n) => n.role))
    );

    const filterEmployeeOptions = authorizedNodes
      .map((n) => ({
        id: n.id,
        name: n.name,
        role: n.role,
        managerId: n.managerId,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    let filteredNodes = authorizedNodes;

    if (params.role && params.role !== 'ALL') {
      const targetRole = params.role.toUpperCase() as UserRole;
      filteredNodes = filteredNodes.filter((n) => n.role === targetRole);
    }

    if (params.employeeId && params.employeeId !== 'ALL') {
      if (!Types.ObjectId.isValid(params.employeeId)) {
        throw new TeamPerformanceHttpError(400, 'Invalid employeeId filter.');
      }
      if (!scope.visibleEmployeeIds.includes(params.employeeId)) {
        throw new TeamPerformanceHttpError(
          403,
          'Access denied: Filtered employee is outside your hierarchy.'
        );
      }
      filteredNodes = filteredNodes.filter((n) => n.id === params.employeeId);
    }

    if (params.search && params.search.trim()) {
      const term = params.search.trim().toLowerCase();
      filteredNodes = filteredNodes.filter(
        (n) =>
          n.name.toLowerCase().includes(term) ||
          n.email.toLowerCase().includes(term) ||
          formatEmployeeCode(n.id).toLowerCase().includes(term)
      );
    }

    const employeeGroups = new Map<string, string[]>();
    for (const node of filteredNodes) {
      employeeGroups.set(node.id, [node.id]);
    }

    const snapshots = await this.computeBatchMetricsForEmployees(
      employeeGroups,
      periodCtx.bounds,
      scope.byId
    );

    const allRows = filteredNodes.map((node) => {
      const snap =
        snapshots.get(node.id) || this.buildEmptySnapshot(1, periodCtx.bounds);
      return this.buildEmployeeRowFromSnapshot(node, snap, scope.byId);
    });

    // Summary across all matching filtered rows (before pagination)
    const totals = allRows.reduce(
      (acc, r) => {
        acc.totalCurrentlyAssignedLeads += r.totalCurrentlyAssignedLeads;
        acc.totalSelfCreatedLeads += r.selfCreatedLeads;
        acc.totalUpdatedLeads += r.updatedLeads;
        acc.totalPendingFollowUps += r.pendingFollowUps;
        acc.totalDealDone += r.dealDone;
        acc.totalDealLost += r.dealLost;
        acc.num += r.conversionNumerator;
        acc.den += r.conversionDenominator;
        return acc;
      },
      {
        totalCurrentlyAssignedLeads: 0,
        totalSelfCreatedLeads: 0,
        totalUpdatedLeads: 0,
        totalPendingFollowUps: 0,
        totalDealDone: 0,
        totalDealLost: 0,
        num: 0,
        den: 0,
      }
    );

    // Server-side sorting
    const sortBy = (params.sortBy || 'totalCurrentlyAssignedLeads') as keyof TeamPerformanceEmployeeRowDto;
    const sortDir = params.sortOrder === 'asc' ? 1 : -1;

    allRows.sort((a, b) => {
      const av = a[sortBy];
      const bv = b[sortBy];
      if (typeof av === 'number' && typeof bv === 'number') {
        return (av - bv) * sortDir || a.name.localeCompare(b.name);
      }
      const astr = av ? String(av) : '';
      const bstr = bv ? String(bv) : '';
      return astr.localeCompare(bstr) * sortDir;
    });

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 20));
    const total = allRows.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const startIdx = (page - 1) * limit;
    const pagedRows = allRows.slice(startIdx, startIdx + limit);

    return {
      period: {
        preset: periodCtx.bounds.period,
        label: periodCtx.label,
        timeZone: periodCtx.bounds.timeZone,
        startDateKey: periodCtx.bounds.startDateKey,
        endDateKey: periodCtx.bounds.endDateKey,
        rangeStart: periodCtx.bounds.rangeStart?.toISOString(),
        rangeEnd: periodCtx.bounds.rangeEnd?.toISOString(),
      },
      formula: {
        formula: periodCtx.formula,
        numeratorLabel: 'Confirmed Deals (DEAL_DONE)',
        denominatorLabel: periodCtx.denominatorLabel,
      },
      employees: pagedRows,
      summary: {
        totalEmployees: total,
        totalCurrentlyAssignedLeads: totals.totalCurrentlyAssignedLeads,
        totalSelfCreatedLeads: totals.totalSelfCreatedLeads,
        totalUpdatedLeads: totals.totalUpdatedLeads,
        totalPendingFollowUps: totals.totalPendingFollowUps,
        totalDealDone: totals.totalDealDone,
        totalDealLost: totals.totalDealLost,
        overallConversionRate:
          totals.den > 0 ? Number(((totals.num / totals.den) * 100).toFixed(1)) : 0,
      },
      filterOptions: {
        roles: availableRoles,
        employees: filterEmployeeOptions,
      },
      pagination: {
        total,
        page,
        limit,
        totalPages,
      },
    };
  }

  /**
   * GET /api/v1/team-performance/employees/:employeeId
   * Returns Sections A-E with explicit Personal vs Team separation for Manager & Team Leader.
   */
  async getEmployeePerformanceDetails(
    caller: AuthUser,
    targetEmployeeId: string,
    params: EmployeeDetailsQueryParams
  ): Promise<EmployeeDetailsResponseDto> {
    const auth = await authorizeTargetEmployeeAccess(caller, targetEmployeeId);
    if (!auth.allowed || !auth.targetUser || !auth.scope) {
      throw new TeamPerformanceHttpError(auth.statusCode, auth.message || 'Access denied.');
    }

    const target = auth.targetUser;
    const scope = auth.scope;
    const periodCtx = resolvePeriodContext(params.period, params.startDate, params.endDate);

    const canToggleTeamView = target.role === 'MANAGER' || target.role === 'TEAM_LEADER';
    const viewMode: TeamPerformanceViewMode =
      canToggleTeamView && params.viewMode === 'team' ? 'team' : 'personal';

    const chain = resolveSupervisorChainForUser(target.id, scope.byId);
    const reportingManager =
      chain.manager && chain.manager.id !== target.id
        ? { id: chain.manager.id, name: chain.manager.name, role: chain.manager.role }
        : null;
    const reportingTeamLeader =
      chain.teamLeader && chain.teamLeader.id !== target.id
        ? { id: chain.teamLeader.id, name: chain.teamLeader.name, role: chain.teamLeader.role }
        : null;

    const subTree = canToggleTeamView
      ? resolveSubordinateTree(target.id, target.role, scope.byId, {
          includeInactive: caller.role === 'ADMIN',
        })
      : {
          directSalesIds: [],
          teamLeaderIds: [],
          nestedSalesIds: [],
          allSubordinateIds: [],
        };

    const employeeGroups = new Map<string, string[]>();
    employeeGroups.set('PERSONAL', [target.id]);

    if (canToggleTeamView) {
      // Subordinate team rollup (strictly subordinates, deduplicated by member ID and lead ID)
      // Personal performance stays strictly separate in `personal`.
      employeeGroups.set('TEAM', subTree.allSubordinateIds);
      for (const sid of subTree.allSubordinateIds) {
        employeeGroups.set(`SUB::${sid}`, [sid]);
      }
    }

    const snapshots = await this.computeBatchMetricsForEmployees(
      employeeGroups,
      periodCtx.bounds,
      scope.byId
    );

    const personalSnapshot =
      snapshots.get('PERSONAL') || this.buildEmptySnapshot(1, periodCtx.bounds);

    let teamSection: EmployeeDetailsResponseDto['team'] = null;
    if (canToggleTeamView) {
      const teamSnapshot =
        snapshots.get('TEAM') ||
        this.buildEmptySnapshot(subTree.allSubordinateIds.length, periodCtx.bounds);
      const subordinateRows = subTree.allSubordinateIds
        .map((sid) => scope.byId.get(sid))
        .filter((n): n is DirectoryUserNode => Boolean(n))
        .map((node) => {
          const s =
            snapshots.get(`SUB::${node.id}`) ||
            this.buildEmptySnapshot(1, periodCtx.bounds);
          return this.buildEmployeeRowFromSnapshot(node, s, scope.byId);
        })
        .sort(
          (a, b) =>
            b.totalCurrentlyAssignedLeads - a.totalCurrentlyAssignedLeads ||
            a.name.localeCompare(b.name)
        );

      teamSection = {
        ...teamSnapshot,
        subordinates: subordinateRows,
      };
    }

    return {
      period: {
        preset: periodCtx.bounds.period,
        label: periodCtx.label,
        timeZone: periodCtx.bounds.timeZone,
        startDateKey: periodCtx.bounds.startDateKey,
        endDateKey: periodCtx.bounds.endDateKey,
        rangeStart: periodCtx.bounds.rangeStart?.toISOString(),
        rangeEnd: periodCtx.bounds.rangeEnd?.toISOString(),
      },
      viewMode,
      canToggleTeamView,
      employee: {
        id: target.id,
        employeeCode: formatEmployeeCode(target.id),
        name: target.name,
        email: target.email,
        phone: target.phone || null,
        role: target.role,
        isActive: target.isActive,
        isTeamActive: target.isTeamActive,
        createdAt: target.createdAt ? target.createdAt.toISOString() : null,
        reportingManager,
        reportingTeamLeader,
        directSubordinateCount:
          subTree.directSalesIds.length + subTree.teamLeaderIds.length,
        totalSubordinateCount: subTree.allSubordinateIds.length,
      },
      personal: personalSnapshot,
      team: teamSection,
    };
  }

  private resolveTargetScopeOwnerIds(
    target: DirectoryUserNode,
    viewMode: TeamPerformanceViewMode | undefined,
    callerRole: UserRole,
    byId: Map<string, DirectoryUserNode>
  ): string[] {
    if (
      viewMode === 'team' &&
      (target.role === 'MANAGER' || target.role === 'TEAM_LEADER')
    ) {
      const subTree = resolveSubordinateTree(target.id, target.role, byId, {
        includeInactive: callerRole === 'ADMIN',
      });
      return Array.from(new Set(subTree.allSubordinateIds));
    }
    return [target.id];
  }

  /**
   * GET /api/v1/team-performance/employees/:employeeId/drilldown
   * Returns exact leads (and activities when drilling into activity counts) matching the
   * clicked metric, enforcing hierarchy PII redaction for out-of-hierarchy transferred leads.
   */
  async getEmployeeDrilldown(
    caller: AuthUser,
    targetEmployeeId: string,
    params: DrilldownQueryParams
  ): Promise<{
    metricType: string;
    filterValue: string | null;
    viewMode: TeamPerformanceViewMode;
    leads: DrilldownLeadRowDto[];
    pagination: {
      total: number;
      totalRecords: number;
      page: number;
      currentPage: number;
      limit: number;
      totalPages: number;
    };
  }> {
    const auth = await authorizeTargetEmployeeAccess(caller, targetEmployeeId);
    if (!auth.allowed || !auth.targetUser || !auth.scope) {
      throw new TeamPerformanceHttpError(auth.statusCode, auth.message || 'Access denied.');
    }

    const target = auth.targetUser;
    const scope = auth.scope;
    const periodCtx = resolvePeriodContext(params.period, params.startDate, params.endDate);
    const bounds = periodCtx.bounds;
    const viewMode: TeamPerformanceViewMode =
      params.viewMode === 'team' &&
      (target.role === 'MANAGER' || target.role === 'TEAM_LEADER')
        ? 'team'
        : 'personal';

    const ownerIds = this.resolveTargetScopeOwnerIds(
      target,
      viewMode,
      caller.role,
      scope.byId
    );
    const ownerObjIds = toObjectIds(ownerIds);
    const metricType = (params.metricType || 'TOTAL_CURRENTLY_ASSIGNED').toUpperCase();
    const filterValue = params.filterValue || null;

    if (ownerObjIds.length === 0) {
      return {
        metricType,
        filterValue,
        viewMode,
        leads: [],
        pagination: {
          total: 0,
          totalRecords: 0,
          page: 1,
          currentPage: 1,
          limit: Math.min(100, Math.max(1, Number(params.limit) || 10)),
          totalPages: 1,
        },
      };
    }

    const now = new Date();
    const findLean = async (model: any, filter: Record<string, unknown>, select?: string) => {
      let q = model.find(filter);
      if (select && typeof q?.select === 'function') q = q.select(select);
      if (typeof q?.lean === 'function') q = q.lean();
      return (await q) || [];
    };

    let matchedLeads: any[] = [];
    const activityMapByLeadId = new Map<string, any[]>();
    const assignmentDateOverrideMap = new Map<string, Date>();

    const isCurrentScheduledOutcomeMetric =
      metricType === 'OUTCOME_MEETING_SCHEDULED' ||
      metricType === 'OUTCOME_SITE_VISIT_PLANNED';

    const isActivityMetric =
      !isCurrentScheduledOutcomeMetric &&
      (metricType === 'FOLLOW_UP_ACTIVITIES' ||
        metricType === 'UNIQUE_FOLLOWED_UP_LEADS' ||
        metricType === 'LEAD_UPDATE_ACTIVITIES' ||
        metricType === 'UNIQUE_UPDATED_LEADS' ||
        metricType === 'COMPLETED_FOLLOWUPS' ||
        metricType === 'RESCHEDULED_FOLLOWUPS' ||
        metricType === 'DO_NOT_CONTACT' ||
        metricType === 'REJECTED_LEADS' ||
        metricType.startsWith('CHANNEL_') ||
        metricType.startsWith('OUTCOME_') ||
        metricType.startsWith('MILESTONE_'));

    if (isActivityMetric) {
      const actFilter: Record<string, unknown> = {
        performedBy: { $in: ownerObjIds },
        isSystem: { $ne: true },
        actorRole: { $ne: 'SYSTEM' },
        ...buildDateFilter('createdAt', bounds),
      };

      const activities = await findLean(EnquiryActivity, actFilter);
      const filteredActivities = activities.filter((act: any) => {
        if (act.isSystem === true || act.actorRole === 'SYSTEM') return false;
        if (!isDateWithinBounds(act.createdAt, bounds)) return false;
        const type = act.type as ActivityType;
        const outcome = act.outcome as string | undefined;
        const purpose = act.purpose as string | undefined;

        if (metricType === 'LEAD_UPDATE_ACTIVITIES' || metricType === 'UNIQUE_UPDATED_LEADS') {
          return type === 'LEAD_UPDATED';
        }
        if (
          type === 'LEAD_UPDATED' ||
          ACTIVITY_UPDATE_EXCLUDE_TYPES.includes(type) ||
          !FOLLOW_UP_TRACKABLE_ACTIVITY_TYPES.includes(type)
        ) {
          return false;
        }
        if (metricType === 'FOLLOW_UP_ACTIVITIES' || metricType === 'UNIQUE_FOLLOWED_UP_LEADS') {
          return true;
        }
        if (metricType === 'COMPLETED_FOLLOWUPS') {
          return type === 'CALL_ATTEMPT' || type === 'WORKFLOW_STAGE_CHANGED';
        }
        if (metricType === 'RESCHEDULED_FOLLOWUPS') {
          return type === 'TASK_STATUS_CHANGED' && purpose === 'RESCHEDULED';
        }
        if (metricType === 'DO_NOT_CONTACT') {
          return type === 'DO_NOT_CONTACT_ENABLED';
        }
        if (metricType === 'REJECTED_LEADS') {
          return type === 'LEAD_REJECTED';
        }
        if (metricType === 'CHANNEL_WHATSAPP') return purpose === 'WHATSAPP';
        if (metricType === 'CHANNEL_EMAIL') return purpose === 'EMAIL';
        if (metricType === 'CHANNEL_CALL') return purpose === 'CALL';

        if (metricType.startsWith('OUTCOME_')) {
          const key = metricType.replace('OUTCOME_', '');
          const outcomes = MANUAL_OUTCOME_FILTER_MAP[key];
          if (outcomes && outcome && outcomes.includes(outcome as FollowUpOutcome)) {
            return true;
          }
          if (key === 'MEETING_SCHEDULED' && type === 'MEETING_PLANNED') return true;
          if (key === 'MEETING_COMPLETED' && type === 'MEETING_COMPLETED') return true;
          if (key === 'SITE_VISIT_PLANNED' && type === 'SITE_VISIT_PLANNED') return true;
          if (key === 'SITE_VISIT_COMPLETED' && type === 'SITE_VISIT_COMPLETED') return true;
          return false;
        }

        if (metricType.startsWith('MILESTONE_')) {
          const key = metricType.replace('MILESTONE_', '');
          const map: Record<string, string[]> = {
            CONNECTED: ['CONNECTED'],
            DETAILS_SHARED: ['DETAILS_SHARED'],
            MEETING_SCHEDULED: ['MEETING_SCHEDULED'],
            MEETING_DONE: ['MEETING_DONE'],
            SITE_VISIT_PLANNED: ['SITE_VISIT_PLANNED'],
            SITE_VISIT_COMPLETED: ['SITE_VISIT_COMPLETED'],
            NEGOTIATION: ['NEGOTIATION'],
            DEAL_DONE: ['DEAL_DONE'],
          };
          const targetOutcomes = map[key] || [];
          if (outcome && targetOutcomes.includes(outcome)) return true;
          if (key === 'MEETING_SCHEDULED' && type === 'MEETING_PLANNED') return true;
          if (key === 'MEETING_DONE' && type === 'MEETING_COMPLETED') return true;
          if (key === 'SITE_VISIT_PLANNED' && type === 'SITE_VISIT_PLANNED') return true;
          if (key === 'SITE_VISIT_COMPLETED' && type === 'SITE_VISIT_COMPLETED') return true;
          return false;
        }

        return false;
      });

      const enquiryIdSet = new Set<string>();
      for (const act of filteredActivities) {
        const eid = toIdStr(act.enquiryId);
        if (!eid) continue;
        enquiryIdSet.add(eid);
        const list = activityMapByLeadId.get(eid) || [];
        list.push(act);
        activityMapByLeadId.set(eid, list);
      }

      if (enquiryIdSet.size > 0) {
        matchedLeads = await findLean(Enquiry, {
          _id: { $in: toObjectIds(Array.from(enquiryIdSet)) },
        });
      }
    } else if (
      metricType === 'SELF_CREATED' ||
      metricType === 'PERIOD_ASSIGNED_RECEIVED' ||
      metricType === 'REASSIGNED_RECEIVED' ||
      metricType === 'TRANSFERRED_OUT' ||
      metricType === 'HISTORICAL_ASSIGNMENT_EVENTS'
    ) {
      if (metricType === 'SELF_CREATED') {
        const createdLeads = await findLean(Enquiry, {
          createdById: { $in: ownerObjIds },
          ...buildDateFilter('createdAt', bounds),
        });
        matchedLeads = createdLeads.filter((l: any) =>
          isDateWithinBounds(l.createdAt, bounds)
        );
      } else {
        const histFilter: Record<string, unknown> =
          metricType === 'TRANSFERRED_OUT'
            ? {
                previousAssignedTo: { $in: ownerObjIds },
                assignmentType: { $in: ['REASSIGNMENT', 'TRANSFER', 'UNASSIGNMENT'] },
              }
            : metricType === 'REASSIGNED_RECEIVED'
            ? {
                assignedTo: { $in: ownerObjIds },
                assignmentType: { $in: ['REASSIGNMENT', 'TRANSFER'] },
              }
            : { assignedTo: { $in: ownerObjIds } };

        const historyRows = await findLean(LeadAssignmentHistory, {
          ...histFilter,
          ...buildDateFilter('assignedAt', bounds),
        });

        const validRows = historyRows.filter((h: any) => {
          if (!isDateWithinBounds(h.assignedAt || h.createdAt, bounds)) return false;
          if (metricType === 'TRANSFERRED_OUT') {
            return toIdStr(h.previousAssignedTo) !== toIdStr(h.assignedTo);
          }
          return true;
        });

        const eidSet = new Set<string>();
        for (const h of validRows) {
          const eid = toIdStr(h.enquiryId);
          if (!eid) continue;
          eidSet.add(eid);
          const dt = h.assignedAt ? new Date(h.assignedAt) : new Date(h.createdAt);
          if (!isNaN(dt.getTime())) {
            const existing = assignmentDateOverrideMap.get(eid);
            if (!existing || dt > existing) assignmentDateOverrideMap.set(eid, dt);
          }
        }

        if (eidSet.size > 0) {
          matchedLeads = await findLean(Enquiry, {
            _id: { $in: toObjectIds(Array.from(eidSet)) },
          });
        }
      }
    } else {
      // Current ownership / inventory / stage / breakdown / conversion cohort
      const rawOwnedLeads = await findLean(Enquiry, {
        assignedTo: { $in: ownerObjIds },
      });
      const ownedLeadById = new Map<string, any>();
      for (const l of rawOwnedLeads) {
        const lid = toIdStr(l._id);
        if (lid && !ownedLeadById.has(lid)) ownedLeadById.set(lid, l);
      }
      const ownedLeads = Array.from(ownedLeadById.values());

      const needsNewLeadCheck =
        metricType === 'NEW_NOT_CONTACTED' ||
        metricType.startsWith('STAGE_') ||
        isCurrentScheduledOutcomeMetric;
      const newLeadEligibleIds = needsNewLeadCheck
        ? await this.resolveUntouchedNewLeadIdSet(ownedLeads)
        : null;

      const ownedObjIds = toObjectIds(Array.from(ownedLeadById.keys()));
      const ownedStageTasks =
        ownedObjIds.length > 0 &&
        (metricType.startsWith('STAGE_') || isCurrentScheduledOutcomeMetric)
          ? await this.runHistoryQuery(() =>
              findLean(
                FollowUpTask,
                {
                  enquiryId: { $in: ownedObjIds },
                  purpose: { $in: ['MEETING', 'SITE_VISIT'] },
                },
                '_id enquiryId assignedTo purpose status followUpDate followUpTime createdAt',
              ),
            )
          : [];
      const ownedStageTaskState = buildStageTaskStateMap(ownedStageTasks, ownedLeadById);

      let pendingBucketLeadIds: Set<string> | null = null;
      let overdueBucketLeadIds: Set<string> | null = null;
      let todayBucketLeadIds: Set<string> | null = null;
      let futureBucketLeadIds: Set<string> | null = null;

      if (
        metricType === 'CURRENTLY_PENDING_FOLLOWUPS' ||
        metricType === 'CURRENTLY_OVERDUE_FOLLOWUPS' ||
        metricType === 'CURRENTLY_TODAYS_FOLLOWUPS' ||
        metricType === 'CURRENTLY_FUTURE_FOLLOWUPS'
      ) {
        pendingBucketLeadIds = new Set<string>();
        overdueBucketLeadIds = new Set<string>();
        todayBucketLeadIds = new Set<string>();
        futureBucketLeadIds = new Set<string>();

        const activeTasks = await findLean(FollowUpTask, {
          assignedTo: { $in: ownerObjIds },
          status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] },
        });

        // Deduplicate with PENDING > TODAY > FUTURE priority (exact parity with assembleGroupSnapshots)
        const bestTaskByLead = new Map<
          string,
          { bucket: 'PENDING' | 'TODAY' | 'FUTURE'; isOverduePriorDay: boolean }
        >();
        const activeLeadIds = new Set(
          ownedLeads.filter((l: any) => !isTerminalOrRejectedLead(l)).map((l: any) => toIdStr(l._id) || '')
        );

        for (const t of activeTasks) {
          const eid = toIdStr(t.enquiryId);
          if (!eid || !activeLeadIds.has(eid)) continue;
          const b = classifyFollowUpBucket(t.followUpDate, t.followUpTime, now, bounds.timeZone);
          if (!b) continue;
          const dStr = extractScheduleDateKey(t.followUpDate, bounds.timeZone) || '';
          const existing = bestTaskByLead.get(eid);
          if (
            !existing ||
            (existing.bucket !== 'PENDING' && b === 'PENDING') ||
            (existing.bucket === 'FUTURE' && b === 'TODAY')
          ) {
            bestTaskByLead.set(eid, {
              bucket: b,
              isOverduePriorDay: b === 'PENDING' && Boolean(dStr && dStr < bounds.todayKey),
            });
          }
        }

        for (const [eid, entry] of bestTaskByLead.entries()) {
          if (entry.bucket === 'PENDING') {
            pendingBucketLeadIds.add(eid);
            if (entry.isOverduePriorDay) overdueBucketLeadIds.add(eid);
          } else if (entry.bucket === 'TODAY') {
            todayBucketLeadIds.add(eid);
          } else if (entry.bucket === 'FUTURE') {
            futureBucketLeadIds.add(eid);
          }
        }

        for (const l of ownedLeads) {
          const eid = toIdStr(l._id) || '';
          if (isTerminalOrRejectedLead(l) || bestTaskByLead.has(eid) || !l.nextFollowUpDate) continue;
          const b = classifyFollowUpBucket(l.nextFollowUpDate, l.nextFollowUpTime, now, bounds.timeZone);
          if (b === 'PENDING') {
            pendingBucketLeadIds.add(eid);
            const dStr = extractScheduleDateKey(l.nextFollowUpDate, bounds.timeZone) || '';
            if (dStr && dStr < bounds.todayKey) overdueBucketLeadIds.add(eid);
          } else if (b === 'TODAY') {
            todayBucketLeadIds.add(eid);
          } else if (b === 'FUTURE') {
            futureBucketLeadIds.add(eid);
          }
        }
      }

      matchedLeads = ownedLeads.filter((lead: any) => {
        const lid = toIdStr(lead._id) || '';
        const attr = resolveLeadCurrentAttributionKey(lead, scope.byId);

        if (metricType === 'TOTAL_CURRENTLY_ASSIGNED') return true;
        if (metricType === 'ACTIVE_LEADS') return lead.status === 'ACTIVE';
        if (metricType === 'CLOSED_LEADS') return lead.status === 'CLOSED';
        if (metricType === 'NEW_NOT_CONTACTED') {
          return Boolean(newLeadEligibleIds?.has(lid));
        }
        if (metricType === 'SELF_ASSIGNED') return attr.assignmentSource === 'SELF';
        if (metricType === 'ASSIGNED_BY_ADMIN') return attr.assignmentSource === 'ADMIN';
        if (metricType === 'ASSIGNED_BY_MANAGER') return attr.assignmentSource === 'MANAGER';
        if (metricType === 'ASSIGNED_BY_TEAM_LEADER') return attr.assignmentSource === 'TEAM_LEADER';
        if (metricType === 'ASSIGNED_BY_OTHER') return attr.assignmentSource === 'OTHER_USER';
        if (metricType === 'ASSIGNED_AUTOMATICALLY') return attr.assignmentSource === 'AUTOMATIC';
        if (metricType === 'UNKNOWN_LEGACY') return attr.assignmentSource === 'UNKNOWN_LEGACY';

        if (metricType === 'ASSIGNMENT_SOURCE' && filterValue) {
          return attr.filterValue === filterValue;
        }

        if (metricType === 'DEAL_DONE') return isDealInBounds(lead, bounds);
        if (metricType === 'DEAL_LOST') return isDealLostInBounds(lead, bounds);
        if (metricType === 'CONVERSION_ELIGIBLE') {
          return isLeadEligibleDenominatorInBounds(lead, bounds);
        }

        if (metricType === 'CURRENTLY_PENDING_FOLLOWUPS') {
          return Boolean(pendingBucketLeadIds?.has(lid));
        }
        if (metricType === 'CURRENTLY_OVERDUE_FOLLOWUPS') {
          return Boolean(overdueBucketLeadIds?.has(lid));
        }
        if (metricType === 'CURRENTLY_TODAYS_FOLLOWUPS') {
          return Boolean(todayBucketLeadIds?.has(lid));
        }
        if (metricType === 'CURRENTLY_FUTURE_FOLLOWUPS') {
          return Boolean(futureBucketLeadIds?.has(lid));
        }

        if (metricType === 'OUTCOME_MEETING_SCHEDULED') {
          return resolveCurrentOperationalStage(lead, {
            isUntouchedNewLead: newLeadEligibleIds ? newLeadEligibleIds.has(lid) : undefined,
            taskState: ownedStageTaskState.get(lid),
          }).isOutstandingMeeting;
        }
        if (metricType === 'OUTCOME_SITE_VISIT_PLANNED') {
          return resolveCurrentOperationalStage(lead, {
            isUntouchedNewLead: newLeadEligibleIds ? newLeadEligibleIds.has(lid) : undefined,
            taskState: ownedStageTaskState.get(lid),
          }).isOutstandingSiteVisit;
        }

        if (metricType.startsWith('STAGE_')) {
          const targetBucketKey = metricType.replace('STAGE_', '');
          const resolved = resolveCurrentOperationalStage(lead, {
            isUntouchedNewLead: newLeadEligibleIds ? newLeadEligibleIds.has(lid) : undefined,
            taskState: ownedStageTaskState.get(lid),
          });
          if (targetBucketKey === 'REJECTED') return resolved.isRejected;
          if (targetBucketKey === 'DEAL_LOST') return resolved.stageCode === 'DEAL_LOST';
          if (targetBucketKey === 'JUNK') return resolved.stageCode === 'JUNK';
          if (targetBucketKey === 'NOT_INTERESTED') return resolved.stageCode === 'NOT_INTERESTED';
          if (targetBucketKey === 'BOOKED_OTHER' || targetBucketKey === 'BOOKED_OUTER_SIDE') {
            return resolved.stageCode === 'BOOKED_OTHER';
          }
          if (targetBucketKey === 'BOOKED_BY_SOMEONE') {
            return resolved.stageCode === 'BOOKED_BY_SOMEONE';
          }
          const stageMap: Record<string, keyof StageBreakdownMetricsDto['currentStages']> = {
            NEW_LEAD: 'newLead',
            CONNECTED: 'connected',
            DETAILS_SHARED: 'detailsShared',
            MEETING_PLAN: 'meetingPlan',
            MEETING_DONE: 'meetingDone',
            SITE_VISIT_PLAN: 'siteVisitPlan',
            SITE_VISIT_COMPLETED: 'siteVisitCompleted',
            NEGOTIATION: 'negotiation',
            DEAL_DONE: 'dealDone',
            DNC: 'dnc',
            OTHER_OUTCOMES: 'otherOutcomes',
            OTHER: 'otherOutcomes',
          };
          const expected = stageMap[targetBucketKey];
          if (!expected) return false;
          return resolved.bucket === expected;
        }

        return false;
      });
    }

    // Resolve authoritative current stage (and active meeting/site visit tasks)
    // across all matched leads so stale `lead.currentStage = 'FOLLOW_UP'` never misleads
    // Section F display or stage sub-filtering.
    const matchedLeadById = new Map<string, any>();
    for (const l of matchedLeads) {
      const lid = toIdStr(l._id);
      if (lid && !matchedLeadById.has(lid)) matchedLeadById.set(lid, l);
    }
    const dedupedMatchedLeads = Array.from(matchedLeadById.values());
    const matchedObjIds = toObjectIds(Array.from(matchedLeadById.keys()));
    const [matchedNewLeadEligibleIds, matchedStageTasks] = await Promise.all([
      dedupedMatchedLeads.length > 0
        ? this.resolveUntouchedNewLeadIdSet(dedupedMatchedLeads)
        : Promise.resolve(new Set<string>()),
      matchedObjIds.length > 0
        ? this.runHistoryQuery(() =>
            findLean(
              FollowUpTask,
              {
                enquiryId: { $in: matchedObjIds },
                purpose: { $in: ['MEETING', 'SITE_VISIT'] },
              },
              '_id enquiryId assignedTo purpose status followUpDate followUpTime createdAt',
            ),
          )
        : Promise.resolve([]),
    ]);
    const matchedStageTaskState = buildStageTaskStateMap(matchedStageTasks, matchedLeadById);

    // Optional search + stage subfilters
    const searchTerm = (params.search || '').trim().toLowerCase();
    const stageFilter = (params.stage || '').trim().toUpperCase();

    let rows: DrilldownLeadRowDto[] = dedupedMatchedLeads.map((lead: any) => {
      const lid = toIdStr(lead._id) || '';
      const taskState = matchedStageTaskState.get(lid);
      const resolvedStage = resolveCurrentOperationalStage(lead, {
        isUntouchedNewLead: matchedNewLeadEligibleIds.has(lid),
        taskState,
      });
      const effectiveStage = resolvedStage.stageCode;
      const effectiveNextDate =
        lead.nextFollowUpDate ||
        taskState?.activeMeetingTask?.followUpDate ||
        taskState?.activeSiteVisitTask?.followUpDate ||
        null;
      const effectiveNextTime =
        lead.nextFollowUpTime ||
        (lead.nextFollowUpDate
          ? null
          : taskState?.activeMeetingTask?.followUpTime ||
            taskState?.activeSiteVisitTask?.followUpTime) ||
        null;
      const hasCurrentAccess = canCallerAccessLeadDetails(scope, {
        assignedTo: lead.assignedTo,
        managerId: lead.managerId,
        createdById: lead.createdById,
      });

      const ownerId = toIdStr(lead.assignedTo);
      const ownerName = ownerId ? scope.byId.get(ownerId)?.name || 'Employee' : 'Unassigned';
      const creatorId = toIdStr(lead.createdById);
      const creatorName =
        (lead.createdByName && String(lead.createdByName).trim()) ||
        (creatorId ? scope.byId.get(creatorId)?.name : null) ||
        'Unknown';

      const attr = resolveLeadCurrentAttributionKey(lead, scope.byId);
      const overrideDate = assignmentDateOverrideMap.get(lid);
      const assignDate = overrideDate || (lead.assignedAt ? new Date(lead.assignedAt) : null);

      const leadActivities = (activityMapByLeadId.get(lid) || [])
        .slice()
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      const latestAct = leadActivities[0];

      return {
        leadId: lid,
        customerName: hasCurrentAccess ? lead.name || 'Unnamed Lead' : 'Restricted Lead (Outside Hierarchy)',
        mobile: hasCurrentAccess ? lead.mobile || null : null,
        projectName: hasCurrentAccess ? lead.projectName || null : null,
        leadSource: hasCurrentAccess ? lead.source || null : null,
        createdById: creatorId,
        createdByName: creatorName,
        assignedById: attr.assignedById,
        assignedByName: attr.assignedByName,
        assignedByRole: attr.assignedByRole,
        assignmentSource: attr.assignmentSource,
        assignedToId: ownerId,
        assignedToName: ownerName,
        assignmentDate: assignDate && !isNaN(assignDate.getTime()) ? assignDate.toISOString() : null,
        currentStage: effectiveStage,
        currentStageLabel: resolvedStage.displayLabel,
        parentCategory: resolvedStage.parentCategory,
        isRejected: resolvedStage.isRejected,
        rejectionReasonCode: resolvedStage.rejectionReasonCode,
        leadStatus: lead.status || 'ACTIVE',
        statusLabel: resolvedStage.statusLabel,
        lastFollowUpAt: lead.lastFollowUpAt ? new Date(lead.lastFollowUpAt).toISOString() : null,
        lastFollowUpOutcome: lead.lastFollowUpOutcome || null,
        lastUpdatedByName: latestAct?.performedByName || null,
        nextFollowUpDate: effectiveNextDate ? new Date(effectiveNextDate).toISOString() : null,
        nextFollowUpTime: effectiveNextTime || null,
        dealCompletionAt:
          hasCurrentAccess && lead.dealDone?.isConfirmed && lead.dealDone?.confirmedAt
            ? new Date(lead.dealDone.confirmedAt).toISOString()
            : null,
        dealCompletionDate:
          hasCurrentAccess && lead.dealDone?.isConfirmed
            ? lead.dealDone?.dealCompletionDate || null
            : null,
        dealCompletionTime:
          hasCurrentAccess && lead.dealDone?.isConfirmed
            ? lead.dealDone?.dealCompletionTime || null
            : null,
        dealSubmittedAt:
          hasCurrentAccess && lead.dealDone?.isConfirmed && lead.dealDone?.submittedAt
            ? new Date(lead.dealDone.submittedAt).toISOString()
            : null,
        latestRemark: hasCurrentAccess ? lead.remark || lead.description || null : null,
        canViewWorkflow: hasCurrentAccess,
        isAccessRestricted: !hasCurrentAccess,
        matchedActivityCount: leadActivities.length > 0 ? leadActivities.length : undefined,
        matchedActivities:
          leadActivities.length > 0 && hasCurrentAccess
            ? leadActivities.slice(0, 5).map((act) => ({
                activityId: toIdStr(act._id) || '',
                type: act.type,
                outcome: act.outcome || null,
                purpose: act.purpose || null,
                note: act.note || '',
                performedByName: act.performedByName || target.name,
                createdAt: new Date(act.createdAt).toISOString(),
              }))
            : undefined,
      };
    });

    if (searchTerm) {
      rows = rows.filter(
        (r) =>
          r.customerName.toLowerCase().includes(searchTerm) ||
          (r.mobile || '').toLowerCase().includes(searchTerm) ||
          (r.projectName || '').toLowerCase().includes(searchTerm) ||
          r.leadId.toLowerCase().includes(searchTerm) ||
          r.assignedByName.toLowerCase().includes(searchTerm)
      );
    }

    if (stageFilter && stageFilter !== 'ALL') {
      const normalizedFilter = stageFilter === 'BOOKED_OUTER_SIDE' ? 'BOOKED_OTHER' : stageFilter;
      if (normalizedFilter === 'REJECTED') {
        rows = rows.filter((r) => r.isRejected === true || r.parentCategory === 'REJECTED');
      } else {
        rows = rows.filter((r) => r.currentStage.toUpperCase() === normalizedFilter);
      }
    }

    rows.sort((a, b) => {
      const tA = a.assignmentDate ? new Date(a.assignmentDate).getTime() : 0;
      const tB = b.assignmentDate ? new Date(b.assignmentDate).getTime() : 0;
      if (tB !== tA) return tB - tA;
      return a.leadId.localeCompare(b.leadId);
    });

    const limit = Math.min(100, Math.max(1, Number(params.limit) || 10));
    const totalRecords = rows.length;
    const totalPages = Math.max(1, Math.ceil(totalRecords / limit));
    const requestedPage = Math.max(1, Number(params.page) || 1);
    const currentPage = Math.min(requestedPage, totalPages);
    const pagedLeads = rows.slice((currentPage - 1) * limit, currentPage * limit);

    return {
      metricType,
      filterValue,
      viewMode,
      leads: pagedLeads,
      pagination: {
        total: totalRecords,
        totalRecords,
        page: currentPage,
        currentPage,
        limit,
        totalPages,
      },
    };
  }

  /**
   * GET /api/v1/team-performance/employees/:employeeId/history
   * Unified timeline of LeadAssignmentHistory + manual EnquiryActivity logs with
   * strict out-of-hierarchy PII masking.
   */
  async getEmployeeHistory(
    caller: AuthUser,
    targetEmployeeId: string,
    params: HistoryQueryParams
  ): Promise<{
    events: EmployeeTimelineEventDto[];
    pagination: { total: number; page: number; limit: number; totalPages: number };
  }> {
    const auth = await authorizeTargetEmployeeAccess(caller, targetEmployeeId);
    if (!auth.allowed || !auth.targetUser || !auth.scope) {
      throw new TeamPerformanceHttpError(auth.statusCode, auth.message || 'Access denied.');
    }

    const target = auth.targetUser;
    const scope = auth.scope;
    const periodCtx = resolvePeriodContext(params.period, params.startDate, params.endDate);
    const bounds = periodCtx.bounds;
    const viewMode: TeamPerformanceViewMode =
      params.viewMode === 'team' &&
      (target.role === 'MANAGER' || target.role === 'TEAM_LEADER')
        ? 'team'
        : 'personal';

    const ownerIds = this.resolveTargetScopeOwnerIds(
      target,
      viewMode,
      caller.role,
      scope.byId
    );
    const ownerObjIds = toObjectIds(ownerIds);
    const filterType = params.type || 'ALL';

    if (ownerObjIds.length === 0) {
      return { events: [], pagination: { total: 0, page: 1, limit: 25, totalPages: 1 } };
    }

    const findLean = async (model: any, filter: Record<string, unknown>) => {
      let q = model.find(filter);
      if (typeof q?.lean === 'function') q = q.lean();
      return (await q) || [];
    };

    const [assignmentRows, activityRows] = await Promise.all([
      filterType === 'ACTIVITY'
        ? Promise.resolve([])
        : findLean(LeadAssignmentHistory, {
            $or: [
              { assignedTo: { $in: ownerObjIds } },
              { previousAssignedTo: { $in: ownerObjIds } },
              { assignedBy: { $in: ownerObjIds } },
            ],
            ...buildDateFilter('assignedAt', bounds),
          }),
      filterType === 'ASSIGNMENT'
        ? Promise.resolve([])
        : findLean(EnquiryActivity, {
            performedBy: { $in: ownerObjIds },
            isSystem: { $ne: true },
            actorRole: { $ne: 'SYSTEM' },
            ...buildDateFilter('createdAt', bounds),
          }),
    ]);

    const referencedLeadIds = new Set<string>();
    for (const r of assignmentRows) {
      if (!isDateWithinBounds(r.assignedAt || r.createdAt, bounds)) continue;
      const eid = toIdStr(r.enquiryId);
      if (eid) referencedLeadIds.add(eid);
    }
    for (const a of activityRows) {
      if (a.isSystem === true || a.actorRole === 'SYSTEM') continue;
      if (!isDateWithinBounds(a.createdAt, bounds)) continue;
      const eid = toIdStr(a.enquiryId);
      if (eid) referencedLeadIds.add(eid);
    }

    const leadsById = new Map<string, any>();
    if (referencedLeadIds.size > 0) {
      const leads = await findLean(Enquiry, {
        _id: { $in: toObjectIds(Array.from(referencedLeadIds)) },
      });
      for (const l of leads) {
        const lid = toIdStr(l._id);
        if (lid) leadsById.set(lid, l);
      }
    }

    const events: EmployeeTimelineEventDto[] = [];

    for (const r of assignmentRows) {
      const ts = r.assignedAt || r.createdAt;
      if (!isDateWithinBounds(ts, bounds)) continue;
      const lid = toIdStr(r.enquiryId);
      const leadDoc = lid ? leadsById.get(lid) : null;
      const canAccess = leadDoc
        ? canCallerAccessLeadDetails(scope, {
            assignedTo: leadDoc.assignedTo,
            managerId: leadDoc.managerId,
            createdById: leadDoc.createdById,
          })
        : false;

      events.push({
        id: `assign_${toIdStr(r._id) || Math.random().toString(36).slice(2)}`,
        category: 'ASSIGNMENT',
        eventType: r.assignmentType || 'MANUAL_ASSIGNMENT',
        leadId: lid,
        customerName: canAccess ? leadDoc?.name || 'Lead' : 'Restricted Lead (Outside Hierarchy)',
        projectName: canAccess ? leadDoc?.projectName || null : null,
        actorName: r.assignedByName || 'System',
        actorRole: r.assignedByRole || 'UNKNOWN',
        targetEmployeeName: r.assignedToName || null,
        previousEmployeeName: r.previousAssignedToName || null,
        assignmentSource: r.assignmentSource || null,
        assignmentMethod: r.assignmentMethod || null,
        outcome: null,
        purpose: null,
        note: canAccess
          ? r.assignmentReason ||
            `${r.assignmentType || 'Assignment'} to ${r.assignedToName || 'Unassigned'} by ${r.assignedByName || 'System'}`
          : `${r.assignmentType || 'Assignment'} event recorded (customer details restricted)`,
        timestamp: new Date(ts).toISOString(),
        canViewWorkflow: canAccess,
        isAccessRestricted: !canAccess,
      });
    }

    for (const a of activityRows) {
      if (a.isSystem === true || a.actorRole === 'SYSTEM') continue;
      if (!isDateWithinBounds(a.createdAt, bounds)) continue;
      const lid = toIdStr(a.enquiryId);
      const leadDoc = lid ? leadsById.get(lid) : null;
      const canAccess = leadDoc
        ? canCallerAccessLeadDetails(scope, {
            assignedTo: leadDoc.assignedTo,
            managerId: leadDoc.managerId,
            createdById: leadDoc.createdById,
          })
        : false;

      events.push({
        id: `act_${toIdStr(a._id) || Math.random().toString(36).slice(2)}`,
        category: 'ACTIVITY',
        eventType: a.type || 'CALL_ATTEMPT',
        leadId: lid,
        customerName: canAccess ? leadDoc?.name || 'Lead' : 'Restricted Lead (Outside Hierarchy)',
        projectName: canAccess ? leadDoc?.projectName || null : null,
        actorName: a.performedByName || target.name,
        actorRole: a.actorRole || target.role,
        targetEmployeeName: null,
        previousEmployeeName: null,
        assignmentSource: null,
        assignmentMethod: null,
        outcome: a.outcome || null,
        purpose: a.purpose || null,
        note: canAccess ? a.note || '' : 'Follow-up activity recorded (customer details restricted)',
        timestamp: new Date(a.createdAt).toISOString(),
        canViewWorkflow: canAccess,
        isAccessRestricted: !canAccess,
      });
    }

    events.sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 25));
    const total = events.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      events: events.slice((page - 1) * limit, page * limit),
      pagination: { total, page, limit, totalPages },
    };
  }
}

export const teamPerformanceService = new TeamPerformanceService();
