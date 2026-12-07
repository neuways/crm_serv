import mongoose, { Types } from 'mongoose';
import { Request, Response } from 'express';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { User } from '../models/user.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { EnquiryController } from '../controllers/enquiry.controller.js';
import { AuthUser } from '../types/auth.types.js';
import { AgentWorkloadCategory } from '../types/enquiry.types.js';

let passed = 0;
function check(cond: boolean, label: string) {
  if (!cond) throw new Error(`Assertion failed: ${label}`);
  passed++;
  console.log(`[PASS] ${label}`);
}

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Sales Team Performance KPIs, Counts & Agent Actions Tests');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquiryAggregate = (Enquiry as any).aggregate;
  const origEnquiryCountDocuments = (Enquiry as any).countDocuments;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskAggregate = (FollowUpTask as any).aggregate;
  const origTaskUpdateMany = (FollowUpTask as any).updateMany;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origPropertyMappingFind = (PropertyMapping as any).find;

  try {
    (mongoose.connection as any).readyState = 1;

    const mgrAlphaId = new Types.ObjectId();
    const mgrBetaId = new Types.ObjectId();
    const rahulId = new Types.ObjectId();
    const priyaId = new Types.ObjectId();
    const otherAgentId = new Types.ObjectId();

    const mgrAlphaActor: AuthUser = {
      id: mgrAlphaId.toString(),
      name: 'Manager Alpha',
      email: 'alpha@crm.local',
      role: 'MANAGER'
    };
    const priyaActor: AuthUser = {
      id: priyaId.toString(),
      name: 'Priya Verma',
      email: 'priya@crm.local',
      role: 'SALES'
    };

    const makeUserDoc = (data: any) => {
      const doc: any = {
        ...data,
        save: async function () {
          return this;
        }
      };
      return doc;
    };

    const mgrAlphaUser = makeUserDoc({
      _id: mgrAlphaId,
      name: 'Manager Alpha',
      email: 'alpha@crm.local',
      role: 'MANAGER',
      isActive: true
    });
    const rahulUser = makeUserDoc({
      _id: rahulId,
      name: 'Rahul Sharma',
      email: 'rahul@crm.local',
      role: 'SALES',
      managerId: mgrAlphaId,
      isActive: true,
      isTeamActive: true
    });
    const priyaUser = makeUserDoc({
      _id: priyaId,
      name: 'Priya Verma',
      email: 'priya@crm.local',
      role: 'SALES',
      managerId: mgrAlphaId,
      isActive: true,
      isTeamActive: true
    });
    const otherAgentUser = makeUserDoc({
      _id: otherAgentId,
      name: 'Vikram BetaTeam',
      email: 'vikram@crm.local',
      role: 'SALES',
      managerId: mgrBetaId,
      isActive: true,
      isTeamActive: true
    });

    const usersList = [mgrAlphaUser, rahulUser, priyaUser, otherAgentUser];
    const referenceNow = new Date('2026-12-05T08:00:00.000Z');

    const makeEnquiryDoc = (data: any) => {
      const doc: any = {
        ...data,
        save: async function () {
          return this;
        }
      };
      return doc;
    };

    const rahulFollowUpId = new Types.ObjectId();
    const rahulMeetingId = new Types.ObjectId();
    const rahulSiteVisitId = new Types.ObjectId();
    const rahulDealId = new Types.ObjectId();
    const rahulRejectedId = new Types.ObjectId();
    const rahulDealLostId = new Types.ObjectId();
    const priyaActiveId = new Types.ObjectId();
    const otherTeamLeadId = new Types.ObjectId();

    const enquiriesList: any[] = [
      makeEnquiryDoc({
        _id: rahulFollowUpId,
        name: 'Lead Follow-up 1',
        mobile: '9800000001',
        projectName: 'Skyline',
        assignedTo: rahulId,
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        updatedAt: new Date('2026-12-05T06:00:00.000Z')
      }),
      makeEnquiryDoc({
        _id: rahulMeetingId,
        name: 'Lead Meeting 1',
        mobile: '9800000002',
        projectName: 'Skyline',
        assignedTo: rahulId,
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'MEETING_PLAN',
        lastFollowUpOutcome: 'MEETING_SCHEDULED',
        updatedAt: new Date('2026-12-05T05:00:00.000Z')
      }),
      makeEnquiryDoc({
        _id: rahulSiteVisitId,
        name: 'Lead Site Visit 1',
        mobile: '9800000003',
        projectName: 'Oceanic',
        assignedTo: rahulId,
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'SITE_VISIT_PLAN',
        lastFollowUpOutcome: 'SITE_VISIT_PLANNED',
        updatedAt: new Date('2026-12-05T04:00:00.000Z')
      }),
      makeEnquiryDoc({
        _id: rahulDealId,
        name: 'Won Deal Esha',
        mobile: '9800000004',
        projectName: 'Skyline',
        assignedTo: rahulId,
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'DEAL_DONE',
        lastFollowUpOutcome: 'DEAL_DONE',
        dealDone: {
          project: 'Skyline',
          propertyType: '3BHK',
          price: 9000000,
          isConfirmed: true,
          confirmedAt: new Date('2026-12-04T10:00:00.000Z')
        },
        updatedAt: new Date('2026-12-04T10:00:00.000Z')
      }),
      makeEnquiryDoc({
        _id: rahulRejectedId,
        name: 'Rejected Lead R1',
        mobile: '9800000005',
        projectName: 'Oceanic',
        assignedTo: rahulId,
        managerId: mgrAlphaId,
        status: 'CLOSED',
        isActive: false,
        currentStage: 'FOLLOW_UP',
        rejection: {
          closureType: 'REJECTED',
          reason: 'Budget too high',
          previousStage: 'FOLLOW_UP',
          rejectedAt: new Date('2026-12-03T10:00:00.000Z')
        },
        updatedAt: new Date('2026-12-03T10:00:00.000Z')
      }),
      makeEnquiryDoc({
        _id: rahulDealLostId,
        name: 'Deal Lost Lead L1',
        mobile: '9800000006',
        projectName: 'Skyline',
        assignedTo: rahulId,
        managerId: mgrAlphaId,
        status: 'CLOSED',
        isActive: false,
        currentStage: 'MEETING_PLAN',
        rejection: {
          closureType: 'DEAL_LOST',
          reason: 'Chose another property/competitor',
          previousStage: 'MEETING_PLAN',
          rejectedAt: new Date('2026-12-02T10:00:00.000Z')
        },
        updatedAt: new Date('2026-12-02T10:00:00.000Z')
      }),
      makeEnquiryDoc({
        _id: priyaActiveId,
        name: 'Priya Active Lead',
        mobile: '9800000007',
        projectName: 'Green Park',
        assignedTo: priyaId,
        managerId: mgrAlphaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'DETAILS_SHARED',
        updatedAt: new Date('2026-12-05T07:00:00.000Z')
      }),
      makeEnquiryDoc({
        _id: otherTeamLeadId,
        name: 'BetaTeam Confidential Lead',
        mobile: '9800000099',
        projectName: 'Secret Tower',
        assignedTo: otherAgentId,
        managerId: mgrBetaId,
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        updatedAt: new Date('2026-12-05T07:00:00.000Z')
      })
    ];

    const tasksList: any[] = [
      {
        _id: new Types.ObjectId(),
        enquiryId: rahulFollowUpId,
        assignedTo: rahulId,
        purpose: 'CALL',
        followUpDate: new Date('2026-12-05T00:00:00.000Z'),
        followUpTime: '11:00 AM',
        status: 'PENDING',
        updatedAt: new Date('2026-12-05T04:00:00.000Z')
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: priyaActiveId,
        assignedTo: priyaId,
        purpose: 'WHATSAPP',
        followUpDate: new Date('2026-12-05T00:00:00.000Z'),
        followUpTime: '12:00 PM',
        status: 'PENDING',
        updatedAt: new Date('2026-12-05T05:00:00.000Z')
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: otherTeamLeadId,
        assignedTo: otherAgentId,
        purpose: 'CALL',
        followUpDate: new Date('2026-12-05T00:00:00.000Z'),
        followUpTime: '10:00 AM',
        status: 'PENDING',
        updatedAt: new Date('2026-12-05T05:00:00.000Z')
      }
    ];

    const activityLogs: any[] = [];
    const propMappings: any[] = [
      {
        _id: new Types.ObjectId(),
        propertyName: 'Skyline',
        agentIds: [rahulId, priyaId],
        lastAssignedAgentId: rahulId,
        save: async function () {
          return this;
        }
      }
    ];

    const makeThenable = (rows: any[]) => {
      const chain: any = Promise.resolve(rows);
      chain.select = () => chain;
      chain.sort = () => chain;
      chain.lean = async () => rows;
      return chain;
    };

    (User as any).find = (filter: any) => {
      const rows = usersList.filter((u) => {
        if (filter?.role && u.role !== filter.role) return false;
        if (filter?.isActive !== undefined && u.isActive !== filter.isActive) return false;
        if (filter?.isTeamActive?.$ne !== undefined && u.isTeamActive === filter.isTeamActive.$ne) return false;
        if (filter?.managerId && String(u.managerId) !== String(filter.managerId)) return false;
        if (filter?._id?.$in && !filter._id.$in.some((id: any) => String(id) === String(u._id))) return false;
        return true;
      });
      return makeThenable(rows);
    };

    (User as any).findById = (id: string) => {
      const found = usersList.find((u) => String(u._id) === String(id)) || null;
      const chain: any = Promise.resolve(found);
      chain.select = () => chain;
      chain.lean = async () => found;
      return chain;
    };

    (Enquiry as any).find = async () => enquiriesList;
    (Enquiry as any).findById = (id: string) => {
      const found = enquiriesList.find((e) => String(e._id) === String(id)) || null;
      const chain: any = Promise.resolve(found);
      chain.populate = () => chain;
      return chain;
    };
    (Enquiry as any).countDocuments = async () => 0;
    (Enquiry as any).aggregate = async (pipeline: any[]) => {
      const matchIds = (pipeline?.[0]?.$match?.assignedTo?.$in || []).map((id: any) => String(id));
      return matchIds.map((aid: string) => {
        const owned = enquiriesList.filter((e) => String(e.assignedTo) === aid);
        return {
          _id: new Types.ObjectId(aid),
          activeLeadsCount: owned.filter((e) => e.status === 'ACTIVE' && !e.dealDone?.isConfirmed && e.currentStage !== 'DEAL_DONE').length,
          followUpCount: owned.filter((e) => e.status === 'ACTIVE' && e.currentStage === 'FOLLOW_UP').length,
          meetingCount: owned.filter((e) => e.status === 'ACTIVE' && e.currentStage === 'MEETING_PLAN').length,
          siteVisitCount: owned.filter((e) => e.status === 'ACTIVE' && e.currentStage === 'SITE_VISIT_PLAN').length,
          completedDealsCount: owned.filter((e) => e.currentStage === 'DEAL_DONE' && e.dealDone?.isConfirmed && e.status !== 'CLOSED').length,
          rejectedCount: owned.filter((e) => e.status === 'CLOSED' && e.rejection?.closureType === 'REJECTED').length,
          dealLostCount: owned.filter((e) => e.status === 'CLOSED' && e.rejection?.closureType === 'DEAL_LOST').length,
          legacyClosedCount: 0
        };
      });
    };

    (FollowUpTask as any).find = async (filter: any) => {
      return tasksList.filter((t) => {
        if (filter?.enquiryId?.$in) {
          const idSet = new Set(filter.enquiryId.$in.map((id: any) => String(id)));
          if (!idSet.has(String(t.enquiryId))) return false;
        }
        return true;
      });
    };
    (FollowUpTask as any).aggregate = async () => [
      { _id: rahulId, pendingFollowUpsCount: 1, futureFollowUpsCount: 0 },
      { _id: priyaId, pendingFollowUpsCount: 1, futureFollowUpsCount: 0 }
    ];
    (FollowUpTask as any).updateMany = async (filter: any, update: any) => {
      (FollowUpTask as any)._isMocked = true;
      const eqIds = new Set((filter?.enquiryId?.$in || []).map((id: any) => String(id)));
      let count = 0;
      for (const t of tasksList) {
        if (eqIds.has(String(t.enquiryId)) && String(t.assignedTo) === String(filter.assignedTo)) {
          t.assignedTo = update.$set.assignedTo;
          count++;
        }
      }
      return { modifiedCount: count };
    };
    (FollowUpTask as any)._isMocked = true;

    (EnquiryActivity as any).find = async () => [];
    EnquiryActivity.prototype.save = async function () {
      activityLogs.push(this);
      return this;
    };

    (PropertyMapping as any).find = async () => propMappings;
    (PropertyMapping as any)._isMocked = true;

    const service = new EnquiryService();

    // 1. Test Team-Wide KPI Card Rollups vs getTeamPerformance sums
    const teamPerfRes = await service.getTeamPerformance(mgrAlphaActor, { referenceNow });
    check(teamPerfRes.success && teamPerfRes.team!.length === 2, '1. getTeamPerformance returns Rahul + Priya');

    const totalActiveSum = teamPerfRes.team!.reduce((s, a) => s + a.activeLeadsCount, 0);
    const totalPendingSum = teamPerfRes.team!.reduce((s, a) => s + a.pendingFollowUpsCount, 0);
    const totalDealsSum = teamPerfRes.team!.reduce((s, a) => s + a.completedDealsCount, 0);

    const kpiPipelineRes = await service.getTeamWorkloadRecords(mgrAlphaActor, {
      category: 'ACTIVE_LEADS',
      referenceNow,
      limit: 50
    });
    check(
      kpiPipelineRes.success &&
        kpiPipelineRes.data!.unfilteredTotal === totalActiveSum &&
        totalActiveSum === 4 &&
        kpiPipelineRes.data!.items.every((i) => i.assignedAgentId !== otherAgentId.toString()),
      '2a. Team KPI Pipeline Portfolio matches totalActiveSum (4) & excludes other team'
    );

    const kpiBacklogRes = await service.getTeamWorkloadRecords(mgrAlphaActor, {
      category: 'PENDING_TASKS',
      referenceNow,
      limit: 50
    });
    check(
      kpiBacklogRes.success && kpiBacklogRes.data!.unfilteredTotal === totalPendingSum && totalPendingSum === 2,
      '2b. Team KPI Team Backlog matches totalPendingSum (2)'
    );

    const kpiWinsRes = await service.getTeamWorkloadRecords(mgrAlphaActor, {
      category: 'COMPLETED_DEALS',
      referenceNow,
      limit: 50
    });
    check(
      kpiWinsRes.success && kpiWinsRes.data!.unfilteredTotal === totalDealsSum && totalDealsSum === 1,
      '2c. Team KPI Team Wins matches totalDealsSum (1)'
    );

    // Team KPI cross-agent RBAC isolation
    const forbiddenTeamFilter = await service.getTeamWorkloadRecords(mgrAlphaActor, {
      category: 'ACTIVE_LEADS',
      agentId: otherAgentId.toString(),
      referenceNow
    });
    check(
      !forbiddenTeamFilter.success && forbiddenTeamFilter.statusCode === 403,
      '2d. Team KPI query returns 403 when trying to filter by cross-team agent'
    );

    // 2. Test new Stage Workload & Rejected/Lost drilldown categories for Rahul
    const stageChecks: Array<[AgentWorkloadCategory, number, string]> = [
      ['FOLLOW_UP_STAGE', 1, '3a. FOLLOW_UP_STAGE returns 1 Rahul follow-up lead'],
      ['MEETING_STAGE', 1, '3b. MEETING_STAGE returns 1 Rahul meeting lead'],
      ['SITE_VISIT_STAGE', 1, '3c. SITE_VISIT_STAGE returns 1 Rahul site visit lead'],
      ['REJECTED_LOST', 2, '3d. REJECTED_LOST returns combined 1 Rejected + 1 Deal Lost = 2 leads']
    ];
    for (const [cat, expectedTotal, label] of stageChecks) {
      const r = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
        category: cat,
        referenceNow
      });
      check(
        r.success &&
          Boolean(r.data) &&
          r.data!.unfilteredTotal === expectedTotal &&
          r.data!.items.every((i) => i.assignedAgentId === rahulId.toString()),
        label
      );
    }

    const lostOnlyRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'REJECTED_LOST',
      closureType: 'DEAL_LOST',
      referenceNow
    });
    check(
      lostOnlyRes.success &&
        lostOnlyRes.data!.pagination.total === 1 &&
        lostOnlyRes.data!.items[0].closureType === 'DEAL_LOST',
      '3e. closureType=DEAL_LOST filter isolates Deal Lost lead'
    );

    // Zero count on Priya's Rejected / Lost & Stage Workload returns empty state cleanly
    const priyaEmptyLost = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, priyaId.toString(), {
      category: 'REJECTED_LOST',
      referenceNow
    });
    check(
      priyaEmptyLost.success && priyaEmptyLost.data!.unfilteredTotal === 0 && priyaEmptyLost.data!.items.length === 0,
      '3f. Zero count for Priya REJECTED_LOST returns valid empty state'
    );

    // 3. Test RemoveTeamAgent RBAC + Atomic Transfer + History Preservation
    const crossRemove = await service.removeTeamMember(mgrAlphaActor, otherAgentId.toString(), {
      reassignToAgentId: priyaId.toString()
    });
    check(!crossRemove.success && crossRemove.statusCode === 403, '4a. Manager cannot remove agent from another team (403)');

    const salesRemove = await service.removeTeamMember(priyaActor, rahulId.toString(), {});
    check(!salesRemove.success && salesRemove.statusCode === 403, '4b. Sales agent cannot remove team members (403)');

    const badTargetRemove = await service.removeTeamMember(mgrAlphaActor, rahulId.toString(), {
      reassignToAgentId: otherAgentId.toString()
    });
    check(
      !badTargetRemove.success && badTargetRemove.statusCode === 403 && rahulUser.isTeamActive === true,
      '4c. Remove rejects cross-team target assignee with 403 before mutating Rahul'
    );

    const removeToPriyaRes = await service.removeTeamMember(mgrAlphaActor, rahulId.toString(), {
      reassignToAgentId: priyaId.toString(),
      reason: 'Territory shift'
    });
    check(
      removeToPriyaRes.success &&
        removeToPriyaRes.data!.reassignedLeadsCount === 3 &&
        rahulUser.isActive === true &&
        rahulUser.isTeamActive === false &&
        rahulUser.managerId === null,
      '5a. Removing Rahul transfers all 3 active pipeline leads to Priya, detaches managerId & keeps employee account active'
    );
    check(
      String(enquiriesList.find((e) => e._id === rahulDealId).assignedTo) === rahulId.toString() &&
        String(enquiriesList.find((e) => e._id === rahulRejectedId).assignedTo) === rahulId.toString(),
      '5b. Completed deals & historical closed leads keep attribution and history untouched'
    );
    check(
      activityLogs.filter((a) => a.type === 'ASSIGNMENT_CHANGED').length === 3 &&
        String(tasksList[0].assignedTo) === priyaId.toString(),
      '5c. Active FollowUpTasks transferred and ASSIGNMENT_CHANGED audit records logged for all 3 leads'
    );
    check(
      !propMappings[0].agentIds.some((id: any) => String(id) === rahulId.toString()) &&
        propMappings[0].lastAssignedAgentId === null,
      '5d. Removed agent cleaned out of PropertyMapping round-robin pool cleanly'
    );

    // Remove last remaining agent (Priya -> Manager pool fallback)
    const removePriyaFallback = await service.removeTeamMember(mgrAlphaActor, priyaId.toString(), {
      reassignToAgentId: 'MANAGER_POOL',
      reason: 'Last teammate fallback'
    });
    check(
      removePriyaFallback.success &&
        removePriyaFallback.data!.reassignedTarget.mode === 'MANAGER_POOL' &&
        removePriyaFallback.data!.reassignedLeadsCount === 4 &&
        String(enquiriesList.find((e) => e._id === priyaActiveId).assignedTo) === mgrAlphaId.toString() &&
        priyaUser.isTeamActive === false &&
        priyaUser.isActive === true,
      '6. Removing last agent safely transfers 4 active leads + tasks to Manager pool fallback'
    );

    // 4. Controller Endpoint Checks
    const controller = new EnquiryController();
    (controller as any).service = service;
    let statusCaptured = 0;
    let bodyCaptured: any = null;
    const makeRes = () =>
      ({
        status(code: number) {
          statusCaptured = code;
          return {
            json(payload: any) {
              bodyCaptured = payload;
            }
          };
        }
      }) as unknown as Response;

    await controller.getTeamWorkloadRecords(
      { user: mgrAlphaActor, query: { category: 'ACTIVE_LEADS' } } as unknown as Request,
      makeRes()
    );
    check(statusCaptured === 200 && bodyCaptured?.success === true, '7a. Controller getTeamWorkloadRecords returns 200');

    await controller.removeTeamMember(
      { params: { agentId: rahulId.toString() }, body: {} } as unknown as Request,
      makeRes()
    );
    check(statusCaptured === 401 && !bodyCaptured?.success, '7b. Controller removeTeamMember enforces 401 when unauthenticated');

    console.log(`\nALL ${passed} SALES TEAM PERFORMANCE TESTS PASSED.`);
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findById = origEnquiryFindById;
    (Enquiry as any).aggregate = origEnquiryAggregate;
    (Enquiry as any).countDocuments = origEnquiryCountDocuments;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).aggregate = origTaskAggregate;
    (FollowUpTask as any).updateMany = origTaskUpdateMany;
    delete (FollowUpTask as any)._isMocked;
    (EnquiryActivity as any).find = origActivityFind;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (PropertyMapping as any).find = origPropertyMappingFind;
    delete (PropertyMapping as any)._isMocked;
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
