import mongoose, { Types } from 'mongoose';
import * as xlsx from 'xlsx';
import {
  DailyReportRevisionAction,
  DailyWorkReport,
  DailyWorkReportDbStatus,
  DailyWorkReportStatus,
  IDailyReportRevisionEntry,
  IDailyWorkReport,
} from '../models/daily-work-report.model.js';
import {
  DATA_CALLING_LEAD_SOURCE,
  Enquiry,
  formatLeadSourceLabel,
} from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { User, UserRole } from '../models/user.model.js';
import { AuthUser } from '../types/auth.types.js';
import { sanitizeErrorMessage } from '../config/db.js';
import { scanSensitiveContent } from '../utils/sensitive-content.js';
import {
  authorizeTargetEmployeeAccess,
  canCallerAccessLeadDetails,
  DirectoryUserNode,
  HierarchyScopeResolution,
  loadEmployeeDirectoryMap,
  resolveCallerHierarchyScope,
  resolveSupervisorChainForUser,
} from './hierarchy-auth.service.js';
import { notificationService } from './notification.service.js';
import { notificationJobService } from './notification-job.service.js';
import {
  enumerateIstDateKeys,
  formatIstDateTime,
  formatIstLongDate,
  getIstDateKey,
  getIstDayBounds,
  getIstRangeBounds,
  isValidIstDateKey,
  resolveReportFilterDateRange,
} from '../utils/istDate.js';

export type DrilldownMetricKey =
  | 'freshLeads'
  | 'siteVisitsDone'
  | 'meetingsDone'
  | 'closuresDone';

export class DailyWorkReportHttpError extends Error {
  statusCode: number;
  code?: string;
  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.name = 'DailyWorkReportHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface AutoMetricsSnapshot {
  freshLeads: number;
  siteVisitsDone: number;
  meetingsDone: number;
  closuresDone: number;
}

export interface DrilldownRecordItem {
  id: string;
  metric: DrilldownMetricKey;
  enquiryId: string | null;
  customerName: string;
  mobile: string | null;
  projectName: string | null;
  source: string | null;
  currentStage: string | null;
  leadStatus: string | null;
  timestamp: string;
  summary: string;
  dealValue?: number | null;
  isReEnquiry?: boolean;
  canViewWorkflow: boolean;
  isAccessRestricted: boolean;
}

export interface DailyWorkReportViewDto {
  id: string | null;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  employeeRole: UserRole;
  reportingManagerId: string | null;
  reportingManagerName: string | null;
  reportingTeamLeaderId: string | null;
  reportingTeamLeaderName: string | null;
  reportDate: string;
  status: DailyWorkReportStatus;
  totalCallsDone: number | null;
  callsConnected: number | null;
  connectionRate: number;
  freshLeads: number;
  siteVisitsDone: number;
  meetingsDone: number;
  closuresDone: number;
  remarks: string;
  submittedAt: string | null;
  lastUpdatedAt: string | null;
  metricsUpdatedAt: string | null;
  finalizedAt: string | null;
  isEditable: boolean;
  metricsUnavailable: boolean;
  metricsErrorMessage?: string;
  revisionHistory: Array<{
    updatedAt: string;
    updatedBy: string;
    updatedByName: string;
    action: DailyReportRevisionAction;
    previousValues?: Record<string, unknown>;
    newValues?: Record<string, unknown>;
  }>;
}

export interface TeamReportSummaryDto {
  totalEmployees: number;
  totalReportSlots: number;
  isMultiDayRange: boolean;
  reportsSubmitted: number;
  reportsDraft: number;
  reportsPending: number;
  totalCalls: number;
  callsConnected: number;
  freshLeads: number;
  siteVisitsDone: number;
  meetingsDone: number;
  closuresDone: number;
  overallConnectionRate: number;
}

export interface TeamReportsListResult {
  summary: TeamReportSummaryDto;
  reports: DailyWorkReportViewDto[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  dateRange: {
    preset: string;
    startDate: string;
    endDate: string;
    todayDate: string;
  };
  filterOptions: {
    roles: UserRole[];
    managers: Array<{ id: string; name: string }>;
    teamLeaders: Array<{ id: string; name: string; managerId: string | null }>;
  };
  metricsUnavailable: boolean;
  metricsErrorMessage?: string;
}

export interface ReportHistoryTotalsDto {
  daysCount: number;
  submittedCount: number;
  totalCalls: number;
  callsConnected: number;
  connectionRate: number;
  freshLeads: number;
  siteVisitsDone: number;
  meetingsDone: number;
  closuresDone: number;
}

export interface MyReportHistoryResult {
  reports: DailyWorkReportViewDto[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  dateRange: {
    preset: string;
    startDate: string;
    endDate: string;
    todayDate: string;
  };
  filteredTotals: ReportHistoryTotalsDto;
  weeklyTotals: ReportHistoryTotalsDto;
  monthlyTotals: ReportHistoryTotalsDto;
}

export const REPORT_ELIGIBLE_ROLES: readonly UserRole[] = [
  'MANAGER',
  'TEAM_LEADER',
  'SALES',
];

/**
 * Shared MongoDB filter for Fresh Leads (Data Calling leads created by the
 * target employee(s) within the IST [startUtc, endExclusiveUtc) window).
 * Reused for both metric counts and activity drill-down inspection.
 */
export function buildFreshLeadsQueryFilter(
  employeeObjectIds: Types.ObjectId[],
  startUtc: Date,
  endExclusiveUtc: Date,
): Record<string, unknown> {
  return {
    createdById: { $in: employeeObjectIds },
    source: DATA_CALLING_LEAD_SOURCE,
    createdAt: { $gte: startUtc, $lt: endExclusiveUtc },
    isDeleted: { $ne: true },
    isArchived: { $ne: true },
    isDuplicate: { $ne: true },
  };
}

const toIdStr = (raw: unknown): string | null => {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const t = raw.trim();
    return t || null;
  }
  if (raw instanceof Types.ObjectId) return raw.toString();
  const obj = raw as { _id?: unknown; id?: unknown; toString?: () => string };
  if (obj._id && obj._id !== raw) return toIdStr(obj._id);
  if (obj.id && obj.id !== raw) return toIdStr(obj.id);
  if (typeof obj.toString === 'function') {
    const str = obj.toString();
    return str && str !== '[object Object]' ? str : null;
  }
  return null;
};

const formatEmployeeCode = (id: string): string =>
  `EMP-${id.slice(-6).toUpperCase()}`;

export const calculateConnectionRate = (
  callsConnected: number | null | undefined,
  totalCallsDone: number | null | undefined,
): number => {
  const connected = typeof callsConnected === 'number' && Number.isFinite(callsConnected) ? callsConnected : 0;
  const total = typeof totalCallsDone === 'number' && Number.isFinite(totalCallsDone) ? totalCallsDone : 0;
  if (total <= 0 || connected <= 0) return 0;
  return Math.round(((connected / total) * 100) * 100) / 100;
};

/**
 * Neutralizes spreadsheet formula injection for exported cell text.
 */
export const sanitizeExcelCellText = (rawValue: unknown): string => {
  if (rawValue === null || rawValue === undefined) return '';
  const str = String(rawValue);
  const trimmedStart = str.trimStart();
  if (trimmedStart.length > 0 && /^[=+\-@\t\r]/.test(trimmedStart)) {
    return `'${str}`;
  }
  return str;
};

function isModelAvailable(model: unknown): boolean {
  const isMocked = Boolean((model as { _isMocked?: boolean } | null)?._isMocked);
  const db = (mongoose.connection as { db?: { mock?: unknown } }).db;
  const hasNativeDb =
    mongoose.connection.readyState === 1 && Boolean(db) && !Boolean(db?.mock);
  return isMocked || hasNativeDb;
}

async function execQuery<T = any>(q: any): Promise<T[]> {
  if (!q) return [];
  let cursor = q;
  if (typeof cursor.lean === 'function') {
    cursor = cursor.lean();
  }
  return ((await cursor) || []) as T[];
}

function getConfiguredNonWorkingConfig(): {
  nonWorkingWeekdays: Set<number>;
  holidayDates: Set<string>;
} {
  const weekdayRaw = process.env.CRM_NON_WORKING_WEEKDAYS || '';
  const holidayRaw = process.env.CRM_HOLIDAY_DATES || '';
  const nonWorkingWeekdays = new Set<number>();
  for (const token of weekdayRaw.split(',')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const num = Number(trimmed);
    if (Number.isInteger(num) && num >= 0 && num <= 6) {
      nonWorkingWeekdays.add(num);
    }
  }
  const holidayDates = new Set<string>();
  for (const token of holidayRaw.split(',')) {
    const trimmed = token.trim();
    if (isValidIstDateKey(trimmed)) {
      holidayDates.add(trimmed);
    }
  }
  return { nonWorkingWeekdays, holidayDates };
}

function isIstDateWorkingDay(
  dateKey: string,
  config: { nonWorkingWeekdays: Set<number>; holidayDates: Set<string> },
): boolean {
  if (config.holidayDates.has(dateKey)) return false;
  if (config.nonWorkingWeekdays.size > 0) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (config.nonWorkingWeekdays.has(weekday)) return false;
  }
  return true;
}

interface ComputedBucketData {
  counts: AutoMetricsSnapshot;
  items: {
    freshLeads: Array<{
      id: string;
      enquiryId: string;
      customerName: string;
      mobile: string | null;
      projectName: string | null;
      source: string | null;
      currentStage: string | null;
      leadStatus: string | null;
      assignedTo: unknown;
      managerId: unknown;
      createdById: unknown;
      timestamp: Date;
      summary: string;
      isReEnquiry?: boolean;
    }>;
    siteVisitsDone: Array<{
      id: string;
      enquiryId: string | null;
      leadDoc?: any;
      timestamp: Date;
      summary: string;
    }>;
    meetingsDone: Array<{
      id: string;
      enquiryId: string | null;
      leadDoc?: any;
      timestamp: Date;
      summary: string;
    }>;
    closuresDone: Array<{
      id: string;
      enquiryId: string | null;
      leadDoc?: any;
      timestamp: Date;
      summary: string;
      dealValue: number | null;
    }>;
  };
}

const emptyBucket = (): ComputedBucketData => ({
  counts: {
    freshLeads: 0,
    siteVisitsDone: 0,
    meetingsDone: 0,
    closuresDone: 0,
  },
  items: {
    freshLeads: [],
    siteVisitsDone: [],
    meetingsDone: [],
    closuresDone: [],
  },
});

export class DailyWorkReportService {
  /**
   * Resolves employee directory node (including ADMIN/MANAGER/TEAM_LEADER/SALES)
   * safely from DB or mocks without silently missing newly created accounts.
   */
  private async loadEmployeeContext(
    employeeId: string,
    existingMap?: Map<string, DirectoryUserNode>,
  ): Promise<{
    user: DirectoryUserNode;
    reportingManager: DirectoryUserNode | null;
    reportingTeamLeader: DirectoryUserNode | null;
    byId: Map<string, DirectoryUserNode>;
  }> {
    if (!Types.ObjectId.isValid(employeeId)) {
      throw new DailyWorkReportHttpError(400, 'Invalid employee ID format.');
    }

    const byId = existingMap || (await loadEmployeeDirectoryMap());
    let node = byId.get(employeeId) || null;
    if (!node) {
      let q: any = User.findById(employeeId);
      if (typeof q?.select === 'function') {
        q = q.select('_id name email phone role managerId isActive isTeamActive createdAt updatedAt');
      }
      if (typeof q?.lean === 'function') {
        q = q.lean();
      }
      const raw = await q;
      if (!raw) {
        throw new DailyWorkReportHttpError(404, 'Employee not found.');
      }
      node = {
        id: toIdStr(raw._id ?? raw.id) || employeeId,
        _id: new Types.ObjectId(employeeId),
        name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Employee',
        email: typeof raw.email === 'string' ? raw.email : '',
        phone: raw.phone || null,
        role: (raw.role || 'SALES') as UserRole,
        isActive: raw.isActive !== false,
        isTeamActive: raw.isTeamActive !== false,
        managerId: toIdStr(raw.managerId),
        createdAt: raw.createdAt ? new Date(raw.createdAt) : undefined,
      };
      byId.set(node.id, node);
    }

    const chain = resolveSupervisorChainForUser(node.id, byId);
    const reportingTeamLeader =
      chain.teamLeader && chain.teamLeader.id !== node.id ? chain.teamLeader : null;
    const reportingManager =
      chain.manager && chain.manager.id !== node.id ? chain.manager : null;

    return {
      user: node,
      reportingManager,
      reportingTeamLeader,
      byId,
    };
  }

