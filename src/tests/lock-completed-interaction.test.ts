/**
 * Neuways CRM - Sequential Lead Journey Stage Progression & Stage-Wise Locking Verification Suite
 *
 * Verifies:
 * 1. Exact 8-stage sequential milestone progression:
 *    CONNECTED (10%) -> DETAILS_SHARED (20%) -> MEETING_SCHEDULED (30%) ->
 *    SITE_VISIT_PLANNED (40%) -> MEETING_DONE (40%) -> SITE_VISIT_COMPLETED (60%) ->
 *    NEGOTIATION (60%, preserved) -> DEAL_DONE (100%)
 * 2. Percentages remain untouched (no invented percentages).
 * 3. Completed milestones and earlier stages are strictly locked (HTTP 409 Conflict via both
 *    logQuickActivity and completed createFollowUp).
 * 4. Non-milestone call outcomes (NO_ANSWER, SWITCHED_OFF, CALL_BACK_REQUESTED) succeed cleanly
 *    mid-journey without resetting completed journey stages.
 * 5. Deal Done sets journeyProgress=100, dealDone.isConfirmed=true, currentStage='DEAL_DONE',
 *    keeps status='ACTIVE' for Completed Deals visibility, preserves full history, and blocks
 *    duplicate DEAL_DONE or post-DEAL_DONE milestone modifications (HTTP 409 Conflict).
 */

