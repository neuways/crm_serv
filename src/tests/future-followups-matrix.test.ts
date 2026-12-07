/**
 * Neuways CRM - Future Follow-ups Stage-to-Activity Matrix & Role Isolation Test Suite
 *
 * Verifies exact CRM transition progression:
 *   Connected          -> Details Shared
 *   Details Shared     -> Meeting Planned
 *   Meeting Planned    -> Meeting Done
 *   Meeting Done       -> Site Visit Planned
 *   Site Visit Planned -> Site Visit Done
 *   Site Visit Done    -> Deal Done
 *   Deal Done          -> No further follow-up
 *
 * Also verifies:
 * - Current stage is NEVER conflated with next activity (including live Connected callback tasks).
 * - Unreached leads (NO_ANSWER only without reaching Connected) and leads without a future date are excluded.
 * - Excludes Today, Pending/Overdue, Completed, Cancelled, Closed/Rejected, DNC, Deal Done, and duplicate rescheduled tasks.
 * - Matrix counts and clicked lead drilldown use identical backend filter logic across ADMIN, MANAGER, TEAM_LEADER, SALES.
 */

import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/do-not-contact.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { EnquiryController } from '../controllers/enquiry.controller.js';
import { AuthUser } from '../types/auth.types.js';
import { FollowUpSevenStageKey, FutureFollowUpActivityKey } from '../types/enquiry.types.js';
import {
  FOLLOW_UP_SEVEN_STAGE_DEFINITIONS,
  FUTURE_STAGE_APPLICABLE_ACTIVITIES,
} from '../utils/followUpSchedule.js';

let passed = 0;
let total = 0;

function check(condition: boolean, label: string, detail?: string) {
  total++;
  if (!condition) {
    console.error(`[FAIL] ${label}${detail ? ` - ${detail}` : ''}`);
    throw new Error(`Assertion failed: ${label}${detail ? ` - ${detail}` : ''}`);
  }
  passed++;
  console.log(`[PASS] ${label}`);
}

function getNestedValue(obj: any, key: string): any {
  if (!obj || typeof obj !== 'object') return undefined;
  return key.split('.').reduce((acc: any, part) => (acc !== undefined && acc !== null ? acc[part] : undefined), obj);
}

function toComparable(val: any): any {
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(val)) {
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return val;
}

function matchesMongoFilter(doc: any, filter: any): boolean {
  if (!filter || typeof filter !== 'object') return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesMongoFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesMongoFilter(doc, sub))) return false;
      continue;
    }
    const rawVal = k.includes('.') ? getNestedValue(doc, k) : doc[k];
    if (cond === null) {
      if (rawVal !== undefined && rawVal !== null) return false;
      continue;
    }
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
      if ('$in' in cond && Array.isArray((cond as any).$in)) {
        const s = rawVal?.toString?.() ?? rawVal;
        if (!(cond as any).$in.some((item: any) => (item?.toString?.() ?? item) === s)) return false;
      }
      if ('$nin' in cond && Array.isArray((cond as any).$nin)) {
        const s = rawVal?.toString?.() ?? rawVal;
        if ((cond as any).$nin.some((item: any) => (item?.toString?.() ?? item) === s)) return false;
      }
      if ('$ne' in cond) {
        const neVal = (cond as any).$ne;
        if (neVal === null) {
          if (rawVal === null || rawVal === undefined) return false;
        } else if ((rawVal?.toString?.() ?? rawVal) === (neVal?.toString?.() ?? neVal)) {
          return false;
        }
      }
      if ('$exists' in cond) {
        const exists = rawVal !== undefined && rawVal !== null;
        if (exists !== Boolean((cond as any).$exists)) return false;
      }
      continue;
    }
    const lhs = rawVal?.toString?.() ?? rawVal;
    const rhs = cond?.toString?.() ?? cond;
    if (lhs !== rhs) return false;
  }
  return true;
}

