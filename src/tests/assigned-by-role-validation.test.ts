/**
 * Regression Suite: Enquiry.assignedByRole === 'MARKETING_MANAGER' Validation & Partial-Write Safety
 *
 * Uses REAL Mongoose Enquiry / FollowUpTask / EnquiryActivity document instances and
 * actual `.validate()` schema checks (never relying solely on plain-object mocks)
 * while isolating persistence in-memory (never touches production MongoDB).
 */
import assert from 'node:assert/strict';
import mongoose, { Types } from 'mongoose';
import { Enquiry, IEnquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { LeadAssignmentHistory } from '../models/lead-assignment-history.model.js';
import { User } from '../models/user.model.js';
import { DoNotContact } from '../models/do-not-contact.model.js';
import { EnquiryService } from '../services/enquiry.service.js';
import { notificationService } from '../services/notification.service.js';
import { notificationJobService } from '../services/notification-job.service.js';
import { requireRole } from '../middlewares/auth.middleware.js';
import type { AuthUser } from '../types/auth.types.js';

const makeQuery = <T,>(result: T) => {
  const q: any = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    limit() { return q; },
    skip() { return q; },
    lean: async () => result,
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return q;
};

const makeMockRes = () => {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res;
};

async function runTests() {
  console.log('\n=== AssignedByRole MARKETING_MANAGER Validation & Quick Activity Regression Suite ===\n');

  let passed = 0;
  let failed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      passed += 1;
      console.log(`  PASS: ${name}`);
    } catch (err: any) {
      failed += 1;
      console.error(`  FAIL: ${name}\n    ${err?.stack || err}`);
    }
  };

  // Backup originals to restore cleanly
  const prevReadyState = mongoose.connection.readyState;
  const origEnquiryFindById = (Enquiry as any).findById;
  const origEnquiryFindOne = (Enquiry as any).findOne;
  const origEnquiryFind = (Enquiry as any).find;
  const origEnquiryFindOneAndUpdate = (Enquiry as any).findOneAndUpdate;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryPopulate = Enquiry.prototype.populate;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskFindOne = (FollowUpTask as any).findOne;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActivityFind = (EnquiryActivity as any).find;
  const origActivitySave = EnquiryActivity.prototype.save;
  const origUserFind = (User as any).find;
  const origUserFindById = (User as any).findById;
  const origDncFindOne = (DoNotContact as any).findOne;
  const origDispatchCrm = (notificationService as any).dispatchCrmEvent;
  const origNotifyNext = (notificationService as any).notifyNextFollowUpScheduled;
  const origScheduleJobs = (notificationJobService as any).scheduleJobsForTask;
  const origRescheduleJobs = (notificationJobService as any).rescheduleJobsForTask;
  const origCancelJobs = (notificationJobService as any).cancelJobsForTask;
  const origCancelEnqJobs = (notificationJobService as any).cancelJobsForEnquiry;

  // Deterministic user hierarchy
  const adminId = new Types.ObjectId();
  const mmId = new Types.ObjectId();
  const mgr1Id = new Types.ObjectId();
  const mgr2Id = new Types.ObjectId();
  const tl1Id = new Types.ObjectId();
  const sa1Id = new Types.ObjectId();
  const sa2Id = new Types.ObjectId(); // Other team

  const adminActor: AuthUser = { id: adminId.toString(), name: 'Admin User', email: 'admin@test.local', role: 'ADMIN' };
  const mmActor: AuthUser = { id: mmId.toString(), name: 'Priya MM', email: 'mm@test.local', role: 'MARKETING_MANAGER' };
  const mgr1Actor: AuthUser = { id: mgr1Id.toString(), name: 'Manager One', email: 'mgr1@test.local', role: 'MANAGER' };
  const mgr2Actor: AuthUser = { id: mgr2Id.toString(), name: 'Manager Two', email: 'mgr2@test.local', role: 'MANAGER' };
  const tl1Actor: AuthUser = { id: tl1Id.toString(), name: 'Team Leader One', email: 'tl1@test.local', role: 'TEAM_LEADER' };
  const sa1Actor: AuthUser = { id: sa1Id.toString(), name: 'Sales Agent One', email: 'sa1@test.local', role: 'SALES' };
  const sa2Actor: AuthUser = { id: sa2Id.toString(), name: 'Sales Agent Two', email: 'sa2@test.local', role: 'SALES' };

  const users = [
    { _id: adminId, id: adminId.toString(), name: adminActor.name, email: adminActor.email, role: 'ADMIN', isActive: true, isTeamActive: true, managerId: null },
    { _id: mmId, id: mmId.toString(), name: mmActor.name, email: mmActor.email, role: 'MARKETING_MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: mgr1Id, id: mgr1Id.toString(), name: mgr1Actor.name, email: mgr1Actor.email, role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: mgr2Id, id: mgr2Id.toString(), name: mgr2Actor.name, email: mgr2Actor.email, role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: tl1Id, id: tl1Id.toString(), name: tl1Actor.name, email: tl1Actor.email, role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgr1Id },
    { _id: sa1Id, id: sa1Id.toString(), name: sa1Actor.name, email: sa1Actor.email, role: 'SALES', isActive: true, isTeamActive: true, managerId: tl1Id },
    { _id: sa2Id, id: sa2Id.toString(), name: sa2Actor.name, email: sa2Actor.email, role: 'SALES', isActive: true, isTeamActive: true, managerId: mgr2Id },
  ];

  // Dynamic future schedule strictly after current wall clock
  const futureDateObj = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
  const futureDateKey = futureDateObj.toISOString().slice(0, 10);
  const futureTime = '14:30';

  const enquiryStore = new Map<string, IEnquiry>();
  const taskStore: any[] = [];
  const activityStore: any[] = [];
  let taskSaveCount = 0;
  let activitySaveCount = 0;
  let jobScheduleCount = 0;
  let jobRescheduleCount = 0;
  let jobCancelCount = 0;

  const resetCounters = () => {
    taskSaveCount = 0;
    activitySaveCount = 0;
    jobScheduleCount = 0;
    jobRescheduleCount = 0;
    jobCancelCount = 0;
  };

  const makeHydratedMmEnquiry = (overrides: Record<string, any> = {}): IEnquiry => {
    const id = overrides._id || new Types.ObjectId();
    const doc = Enquiry.hydrate({
      _id: id,
      name: 'MM Assigned Prospect',
      mobile: '9876543210',
      normalizedMobile: '9876543210',
      email: 'prospect@example.com',
      normalizedEmail: 'prospect@example.com',
      projectName: 'Neuways Heights',
      preferredLocation: 'Noida',
      requirement: '3BHK Apartment',
      preferredContactMethod: 'CALL',
      status: 'ACTIVE',
      isActive: true,
      isDoNotContact: false,
      assignedTo: sa1Id,
      isAssignmentLocked: true,
      assignedBy: mmId,
      assignedByName: mmActor.name,
      assignedByRole: 'MARKETING_MANAGER',
      assignmentSource: 'OTHER_USER',
      assignmentType: 'MANUAL_ASSIGNMENT',
      assignmentMethod: 'MANUAL',
      assignedAt: new Date(),
      teamLeaderId: tl1Id,
      managerId: mgr1Id,
      currentStage: 'FOLLOW_UP',
      journeyProgress: 0,
      journeyMilestones: [],
      leadOrigin: 'MANUAL',
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    });
    enquiryStore.set(id.toString(), doc);
    return doc;
  };

  const seedInitialTask = (enquiryId: Types.ObjectId, assignedTo: Types.ObjectId = sa1Id) => {
    const task = new FollowUpTask({
      enquiryId,
      assignedTo,
      purpose: 'CALL',
      followUpDate: new Date(),
      followUpTime: '10:00',
      notes: 'Initial pending follow-up task (Marketing Manager assignment)',
      status: 'PENDING',
      isInitialTask: true,
    });
    taskStore.push(task);
    return task;
  };

  try {
    // Enable non-DB mocked query paths cleanly while running REAL Mongoose validation on save()
    (mongoose.connection as any).readyState = 0;

    (User as any).find = (filter: any = {}) => {
      const matched = users.filter((u) => {
        if (filter._id?.$in) {
          const ids = filter._id.$in.map((x: any) => x.toString());
          if (!ids.includes(u._id.toString())) return false;
        }
        if (filter.role && u.role !== filter.role) return false;
        if (typeof filter.isActive === 'boolean' && u.isActive !== filter.isActive) return false;
        if (filter.managerId) {
          const targetMgr = filter.managerId.toString();
          if (!u.managerId || u.managerId.toString() !== targetMgr) return false;
        }
        return true;
      });
      return makeQuery(matched);
    };
    (User as any).findById = (id: any) => {
      const found = users.find((u) => u._id.toString() === String(id)) || null;
      return makeQuery(found);
    };
    (DoNotContact as any).findOne = () => makeQuery(null);

    (Enquiry as any).findById = (id: any) => {
      const found = enquiryStore.get(String(id)) || null;
      return makeQuery(found);
    };
    (Enquiry as any).findOne = () => makeQuery(null);
    (Enquiry as any).find = (filter: any = {}) => {
      const all = Array.from(enquiryStore.values());
      if (filter._id) {
        const one = enquiryStore.get(String(filter._id));
        return makeQuery(one ? [one] : []);
      }
      return makeQuery(all);
    };
    (Enquiry as any).findOneAndUpdate = async (filter: any, update: any) => {
      const doc = enquiryStore.get(String(filter._id));
      if (!doc) return null;
      if (update?.$set) {
        Object.assign(doc, update.$set);
      }
      if (update?.$max?.journeyProgress !== undefined) {
        doc.journeyProgress = Math.max(Number(doc.journeyProgress || 0), Number(update.$max.journeyProgress));
      }
      if (update?.$push?.journeyMilestones) {
        if (!Array.isArray(doc.journeyMilestones)) doc.journeyMilestones = [];
        doc.journeyMilestones.push(update.$push.journeyMilestones);
      }
      return doc;
    };
    (Enquiry.prototype as any).save = async function (this: IEnquiry) {
      // REAL Mongoose schema validation — throws ValidationError on any invalid enum/constraint!
      await this.validate();
      this.updatedAt = new Date();
      enquiryStore.set(String(this._id), this);
      return this;
    };
    (Enquiry.prototype as any).populate = async function (this: IEnquiry) {
      return this;
    };

    (FollowUpTask as any).find = (filter: any = {}) => {
      const matched = taskStore.filter((t) => {
        if (filter.enquiryId && String(t.enquiryId) !== String(filter.enquiryId)) return false;
        if (filter.status?.$in && !filter.status.$in.includes(t.status)) return false;
        return true;
      });
      return makeQuery(matched);
    };
    (FollowUpTask as any).findOne = () => makeQuery(null);
    (FollowUpTask.prototype as any).save = async function (this: any) {
      await this.validate();
      taskSaveCount += 1;
      const idx = taskStore.findIndex((t) => String(t._id) === String(this._id));
      if (idx >= 0) taskStore[idx] = this;
      else taskStore.push(this);
      return this;
    };

    (EnquiryActivity as any).find = (filter: any = {}) => {
      const matched = activityStore.filter((a) => {
        if (filter.enquiryId && String(a.enquiryId) !== String(filter.enquiryId)) return false;
        return true;
      });
      return makeQuery(matched);
    };
    (EnquiryActivity.prototype as any).save = async function (this: any) {
      await this.validate();
      activitySaveCount += 1;
      activityStore.push(this);
      return this;
    };

    (notificationService as any).dispatchCrmEvent = async () => undefined;
    (notificationService as any).notifyNextFollowUpScheduled = async () => undefined;
    (notificationJobService as any).scheduleJobsForTask = async () => { jobScheduleCount += 1; };
    (notificationJobService as any).rescheduleJobsForTask = async () => { jobRescheduleCount += 1; };
    (notificationJobService as any).cancelJobsForTask = async () => { jobCancelCount += 1; };
    (notificationJobService as any).cancelJobsForEnquiry = async () => { jobCancelCount += 1; };

    const service = new EnquiryService();

    // -----------------------------------------------------------------------
    // Schema & Mongoose Document Validation Checks
    // -----------------------------------------------------------------------

    await test('01. Marketing Manager assignment attribution validates via real Mongoose schema', async () => {
      const enumPath = Enquiry.schema.path('assignedByRole') as any;
      assert.ok(Array.isArray(enumPath.enumValues), 'assignedByRole schema path must retain enum validation');
      assert.ok(enumPath.enumValues.includes('MARKETING_MANAGER'), 'assignedByRole enum must include MARKETING_MANAGER');

      const doc = new Enquiry({
        name: 'New MM Lead',
        mobile: '9876500001',
        normalizedMobile: '9876500001',
        assignedTo: sa1Id,
        assignedBy: mmId,
        assignedByName: mmActor.name,
        assignedByRole: 'MARKETING_MANAGER',
        assignmentSource: 'OTHER_USER',
        assignmentType: 'INITIAL_ASSIGNMENT',
        assignmentMethod: 'MANUAL',
      });
      await doc.validate();
      assert.equal(doc.assignedByRole, 'MARKETING_MANAGER');

      // Ensure LeadAssignmentHistory schema agrees with Enquiry schema
      const histEnumPath = LeadAssignmentHistory.schema.path('assignedByRole') as any;
      assert.deepEqual(
        [...enumPath.enumValues].sort(),
        [...histEnumPath.enumValues].sort(),
        'Enquiry.assignedByRole enum must match LeadAssignmentHistory.assignedByRole enum',
      );
    });

    await test('02. Existing hydrated Marketing Manager assigned lead validates', async () => {
      const existing = makeHydratedMmEnquiry();
      await existing.validate();
      assert.equal(existing.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('16. Invalid unknown assignedByRole remains rejected by Mongoose validation', async () => {
      const invalidDoc = new Enquiry({
        name: 'Invalid Attribution Lead',
        mobile: '9876500002',
        normalizedMobile: '9876500002',
        assignedByRole: 'SUPER_HACKER' as any,
      });
      await assert.rejects(
        () => invalidDoc.validate(),
        (err: any) => {
          assert.equal(err?.name, 'ValidationError');
          assert.ok(err?.errors?.assignedByRole, 'ValidationError must target assignedByRole path');
          return true;
        },
      );
    });

    await test('17. Existing SYSTEM assignment attribution remains valid', async () => {
      const sysDoc = new Enquiry({
        name: 'System RR Lead',
        mobile: '9876500003',
        normalizedMobile: '9876500003',
        assignedBy: null,
        assignedByName: 'System',
        assignedByRole: 'SYSTEM',
        assignmentSource: 'AUTOMATIC',
        assignmentType: 'ROUND_ROBIN',
        assignmentMethod: 'ROUND_ROBIN',
      });
      await sysDoc.validate();
      assert.equal(sysDoc.assignedByRole, 'SYSTEM');
    });

    // -----------------------------------------------------------------------
    // Role-based Follow-up & Quick Activity Tests
    // -----------------------------------------------------------------------

    await test('03. Authorized Sales Agent can update follow-up on MM-assigned lead', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        { purpose: 'CALL', outcome: 'CONNECTED', notes: 'Sales agent connected', nextFollowUpDate: futureDateKey, nextFollowUpTime: futureTime },
        sa1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('04. Authorized Team Leader can update follow-up on MM-assigned lead', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        { purpose: 'CALL', outcome: 'CONNECTED', notes: 'TL follow-up update', nextFollowUpDate: futureDateKey, nextFollowUpTime: futureTime },
        tl1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('05. Authorized Manager can update follow-up on MM-assigned lead', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        { purpose: 'CALL', outcome: 'CONNECTED', notes: 'Manager follow-up update', nextFollowUpDate: futureDateKey, nextFollowUpTime: futureTime },
        mgr1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('06. Authorized Admin can update follow-up on MM-assigned lead', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        { purpose: 'CALL', outcome: 'CONNECTED', notes: 'Admin follow-up update', nextFollowUpDate: futureDateKey, nextFollowUpTime: futureTime },
        adminActor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    // -----------------------------------------------------------------------
    // All Required Outcomes & Scheduling
    // -----------------------------------------------------------------------

    await test('07 & 08. Quick Call Log & Connected & Discussed succeed', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        {
          purpose: 'CALL',
          outcome: 'CONNECTED',
          callDurationSeconds: 185,
          notes: 'Spoke about 3BHK configuration and budget',
          nextFollowUpDate: futureDateKey,
          nextFollowUpTime: futureTime,
        },
        sa1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.equal(lead.lastFollowUpOutcome, 'CONNECTED');
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('09. Details Shared succeeds', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        {
          purpose: 'WHATSAPP',
          outcome: 'DETAILS_SHARED',
          notes: 'Shared brochure and price sheet',
          nextFollowUpDate: futureDateKey,
          nextFollowUpTime: futureTime,
        },
        sa1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.equal(lead.lastFollowUpOutcome, 'DETAILS_SHARED');
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('10. No Answer succeeds', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        { purpose: 'CALL', outcome: 'NO_ANSWER', notes: 'Customer did not pick up' },
        sa1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.equal(lead.lastFollowUpOutcome, 'NO_ANSWER');
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('11. Meeting Planned succeeds', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        {
          purpose: 'CALL',
          outcome: 'MEETING_SCHEDULED',
          notes: 'Confirmed office meeting',
          meetingDetails: {
            meetingDate: futureDateKey,
            meetingTime: futureTime,
            meetingType: 'Office',
            meetingLocation: 'Sector 62 HQ',
          },
        },
        sa1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.equal(lead.lastFollowUpOutcome, 'MEETING_SCHEDULED');
      assert.equal(lead.meetingPlan?.meetingDate, futureDateKey);
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('12. Site Visit Planned succeeds', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        {
          purpose: 'CALL',
          outcome: 'SITE_VISIT_PLANNED',
          notes: 'Scheduled site visit with self',
          siteVisitDetails: {
            visitDate: futureDateKey,
            visitTime: futureTime,
            arrangement: 'SELF',
            visitLocation: 'Neuways Heights Site',
            projectName: 'Neuways Heights',
          },
        },
        sa1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.equal(lead.lastFollowUpOutcome, 'SITE_VISIT_PLANNED');
      assert.equal(lead.siteVisitPlan?.siteVisitDate, futureDateKey);
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('13. Future follow-up scheduling succeeds', async () => {
      const lead = makeHydratedMmEnquiry();
      seedInitialTask(lead._id as Types.ObjectId);
      const res = await service.logQuickActivity(
        String(lead._id),
        {
          purpose: 'CALL',
          outcome: 'CALL_BACK_REQUESTED',
          notes: 'Call back after 3 days',
          nextFollowUpDate: futureDateKey,
          nextFollowUpTime: futureTime,
        },
        sa1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 201);
      assert.ok(res.futureFollowUp, 'Future follow-up task must be created');
      assert.equal(lead.nextFollowUpTime, futureTime);
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    await test('14 & 15. Lead details editing succeeds & preserves assignedByRole === MARKETING_MANAGER', async () => {
      const lead = makeHydratedMmEnquiry();
      const res = await service.updateEnquiry(
        String(lead._id),
        { projectName: 'Neuways Grand Towers', remark: 'Verified updated requirement' },
        sa1Actor,
      );
      assert.equal(res.success, true);
      assert.equal(res.statusCode, 200);
      assert.equal(lead.projectName, 'Neuways Grand Towers');
      assert.equal(lead.remark, 'Verified updated requirement');
      assert.equal(lead.assignedByRole, 'MARKETING_MANAGER');
    });

    // -----------------------------------------------------------------------
    // RBAC & Cross-Team Isolation
    // -----------------------------------------------------------------------

    await test('18. Unauthorized cross-team Sales Agent and Manager remain denied (HTTP 403)', async () => {
      const lead = makeHydratedMmEnquiry();
      const salesRes = await service.logQuickActivity(
        String(lead._id),
        { purpose: 'CALL', outcome: 'NO_ANSWER', notes: 'Unauthorized attempt' },
        sa2Actor,
      );
      assert.equal(salesRes.success, false);
      assert.equal(salesRes.statusCode, 403);

      const mgrRes = await service.logQuickActivity(
        String(lead._id),
        { purpose: 'CALL', outcome: 'NO_ANSWER', notes: 'Cross-team manager attempt' },
        mgr2Actor,
      );
      assert.equal(mgrRes.success, false);
      assert.equal(mgrRes.statusCode, 403);
    });

    await test('19. Marketing Manager gains no additional CRM follow-up/edit permissions', async () => {
      const quickActivityGuard = requireRole('ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES');
      let nextCalled = false;
      const res1 = makeMockRes();
      quickActivityGuard({ user: mmActor } as any, res1, () => { nextCalled = true; });
      assert.equal(nextCalled, false);
      assert.equal(res1.statusCode, 403);

      const lead = makeHydratedMmEnquiry();
      const editRes = await service.updateEnquiry(
        String(lead._id),
        { projectName: 'Unauthorized MM Edit' },
        mmActor,
      );
      assert.equal(editRes.success, false);
      assert.equal(editRes.statusCode, 403);
    });

    // -----------------------------------------------------------------------
    // Partial-Write & Duplicate Prevention on Validation Failure
    // -----------------------------------------------------------------------

    await test('20. Failed validation aborts BEFORE writing FollowUpTask, EnquiryActivity, or notification jobs on repeated retries', async () => {
      const corruptLead = makeHydratedMmEnquiry({
        assignedByRole: 'CORRUPTED_UNKNOWN_ROLE' as any,
      });
      const initialTask = seedInitialTask(corruptLead._id as Types.ObjectId);
      resetCounters();

      const attempt1 = await service.logQuickActivity(
        String(corruptLead._id),
        { purpose: 'CALL', outcome: 'CONNECTED', notes: 'Attempt 1', nextFollowUpDate: futureDateKey, nextFollowUpTime: futureTime },
        sa1Actor,
      );
      const attempt2 = await service.logQuickActivity(
        String(corruptLead._id),
        { purpose: 'CALL', outcome: 'CONNECTED', notes: 'Attempt 2', nextFollowUpDate: futureDateKey, nextFollowUpTime: futureTime },
        sa1Actor,
      );

      assert.equal(attempt1.success, false);
      assert.equal(attempt1.statusCode, 500);
      assert.equal(attempt2.success, false);
      assert.equal(attempt2.statusCode, 500);
      assert.equal(taskSaveCount, 0, 'Validation failure must NOT persist or mutate any FollowUpTask');
      assert.equal(activitySaveCount, 0, 'Validation failure must NOT create any EnquiryActivity (zero duplicates on retry)');
      assert.equal(jobScheduleCount, 0, 'Validation failure must NOT schedule notification jobs');
      assert.equal(jobRescheduleCount, 0, 'Validation failure must NOT reschedule notification jobs');
      assert.equal(jobCancelCount, 0, 'Validation failure must NOT cancel notification jobs');
      assert.equal(initialTask.status, 'PENDING', 'Existing pending task must remain untouched');
    });
  } finally {
    // Restore original Mongoose methods
    (mongoose.connection as any).readyState = prevReadyState;
    (Enquiry as any).findById = origEnquiryFindById;
    (Enquiry as any).findOne = origEnquiryFindOne;
    (Enquiry as any).find = origEnquiryFind;
    (Enquiry as any).findOneAndUpdate = origEnquiryFindOneAndUpdate;
    Enquiry.prototype.save = origEnquirySave;
    Enquiry.prototype.populate = origEnquiryPopulate;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).findOne = origTaskFindOne;
    FollowUpTask.prototype.save = origTaskSave;
    (EnquiryActivity as any).find = origActivityFind;
    EnquiryActivity.prototype.save = origActivitySave;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    (DoNotContact as any).findOne = origDncFindOne;
    (notificationService as any).dispatchCrmEvent = origDispatchCrm;
    (notificationService as any).notifyNextFollowUpScheduled = origNotifyNext;
    (notificationJobService as any).scheduleJobsForTask = origScheduleJobs;
    (notificationJobService as any).rescheduleJobsForTask = origRescheduleJobs;
    (notificationJobService as any).cancelJobsForTask = origCancelJobs;
    (notificationJobService as any).cancelJobsForEnquiry = origCancelEnqJobs;
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