  /**
   * Computes authoritative automatic CRM counts and drill-down items for a set of
   * employees across an IST date range in a single batched pass (zero N+1 queries).
   *
   * Throws DailyWorkReportHttpError(503) if any CRM query fails rather than
   * silently returning zeros.
   */
  async computeAutomaticMetricsBatch(params: {
    employeeIds: string[];
    startDateKey: string;
    endDateKey: string;
  }): Promise<Map<string, ComputedBucketData>> {
    const uniqueEmpIds = Array.from(
      new Set(params.employeeIds.filter((id) => Types.ObjectId.isValid(id))),
    );
    const bucketMap = new Map<string, ComputedBucketData>();
    if (uniqueEmpIds.length === 0) return bucketMap;

    const empObjIds = uniqueEmpIds.map((id) => new Types.ObjectId(id));
    const empIdSet = new Set(uniqueEmpIds);
    const { startUtc, endExclusiveUtc } = getIstRangeBounds(
      params.startDateKey,
      params.endDateKey,
    );

    const getBucket = (empId: string, dateKey: string): ComputedBucketData => {
      const k = `${empId}::${dateKey}`;
      let b = bucketMap.get(k);
      if (!b) {
        b = emptyBucket();
        bucketMap.set(k, b);
      }
      return b;
    };

    try {
      const [
        freshLeadDocs,
        activityDocs,
        completedTaskDocs,
        confirmedDealDocs,
      ] = await Promise.all([
        // 1. Fresh Leads: valid Data Calling leads actually created by employee in IST range
        execQuery(
          Enquiry.find(
            buildFreshLeadsQueryFilter(empObjIds, startUtc, endExclusiveUtc),
          ).select(
            '_id name mobile projectName source status currentStage createdById assignedTo managerId createdAt isReEnquiry isDeleted isArchived isDuplicate importId importRowNumber',
          ),
        ),
        // 2. Historical activity completion events by employee in IST range
        execQuery(
          EnquiryActivity.find({
            performedBy: { $in: empObjIds },
            isSystem: { $ne: true },
            actorRole: { $ne: 'SYSTEM' },
            createdAt: { $gte: startUtc, $lt: endExclusiveUtc },
            $or: [
              {
                type: {
                  $in: [
                    'SITE_VISIT_COMPLETED',
                    'MEETING_COMPLETED',
                    'DEAL_COMPLETED',
                    'TASK_STATUS_CHANGED',
                  ],
                },
              },
              {
                outcome: {
                  $in: ['SITE_VISIT_COMPLETED', 'MEETING_DONE', 'DEAL_DONE'],
                },
              },
            ],
          })
            .select(
              '_id enquiryId performedBy performedByName actorRole type outcome purpose note metadata createdAt',
            )
            .sort({ createdAt: 1 }),
        ),
        // 3. Completed FollowUpTasks (fallback when no EnquiryActivity represents the task completion)
        execQuery(
          FollowUpTask.find({
            status: 'COMPLETED',
            purpose: { $in: ['MEETING', 'SITE_VISIT'] },
            $or: [
              { completedAt: { $gte: startUtc, $lt: endExclusiveUtc } },
              { statusChangedAt: { $gte: startUtc, $lt: endExclusiveUtc } },
            ],
          }).select(
            '_id enquiryId assignedTo completedBy statusChangedBy purpose completedAt statusChangedAt followUpDate followUpTime notes outcome',
          ),
        ),
        // 4. Confirmed Deals whose confirmedAt falls in range (for verification / milestone fallback)
        execQuery(
          Enquiry.find({
            'dealDone.isConfirmed': true,
            'dealDone.confirmedAt': { $gte: startUtc, $lt: endExclusiveUtc },
          }).select(
            '_id name mobile projectName source status currentStage assignedTo managerId createdById dealDone rejection journeyMilestones createdAt',
          ),
        ),
      ]);

      // Fetch linked enquiries for activity/task references so drill-down & deal validation have full context
      const referencedEnquiryIds = new Set<string>();
      for (const act of activityDocs) {
        const eid = toIdStr(act.enquiryId);
        if (eid && Types.ObjectId.isValid(eid)) referencedEnquiryIds.add(eid);
      }
      for (const task of completedTaskDocs) {
        const eid = toIdStr(task.enquiryId);
        if (eid && Types.ObjectId.isValid(eid)) referencedEnquiryIds.add(eid);
      }

      const confirmedById = new Map<string, any>();
      for (const cd of confirmedDealDocs) {
        const id = toIdStr(cd._id);
        if (id) confirmedById.set(id, cd);
      }

      const missingRefIds = Array.from(referencedEnquiryIds).filter(
        (id) => !confirmedById.has(id),
      );
      const extraLeadDocs =
        missingRefIds.length > 0
          ? await execQuery(
              Enquiry.find({
                _id: { $in: missingRefIds.map((id) => new Types.ObjectId(id)) },
              }).select(
                '_id name mobile projectName source status currentStage assignedTo managerId createdById dealDone rejection journeyMilestones createdAt',
              ),
            )
          : [];

      const leadById = new Map<string, any>();
      for (const d of [...confirmedDealDocs, ...extraLeadDocs, ...freshLeadDocs]) {
        const id = toIdStr(d._id);
        if (id && !leadById.has(id)) {
          leadById.set(id, d);
        }
      }

      // Check existing DEAL_COMPLETED activities for confirmed deals lacking an in-scope activity
      // so we never credit a reassigned owner for a deal closed by someone else.
      const dealIdsWithActivityInScope = new Set<string>();
      for (const act of activityDocs) {
        if (act.type === 'DEAL_COMPLETED' || act.outcome === 'DEAL_DONE') {
          const eid = toIdStr(act.enquiryId);
          if (eid) dealIdsWithActivityInScope.add(eid);
        }
      }
      const unattributedConfirmedIds = confirmedDealDocs
        .map((d) => toIdStr(d._id))
        .filter((id): id is string => Boolean(id && !dealIdsWithActivityInScope.has(id)));

      const externalDealActivities =
        unattributedConfirmedIds.length > 0
          ? await execQuery(
              EnquiryActivity.find({
                enquiryId: {
                  $in: unattributedConfirmedIds.map((id) => new Types.ObjectId(id)),
                },
                $or: [{ type: 'DEAL_COMPLETED' }, { outcome: 'DEAL_DONE' }],
                isSystem: { $ne: true },
                actorRole: { $ne: 'SYSTEM' },
              }).select('_id enquiryId performedBy type outcome note createdAt'),
            )
          : [];
      const externalDealCloserByEnq = new Map<string, { closerId: string | null; act: any }>();
      for (const extAct of externalDealActivities) {
        const eid = toIdStr(extAct.enquiryId);
        if (eid && !externalDealCloserByEnq.has(eid)) {
          externalDealCloserByEnq.set(eid, {
            closerId: toIdStr(extAct.performedBy),
            act: extAct,
          });
        }
      }

      // A. Fresh Leads deduplicated by Enquiry _id (strictly DATA_CALLING created by employee)
      const seenFreshLeadIds = new Set<string>();
      for (const lead of freshLeadDocs) {
        const leadId = toIdStr(lead._id);
        const creatorId = toIdStr(lead.createdById);
        if (!leadId || !creatorId || !empIdSet.has(creatorId)) continue;
        if (lead.source !== DATA_CALLING_LEAD_SOURCE) continue;
        if (
          lead.isDeleted === true ||
          lead.isArchived === true ||
          lead.isDuplicate === true
        ) {
          continue;
        }
        if (seenFreshLeadIds.has(leadId)) continue;
        const createdAt = lead.createdAt ? new Date(lead.createdAt) : null;
        if (!createdAt || isNaN(createdAt.getTime())) continue;
        if (createdAt < startUtc || createdAt >= endExclusiveUtc) continue;

        seenFreshLeadIds.add(leadId);
        const dateKey = getIstDateKey(createdAt);
        const bucket = getBucket(creatorId, dateKey);
        const sourceLabel = formatLeadSourceLabel(lead.source) || 'Data Calling';
        bucket.counts.freshLeads += 1;
        bucket.items.freshLeads.push({
          id: leadId,
          enquiryId: leadId,
          customerName: lead.name || 'Lead',
          mobile: lead.mobile || null,
          projectName: lead.projectName || null,
          source: lead.source || null,
          currentStage: lead.currentStage || 'FOLLOW_UP',
          leadStatus: lead.status || 'ACTIVE',
          assignedTo: lead.assignedTo,
          managerId: lead.managerId,
          createdById: lead.createdById,
          timestamp: createdAt,
          isReEnquiry: Boolean(lead.isReEnquiry),
          summary: lead.isReEnquiry
            ? `Re-enquiry lead created (${sourceLabel})`
            : `Fresh lead created (${sourceLabel})`,
        });
      }

      // Track deduplication keys for site visits, meetings, and closures
      const seenVisitKeys = new Set<string>();
      const seenMeetingKeys = new Set<string>();
      const seenVisitTasks = new Set<string>();
      const seenMeetingTasks = new Set<string>();
      const seenVisitEnqDates = new Set<string>();
      const seenMeetingEnqDates = new Set<string>();
      const lastQuickVisitByEmpEnq = new Map<string, { ts: number; note: string }>();
      const lastQuickMeetingByEmpEnq = new Map<string, { ts: number; note: string }>();
      const seenClosureByEnq = new Set<string>();

      for (const act of activityDocs) {
        const empId = toIdStr(act.performedBy);
        if (!empId || !empIdSet.has(empId)) continue;
        if (act.isSystem === true || act.actorRole === 'SYSTEM') continue;

        const actDate = act.createdAt ? new Date(act.createdAt) : null;
        if (!actDate || isNaN(actDate.getTime())) continue;
        if (actDate < startUtc || actDate >= endExclusiveUtc) continue;

        const dateKey = getIstDateKey(actDate);
        const actId = toIdStr(act._id) || `${empId}-${actDate.getTime()}`;
        const enqId = toIdStr(act.enquiryId);
        const leadDoc = enqId ? leadById.get(enqId) : undefined;
        const meta = (act.metadata || {}) as Record<string, any>;
        const actType = String(act.type || '').toUpperCase();
        const actOutcome = String(act.outcome || meta.outcome || '').toUpperCase();

        // B. Site Visits Done
        const isSiteVisitTaskCompletion =
          actType === 'TASK_STATUS_CHANGED' &&
          String(meta.purpose || '').toUpperCase() === 'SITE_VISIT' &&
          String(meta.newStatus || '').toUpperCase() === 'COMPLETED';
        const isExcludedSiteVisitType =
          actType === 'SITE_VISIT_PLANNED' || actType === 'SITE_VISIT_CANCELLED';
        const isSiteVisitCompletion =
          !isExcludedSiteVisitType &&
          (actType === 'SITE_VISIT_COMPLETED' ||
            actOutcome === 'SITE_VISIT_COMPLETED' ||
            isSiteVisitTaskCompletion);

        if (isSiteVisitCompletion) {
          const taskIdRef = toIdStr(meta.taskId || meta.completedTaskId || meta.followUpId);
          let dedupeKey: string;
          let skipDuplicate = false;

          if (taskIdRef) {
            dedupeKey = `TASK:${empId}:${taskIdRef}`;
            seenVisitTasks.add(taskIdRef);
          } else if (
            String(meta.step || '').toUpperCase() === 'SITE_VISIT_PLAN' &&
            (meta.date || meta.time || meta.address)
          ) {
            dedupeKey = `PLAN:${empId}:${enqId || 'none'}:${String(meta.date || '').trim()}:${String(
              meta.time || '',
            ).trim()}:${String(meta.address || '').trim()}`;
          } else {
            const rapidKey = `${empId}::${enqId || 'none'}::${dateKey}`;
            const prev = lastQuickVisitByEmpEnq.get(rapidKey);
            const noteNorm = String(act.note || '').trim();
            if (
              prev &&
              actDate.getTime() - prev.ts <= 10_000 &&
              prev.note === noteNorm
            ) {
              skipDuplicate = true;
            }
            lastQuickVisitByEmpEnq.set(rapidKey, {
              ts: actDate.getTime(),
              note: noteNorm,
            });
            dedupeKey = `ACT:${actId}`;
          }

          if (!skipDuplicate && !seenVisitKeys.has(dedupeKey)) {
            seenVisitKeys.add(dedupeKey);
            if (enqId) seenVisitEnqDates.add(`${empId}::${enqId}::${dateKey}`);
            const bucket = getBucket(empId, dateKey);
            bucket.counts.siteVisitsDone += 1;
            bucket.items.siteVisitsDone.push({
              id: actId,
              enquiryId: enqId,
              leadDoc,
              timestamp: actDate,
              summary: act.note || 'Site visit completed',
            });
          }
          continue;
        }

        // C. Meetings Done
        const isMeetingTaskCompletion =
          actType === 'TASK_STATUS_CHANGED' &&
          String(meta.purpose || '').toUpperCase() === 'MEETING' &&
          String(meta.newStatus || '').toUpperCase() === 'COMPLETED';
        const isExcludedMeetingType =
          actType === 'MEETING_PLANNED' || actType === 'MEETING_CANCELLED';
        const isMeetingCompletion =
          !isExcludedMeetingType &&
          (actType === 'MEETING_COMPLETED' ||
            actOutcome === 'MEETING_DONE' ||
            isMeetingTaskCompletion);

        if (isMeetingCompletion) {
          const taskIdRef = toIdStr(meta.taskId || meta.completedTaskId || meta.followUpId);
          let dedupeKey: string;
          let skipDuplicate = false;

          if (taskIdRef) {
            dedupeKey = `TASK:${empId}:${taskIdRef}`;
            seenMeetingTasks.add(taskIdRef);
          } else if (
            String(meta.step || '').toUpperCase() === 'MEETING_PLAN' &&
            (meta.date || meta.time || meta.place)
          ) {
            dedupeKey = `PLAN:${empId}:${enqId || 'none'}:${String(meta.date || '').trim()}:${String(
              meta.time || '',
            ).trim()}:${String(meta.place || '').trim()}`;
          } else {
            const rapidKey = `${empId}::${enqId || 'none'}::${dateKey}`;
            const prev = lastQuickMeetingByEmpEnq.get(rapidKey);
            const noteNorm = String(act.note || '').trim();
            if (
              prev &&
              actDate.getTime() - prev.ts <= 10_000 &&
              prev.note === noteNorm
            ) {
              skipDuplicate = true;
            }
            lastQuickMeetingByEmpEnq.set(rapidKey, {
              ts: actDate.getTime(),
              note: noteNorm,
            });
            dedupeKey = `ACT:${actId}`;
          }

          if (!skipDuplicate && !seenMeetingKeys.has(dedupeKey)) {
            seenMeetingKeys.add(dedupeKey);
            if (enqId) seenMeetingEnqDates.add(`${empId}::${enqId}::${dateKey}`);
            const bucket = getBucket(empId, dateKey);
            bucket.counts.meetingsDone += 1;
            bucket.items.meetingsDone.push({
              id: actId,
              enquiryId: enqId,
              leadDoc,
              timestamp: actDate,
              summary: act.note || 'Meeting completed',
            });
          }
          continue;
        }

        // D. Closures Done (from DEAL_COMPLETED / DEAL_DONE events)
        const isClosureEvent =
          actType === 'DEAL_COMPLETED' ||
          (actOutcome === 'DEAL_DONE' &&
            actType !== 'LEAD_REJECTED' &&
            actType !== 'DEAL_LOST');
        if (isClosureEvent) {
          if (leadDoc) {
            if (
              leadDoc.dealDone?.isConfirmed === false ||
              leadDoc.rejection?.closureType === 'DEAL_LOST' ||
              (leadDoc.status === 'CLOSED' && !leadDoc.dealDone?.isConfirmed)
            ) {
              continue;
            }
          }
          const closureKey = enqId || `act:${actId}`;
          if (seenClosureByEnq.has(closureKey)) continue;
          seenClosureByEnq.add(closureKey);

          const bucket = getBucket(empId, dateKey);
          bucket.counts.closuresDone += 1;
          bucket.items.closuresDone.push({
            id: actId,
            enquiryId: enqId,
            leadDoc,
            timestamp: actDate,
            dealValue:
              typeof leadDoc?.dealDone?.price === 'number'
                ? leadDoc.dealDone.price
                : typeof meta.price === 'number'
                  ? meta.price
                  : null,
            summary: act.note || 'Deal closed',
          });
        }
      }

      // Fallback reconciliation for completed FollowUpTasks lacking EnquiryActivity
      for (const task of completedTaskDocs) {
        if (task.status !== 'COMPLETED') continue;
        const purpose = String(task.purpose || '').toUpperCase();
        if (purpose !== 'MEETING' && purpose !== 'SITE_VISIT') continue;

        const taskActorId =
          toIdStr(task.completedBy) ||
          toIdStr(task.statusChangedBy) ||
          toIdStr(task.assignedTo);
        if (!taskActorId || !empIdSet.has(taskActorId)) continue;

        const rawTs = task.completedAt || task.statusChangedAt;
        const ts = rawTs ? new Date(rawTs) : null;
        if (!ts || isNaN(ts.getTime())) continue;
        if (ts < startUtc || ts >= endExclusiveUtc) continue;

        const taskId = toIdStr(task._id) || '';
        const enqId = toIdStr(task.enquiryId);
        const dateKey = getIstDateKey(ts);
        const leadDoc = enqId ? leadById.get(enqId) : undefined;

        if (purpose === 'SITE_VISIT') {
          if (taskId && seenVisitTasks.has(taskId)) continue;
          if (enqId && seenVisitEnqDates.has(`${taskActorId}::${enqId}::${dateKey}`)) continue;
          const key = taskId ? `TASK:${taskActorId}:${taskId}` : `TASKROW:${taskActorId}:${enqId}:${ts.getTime()}`;
          if (seenVisitKeys.has(key)) continue;
          seenVisitKeys.add(key);
          const bucket = getBucket(taskActorId, dateKey);
          bucket.counts.siteVisitsDone += 1;
          bucket.items.siteVisitsDone.push({
            id: taskId || key,
            enquiryId: enqId,
            leadDoc,
            timestamp: ts,
            summary: task.notes || 'Completed site visit task',
          });
        } else {
          if (taskId && seenMeetingTasks.has(taskId)) continue;
          if (enqId && seenMeetingEnqDates.has(`${taskActorId}::${enqId}::${dateKey}`)) continue;
          const key = taskId ? `TASK:${taskActorId}:${taskId}` : `TASKROW:${taskActorId}:${enqId}:${ts.getTime()}`;
          if (seenMeetingKeys.has(key)) continue;
          seenMeetingKeys.add(key);
          const bucket = getBucket(taskActorId, dateKey);
          bucket.counts.meetingsDone += 1;
          bucket.items.meetingsDone.push({
            id: taskId || key,
            enquiryId: enqId,
            leadDoc,
            timestamp: ts,
            summary: task.notes || 'Completed meeting task',
          });
        }
      }

      // Fallback for confirmed deals without DEAL_COMPLETED activity in initial query
      for (const deal of confirmedDealDocs) {
        const enqId = toIdStr(deal._id);
        if (!enqId || seenClosureByEnq.has(enqId)) continue;
        if (deal.dealDone?.isConfirmed !== true) continue;
        if (deal.status === 'CLOSED' && deal.rejection?.closureType) continue;

        const confirmedAt = deal.dealDone?.confirmedAt
          ? new Date(deal.dealDone.confirmedAt)
          : null;
        if (!confirmedAt || isNaN(confirmedAt.getTime())) continue;
        if (confirmedAt < startUtc || confirmedAt >= endExclusiveUtc) continue;

        // If an external DEAL_COMPLETED activity exists for another employee, never re-attribute
        const ext = externalDealCloserByEnq.get(enqId);
        if (ext) {
          continue;
        }

        const milestones = Array.isArray(deal.journeyMilestones)
          ? deal.journeyMilestones
          : [];
        const dealMilestone = milestones.find(
          (m: any) => String(m?.key || '').toUpperCase() === 'DEAL_DONE',
        );
        const closerId = dealMilestone?.completedBy
          ? toIdStr(dealMilestone.completedBy)
          : toIdStr(deal.assignedTo);

        if (!closerId || !empIdSet.has(closerId)) continue;
        seenClosureByEnq.add(enqId);

        const dateKey = getIstDateKey(confirmedAt);
        const bucket = getBucket(closerId, dateKey);
        bucket.counts.closuresDone += 1;
        bucket.items.closuresDone.push({
          id: enqId,
          enquiryId: enqId,
          leadDoc: deal,
          timestamp: confirmedAt,
          dealValue:
            typeof deal.dealDone?.price === 'number' ? deal.dealDone.price : null,
          summary: `Deal finalized (${deal.dealDone?.project || deal.projectName || 'Property'})`,
        });
      }

      return bucketMap;
    } catch (err: unknown) {
      if (err instanceof DailyWorkReportHttpError) throw err;
      console.error(
        '[DailyWorkReportService] Automatic metrics query failed:',
        sanitizeErrorMessage(err),
      );
      throw new DailyWorkReportHttpError(
        503,
        'Unable to calculate CRM activity metrics right now. Please retry.',
        'METRICS_UNAVAILABLE',
      );
    }
  }

