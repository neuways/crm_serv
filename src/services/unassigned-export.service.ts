import mongoose, { Types } from 'mongoose';
import {
  Enquiry,
  EnquiryActivity,
  FollowUpTask,
  formatLeadSourceLabel,
} from '../models/index.js';
import { AuthUser } from '../types/auth.types.js';
import { sanitizeErrorMessage } from '../config/db.js';
import {
  getBusinessTimezone,
  zonedDateTimeToUtcDate,
} from '../utils/followUpSchedule.js';
import {
  AUTOMATION_ORIGIN_OR_CLAUSES,
  isAutomationEnquiryDoc,
} from './enquiry.service.js';
import {
  EXPORT_BATCH_SIZE,
  LeadExportHttpError,
  computeLeadFollowUpSnapshot,
  resolveAuthoritativeLeadStatus,
  resolveLeadCreationRemark,
  toIdString,
  toValidDate,
} from './lead-export.service.js';
import {
  AutomationUnassignedExportRow,
  ManualUnassignedExportRow,
  UnassignedExportScope,
  buildUnassignedExportFilename,
  buildUnassignedLeadsWorkbook,
} from '../utils/unassignedExcelBuilder.js';

export interface UnassignedExportFilters {
  origin?: 'MANUAL' | 'AUTOMATION';
  search?: string;
  unassignedReason?: string;
  sortBy?: 'createdAt' | 'updatedAt';
  sortOrder?: 'asc' | 'desc';
  dateField?: 'createdAt' | 'updatedAt';
  startDate?: string;
  endDate?: string;
  automationCategory?: string;
  automationLocation?: string;
  automationProvider?: string;
  automationSearchEngine?: string;
  automationVerificationStatus?: string;
  fetchedDateFrom?: string;
  fetchedDateTo?: string;
  importedDateFrom?: string;
  importedDateTo?: string;
}

export interface UnassignedExportRequest {
  scope: UnassignedExportScope;
  selectedIds?: string[];
  filters?: UnassignedExportFilters;
  referenceNow?: Date;
}

export interface UnassignedExportResult {
  empty: boolean;
  buffer?: Buffer;
  filename?: string;
  exportedCount: number;
  manualCount: number;
  automationCount: number;
  scope: UnassignedExportScope;
}

const UNASSIGNED_EXPORT_PROJECTION = [
  '_id',
  'name',
  'mobile',
  'normalizedMobile',
  'email',
  'source',
  'leadOrigin',
  'automationMetadata',
  'projectName',
  'requirement',
  'preferredLocation',
  'budgetMin',
  'budgetMax',
  'preferredContactTiming',
  'description',
  'remark',
  'createdById',
  'createdByName',
  'assignedTo',
  'unassignedReason',
  'currentStage',
  'status',
  'isActive',
  'isDoNotContact',
  'lastFollowUpOutcome',
  'lastFollowUpAt',
  'nextFollowUpDate',
  'nextFollowUpTime',
  'meetingPlan',
  'siteVisitPlan',
  'dealDone',
  'rejection',
  'createdAt',
  'updatedAt',
].join(' ');

function parseDateBoundary(
  raw: string | undefined,
  isEnd: boolean,
  timeZone: string,
): Date | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (m) {
    const timeStr = isEnd ? '23:59:59' : '00:00:00';
    const dt = zonedDateTimeToUtcDate(trimmed, timeStr, timeZone);
    if (dt) {
      if (isEnd) dt.setMilliseconds(999);
      return dt;
    }
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return null;
  if (isEnd) d.setHours(23, 59, 59, 999);
  else d.setHours(0, 0, 0, 0);
  return d;
}

