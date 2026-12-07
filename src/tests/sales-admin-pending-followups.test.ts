import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/index.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { AuthUser } from '../types/auth.types.js';

let passed = 0;
function check(cond: boolean, label: string) {
  if (!cond) throw new Error(`Assertion failed: ${label}`);
  passed++;
  console.log(`[PASS] ${label}`);
}

async function runTests() {
  console.log('========================================================================');
  console.log('Neuways CRM - Sales Agent & Admin Pending Follow-ups Role-Scoping Tests');
  console.log('========================================================================\n');

  const prevReadyState = mongoose.connection.readyState;
  const origEnvTz = process.env.CRM_TIMEZONE;
  const origEnquiryFind = (Enquiry as any).find;
  const origTaskFind = (FollowUpTask as any).find;
  const origActivityFind = (EnquiryActivity as any).find;
  const origUserFind = (User as any).find;
  const origDncFindOne = (DoNotContact as any).findOne;

  try {
    process.env.CRM_TIMEZONE = 'Asia/Kolkata';
    (mongoose.connection as any).readyState = 1;

    const adminId = new Types.ObjectId();
    const mgrAlphaId = new Types.ObjectId();
    const mgrBetaId = new Types.ObjectId();
    const salesAId = new Types.ObjectId();
    const salesBId = new Types.ObjectId();
    const salesCId = new Types.ObjectId();

    const adminActor: AuthUser = { id: adminId.toString(), name: 'Org Admin', email: 'admin@org.local', role: 'ADMIN' };
    const salesAActor: AuthUser = { id: salesAId.toString(), name: 'Agent A', email: 'agenta@org.local', role: 'SALES' };
    const salesBActor: AuthUser = { id: salesBId.toString(), name: 'Agent B', email: 'agentb@org.local', role: 'SALES' };

    const users = [
      { _id: adminId, id: adminId.toString(), name: 'Org Admin', role: 'ADMIN', isActive: true },
      { _id: mgrAlphaId, id: mgrAlphaId.toString(), name: 'Manager Alpha', role: 'MANAGER', isActive: true },
      { _id: mgrBetaId, id: mgrBetaId.toString(), name: 'Manager Beta', role: 'MANAGER', isActive: true },
      { _id: salesAId, id: salesAId.toString(), name: 'Agent A', role: 'SALES', managerId: mgrAlphaId, isActive: true },
      { _id: salesBId, id: salesBId.toString(), name: 'Agent B', role: 'SALES', managerId: mgrAlphaId, isActive: true },
      { _id: salesCId, id: salesCId.toString(), name: 'Agent C', role: 'SALES', managerId: mgrBetaId, isActive: true }
    ];

    const refNow = new Date('2026-12-05T06:30:00.000Z'); // 12:00 PM IST Dec 5

    const eA1 = new Types.ObjectId();
    const eA2 = new Types.ObjectId();
    const eB1 = new Types.ObjectId();
    const eC1 = new Types.ObjectId();
    const eACompleted = new Types.ObjectId();
    const eAFuture = new Types.ObjectId();
    const eACancelled = new Types.ObjectId();

    const enquiries: any[] = [
      { _id: eA1, name: 'SalesA Connected', mobile: '9000000001', projectName: 'Alpha Tower', assignedTo: salesAId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CONNECTED' },
      { _id: eA2, name: 'SalesA Details', mobile: '9000000002', projectName: 'Alpha Villa', assignedTo: salesAId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'NO_ANSWER' },
      { _id: eB1, name: 'SalesB MeetingPlanned', mobile: '9000000003', projectName: 'Beta Plaza', assignedTo: salesBId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'MEETING_PLAN', lastFollowUpOutcome: 'MEETING_SCHEDULED' },
      { _id: eC1, name: 'SalesC SiteVisitDone', mobile: '9000000004', projectName: 'Gamma Royale', assignedTo: salesCId, managerId: mgrBetaId, status: 'ACTIVE', isActive: true, currentStage: 'SITE_VISIT_PLAN', lastFollowUpOutcome: 'SITE_VISIT_COMPLETED' },
      { _id: eACompleted, name: 'SalesA Completed', mobile: '9000000005', projectName: 'Alpha Tower', assignedTo: salesAId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CONNECTED' },
      { _id: eAFuture, name: 'SalesA Future', mobile: '9000000006', projectName: 'Alpha Tower', assignedTo: salesAId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', lastFollowUpOutcome: 'CONNECTED' },
      { _id: eACancelled, name: 'SalesA CancelledVisit', mobile: '9000000007', projectName: 'Alpha Tower', assignedTo: salesAId, managerId: mgrAlphaId, status: 'ACTIVE', isActive: true, currentStage: 'SITE_VISIT_PLAN', siteVisitPlan: { isCancelled: true, isCompleted: false, siteVisitDate: '2026-12-03', siteVisitTime: '10:00 AM' } }
    ];

    const tasks: any[] = [
      { _id: new Types.ObjectId(), enquiryId: eA1, assignedTo: salesAId, purpose: 'CALL', followUpDate: new Date('2026-12-02'), followUpTime: '10:00 AM', status: 'PENDING' },
      { _id: new Types.ObjectId(), enquiryId: eA2, assignedTo: salesAId, purpose: 'CALL', followUpDate: new Date('2026-12-04'), followUpTime: '11:00 AM', status: 'PENDING' },
      { _id: new Types.ObjectId(), enquiryId: eB1, assignedTo: salesBId, purpose: 'MEETING', followUpDate: new Date('2026-12-01'), followUpTime: '09:30 AM', status: 'PENDING' },
      { _id: new Types.ObjectId(), enquiryId: eC1, assignedTo: salesCId, purpose: 'CALL', followUpDate: new Date('2026-12-03'), followUpTime: '04:00 PM', status: 'IN_PROGRESS' },
      { _id: new Types.ObjectId(), enquiryId: eACompleted, assignedTo: salesAId, purpose: 'CALL', followUpDate: new Date('2026-12-01'), followUpTime: '10:00 AM', status: 'COMPLETED', outcome: 'CONNECTED' },
      { _id: new Types.ObjectId(), enquiryId: eAFuture, assignedTo: salesAId, purpose: 'CALL', followUpDate: new Date('2026-12-06'), followUpTime: '10:00 AM', status: 'PENDING' },
      { _id: new Types.ObjectId(), enquiryId: eACancelled, assignedTo: salesAId, purpose: 'SITE_VISIT', followUpDate: new Date('2026-12-03'), followUpTime: '10:00 AM', status: 'PENDING' }
    ];

    const activities: any[] = [
      { enquiryId: eA2, outcome: 'DETAILS_SHARED', type: 'CALL_ATTEMPT', note: 'Shared floor plans', createdAt: new Date('2026-12-03T06:00:00Z') },
      { enquiryId: eA2, outcome: 'NO_ANSWER', type: 'CALL_ATTEMPT', note: 'No answer follow-up', createdAt: new Date('2026-12-04T09:00:00Z') }
    ];

    let capturedEnquiryFilters: any[] = [];
    (User as any).find = (filter: any = {}) => {
      const matched = users.filter((u) => {
        if (filter._id?.$in && !filter._id.$in.some((id: any) => id.toString() === u._id.toString())) return false;
        return true;
      });
      const chain: any = { select: () => chain, lean: async () => matched, then: (fn: any) => Promise.resolve(matched).then(fn) };
      return chain;
    };
    (DoNotContact as any).findOne = () => ({ lean: async () => null, then: (fn: any) => Promise.resolve(null).then(fn) });
    (Enquiry as any).find = (filter: any = {}) => {
      capturedEnquiryFilters.push(filter);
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
        if (filter.status && typeof filter.status === 'string' && t.status !== filter.status) return false;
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

    // 1. Sales Agent strictly sees own overdue leads with DB-level assignedTo scoping
    capturedEnquiryFilters = [];
    const salesARes = await service.getPendingOverdueFollowUps(salesAActor, { referenceNow: refNow });
    check(salesARes.success === true && Boolean(salesARes.data), '1. Sales Agent query succeeds');
    check(
      capturedEnquiryFilters[0]?.assignedTo?.$in?.length === 1 &&
        capturedEnquiryFilters[0].assignedTo.$in[0].toString() === salesAId.toString(),
      '7. Sales Agent query scopes DB Enquiry.find strictly to actor.id without fetching company leads'
    );
    check(
      salesARes.data!.totalOverdueCount === 2 &&
        salesARes.data!.items.length === 2 &&
        salesARes.data!.items.every((item) => item.assignedAgentId === salesAId.toString()) &&
        salesARes.data!.items[0].enquiryId === eA1.toString() &&
        salesARes.data!.items[1].enquiryId === eA2.toString(),
      '1,7. Sales Agent sees ONLY their 2 own active overdue leads sorted oldest first (completed/future/cancelled/other agents excluded)'
    );
    check(
      salesARes.data!.items[1].stageKey === 'DETAILS_SHARED',
      '5. Sales Agent reuses shared 6-stage outcome classifier (DETAILS_SHARED retained after NO_ANSWER)'
    );

    // 1b. Sales Agent passing another agentId cannot access another agent's leads
    const salesSpoofRes = await service.getPendingOverdueFollowUps(salesAActor, {
      agentId: salesBId.toString(),
      referenceNow: refNow
    });
    check(
      salesSpoofRes.success === true && salesSpoofRes.data!.items.length === 0,
      '10. Sales Agent passing foreign agentId receives 0 leads (no cross-agent data leak)'
    );

    // Verify SalesB isolation as well
    const salesBRes = await service.getPendingOverdueFollowUps(salesBActor, { referenceNow: refNow });
    check(
      salesBRes.success === true &&
        salesBRes.data!.totalOverdueCount === 1 &&
        salesBRes.data!.items[0].enquiryId === eB1.toString() &&
        salesBRes.data!.items[0].assignedAgentName === 'Agent B',
      '1,3. Second Sales Agent sees only own overdue lead'
    );

    // 2. Admin sees company-wide overdue leads across all teams & agents
    const adminRes = await service.getPendingOverdueFollowUps(adminActor, { referenceNow: refNow });
    check(
      adminRes.success === true &&
        adminRes.data!.totalOverdueCount === 4 &&
        adminRes.data!.items.length === 4,
      '2,7. Admin sees all 4 company-wide overdue leads across multiple teams/agents (excluding completed/future/cancelled)'
    );
    check(
      adminRes.data!.items[0].enquiryId === eB1.toString() &&
        adminRes.data!.items[0].assignedAgentName === 'Agent B' &&
        adminRes.data!.items[1].enquiryId === eA1.toString() &&
        adminRes.data!.items[1].assignedAgentName === 'Agent A' &&
        adminRes.data!.items[2].enquiryId === eC1.toString() &&
        adminRes.data!.items[2].assignedAgentName === 'Agent C' &&
        adminRes.data!.items[3].enquiryId === eA2.toString(),
      '2,3. Admin sorts oldest missed follow-up first org-wide and shows accurate Sales Agent names on every row'
    );

    // 4 & 5. Admin clicking stage + agent filter works accurately
    const adminFilteredRes = await service.getPendingOverdueFollowUps(adminActor, {
      stageKey: 'SITE_VISIT_COMPLETED',
      agentId: salesCId.toString(),
      referenceNow: refNow
    });
    check(
      adminFilteredRes.success === true &&
        adminFilteredRes.data!.items.length === 1 &&
        adminFilteredRes.data!.items[0].enquiryId === eC1.toString(),
      '5. Admin filtered query (SITE_VISIT_COMPLETED + Agent C) returns exact matching lead'
    );

    console.log(`\nSales & Admin Pending Follow-ups Tests Passed: ${passed} Passed, 0 Failed`);
  } finally {
    (mongoose.connection as any).readyState = prevReadyState;
    if (origEnvTz === undefined) delete process.env.CRM_TIMEZONE;
    else process.env.CRM_TIMEZONE = origEnvTz;
    (Enquiry as any).find = origEnquiryFind;
    (FollowUpTask as any).find = origTaskFind;
    (EnquiryActivity as any).find = origActivityFind;
    (User as any).find = origUserFind;
    (DoNotContact as any).findOne = origDncFindOne;
  }
}

runTests().catch((err) => {
  console.error('Sales & Admin Pending Follow-ups test failed:', err);
  process.exit(1);
});