  /**
   * Builds the full view DTO for an employee on a specific IST date.
   */
  private buildReportDto(params: {
    user: DirectoryUserNode;
    reportingManager: DirectoryUserNode | null;
    reportingTeamLeader: DirectoryUserNode | null;
    reportDate: string;
    todayKey: string;
    doc: IDailyWorkReport | any | null;
    liveMetrics?: AutoMetricsSnapshot | null;
    metricsUnavailable?: boolean;
    metricsErrorMessage?: string;
  }): DailyWorkReportViewDto {
    const {
      user,
      reportingManager,
      reportingTeamLeader,
      reportDate,
      todayKey,
      doc,
      liveMetrics,
      metricsUnavailable = false,
      metricsErrorMessage,
    } = params;

    const isToday = reportDate === todayKey;
    const status: DailyWorkReportStatus = doc?.status || 'PENDING';
    const isFinalized = Boolean(doc?.finalizedAt);

    // For today (or unfinalized / pending reports), liveMetrics from CRM is authoritative.
    // For finalized historical reports, preserved snapshot values are authoritative.
    const useStoredSnapshot = Boolean(doc && !isToday && isFinalized);

    const freshLeads = useStoredSnapshot
      ? Number(doc.freshLeads ?? 0)
      : liveMetrics
        ? liveMetrics.freshLeads
        : Number(doc?.freshLeads ?? 0);
    const siteVisitsDone = useStoredSnapshot
      ? Number(doc.siteVisitsDone ?? 0)
      : liveMetrics
        ? liveMetrics.siteVisitsDone
        : Number(doc?.siteVisitsDone ?? 0);
    const meetingsDone = useStoredSnapshot
      ? Number(doc.meetingsDone ?? 0)
      : liveMetrics
        ? liveMetrics.meetingsDone
        : Number(doc?.meetingsDone ?? 0);
    const closuresDone = useStoredSnapshot
      ? Number(doc.closuresDone ?? 0)
      : liveMetrics
        ? liveMetrics.closuresDone
        : Number(doc?.closuresDone ?? 0);

    const totalCallsDone =
      doc && typeof doc.totalCallsDone === 'number' ? doc.totalCallsDone : null;
    const callsConnected =
      doc && typeof doc.callsConnected === 'number' ? doc.callsConnected : null;

    return {
      id: doc?._id ? String(doc._id) : null,
      employeeId: user.id,
      employeeCode: doc?.employeeCode || formatEmployeeCode(user.id),
      employeeName: user.name,
      employeeRole: user.role,
      reportingManagerId: reportingManager?.id || toIdStr(doc?.reportingManagerId) || null,
      reportingManagerName:
        reportingManager?.name || doc?.reportingManagerName || null,
      reportingTeamLeaderId:
        reportingTeamLeader?.id || toIdStr(doc?.reportingTeamLeaderId) || null,
      reportingTeamLeaderName:
        reportingTeamLeader?.name || doc?.reportingTeamLeaderName || null,
      reportDate,
      status,
      totalCallsDone,
      callsConnected,
      connectionRate: calculateConnectionRate(callsConnected, totalCallsDone),
      freshLeads,
      siteVisitsDone,
      meetingsDone,
      closuresDone,
      remarks: typeof doc?.remarks === 'string' ? doc.remarks : '',
      submittedAt: doc?.submittedAt ? new Date(doc.submittedAt).toISOString() : null,
      lastUpdatedAt: doc?.lastUpdatedAt
        ? new Date(doc.lastUpdatedAt).toISOString()
        : null,
      metricsUpdatedAt: doc?.metricsUpdatedAt
        ? new Date(doc.metricsUpdatedAt).toISOString()
        : liveMetrics
          ? new Date().toISOString()
          : null,
      finalizedAt: doc?.finalizedAt ? new Date(doc.finalizedAt).toISOString() : null,
      isEditable: isToday,
      metricsUnavailable,
      ...(metricsErrorMessage ? { metricsErrorMessage } : {}),
      revisionHistory: Array.isArray(doc?.revisionHistory)
        ? doc.revisionHistory.map((r: any) => ({
            updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : '',
            updatedBy: toIdStr(r.updatedBy) || '',
            updatedByName: r.updatedByName || 'Employee',
            action: r.action,
            previousValues: r.previousValues,
            newValues: r.newValues,
          }))
        : [],
    };
  }