async function runTests() {
  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origDb = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
  Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
  Object.defineProperty(mongoose.connection, 'db', { value: undefined, configurable: true });

  const origUserFind = (User as any).find;
  const origUserFindOne = (User as any).findOne;
  const origUserFindById = (User as any).findById;
  const origEnqFind = (Enquiry as any).find;
  const origEnqCount = (Enquiry as any).countDocuments;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskCount = (FollowUpTask as any).countDocuments;
  const origActFind = (EnquiryActivity as any).find;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origPropFind = (PropertyMapping as any).find;

  try {
    const adminId = new Types.ObjectId();
    const mgrAlphaId = new Types.ObjectId();
    const mgrBetaId = new Types.ObjectId();
    const tlSantoshId = new Types.ObjectId();
    const salesVijayId = new Types.ObjectId();
    const salesArjunId = new Types.ObjectId();
    const salesBetaId = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: 'Admin', email: 'admin@neuways.local', role: 'ADMIN' };
    const mgrAlphaActor: AuthUser = { id: mgrAlphaId.toString(), name: 'Muskan Verma', email: 'muskan@neuways.local', role: 'MANAGER' };
    const tlSantoshActor: AuthUser = { id: tlSantoshId.toString(), name: 'Santosh Kumar', email: 'santosh@neuways.local', role: 'TEAM_LEADER' };
    const salesVijayActor: AuthUser = { id: salesVijayId.toString(), name: 'Vijay', email: 'vijay@neuways.local', role: 'SALES' };

    const userStore: any[] = [
      { _id: adminId, id: adminId.toString(), name: adminActor.name, role: 'ADMIN', isActive: true },
      { _id: mgrAlphaId, id: mgrAlphaId.toString(), name: mgrAlphaActor.name, role: 'MANAGER', isActive: true, managerId: null },
      { _id: mgrBetaId, id: mgrBetaId.toString(), name: 'Manager Beta', role: 'MANAGER', isActive: true, managerId: null },
      { _id: tlSantoshId, id: tlSantoshId.toString(), name: tlSantoshActor.name, role: 'TEAM_LEADER', isActive: true, managerId: mgrAlphaId, isTeamActive: true },
      { _id: salesVijayId, id: salesVijayId.toString(), name: salesVijayActor.name, role: 'SALES', isActive: true, managerId: tlSantoshId, isTeamActive: true },
      { _id: salesArjunId, id: salesArjunId.toString(), name: 'Arjun', role: 'SALES', isActive: true, managerId: mgrAlphaId, isTeamActive: true },
      { _id: salesBetaId, id: salesBetaId.toString(), name: 'Beta Agent', role: 'SALES', isActive: true, managerId: mgrBetaId, isTeamActive: true },
    ];

    const enquiryStore: any[] = [];
    const taskStore: any[] = [];
    const activityStore: any[] = [];

    const makeChain = (rows: any[]) => {
      let current = [...rows];
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        sort: (sortSpec: any) => {
          if (sortSpec && typeof sortSpec === 'object') {
            const entries = Object.entries(sortSpec);
            current.sort((a, b) => {
              for (const [field, dirRaw] of entries) {
                const dir = Number(dirRaw) || 1;
                const av = toComparable(getNestedValue(a, field)) ?? 0;
                const bv = toComparable(getNestedValue(b, field)) ?? 0;
                if (av !== bv) return (av < bv ? -1 : 1) * dir;
              }
              return 0;
            });
          }
          return chain;
        },
        lean: async () => current,
        exec: async () => current,
        then: (res: any, rej: any) => Promise.resolve(current).then(res, rej),
      };
      return chain;
    };

    (User as any).find = (f: any = {}) => makeChain(userStore.filter((u) => matchesMongoFilter(u, f)));
    (User as any).findOne = (f: any = {}) => {
      const u = userStore.find((x) => matchesMongoFilter(x, f)) || null;
      const chain: any = { select: () => chain, lean: async () => u, then: (res: any) => Promise.resolve(u).then(res) };
      return chain;
    };
    (User as any).findById = (id: any) => {
      const u = userStore.find((x) => x._id.toString() === id?.toString()) || null;
      const chain: any = { select: () => chain, lean: async () => u, then: (res: any) => Promise.resolve(u).then(res) };
      return chain;
    };
    (Enquiry as any).find = (f: any = {}) => makeChain(enquiryStore.filter((e) => matchesMongoFilter(e, f)));
    (Enquiry as any).countDocuments = async (f: any = {}) => enquiryStore.filter((e) => matchesMongoFilter(e, f)).length;
    (FollowUpTask as any).find = (f: any = {}) => makeChain(taskStore.filter((t) => matchesMongoFilter(t, f)));
    (FollowUpTask as any).countDocuments = async (f: any = {}) => taskStore.filter((t) => matchesMongoFilter(t, f)).length;
    (EnquiryActivity as any).find = (f: any = {}) => makeChain(activityStore.filter((a) => matchesMongoFilter(a, f)));
    (DoNotContact as any).findOne = () => Promise.resolve(null);
    (PropertyMapping as any).find = () => makeChain([]);

    const referenceNow = new Date('2026-12-07T14:00:00+05:30');
    const preDealOld = new Date('2026-12-03T10:00:00+05:30');
    const yesterday = new Date('2026-12-06T11:00:00+05:30');
    const todayLater = new Date('2026-12-07T18:00:00+05:30');
    const tomorrow = new Date('2026-12-08T11:00:00+05:30');
    const dayAfter = new Date('2026-12-09T14:00:00+05:30');
    const nextWeek = new Date('2026-12-14T16:00:00+05:30');

    let mobileSeq = 100;
    const seedLead = (opts: {
      name: string;
      assignedTo: Types.ObjectId;
      managerId: Types.ObjectId;
      stage?: string;
      status?: 'ACTIVE' | 'CLOSED';
      lastOutcome?: string;
      journeyProgress?: number;
      journeyProgressStage?: string;
      journeyMilestones?: Array<{ key: string; label: string; percentage: number }>;
      meetingPlan?: any;
      siteVisitPlan?: any;
      isDoNotContact?: boolean;
      dealConfirmedAt?: Date;
    }) => {
      mobileSeq++;
      const id = new Types.ObjectId();
      const doc: any = {
        _id: id,
        name: opts.name,
        mobile: `991100${String(mobileSeq).padStart(4, '0')}`,
        normalizedMobile: `+91991100${String(mobileSeq).padStart(4, '0')}`,
        projectName: 'Neuways Heights',
        status: opts.status || 'ACTIVE',
        isActive: opts.status !== 'CLOSED',
        isDoNotContact: Boolean(opts.isDoNotContact),
        currentStage: opts.stage || 'FOLLOW_UP',
        assignedTo: opts.assignedTo,
        managerId: opts.managerId,
        lastFollowUpOutcome: opts.lastOutcome,
        journeyProgress: opts.journeyProgress ?? 0,
        journeyProgressStage: opts.journeyProgressStage,
        journeyMilestones: opts.journeyMilestones || [],
        meetingPlan: opts.meetingPlan || {},
        siteVisitPlan: opts.siteVisitPlan || {},
        lastFollowUpAt: yesterday,
        createdAt: preDealOld,
        updatedAt: yesterday,
      };
      if (opts.dealConfirmedAt) {
        doc.dealDone = { isConfirmed: true, confirmedAt: opts.dealConfirmedAt, confirmedBy: opts.assignedTo, remarks: 'Deal confirmed' };
      }
      enquiryStore.push(doc);
      return id;
    };

    const seedTask = (opts: {
      enquiryId: Types.ObjectId;
      assignedTo: Types.ObjectId;
      followUpDate: Date;
      followUpTime: string;
      purpose?: 'CALL' | 'WHATSAPP' | 'EMAIL' | 'MEETING' | 'SITE_VISIT' | 'OTHER';
      outcome?: string;
      status?: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED' | 'RESCHEDULED';
      createdAt?: Date;
      isInitialTask?: boolean;
    }) => {
      taskStore.push({
        _id: new Types.ObjectId(),
        enquiryId: opts.enquiryId,
        assignedTo: opts.assignedTo,
        purpose: opts.purpose || 'CALL',
        outcome: opts.outcome,
        followUpDate: opts.followUpDate,
        followUpTime: opts.followUpTime,
        status: opts.status || 'PENDING',
        isInitialTask: Boolean(opts.isInitialTask),
        notes: 'Scheduled test follow-up',
        createdAt: opts.createdAt || yesterday,
        updatedAt: opts.createdAt || yesterday,
      });
    };

    // --- 1. Connected -> Details Shared (Agent Vijay, even with purpose: CALL & outcome: CONNECTED as in live CRM + dup task) ---
    const vijayConn = seedLead({
      name: 'Vijay-Connected-To-Details',
      assignedTo: salesVijayId,
      managerId: tlSantoshId,
      lastOutcome: 'CONNECTED',
      journeyProgress: 10,
      journeyProgressStage: 'Connected & Discussed',
    });
    seedTask({ enquiryId: vijayConn, assignedTo: salesVijayId, followUpDate: tomorrow, followUpTime: '11:00 AM', purpose: 'CALL', outcome: 'CONNECTED' });
    seedTask({ enquiryId: vijayConn, assignedTo: salesVijayId, followUpDate: dayAfter, followUpTime: '03:00 PM', purpose: 'EMAIL', outcome: 'DETAILS_SHARED', status: 'RESCHEDULED' });

    // --- 2. Site Visit Planned -> Site Visit Done (Agent Vijay) ---
    const vijaySvPlan = seedLead({
      name: 'Vijay-SVPlan-To-SVDone',
      assignedTo: salesVijayId,
      managerId: tlSantoshId,
      stage: 'SITE_VISIT_PLAN',
      lastOutcome: 'SITE_VISIT_PLANNED',
      siteVisitPlan: { siteVisitDate: '2026-12-08', siteVisitTime: '04:00 PM', isCompleted: false, isCancelled: false, status: 'SCHEDULED' },
    });
    seedTask({ enquiryId: vijaySvPlan, assignedTo: salesVijayId, followUpDate: tomorrow, followUpTime: '04:00 PM', purpose: 'SITE_VISIT', outcome: 'SITE_VISIT_PLANNED' });

    // --- 3. Details Shared -> Meeting Planned (TL Santosh Direct Lead) ---
    const santoshDet = seedLead({
      name: 'Santosh-Details-To-MeetPlan',
      assignedTo: tlSantoshId,
      managerId: mgrAlphaId,
      lastOutcome: 'DETAILS_SHARED',
      journeyProgress: 20,
      journeyProgressStage: 'Details Shared',
    });
    seedTask({ enquiryId: santoshDet, assignedTo: tlSantoshId, followUpDate: tomorrow, followUpTime: '12:00 PM', purpose: 'EMAIL', outcome: 'DETAILS_SHARED' });

    // --- 4. Meeting Planned -> Meeting Done (TL Santosh Direct Lead) ---
    const santoshMeet = seedLead({
      name: 'Santosh-MeetPlan-To-MeetDone',
      assignedTo: tlSantoshId,
      managerId: mgrAlphaId,
      stage: 'MEETING_PLAN',
      lastOutcome: 'MEETING_SCHEDULED',
      meetingPlan: { meetingDate: '2026-12-09', meetingTime: '02:30 PM', isCompleted: false, isCancelled: false, status: 'SCHEDULED' },
    });
    seedTask({ enquiryId: santoshMeet, assignedTo: tlSantoshId, followUpDate: dayAfter, followUpTime: '02:30 PM', purpose: 'MEETING', outcome: 'MEETING_SCHEDULED' });

    // --- 5. Meeting Done -> Site Visit Planned (Agent Arjun under Manager Alpha) ---
    const arjunMeetDone = seedLead({
      name: 'Arjun-MeetDone-To-SVPlan',
      assignedTo: salesArjunId,
      managerId: mgrAlphaId,
      stage: 'MEETING_PLAN',
      lastOutcome: 'MEETING_DONE',
      meetingPlan: { meetingDate: '2026-12-04', isCompleted: true, isCancelled: false, status: 'COMPLETED' },
    });
    seedTask({ enquiryId: arjunMeetDone, assignedTo: salesArjunId, followUpDate: tomorrow, followUpTime: '01:00 PM', purpose: 'WHATSAPP', outcome: 'MEETING_DONE' });

    // --- 6. Site Visit Done -> Deal Done (Manager Alpha Direct Lead + NEGOTIATION outcome preserves Site Visit Done) ---
    const muskanSvDone = seedLead({
      name: 'Muskan-SVDone-To-DealDone',
      assignedTo: mgrAlphaId,
      managerId: mgrAlphaId,
      stage: 'SITE_VISIT_PLAN',
      lastOutcome: 'NEGOTIATION',
      journeyMilestones: [{ key: 'SITE_VISIT_COMPLETED', label: 'Site Visit Done', percentage: 60 }],
      siteVisitPlan: { siteVisitDate: '2026-12-05', isCompleted: true, isCancelled: false, status: 'COMPLETED' },
    });
    seedTask({ enquiryId: muskanSvDone, assignedTo: mgrAlphaId, followUpDate: nextWeek, followUpTime: '11:30 AM', purpose: 'EMAIL', outcome: 'NEGOTIATION' });

    // --- 7. Deal Done -> No further follow-up (even if a post-deal task exists on Beta team) ---
    const betaDealDone = seedLead({
      name: 'Excl-DealDone-NoFurtherFollowUp',
      assignedTo: salesBetaId,
      managerId: mgrBetaId,
      stage: 'DEAL_DONE',
      lastOutcome: 'DEAL_DONE',
      dealConfirmedAt: preDealOld,
    });
    seedTask({ enquiryId: betaDealDone, assignedTo: salesBetaId, followUpDate: dayAfter, followUpTime: '05:00 PM', purpose: 'CALL', outcome: 'DEAL_DONE', createdAt: yesterday });

    // --- Extra Beta Connected lead (ONLY Admin sees) ---
    const betaConn = seedLead({
      name: 'Beta-Connected-To-Details',
      assignedTo: salesBetaId,
      managerId: mgrBetaId,
      lastOutcome: 'CONNECTED',
    });
    seedTask({ enquiryId: betaConn, assignedTo: salesBetaId, followUpDate: tomorrow, followUpTime: '03:30 PM', purpose: 'CALL', outcome: 'CONNECTED' });

    // --- Excluded Records ---
    // Unreached NO_ANSWER lead without Connected stage
    const exclUnreached = seedLead({ name: 'Excl-Unreached-NoAnswer', assignedTo: salesVijayId, managerId: tlSantoshId, lastOutcome: 'NO_ANSWER' });
    seedTask({ enquiryId: exclUnreached, assignedTo: salesVijayId, followUpDate: tomorrow, followUpTime: '11:00 AM', purpose: 'CALL', outcome: 'CALL_BACK_REQUESTED' });

    // Connected lead WITHOUT any active future task (must NOT be counted merely by current stage!)
    seedLead({ name: 'Excl-Connected-NoTask', assignedTo: salesVijayId, managerId: tlSantoshId, lastOutcome: 'CONNECTED', journeyProgress: 10 });

    const exclToday = seedLead({ name: 'Excl-Today', assignedTo: salesVijayId, managerId: tlSantoshId, lastOutcome: 'CONNECTED' });
    seedTask({ enquiryId: exclToday, assignedTo: salesVijayId, followUpDate: todayLater, followUpTime: '06:00 PM', purpose: 'CALL', outcome: 'CONNECTED' });

    const exclPending = seedLead({ name: 'Excl-Pending', assignedTo: salesVijayId, managerId: tlSantoshId, lastOutcome: 'CONNECTED' });
    seedTask({ enquiryId: exclPending, assignedTo: salesVijayId, followUpDate: yesterday, followUpTime: '10:00 AM', purpose: 'CALL', outcome: 'CONNECTED' });

    const exclCompleted = seedLead({ name: 'Excl-Completed', assignedTo: salesVijayId, managerId: tlSantoshId, lastOutcome: 'CONNECTED' });
    seedTask({ enquiryId: exclCompleted, assignedTo: salesVijayId, followUpDate: tomorrow, followUpTime: '10:00 AM', purpose: 'CALL', status: 'COMPLETED' });

    const exclCancelled = seedLead({ name: 'Excl-Cancelled', assignedTo: salesVijayId, managerId: tlSantoshId, lastOutcome: 'CONNECTED' });
    seedTask({ enquiryId: exclCancelled, assignedTo: salesVijayId, followUpDate: tomorrow, followUpTime: '10:00 AM', purpose: 'CALL', status: 'CANCELLED' });

    const exclClosed = seedLead({ name: 'Excl-Closed', assignedTo: salesVijayId, managerId: tlSantoshId, status: 'CLOSED', lastOutcome: 'CONNECTED' });
    seedTask({ enquiryId: exclClosed, assignedTo: salesVijayId, followUpDate: tomorrow, followUpTime: '10:00 AM', purpose: 'CALL' });

    const exclDnc = seedLead({ name: 'Excl-DNC', assignedTo: salesVijayId, managerId: tlSantoshId, isDoNotContact: true, lastOutcome: 'CONNECTED' });
    seedTask({ enquiryId: exclDnc, assignedTo: salesVijayId, followUpDate: tomorrow, followUpTime: '10:00 AM', purpose: 'CALL' });

    const service = new EnquiryService();
    const controller = new EnquiryController(service);

    const ACT_COLS: Array<{
      key: FutureFollowUpActivityKey;
      field: 'detailsShared' | 'meetingPlanned' | 'meetingDone' | 'siteVisitPlanned' | 'siteVisitDone' | 'dealDone';
    }> = [
      { key: 'DETAILS_SHARED', field: 'detailsShared' },
      { key: 'MEETING_SCHEDULED', field: 'meetingPlanned' },
      { key: 'MEETING_DONE', field: 'meetingDone' },
      { key: 'SITE_VISIT_PLANNED', field: 'siteVisitPlanned' },
      { key: 'SITE_VISIT_COMPLETED', field: 'siteVisitDone' },
      { key: 'DEAL_DONE', field: 'dealDone' },
    ];

    const assertRoleMatrix = async (
      actor: AuthUser,
      expectedTotal: number,
      expectedCells: Partial<Record<FollowUpSevenStageKey, Partial<Record<typeof ACT_COLS[number]['field'], number>>>>,
      forbiddenNames: string[]
    ) => {
      const mode = actor.role === 'SALES' ? 'activity' : 'manager_activity';
      const res = await service.getFollowUpSchedule(actor, {
        bucket: 'FUTURE',
        countsOnly: true,
        classificationMode: mode,
        referenceNow,
      });
      check(res.success === true && Boolean(res.data?.futureStageMatrix), `${actor.role}: returns futureStageMatrix`);
      const matrix = res.data!.futureStageMatrix!;
      check(matrix.length === 7, `${actor.role}: matrix contains all 7 stages`);
      check(
        matrix.map((r) => r.stageKey).join(',') === FOLLOW_UP_SEVEN_STAGE_DEFINITIONS.map((d) => d.stageKey).join(','),
        `${actor.role}: rows follow exact 7 CRM journey stages`
      );
      check(res.data!.futureMatrixTotal === expectedTotal, `${actor.role}: futureMatrixTotal === ${expectedTotal} (got ${res.data!.futureMatrixTotal})`);

      let sum = 0;
      for (const row of matrix) {
        const expectedApplicable = FUTURE_STAGE_APPLICABLE_ACTIVITIES[row.stageKey];
        for (const col of ACT_COLS) {
          const val = row[col.field];
          if (expectedApplicable.includes(col.key)) {
            const expVal = expectedCells[row.stageKey]?.[col.field] ?? 0;
            check(typeof val === 'number' && val === expVal, `${actor.role}: (${row.stageKey} -> ${col.key}) === ${expVal} (got ${val})`);
            sum += Number(val);

            const drill = await service.getFollowUpSchedule(actor, {
              bucket: 'FUTURE',
              stageKey: row.stageKey,
              activityKey: col.key,
              classificationMode: mode,
              referenceNow,
            });
            check(
              drill.success === true && drill.data!.future.length === expVal,
              `${actor.role}: click (${row.stageKey} -> ${col.key}) returns ${expVal} exact leads`
            );
            for (const item of drill.data!.future) {
              check(item.futureStageKey === row.stageKey, `${actor.role}: item currentStage matches ${row.stageKey}`);
              check(item.activityKey === col.key, `${actor.role}: item nextActivity matches ${col.key}`);
              check(!item.customerName.startsWith('Excl-'), `${actor.role}: excluded lead ${item.customerName} absent`);
              for (const fb of forbiddenNames) {
                check(!item.customerName.includes(fb), `${actor.role}: forbidden team lead ${fb} absent`);
              }
            }
          } else {
            check(val === 'N/A', `${actor.role}: (${row.stageKey} -> ${col.key}) is N/A`);
          }
        }
      }
      check(sum === expectedTotal, `${actor.role}: sum of matrix counts equals ${expectedTotal}`);
    };

    // 1. SALES Agent Vijay (2 leads: Connected->Details Shared=1, Site Visit Planned->Site Visit Done=1)
    await assertRoleMatrix(
      salesVijayActor,
      2,
      {
        CONNECTED: { detailsShared: 1 },
        SITE_VISIT_PLANNED: { siteVisitDone: 1 },
      },
      ['Santosh-', 'Arjun-', 'Muskan-', 'Beta-']
    );

    // 2. TEAM_LEADER Santosh (own 2 + Vijay 2 = 4; excludes Arjun, Muskan, Beta)
    await assertRoleMatrix(
      tlSantoshActor,
      4,
      {
        CONNECTED: { detailsShared: 1 },
        DETAILS_SHARED: { meetingPlanned: 1 },
        MEETING_SCHEDULED: { meetingDone: 1 },
        SITE_VISIT_PLANNED: { siteVisitDone: 1 },
      },
      ['Arjun-', 'Muskan-', 'Beta-']
    );

    // 3. MANAGER Muskan Alpha (own 1 + TL Santosh 2 + Vijay 2 + Arjun 1 = 6; excludes Beta)
    await assertRoleMatrix(
      mgrAlphaActor,
      6,
      {
        CONNECTED: { detailsShared: 1 },
        DETAILS_SHARED: { meetingPlanned: 1 },
        MEETING_SCHEDULED: { meetingDone: 1 },
        MEETING_DONE: { siteVisitPlanned: 1 },
        SITE_VISIT_PLANNED: { siteVisitDone: 1 },
        SITE_VISIT_COMPLETED: { dealDone: 1 },
      },
      ['Beta-']
    );

    // 4. ADMIN (org-wide: Alpha 6 + Beta Connected 1 = 7; Deal Done post-deal excluded!)
    await assertRoleMatrix(
      adminActor,
      7,
      {
        CONNECTED: { detailsShared: 2 },
        DETAILS_SHARED: { meetingPlanned: 1 },
        MEETING_SCHEDULED: { meetingDone: 1 },
        MEETING_DONE: { siteVisitPlanned: 1 },
        SITE_VISIT_PLANNED: { siteVisitDone: 1 },
        SITE_VISIT_COMPLETED: { dealDone: 1 },
      },
      []
    );

    // Verify hierarchy & transition labels on drilldown item
    const connDrill = await service.getFollowUpSchedule(mgrAlphaActor, {
      bucket: 'FUTURE',
      stageKey: 'CONNECTED',
      activityKey: 'DETAILS_SHARED',
      classificationMode: 'manager_activity',
      referenceNow,
    });
    const item = connDrill.data!.future[0];
    check(
      item.futureStageLabel === 'Connected' &&
        item.futureNextActivityLabel === 'Details Shared' &&
        item.assignedAgentName === 'Vijay' &&
        item.teamLeaderName === 'Santosh Kumar' &&
        item.reportingManagerName === 'Muskan Verma',
      'Drilldown item exposes Connected -> Details Shared labels and full Sales -> TL -> Manager hierarchy'
    );

    // Verify HTTP controller forwards stageKey + new activityKey
    let httpBody: any = null;
    const mockRes: any = { status: () => ({ json: (b: any) => { httpBody = b; return b; } }) };
    await controller.getFollowUpSchedule(
      {
        user: mgrAlphaActor,
        query: { bucket: 'FUTURE', stageKey: 'SITE_VISIT_COMPLETED', activityKey: 'DEAL_DONE', classificationMode: 'manager_activity' },
      } as any,
      mockRes
    );
    check(
      httpBody?.success === true &&
        httpBody.data?.future?.length === 1 &&
        httpBody.data.future[0].customerName === 'Muskan-SVDone-To-DealDone' &&
        httpBody.data.future[0].futureStageLabel === 'Site Visit Done' &&
        httpBody.data.future[0].futureNextActivityLabel === 'Deal Done',
      'Controller forwards stageKey=SITE_VISIT_COMPLETED & activityKey=DEAL_DONE accurately'
    );

    console.log(`\nALL STAGE-TO-ACTIVITY FUTURE FOLLOW-UPS CHECKS PASSED (${passed}/${total})`);
  } finally {
    if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
    if (origDb) Object.defineProperty(mongoose.connection, 'db', origDb);
    (User as any).find = origUserFind;
    (User as any).findOne = origUserFindOne;
    (User as any).findById = origUserFindById;
    (Enquiry as any).find = origEnqFind;
    (Enquiry as any).countDocuments = origEnqCount;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).countDocuments = origTaskCount;
    (EnquiryActivity as any).find = origActFind;
    (DoNotContact as any).findOne = origDncFindOne;
    (PropertyMapping as any).find = origPropFind;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
