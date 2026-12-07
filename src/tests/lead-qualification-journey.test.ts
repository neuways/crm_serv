import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { AuthUser } from '../types/auth.types.js';
import { resolveLeadJourneySnapshot } from '../utils/followUpSchedule.js';

let passed = 0;
function check(cond: boolean, label: string) {
  if (!cond) throw new Error(`Assertion failed: ${label}`);
  passed++;
  console.log(`[PASS] ${label}`);
}

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Lead Qualification Journey Progress Integration Tests');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnquiryFind = (Enquiry as any).find;
  const origTaskFind = (FollowUpTask as any).find;
  const origActivityFind = (EnquiryActivity as any).find;
  const origUserFind = (User as any).find;

  try {
    // 1. Pure monotonic / forward-only snapshot resolution checks
    const monoSnap = resolveLeadJourneySnapshot(
      {
        journeyProgress: 40,
        journeyProgressStage: 'Site Visit Planned',
        journeyMilestones: [
          { key: 'CONNECTED', label: 'Connected & Discussed', percentage: 10, completedAt: new Date('2026-12-01') },
          { key: 'SITE_VISIT_PLANNED', label: 'Site Visit Planned', percentage: 40, completedAt: new Date('2026-12-02') }
        ],
        lastFollowUpOutcome: 'NO_ANSWER'
      },
      [
        { outcome: 'CONNECTED', createdAt: new Date('2026-12-01') },
        { outcome: 'SITE_VISIT_PLANNED', createdAt: new Date('2026-12-02') },
        { outcome: 'NO_ANSWER', createdAt: new Date('2026-12-03') },
        { outcome: 'SWITCHED_OFF', createdAt: new Date('2026-12-03') },
        { outcome: 'CALL_BACK_REQUESTED', createdAt: new Date('2026-12-03') },
        { outcome: 'NEGOTIATION', createdAt: new Date('2026-12-04') }
      ]
    );
    check(
      monoSnap.journeyProgress === 40 && monoSnap.journeyProgressStage === 'Site Visit Planned',
      '8. Forward-only snapshot preserves 40% across NO_ANSWER, SWITCHED_OFF, CALL_BACK_REQUESTED, and NEGOTIATION'
    );

    const legacyHydratedSnap = resolveLeadJourneySnapshot(
      {
        lastFollowUpOutcome: 'CONNECTED',
        meetingPlan: { meetingDate: '2026-12-05', isCompleted: true, isCancelled: false }
      },
      [{ outcome: 'CONNECTED', createdAt: new Date('2026-12-01') }]
    );
    check(
      legacyHydratedSnap.journeyProgress === 40 && legacyHydratedSnap.journeyProgressStage === 'Meeting Done',
      '4,8. Legacy completed meeting hydrates to 40% even if latest outcome is CONNECTED'
    );

    // 2. Integrated Service RBAC, All 6 Journey Columns (10,20,30,40,60,100), BANT Preservation, & Click Filtering
    (mongoose.connection as any).readyState = 1;

    const adminId = new Types.ObjectId();
    const mgrAlphaId = new Types.ObjectId();
    const mgrBetaId = new Types.ObjectId();
    const salesA1Id = new Types.ObjectId();
    const salesA2Id = new Types.ObjectId();
    const salesB1Id = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: 'Org Admin', email: 'admin@crm.local', role: 'ADMIN' };
    const mgrAlphaActor: AuthUser = { id: mgrAlphaId.toString(), name: 'Manager Alpha', email: 'mgr1@crm.local', role: 'MANAGER' };
    const salesA1Actor: AuthUser = { id: salesA1Id.toString(), name: 'Sales A1', email: 'a1@crm.local', role: 'SALES' };

    const users = [
      { _id: salesA1Id, id: salesA1Id.toString(), name: 'Sales A1', role: 'SALES', managerId: mgrAlphaId, isActive: true },
      { _id: salesA2Id, id: salesA2Id.toString(), name: 'Sales A2', role: 'SALES', managerId: mgrAlphaId, isActive: true },
      { _id: salesB1Id, id: salesB1Id.toString(), name: 'Sales B1', role: 'SALES', managerId: mgrBetaId, isActive: true }
    ];

    const e10Id = new Types.ObjectId();
    const e20Id = new Types.ObjectId();
    const e30Id = new Types.ObjectId();
    const e40VisitId = new Types.ObjectId();
    const e40MeetId = new Types.ObjectId();
    const e60Id = new Types.ObjectId();
    const e100Id = new Types.ObjectId();
    const eClosedExcludedId = new Types.ObjectId();

    const enquiries: any[] = [
      // Sales A1 leads: 10% (Possible), 20% (Hot w/ preserved BANT!), 30% (Possible w/ later NEGOTIATION + NO_ANSWER)
      {
        _id: e10Id,
        name: 'Lead 10 Connected',
        mobile: '9800000010',
        projectName: 'Project One',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesA1Id,
        managerId: mgrAlphaId,
        lastFollowUpOutcome: 'CONNECTED',
        journeyProgress: 10,
        journeyProgressStage: 'Connected & Discussed'
      },
      {
        _id: e20Id,
        name: 'Lead 20 Details Hot BANT',
        mobile: '9800000020',
        projectName: 'Project Two',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesA1Id,
        managerId: mgrAlphaId,
        lastFollowUpOutcome: 'DETAILS_SHARED',
        journeyProgress: 20,
        journeyProgressStage: 'Details Shared',
        qualification: {
          isQualified: true,
          priority: 'HOT',
          budgetStatus: 'VERIFIED_BUDGET',
          timeline: 'IMMEDIATE',
          decisionMaker: 'SOLE_DECISION_MAKER',
          needClarity: 'SPECIFIC_UNIT_TYPE',
          calculatedScore: 100,
          readinessScore: 100,
          scoreLabel: '100%'
        }
      },
      {
        _id: e30Id,
        name: 'Lead 30 Meeting Planned + NoAnswer/Neg',
        mobile: '9800000030',
        projectName: 'Project Three',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        assignedTo: salesA1Id,
        managerId: mgrAlphaId,
        lastFollowUpOutcome: 'NEGOTIATION',
        journeyProgress: 30,
        journeyProgressStage: 'Meeting Planned',
        journeyMilestones: [
          { key: 'CONNECTED', label: 'Connected & Discussed', percentage: 10, completedAt: new Date('2026-12-01') },
          { key: 'MEETING_SCHEDULED', label: 'Meeting Planned', percentage: 30, completedAt: new Date('2026-12-02') }
        ]
      },
      // Sales A2 (same team as Mgr Alpha): 40% Site Visit Planned (Hot) & 40% Meeting Done (Possible)
      {
        _id: e40VisitId,
        name: 'Lead 40 Site Visit Planned',
        mobile: '9800000040',
        projectName: 'Project Four',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'SITE_VISIT_PLAN',
        assignedTo: salesA2Id,
        managerId: mgrAlphaId,
        lastFollowUpOutcome: 'SITE_VISIT_PLANNED',
        journeyProgress: 40,
        journeyProgressStage: 'Site Visit Planned',
        qualification: { isQualified: true, priority: 'HOT', calculatedScore: 80, scoreLabel: '80%' }
      },
      {
        _id: e40MeetId,
        name: 'Lead 40 Meeting Done',
        mobile: '9800000041',
        projectName: 'Project Five',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        assignedTo: salesA2Id,
        managerId: mgrAlphaId,
        lastFollowUpOutcome: 'MEETING_DONE',
        journeyProgress: 40,
        journeyProgressStage: 'Meeting Done'
      },
      // Sales B1 (other team): 60% Site Visit Done (Possible) & 100% Deal Done (Hot)
      {
        _id: e60Id,
        name: 'Lead 60 Site Visit Done',
        mobile: '9800000060',
        projectName: 'Project Six',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'SITE_VISIT_PLAN',
        assignedTo: salesB1Id,
        managerId: mgrBetaId,
        lastFollowUpOutcome: 'SITE_VISIT_COMPLETED',
        journeyProgress: 60,
        journeyProgressStage: 'Site Visit Done'
      },
      {
        _id: e100Id,
        name: 'Lead 100 Deal Done',
        mobile: '9800000100',
        projectName: 'Project Seven',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'DEAL_DONE',
        dealDone: { isConfirmed: true, confirmedAt: new Date('2026-12-03') },
        assignedTo: salesB1Id,
        managerId: mgrBetaId,
        lastFollowUpOutcome: 'DEAL_DONE',
        journeyProgress: 100,
        journeyProgressStage: 'Deal Done',
        qualification: { isQualified: true, priority: 'HOT', calculatedScore: 100, scoreLabel: '100%' }
      },
      // Closed Deal Lost lead must be excluded
      {
        _id: eClosedExcludedId,
        name: 'Closed Deal Lost Excluded',
        mobile: '9800000099',
        status: 'CLOSED',
        isActive: false,
        assignedTo: salesA1Id,
        managerId: mgrAlphaId,
        rejection: { closureType: 'DEAL_LOST', reason: 'Pricing issue' },
        journeyProgress: 60
      }
    ];

    const tasks: any[] = [
      { _id: new Types.ObjectId(), enquiryId: e10Id, status: 'PENDING', followUpDate: new Date('2026-12-08'), followUpTime: '11:00 AM' },
      { _id: new Types.ObjectId(), enquiryId: e20Id, status: 'PENDING', followUpDate: new Date('2026-12-09'), followUpTime: '02:30 PM' }
    ];

    const activities: any[] = [
      { enquiryId: e10Id, type: 'CALL_ATTEMPT', outcome: 'CONNECTED', note: '[Quick Log: CALL | Connected] Spoke briefly', createdAt: new Date('2026-12-03T10:00:00Z') },
      { enquiryId: e30Id, type: 'CALL_ATTEMPT', outcome: 'NEGOTIATION', note: '[Quick Log: CALL | Negotiation] Discussed payment plan', createdAt: new Date('2026-12-04T09:00:00Z') }
    ];

    (User as any).find = (filter: any = {}) => {
      const matched = users.filter((u) => {
        if (filter.role && u.role !== filter.role) return false;
        if (filter.isActive !== undefined && u.isActive !== filter.isActive) return false;
        if (filter.managerId && u.managerId?.toString() !== filter.managerId.toString()) return false;
        if (filter._id?.$in && !filter._id.$in.some((id: any) => id.toString() === u._id.toString())) return false;
        return true;
      });
      const chain: any = { select: () => chain, lean: async () => matched, then: (fn: any) => Promise.resolve(matched).then(fn) };
      return chain;
    };

    (Enquiry as any).find = (filter: any = {}) => {
      const matched = enquiries.filter((e) => {
        if (filter.status && e.status !== filter.status) return false;
        if (filter.isActive?.$ne === false && e.isActive === false) return false;
        if (filter.assignedTo?.$in) {
          const allowed = filter.assignedTo.$in.map((x: any) => x.toString());
          if (!allowed.includes(e.assignedTo?.toString())) return false;
        }
        return true;
      });
      const chain: any = { select: () => chain, lean: async () => matched, then: (fn: any) => Promise.resolve(matched).then(fn) };
      return chain;
    };

    (FollowUpTask as any).find = (filter: any = {}) => {
      const matched = tasks.filter((t) => {
        if (filter.status?.$in && !filter.status.$in.includes(t.status)) return false;
        if (filter.enquiryId?.$in) {
          const ids = filter.enquiryId.$in.map((x: any) => x.toString());
          if (!ids.includes(t.enquiryId?.toString())) return false;
        }
        return true;
      });
      const chain: any = { sort: () => chain, select: () => chain, lean: async () => matched, then: (fn: any) => Promise.resolve(matched).then(fn) };
      return chain;
    };

    (EnquiryActivity as any).find = (filter: any = {}) => {
      const ids = filter.enquiryId?.$in ? filter.enquiryId.$in.map((x: any) => x.toString()) : null;
      const matched = activities.filter((a) => !ids || ids.includes(a.enquiryId?.toString()));
      const chain: any = { sort: () => chain, select: () => chain, lean: async () => matched, then: (fn: any) => Promise.resolve(matched).then(fn) };
      return chain;
    };

    const service = new EnquiryService();

    // 13 & 1-6. Admin sees all 7 company-wide progressed leads across 10, 20, 30, 40, 60, 100
    const adminRes = await service.getLeadQualificationOverview(adminActor);
    check(adminRes.success === true && Boolean(adminRes.data), '9. Admin Qualification Overview succeeds');
    const aData = adminRes.data!;
    check(
      JSON.stringify(aData.percentages) === JSON.stringify(['10%', '20%', '30%', '40%', '60%', '100%']) &&
        aData.isPopulated === true &&
        aData.progressedLeadsCount === 7,
      '1-6,13. Uses exact 6 journey columns [10%,20%,30%,40%,60%,100%] and populates all 7 active+dealDone leads org-wide'
    );
    check(
      JSON.stringify(aData.hotRow.values) === JSON.stringify([0, 1, 0, 1, 0, 1]) &&
        JSON.stringify(aData.possRow.values) === JSON.stringify([1, 0, 1, 1, 1, 0]) &&
        aData.stages.length === 6 &&
        aData.stages[0].leadCount === 1 &&
        aData.stages[3].leadCount === 2 &&
        aData.stages[5].leadCount === 1 &&
        aData.stages.reduce((sum, s) => sum + s.leadCount, 0) === aData.progressedLeadsCount,
      '1-7. Exact 6-stage counts [1,1,1,2,1,1] and Hot/Possible distributions preserve BANT priority without double counting'
    );

    const p20 = aData.prospects.find((p) => p.enquiryId === e20Id.toString());
    const p30 = aData.prospects.find((p) => p.enquiryId === e30Id.toString());
    check(
      p20?.calculatedScore === 100 &&
        p20?.budgetStatus === 'VERIFIED_BUDGET' &&
        p20?.nextFollowUpDate === '2026-12-09' &&
        p30?.journeyProgress === 30 &&
        p30?.currentInteractionOutcome === 'NEGOTIATION',
      '7,8. Existing BANT fields (100, VERIFIED_BUDGET) remain untouched while Negotiation preserves 30% journey milestone'
    );

    // 8b. Matrix cell click filtering: Hot + 40%
    const cellHot40 = await service.getLeadQualificationOverview(adminActor, { priority: 'HOT', journeyProgress: 40 });
    check(
      cellHot40.success === true &&
        cellHot40.data!.prospects.length === 1 &&
        cellHot40.data!.prospects[0].enquiryId === e40VisitId.toString() &&
        cellHot40.data!.pagination.total === 1,
      'Cell click filter (HOT, 40%) returns exact matching Site Visit Planned prospect'
    );

    // 10. Manager Alpha sees strictly team leads (Sales A1 + Sales A2 = 5 leads; zero Sales B1 leads)
    const mgrRes = await service.getLeadQualificationOverview(mgrAlphaActor);
    check(
      mgrRes.success === true &&
        mgrRes.data!.progressedLeadsCount === 5 &&
        !mgrRes.data!.prospects.some((p) => p.enquiryId === e60Id.toString() || p.enquiryId === e100Id.toString()) &&
        mgrRes.data!.prospects.some((p) => p.assignedAgentName === 'Sales A2'),
      '10. Manager sees authorized team leads (5) with Sales Agent names and zero outside-team leads'
    );

    // 11 & 12. Sales A1 sees strictly own 3 leads and exact identical milestone progress as Manager/Admin
    const salesRes = await service.getLeadQualificationOverview(salesA1Actor);
    const salesP30 = salesRes.data?.prospects.find((p) => p.enquiryId === e30Id.toString());
    check(
      salesRes.success === true &&
        salesRes.data!.progressedLeadsCount === 3 &&
        salesRes.data!.prospects.every((p) => p.assignedAgentId === salesA1Id.toString()) &&
        salesP30?.journeyProgress === p30?.journeyProgress &&
        salesP30?.journeyProgress === 30,
      '11,12. Sales Agent sees strictly own 3 leads with identical progress (30%) across Sales/Manager/Admin'
    );

    console.log(`\nLead Qualification Journey Tests Passed: ${passed} Passed, 0 Failed`);
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    (Enquiry as any).find = origEnquiryFind;
    (FollowUpTask as any).find = origTaskFind;
    (EnquiryActivity as any).find = origActivityFind;
    (User as any).find = origUserFind;
  }
}

runTests().catch((err) => {
  console.error('Lead Qualification Journey test failed:', err);
  process.exit(1);
});