  /**
   * Synchronizes live metrics onto today's existing DailyWorkReport (or finalizes past unfinalized reports)
   * strictly without modifying any manual employee fields.
   */
  private async syncReportMetricsSnapshot(
    doc: IDailyWorkReport | any,
    metrics: AutoMetricsSnapshot,
    isToday: boolean,
    now: Date,
  ): Promise<void> {
    if (!doc?._id || !isModelAvailable(DailyWorkReport)) return;
    if (!isToday && doc.finalizedAt) return;

    const changed =
      Number(doc.freshLeads ?? 0) !== metrics.freshLeads ||
      Number(doc.siteVisitsDone ?? 0) !== metrics.siteVisitsDone ||
      Number(doc.meetingsDone ?? 0) !== metrics.meetingsDone ||
      Number(doc.closuresDone ?? 0) !== metrics.closuresDone;

    if (isToday) {
      if (!changed && doc.metricsUpdatedAt) return;
      await DailyWorkReport.updateOne(
        { _id: doc._id },
        {
          $set: {
            freshLeads: metrics.freshLeads,
            siteVisitsDone: metrics.siteVisitsDone,
            meetingsDone: metrics.meetingsDone,
            closuresDone: metrics.closuresDone,
            metricsUpdatedAt: now,
          },
        },
      );
      doc.freshLeads = metrics.freshLeads;
      doc.siteVisitsDone = metrics.siteVisitsDone;
      doc.meetingsDone = metrics.meetingsDone;
      doc.closuresDone = metrics.closuresDone;
      doc.metricsUpdatedAt = now;
    } else {
      // Safe conditional finalization for past business day (never overwrites manual values)
      await DailyWorkReport.updateOne(
        { _id: doc._id, finalizedAt: null },
        {
          $set: {
            freshLeads: metrics.freshLeads,
            siteVisitsDone: metrics.siteVisitsDone,
            meetingsDone: metrics.meetingsDone,
            closuresDone: metrics.closuresDone,
            metricsUpdatedAt: now,
            finalizedAt: now,
          },
        },
      );
      doc.freshLeads = metrics.freshLeads;
      doc.siteVisitsDone = metrics.siteVisitsDone;
      doc.meetingsDone = metrics.meetingsDone;
      doc.closuresDone = metrics.closuresDone;
      doc.metricsUpdatedAt = now;
      doc.finalizedAt = now;
    }
  }

  /**
   * GET /me - Loads the logged-in employee's My Report state for today (or read-only past IST date).
   */
  async getMyReport(
    actor: AuthUser,
    options?: { date?: string; referenceNow?: Date },
  ): Promise<DailyWorkReportViewDto> {
    const now = options?.referenceNow ?? new Date();
    const todayKey = getIstDateKey(now);
    const targetDate = options?.date ? options.date.trim() : todayKey;

    if (!isValidIstDateKey(targetDate)) {
      throw new DailyWorkReportHttpError(400, 'Invalid report date format. Expected YYYY-MM-DD.');
    }
    if (targetDate > todayKey) {
      throw new DailyWorkReportHttpError(400, 'Future dates are not allowed for Daily Work Reports.');
    }

    const ctx = await this.loadEmployeeContext(actor.id);
    const doc = await DailyWorkReport.findOne({
      employeeId: new Types.ObjectId(actor.id),
      reportDate: targetDate,
    });

    const isToday = targetDate === todayKey;
    let liveMetrics: AutoMetricsSnapshot | null = null;
    let metricsUnavailable = false;
    let metricsErrorMessage: string | undefined;

    if (isToday || !doc || !doc.finalizedAt) {
      try {
        const bucketMap = await this.computeAutomaticMetricsBatch({
          employeeIds: [actor.id],
          startDateKey: targetDate,
          endDateKey: targetDate,
        });
        liveMetrics =
          bucketMap.get(`${actor.id}::${targetDate}`)?.counts || {
            freshLeads: 0,
            siteVisitsDone: 0,
            meetingsDone: 0,
            closuresDone: 0,
          };
        if (doc) {
          await this.syncReportMetricsSnapshot(doc, liveMetrics, isToday, now);
        }
      } catch (err: unknown) {
        if (!doc || isToday || !doc.finalizedAt) {
          metricsUnavailable = true;
          metricsErrorMessage =
            err instanceof Error
              ? err.message
              : 'Unable to fetch CRM activity metrics.';
        }
      }
    }

    return this.buildReportDto({
      user: ctx.user,
      reportingManager: ctx.reportingManager,
      reportingTeamLeader: ctx.reportingTeamLeader,
      reportDate: targetDate,
      todayKey,
      doc,
      liveMetrics,
      metricsUnavailable,
      metricsErrorMessage,
    });
  }

  /**
   * POST /me/refresh - Explicitly refreshes today's automatic CRM metrics.
   */
  async refreshMyReportMetrics(
    actor: AuthUser,
    options?: { date?: string; referenceNow?: Date },
  ): Promise<DailyWorkReportViewDto> {
    const now = options?.referenceNow ?? new Date();
    const todayKey = getIstDateKey(now);
    const targetDate = options?.date ? options.date.trim() : todayKey;

    if (!isValidIstDateKey(targetDate)) {
      throw new DailyWorkReportHttpError(400, 'Invalid report date format. Expected YYYY-MM-DD.');
    }
    if (targetDate > todayKey) {
      throw new DailyWorkReportHttpError(400, 'Future dates are not allowed.');
    }
    if (targetDate < todayKey) {
      throw new DailyWorkReportHttpError(
        403,
        'Historical reports are finalized and cannot be refreshed or modified.',
      );
    }

    const ctx = await this.loadEmployeeContext(actor.id);
    const bucketMap = await this.computeAutomaticMetricsBatch({
      employeeIds: [actor.id],
      startDateKey: targetDate,
      endDateKey: targetDate,
    });
    const liveMetrics =
      bucketMap.get(`${actor.id}::${targetDate}`)?.counts || {
        freshLeads: 0,
        siteVisitsDone: 0,
        meetingsDone: 0,
        closuresDone: 0,
      };

    const doc = await DailyWorkReport.findOne({
      employeeId: new Types.ObjectId(actor.id),
      reportDate: targetDate,
    });
    if (doc) {
      await this.syncReportMetricsSnapshot(doc, liveMetrics, true, now);
    }

    return this.buildReportDto({
      user: ctx.user,
      reportingManager: ctx.reportingManager,
      reportingTeamLeader: ctx.reportingTeamLeader,
      reportDate: targetDate,
      todayKey,
      doc,
      liveMetrics,
    });
  }

  private validateManualFields(
    input: {
      totalCallsDone?: unknown;
      callsConnected?: unknown;
      remarks?: unknown;
    },
    requireCalls: boolean,
  ): {
    totalCallsDone: number | null;
    callsConnected: number | null;
    remarks: string;
  } {
    const parseOptInt = (val: unknown, label: string): number | null => {
      if (val === undefined || val === null || val === '') return null;
      const num = typeof val === 'number' ? val : Number(val);
      if (!Number.isFinite(num) || !Number.isInteger(num)) {
        throw new DailyWorkReportHttpError(400, `${label} must be a whole number.`);
      }
      if (num < 0) {
        throw new DailyWorkReportHttpError(400, `${label} cannot be negative.`);
      }
      if (num > 100000) {
        throw new DailyWorkReportHttpError(400, `${label} value is unrealistically large.`);
      }
      return num;
    };

    const totalCallsDone = parseOptInt(input.totalCallsDone, 'Total Calls Done');
    const callsConnected = parseOptInt(input.callsConnected, 'Calls Connected');

    if (requireCalls) {
      if (totalCallsDone === null) {
        throw new DailyWorkReportHttpError(400, 'Total Calls Done is required for submission.');
      }
      if (callsConnected === null) {
        throw new DailyWorkReportHttpError(400, 'Calls Connected is required for submission.');
      }
    }

    if (
      totalCallsDone !== null &&
      callsConnected !== null &&
      callsConnected > totalCallsDone
    ) {
      throw new DailyWorkReportHttpError(
        400,
        'Calls Connected cannot exceed Total Calls Done.',
      );
    }

    const remarks = typeof input.remarks === 'string' ? input.remarks.trim() : '';
    if (remarks.length > 1000) {
      throw new DailyWorkReportHttpError(
        400,
        'Remarks / Work Summary cannot exceed 1000 characters.',
      );
    }
    if (remarks) {
      const scan = scanSensitiveContent(remarks);
      if (scan.hasProhibitedSecrets) {
        throw new DailyWorkReportHttpError(
          400,
          'Remarks contain prohibited sensitive content and cannot be saved.',
        );
      }
    }

    return { totalCallsDone, callsConnected, remarks };
  }

