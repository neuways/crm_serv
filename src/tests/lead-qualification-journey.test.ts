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
  console.log('Neuways CRM - Lead Qualification Matrix (Hot/Warm/Cold + Completed) Tests');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnquiryFind = (Enquiry as any).find;
  const origTaskFind = (FollowUpTask as any).find;
  const origActivityFind = (EnquiryActivity as any).find;
  const origUserFind = (User as any).find;

  try {
    // 1. Monotonic / forward-only snapshot checks (including 50% Site Visit Planned & 80% Negotiation)
    const monoSnap = resolveLeadJourneySnapshot(
      {
        journeyProgress: 50,
        journeyProgressStage: 'Site Visit Planned',
        journeyMilestones: [
          { key: 'CONNECTED', label: 'Connected & Discussed', percentage: 10, completedAt: new Date('2026-12-01') },
          { key: 'SITE_VISIT_PLANNED', label: 'Site Visit Planned', percentage: 50, completedAt: new Date('2026-12-02') }
        ],
        lastFollowUpOutcome: 'NO_ANSWER'
      },
      [
        { outcome: 'CONNECTED', createdAt: new Date('2026-12-01') },
        { outcome: 'SITE_VISIT_PLANNED', createdAt: new Date('2026-12-02') },
        { outcome: 'NO_ANSWER', createdAt: new Date('2026-12-03') },
        { outcome: 'SWITCHED_OFF', createdAt: new Date('2026-12-03') },
        { outcome: 'CALL_BACK_REQUESTED', createdAt: new Date('2026-12-03') }
      ]
    );
    check(
      monoSnap.journeyProgress === 50 &&
        monoSnap.journeyProgressStage === 'Site Visit Planned' &&
        monoSnap.hasValidQualification === true,
      '1. Forward-only snapshot preserves 50% (Warm) across NO_ANSWER, SWITCHED_OFF, and CALL_BACK_REQUESTED'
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
      '2. Legacy completed meeting hydrates to 40% (Hot) even if latest scalar outcome is CONNECTED'
    );

    const switchedOnlySnap = resolveLeadJourneySnapshot(
      {
        lastFollowUpOutcome: 'SWITCHED_OFF'
      },
      [{ outcome: 'SWITCHED_OFF', createdAt: new Date('2026-12-01') }]
    );
    check(
      switchedOnlySnap.hasValidQualification === false,
      '3. Switched Off with no prior milestone is not classified as Hot/Warm/Cold'
    );

    // 2. Integrated Service RBAC, all 9 matrix columns [0,5,10,20,30,40,50,60,80] + separate Completed Deals (100%)
    (mongoose.connection as any).readyState = 1;

    const adminId = new Types.ObjectId();
    const mgrAlphaId = new Types.ObjectId();
    const tlAlphaId = new Types.ObjectId();
    const mgrBetaId = new Types.ObjectId();
    const salesA1Id = new Types.ObjectId();
    const salesA2Id = new Types.ObjectId();
    const salesB1Id = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: 'Org Admin', email: 'admin@crm.local', role: 'ADMIN' };
    const mgrAlphaActor: AuthUser = { id: mgrAlphaId.toString(), name: 'Manager Alpha', email: 'mgr1@crm.local', role: 'MANAGER' };
    const tlAlphaActor: AuthUser = { id: tlAlphaId.toString(), name: 'TL Alpha', email: 'tl1@crm.local', role: 'TEAM_LEADER' };
    const salesA1Actor: AuthUser = { id: salesA1Id.toString(), name: 'Sales A1', email: 'a1@crm.local', role: 'SALES' };

    const users = [
      { _id: tlAlphaId, id: tlAlphaId.toString(), name: 'TL Alpha', role: 'TEAM_LEADER', managerId: mgrAlphaId, isActive: true },
      { _id: salesA1Id, id: salesA1Id.toString(), name: 'Sales A1', role: 'SALES', managerId: tlAlphaId, isActive: true },
      { _id: salesA2Id, id: salesA2Id.toString(), name: 'Sales A2', role: 'SALES', managerId: mgrAlphaId, isActive: true },
      { _id: salesB1Id, id: salesB1Id.toString(), name: 'Sales B1', role: 'SALES', managerId: mgrBetaId, isActive: true }
    ];

    const id0 = new Types.ObjectId();
    const id5 = new Types.ObjectId();
    const id10 = new Types.ObjectId();
    const id20 = new Types.ObjectId();
    const id30 = new Types.ObjectId();
    const id40 = new Types.ObjectId();
    const id50 = new Types.ObjectId();
    const id60 = new Types.ObjectId();
    const id80 = new Types.ObjectId();
    const id100 = new Types.ObjectId();
    const idSwitched = new Types.ObjectId();
    const idClosed = new Types.ObjectId();

    const enquiries: any[] = [
      // Sales A1 leads (under TL Alpha -> Manager Alpha): 0% Cold, 5% Cold, 20% Warm (w/ BANT), 40% Hot
      {
        _id: id0,
        name: 'Lead 0 No Answer',
        mobile: '9800000000',
        projectName: 'Project Zero',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesA1Id,
        managerId: tlAlphaId,
        lastFollowUpOutcome: 'NO_ANSWER',
        journeyProgress: 0,
        journeyProgressStage: 'No Answer',
        journeyMilestones: [{ key: 'NO_ANSWER', label: 'No Answer', percentage: 0, completedAt: new Date('2026-12-01') }]
      },
      {
        _id: id5,
        name: 'Lead 5 Callback',
        mobile: '9800000005',
        projectName: 'Project Five',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesA1Id,
        managerId: tlAlphaId,
        lastFollowUpOutcome: 'CALL_BACK_REQUESTED',
        journeyProgress: 5,
        journeyProgressStage: 'Call Back Requested'
      },
      {
        _id: id20,
        name: 'Lead 20 Details Shared',
        mobile: '9800000020',
        projectName: 'Project Twenty',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesA1Id,
        managerId: tlAlphaId,
        lastFollowUpOutcome: 'DETAILS_SHARED',
        journeyProgress: 20,
        journeyProgressStage: 'Details Shared',
        qualification: {
          isQualified: true,
          priority: 'HOT',
          budgetStatus: 'VERIFIED_BUDGET',
          calculatedScore: 100,
          scoreLabel: '100%'
        }
      },
      {
        _id: id40,
        name: 'Lead 40 Meeting Done',
        mobile: '9800000040',
        projectName: 'Project Forty',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        assignedTo: salesA1Id,
        managerId: tlAlphaId,
        lastFollowUpOutcome: 'MEETING_DONE',
        journeyProgress: 40,
        journeyProgressStage: 'Meeting Done'
      },
      // Sales A2 leads (under Manager Alpha, NOT under TL Alpha): 10% Cold, 30% Warm, 50% Warm
      {
        _id: id10,
        name: 'Lead 10 Connected',
        mobile: '9800000010',
        projectName: 'Project Ten',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesA2Id,
        managerId: mgrAlphaId,
        lastFollowUpOutcome: 'CONNECTED',
        journeyProgress: 10,
        journeyProgressStage: 'Connected & Discussed'
      },
      {
        _id: id30,
        name: 'Lead 30 Meeting Planned',
        mobile: '9800000030',
        projectName: 'Project Thirty',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        assignedTo: salesA2Id,
        managerId: mgrAlphaId,
        lastFollowUpOutcome: 'MEETING_SCHEDULED',
        journeyProgress: 30,
        journeyProgressStage: 'Meeting Planned'
      },
      {
        _id: id50,
        name: 'Lead 50 Site Visit Planned (legacy 40% upgraded)',
        mobile: '9800000050',
        projectName: 'Project Fifty',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'SITE_VISIT_PLAN',
        assignedTo: salesA2Id,
        managerId: mgrAlphaId,
        lastFollowUpOutcome: 'SITE_VISIT_PLANNED',
        journeyProgress: 40,
        journeyProgressStage: 'Site Visit Planned'
      },
      // Sales B1 leads (other Manager Beta team): 60% Hot, 80% Hot, 100% Deal Done (Completed Deal)
      {
        _id: id60,
        name: 'Lead 60 Site Visit Done',
        mobile: '9800000060',
        projectName: 'Project Sixty',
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
        _id: id80,
        name: 'Lead 80 Negotiation',
        mobile: '9800000080',
        projectName: 'Project Eighty',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: salesB1Id,
        managerId: mgrBetaId,
        lastFollowUpOutcome: 'NEGOTIATION',
        journeyProgress: 80,
        journeyProgressStage: 'Negotiation'
      },
      {
        _id: id100,
        name: 'Lead 100 Deal Done',
        mobile: '9800000100',
        projectName: 'Project Hundred',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'DEAL_DONE',
        dealDone: { isConfirmed: true, confirmedAt: new Date('2026-12-03') },
        assignedTo: salesB1Id,
        managerId: mgrBetaId,
        lastFollowUpOutcome: 'DEAL_DONE',
        journeyProgress: 100,
        journeyProgressStage: 'Deal Done'
      },
      // Excluded leads: Switched Off (even with high BANT) + Closed Deal Lost
      {
        _id: idSwitched,
        name: 'Lead Switched Off Only',
        mobile: '9800000098',
        status: 'ACTIVE',
        isActive: true,
        assignedTo: salesA1Id,
        managerId: tlAlphaId,
        lastFollowUpOutcome: 'SWITCHED_OFF',
        qualification: { isQualified: true, priority: 'HOT', calculatedScore: 95, scoreLabel: '100%' }
      },
      {
        _id: idClosed,
        name: 'Closed Deal Lost Excluded',
        mobile: '9800000099',
        status: 'CLOSED',
        isActive: false,
        assignedTo: salesA1Id,
        managerId: tlAlphaId,
        rejection: { closureType: 'DEAL_LOST', reason: 'Pricing issue' },
        journeyProgress: 60
      }
    ];

    const tasks: any[] = [
      { _id: new Types.ObjectId(), enquiryId: id0, status: 'PENDING', followUpDate: new Date('2026-12-08'), followUpTime: '11:00 AM' },
      { _id: new Types.ObjectId(), enquiryId: id20, status: 'PENDING', followUpDate: new Date('2026-12-09'), followUpTime: '02:30 PM' }
    ];

    const activities: any[] = [
      { enquiryId: id0, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', note: 'No Answer on first dial', createdAt: new Date('2026-12-03T10:00:00Z') },
      { enquiryId: id80, type: 'CALL_ATTEMPT', outcome: 'NEGOTIATION', note: 'Quoted final payment plan', createdAt: new Date('2026-12-04T09:00:00Z') }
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

    // 4. Admin sees company-wide matrix: [0, 5, 10, 20, 30, 40, 50, 60, 80] across Hot/Warm/Cold + 1 Completed Deal
    const adminRes = await service.getLeadQualificationOverview(adminActor);
    check(adminRes.success === true && Boolean(adminRes.data), '4. Admin Qualification Overview succeeds');
    const aData = adminRes.data!;
    check(
      JSON.stringify(aData.matrixPercentValues) === JSON.stringify([0, 5, 10, 20, 30, 40, 50, 60, 80]) &&
        JSON.stringify(aData.matrixHotRow?.values) === JSON.stringify([0, 0, 0, 0, 0, 1, 0, 1, 1]) &&
        JSON.stringify(aData.matrixWarmRow?.values) === JSON.stringify([0, 0, 0, 1, 1, 0, 1, 0, 0]) &&
        JSON.stringify(aData.matrixColdRow?.values) === JSON.stringify([1, 1, 1, 0, 0, 0, 0, 0, 0]) &&
        aData.matrixHotCount === 3 &&
        aData.matrixWarmCount === 3 &&
        aData.matrixColdCount === 3 &&
        aData.completedDealsCount === 1 &&
        aData.matrixTotalLeads === 9,
      '5. Exact 9-column Hot [40,60,80], Warm [20,30,50], Cold [0,5,10] counts & separate Completed Deals (1)'
    );

    const p20 = aData.prospects.find((p) => p.enquiryId === id20.toString());
    check(
      p20?.qualificationCategory === 'WARM' &&
        p20?.calculatedScore === 100 &&
        p20?.budgetStatus === 'VERIFIED_BUDGET' &&
        !aData.prospects.some((p) => p.enquiryId === idSwitched.toString()) &&
        !aData.prospects.some((p) => p.enquiryId === id100.toString()),
      '6. BANT preserved read-only without overriding WARM (20%) classification; Switched Off & Deal Done excluded from active rows'
    );

    // 7. Clicking Cold 0% returns NO_ANSWER lead
    const coldZeroRes = await service.getLeadQualificationOverview(adminActor, {
      category: 'COLD',
      matrixProgress: 0
    });
    check(
      coldZeroRes.success === true &&
        coldZeroRes.data!.prospects.length === 1 &&
        coldZeroRes.data!.prospects[0].enquiryId === id0.toString(),
      '7. Clicking Cold 0% cell returns NO_ANSWER lead cleanly'
    );

    // 8. Clicking Total Completed Deals returns Deal Done (100%) only
    const completedRes = await service.getLeadQualificationOverview(adminActor, {
      category: 'COMPLETED'
    });
    check(
      completedRes.success === true &&
        completedRes.data!.prospects.length === 1 &&
        completedRes.data!.prospects[0].enquiryId === id100.toString() &&
        completedRes.data!.prospects[0].journeyProgress === 100,
      '8. Clicking Total Completed Deals returns Deal Done (100%) lead separately'
    );

    // 9. Manager Alpha sees strictly team hierarchy (TL Alpha + Sales A1 + Sales A2 = 7 leads; zero Sales B1)
    const mgrRes = await service.getLeadQualificationOverview(mgrAlphaActor);
    check(
      mgrRes.success === true &&
        mgrRes.data!.matrixTotalLeads === 7 &&
        mgrRes.data!.matrixHotCount === 1 &&
        mgrRes.data!.matrixWarmCount === 3 &&
        mgrRes.data!.matrixColdCount === 3 &&
        mgrRes.data!.completedDealsCount === 0 &&
        !mgrRes.data!.prospects.some((p) => p.enquiryId === id60.toString() || p.enquiryId === id100.toString()),
      '9. Manager sees authorized team hierarchy (7 active qualified) and zero cross-team leads'
    );

    // 10. Team Leader Alpha sees strictly Sales A1 (4 leads) and excludes peer Sales A2
    const tlRes = await service.getLeadQualificationOverview(tlAlphaActor);
    check(
      tlRes.success === true &&
        tlRes.data!.matrixTotalLeads === 4 &&
        tlRes.data!.prospects.every((p) => p.assignedAgentId === salesA1Id.toString()),
      '10. Team Leader sees strictly reporting agents leads (4) and excludes sibling Sales A2'
    );

    // 11. Sales A1 sees strictly own 4 leads with identical progress across Sales/TL/Manager/Admin
    const salesRes = await service.getLeadQualificationOverview(salesA1Actor);
    const salesP0 = salesRes.data?.prospects.find((p) => p.enquiryId === id0.toString());
    check(
      salesRes.success === true &&
        salesRes.data!.matrixTotalLeads === 4 &&
        salesRes.data!.prospects.every((p) => p.assignedAgentId === salesA1Id.toString()) &&
        salesP0?.journeyProgress === 0 &&
        salesP0?.qualificationCategory === 'COLD',
      '11. Sales Agent sees strictly own 4 leads including Cold 0%'
    );

    console.log(`\nLead Qualification Matrix Tests Passed: ${passed} Passed, 0 Failed`);
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    (Enquiry as any).find = origEnquiryFind;
    (FollowUpTask as any).find = origTaskFind;
    (EnquiryActivity as any).find = origActivityFind;
    (User as any).find = origUserFind;
  }
}

runTests().catch((err) => {
  console.error('Lead Qualification Matrix test failed:', err);
  process.exit(1);
});