function escapeRx(val: string): string {
  return val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatProviderLabel(provider?: string): string {
  const raw = (provider || '').trim();
  if (!raw) return '';
  const low = raw.toLowerCase();
  if (low === 'serpapi') return 'SerpApi';
  if (low === 'outscraper') return 'Outscraper';
  if (low === 'apify') return 'Apify';
  return raw;
}

function resolveLocalityFromMeta(meta: any): string {
  if (!meta) return '';
  const city = String(meta.city || '').trim();
  const explicitLoc = String(meta.businessLocality || '').trim();
  if (explicitLoc && explicitLoc.toLowerCase() !== city.toLowerCase()) return explicitLoc;
  const rawReq = String(meta.requestedLocation || meta.searchLocation || '').trim();
  if (rawReq.includes(',')) {
    const first = rawReq.split(',')[0].trim();
    if (first && first.toLowerCase() !== city.toLowerCase()) return first;
  } else if (rawReq && city && rawReq.toLowerCase() !== city.toLowerCase()) {
    return rawReq;
  }
  return '';
}

function buildFilterSummary(scope: UnassignedExportScope, filters?: UnassignedExportFilters): string {
  if (scope === 'ALL') return 'All unassigned leads (UI filters ignored)';
  if (scope === 'MANUAL') return 'All manual unassigned leads (UI filters ignored)';
  if (scope === 'AUTOMATION') return 'All automation unassigned leads (UI filters ignored)';
  if (scope === 'SELECTED') return 'Explicitly selected unassigned lead IDs';
  if (!filters) return 'Current tab (no active filters)';
  const parts: string[] = [];
  if (filters.origin) parts.push(`Tab: ${filters.origin}`);
  if (filters.search?.trim()) parts.push(`Search: ${filters.search.trim()}`);
  if (filters.unassignedReason && filters.unassignedReason !== 'ALL') {
    parts.push(`Reason: ${filters.unassignedReason}`);
  }
  if (filters.automationCategory?.trim()) parts.push(`Category: ${filters.automationCategory.trim()}`);
  if (filters.automationLocation?.trim()) parts.push(`Location: ${filters.automationLocation.trim()}`);
  if (filters.automationProvider && filters.automationProvider !== 'ALL') {
    parts.push(`Provider: ${filters.automationProvider}`);
  }
  if (filters.automationSearchEngine && filters.automationSearchEngine !== 'ALL') {
    parts.push(`Platform: ${filters.automationSearchEngine}`);
  }
  if (filters.automationVerificationStatus && filters.automationVerificationStatus !== 'ALL') {
    parts.push(`Verification: ${filters.automationVerificationStatus}`);
  }
  if (filters.startDate || filters.endDate) {
    parts.push(`${filters.dateField || 'createdAt'}: ${filters.startDate || 'start'} to ${filters.endDate || 'now'}`);
  }
  if (filters.fetchedDateFrom || filters.fetchedDateTo) {
    parts.push(`Fetched: ${filters.fetchedDateFrom || 'start'} to ${filters.fetchedDateTo || 'now'}`);
  }
  if (filters.importedDateFrom || filters.importedDateTo) {
    parts.push(`Imported: ${filters.importedDateFrom || 'start'} to ${filters.importedDateTo || 'now'}`);
  }
  return parts.length > 0 ? parts.join(' | ') : 'Current tab (no active filters)';
}

function buildBaseUnassignedFilter(): Record<string, any> {
  return {
    status: 'ACTIVE',
    isDeleted: { $ne: true },
    isArchived: { $ne: true },
    isDuplicate: { $ne: true },
    'dealDone.isConfirmed': { $ne: true },
    currentStage: { $nin: ['DEAL_DONE', '04. Deal Done'] },
    $and: [
      { $or: [{ assignedTo: null }, { assignedTo: { $exists: false } }] },
    ],
  };
}

export class UnassignedExportService {
  async exportUnassignedLeads(
    actor: AuthUser,
    req: UnassignedExportRequest,
  ): Promise<UnassignedExportResult> {
    if (!actor || !actor.id || !Types.ObjectId.isValid(actor.id)) {
      throw new LeadExportHttpError(401, 'Authentication required.', 'UNAUTHORIZED');
    }
    if (actor.role !== 'ADMIN') {
      throw new LeadExportHttpError(
        403,
        'Only Administrators are authorized to export unassigned leads.',
        'FORBIDDEN',
      );
    }

    const scope = req.scope;
    if (!['ALL', 'MANUAL', 'AUTOMATION', 'FILTERED', 'SELECTED'].includes(scope)) {
      throw new LeadExportHttpError(400, 'Invalid export scope.', 'INVALID_SCOPE');
    }

    const now = req.referenceNow ?? new Date();
    const businessTz = getBusinessTimezone();
    const filter = buildBaseUnassignedFilter();
    const andClauses: Array<Record<string, any>> = [...filter.$and];

    // Deduplicated selected IDs check
    let requestedSelectedIds: string[] = [];
    if (scope === 'SELECTED') {
      const rawIds = Array.isArray(req.selectedIds) ? req.selectedIds : [];
      const seen = new Set<string>();
      for (const raw of rawIds) {
        const s = typeof raw === 'string' ? raw.trim() : '';
        if (!s || !Types.ObjectId.isValid(s)) {
          throw new LeadExportHttpError(
            400,
            'Selection contains an invalid lead identifier. Please refresh and try again.',
            'INVALID_SELECTION',
          );
        }
        if (!seen.has(s)) {
          seen.add(s);
          requestedSelectedIds.push(s);
        }
      }
      if (requestedSelectedIds.length === 0) {
        throw new LeadExportHttpError(
          400,
          'Please select at least one unassigned lead to export.',
          'EMPTY_SELECTION',
        );
      }
      andClauses.push({
        _id: { $in: requestedSelectedIds.map((id) => new Types.ObjectId(id)) },
      });
    } else if (scope === 'MANUAL') {
      andClauses.push({ $nor: AUTOMATION_ORIGIN_OR_CLAUSES });
    } else if (scope === 'AUTOMATION') {
      andClauses.push({ $or: AUTOMATION_ORIGIN_OR_CLAUSES });
    } else if (scope === 'FILTERED') {
      const f = req.filters || {};
      if (f.origin === 'MANUAL') {
        andClauses.push({ $nor: AUTOMATION_ORIGIN_OR_CLAUSES });
      } else if (f.origin === 'AUTOMATION') {
        andClauses.push({ $or: AUTOMATION_ORIGIN_OR_CLAUSES });
      }
      if (f.unassignedReason && f.unassignedReason !== 'ALL') {
        andClauses.push({ unassignedReason: f.unassignedReason });
      }
      if (f.automationProvider && f.automationProvider !== 'ALL') {
        const rx = new RegExp(`^${escapeRx(f.automationProvider.trim())}$`, 'i');
        andClauses.push({ $or: [{ 'automationMetadata.provider': rx }, { source: rx }] });
      }
      if (f.automationSearchEngine && f.automationSearchEngine !== 'ALL') {
        const ev = f.automationSearchEngine.trim();
        const rx =
          ev === 'google_maps' || /^google\s*maps$/i.test(ev)
            ? /^google\s*maps$/i
            : ev === 'google' || /^google\s*search$/i.test(ev)
              ? /^google\s*search$/i
              : new RegExp(escapeRx(ev), 'i');
        andClauses.push({ 'automationMetadata.searchEngine': rx });
      }
      if (f.automationCategory?.trim()) {
        andClauses.push({
          'automationMetadata.businessCategory': new RegExp(escapeRx(f.automationCategory.trim()), 'i'),
        });
      }
      if (f.automationLocation?.trim()) {
        const rx = new RegExp(escapeRx(f.automationLocation.trim()), 'i');
        andClauses.push({
          $or: [
            { 'automationMetadata.city': rx },
            { 'automationMetadata.businessLocality': rx },
            { 'automationMetadata.businessAddress': rx },
            { 'automationMetadata.searchLocation': rx },
          ],
        });
      }
      if (f.automationVerificationStatus && f.automationVerificationStatus !== 'ALL') {
        const vs = f.automationVerificationStatus.trim().toUpperCase();
        if (vs === 'UNVERIFIED') {
          andClauses.push({
            $or: [
              { 'automationMetadata.verificationStatus': 'UNVERIFIED' },
              { 'automationMetadata.verificationStatus': { $exists: false } },
              { 'automationMetadata.verificationStatus': null },
            ],
          });
        } else {
          andClauses.push({ 'automationMetadata.verificationStatus': vs });
        }
      }
      if (f.startDate || f.endDate) {
        const s = parseDateBoundary(f.startDate, false, businessTz);
        const e = parseDateBoundary(f.endDate, true, businessTz);
        const field = f.dateField === 'updatedAt' ? 'updatedAt' : 'createdAt';
        if (s || e) {
          andClauses.push({ [field]: { ...(s ? { $gte: s } : {}), ...(e ? { $lte: e } : {}) } });
        }
      }
      if (f.fetchedDateFrom || f.fetchedDateTo) {
        const s = parseDateBoundary(f.fetchedDateFrom, false, businessTz);
        const e = parseDateBoundary(f.fetchedDateTo, true, businessTz);
        if (s || e) {
          andClauses.push({
            'automationMetadata.fetchedAt': {
              ...(s ? { $gte: s } : {}),
              ...(e ? { $lte: e } : {}),
            },
          });
        }
      }
      if (f.importedDateFrom || f.importedDateTo) {
        const s = parseDateBoundary(f.importedDateFrom, false, businessTz);
        const e = parseDateBoundary(f.importedDateTo, true, businessTz);
        if (s || e) {
          const range = { ...(s ? { $gte: s } : {}), ...(e ? { $lte: e } : {}) };
          andClauses.push({
            $or: [
              { 'automationMetadata.importedAt': range },
              { 'automationMetadata.importedAt': { $exists: false }, createdAt: range },
            ],
          });
        }
      }
      if (f.search?.trim()) {
        const term = f.search.trim();
        const rx = new RegExp(escapeRx(term), 'i');
        const digits = term.replace(/\D/g, '');
        const clauses: Array<Record<string, any>> = [
          { name: rx },
          { mobile: rx },
          { email: rx },
          { projectName: rx },
          { 'automationMetadata.businessName': rx },
          { 'automationMetadata.businessCategory': rx },
          { 'automationMetadata.city': rx },
          { 'automationMetadata.businessAddress': rx },
          { 'automationMetadata.originalPhone': rx },
        ];
        if (digits.length >= 3) {
          clauses.push({ normalizedMobile: new RegExp(escapeRx(digits), 'i') });
        }
        andClauses.push({ $or: clauses });
      }
    }

    filter.$and = andClauses;

    const sortField = req.filters?.sortBy === 'updatedAt' ? 'updatedAt' : 'createdAt';
    const sortDir: 1 | -1 = req.filters?.sortOrder === 'asc' ? 1 : -1;
    const sortSpec: Record<string, 1 | -1> = { [sortField]: sortDir, _id: sortDir };

    const hasRealDb =
      mongoose.connection.readyState === 1 &&
      Boolean((mongoose.connection as any).db) &&
      !(mongoose.connection as any).db?.mock;

    // Fetch all matching enquiries in stable batches & verify exact snapshot count
    let snapshotCount = 0;
    const enquiries: any[] = [];
    const seenIds = new Set<string>();

    try {
      snapshotCount = await Enquiry.countDocuments(filter);

      let skip = 0;
      while (true) {
        let q: any = Enquiry.find(filter);
        if (typeof q?.select === 'function') q = q.select(UNASSIGNED_EXPORT_PROJECTION);
        if (typeof q?.sort === 'function') q = q.sort(sortSpec);
        if (typeof q?.skip === 'function') q = q.skip(skip);
        if (typeof q?.limit === 'function') q = q.limit(EXPORT_BATCH_SIZE);
        if (typeof q?.lean === 'function') q = q.lean();

        const batch: any[] = await q;
        if (!Array.isArray(batch)) {
          throw new Error('Unexpected database response during unassigned export.');
        }
        if (batch.length === 0) break;

        for (const doc of batch) {
          const eid = toIdString(doc?._id ?? doc?.id);
          if (!eid || seenIds.has(eid)) continue;
          seenIds.add(eid);
          enquiries.push(doc);
        }

        if (batch.length < EXPORT_BATCH_SIZE) break;
        skip += batch.length;
      }
    } catch (err) {
      if (err instanceof LeadExportHttpError) throw err;
      throw new LeadExportHttpError(
        503,
        `Database error while exporting unassigned leads: ${sanitizeErrorMessage(err)}`,
        'EXPORT_QUERY_FAILED',
      );
    }

    // Selected IDs integrity check: never silently substitute or skip reassigned leads
    if (scope === 'SELECTED' && enquiries.length !== requestedSelectedIds.length) {
      throw new LeadExportHttpError(
        409,
        'One or more selected leads are no longer unassigned or accessible. Please refresh your selection and try again.',
        'SELECTION_CHANGED',
      );
    }

    // Snapshot count verification (never return partial workbook)
    if (scope !== 'SELECTED' && enquiries.length !== snapshotCount) {
      throw new LeadExportHttpError(
        503,
        'Export dataset changed while generating the file. Please retry to ensure a complete export.',
        'EXPORT_SNAPSHOT_MISMATCH',
      );
    }

    if (enquiries.length === 0) {
      return {
        empty: true,
        exportedCount: 0,
        manualCount: 0,
        automationCount: 0,
        scope,
      };
    }

    // Batch-load activities, tasks, and linked lead_automation_prospects (zero N+1)
    const activitiesByEnquiry = new Map<string, any[]>();
    const tasksByEnquiry = new Map<string, any[]>();
    const prospectByCrmId = new Map<string, any>();
    const prospectById = new Map<string, any>();

    try {
      const objIds = enquiries
        .map((e) => toIdString(e?._id ?? e?.id))
        .filter((id) => Types.ObjectId.isValid(id))
        .map((id) => new Types.ObjectId(id));

      for (let i = 0; i < objIds.length; i += EXPORT_BATCH_SIZE) {
        const chunkIds = objIds.slice(i, i + EXPORT_BATCH_SIZE);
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
            '_id enquiryId purpose followUpDate followUpTime notes status outcome isInitialTask completedAt statusChangedAt updatedAt createdAt',
          );
        }
        if (typeof taskQ?.sort === 'function') taskQ = taskQ.sort({ followUpDate: 1, createdAt: 1 });
        if (typeof taskQ?.lean === 'function') taskQ = taskQ.lean();

        const [chunkActs, chunkTasks] = await Promise.all([actQ, taskQ]);
        for (const act of Array.isArray(chunkActs) ? chunkActs : []) {
          const eid = toIdString(act?.enquiryId);
          if (!eid) continue;
          const list = activitiesByEnquiry.get(eid) || [];
          list.push(act);
          activitiesByEnquiry.set(eid, list);
        }
        for (const task of Array.isArray(chunkTasks) ? chunkTasks : []) {
          const eid = toIdString(task?.enquiryId);
          if (!eid) continue;
          const list = tasksByEnquiry.get(eid) || [];
          list.push(task);
          tasksByEnquiry.set(eid, list);
        }
      }

      if (hasRealDb && typeof (mongoose.connection as any).db?.collection === 'function') {
        const autoDocs = enquiries.filter(isAutomationEnquiryDoc);
        if (autoDocs.length > 0) {
          const crmIds: Types.ObjectId[] = [];
          const pIds: Types.ObjectId[] = [];
          for (const d of autoDocs) {
            const eid = toIdString(d._id ?? d.id);
            if (Types.ObjectId.isValid(eid)) crmIds.push(new Types.ObjectId(eid));
            const pid = d.automationMetadata?.prospectId || d.automationMetadata?.automationProspectId;
            if (pid && Types.ObjectId.isValid(String(pid))) pIds.push(new Types.ObjectId(String(pid)));
          }
          const orClauses: any[] = [];
          if (crmIds.length > 0) orClauses.push({ crmLeadId: { $in: crmIds } });
          if (pIds.length > 0) orClauses.push({ _id: { $in: pIds } });
          if (orClauses.length > 0) {
            const prospects = await (mongoose.connection as any).db
              .collection('lead_automation_prospects')
              .find({ $or: orClauses })
              .toArray();
            for (const p of prospects || []) {
              if (p._id) prospectById.set(String(p._id), p);
              if (p.crmLeadId) prospectByCrmId.set(String(p.crmLeadId), p);
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof LeadExportHttpError) throw err;
      throw new LeadExportHttpError(
        503,
        `Database error while loading export metadata: ${sanitizeErrorMessage(err)}`,
        'EXPORT_HISTORY_QUERY_FAILED',
      );
    }

    const manualRows: ManualUnassignedExportRow[] = [];
    const automationRows: AutomationUnassignedExportRow[] = [];

    for (const enq of enquiries) {
      const eid = toIdString(enq._id ?? enq.id);
      const acts = activitiesByEnquiry.get(eid) || [];
      const tasks = tasksByEnquiry.get(eid) || [];
      const snap = computeLeadFollowUpSnapshot(enq, acts, tasks, businessTz);
      const creationRemark = resolveLeadCreationRemark(enq, acts);
      const leadStatus = resolveAuthoritativeLeadStatus(enq);
      const fullPhone =
        (typeof enq.mobile === 'string' && enq.mobile.trim()) ||
        (typeof enq.normalizedMobile === 'string' && enq.normalizedMobile.trim()) ||
        '';

      if (isAutomationEnquiryDoc(enq)) {
        const meta = { ...(enq.automationMetadata || {}) };
        const pid = String(meta.prospectId || meta.automationProspectId || '');
        const linked = (pid ? prospectById.get(pid) : undefined) || prospectByCrmId.get(eid);

        const city = String(meta.city || linked?.city || '').trim();
        const locality = resolveLocalityFromMeta({
          ...meta,
          city,
          requestedLocation: meta.requestedLocation || meta.searchLocation || linked?.searchLocation,
        });
        const actualLoc =
          locality && city ? `${locality}, ${city}` : city || locality || '';
        const prospectType = String(meta.prospectType || meta.leadType || linked?.leadType || 'RAW_BUSINESS_CONTACT');
        const propertyInterestStatus =
          prospectType === 'RAW_BUSINESS_CONTACT'
            ? 'Unverified — Manual Outreach Required'
            : 'Pending Agent Qualification';

        automationRows.push({
          srNo: automationRows.length + 1,
          crmLeadId: eid,
          businessName: String(meta.businessName || linked?.businessName || enq.name || '').trim(),
          fullMobileNumber: fullPhone,
          email: String(meta.email || linked?.email || enq.email || '').trim(),
          businessCategory: String(meta.businessCategory || linked?.businessCategory || '').trim(),
          fullBusinessAddress: String(meta.businessAddress || linked?.businessAddress || '').trim(),
          city,
          locality,
          website: String(meta.website || linked?.website || '').trim(),
          googleMapsLink: String(meta.googleMapsUrl || linked?.googleMapsUrl || '').trim(),
          googleRating:
            typeof meta.rating === 'number'
              ? meta.rating
              : typeof linked?.rating === 'number'
                ? linked.rating
                : null,
          totalReviews:
            typeof meta.reviewCount === 'number'
              ? meta.reviewCount
              : typeof linked?.reviewCount === 'number'
                ? linked.reviewCount
                : null,
          leadOrigin: 'Automation',
          apiProvider: formatProviderLabel(meta.provider || linked?.provider || enq.source),
          searchPlatform: String(meta.searchEngine || linked?.searchEngineLabel || '').trim(),
          searchKeyword: String(meta.searchKeyword || linked?.searchKeyword || '').trim(),
          requestedSearchLocation: String(
            meta.requestedLocation || meta.searchLocation || linked?.searchLocation || '',
          ).trim(),
          actualBusinessLocation: actualLoc,
          originalSourceUrl: String(meta.originalSourceUrl || linked?.originalSourceUrl || '').trim(),
          // Strictly preserve actual provider fetchedAt — NEVER substitute createdAt or importedAt
          fetchedAt: toValidDate(meta.fetchedAt ?? linked?.fetchedAt),
          crmImportedAt: toValidDate(meta.importedAt ?? linked?.importedAt ?? enq.createdAt),
          verificationStatus: String(
            meta.verificationStatus || linked?.verificationStatus || 'UNVERIFIED',
          ).trim(),
          propertyInterestStatus,
          creationRemark: creationRemark === 'Not Recorded' ? '' : creationRemark,
          latestFollowUpRemark: snap.latestRemark === 'Not Recorded' ? '' : snap.latestRemark,
          assignmentStatus: 'Unassigned',
          unassignedReason: String(enq.unassignedReason || 'Lead automation — pending manual Admin assignment'),
          leadStatus,
        });
      } else {
        manualRows.push({
          srNo: manualRows.length + 1,
          leadId: eid,
          customerName: String(enq.name || '').trim(),
          mobileNumber: fullPhone,
          email: String(enq.email || '').trim(),
          interestedProject: String(enq.projectName || '').trim(),
          propertyRequirement: String(enq.requirement || '').trim(),
          preferredLocation: String(enq.preferredLocation || '').trim(),
          minimumBudget:
            typeof enq.budgetMin === 'number' && Number.isFinite(enq.budgetMin)
              ? enq.budgetMin
              : null,
          maximumBudget:
            typeof enq.budgetMax === 'number' && Number.isFinite(enq.budgetMax)
              ? enq.budgetMax
              : null,
          preferredContactTiming: String(enq.preferredContactTiming || '').trim(),
          leadSource: formatLeadSourceLabel(enq.source) || '',
          leadCreationRemark: creationRemark === 'Not Recorded' ? '' : creationRemark,
          latestFollowUpRemark: snap.latestRemark === 'Not Recorded' ? '' : snap.latestRemark,
          latestFollowUpOutcome: snap.latestOutcomeLabel,
          lastFollowUpAt: snap.lastFollowUpAt,
          nextFollowUpAt: snap.nextFollowUpAt,
          totalFollowUpCount: snap.totalFollowUpCount,
          createdBy: String(enq.createdByName || '').trim(),
          createdAt: toValidDate(enq.createdAt),
          unassignedReason: String(enq.unassignedReason || 'Assignment pending manual review'),
          assignmentStatus: 'Unassigned',
          leadStatus,
        });
      }
    }

    const totalExported = manualRows.length + automationRows.length;
    const isMixedSelected =
      scope === 'SELECTED' && manualRows.length > 0 && automationRows.length > 0;
    const includeSummary = scope === 'ALL' || isMixedSelected;
    const includeManual =
      scope === 'ALL' ||
      scope === 'MANUAL' ||
      isMixedSelected ||
      (scope === 'SELECTED' && manualRows.length > 0) ||
      (scope === 'FILTERED' && req.filters?.origin !== 'AUTOMATION');
    const includeAutomation =
      scope === 'ALL' ||
      scope === 'AUTOMATION' ||
      isMixedSelected ||
      (scope === 'SELECTED' && automationRows.length > 0) ||
      (scope === 'FILTERED' && req.filters?.origin === 'AUTOMATION');

    const filename = buildUnassignedExportFilename(scope, now);
    const buffer = buildUnassignedLeadsWorkbook({
      includeSummary,
      includeManual,
      includeAutomation,
      manualRows,
      automationRows,
      summary: {
        totalExported,
        manualCount: manualRows.length,
        automationCount: automationRows.length,
        exportedBy: actor.name || actor.email || actor.id,
        exportedAt: now,
        scope,
        appliedFilters: buildFilterSummary(scope, req.filters),
      },
    });

    // Privacy-safe audit log (zero mobiles, search terms, business details, or secrets)
    console.info(
      '[UnassignedExportAudit]',
      JSON.stringify({
        event: 'UNASSIGNED_LEADS_EXPORT',
        actorId: actor.id,
        actorRole: actor.role,
        scope,
        exportedCount: totalExported,
        manualCount: manualRows.length,
        automationCount: automationRows.length,
        filename,
        exportedAt: now.toISOString(),
      }),
    );

    return {
      empty: false,
      buffer,
      filename,
      exportedCount: totalExported,
      manualCount: manualRows.length,
      automationCount: automationRows.length,
      scope,
    };
  }
}

export const unassignedExportService = new UnassignedExportService();