  private assertTodayEditable(rawDate: unknown, now: Date): string {
    const todayKey = getIstDateKey(now);
    const targetDate =
      typeof rawDate === 'string' && rawDate.trim() ? rawDate.trim() : todayKey;

    if (!isValidIstDateKey(targetDate)) {
      throw new DailyWorkReportHttpError(400, 'Invalid report date format. Expected YYYY-MM-DD.');
    }
    if (targetDate > todayKey) {
      throw new DailyWorkReportHttpError(
        400,
        'Cannot save or submit a Daily Work Report for a future date.',
      );
    }
    if (targetDate < todayKey) {
      throw new DailyWorkReportHttpError(
        403,
        'Editing cutoff passed: previous day reports are locked at midnight IST and are read-only.',
      );
    }
    return targetDate;
  }

  /**
   * Concurrency-safe upsert helper protecting against simultaneous multi-tab writes.
   */
  private async upsertDailyReportAtomic(params: {
    employeeId: string;
    reportDate: string;
    setFields: Record<string, unknown>;
    setOnInsertFields: Record<string, unknown>;
    revisionEntry: IDailyReportRevisionEntry;
  }): Promise<IDailyWorkReport> {
    const filter = {
      employeeId: new Types.ObjectId(params.employeeId),
      reportDate: params.reportDate,
    };
    const update = {
      $set: params.setFields,
      $setOnInsert: params.setOnInsertFields,
      $push: { revisionHistory: params.revisionEntry },
    };

    try {
      const updated = await DailyWorkReport.findOneAndUpdate(filter, update, {
        upsert: true,
        new: true,
        runValidators: true,
      });
      if (!updated) {
        throw new DailyWorkReportHttpError(500, 'Failed to persist Daily Work Report.');
      }
      return updated;
    } catch (err: any) {
      // Handle simultaneous first-insert race on unique index (employeeId + reportDate)
      if (err?.code === 11000 || String(err?.message || '').includes('E11000')) {
        const retried = await DailyWorkReport.findOneAndUpdate(
          filter,
          {
            $set: params.setFields,
            $push: { revisionHistory: params.revisionEntry },
          },
          {
            upsert: false,
            new: true,
            runValidators: true,
          },
        );
        if (retried) return retried;
      }
      throw err;
    }
  }

  /**
   * PUT /me/draft - Saves or updates today's draft (never downgrades an already SUBMITTED report).
   */
  async saveDraft(
    actor: AuthUser,
    input: {
      date?: string;
      totalCallsDone?: unknown;
      callsConnected?: unknown;
      remarks?: unknown;
    },
    options?: { referenceNow?: Date },
  ): Promise<DailyWorkReportViewDto> {
    const now = options?.referenceNow ?? new Date();
    const reportDate = this.assertTodayEditable(input.date, now);
    const validated = this.validateManualFields(input, false);
    const ctx = await this.loadEmployeeContext(actor.id);

    const existing = await DailyWorkReport.findOne({
      employeeId: new Types.ObjectId(actor.id),
      reportDate,
    });
    if (existing?.status === 'SUBMITTED') {
      throw new DailyWorkReportHttpError(
        409,
        'Daily Work Report has already been submitted for today. Use Update Report to modify it.',
      );
    }

    const bucketMap = await this.computeAutomaticMetricsBatch({
      employeeIds: [actor.id],
      startDateKey: reportDate,
      endDateKey: reportDate,
    });
    const liveMetrics =
      bucketMap.get(`${actor.id}::${reportDate}`)?.counts || {
        freshLeads: 0,
        siteVisitsDone: 0,
        meetingsDone: 0,
        closuresDone: 0,
      };

    const revisionEntry: IDailyReportRevisionEntry = {
      updatedAt: now,
      updatedBy: new Types.ObjectId(actor.id),
      updatedByName: ctx.user.name,
      action: 'DRAFT_SAVED',
      previousValues: existing
        ? {
            totalCallsDone: existing.totalCallsDone,
            callsConnected: existing.callsConnected,
            remarks: existing.remarks,
            status: existing.status,
          }
        : undefined,
      newValues: {
        totalCallsDone: validated.totalCallsDone,
        callsConnected: validated.callsConnected,
        remarks: validated.remarks,
        status: 'DRAFT',
      },
    };

    const doc = await this.upsertDailyReportAtomic({
      employeeId: actor.id,
      reportDate,
      setFields: {
        employeeCode: formatEmployeeCode(actor.id),
        employeeName: ctx.user.name,
        employeeRole: ctx.user.role,
        reportingManagerId: ctx.reportingManager?._id || null,
        reportingManagerName: ctx.reportingManager?.name || null,
        reportingTeamLeaderId: ctx.reportingTeamLeader?._id || null,
        reportingTeamLeaderName: ctx.reportingTeamLeader?.name || null,
        totalCallsDone: validated.totalCallsDone,
        callsConnected: validated.callsConnected,
        freshLeads: liveMetrics.freshLeads,
        siteVisitsDone: liveMetrics.siteVisitsDone,
        meetingsDone: liveMetrics.meetingsDone,
        closuresDone: liveMetrics.closuresDone,
        remarks: validated.remarks,
        status: 'DRAFT' as DailyWorkReportDbStatus,
        lastUpdatedAt: now,
        metricsUpdatedAt: now,
      },
      setOnInsertFields: {
        employeeId: new Types.ObjectId(actor.id),
        reportDate,
        submittedAt: null,
        finalizedAt: null,
        submissionNotificationSentAt: null,
      },
      revisionEntry,
    });

    return this.buildReportDto({
      user: ctx.user,
      reportingManager: ctx.reportingManager,
      reportingTeamLeader: ctx.reportingTeamLeader,
      reportDate,
      todayKey: reportDate,
      doc,
      liveMetrics,
    });
  }

  /**
   * POST /me/submit - Submits today's report, recomputes automatic CRM counts on backend,
   * prevents duplicate reports, and sends WORK_REPORT_SUBMITTED only on first submission.
   */
  async submitReport(
    actor: AuthUser,
    input: {
      date?: string;
      totalCallsDone?: unknown;
      callsConnected?: unknown;
      remarks?: unknown;
    },
    options?: { referenceNow?: Date; suppressNotifications?: boolean },
  ): Promise<{ report: DailyWorkReportViewDto; isFirstSubmission: boolean }> {
    const now = options?.referenceNow ?? new Date();
    const reportDate = this.assertTodayEditable(input.date, now);
    const validated = this.validateManualFields(input, true);
    const ctx = await this.loadEmployeeContext(actor.id);

    const existing = await DailyWorkReport.findOne({
      employeeId: new Types.ObjectId(actor.id),
      reportDate,
    });

    const bucketMap = await this.computeAutomaticMetricsBatch({
      employeeIds: [actor.id],
      startDateKey: reportDate,
      endDateKey: reportDate,
    });
    const liveMetrics =
      bucketMap.get(`${actor.id}::${reportDate}`)?.counts || {
        freshLeads: 0,
        siteVisitsDone: 0,
        meetingsDone: 0,
        closuresDone: 0,
      };

    const wasAlreadySubmitted = existing?.status === 'SUBMITTED';
    const action: DailyReportRevisionAction = wasAlreadySubmitted ? 'UPDATED' : 'SUBMITTED';

    const revisionEntry: IDailyReportRevisionEntry = {
      updatedAt: now,
      updatedBy: new Types.ObjectId(actor.id),
      updatedByName: ctx.user.name,
      action,
      previousValues: existing
        ? {
            totalCallsDone: existing.totalCallsDone,
            callsConnected: existing.callsConnected,
            remarks: existing.remarks,
            status: existing.status,
          }
        : undefined,
      newValues: {
        totalCallsDone: validated.totalCallsDone,
        callsConnected: validated.callsConnected,
        remarks: validated.remarks,
        status: 'SUBMITTED',
      },
    };

    const setFields: Record<string, unknown> = {
      employeeCode: formatEmployeeCode(actor.id),
      employeeName: ctx.user.name,
      employeeRole: ctx.user.role,
      reportingManagerId: ctx.reportingManager?._id || null,
      reportingManagerName: ctx.reportingManager?.name || null,
      reportingTeamLeaderId: ctx.reportingTeamLeader?._id || null,
      reportingTeamLeaderName: ctx.reportingTeamLeader?.name || null,
      totalCallsDone: validated.totalCallsDone,
      callsConnected: validated.callsConnected,
      freshLeads: liveMetrics.freshLeads,
      siteVisitsDone: liveMetrics.siteVisitsDone,
      meetingsDone: liveMetrics.meetingsDone,
      closuresDone: liveMetrics.closuresDone,
      remarks: validated.remarks,
      status: 'SUBMITTED' as DailyWorkReportDbStatus,
      lastUpdatedAt: now,
      metricsUpdatedAt: now,
    };

    if (!existing?.submittedAt) {
      setFields.submittedAt = now;
    }

    const doc = await this.upsertDailyReportAtomic({
      employeeId: actor.id,
      reportDate,
      setFields,
      setOnInsertFields: {
        employeeId: new Types.ObjectId(actor.id),
        reportDate,
        finalizedAt: null,
        submissionNotificationSentAt: null,
      },
      revisionEntry,
    });

    // Ensure submittedAt is preserved if a concurrent request created it first
    if (!doc.submittedAt) {
      await DailyWorkReport.updateOne(
        { _id: doc._id, submittedAt: null },
        { $set: { submittedAt: now } },
      );
      doc.submittedAt = now;
    }

    // Atomic first-submission notification lock: concurrent tabs/retries send at most ONE notification
    let isFirstSubmission = false;
    const notifClaim = await DailyWorkReport.findOneAndUpdate(
      {
        _id: doc._id,
        status: 'SUBMITTED',
        submissionNotificationSentAt: null,
      },
      {
        $set: { submissionNotificationSentAt: now },
      },
      { new: true },
    );

    await notificationJobService
      .cancelDailyWorkReportReminderJob(actor.id, reportDate, now)
      .catch(() => {});

    if (notifClaim) {
      isFirstSubmission = true;
      doc.submissionNotificationSentAt = now;

      if (!options?.suppressNotifications) {
        const formattedDate = formatIstLongDate(reportDate);
        const rate = calculateConnectionRate(
          validated.callsConnected,
          validated.totalCallsDone,
        );
        const statsSummary = `${validated.totalCallsDone} calls (${validated.callsConnected} connected, ${rate}%), ${liveMetrics.freshLeads} fresh leads, ${liveMetrics.meetingsDone} meetings, ${liveMetrics.siteVisitsDone} visits, ${liveMetrics.closuresDone} closures`;

        await notificationService
          .dispatchCrmEvent({
            eventType: 'WORK_REPORT_SUBMITTED',
            actor: { id: actor.id, name: ctx.user.name, role: ctx.user.role },
            enquiry: { _id: actor.id, name: ctx.user.name },
            payload: {
              dailyWorkReportId: String(doc._id),
              reportDate,
              formattedDate,
              summaryNotes: validated.remarks,
              statsSummary,
              period: 'today',
            },
          })
          .catch((notifErr) => {
            console.warn(
              '[DailyWorkReportService] Submission notification warning:',
              sanitizeErrorMessage(notifErr),
            );
          });
      }
    }

    return {
      report: this.buildReportDto({
        user: ctx.user,
        reportingManager: ctx.reportingManager,
        reportingTeamLeader: ctx.reportingTeamLeader,
        reportDate,
        todayKey: reportDate,
        doc,
        liveMetrics,
      }),
      isFirstSubmission,
    };
  }