import assert from 'node:assert';
import { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/do-not-contact.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { EnquiryController } from '../controllers/enquiry.controller.js';
import { notificationService } from '../services/notification.service.js';
import { AuthUser } from '../types/auth.types.js';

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

function makeChain(items: any[]) {
  const result = [...items];
  const chain: any = {
    populate() {
      return chain;
    },
    select() {
      return chain;
    },
    sort(spec: Record<string, 1 | -1>) {
      const [field, dir] = Object.entries(spec)[0] || ['createdAt', -1];
      result.sort((a, b) => {
        const av = a[field] instanceof Date ? a[field].getTime() : String(a[field] ?? 0);
        const bv = b[field] instanceof Date ? b[field].getTime() : String(b[field] ?? 0);
        if (av === bv) return 0;
        return dir === -1 ? (av < bv ? 1 : -1) : av > bv ? 1 : -1;
      });
      return chain;
    },
    lean() {
      return Promise.resolve(result);
    },
    then(resolve: any, reject?: any) {
      return Promise.resolve(result).then(resolve, reject);
    }
  };
  return chain;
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
__pinClock__("2026-12-04T06:00:00.000Z");

async function runTests() {
  const originals = {
    enquiryFindById: (Enquiry as any).findById,
    taskFind: (FollowUpTask as any).find,
    taskFindById: (FollowUpTask as any).findById,
    taskFindByIdAndUpdate: (FollowUpTask as any).findByIdAndUpdate,
    taskSave: FollowUpTask.prototype.save,
    activityFindById: (EnquiryActivity as any).findById,
    activitySave: EnquiryActivity.prototype.save,
    userFindById: (User as any).findById,
    dncFindOne: (DoNotContact as any).findOne,
    notifyNext: notificationService.notifyNextFollowUpScheduled,
    dispatchCrmEvent: notificationService.dispatchCrmEvent
  };

  try {
    const service = new EnquiryService();
    const controller = new EnquiryController(service);

    const salesId = new Types.ObjectId().toString();
    const salesActor: AuthUser = {
      id: salesId,
      name: 'Rahul Sharma',
      email: 'rahul@test.com',
      role: 'SALES'
    };

    const enquiryId = new Types.ObjectId();
    const initialTaskId = new Types.ObjectId();

    const enquiryDoc: any = {
      _id: enquiryId,
      name: 'Amit Patel',
      mobile: '+919876543210',
      normalizedMobile: '9876543210',
      projectName: 'Skyline Residences',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      assignedTo: new Types.ObjectId(salesId),
      journeyProgress: 0,
      journeyProgressStage: 'Not Yet Started',
      journeyMilestones: [],
      lastFollowUpOutcome: undefined,
      lastFollowUpAt: undefined,
      nextFollowUpDate: new Date('2026-12-05T10:00:00Z'),
      nextFollowUpTime: '10:00',
      save: async function () {
        return this;
      },
      populate: async function () {
        return this;
      }
    };

    const taskStore: any[] = [
      {
        _id: initialTaskId,
        enquiryId,
        assignedTo: new Types.ObjectId(salesId),
        purpose: 'CALL',
        followUpDate: new Date('2026-12-05T10:00:00Z'),
        followUpTime: '10:00',
        notes: 'Initial pending call',
        status: 'PENDING',
        outcome: 'CONNECTED',
        isInitialTask: true,
        createdAt: new Date('2026-12-05T09:00:00Z'),
        save: async function () {
          return this;
        }
      }
    ];

    const activityStore: any[] = [];

    (Enquiry as any).findById = (id: any) => {
      const match = id?.toString() === enquiryId.toString() ? enquiryDoc : null;
      const chain: any = {
        populate: () => chain,
        select: () => chain,
        lean: async () => match,
        then: (res: any, rej?: any) => Promise.resolve(match).then(res, rej)
      };
      return chain;
    };

    (FollowUpTask as any)._isMocked = true;
    (FollowUpTask as any).find = (filter: any = {}) => {
      const filtered = taskStore.filter((t) => {
        if (filter.enquiryId && t.enquiryId.toString() !== filter.enquiryId.toString()) return false;
        if (filter.status?.$in && Array.isArray(filter.status.$in)) {
          return filter.status.$in.includes(t.status);
        }
        if (filter.status && typeof filter.status === 'string') {
          return t.status === filter.status;
        }
        return true;
      });
      return makeChain(filtered);
    };
    (FollowUpTask as any).findById = (id: any) => {
      const found = taskStore.find((t) => t._id.toString() === id?.toString()) || null;
      const chain: any = {
        lean: async () => found,
        select: () => chain,
        then: (res: any, rej?: any) => Promise.resolve(found).then(res, rej)
      };
      return chain;
    };
    (FollowUpTask as any).findByIdAndUpdate = async (id: any, update: any) => {
      const found = taskStore.find((t) => t._id.toString() === id?.toString());
      if (found && update) {
        Object.assign(found, update);
      }
      return found || null;
    };
    FollowUpTask.prototype.save = async function () {
      const obj: any = this.toObject ? this.toObject() : { ...this };
      obj._id = obj._id || new Types.ObjectId();
      obj.createdAt = obj.createdAt || new Date();
      obj.save = async function () {
        return this;
      };
      const idx = taskStore.findIndex((t) => t._id.toString() === obj._id.toString());
      if (idx >= 0) taskStore[idx] = obj;
      else taskStore.push(obj);
      return obj;
    };

    (EnquiryActivity as any)._isMocked = true;
    (EnquiryActivity as any).findById = (id: any) => {
      const found = activityStore.find((a) => a._id.toString() === id?.toString()) || null;
      const chain: any = {
        lean: async () => found,
        select: () => chain,
        then: (res: any, rej?: any) => Promise.resolve(found).then(res, rej)
      };
      return chain;
    };
    EnquiryActivity.prototype.save = async function () {
      const obj: any = this.toObject ? this.toObject() : { ...this };
      obj._id = obj._id || new Types.ObjectId();
      obj.createdAt = obj.createdAt || new Date();
      activityStore.push(obj);
      return obj;
    };

    (User as any).findById = () => ({
      select: () => ({
        lean: async () => ({ _id: salesId, role: 'SALES', managerId: null })
      }),
      lean: async () => ({ _id: salesId, role: 'SALES', managerId: null }),
      then: (res: any) => Promise.resolve({ _id: salesId, role: 'SALES', managerId: null }).then(res)
    });
    (DoNotContact as any).findOne = () => Promise.resolve(null);
    notificationService.notifyNextFollowUpScheduled = async () => undefined as any;
    notificationService.dispatchCrmEvent = async () => undefined as any;

    const invokeController = async (
      fn: (req: any, res: any) => Promise<any>,
      body: Record<string, any>
    ) => {
      let statusCode = 200;
      let jsonBody: any = null;
      await fn(
        { params: { id: enquiryId.toString() }, body, user: salesActor },
        {
          status(code: number) {
            statusCode = code;
            return this;
          },
          json(payload: any) {
            jsonBody = payload;
            return this;
          }
        }
      );
      return { statusCode, body: jsonBody };
    };

    // -------------------------------------------------------------------------
    // Stage 1: Connected & Discussed (10%)
    // -------------------------------------------------------------------------
    const s1 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'CONNECTED',
      notes: 'Connected with buyer and discussed requirements.',
      taskId: initialTaskId.toString(),
      markCompleted: true
    });
    check(
      s1.statusCode === 201 &&
        s1.body?.success === true &&
        enquiryDoc.journeyProgress === 10 &&
        enquiryDoc.journeyProgressStage === 'Connected & Discussed' &&
        enquiryDoc.journeyMilestones.some((m: any) => m.key === 'CONNECTED'),
      '1. Stage 1 CONNECTED completes with 10% and records milestone'
    );

    const dupS1 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'CONNECTED',
      markCompleted: true
    });
    check(
      dupS1.statusCode === 409 && dupS1.body?.error === 'Conflict',
      '1b. Re-submitting already completed CONNECTED stage is rejected with HTTP 409 Conflict'
    );

    // Non-milestone call outcome mid-journey must remain unlocked and preserve milestone
    const callNoAnswer = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'NO_ANSWER',
      notes: 'Ringing, customer did not pick up',
      markCompleted: false
    });
    check(
      callNoAnswer.statusCode === 201 &&
        callNoAnswer.body?.success === true &&
        enquiryDoc.journeyProgress === 10 &&
        enquiryDoc.journeyMilestones.some((m: any) => m.key === 'CONNECTED'),
      '1c. Non-milestone NO_ANSWER call log succeeds without resetting Stage 1 milestone'
    );

    // -------------------------------------------------------------------------
    // Stage 2: Details Shared (20%)
    // -------------------------------------------------------------------------
    const s2 = await invokeController(controller.logQuickActivity, {
      purpose: 'WHATSAPP',
      outcome: 'DETAILS_SHARED',
      notes: 'Shared 3BHK brochure & price sheet.',
      markCompleted: true
    });
    check(
      s2.statusCode === 201 &&
        enquiryDoc.journeyProgress === 20 &&
        enquiryDoc.journeyProgressStage === 'Details Shared',
      '2. Stage 2 DETAILS_SHARED completes with 20%'
    );

    const backS1 = await invokeController(controller.createFollowUp, {
      purpose: 'CALL',
      followUpDate: '2026-12-08',
      followUpTime: '11:00',
      outcome: 'CONNECTED',
      markCompleted: true
    });
    check(
      backS1.statusCode === 409 && backS1.body?.error === 'Conflict',
      '2b. createFollowUp completing earlier CONNECTED stage after DETAILS_SHARED returns HTTP 409'
    );

    // Pending schedule (markCompleted: false) remains allowed
    const pendingFollowUp = await invokeController(controller.createFollowUp, {
      purpose: 'CALL',
      followUpDate: '2026-12-09',
      followUpTime: '10:30',
      notes: 'Reminder call for meeting confirmation',
      status: 'PENDING',
      markCompleted: false,
      outcome: 'CALL_BACK_REQUESTED'
    });
    check(
      pendingFollowUp.statusCode === 201 && pendingFollowUp.body?.success === true,
      '2c. Scheduling future PENDING callback remains allowed mid-journey'
    );

    // -------------------------------------------------------------------------
    // Stage 3: Meeting Planned (30%)
    // -------------------------------------------------------------------------
    const s3 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'MEETING_SCHEDULED',
      notes: 'Scheduled office meeting with buyer.',
      markCompleted: true,
      meetingDetails: {
        meetingDate: '2026-12-10',
        meetingTime: '11:30',
        meetingType: 'Office Meeting',
        meetingLocation: 'Head Office'
      }
    });
    check(
      s3.statusCode === 201 &&
        enquiryDoc.journeyProgress === 30 &&
        enquiryDoc.journeyProgressStage === 'Meeting Planned' &&
        Boolean(s3.body?.data?.futureFollowUp),
      '3. Stage 3 MEETING_SCHEDULED completes with 30% and does NOT lock future stages'
    );

    const replayS2AfterS3 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'DETAILS_SHARED',
      markCompleted: true
    });
    check(
      replayS2AfterS3.statusCode === 409 && replayS2AfterS3.body?.error === 'Conflict',
      '3b. Completed stages (DETAILS_SHARED) remain locked after MEETING_SCHEDULED'
    );

    // -------------------------------------------------------------------------
    // Stage 4: Site Visit Planned (40%)
    // -------------------------------------------------------------------------
    const s4 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'SITE_VISIT_PLANNED',
      notes: 'Planned weekend property visit.',
      markCompleted: true,
      siteVisitDetails: {
        visitDate: '2026-12-12',
        visitTime: '16:00',
        arrangement: 'SELF',
        visitLocation: 'Skyline Residences Site Office'
      }
    });
    check(
      s4.statusCode === 201 &&
        enquiryDoc.journeyProgress === 40 &&
        enquiryDoc.journeyProgressStage === 'Site Visit Planned',
      '4. Stage 4 SITE_VISIT_PLANNED completes with 40%'
    );

    // Call Back Requested mid-journey remains valid and keeps all 4 milestones intact
    const callBackMid = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'CALL_BACK_REQUESTED',
      notes: 'Buyer requested call tomorrow morning to reconfirm timings',
      nextFollowUpDate: '2026-12-11',
      nextFollowUpTime: '09:30',
      markCompleted: true
    });
    check(
      callBackMid.statusCode === 201 &&
        enquiryDoc.journeyProgress === 40 &&
        enquiryDoc.journeyMilestones.some((m: any) => m.key === 'SITE_VISIT_PLANNED'),
      '4b. CALL_BACK_REQUESTED succeeds mid-journey without resetting completed milestones'
    );

    // -------------------------------------------------------------------------
    // Stage 5: Meeting Done (40% preserved)
    // -------------------------------------------------------------------------
    const s5 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'MEETING_DONE',
      notes: 'Conducted full unit discussion and layout review.',
      markCompleted: true
    });
    check(
      s5.statusCode === 201 &&
        enquiryDoc.journeyProgress === 40 &&
        enquiryDoc.journeyProgressStage === 'Meeting Done' &&
        enquiryDoc.journeyMilestones.some((m: any) => m.key === 'MEETING_DONE'),
      '5. Stage 5 MEETING_DONE completes with 40% (existing percentage preserved)'
    );

    const replayS4 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'SITE_VISIT_PLANNED',
      markCompleted: true,
      siteVisitDetails: {
        visitDate: '2026-12-14',
        visitTime: '11:00',
        arrangement: 'SELF',
        visitLocation: 'Site Office'
      }
    });
    check(
      replayS4.statusCode === 409 && replayS4.body?.error === 'Conflict',
      '5b. Earlier SITE_VISIT_PLANNED stage is locked (409) once MEETING_DONE completes'
    );

    // -------------------------------------------------------------------------
    // Stage 6: Site Visit Done (60%)
    // -------------------------------------------------------------------------
    const s6 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'SITE_VISIT_COMPLETED',
      notes: 'Customer visited sample flat and liked Tower B.',
      markCompleted: true
    });
    check(
      s6.statusCode === 201 &&
        enquiryDoc.journeyProgress === 60 &&
        enquiryDoc.journeyProgressStage === 'Site Visit Done' &&
        enquiryDoc.journeyMilestones.some((m: any) => m.key === 'SITE_VISIT_COMPLETED'),
      '6. Stage 6 SITE_VISIT_COMPLETED completes with 60%'
    );

    // -------------------------------------------------------------------------
    // Stage 7: Negotiation (60% preserved + commercial details saved)
    // -------------------------------------------------------------------------
    const s7 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'NEGOTIATION',
      notes: 'Discussed final floor rise & payment schedule.',
      markCompleted: true,
      negotiation: {
        quotedPrice: 9500000,
        customerOfferedPrice: 9000000,
        finalNegotiatedAmount: 9200000,
        paymentTerms: 'CLP 20:80',
        remarks: 'Final approval awaited'
      }
    });
    check(
      s7.statusCode === 201 &&
        enquiryDoc.journeyProgress === 60 &&
        enquiryDoc.negotiation?.finalNegotiatedAmount === 9200000,
      '7. Stage 7 NEGOTIATION succeeds preserving 60% progress and commercial terms'
    );

    const replayS7 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'NEGOTIATION',
      markCompleted: true,
      negotiation: {
        quotedPrice: 9400000
      }
    });
    check(
      replayS7.statusCode === 409 && replayS7.body?.error === 'Conflict',
      '7b. Duplicate NEGOTIATION update is blocked with HTTP 409 Conflict'
    );

    // -------------------------------------------------------------------------
    // Stage 8: Deal Done (100% + Completed Deals Transition)
    // -------------------------------------------------------------------------
    const s8 = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'DEAL_DONE',
      notes: 'Booking token received and deal closed!',
      markCompleted: true,
      dealDoneDetails: {
        project: 'Skyline Residences',
        propertyType: '3BHK',
        price: 9200000,
        isConfirmed: true
      }
    });
    check(
      s8.statusCode === 201 &&
        enquiryDoc.journeyProgress === 100 &&
        enquiryDoc.journeyProgressStage === 'Deal Done' &&
        enquiryDoc.dealDone?.isConfirmed === true &&
        enquiryDoc.currentStage === 'DEAL_DONE' &&
        enquiryDoc.status === 'ACTIVE' &&
        enquiryDoc.journeyMilestones.some((m: any) => m.key === 'DEAL_DONE') &&
        enquiryDoc.journeyMilestones.length === 7,
      '8. Stage 8 DEAL_DONE reaches 100%, confirms Deal Done, keeps status=ACTIVE for Completed Deals, and preserves all milestone history'
    );

    const dupDealDone = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'DEAL_DONE',
      markCompleted: true,
      dealDoneDetails: { isConfirmed: true }
    });
    check(
      dupDealDone.statusCode === 409 && dupDealDone.body?.error === 'Conflict',
      '8b. Duplicate DEAL_DONE completion is rejected with HTTP 409 Conflict'
    );

    const postDealMilestone = await invokeController(controller.logQuickActivity, {
      purpose: 'CALL',
      outcome: 'CONNECTED',
      markCompleted: true
    });
    check(
      postDealMilestone.statusCode === 409 && postDealMilestone.body?.error === 'Conflict',
      '8c. Further journey milestone updates after DEAL_DONE are rejected with HTTP 409 Conflict'
    );

    check(
      activityStore.length >= 10 &&
        activityStore.some((a) => a.outcome === 'CONNECTED') &&
        activityStore.some((a) => a.outcome === 'NO_ANSWER') &&
        activityStore.some((a) => a.outcome === 'NEGOTIATION') &&
        activityStore.some((a) => a.outcome === 'DEAL_DONE'),
      '9. Full interaction activity history preserved sequentially across all milestones & call attempts'
    );

    console.log(`\nALL SEQUENTIAL STAGE-WISE JOURNEY & LOCK BACKEND CHECKS PASSED (${passed}/${total})`);
  } finally {
    (Enquiry as any).findById = originals.enquiryFindById;
    (FollowUpTask as any).find = originals.taskFind;
    (FollowUpTask as any).findById = originals.taskFindById;
    (FollowUpTask as any).findByIdAndUpdate = originals.taskFindByIdAndUpdate;
    FollowUpTask.prototype.save = originals.taskSave;
    (EnquiryActivity as any).findById = originals.activityFindById;
    EnquiryActivity.prototype.save = originals.activitySave;
    (User as any).findById = originals.userFindById;
    (DoNotContact as any).findOne = originals.dncFindOne;
    notificationService.notifyNextFollowUpScheduled = originals.notifyNext;
    notificationService.dispatchCrmEvent = originals.dispatchCrmEvent;
    delete (FollowUpTask as any)._isMocked;
    delete (EnquiryActivity as any)._isMocked;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
