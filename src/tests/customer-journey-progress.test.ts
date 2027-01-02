import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/index.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { notificationService } from '../services/notification.service.js';
import { AuthUser } from '../types/auth.types.js';
import {
  CUSTOMER_JOURNEY_MILESTONES,
  computeHydratedLegacyMilestones,
  computeNextForwardJourneyState,
  resolveJourneyProgressForOutcome
} from '../utils/followUpSchedule.js';

let passed = 0;
function check(cond: boolean, label: string) {
  if (!cond) {
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`[PASS] ${label}`);
}


const __REAL_DATE__ = globalThis.Date;
function __pinClock__(iso: string) {
  const baseMs = __REAL_DATE__.parse(iso);
  const startReal = __REAL_DATE__.now();
  const MockDate: any = function (...args: any[]) {
    if (!new.target) return new __REAL_DATE__(baseMs + (__REAL_DATE__.now() - startReal)).toString();
    if (args.length === 0) return new __REAL_DATE__(baseMs + (__REAL_DATE__.now() - startReal));
    return new (__REAL_DATE__ as any)(...args);
  };
  MockDate.now = () => baseMs + (__REAL_DATE__.now() - startReal);
  MockDate.parse = __REAL_DATE__.parse.bind(__REAL_DATE__);
  MockDate.UTC = __REAL_DATE__.UTC.bind(__REAL_DATE__);
  MockDate.prototype = __REAL_DATE__.prototype;
  globalThis.Date = MockDate;
}
__pinClock__("2026-12-03T06:00:00.000Z");

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Permanent Forward-Only Customer Journey Progress Tests');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindOneAndUpdate = (Enquiry as any).findOneAndUpdate;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = Enquiry.prototype.populate;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskFindOne = (FollowUpTask as any).findOne;
  const origTaskFindById = (FollowUpTask as any).findById;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origDispatch = (notificationService as any).dispatchCrmEvent;
  const origNextNotif = (notificationService as any).notifyNextFollowUpScheduled;

  try {
    // ---------------------------------------------------------------------
    // Suite 1: Pure Engine & Schema Checks (All 7 Milestones + Invariants)
    // ---------------------------------------------------------------------
    check(Boolean(Enquiry.schema.path('journeyMilestones')), 'Enquiry schema defines journeyMilestones');
    check(Boolean(Enquiry.schema.path('journeyProgress')), 'Enquiry schema defines journeyProgress');
    check(
      CUSTOMER_JOURNEY_MILESTONES.length === 10,
      'Canonical CUSTOMER_JOURNEY_MILESTONES defines all 10 follow-up journey milestones (0% to 100%)'
    );
    check(
      resolveJourneyProgressForOutcome('NO_ANSWER')?.percentage === 0 &&
        resolveJourneyProgressForOutcome('CALL_BACK_REQUESTED')?.percentage === 5 &&
        resolveJourneyProgressForOutcome('CONNECTED')?.percentage === 10 &&
        resolveJourneyProgressForOutcome('DETAILS_SHARED')?.percentage === 20 &&
        resolveJourneyProgressForOutcome('MEETING_SCHEDULED')?.percentage === 30 &&
        resolveJourneyProgressForOutcome('MEETING_DONE')?.percentage === 40 &&
        resolveJourneyProgressForOutcome('SITE_VISIT_PLANNED')?.percentage === 50 &&
        resolveJourneyProgressForOutcome('SITE_VISIT_COMPLETED')?.percentage === 60 &&
        resolveJourneyProgressForOutcome('NEGOTIATION')?.percentage === 80 &&
        resolveJourneyProgressForOutcome('DEAL_DONE')?.percentage === 100 &&
        resolveJourneyProgressForOutcome('SWITCHED_OFF') === null &&
        resolveJourneyProgressForOutcome('NOT_INTERESTED') === null &&
        resolveJourneyProgressForOutcome('JUNK') === null &&
        resolveJourneyProgressForOutcome('DEAL_LOST') === null &&
        resolveJourneyProgressForOutcome('BOOKED_OUTER_SIDE') === null,
      'Outcome mapping resolves exact Hot/Warm/Cold/Completed percentages and null for excluded/other outcomes'
    );

    const t0 = new Date('2026-12-04T09:00:00Z');
    const t1 = new Date('2026-12-04T10:00:00Z');
    const t2 = new Date('2026-12-04T11:00:00Z');
    const agent1 = { id: new Types.ObjectId().toString(), name: 'Rahul Sharma' };
    const agent2 = { id: new Types.ObjectId().toString(), name: 'Anita Manager' };

    // Test forward-only progression from Meeting Planned (30%) -> Meeting Done (40%) -> Site Visit Planned (50%) without overwriting
    let st: any = { journeyProgress: 0, journeyMilestones: [] };
    st = computeNextForwardJourneyState(st, 'MEETING_SCHEDULED', agent1, t0);
    st = computeNextForwardJourneyState(st, 'MEETING_DONE', agent1, t1);
    check(st.journeyProgress === 40 && st.journeyMilestones.length === 2, 'Meeting Done reaches 40%');
    st = computeNextForwardJourneyState(st, 'SITE_VISIT_PLANNED', agent2, t2);
    check(
      st.journeyProgress === 50 &&
        st.journeyMilestones.length === 3 &&
        st.journeyMilestones.some((m: any) => m.key === 'MEETING_DONE') &&
        st.journeyMilestones.some((m: any) => m.key === 'SITE_VISIT_PLANNED'),
      'Site Visit Planned advances cleanly from 40% to 50% while retaining Meeting Done milestone'
    );

    // Prevent duplicate milestone completion
    const tDup = new Date('2026-12-04T12:00:00Z');
    const dupState = computeNextForwardJourneyState(st, 'SITE_VISIT_PLANNED', agent2, tDup);
    const savedVisitRec = dupState.journeyMilestones.find((m) => m.key === 'SITE_VISIT_PLANNED');
    check(
      dupState.changed === false &&
        dupState.journeyMilestones.length === 3 &&
        savedVisitRec?.completedAt.getTime() === t2.getTime() &&
        savedVisitRec?.completedByName === 'Anita Manager',
      'Duplicate milestone update preserves original timestamp and completing Sales Agent'
    );

    // ---------------------------------------------------------------------
    // Suite 2: Full Service End-to-End Forward-Only Progression, Manager Sync & Admin Correction
    // ---------------------------------------------------------------------
    (mongoose.connection as any).readyState = 1;

    const mgrId = new Types.ObjectId();
    const salesId = new Types.ObjectId();
    const adminId = new Types.ObjectId();
    const enquiryId = new Types.ObjectId();

    const salesActor: AuthUser = { id: salesId.toString(), name: 'Rahul Sales', email: 'rahul@test.local', role: 'SALES' };
    const mgrActor: AuthUser = { id: mgrId.toString(), name: 'Vikram Manager', email: 'mgr@test.local', role: 'MANAGER' };
    const adminActor: AuthUser = { id: adminId.toString(), name: 'Root Admin', email: 'admin@test.local', role: 'ADMIN' };

    const users = [
      { _id: salesId, id: salesId.toString(), name: 'Rahul Sales', email: 'rahul@test.local', role: 'SALES', managerId: mgrId, isActive: true },
      { _id: mgrId, id: mgrId.toString(), name: 'Vikram Manager', email: 'mgr@test.local', role: 'MANAGER', isActive: true },
      { _id: adminId, id: adminId.toString(), name: 'Root Admin', email: 'admin@test.local', role: 'ADMIN', isActive: true }
    ];

    const enquiryStore: any[] = [];
    const taskStore: any[] = [];
    const activityStore: any[] = [];

    const wrapEnquiry = (doc: any) => {
      if (!doc) return null;
      doc.save = async function () {
        this.updatedAt = new Date();
        const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
        if (idx >= 0) enquiryStore[idx] = this;
        else enquiryStore.push(this);
        return this;
      };
      doc.populate = async function () {
        return this;
      };
      return doc;
    };

    const wrapTask = (doc: any) => {
      if (!doc) return null;
      doc.save = async function () {
        const idx = taskStore.findIndex((t) => t._id.toString() === this._id.toString());
        if (idx >= 0) taskStore[idx] = this;
        else taskStore.push(this);
        return this;
      };
      return doc;
    };

    enquiryStore.push(
      wrapEnquiry({
        _id: enquiryId,
        id: enquiryId.toString(),
        name: 'Journey Test Lead',
        mobile: '+919876500111',
        normalizedMobile: '9876500111',
        projectName: 'Neuways Residency',
        assignedTo: salesId,
        managerId: mgrId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        journeyProgress: 0,
        journeyMilestones: [],
        createdAt: new Date(),
        updatedAt: new Date()
      })
    );

    (User as any).find = () => ({
      select: () => ({ sort: async () => users }),
      lean: async () => users,
      then: (fn: any) => Promise.resolve(users).then(fn)
    });
    (User as any).findById = (id: any) => {
      const u = users.find((x) => x._id.toString() === id?.toString()) || null;
      const chain: any = {
        select: () => chain,
        lean: async () => u,
        then: (fn: any) => Promise.resolve(u).then(fn)
      };
      return chain;
    };
    (DoNotContact as any).findOne = () => ({ lean: async () => null, then: (fn: any) => Promise.resolve(null).then(fn) });
    (Enquiry as any).findById = (id: any) => {
      const found = enquiryStore.find((e) => e._id.toString() === id?.toString()) || null;
      const wrapped = wrapEnquiry(found);
      const chain: any = {
        populate: () => chain,
        select: () => chain,
        lean: async () => wrapped,
        then: (fn: any) => Promise.resolve(wrapped).then(fn)
      };
      return chain;
    };
    (Enquiry as any).find = () => {
      const chain: any = {
        select: () => chain,
        populate: () => chain,
        lean: async () => enquiryStore,
        then: (fn: any) => Promise.resolve(enquiryStore).then(fn)
      };
      return chain;
    };
    (FollowUpTask as any).find = (filter: any = {}) => {
      const matched = taskStore.filter((t) => !filter.enquiryId || t.enquiryId?.toString() === filter.enquiryId?.toString()).map(wrapTask);
      const chain: any = {
        sort: () => chain,
        select: () => chain,
        lean: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn)
      };
      return chain;
    };
    (FollowUpTask as any).findOne = (filter: any = {}) => {
      const matched = taskStore.find((t) => !filter.enquiryId || t.enquiryId?.toString() === filter.enquiryId?.toString()) || null;
      const w = wrapTask(matched);
      const chain: any = { sort: () => chain, then: (fn: any) => Promise.resolve(w).then(fn) };
      return chain;
    };
    (FollowUpTask as any).findById = (id: any) => wrapTask(taskStore.find((t) => t._id.toString() === id?.toString()) || null);
    FollowUpTask.prototype.save = async function () {
      if (!(this as any)._id) (this as any)._id = new Types.ObjectId();
      taskStore.push(wrapTask(this));
      return this;
    };
    (EnquiryActivity as any).find = (filter: any = {}) => {
      const matched = activityStore.filter((a) => !filter.enquiryId || a.enquiryId?.toString() === filter.enquiryId?.toString());
      const chain: any = {
        sort: () => chain,
        select: () => chain,
        lean: async () => matched,
        then: (fn: any) => Promise.resolve(matched).then(fn)
      };
      return chain;
    };
    EnquiryActivity.prototype.save = async function () {
      if (!(this as any)._id) (this as any)._id = new Types.ObjectId();
      if (!(this as any).createdAt) (this as any).createdAt = new Date();
      activityStore.push(this);
      return this;
    };
    (notificationService as any).dispatchCrmEvent = async () => ({ success: true });
    (notificationService as any).notifyNextFollowUpScheduled = async () => ({ success: true });

    const service = new EnquiryService();
    const doc = enquiryStore[0];

    // 1. Connected & Discussed -> 10%
    await service.logQuickActivity(enquiryId.toString(), { purpose: 'CALL', outcome: 'CONNECTED', notes: 'Initial call connected' }, salesActor);
    check(doc.journeyProgress === 10 && doc.journeyMilestones.length === 1 && doc.journeyMilestones[0].key === 'CONNECTED', '1. Connected & Discussed saves 10% permanently');

    // 2. Details Shared -> 20%
    await service.logQuickActivity(enquiryId.toString(), { purpose: 'WHATSAPP', outcome: 'DETAILS_SHARED', notes: 'Sent brochure' }, salesActor);
    check(doc.journeyProgress === 20 && doc.journeyMilestones.length === 2, '2. Details Shared advances to 20%');

    // 3. Meeting Planned -> 30%
    await service.logQuickActivity(
      enquiryId.toString(),
      {
        purpose: 'CALL',
        outcome: 'MEETING_SCHEDULED',
        notes: 'Meeting scheduled at office',
        meetingDetails: { meetingDate: '2026-12-06', meetingTime: '11:00', meetingLocation: 'Corporate Office', meetingType: 'Office Meeting' }
      },
      salesActor
    );
    check(doc.journeyProgress === 30 && doc.journeyMilestones.length === 3, '3. Meeting Planned advances to 30%');

    // 8, 9, 10: No Answer, Switched Off, Callback must NOT decrease 30%
    await service.logQuickActivity(enquiryId.toString(), { purpose: 'CALL', outcome: 'NO_ANSWER', notes: 'Did not pick up' }, salesActor);
    check(doc.journeyProgress === 30 && doc.journeyMilestones.length === 3, '8. No Answer preserves 30% and completed milestones');

    await service.logQuickActivity(enquiryId.toString(), { purpose: 'CALL', outcome: 'SWITCHED_OFF', notes: 'Phone off' }, salesActor);
    check(doc.journeyProgress === 30 && doc.journeyMilestones.length === 3, '9. Switched Off preserves 30% and completed milestones');

    await service.logQuickActivity(
      enquiryId.toString(),
      { purpose: 'CALL', outcome: 'CALL_BACK_REQUESTED', notes: 'Call back tomorrow', nextFollowUpDate: '2026-12-07', nextFollowUpTime: '15:00' },
      salesActor
    );
    check(doc.journeyProgress === 30 && doc.journeyMilestones.length === 3, '10. Call Back Requested preserves 30% and completed milestones');

    // 6. Customer jumps cleanly to Site Visit Done -> 60% (no forced intermediate step)
    await service.logQuickActivity(enquiryId.toString(), { purpose: 'SITE_VISIT', outcome: 'SITE_VISIT_COMPLETED', notes: 'Site visit finished' }, salesActor);
    check(
      doc.journeyProgress === 60 &&
        doc.journeyProgressStage === 'Site Visit Done' &&
        doc.journeyMilestones.length === 4 &&
        doc.journeyMilestones.some((m: any) => m.key === 'SITE_VISIT_COMPLETED' && m.completedByName === 'Rahul Sales'),
      '6. Site Visit Done advances to 60% directly without forcing intermediate Site Visit Planned / Meeting Done'
    );

    // 12. Accidental earlier outcome (Connected & Discussed / Details Shared / Meeting Planned / Meeting Done) CANNOT reverse 60%
    await service.logQuickActivity(enquiryId.toString(), { purpose: 'CALL', outcome: 'CONNECTED', notes: 'Routine check-in' }, salesActor);
    await service.logQuickActivity(enquiryId.toString(), { purpose: 'WHATSAPP', outcome: 'DETAILS_SHARED', notes: 'Re-sent floor plan' }, salesActor);
    await service.logQuickActivity(enquiryId.toString(), { purpose: 'CALL', outcome: 'MEETING_DONE', notes: 'Accidental earlier button' }, salesActor);
    check(
      doc.journeyProgress === 60 &&
        doc.journeyProgressStage === 'Site Visit Done' &&
        doc.journeyMilestones.length === 4,
      '12. Earlier outcomes cannot reverse or overwrite completed milestones at 60%'
    );

    // Negotiation advances journey progress to 80% while saving commercial terms WITHOUT altering Lead Stage
    const stageBeforeNeg = doc.currentStage;
    await service.logQuickActivity(
      enquiryId.toString(),
      {
        purpose: 'CALL',
        outcome: 'NEGOTIATION',
        notes: 'Discussed final payment plan',
        negotiation: { quotedPrice: 9500000, customerOfferedPrice: 8900000, finalNegotiatedAmount: 9200000, paymentTerms: '10:80:10' }
      },
      salesActor
    );
    check(
      doc.currentStage === stageBeforeNeg &&
        doc.journeyProgress === 80 &&
        doc.journeyProgressStage === 'Negotiation' &&
        doc.negotiation?.finalNegotiatedAmount === 9200000 &&
        doc.negotiation?.paymentTerms === '10:80:10',
      'Negotiation saves commercial terms and advances progress to 80% without changing Lead Stage'
    );

    // 13. Manager & Sales Agent see identical saved progress on GET /enquiries/:id
    const salesRead = await service.getEnquiryById(enquiryId.toString(), salesActor);
    const mgrRead = await service.getEnquiryById(enquiryId.toString(), mgrActor);
    check(
      salesRead.success &&
        mgrRead.success &&
        salesRead.enquiry?.journeyProgress === 80 &&
        mgrRead.enquiry?.journeyProgress === 80 &&
        salesRead.enquiry?.journeyMilestones?.length === 5 &&
        mgrRead.enquiry?.journeyMilestones?.length === 5,
      '13. Sales Agent and Manager see identical database progress and completed milestones'
    );

    // 7. Deal Done -> 100%
    await service.logQuickActivity(
      enquiryId.toString(),
      { purpose: 'CALL', outcome: 'DEAL_DONE', notes: 'Deal closed', dealDoneDetails: { project: 'Neuways Residency', propertyType: '3BHK', price: 9200000, size: '1650 sqft', isConfirmed: true } },
      salesActor
    );
    check(
      doc.journeyProgress === 100 &&
        doc.journeyProgressStage === 'Deal Done' &&
        doc.journeyMilestones.length === 6 &&
        doc.journeyMilestones.some((m: any) => m.key === 'DEAL_DONE'),
      '7. Deal Done advances permanently to 100%'
    );

    // Admin Correction Authorization & Audit Record Checks
    const deniedSales = await service.correctJourneyProgress(
      enquiryId.toString(),
      { targetMilestoneKey: 'SITE_VISIT_COMPLETED', reason: 'Attempt bypass' },
      salesActor
    );
    const deniedMgr = await service.correctJourneyProgress(
      enquiryId.toString(),
      { targetMilestoneKey: 'SITE_VISIT_COMPLETED', reason: 'Attempt bypass' },
      mgrActor
    );
    const missingReasonAdmin = await service.correctJourneyProgress(
      enquiryId.toString(),
      { targetMilestoneKey: 'SITE_VISIT_COMPLETED', reason: '   ' },
      adminActor
    );
    check(
      deniedSales.statusCode === 403 && deniedMgr.statusCode === 403 && missingReasonAdmin.statusCode === 400,
      'Admin Milestone Correction strictly enforces ADMIN role (403 for Sales/Manager) and mandatory reason'
    );

    const adminCorrectionRes = await service.correctJourneyProgress(
      enquiryId.toString(),
      { targetMilestoneKey: 'SITE_VISIT_COMPLETED', reason: 'Deal Done logged prematurely before booking confirmation' },
      adminActor
    );
    check(
      adminCorrectionRes.success === true &&
        doc.journeyProgress === 60 &&
        doc.journeyMilestones.length === 4 &&
        !doc.journeyMilestones.some((m: any) => m.key === 'DEAL_DONE') &&
        !doc.journeyMilestones.some((m: any) => m.key === 'NEGOTIATION') &&
        activityStore.some((a) => a.type === 'JOURNEY_MILESTONE_CORRECTED' && a.metadata?.newProgress === 60),
      'Authorized Admin correction restores target milestone and creates append-only JOURNEY_MILESTONE_CORRECTED audit activity'
    );

    // Legacy hydration check
    const hydrated = computeHydratedLegacyMilestones(
      { journeyProgress: 20, journeyProgressStage: 'Details Shared', journeyProgressUpdatedAt: t1 },
      [{ outcome: 'CONNECTED', createdAt: t0, performedByName: 'Rahul Sales' }]
    );
    check(
      hydrated.length === 2 && hydrated[0].key === 'CONNECTED' && hydrated[1].key === 'DETAILS_SHARED',
      'Legacy hydration reconstructs chronological milestone history cleanly without duplicates'
    );

    // Pre-save legacy backfill: legacy planned meeting with null journeyProgress & empty journeyMilestones retains 30% on NO_ANSWER
    const legacyEnqId = new Types.ObjectId();
    const legacyEnq = wrapEnquiry({
      _id: legacyEnqId,
      id: legacyEnqId.toString(),
      name: 'Legacy Meeting Lead',
      mobile: '+919876500222',
      normalizedMobile: '9876500222',
      projectName: 'Neuways Residency',
      assignedTo: salesId,
      managerId: mgrId,
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'MEETING_PLAN',
      meetingPlan: {
        meetingDate: '2026-12-05',
        meetingTime: '11:00',
        meetingType: 'Office Meeting',
        meetingLocation: 'Head Office',
        isCompleted: false,
        isCancelled: false,
        status: 'PLANNED'
      },
      journeyProgress: null,
      journeyMilestones: [],
      createdAt: new Date(Date.now() - 86_400_000),
      updatedAt: new Date(Date.now() - 86_400_000)
    });
    enquiryStore.push(legacyEnq);
    await service.logQuickActivity(
      legacyEnqId.toString(),
      { purpose: 'CALL', outcome: 'NO_ANSWER', notes: 'No answer on legacy scheduled meeting lead' },
      salesActor
    );
    check(
      legacyEnq.journeyProgress === 30 &&
        legacyEnq.journeyMilestones.some((m: any) => m.key === 'MEETING_SCHEDULED'),
      'Legacy lead without saved journeyProgress backfills milestone before applying NO_ANSWER (retains 30%)'
    );

    console.log(`\nCustomer Journey Progress Tests Passed: ${passed} Passed, 0 Failed`);
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    (Enquiry as any).findById = origEnquiryFindById;
    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findOneAndUpdate = origEnquiryFindOneAndUpdate;
    Enquiry.prototype.save = origEnquirySave;
    Enquiry.prototype.populate = origEnquiryPopulate;
    (DoNotContact as any).findOne = origDncFindOne;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).findOne = origTaskFindOne;
    (FollowUpTask as any).findById = origTaskFindById;
    FollowUpTask.prototype.save = origTaskSave;
    (EnquiryActivity as any).find = origActivityFind;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (notificationService as any).dispatchCrmEvent = origDispatch;
    (notificationService as any).notifyNextFollowUpScheduled = origNextNotif;
  }
}

runTests().catch((err) => {
  console.error('Customer Journey Progress test failed:', err);
  process.exit(1);
});