  /**
   * PATCH /me/update - Updates an already-submitted same-day report before midnight IST.
   * Preserves submittedAt, records lastUpdatedAt + revisionHistory, and never resends submission notifications.
   */
  async updateReport(
    actor: AuthUser,
    input: {
      date?: string;
      totalCallsDone?: unknown;
      callsConnected?: unknown;
      remarks?: unknown;
    },
    options?: { referenceNow?: Date },
  ): Promise<DailyWorkReportViewDto> {
    const now = options?.referenceNow ?? new Date();
    const reportDate = this.assertTodayEditable(input.date, now);
    const validated = this.validateManualFields(input, true);
    const ctx = await this.loadEmployeeContext(actor.id);

    const existing = await DailyWorkReport.findOne({
      employeeId: new Types.ObjectId(actor.id),
      reportDate,
    });
    if (!existing || existing.status !== 'SUBMITTED') {
      throw new DailyWorkReportHttpError(
        400,
        'No submitted report found for today. Please submit the report first.',
      );
    }

    const bucketMap = await this.computeAutomaticMetricsBatch({
      employeeIds: [actor.id],
      startDateKey: reportDate,
      endDateKey: reportDate,
    });
    const liveMetrics =
      bucketMap.get(`${actor.id}::${reportDate}`)?.counts || {
        freshLeads: 0,
        siteVisitsDone: 0,
        meetingsDone: 0,
        closuresDone: 0,
      };

    const revisionEntry: IDailyReportRevisionEntry = {
      updatedAt: now,
      updatedBy: new Types.ObjectId(actor.id),
      updatedByName: ctx.user.name,
      action: 'UPDATED',
      previousValues: {
        totalCallsDone: existing.totalCallsDone,
        callsConnected: existing.callsConnected,
        remarks: existing.remarks,
        status: existing.status,
      },
      newValues: {
        totalCallsDone: validated.totalCallsDone,
        callsConnected: validated.callsConnected,
        remarks: validated.remarks,
        status: 'SUBMITTED',
      },
    };

    const doc = await this.upsertDailyReportAtomic({
      employeeId: actor.id,
      reportDate,
      setFields: {
        employeeCode: formatEmployeeCode(actor.id),
        employeeName: ctx.user.name,
        employeeRole: ctx.user.role,
        reportingManagerId: ctx.reportingManager?._id || null,
        reportingManagerName: ctx.reportingManager?.name || null,
        reportingTeamLeaderId: ctx.reportingTeamLeader?._id || null,
        reportingTeamLeaderName: ctx.reportingTeamLeader?.name || null,
        totalCallsDone: validated.totalCallsDone,
        callsConnected: validated.callsConnected,
        freshLeads: liveMetrics.freshLeads,
        siteVisitsDone: liveMetrics.siteVisitsDone,
        meetingsDone: liveMetrics.meetingsDone,
        closuresDone: liveMetrics.closuresDone,
        remarks: validated.remarks,
        lastUpdatedAt: now,
        metricsUpdatedAt: now,
      },
      setOnInsertFields: {
        employeeId: new Types.ObjectId(actor.id),
        reportDate,
      },
      revisionEntry,
    });

    return this.buildReportDto({
      user: ctx.user,
      reportingManager: ctx.reportingManager,
      reportingTeamLeader: ctx.reportingTeamLeader,
      reportDate,
      todayKey: reportDate,
      doc,
      liveMetrics,
    });
  }

  /**
   * GET /me/history - Returns the authenticated employee's own report history + weekly/monthly totals.
   */
  async getMyReportHistory(
    actor: AuthUser,
    query: {
      preset?: string;
      startDate?: string;
      endDate?: string;
      page?: number;
      limit?: number;
      referenceNow?: Date;
    } = {},
  ): Promise<MyReportHistoryResult> {
    const now = query.referenceNow ?? new Date();
    const range = resolveReportFilterDateRange({
      preset: query.preset || 'month',
      startDate: query.startDate,
      endDate: query.endDate,
      referenceNow: now,
    });
    const ctx = await this.loadEmployeeContext(actor.id);

    const [docsInRange, weekRange, monthRange] = await Promise.all([
      execQuery(
        DailyWorkReport.find({
          employeeId: new Types.ObjectId(actor.id),
          reportDate: { $gte: range.startDateKey, $lte: range.endDateKey },
        }).sort({ reportDate: -1 }),
      ),
      Promise.resolve(
        resolveReportFilterDateRange({ preset: 'week', referenceNow: now }),
      ),
      Promise.resolve(
        resolveReportFilterDateRange({ preset: 'month', referenceNow: now }),
      ),
    ]);

    const [weekDocs, monthDocs] = await Promise.all([
      execQuery(
        DailyWorkReport.find({
          employeeId: new Types.ObjectId(actor.id),
          reportDate: { $gte: weekRange.startDateKey, $lte: weekRange.endDateKey },
        }),
      ),
      execQuery(
        DailyWorkReport.find({
          employeeId: new Types.ObjectId(actor.id),
          reportDate: { $gte: monthRange.startDateKey, $lte: monthRange.endDateKey },
        }),
      ),
    ]);

    // Ensure today's metrics are live if today falls inside the range
    const needsLiveDates = new Set<string>();
    for (const d of [...docsInRange, ...weekDocs, ...monthDocs]) {
      if (d.reportDate === range.todayKey || !d.finalizedAt) {
        needsLiveDates.add(d.reportDate);
      }
    }
    let liveBucketMap = new Map<string, ComputedBucketData>();
    if (needsLiveDates.size > 0) {
      const sortedDates = Array.from(needsLiveDates).sort();
      liveBucketMap = await this.computeAutomaticMetricsBatch({
        employeeIds: [actor.id],
        startDateKey: sortedDates[0],
        endDateKey: sortedDates[sortedDates.length - 1],
      });
    }

    const toDto = (d: any): DailyWorkReportViewDto => {
      const live = liveBucketMap.get(`${actor.id}::${d.reportDate}`)?.counts || null;
      return this.buildReportDto({
        user: ctx.user,
        reportingManager: ctx.reportingManager,
        reportingTeamLeader: ctx.reportingTeamLeader,
        reportDate: d.reportDate,
        todayKey: range.todayKey,
        doc: d,
        liveMetrics: live,
      });
    };

    const allFilteredDtos = docsInRange.map(toDto);
    const weekDtos = weekDocs.map(toDto);
    const monthDtos = monthDocs.map(toDto);

    const summarize = (list: DailyWorkReportViewDto[]): ReportHistoryTotalsDto => {
      let totalCalls = 0;
      let callsConnected = 0;
      let freshLeads = 0;
      let siteVisitsDone = 0;
      let meetingsDone = 0;
      let closuresDone = 0;
      let submittedCount = 0;
      for (const r of list) {
        if (r.status === 'SUBMITTED') submittedCount += 1;
        totalCalls += r.totalCallsDone ?? 0;
        callsConnected += r.callsConnected ?? 0;
        freshLeads += r.freshLeads;
        siteVisitsDone += r.siteVisitsDone;
        meetingsDone += r.meetingsDone;
        closuresDone += r.closuresDone;
      }
      return {
        daysCount: list.length,
        submittedCount,
        totalCalls,
        callsConnected,
        connectionRate: calculateConnectionRate(callsConnected, totalCalls),
        freshLeads,
        siteVisitsDone,
        meetingsDone,
        closuresDone,
      };
    };

    const page = Math.max(1, Math.floor(query.page || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(query.limit || 10)));
    const total = allFilteredDtos.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const paginated = allFilteredDtos.slice((safePage - 1) * limit, safePage * limit);

    return {
      reports: paginated,
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
      dateRange: {
        preset: range.preset,
        startDate: range.startDateKey,
        endDate: range.endDateKey,
        todayDate: range.todayKey,
      },
      filteredTotals: summarize(allFilteredDtos),
      weeklyTotals: summarize(weekDtos),
      monthlyTotals: summarize(monthDtos),
    };
  }

