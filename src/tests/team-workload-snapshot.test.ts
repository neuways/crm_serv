import mongoose, { Types } from 'mongoose';
import { Request, Response } from 'express';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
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
  console.log('Neuways CRM - Sales Team Workload Snapshot & Drilldown Tests');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryAggregate = (Enquiry as any).aggregate;
  const origEnquiryCountDocuments = (Enquiry as any).countDocuments;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskAggregate = (FollowUpTask as any).aggregate;
  const origTaskCountDocuments = (FollowUpTask as any).countDocuments;
  const origActivityFind = (EnquiryActivity as any).find;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;

  try {
    (mongoose.connection as any).readyState = 1;

    const adminId = new Types.ObjectId();
    const mgrAlphaId = new Types.ObjectId();
    const mgrBetaId = new Types.ObjectId();
    const rahulId = new Types.ObjectId();
    const priyaId = new Types.ObjectId();
    const otherAgentId = new Types.ObjectId();

    const adminActor: AuthUser = {
      id: adminId.toString(),
      name: 'Org Admin',
      email: 'admin@crm.local',
      role: 'ADMIN'
    };
    const mgrAlphaActor: AuthUser = {
      id: mgrAlphaId.toString(),
      name: 'Manager Alpha',
      email: 'mgr.alpha@crm.local',
      role: 'MANAGER'
    };
    const rahulActor: AuthUser = {
      id: rahulId.toString(),
      name: 'Rahul Sharma',
      email: 'rahul@crm.local',
      role: 'SALES'
    };
    const priyaActor: AuthUser = {
      id: priyaId.toString(),
      name: 'Priya Verma',
      email: 'priya@crm.local',
      role: 'SALES'
    };

    const rahulUser = {
      _id: rahulId,
      name: 'Rahul Sharma',
      email: 'rahul@crm.local',
      role: 'SALES',
      managerId: mgrAlphaId,
      isActive: true,
      isTeamActive: true
    };
    const priyaUser = {
      _id: priyaId,
      name: 'Priya Verma',
      email: 'priya@crm.local',
      role: 'SALES',
      managerId: mgrAlphaId,
      isActive: true,
      isTeamActive: true
    };
    const otherAgentUser = {
      _id: otherAgentId,
      name: 'Vikram OtherTeam',
      email: 'vikram@crm.local',
      role: 'SALES',
      managerId: mgrBetaId,
      isActive: true,
      isTeamActive: true
    };

    const allSalesUsers = [rahulUser, priyaUser, otherAgentUser];

    // Fixed reference timestamp: 2026-12-05 13:30:00 IST (UTC+05:30)
    const referenceNow = new Date('2026-12-05T08:00:00.000Z');

    // Enquiries fixture
    const enqActive1Id = new Types.ObjectId();
    const enqActive2Id = new Types.ObjectId();
    const enqActive3Id = new Types.ObjectId();
    const enqActive4DncId = new Types.ObjectId();
    const enqDealTodayId = new Types.ObjectId();
    const enqDealOldId = new Types.ObjectId();
    const enqClosedTodayId = new Types.ObjectId();
    const enqOtherAgentId = new Types.ObjectId();

    const enquiriesFixture: any[] = [
      {
        _id: enqActive1Id,
        name: 'Aarav Mehta',
        mobile: '9876543210',
        projectName: 'Skyline Heights',
        assignedTo: rahulId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: false,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'MEETING_SCHEDULED',
        journeyProgress: 30,
        journeyProgressStage: 'Meeting Planned',
        remark: 'Discussed 3BHK pricing',
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-05T06:00:00.000Z')
      },
      {
        _id: enqActive2Id,
        name: 'Bhavna Joshi',
        mobile: '9876543211',
        projectName: 'Green Valley',
        assignedTo: rahulId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: false,
        currentStage: 'MEETING_PLAN',
        lastFollowUpOutcome: 'DETAILS_SHARED',
        journeyProgress: 20,
        journeyProgressStage: 'Details Shared',
        remark: 'Untracked meeting milestone today',
        meetingPlan: {
          meetingDate: '2026-12-05',
          meetingTime: '04:00 PM',
          projectDetails: 'Green Valley',
          remarks: 'Office meeting at 4 PM',
          isCompleted: false,
          isCancelled: false,
          status: 'SCHEDULED'
        },
        createdAt: new Date('2026-12-02T10:00:00.000Z'),
        updatedAt: new Date('2026-12-04T12:00:00.000Z')
      },
      {
        _id: enqActive3Id,
        name: 'Chirag Patel',
        mobile: '9876543212',
        projectName: 'Ocean View',
        assignedTo: rahulId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: false,
        currentStage: 'SITE_VISIT_PLAN',
        lastFollowUpOutcome: 'SITE_VISIT_PLANNED',
        journeyProgress: 40,
        journeyProgressStage: 'Site Visit Planned',
        remark: 'Early AM IST activity',
        createdAt: new Date('2026-12-03T10:00:00.000Z'),
        updatedAt: new Date('2026-12-04T19:00:00.000Z')
      },
      {
        _id: enqActive4DncId,
        name: 'Deepak DNC Lead',
        mobile: '9876543213',
        projectName: 'Skyline Heights',
        assignedTo: rahulId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: true,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        remark: 'DNC enabled',
        createdAt: new Date('2026-12-01T09:00:00.000Z'),
        updatedAt: new Date('2026-12-05T05:00:00.000Z')
      },
      {
        _id: enqDealTodayId,
        name: 'Esha Kapoor',
        mobile: '9876543214',
        projectName: 'Skyline Heights',
        assignedTo: rahulId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: false,
        currentStage: 'DEAL_DONE',
        lastFollowUpOutcome: 'DEAL_DONE',
        journeyProgress: 100,
        journeyProgressStage: 'Deal Done',
        dealDone: {
          project: 'Skyline Heights',
          propertyType: '3BHK Apartment',
          price: 8500000,
          size: '1850 sq.ft',
          remarks: 'Booking amount cleared',
          isConfirmed: true,
          confirmedAt: new Date('2026-12-05T06:00:00.000Z')
        },
        createdAt: new Date('2026-11-25T10:00:00.000Z'),
        updatedAt: new Date('2026-12-05T06:00:00.000Z')
      },
      {
        _id: enqDealOldId,
        name: 'Farhan Khan',
        mobile: '9876543215',
        projectName: 'Green Valley',
        assignedTo: rahulId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: false,
        currentStage: 'DEAL_DONE',
        lastFollowUpOutcome: 'DEAL_DONE',
        journeyProgress: 100,
        journeyProgressStage: 'Deal Done',
        dealDone: {
          project: 'Green Valley',
          propertyType: 'Villa',
          price: 12000000,
          size: '2400 sq.ft',
          remarks: 'Old deal',
          isConfirmed: true,
          confirmedAt: new Date('2026-12-01T10:00:00.000Z')
        },
        createdAt: new Date('2026-11-15T10:00:00.000Z'),
        updatedAt: new Date('2026-12-01T10:00:00.000Z')
      },
      {
        _id: enqClosedTodayId,
        name: 'Gaurav Closed',
        mobile: '9876543216',
        projectName: 'Skyline Heights',
        assignedTo: rahulId,
        status: 'CLOSED',
        isActive: false,
        isDoNotContact: false,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'NOT_INTERESTED',
        rejection: {
          closureType: 'REJECTED',
          reason: 'Budget too high'
        },
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-05T04:00:00.000Z')
      },
      {
        _id: enqOtherAgentId,
        name: 'Harsh OtherTeam',
        mobile: '9876543299',
        projectName: 'Metro Plaza',
        assignedTo: otherAgentId,
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: false,
        currentStage: 'FOLLOW_UP',
        lastFollowUpOutcome: 'CONNECTED',
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-05T07:00:00.000Z')
      }
    ];

    // Activities fixture
    const activitiesFixture: any[] = [
      // Duplicate qualifying interactions on same enquiry today -> deduplicated to latest
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive1Id,
        type: 'CALL_ATTEMPT',
        outcome: 'CONNECTED',
        note: 'Morning call connected',
        createdAt: new Date('2026-12-05T04:30:00.000Z') // 10:00 AM IST
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive1Id,
        type: 'MEETING_PLANNED',
        outcome: 'MEETING_SCHEDULED',
        note: 'Booked showroom meeting',
        createdAt: new Date('2026-12-05T06:00:00.000Z') // 11:30 AM IST (latest)
      },
      // Yesterday activity in IST (Dec 4 20:30 IST) -> NOT Today's Lead
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive2Id,
        type: 'CALL_ATTEMPT',
        outcome: 'DETAILS_SHARED',
        note: 'Shared brochure yesterday',
        createdAt: new Date('2026-12-04T15:00:00.000Z')
      },
      // Early morning IST activity (Dec 4 19:00 UTC === Dec 5 00:30 IST) -> YES Today's Lead
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive3Id,
        type: 'SITE_VISIT_PLANNED',
        outcome: 'SITE_VISIT_PLANNED',
        note: 'Planned midnight IST visit',
        createdAt: new Date('2026-12-04T19:00:00.000Z')
      },
      // DNC lead activity today -> must NOT be counted in Today's Leads
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive4DncId,
        type: 'CALL_ATTEMPT',
        outcome: 'CONNECTED',
        note: 'DNC call',
        createdAt: new Date('2026-12-05T05:00:00.000Z')
      },
      // Closed lead activity today -> must NOT be counted in Today's Leads
      {
        _id: new Types.ObjectId(),
        enquiryId: enqClosedTodayId,
        type: 'CALL_ATTEMPT',
        outcome: 'CONNECTED',
        note: 'Pre-rejection call',
        createdAt: new Date('2026-12-05T03:00:00.000Z')
      },
      // Old Deal activity was days ago -> NOT today
      {
        _id: new Types.ObjectId(),
        enquiryId: enqDealOldId,
        type: 'DEAL_COMPLETED',
        outcome: 'DEAL_DONE',
        note: 'Closed last week',
        createdAt: new Date('2026-12-01T10:00:00.000Z')
      },
      // Other agent activity -> strictly isolated to otherAgentId
      {
        _id: new Types.ObjectId(),
        enquiryId: enqOtherAgentId,
        type: 'CALL_ATTEMPT',
        outcome: 'CONNECTED',
        note: 'Other team call',
        createdAt: new Date('2026-12-05T07:00:00.000Z')
      }
    ];

    // Follow-up tasks fixture
    const tasksFixture: any[] = [
      // Duplicate pending callbacks on enqActive1 -> deduplicates to newest sortRank (1 pending task)
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive1Id,
        assignedTo: rahulId,
        purpose: 'CALL',
        followUpDate: new Date('2026-12-05T00:00:00.000Z'),
        followUpTime: '11:00 AM',
        status: 'PENDING',
        notes: 'Older pending callback',
        updatedAt: new Date('2026-12-05T03:00:00.000Z')
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive1Id,
        assignedTo: rahulId,
        purpose: 'WHATSAPP',
        followUpDate: new Date('2026-12-04T00:00:00.000Z'),
        followUpTime: '05:00 PM',
        status: 'IN_PROGRESS',
        notes: 'Latest pending callback',
        updatedAt: new Date('2026-12-05T07:00:00.000Z')
      },
      // Future callback on enqActive1 -> separate CALLBACK:FUTURE slot (1 future task)
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive1Id,
        assignedTo: rahulId,
        purpose: 'CALL',
        followUpDate: new Date('2026-12-10T00:00:00.000Z'),
        followUpTime: '02:00 PM',
        status: 'PENDING',
        notes: 'Next week check-in',
        updatedAt: new Date('2026-12-05T07:30:00.000Z')
      },
      // Future site visit task on enqActive3 -> (2nd future task)
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive3Id,
        assignedTo: rahulId,
        purpose: 'SITE_VISIT',
        followUpDate: new Date('2026-12-08T00:00:00.000Z'),
        followUpTime: '11:30 AM',
        status: 'PENDING',
        notes: 'Confirmed Sunday site visit',
        updatedAt: new Date('2026-12-05T06:30:00.000Z')
      },
      // Cancelled / closed tasks that must NEVER count
      {
        _id: new Types.ObjectId(),
        enquiryId: enqClosedTodayId,
        assignedTo: rahulId,
        purpose: 'CALL',
        followUpDate: new Date('2026-12-05T00:00:00.000Z'),
        followUpTime: '03:00 PM',
        status: 'PENDING',
        notes: 'Task on closed enquiry'
      },
      {
        _id: new Types.ObjectId(),
        enquiryId: enqActive1Id,
        assignedTo: rahulId,
        purpose: 'CALL',
        followUpDate: new Date('2026-12-05T00:00:00.000Z'),
        followUpTime: '04:00 PM',
        status: 'CANCELLED',
        notes: 'Cancelled callback'
      },
      // Other team agent task
      {
        _id: new Types.ObjectId(),
        enquiryId: enqOtherAgentId,
        assignedTo: otherAgentId,
        purpose: 'CALL',
        followUpDate: new Date('2026-12-05T00:00:00.000Z'),
        followUpTime: '10:00 AM',
        status: 'PENDING',
        notes: 'Other agent task'
      }
    ];

    // Mock User methods
    const makeThenableChain = (rows: any[]) => {
      const chain: any = Promise.resolve(rows);
      chain.select = () => chain;
      chain.sort = () => chain;
      chain.lean = async () => rows;
      return chain;
    };

    (User as any).find = (filter: any) => {
      const filtered = allSalesUsers.filter((u) => {
        if (filter?.role && u.role !== filter.role) return false;
        if (filter?.managerId && String(u.managerId) !== String(filter.managerId)) return false;
        if (filter?._id) {
          if (Array.isArray(filter._id?.$in)) {
            if (!filter._id.$in.some((id: any) => String(id) === String(u._id))) return false;
          } else if (String(u._id) !== String(filter._id)) {
            return false;
          }
        }
        return true;
      });
      return makeThenableChain(filtered);
    };

    (User as any).findById = (id: string) => {
      const found = allSalesUsers.find((u) => String(u._id) === String(id)) || null;
      const chain: any = Promise.resolve(found);
      chain.select = () => chain;
      chain.lean = async () => found;
      return chain;
    };

    // Mock Enquiry.find / EnquiryActivity.find / FollowUpTask.find
    (Enquiry as any).find = async () => enquiriesFixture;
    (EnquiryActivity as any).find = async () => activitiesFixture;
    (FollowUpTask as any).find = async () => tasksFixture;

    // Mock aggregate to match fallback=false / canUseAggregation=true in test mode AND align exact DB aggregation counts!
    (Enquiry as any).aggregate = async (pipeline: any[]) => {
      const matchIds = (pipeline?.[0]?.$match?.assignedTo?.$in || []).map((id: any) => String(id));
      const allowedSet = new Set(matchIds);
      return matchIds.map((aid: string) => {
        const owned = enquiriesFixture.filter((e) => String(e.assignedTo) === aid && allowedSet.has(aid));
        const activeLeadsCount = owned.filter(
          (e) =>
            e.status === 'ACTIVE' &&
            e.dealDone?.isConfirmed !== true &&
            e.currentStage !== 'DEAL_DONE'
        ).length;
        const completedDealsCount = owned.filter(
          (e) =>
            e.currentStage === 'DEAL_DONE' &&
            e.dealDone?.isConfirmed === true &&
            e.status !== 'CLOSED' &&
            !e.rejection?.reason
        ).length;
        return {
          _id: new Types.ObjectId(aid),
          activeLeadsCount,
          followUpCount: owned.filter((e) => e.status === 'ACTIVE' && e.currentStage === 'FOLLOW_UP').length,
          meetingCount: owned.filter((e) => e.status === 'ACTIVE' && e.currentStage === 'MEETING_PLAN').length,
          siteVisitCount: owned.filter((e) => e.status === 'ACTIVE' && e.currentStage === 'SITE_VISIT_PLAN').length,
          completedDealsCount,
          rejectedCount: 0,
          dealLostCount: 0,
          legacyClosedCount: 0
        };
      });
    };

    (FollowUpTask as any).aggregate = async () => [
      {
        _id: rahulId,
        pendingFollowUpsCount: 1,
        futureFollowUpsCount: 2
      }
    ];

    (Enquiry as any).countDocuments = async () => 0;
    (FollowUpTask as any).countDocuments = async () => 0;

    const service = new EnquiryService();

    // 1. Test getTeamPerformance Today's Leads count & isolation
    const teamResult = await service.getTeamPerformance(mgrAlphaActor, { referenceNow });
    check(teamResult.success === true && Array.isArray(teamResult.team), '1. getTeamPerformance succeeds for manager');
    check(teamResult.team!.length === 2, '2. Manager Alpha sees only Rahul and Priya (2 direct reports, excludes Vikram OtherTeam)');

    const rahulPerf = teamResult.team!.find((m) => m.id === rahulId.toString())!;
    const priyaPerf = teamResult.team!.find((m) => m.id === priyaId.toString())!;

    check(rahulPerf.activeLeadsCount === 4, `3a. Rahul activeLeadsCount === 4 (got ${rahulPerf.activeLeadsCount})`);
    check(rahulPerf.todayLeadsCount === 3, `3b. Rahul todayLeadsCount === 3 (deduplicated, IST boundary, excludes DNC & closed; got ${rahulPerf.todayLeadsCount})`);
    check(rahulPerf.pendingFollowUpsCount === 1, `3c. Rahul pendingFollowUpsCount === 1 in agg mock (got ${rahulPerf.pendingFollowUpsCount})`);
    check(rahulPerf.futureFollowUpsCount === 2, `3d. Rahul futureFollowUpsCount === 2 (got ${rahulPerf.futureFollowUpsCount})`);
    check(rahulPerf.completedDealsCount === 2, `3e. Rahul completedDealsCount === 2 (got ${rahulPerf.completedDealsCount})`);

    check(
      priyaPerf.activeLeadsCount === 0 &&
        priyaPerf.todayLeadsCount === 0 &&
        priyaPerf.pendingFollowUpsCount === 0 &&
        priyaPerf.futureFollowUpsCount === 0 &&
        priyaPerf.completedDealsCount === 0,
      '4. Priya shows 0 across all five numerical columns'
    );

    // 2. Test drilldown count-to-list parity & agent isolation across ALL 5 categories for Rahul
    const activeRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'ACTIVE_LEADS',
      referenceNow,
      limit: 50
    });
    check(
      activeRes.success &&
        Boolean(activeRes.data) &&
        activeRes.data!.unfilteredTotal === rahulPerf.activeLeadsCount &&
        activeRes.data!.items.length === 4,
      `5a. ACTIVE_LEADS drilldown matches count (${activeRes.data?.unfilteredTotal})`
    );
    check(
      activeRes.data!.items.every((i) => i.assignedAgentId === rahulId.toString()),
      '5b. ACTIVE_LEADS items belong strictly to Rahul only'
    );

    const todayRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'TODAY_LEADS',
      referenceNow,
      limit: 50
    });
    check(
      todayRes.success &&
        Boolean(todayRes.data) &&
        todayRes.data!.unfilteredTotal === rahulPerf.todayLeadsCount &&
        todayRes.data!.items.length === 3,
      `6a. TODAY_LEADS drilldown matches count (${todayRes.data?.unfilteredTotal})`
    );
    const aaravToday = todayRes.data!.items.find((i) => i.enquiryId === enqActive1Id.toString());
    const eshaToday = todayRes.data!.items.find((i) => i.enquiryId === enqDealTodayId.toString());
    const chiragToday = todayRes.data!.items.find((i) => i.enquiryId === enqActive3Id.toString());
    check(
      aaravToday?.todayStageKey === 'MEETING_SCHEDULED' &&
        eshaToday?.todayStageKey === 'DEAL_DONE' &&
        Boolean(chiragToday),
      '6b. TODAY_LEADS picks latest deduplicated stage, includes DEAL_DONE confirmed today, and honors IST boundary'
    );
    check(
      !todayRes.data!.items.some(
        (i) =>
          i.enquiryId === enqActive4DncId.toString() ||
          i.enquiryId === enqClosedTodayId.toString() ||
          i.enquiryId === enqActive2Id.toString() ||
          i.enquiryId === enqOtherAgentId.toString()
      ),
      '6c. TODAY_LEADS excludes DNC, CLOSED, yesterday-only, and other-agent leads'
    );

    const pendingRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'PENDING_TASKS',
      referenceNow,
      limit: 50
    });
    // Includes 1 deduplicated pending callback on Aarav + 1 untracked pending milestone meetingPlan on Bhavna = 2!
    check(
      pendingRes.success &&
        Boolean(pendingRes.data) &&
        pendingRes.data!.unfilteredTotal === 2 &&
        pendingRes.data!.items.some((i) => i.taskId && i.taskPurpose === 'WHATSAPP') &&
        pendingRes.data!.items.some((i) => i.isUntrackedMilestone === true && i.enquiryId === enqActive2Id.toString()),
      `7. PENDING_TASKS includes deduplicated active callback (WHATSAPP) and untracked pending milestone (total=${pendingRes.data?.unfilteredTotal})`
    );

    const futureRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'FUTURE_TASKS',
      referenceNow,
      limit: 50
    });
    check(
      futureRes.success &&
        Boolean(futureRes.data) &&
        futureRes.data!.unfilteredTotal === rahulPerf.futureFollowUpsCount &&
        futureRes.data!.items.length === 2,
      `8. FUTURE_TASKS drilldown matches count (${futureRes.data?.unfilteredTotal})`
    );

    const dealsRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'COMPLETED_DEALS',
      referenceNow,
      limit: 50
    });
    check(
      dealsRes.success &&
        Boolean(dealsRes.data) &&
        dealsRes.data!.unfilteredTotal === rahulPerf.completedDealsCount &&
        dealsRes.data!.items.length === 2 &&
        dealsRes.data!.items.some((i) => i.dealPrice === 8500000 && i.propertyType === '3BHK Apartment'),
      `9. COMPLETED_DEALS drilldown matches count (${dealsRes.data?.unfilteredTotal}) with deal details`
    );

    // 3. Zero counts across ALL 5 categories return proper empty state payload
    const allCategories: AgentWorkloadCategory[] = [
      'ACTIVE_LEADS',
      'TODAY_LEADS',
      'PENDING_TASKS',
      'FUTURE_TASKS',
      'COMPLETED_DEALS'
    ];
    for (const cat of allCategories) {
      const zeroRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, priyaId.toString(), {
        category: cat,
        referenceNow
      });
      check(
        zeroRes.success &&
          Boolean(zeroRes.data) &&
          zeroRes.data!.unfilteredTotal === 0 &&
          zeroRes.data!.items.length === 0 &&
          zeroRes.data!.pagination.total === 0,
        `10. Zero count for Priya -> ${cat} returns valid empty state (total=0)`
      );
    }

    // 4. Search, filter & pagination tests
    const searchRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'ACTIVE_LEADS',
      search: 'Bhavna',
      referenceNow
    });
    check(
      searchRes.success &&
        Boolean(searchRes.data) &&
        searchRes.data!.unfilteredTotal === 4 &&
        searchRes.data!.pagination.total === 1 &&
        searchRes.data!.items[0].customerName === 'Bhavna Joshi',
      '11a. Search filters records while keeping unfilteredTotal intact'
    );

    const projectFilterRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'ACTIVE_LEADS',
      project: 'Skyline Heights',
      referenceNow
    });
    check(
      projectFilterRes.success &&
        Boolean(projectFilterRes.data) &&
        projectFilterRes.data!.pagination.total === 2,
      '11b. Project filter accurately filters active leads to Skyline Heights'
    );

    const todayStageRes = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'TODAY_LEADS',
      stageKey: 'DEAL_DONE',
      referenceNow
    });
    check(
      todayStageRes.success &&
        Boolean(todayStageRes.data) &&
        todayStageRes.data!.pagination.total === 1 &&
        todayStageRes.data!.items[0].enquiryId === enqDealTodayId.toString(),
      '11c. stageKey filter isolates DEAL_DONE entry within Today Leads'
    );

    const page1 = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'ACTIVE_LEADS',
      page: 1,
      limit: 2,
      referenceNow
    });
    const page2 = await service.getTeamMemberWorkloadRecords(mgrAlphaActor, rahulId.toString(), {
      category: 'ACTIVE_LEADS',
      page: 2,
      limit: 2,
      referenceNow
    });
    check(
      page1.success &&
        page2.success &&
        page1.data!.items.length === 2 &&
        page2.data!.items.length === 2 &&
        page1.data!.pagination.totalPages === 2 &&
        page1.data!.items[0].id !== page2.data!.items[0].id,
      '12. Server pagination splits 4 records into 2 non-overlapping pages of size 2'
    );

    // 5. RBAC enforcement
    const crossTeamRes = await service.getTeamMemberWorkloadRecords(
      mgrAlphaActor,
      otherAgentId.toString(),
      { category: 'ACTIVE_LEADS', referenceNow }
    );
    check(
      !crossTeamRes.success && crossTeamRes.statusCode === 403,
      '13a. Manager Alpha receives 403 when querying sales agent from another manager team'
    );

    const salesSelfRes = await service.getTeamMemberWorkloadRecords(
      rahulActor,
      rahulId.toString(),
      { category: 'TODAY_LEADS', referenceNow }
    );
    check(salesSelfRes.success && salesSelfRes.data!.unfilteredTotal === 3, '13b. Sales agent can view own workload records');

    const salesCrossRes = await service.getTeamMemberWorkloadRecords(
      priyaActor,
      rahulId.toString(),
      { category: 'ACTIVE_LEADS', referenceNow }
    );
    check(
      !salesCrossRes.success && salesCrossRes.statusCode === 403,
      '13c. Sales agent receives 403 when trying to view another sales agent workload records'
    );

    const adminCrossTeamRes = await service.getTeamMemberWorkloadRecords(
      adminActor,
      otherAgentId.toString(),
      { category: 'ACTIVE_LEADS', referenceNow }
    );
    check(
      adminCrossTeamRes.success && adminCrossTeamRes.data!.unfilteredTotal === 1,
      '13d. Admin can access any active sales agent workload records'
    );

    // 6. Controller validation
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

    await controller.getTeamMemberWorkloadRecords(
      { user: mgrAlphaActor, params: { agentId: rahulId.toString() }, query: { category: 'INVALID_CAT' } } as unknown as Request,
      makeRes()
    );
    check(statusCaptured === 400 && !bodyCaptured?.success, '14a. Controller rejects invalid category with 400');

    await controller.getTeamMemberWorkloadRecords(
      { params: { agentId: rahulId.toString() }, query: { category: 'ACTIVE_LEADS' } } as unknown as Request,
      makeRes()
    );
    check(statusCaptured === 401 && !bodyCaptured?.success, '14b. Controller returns 401 when req.user is missing');

    await controller.getTeamMemberWorkloadRecords(
      { user: mgrAlphaActor, params: { agentId: priyaId.toString() }, query: { category: 'COMPLETED_DEALS' } } as unknown as Request,
      makeRes()
    );
    check(
      statusCaptured === 200 && bodyCaptured?.success && bodyCaptured?.data?.unfilteredTotal === 0,
      '14c. Controller returns 200 and empty state payload for valid zero-count query'
    );

    for (const outcomeStageKey of ['NO_ANSWER', 'CALL_BACK_REQUESTED', 'NEGOTIATION']) {
      statusCaptured = 0;
      bodyCaptured = null;
      await controller.getTeamMemberWorkloadRecords(
        {
          user: mgrAlphaActor,
          params: { agentId: rahulId.toString() },
          query: { category: 'TODAY_LEADS', stageKey: outcomeStageKey }
        } as unknown as Request,
        makeRes()
      );
      check(
        statusCaptured === 200 && bodyCaptured?.success === true,
        `14d. Controller TODAY_LEADS stageKey accepts ${outcomeStageKey}`
      );
    }

    console.log(`\nALL ${passed} TEAM WORKLOAD SNAPSHOT SERVER TESTS PASSED.`);
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).aggregate = origEnquiryAggregate;
    (Enquiry as any).countDocuments = origEnquiryCountDocuments;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).aggregate = origTaskAggregate;
    (FollowUpTask as any).countDocuments = origTaskCountDocuments;
    (EnquiryActivity as any).find = origActivityFind;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