  /**
   * Resolves all team report rows & aggregate summary for ADMIN / MANAGER / TEAM_LEADER.
   * Used identically by both GET /team and GET /team/export.
   */
  private async resolveTeamReportsDataset(
    actor: AuthUser,
    query: {
      preset?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      role?: string;
      managerId?: string;
      teamLeaderId?: string;
      status?: string;
      employeeId?: string;
      referenceNow?: Date;
    },
  ): Promise<{
    summary: TeamReportSummaryDto;
    allRows: DailyWorkReportViewDto[];
    dateRange: {
      preset: string;
      startDate: string;
      endDate: string;
      todayDate: string;
    };
    filterOptions: {
      roles: UserRole[];
      managers: Array<{ id: string; name: string }>;
      teamLeaders: Array<{ id: string; name: string; managerId: string | null }>;
    };
    metricsUnavailable: boolean;
    metricsErrorMessage?: string;
  }> {
    if (actor.role === 'SALES') {
      throw new DailyWorkReportHttpError(
        403,
        'Access denied: Sales Agents cannot access Team Reports.',
      );
    }

    const now = query.referenceNow ?? new Date();
    const range = resolveReportFilterDateRange({
      preset: query.preset || 'today',
      startDate: query.startDate,
      endDate: query.endDate,
      referenceNow: now,
    });

    const scope = await resolveCallerHierarchyScope(actor, {
      includeInactiveForAdmin: true,
    });

    const authorizedEmpIds = new Set(scope.visibleEmployeeIds);

    // Load user updatedAt timestamps for deactivation cutoff checks
    const userDocs = await execQuery(
      User.find({
        _id: {
          $in: Array.from(authorizedEmpIds)
            .filter((id) => Types.ObjectId.isValid(id))
            .map((id) => new Types.ObjectId(id)),
        },
      }).select('_id name role isActive isTeamActive managerId createdAt updatedAt'),
    );
    const userMetaMap = new Map<string, { createdAt?: Date; updatedAt?: Date; isActive: boolean }>();
    for (const ud of userDocs) {
      const uid = toIdStr(ud._id);
      if (uid) {
        userMetaMap.set(uid, {
          createdAt: ud.createdAt ? new Date(ud.createdAt) : undefined,
          updatedAt: ud.updatedAt ? new Date(ud.updatedAt) : undefined,
          isActive: ud.isActive !== false,
        });
      }
    }

    // Build authorized filter options strictly inside viewer's hierarchy
    const authorizedNodes = Array.from(authorizedEmpIds)
      .map((id) => scope.byId.get(id))
      .filter((u): u is DirectoryUserNode => Boolean(u && REPORT_ELIGIBLE_ROLES.includes(u.role)));

    const roleSet = new Set<UserRole>();
    const managerOptions: Array<{ id: string; name: string }> = [];
    const tlOptions: Array<{ id: string; name: string; managerId: string | null }> = [];
    for (const node of authorizedNodes) {
      roleSet.add(node.role);
      if (node.role === 'MANAGER' && node.isActive) {
        managerOptions.push({ id: node.id, name: node.name });
      } else if (node.role === 'TEAM_LEADER' && node.isActive) {
        tlOptions.push({
          id: node.id,
          name: node.name,
          managerId: node.managerId,
        });
      }
    }
    managerOptions.sort((a, b) => a.name.localeCompare(b.name));
    tlOptions.sort((a, b) => a.name.localeCompare(b.name));

    // Apply employee-level filters strictly within authorized scope
    let filteredEmployees = [...authorizedNodes];

    if (query.employeeId && query.employeeId !== 'ALL') {
      if (!Types.ObjectId.isValid(query.employeeId)) {
        throw new DailyWorkReportHttpError(400, 'Invalid employeeId filter.');
      }
      if (!authorizedEmpIds.has(query.employeeId)) {
        throw new DailyWorkReportHttpError(
          403,
          'Access denied: Requested employee is outside your reporting hierarchy.',
        );
      }
      filteredEmployees = filteredEmployees.filter((u) => u.id === query.employeeId);
    }

    if (query.role && query.role !== 'ALL') {
      const upperRole = query.role.trim().toUpperCase() as UserRole;
      filteredEmployees = filteredEmployees.filter((u) => u.role === upperRole);
    }

    if (query.managerId && query.managerId !== 'ALL') {
      if (!Types.ObjectId.isValid(query.managerId)) {
        throw new DailyWorkReportHttpError(400, 'Invalid reporting manager filter.');
      }
      if (
        actor.role !== 'ADMIN' &&
        query.managerId !== actor.id &&
        !authorizedEmpIds.has(query.managerId)
      ) {
        throw new DailyWorkReportHttpError(
          403,
          'Access denied: Reporting Manager filter is outside your hierarchy.',
        );
      }
      filteredEmployees = filteredEmployees.filter((u) => {
        if (u.id === query.managerId) return true;
        const chain = resolveSupervisorChainForUser(u.id, scope.byId);
        return chain.manager?.id === query.managerId;
      });
    }

    if (query.teamLeaderId && query.teamLeaderId !== 'ALL') {
      if (!Types.ObjectId.isValid(query.teamLeaderId)) {
        throw new DailyWorkReportHttpError(400, 'Invalid team leader filter.');
      }
      if (
        actor.role !== 'ADMIN' &&
        query.teamLeaderId !== actor.id &&
        !authorizedEmpIds.has(query.teamLeaderId)
      ) {
        throw new DailyWorkReportHttpError(
          403,
          'Access denied: Team Leader filter is outside your hierarchy.',
        );
      }
      filteredEmployees = filteredEmployees.filter((u) => {
        if (u.id === query.teamLeaderId) return true;
        const chain = resolveSupervisorChainForUser(u.id, scope.byId);
        return chain.teamLeader?.id === query.teamLeaderId;
      });
    }

    if (query.search && query.search.trim()) {
      const needle = query.search.trim().toLowerCase();
      filteredEmployees = filteredEmployees.filter((u) => {
        const empCode = formatEmployeeCode(u.id).toLowerCase();
        return (
          u.name.toLowerCase().includes(needle) ||
          u.email.toLowerCase().includes(needle) ||
          empCode.includes(needle)
        );
      });
    }

    const filteredEmpIds = filteredEmployees.map((u) => u.id);
    const filteredEmpObjIds = filteredEmpIds
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));

    const existingDocs =
      filteredEmpObjIds.length > 0
        ? await execQuery(
            DailyWorkReport.find({
              employeeId: { $in: filteredEmpObjIds },
              reportDate: { $gte: range.startDateKey, $lte: range.endDateKey },
            }),
          )
        : [];

    const docByEmpDate = new Map<string, any>();
    for (const d of existingDocs) {
      const eid = toIdStr(d.employeeId);
      if (eid && d.reportDate) {
        docByEmpDate.set(`${eid}::${d.reportDate}`, d);
      }
    }

    // Batch compute live/historical automatic CRM metrics across all filtered employees & date range
    let bucketMap = new Map<string, ComputedBucketData>();
    let metricsUnavailable = false;
    let metricsErrorMessage: string | undefined;

    if (filteredEmpIds.length > 0) {
      try {
        bucketMap = await this.computeAutomaticMetricsBatch({
          employeeIds: filteredEmpIds,
          startDateKey: range.startDateKey,
          endDateKey: range.endDateKey,
        });
      } catch (err: unknown) {
        metricsUnavailable = true;
        metricsErrorMessage =
          err instanceof Error ? err.message : 'Unable to fetch CRM activity metrics.';
      }
    }

    const allDates = enumerateIstDateKeys(range.startDateKey, range.endDateKey, 93);
    const workingConfig = getConfiguredNonWorkingConfig();
    const statusFilterUpper = query.status ? query.status.trim().toUpperCase() : 'ALL';

    const allRows: DailyWorkReportViewDto[] = [];
    const distinctEmployeesInRows = new Set<string>();

    for (const dateKey of [...allDates].reverse()) {
      if (dateKey > range.todayKey) continue;
      const isWorkingDay = isIstDateWorkingDay(dateKey, workingConfig);

      for (const emp of filteredEmployees) {
        const key = `${emp.id}::${dateKey}`;
        const existingDoc = docByEmpDate.get(key) || null;
        const meta = userMetaMap.get(emp.id);

        // Respect working-day/holiday config unless an actual report record exists
        if (!isWorkingDay && !existingDoc) {
          continue;
        }

        // Do not generate pending entries before employee's joining date
        const createdDate = emp.createdAt || meta?.createdAt;
        if (createdDate && !existingDoc) {
          const joinIstKey = getIstDateKey(new Date(createdDate));
          if (dateKey < joinIstKey) continue;
        }

        // Do not generate pending entries after deactivation
        const isActive = meta ? meta.isActive : emp.isActive;
        if (!isActive && !existingDoc) {
          const deactivatedAt = meta?.updatedAt;
          if (!deactivatedAt) continue;
          const deactKey = getIstDateKey(new Date(deactivatedAt));
          if (dateKey >= deactKey) continue;
        }

        const chain = resolveSupervisorChainForUser(emp.id, scope.byId);
        const reportingTL =
          chain.teamLeader && chain.teamLeader.id !== emp.id ? chain.teamLeader : null;
        const reportingMgr =
          chain.manager && chain.manager.id !== emp.id ? chain.manager : null;

        const liveCounts = bucketMap.get(key)?.counts || {
          freshLeads: 0,
          siteVisitsDone: 0,
          meetingsDone: 0,
          closuresDone: 0,
        };

        const dto = this.buildReportDto({
          user: emp,
          reportingManager: reportingMgr,
          reportingTeamLeader: reportingTL,
          reportDate: dateKey,
          todayKey: range.todayKey,
          doc: existingDoc,
          liveMetrics: metricsUnavailable ? null : liveCounts,
          metricsUnavailable: metricsUnavailable && (!existingDoc || dateKey === range.todayKey || !existingDoc.finalizedAt),
          metricsErrorMessage,
        });

        if (statusFilterUpper !== 'ALL' && dto.status !== statusFilterUpper) {
          continue;
        }

        allRows.push(dto);
        distinctEmployeesInRows.add(emp.id);
      }
    }

    // Stable deterministic sort: newest reportDate first, then status (SUBMITTED, DRAFT, PENDING), then name, then employeeId
    const statusRank: Record<DailyWorkReportStatus, number> = {
      SUBMITTED: 0,
      DRAFT: 1,
      PENDING: 2,
    };
    allRows.sort((a, b) => {
      if (a.reportDate !== b.reportDate) {
        return b.reportDate.localeCompare(a.reportDate);
      }
      if (statusRank[a.status] !== statusRank[b.status]) {
        return statusRank[a.status] - statusRank[b.status];
      }
      const nameCmp = a.employeeName.localeCompare(b.employeeName);
      if (nameCmp !== 0) return nameCmp;
      return a.employeeId.localeCompare(b.employeeId);
    });

    // Calculate summary cards over the COMPLETE filtered dataset (not only current page)
    let reportsSubmitted = 0;
    let reportsDraft = 0;
    let reportsPending = 0;
    let totalCalls = 0;
    let callsConnected = 0;
    let freshLeads = 0;
    let siteVisitsDone = 0;
    let meetingsDone = 0;
    let closuresDone = 0;

    for (const r of allRows) {
      if (r.status === 'SUBMITTED') reportsSubmitted += 1;
      else if (r.status === 'DRAFT') reportsDraft += 1;
      else reportsPending += 1;

      totalCalls += r.totalCallsDone ?? 0;
      callsConnected += r.callsConnected ?? 0;
      freshLeads += r.freshLeads;
      siteVisitsDone += r.siteVisitsDone;
      meetingsDone += r.meetingsDone;
      closuresDone += r.closuresDone;
    }

    const summary: TeamReportSummaryDto = {
      totalEmployees: distinctEmployeesInRows.size,
      totalReportSlots: allRows.length,
      isMultiDayRange: range.startDateKey !== range.endDateKey,
      reportsSubmitted,
      reportsDraft,
      reportsPending,
      totalCalls,
      callsConnected,
      freshLeads,
      siteVisitsDone,
      meetingsDone,
      closuresDone,
      overallConnectionRate: calculateConnectionRate(callsConnected, totalCalls),
    };

    return {
      summary,
      allRows,
      dateRange: {
        preset: range.preset,
        startDate: range.startDateKey,
        endDate: range.endDateKey,
        todayDate: range.todayKey,
      },
      filterOptions: {
        roles: Array.from(roleSet),
        managers: managerOptions,
        teamLeaders: tlOptions,
      },
      metricsUnavailable,
      metricsErrorMessage,
    };
  }

  /**
   * GET /team - Paginated Team Reports dashboard API.
   */
  async getTeamReports(
    actor: AuthUser,
    query: {
      preset?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      role?: string;
      managerId?: string;
      teamLeaderId?: string;
      status?: string;
      employeeId?: string;
      page?: number;
      limit?: number;
      referenceNow?: Date;
    } = {},
  ): Promise<TeamReportsListResult> {
    const dataset = await this.resolveTeamReportsDataset(actor, query);
    const page = Math.max(1, Math.floor(query.page || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(query.limit || 10)));
    const total = dataset.allRows.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const paginated = dataset.allRows.slice(
      (safePage - 1) * limit,
      safePage * limit,
    );

    return {
      summary: dataset.summary,
      reports: paginated,
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
      dateRange: dataset.dateRange,
      filterOptions: dataset.filterOptions,
      metricsUnavailable: dataset.metricsUnavailable,
      metricsErrorMessage: dataset.metricsErrorMessage,
    };
  }

  /**
   * GET /team/export - Generates an Excel (.xlsx) workbook over the entire authorized filtered dataset.
   */
  async exportTeamReportsExcel(
    actor: AuthUser,
    query: {
      preset?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      role?: string;
      managerId?: string;
      teamLeaderId?: string;
      status?: string;
      employeeId?: string;
      referenceNow?: Date;
    } = {},
  ): Promise<{ buffer: Buffer; filename: string; rowCount: number }> {
    const dataset = await this.resolveTeamReportsDataset(actor, query);

    const headers = [
      'Employee Name',
      'Employee ID',
      'Role',
      'Date',
      'Total Calls',
      'Connected Calls',
      'Connection Rate (%)',
      'Fresh Leads',
      'Site Visits Done',
      'Meetings Done',
      'Closures Done',
      'Remarks',
      'Submission Status',
      'Submitted Time',
      'Last Updated Time',
    ];

    const rows = dataset.allRows.map((r) => [
      sanitizeExcelCellText(r.employeeName),
      sanitizeExcelCellText(r.employeeCode),
      sanitizeExcelCellText(r.employeeRole === 'TEAM_LEADER' ? 'Team Leader' : r.employeeRole === 'SALES' ? 'Sales Agent' : r.employeeRole),
      sanitizeExcelCellText(r.reportDate),
      r.totalCallsDone !== null ? r.totalCallsDone : '--',
      r.callsConnected !== null ? r.callsConnected : '--',
      r.totalCallsDone !== null ? `${r.connectionRate}%` : '--',
      r.freshLeads,
      r.siteVisitsDone,
      r.meetingsDone,
      r.closuresDone,
      sanitizeExcelCellText(r.remarks || ''),
      sanitizeExcelCellText(r.status),
      sanitizeExcelCellText(formatIstDateTime(r.submittedAt)),
      sanitizeExcelCellText(formatIstDateTime(r.lastUpdatedAt)),
    ]);

    const worksheet = xlsx.utils.aoa_to_sheet([headers, ...rows]);
    worksheet['!cols'] = [
      { wch: 24 },
      { wch: 14 },
      { wch: 14 },
      { wch: 13 },
      { wch: 12 },
      { wch: 15 },
      { wch: 18 },
      { wch: 12 },
      { wch: 16 },
      { wch: 14 },
      { wch: 14 },
      { wch: 40 },
      { wch: 16 },
      { wch: 22 },
      { wch: 22 },
    ];

    const workbook = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(workbook, worksheet, 'Daily Work Reports');
    const buffer = xlsx.write(workbook, {
      type: 'buffer',
      bookType: 'xlsx',
    }) as Buffer;

    const filename = `daily-work-reports-${dataset.dateRange.startDate}${
      dataset.dateRange.endDate !== dataset.dateRange.startDate
        ? `-to-${dataset.dateRange.endDate}`
        : ''
    }.xlsx`;

    return { buffer, filename, rowCount: rows.length };
  }

  /**
   * GET /employees/:employeeId - Detailed report for an authorized employee on a date,
   * plus their recent report history.
   */
  async getEmployeeReportDetails(
    actor: AuthUser,
    targetEmployeeId: string,
    options?: { date?: string; referenceNow?: Date },
  ): Promise<{
    report: DailyWorkReportViewDto;
    recentHistory: DailyWorkReportViewDto[];
  }> {
    const authRes = await authorizeTargetEmployeeAccess(actor, targetEmployeeId);
    if (!authRes.allowed || !authRes.targetUser || !authRes.scope) {
      throw new DailyWorkReportHttpError(
        authRes.statusCode,
        authRes.message || 'Access denied.',
      );
    }

    const now = options?.referenceNow ?? new Date();
    const todayKey = getIstDateKey(now);
    const targetDate = options?.date ? options.date.trim() : todayKey;

    if (!isValidIstDateKey(targetDate)) {
      throw new DailyWorkReportHttpError(400, 'Invalid report date format. Expected YYYY-MM-DD.');
    }
    if (targetDate > todayKey) {
      throw new DailyWorkReportHttpError(400, 'Future dates are not allowed.');
    }

    const ctx = await this.loadEmployeeContext(targetEmployeeId, authRes.scope.byId);
    const [doc, recentDocs] = await Promise.all([
      DailyWorkReport.findOne({
        employeeId: new Types.ObjectId(targetEmployeeId),
        reportDate: targetDate,
      }),
      execQuery(
        DailyWorkReport.find({
          employeeId: new Types.ObjectId(targetEmployeeId),
          reportDate: { $lte: todayKey },
        })
          .sort({ reportDate: -1 })
          .limit(15),
      ),
    ]);

    const isToday = targetDate === todayKey;
    let liveMetrics: AutoMetricsSnapshot | null = null;
    let metricsUnavailable = false;
    let metricsErrorMessage: string | undefined;

    if (isToday || !doc || !doc.finalizedAt) {
      try {
        const bucketMap = await this.computeAutomaticMetricsBatch({
          employeeIds: [targetEmployeeId],
          startDateKey: targetDate,
          endDateKey: targetDate,
        });
        liveMetrics =
          bucketMap.get(`${targetEmployeeId}::${targetDate}`)?.counts || {
            freshLeads: 0,
            siteVisitsDone: 0,
            meetingsDone: 0,
            closuresDone: 0,
          };
      } catch (err: unknown) {
        metricsUnavailable = true;
        metricsErrorMessage =
          err instanceof Error ? err.message : 'Unable to fetch CRM activity metrics.';
      }
    }

    const report = this.buildReportDto({
      user: ctx.user,
      reportingManager: ctx.reportingManager,
      reportingTeamLeader: ctx.reportingTeamLeader,
      reportDate: targetDate,
      todayKey,
      doc,
      liveMetrics,
      metricsUnavailable,
      metricsErrorMessage,
    });

    const recentHistory = recentDocs.map((d) =>
      this.buildReportDto({
        user: ctx.user,
        reportingManager: ctx.reportingManager,
        reportingTeamLeader: ctx.reportingTeamLeader,
        reportDate: d.reportDate,
        todayKey,
        doc: d,
        liveMetrics: d.reportDate === targetDate ? liveMetrics : undefined,
      }),
    );

    return { report, recentHistory };
  }

  /**
   * GET /employees/:employeeId/drilldown - Returns exact matching records for clickable
   * automatic metric counters using identical query + deduplication conditions, enforcing
   * viewer's lead access permissions (masking restricted PII).
   */
  async getEmployeeMetricDrilldown(
    actor: AuthUser,
    targetEmployeeId: string,
    query: {
      date?: string;
      metric: DrilldownMetricKey;
      page?: number;
      limit?: number;
      referenceNow?: Date;
    },
  ): Promise<{
    metric: DrilldownMetricKey;
    reportDate: string;
    records: DrilldownRecordItem[];
    pagination: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    };
  }> {
    const authRes = await authorizeTargetEmployeeAccess(actor, targetEmployeeId);
    if (!authRes.allowed || !authRes.scope) {
      throw new DailyWorkReportHttpError(
        authRes.statusCode,
        authRes.message || 'Access denied.',
      );
    }

    const now = query.referenceNow ?? new Date();
    const todayKey = getIstDateKey(now);
    const targetDate = query.date ? query.date.trim() : todayKey;

    if (!isValidIstDateKey(targetDate)) {
      throw new DailyWorkReportHttpError(400, 'Invalid report date format. Expected YYYY-MM-DD.');
    }
    if (targetDate > todayKey) {
      throw new DailyWorkReportHttpError(400, 'Future dates are not allowed.');
    }

    const bucketMap = await this.computeAutomaticMetricsBatch({
      employeeIds: [targetEmployeeId],
      startDateKey: targetDate,
      endDateKey: targetDate,
    });
    const bucket = bucketMap.get(`${targetEmployeeId}::${targetDate}`) || emptyBucket();
    const scope = authRes.scope;

    let rawRecords: DrilldownRecordItem[] = [];

    if (query.metric === 'freshLeads') {
      rawRecords = bucket.items.freshLeads.map((item) => {
        const canAccess = canCallerAccessLeadDetails(scope, item);
        return {
          id: item.id,
          metric: 'freshLeads',
          enquiryId: canAccess ? item.enquiryId : null,
          customerName: item.customerName,
          mobile: canAccess ? item.mobile : null,
          projectName: item.projectName,
          source: item.source,
          currentStage: item.currentStage,
          leadStatus: item.leadStatus,
          timestamp: item.timestamp.toISOString(),
          summary: item.summary,
          isReEnquiry: item.isReEnquiry,
          canViewWorkflow: canAccess,
          isAccessRestricted: !canAccess,
        };
      });
    } else if (query.metric === 'siteVisitsDone') {
      rawRecords = bucket.items.siteVisitsDone.map((item) => {
        const canAccess = item.leadDoc
          ? canCallerAccessLeadDetails(scope, item.leadDoc)
          : scope.callerRole === 'ADMIN' || targetEmployeeId === scope.callerId;
        return {
          id: item.id,
          metric: 'siteVisitsDone',
          enquiryId: canAccess ? item.enquiryId : null,
          customerName: item.leadDoc?.name || 'Lead Record',
          mobile: canAccess ? item.leadDoc?.mobile || null : null,
          projectName: item.leadDoc?.projectName || null,
          source: item.leadDoc?.source || null,
          currentStage: item.leadDoc?.currentStage || null,
          leadStatus: item.leadDoc?.status || null,
          timestamp: item.timestamp.toISOString(),
          summary: item.summary,
          canViewWorkflow: canAccess && Boolean(item.enquiryId),
          isAccessRestricted: !canAccess,
        };
      });
    } else if (query.metric === 'meetingsDone') {
      rawRecords = bucket.items.meetingsDone.map((item) => {
        const canAccess = item.leadDoc
          ? canCallerAccessLeadDetails(scope, item.leadDoc)
          : scope.callerRole === 'ADMIN' || targetEmployeeId === scope.callerId;
        return {
          id: item.id,
          metric: 'meetingsDone',
          enquiryId: canAccess ? item.enquiryId : null,
          customerName: item.leadDoc?.name || 'Lead Record',
          mobile: canAccess ? item.leadDoc?.mobile || null : null,
          projectName: item.leadDoc?.projectName || null,
          source: item.leadDoc?.source || null,
          currentStage: item.leadDoc?.currentStage || null,
          leadStatus: item.leadDoc?.status || null,
          timestamp: item.timestamp.toISOString(),
          summary: item.summary,
          canViewWorkflow: canAccess && Boolean(item.enquiryId),
          isAccessRestricted: !canAccess,
        };
      });
    } else if (query.metric === 'closuresDone') {
      rawRecords = bucket.items.closuresDone.map((item) => {
        const canAccess = item.leadDoc
          ? canCallerAccessLeadDetails(scope, item.leadDoc)
          : scope.callerRole === 'ADMIN' || targetEmployeeId === scope.callerId;
        return {
          id: item.id,
          metric: 'closuresDone',
          enquiryId: canAccess ? item.enquiryId : null,
          customerName: item.leadDoc?.name || 'Deal Record',
          mobile: canAccess ? item.leadDoc?.mobile || null : null,
          projectName: item.leadDoc?.dealDone?.project || item.leadDoc?.projectName || null,
          source: item.leadDoc?.source || null,
          currentStage: item.leadDoc?.currentStage || 'DEAL_DONE',
          leadStatus: item.leadDoc?.status || 'ACTIVE',
          timestamp: item.timestamp.toISOString(),
          summary: item.summary,
          dealValue: item.dealValue,
          canViewWorkflow: canAccess && Boolean(item.enquiryId),
          isAccessRestricted: !canAccess,
        };
      });
    }

    rawRecords.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    const page = Math.max(1, Math.floor(query.page || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(query.limit || 10)));
    const total = rawRecords.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const paginated = rawRecords.slice((safePage - 1) * limit, safePage * limit);

    return {
      metric: query.metric,
      reportDate: targetDate,
      records: paginated,
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
    };
  }

  /**
   * Safe daily finalization sweep for past unfinalized DailyWorkReport records.
   * Handles server restarts, preserves manual values, and only stamps automatic metrics + finalizedAt once.
   */
  async finalizePastUnfinalizedReports(
    referenceNow: Date = new Date(),
  ): Promise<{ finalizedCount: number }> {
    if (!isModelAvailable(DailyWorkReport)) {
      return { finalizedCount: 0 };
    }
    const todayKey = getIstDateKey(referenceNow);

    const pendingFinalizeDocs = await execQuery(
      DailyWorkReport.find({
        reportDate: { $lt: todayKey },
        finalizedAt: null,
      })
        .select('_id employeeId reportDate')
        .sort({ reportDate: -1 })
        .limit(200),
    );

    if (!pendingFinalizeDocs || pendingFinalizeDocs.length === 0) {
      return { finalizedCount: 0 };
    }

    const empIds = Array.from(
      new Set(
        pendingFinalizeDocs
          .map((d) => toIdStr(d.employeeId))
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const dates = pendingFinalizeDocs.map((d) => String(d.reportDate)).sort();

    const bucketMap = await this.computeAutomaticMetricsBatch({
      employeeIds: empIds,
      startDateKey: dates[0],
      endDateKey: dates[dates.length - 1],
    });

    let finalizedCount = 0;
    for (const doc of pendingFinalizeDocs) {
      const empId = toIdStr(doc.employeeId);
      if (!empId) continue;
      const metrics = bucketMap.get(`${empId}::${doc.reportDate}`)?.counts || {
        freshLeads: 0,
        siteVisitsDone: 0,
        meetingsDone: 0,
        closuresDone: 0,
      };
      const res = await DailyWorkReport.updateOne(
        { _id: doc._id, finalizedAt: null },
        {
          $set: {
            freshLeads: metrics.freshLeads,
            siteVisitsDone: metrics.siteVisitsDone,
            meetingsDone: metrics.meetingsDone,
            closuresDone: metrics.closuresDone,
            metricsUpdatedAt: referenceNow,
            finalizedAt: referenceNow,
          },
        },
      );
      if ((res as any)?.modifiedCount > 0) {
        finalizedCount += 1;
      }
    }

    return { finalizedCount };
  }
}

export const dailyWorkReportService = new DailyWorkReportService();
