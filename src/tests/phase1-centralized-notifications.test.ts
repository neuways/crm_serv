/**
 * Phase 1 Centralized Notification Architecture — Focused Test Suite
 *
 * Covers:
 * 1. Centralized hierarchical recipient resolver (Sales -> TL -> Manager -> Admin, TL -> Manager -> Admin, Manager -> Admin, Admin -> Admin only)
 * 2. Actor self-notification preservation, deduplication, inactive exclusion, cycle safety & team isolation
 * 3. Centralized role-aware route builder across all roles and fallbacks
 * 4. Centralized event dispatcher integration, idempotency, failure isolation & FCM preferences
 * 5. Zero-duplicate createFollowUp dispatch & assignment across SALES / TEAM_LEADER / MANAGER targets
 */

import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import type { Message, MulticastMessage } from 'firebase-admin/messaging';
import { User } from '../models/user.model.js';
import { Notification } from '../models/notification.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { DeviceToken } from '../models/device-token.model.js';
import { NotificationPreference } from '../models/notification-preference.model.js';
import { resolveActorAndSubjectRecipients } from '../utils/notification-hierarchy.js';
import {
  buildLeadDetailRoute,
  buildCompletedDealRoute,
  buildLeadsListRoute,
  buildRejectedLeadsRoute,
  buildActivitiesRoute,
  buildNotificationRoute
} from '../utils/notification-routes.js';
import { notificationService } from '../services/notification.service.js';
import { enquiryService } from '../services/enquiry.service.js';
import { fcmDispatchService } from '../services/fcm-dispatch.service.js';
import type { CreateEnquiryResult, SuccessEnquiryResult } from '../types/enquiry.types.js';
import {
  setFirebaseMessagingAdapterForTests,
  setFirebaseUnconfiguredForTests
} from '../config/firebase.js';

let passedTests = 0;
let totalTests = 0;

function pass(label: string) {
  passedTests++;
  totalTests++;
  console.log(`[PASS] ${label}`);
}

function assertCreatedEnquiry(
  res: CreateEnquiryResult,
  message: string
): asserts res is SuccessEnquiryResult {
  assert.strictEqual(res.success, true, message);
  assert.strictEqual(res.isDuplicate, false, message);
}

function makeChainQuery<T>(resolver: () => T) {
  const chain: any = {
    select: () => chain,
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    populate: () => chain,
    lean: () => Promise.resolve(resolver()),
    exec: () => Promise.resolve(resolver()),
    then: (res: any, rej?: any) => Promise.resolve(resolver()).then(res, rej),
    catch: (rej?: any) => Promise.resolve(resolver()).catch(rej),
    finally: (cb?: any) => Promise.resolve(resolver()).finally(cb)
  };
  return chain;
}

async function runPhase1Tests() {
  console.log('====================================================');
  console.log('Phase 1 Centralized Notification Architecture Tests');
  console.log('====================================================\n');

  // Save originals to restore cleanly at end
  const origReadyState = mongoose.connection.readyState;
  const origUserMocked = (User as any)._isMocked;
  const origNotifMocked = (Notification as any)._isMocked;
  const origDevMocked = (DeviceToken as any)._isMocked;
  const origPrefMocked = (NotificationPreference as any)._isMocked;
  const origUserFindById = User.findById;
  const origUserFind = User.find;
  const origUserFindOne = User.findOne;
  const origNotifSave = Notification.prototype.save;
  const origNotifFindOne = Notification.findOne;
  const origNotifFindById = Notification.findById;
  const origNotifFind = Notification.find;
  const origNotifUpdateOne = Notification.updateOne;
  const origEnqFindById = Enquiry.findById;
  const origEnqFindOne = Enquiry.findOne;
  const origEnqFind = Enquiry.find;
  const origEnqSave = Enquiry.prototype.save;
  const origActSave = EnquiryActivity.prototype.save;
  const origTaskSave = FollowUpTask.prototype.save;
  const origTaskFind = FollowUpTask.find;
  const origTaskCount = FollowUpTask.countDocuments;
  const origDevFind = DeviceToken.find;
  const origPrefFindOne = NotificationPreference.findOne;

  const usersStore: any[] = [];
  const notificationsStore: any[] = [];
  const enquiriesStore: any[] = [];
  const deviceTokensStore: any[] = [];
  const preferencesStore: any[] = [];
  const sentMulticasts: MulticastMessage[] = [];

  try {
    (mongoose.connection as any).readyState = 1;
    (User as any)._isMocked = true;
    (Notification as any)._isMocked = true;
    (DeviceToken as any)._isMocked = true;
    (NotificationPreference as any)._isMocked = true;

    // Hierarchy Fixtures
    const admin1Id = new Types.ObjectId();
    const admin2Id = new Types.ObjectId();
    const inactiveAdminId = new Types.ObjectId();

    const mgrAlphaId = new Types.ObjectId();
    const tlAlphaId = new Types.ObjectId();
    const salesAlphaUnderTlId = new Types.ObjectId();
    const salesAlphaDirectId = new Types.ObjectId();
    const inactiveTlAlphaId = new Types.ObjectId();
    const salesUnderInactiveTlId = new Types.ObjectId();
    const inactiveSalesId = new Types.ObjectId();

    const mgrBetaId = new Types.ObjectId();
    const tlBetaId = new Types.ObjectId();
    const salesBetaId = new Types.ObjectId();

    const orphanTlId = new Types.ObjectId();
    const cycleAId = new Types.ObjectId();
    const cycleBId = new Types.ObjectId();

    usersStore.push(
      { _id: admin1Id, id: admin1Id.toString(), name: 'Admin One', role: 'ADMIN', isActive: true },
      { _id: admin2Id, id: admin2Id.toString(), name: 'Admin Two', role: 'ADMIN', isActive: true },
      { _id: inactiveAdminId, id: inactiveAdminId.toString(), name: 'Admin Off', role: 'ADMIN', isActive: false },
      { _id: mgrAlphaId, id: mgrAlphaId.toString(), name: 'Manager Alpha', role: 'MANAGER', isActive: true },
      { _id: tlAlphaId, id: tlAlphaId.toString(), name: 'TL Alpha', role: 'TEAM_LEADER', managerId: mgrAlphaId, isActive: true, isTeamActive: true },
      { _id: salesAlphaUnderTlId, id: salesAlphaUnderTlId.toString(), name: 'Sales Under TL', role: 'SALES', managerId: tlAlphaId, isActive: true, isTeamActive: true },
      { _id: salesAlphaDirectId, id: salesAlphaDirectId.toString(), name: 'Sales Direct Mgr', role: 'SALES', managerId: mgrAlphaId, isActive: true, isTeamActive: true },
      { _id: inactiveTlAlphaId, id: inactiveTlAlphaId.toString(), name: 'TL Inactive', role: 'TEAM_LEADER', managerId: mgrAlphaId, isActive: false, isTeamActive: true },
      { _id: salesUnderInactiveTlId, id: salesUnderInactiveTlId.toString(), name: 'Sales Under Inactive TL', role: 'SALES', managerId: inactiveTlAlphaId, isActive: true, isTeamActive: true },
      { _id: inactiveSalesId, id: inactiveSalesId.toString(), name: 'Inactive Sales', role: 'SALES', managerId: tlAlphaId, isActive: false, isTeamActive: false },
      { _id: mgrBetaId, id: mgrBetaId.toString(), name: 'Manager Beta', role: 'MANAGER', isActive: true },
      { _id: tlBetaId, id: tlBetaId.toString(), name: 'TL Beta', role: 'TEAM_LEADER', managerId: mgrBetaId, isActive: true, isTeamActive: true },
      { _id: salesBetaId, id: salesBetaId.toString(), name: 'Sales Beta', role: 'SALES', managerId: tlBetaId, isActive: true, isTeamActive: true },
      { _id: orphanTlId, id: orphanTlId.toString(), name: 'Orphan TL', role: 'TEAM_LEADER', managerId: null, isActive: true, isTeamActive: true },
      { _id: cycleAId, id: cycleAId.toString(), name: 'Cycle Sales', role: 'SALES', managerId: cycleBId, isActive: true, isTeamActive: true },
      { _id: cycleBId, id: cycleBId.toString(), name: 'Cycle TL', role: 'TEAM_LEADER', managerId: cycleAId, isActive: true, isTeamActive: true }
    );

    User.findById = ((id: any) =>
      makeChainQuery(() => usersStore.find((u) => u._id.toString() === String(id)) || null)) as any;

    User.find = ((filter: any = {}) =>
      makeChainQuery(() =>
        usersStore.filter((u) => {
          if (filter.role && u.role !== filter.role) return false;
          if (filter.isActive !== undefined && u.isActive !== filter.isActive) return false;
          if (filter.managerId && u.managerId?.toString() !== filter.managerId.toString()) return false;
          return true;
        })
      )) as any;

    User.findOne = ((filter: any = {}) =>
      makeChainQuery(() =>
        usersStore.find((u) => {
          if (filter.role && u.role !== filter.role) return false;
          if (filter.isActive !== undefined && u.isActive !== filter.isActive) return false;
          return true;
        }) || null
      )) as any;

    Notification.findOne = ((filter: any = {}) =>
      makeChainQuery(() => {
        if (filter.idempotencyKey) {
          return notificationsStore.find((n) => n.idempotencyKey === filter.idempotencyKey) || null;
        }
        return null;
      })) as any;

    Notification.findById = ((id: any) =>
      makeChainQuery(() => notificationsStore.find((n) => n._id.toString() === String(id)) || null)) as any;

    Notification.find = ((filter: any = {}) =>
      makeChainQuery(() =>
        notificationsStore.filter((n) => {
          if (filter.recipient && n.recipient.toString() !== filter.recipient.toString()) return false;
          return true;
        })
      )) as any;

    Notification.updateOne = (async (filter: any, update: any) => {
      const target = notificationsStore.find((n) => n._id.toString() === String(filter._id));
      if (!target) return { modifiedCount: 0 } as any;
      if (update.$set) Object.assign(target, update.$set);
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          target[k] = (target[k] || 0) + Number(v);
        }
      }
      return { modifiedCount: 1 } as any;
    }) as any;

    Notification.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      const rec: any = {
        _id: this._id,
        recipient: this.recipient,
        userId: this.userId || this.recipient,
        sender: this.sender,
        senderName: this.senderName,
        type: this.type,
        title: this.title,
        message: this.message,
        body: this.body || this.message,
        relatedEnquiryId: this.relatedEnquiryId,
        relatedCustomerName: this.relatedCustomerName,
        relatedStage: this.relatedStage,
        entityType: this.entityType,
        entityId: this.entityId,
        priority: this.priority,
        deliveryStatus: this.deliveryStatus || 'PENDING',
        deliveryAttempts: this.deliveryAttempts || 0,
        link: this.link,
        isRead: Boolean(this.isRead),
        idempotencyKey: this.idempotencyKey || null,
        metadata: this.metadata || {},
        createdAt: new Date(),
        updatedAt: new Date()
      };
      notificationsStore.push(rec);
      return rec;
    };

    Enquiry.findById = ((id: any) =>
      makeChainQuery(() => {
        const doc = enquiriesStore.find((e) => e._id.toString() === String(id)) || null;
        if (!doc) return null;
        return {
          ...doc,
          save: async function () {
            Object.assign(doc, this);
            return doc;
          }
        };
      })) as any;
    Enquiry.findOne = (() => makeChainQuery(() => null)) as any;
    Enquiry.find = (() => makeChainQuery(() => [])) as any;
    Enquiry.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      enquiriesStore.push(this);
      return this;
    };

    EnquiryActivity.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      return this;
    };

    FollowUpTask.countDocuments = (async () => 0) as any;
    FollowUpTask.find = (() => makeChainQuery(() => [])) as any;
    FollowUpTask.prototype.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      return this;
    };

    DeviceToken.find = ((filter: any = {}) =>
      makeChainQuery(() =>
        deviceTokensStore.filter((d) => {
          if (filter.userId && d.userId.toString() !== filter.userId.toString()) return false;
          if (filter.isActive !== undefined && d.isActive !== filter.isActive) return false;
          return true;
        })
      )) as any;

    NotificationPreference.findOne = ((filter: any = {}) =>
      makeChainQuery(() =>
        preferencesStore.find((p) => p.userId.toString() === filter.userId?.toString()) || null
      )) as any;

    // -------------------------------------------------------------------------
    // SECTION 1: Centralized Hierarchical Recipient Resolver Tests
    // -------------------------------------------------------------------------
    const salesUnderTlRes = await resolveActorAndSubjectRecipients({
      actor: { id: salesAlphaUnderTlId.toString(), role: 'SALES', name: 'Sales Under TL' }
    });
    const salesUnderTlIds = new Set(salesUnderTlRes.map((r) => r.id));
    assert.deepStrictEqual(
      Array.from(salesUnderTlIds).sort(),
      [
        salesAlphaUnderTlId.toString(),
        tlAlphaId.toString(),
        mgrAlphaId.toString(),
        admin1Id.toString(),
        admin2Id.toString()
      ].sort(),
      'Sales Agent -> Acting Sales Agent + TL + Manager + Active Admins only'
    );
    assert.ok(!salesUnderTlIds.has(mgrBetaId.toString()), 'Excludes unrelated Team Beta Manager');
    assert.ok(!salesUnderTlIds.has(tlBetaId.toString()), 'Excludes unrelated Team Beta TL');
    assert.ok(!salesUnderTlIds.has(salesBetaId.toString()), 'Excludes unrelated Team Beta Sales');
    assert.ok(!salesUnderTlIds.has(inactiveAdminId.toString()), 'Excludes inactive Admin');
    pass('1A.1 Sales Agent under TL resolves Agent + TL + Manager + Active Admins without unrelated teams');

    const salesDirectRes = await resolveActorAndSubjectRecipients({
      actor: { id: salesAlphaDirectId.toString(), role: 'SALES' }
    });
    assert.deepStrictEqual(
      salesDirectRes.map((r) => r.id).sort(),
      [salesAlphaDirectId.toString(), mgrAlphaId.toString(), admin1Id.toString(), admin2Id.toString()].sort()
    );
    pass('1A.2 Direct Sales Agent under Manager resolves Agent + Manager + Active Admins');

    const tlRes = await resolveActorAndSubjectRecipients({
      actor: { id: tlAlphaId.toString(), role: 'TEAM_LEADER' }
    });
    const tlIds = tlRes.map((r) => r.id);
    assert.deepStrictEqual(
      tlIds.sort(),
      [tlAlphaId.toString(), mgrAlphaId.toString(), admin1Id.toString(), admin2Id.toString()].sort()
    );
    assert.ok(!tlIds.includes(salesAlphaUnderTlId.toString()), 'TL activity does not broadcast down to subordinate Sales agents');
    pass('1A.3 Team Leader activity resolves Acting TL + Manager + Active Admins');

    const mgrRes = await resolveActorAndSubjectRecipients({
      actor: { id: mgrAlphaId.toString(), role: 'MANAGER' }
    });
    const mgrIds = mgrRes.map((r) => r.id);
    assert.deepStrictEqual(
      mgrIds.sort(),
      [mgrAlphaId.toString(), admin1Id.toString(), admin2Id.toString()].sort()
    );
    assert.ok(!mgrIds.includes(tlAlphaId.toString()) && !mgrIds.includes(salesAlphaUnderTlId.toString()));
    pass('1A.4 Manager activity resolves Acting Manager + Active Admins only');

    const admRes = await resolveActorAndSubjectRecipients({
      actor: { id: admin1Id.toString(), role: 'ADMIN' }
    });
    assert.deepStrictEqual(
      admRes.map((r) => r.id).sort(),
      [admin1Id.toString(), admin2Id.toString()].sort()
    );
    const admOnAssignedRes = await resolveActorAndSubjectRecipients({
      actor: { id: admin1Id.toString(), role: 'ADMIN' },
      enquiry: { _id: new Types.ObjectId(), assignedTo: salesAlphaUnderTlId, managerId: tlAlphaId }
    });
    assert.deepStrictEqual(
      admOnAssignedRes.map((r) => r.id).sort(),
      [admin1Id.toString(), admin2Id.toString()].sort(),
      'Resolver defaults to Active Admins ONLY even when enquiry is assigned to a Sales Agent'
    );
    pass('1A.5 Admin activity (unassigned & ordinary assigned scope) resolves Active Admins only (including acting Admin)');

    // Actor self-inclusion + deduplication when actor === subject === supervisor
    const dedupRes = await resolveActorAndSubjectRecipients({
      actor: { id: mgrAlphaId.toString(), role: 'MANAGER' },
      enquiry: { _id: new Types.ObjectId(), assignedTo: mgrAlphaId, managerId: mgrAlphaId },
      additionalUserIds: [mgrAlphaId, admin1Id, mgrAlphaId.toString()]
    });
    assert.strictEqual(dedupRes.length, 3, 'Duplicate paths produce strictly deduplicated list');
    assert.ok(dedupRes.some((r) => r.id === mgrAlphaId.toString()), 'Acting Manager never excluded');
    pass('1A.6 Deduplication collapses overlapping actor/subject/supervisor paths cleanly');

    // Inactive intermediate TL still walks up to active Manager without notifying inactive TL
    const inactiveTlPathRes = await resolveActorAndSubjectRecipients({
      actor: { id: salesUnderInactiveTlId.toString(), role: 'SALES' }
    });
    const inactiveTlPathIds = inactiveTlPathRes.map((r) => r.id);
    assert.ok(!inactiveTlPathIds.includes(inactiveTlAlphaId.toString()), 'Inactive TL excluded');
    assert.ok(inactiveTlPathIds.includes(mgrAlphaId.toString()), 'Active Manager above inactive TL still included');
    assert.ok(inactiveTlPathIds.includes(salesUnderInactiveTlId.toString()), 'Active actor included');
    pass('1A.7 Inactive TL excluded while preserving upward traversal to active Manager');

    // Inactive actor excluded
    const inactiveActorRes = await resolveActorAndSubjectRecipients({
      actor: { id: inactiveSalesId.toString(), role: 'SALES' }
    });
    assert.ok(!inactiveActorRes.some((r) => r.id === inactiveSalesId.toString()), 'Inactive user never included as recipient');
    pass('1A.8 Inactive actor strictly excluded from recipients');

    // Missing supervisor & cyclic managerId safety
    const orphanRes = await resolveActorAndSubjectRecipients({
      actor: { id: orphanTlId.toString(), role: 'TEAM_LEADER' }
    });
    assert.deepStrictEqual(
      orphanRes.map((r) => r.id).sort(),
      [orphanTlId.toString(), admin1Id.toString(), admin2Id.toString()].sort()
    );
    const cycleRes = await resolveActorAndSubjectRecipients({
      actor: { id: cycleAId.toString(), role: 'SALES' }
    });
    assert.ok(cycleRes.some((r) => r.id === cycleAId.toString()) && cycleRes.some((r) => r.id === cycleBId.toString()));
    pass('1A.9 Missing supervisor relationships and circular managerId references terminate safely');

    // -------------------------------------------------------------------------
    // SECTION 2: Centralized Role-Aware Route Builder Tests
    // -------------------------------------------------------------------------
    const sampleLeadId = new Types.ObjectId().toString();
    assert.strictEqual(buildLeadDetailRoute('SALES', sampleLeadId), `/sales/leads/${sampleLeadId}/workflow`);
    assert.strictEqual(buildLeadDetailRoute('TEAM_LEADER', sampleLeadId), `/team-leader/leads/${sampleLeadId}/workflow`);
    assert.strictEqual(buildLeadDetailRoute('MANAGER', sampleLeadId), `/manager/leads/${sampleLeadId}/workflow`);
    assert.strictEqual(buildLeadDetailRoute('ADMIN', sampleLeadId), `/admin/leads/${sampleLeadId}/workflow`);
    assert.strictEqual(buildLeadDetailRoute('UNKNOWN_ROLE', sampleLeadId), `/leads/${sampleLeadId}/workflow`);
    pass('1B.1 Lead Detail routes match existing AppRoutes definitions across all 4 roles + fallback');

    assert.strictEqual(buildCompletedDealRoute('SALES', sampleLeadId), `/sales/completed-deals/${sampleLeadId}`);
    assert.strictEqual(buildCompletedDealRoute('TEAM_LEADER', sampleLeadId), `/team-leader/completed-deals/${sampleLeadId}`);
    assert.strictEqual(buildCompletedDealRoute('MANAGER', sampleLeadId), `/manager/completed-deals/${sampleLeadId}`);
    assert.strictEqual(buildCompletedDealRoute('ADMIN', sampleLeadId), `/admin/completed-deals/${sampleLeadId}`);
    assert.strictEqual(buildCompletedDealRoute(null, sampleLeadId), `/completed-deals/${sampleLeadId}`);
    pass('1B.2 Completed Deal routes match AppRoutes for all roles + fallback');

    assert.strictEqual(buildRejectedLeadsRoute('MANAGER'), '/manager/rejected-deals');
    assert.strictEqual(buildRejectedLeadsRoute('TEAM_LEADER'), '/team-leader/rejected-deals');
    assert.strictEqual(buildRejectedLeadsRoute('ADMIN'), '/admin/leads');
    assert.strictEqual(buildRejectedLeadsRoute('SALES'), '/sales/leads');
    assert.strictEqual(buildActivitiesRoute('SALES', { employeeId: 'u1' }), '/activities?employeeId=u1');
    assert.strictEqual(buildActivitiesRoute('ADMIN', { employeeId: 'u1' }), '/admin/activities?employeeId=u1');
    assert.strictEqual(buildLeadsListRoute('TEAM_LEADER'), '/team-leader/leads');
    assert.strictEqual(buildNotificationRoute({ role: 'MANAGER', kind: 'LEAD_DETAIL', leadId: '../hack/attempt' }), '/manager/leads');
    pass('1B.3 Fallback routes avoid non-existent destinations and block unsafe entity IDs');

    // -------------------------------------------------------------------------
    // SECTION 3: Centralized Event Dispatcher, Preferences, Idempotency & Isolation
    // -------------------------------------------------------------------------
    setFirebaseUnconfiguredForTests(false);
    setFirebaseMessagingAdapterForTests({
      send: async (_m: Message) => 'msg-single',
      sendEachForMulticast: async (msg: MulticastMessage) => {
        sentMulticasts.push(msg);
        return {
          successCount: msg.tokens.length,
          failureCount: 0,
          responses: msg.tokens.map((_t, idx) => ({ success: true, messageId: `fcm-${idx}` }))
        };
      }
    });

    // Give acting Sales Agent & TL & Manager active FCM tokens; mute TL's followUpReminder preference
    deviceTokensStore.push(
      { userId: salesAlphaUnderTlId, token: 'tok_sales_alpha_123456', platform: 'web', isActive: true },
      { userId: tlAlphaId, token: 'tok_tl_alpha_123456', platform: 'android', isActive: true },
      { userId: mgrAlphaId, token: 'tok_mgr_alpha_123456', platform: 'web', isActive: true }
    );
    preferencesStore.push({
      userId: tlAlphaId,
      pushEnabled: true,
      leadAssigned: true,
      leadReassigned: true,
      followUpReminder: false, // Muted for TL!
      taskReminder: true,
      taskOverdue: true,
      siteVisit: true,
      dealUpdates: true,
      slaEscalation: true
    });

    const leadTestId = new Types.ObjectId();
    const leadDoc: any = {
      _id: leadTestId,
      id: leadTestId.toString(),
      name: 'Arjun Kapoor',
      mobile: '9811122233',
      projectName: 'Prestige Green',
      status: 'ACTIVE',
      currentStage: 'FOLLOW_UP',
      assignedTo: salesAlphaUnderTlId,
      managerId: tlAlphaId,
      __v: 1,
      updatedAt: new Date()
    };
    enquiriesStore.push(leadDoc);

    // 3A. Dispatch LEAD_REASSIGNED to TL directly -> notifies TL + Manager + Acting Manager/Admin + Active Admins with role-specific routes
    notificationsStore.length = 0;
    sentMulticasts.length = 0;
    await notificationService.dispatchCrmEvent({
      eventType: 'LEAD_REASSIGNED',
      actor: { id: mgrAlphaId.toString(), name: 'Manager Alpha', role: 'MANAGER' },
      enquiry: leadDoc,
      payload: {
        isReassignment: true,
        isSameAgent: false,
        assigneeId: tlAlphaId.toString(),
        assigneeName: 'TL Alpha',
        assigneeRole: 'TEAM_LEADER',
        previousAssigneeName: 'Sales Under TL',
        assignmentVersion: 2
      }
    });
    await fcmDispatchService.waitForIdle();

    const tlAssignNotif = notificationsStore.find((n) => n.recipient.toString() === tlAlphaId.toString());
    const mgrAssignNotif = notificationsStore.find((n) => n.recipient.toString() === mgrAlphaId.toString());
    const admAssignNotif = notificationsStore.find((n) => n.recipient.toString() === admin1Id.toString());
    assert.ok(tlAssignNotif && tlAssignNotif.link === `/team-leader/leads/${leadTestId}/workflow`, 'TL gets /team-leader link');
    assert.ok(mgrAssignNotif && mgrAssignNotif.link === `/manager/leads/${leadTestId}/workflow`, 'Acting Manager gets own notification & /manager link');
    assert.ok(admAssignNotif && admAssignNotif.link === `/admin/leads/${leadTestId}/workflow`, 'Admin gets /admin link');
    assert.ok(!notificationsStore.some((n) => n.recipient.toString() === salesAlphaUnderTlId.toString()), 'Previous Sales Agent excluded from reassignment away');
    assert.ok(sentMulticasts.some((m) => m.tokens.includes('tok_mgr_alpha_123456')), 'Acting Manager received FCM push');
    assert.ok(sentMulticasts.some((m) => m.tokens.includes('tok_tl_alpha_123456')), 'TL received FCM push');
    pass('1C.1 LEAD_REASSIGNED notifies TL/Manager/Admin hierarchy with role-aware routes & actor FCM push');

    // 3B. Idempotency check on re-dispatch
    const countBeforeRetry = notificationsStore.length;
    await notificationService.dispatchCrmEvent({
      eventType: 'LEAD_REASSIGNED',
      actor: { id: mgrAlphaId.toString(), name: 'Manager Alpha', role: 'MANAGER' },
      enquiry: leadDoc,
      payload: {
        isReassignment: true,
        isSameAgent: false,
        assigneeId: tlAlphaId.toString(),
        assigneeName: 'TL Alpha',
        assigneeRole: 'TEAM_LEADER',
        assignmentVersion: 2
      }
    });
    assert.strictEqual(notificationsStore.length, countBeforeRetry, 'Duplicate dispatch prevented via idempotencyKey');
    pass('1C.2 Idempotency prevents duplicate notifications across retries');

    // 3C. Preferences respected for actor/hierarchy pushes during follow-up scheduling
    notificationsStore.length = 0;
    sentMulticasts.length = 0;
    const followUpRes = await enquiryService.createFollowUp(
      leadTestId.toString(),
      {
        purpose: 'CALL',
        followUpDate: '2026-12-10',
        followUpTime: '10:30',
        notes: 'Scheduled next call cleanly',
        outcome: 'CALL_BACK_REQUESTED',
        nextFollowUpDate: '2026-12-12',
        nextFollowUpTime: '11:00'
      },
      { id: salesAlphaUnderTlId.toString(), email: 's@test.local', name: 'Sales Under TL', role: 'SALES' }
    );
    await fcmDispatchService.waitForIdle();
    assert.strictEqual(followUpRes.success, true);

    const salesFupCount = notificationsStore.filter((n) => n.recipient.toString() === salesAlphaUnderTlId.toString()).length;
    const tlFupNotif = notificationsStore.find((n) => n.recipient.toString() === tlAlphaId.toString());
    const mgrFupCount = notificationsStore.filter((n) => n.recipient.toString() === mgrAlphaId.toString()).length;
    const adm1FupCount = notificationsStore.filter((n) => n.recipient.toString() === admin1Id.toString()).length;
    assert.strictEqual(salesFupCount, 1, 'Acting Sales receives exactly 1 notification');
    assert.strictEqual(mgrFupCount, 1, 'Manager receives exactly 1 notification');
    assert.strictEqual(adm1FupCount, 1, 'Admin receives exactly 1 notification (no duplicate FOLLOW_UP_CREATED + NEXT_FOLLOW_UP_SCHEDULED)');
    assert.strictEqual(tlFupNotif?.deliveryStatus, 'SKIPPED_PREF', 'TL muted followUpReminder preference skips FCM while retaining in-app record');
    assert.ok(sentMulticasts.some((m) => m.tokens.includes('tok_sales_alpha_123456')), 'Acting Sales receives FCM push');
    assert.ok(!sentMulticasts.some((m) => m.tokens.includes('tok_tl_alpha_123456')), 'Muted TL did not receive FCM push');
    pass('1C.3 createFollowUp emits single hierarchical notification per recipient and respects NotificationPreference');

    // 3D. Per-recipient failure isolation + log safety check
    notificationsStore.length = 0;
    const capturedErrorLogs: string[] = [];
    const origConsoleErr = console.error;
    const origCreateNotif = notificationService.createNotification.bind(notificationService);
    console.error = (...args: any[]) => {
      capturedErrorLogs.push(args.map(String).join(' '));
    };
    (notificationService as any).createNotification = async (input: any) => {
      if (input.recipient.toString() === tlAlphaId.toString()) {
        throw new Error('Simulated per-recipient write error');
      }
      return origCreateNotif(input);
    };

    try {
      await notificationService.dispatchCrmEvent({
        eventType: 'REMARK_ADDED',
        actor: { id: salesAlphaUnderTlId.toString(), name: 'Sales Under TL', role: 'SALES' },
        enquiry: leadDoc,
        payload: { snippet: 'Urgent pricing review', activityId: new Types.ObjectId().toString() }
      });
      await fcmDispatchService.waitForIdle();
    } finally {
      (notificationService as any).createNotification = origCreateNotif;
      console.error = origConsoleErr;
    }

    assert.ok(notificationsStore.some((n) => n.recipient.toString() === salesAlphaUnderTlId.toString()), 'Actor delivered');
    assert.ok(notificationsStore.some((n) => n.recipient.toString() === mgrAlphaId.toString()), 'Manager delivered despite TL error');
    assert.ok(notificationsStore.some((n) => n.recipient.toString() === admin1Id.toString()), 'Admin delivered despite TL error');
    assert.ok(
      capturedErrorLogs.every((line) => !line.includes('tok_') && !line.includes('PRIVATE KEY')),
      'No FCM tokens or private secrets leaked in logs'
    );
    pass('1C.4 Recipient failure isolation protects peer recipients without leaking tokens/secrets');

    // 3E. NEXT_FOLLOW_UP_SCHEDULED via TL, Manager, Admin (assigned & unassigned) + missing date/time guard
    notificationsStore.length = 0;
    await notificationService.notifyNextFollowUpScheduled({
      actor: { id: tlAlphaId.toString(), name: 'TL Alpha', role: 'TEAM_LEADER' },
      enquiry: leadDoc,
      followUpId: new Types.ObjectId().toString(),
      purpose: 'CALL',
      nextFollowUpDate: '2026-12-18',
      nextFollowUpTime: '15:30',
      notes: 'TL follow-up'
    });
    const nfTlSet = new Set(notificationsStore.map((n) => n.recipient.toString()));
    assert.deepStrictEqual(
      Array.from(nfTlSet).sort(),
      [salesAlphaUnderTlId.toString(), tlAlphaId.toString(), mgrAlphaId.toString(), admin1Id.toString(), admin2Id.toString()].sort()
    );
    assert.ok(
      notificationsStore.find((n) => n.recipient.toString() === tlAlphaId.toString())?.message.includes('TL Alpha (Team Leader)'),
      'Team Leader role formatted cleanly'
    );

    notificationsStore.length = 0;
    const unassignedLeadDoc = {
      _id: new Types.ObjectId(),
      name: 'Unassigned Prospect',
      projectName: 'Skyline',
      currentStage: 'FOLLOW_UP',
      assignedTo: null,
      __v: 1
    };
    await notificationService.notifyNextFollowUpScheduled({
      actor: { id: admin1Id.toString(), name: 'Admin One', role: 'ADMIN' },
      enquiry: unassignedLeadDoc,
      followUpId: new Types.ObjectId().toString(),
      purpose: 'CALL',
      nextFollowUpDate: '2026-12-19',
      nextFollowUpTime: '11:00'
    });
    assert.deepStrictEqual(
      notificationsStore.map((n) => n.recipient.toString()).sort(),
      [admin1Id.toString(), admin2Id.toString()].sort(),
      'Admin action on unassigned lead notifies Active Admins only'
    );

    const countBeforeEmptyNf = notificationsStore.length;
    await notificationService.notifyNextFollowUpScheduled({
      actor: { id: salesAlphaUnderTlId.toString(), name: 'Sales Under TL', role: 'SALES' },
      enquiry: leadDoc,
      followUpId: new Types.ObjectId().toString(),
      nextFollowUpDate: '',
      nextFollowUpTime: '11:00'
    });
    assert.strictEqual(notificationsStore.length, countBeforeEmptyNf, 'Missing nextFollowUpDate creates 0 notifications');
    pass('1C.5 NEXT_FOLLOW_UP_SCHEDULED obeys hierarchy, Team Leader label formatting, Admin-only unassigned rule & date guard');

    // 3F. NEW_LEAD_CREATED (Sales self-create + Admin->Manager direct assignment)
    notificationsStore.length = 0;
    const selfLead = await enquiryService.createEnquiry(
      {
        name: 'Deepak Verma',
        mobile: '9822211100',
        projectName: 'Emerald Vista'
      },
      { id: salesAlphaUnderTlId.toString(), email: 's@test.local', name: 'Sales Under TL', role: 'SALES' }
    );
    assertCreatedEnquiry(selfLead, 'Self-created lead must succeed');
    const createdSelfEnquiry = selfLead.enquiry;
    const createdLeadRecipients = new Set(notificationsStore.map((n) => n.recipient.toString()));
    assert.deepStrictEqual(
      Array.from(createdLeadRecipients).sort(),
      [salesAlphaUnderTlId.toString(), tlAlphaId.toString(), mgrAlphaId.toString(), admin1Id.toString(), admin2Id.toString()].sort()
    );
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === admin1Id.toString())?.link,
      `/admin/leads/${createdSelfEnquiry._id}/workflow`
    );
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === tlAlphaId.toString())?.link,
      `/team-leader/leads/${createdSelfEnquiry._id}/workflow`
    );

    notificationsStore.length = 0;
    const mgrAssignedLeadId = new Types.ObjectId();
    await notificationService.dispatchCrmEvent({
      eventType: 'NEW_LEAD_CREATED',
      actor: { id: admin1Id.toString(), name: 'Admin One', role: 'ADMIN' },
      enquiry: { _id: mgrAssignedLeadId, name: 'Neha Sharma', projectName: 'Horizon', currentStage: 'FOLLOW_UP', assignedTo: mgrAlphaId },
      payload: { assignedToId: mgrAlphaId.toString(), assigneeName: 'Manager Alpha', assigneeRole: 'MANAGER' }
    });
    assert.deepStrictEqual(
      notificationsStore.map((n) => n.recipient.toString()).sort(),
      [mgrAlphaId.toString(), admin1Id.toString(), admin2Id.toString()].sort(),
      'Admin assigning new lead to Manager notifies Manager + Active Admins only'
    );
    pass('1C.6 NEW_LEAD_CREATED routes through centralized dispatcher for Sales & Manager targets with role-aware links');

    // 3G. DEAL_DONE, SITE_VISIT_SCHEDULED, WORK_REPORT_SUBMITTED role links & actor self-notification
    notificationsStore.length = 0;
    await notificationService.dispatchCrmEvent({
      eventType: 'DEAL_DONE',
      actor: { id: tlAlphaId.toString(), name: 'TL Alpha', role: 'TEAM_LEADER' },
      enquiry: leadDoc,
      payload: { project: 'Prestige Green' }
    });
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === admin1Id.toString())?.link,
      `/admin/completed-deals/${leadTestId}`
    );
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === mgrAlphaId.toString())?.link,
      `/manager/completed-deals/${leadTestId}`
    );
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === tlAlphaId.toString())?.link,
      `/team-leader/completed-deals/${leadTestId}`
    );
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === salesAlphaUnderTlId.toString())?.link,
      `/sales/completed-deals/${leadTestId}`
    );

    notificationsStore.length = 0;
    await notificationService.dispatchCrmEvent({
      eventType: 'WORK_REPORT_SUBMITTED',
      actor: { id: salesAlphaUnderTlId.toString(), name: 'Sales Under TL', role: 'SALES' },
      enquiry: null as any,
      payload: { activityId: new Types.ObjectId().toString(), period: 'today', summaryNotes: 'Reviewed 8 leads' }
    });
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === salesAlphaUnderTlId.toString())?.link,
      `/activities?employeeId=${salesAlphaUnderTlId.toString()}`
    );
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === admin1Id.toString())?.link,
      `/admin/activities?employeeId=${salesAlphaUnderTlId.toString()}`
    );
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === tlAlphaId.toString())?.link,
      `/team-leader/activities?employeeId=${salesAlphaUnderTlId.toString()}`
    );
    assert.strictEqual(
      notificationsStore.find((n) => n.recipient.toString() === mgrAlphaId.toString())?.link,
      `/manager/activities?employeeId=${salesAlphaUnderTlId.toString()}`
    );
    await fcmDispatchService.waitForIdle();
    pass('1C.7 DEAL_DONE and WORK_REPORT_SUBMITTED deliver to acting hierarchy with role-specific links');

    // 3H. Ordinary Admin-performed activities on an assigned lead -> STRICTLY Admin only (no Sales/TL/Manager)
    const ordinaryAdminEvents = [
      {
        eventType: 'REMARK_ADDED' as const,
        payload: { snippet: 'Admin internal note', activityId: new Types.ObjectId().toString() }
      },
      {
        eventType: 'STATUS_CHANGED' as const,
        payload: { currentStatus: 'ACTIVE', newStatus: 'CLOSED', statusVersion: 99 }
      },
      {
        eventType: 'STAGE_ADVANCED' as const,
        payload: {}
      },
      {
        eventType: 'LEAD_QUALIFIED' as const,
        payload: { calculatedScore: 85, priority: 'HOT', scoreLabel: 'Strong', qualifyVersion: 99 }
      },
      {
        eventType: 'FOLLOW_UP_CREATED' as const,
        payload: { purpose: 'CALL', followUpDate: '2026-12-20', followUpId: new Types.ObjectId().toString() }
      },
      {
        eventType: 'HIERARCHICAL_ACTIVITY' as const,
        payload: { activityId: new Types.ObjectId().toString(), outcome: 'CONNECTED', purpose: 'CALL', note: 'Admin check' }
      },
      {
        eventType: 'TASK_COMPLETED' as const,
        payload: { taskId: new Types.ObjectId().toString(), purpose: 'CALL' }
      }
    ];

    for (const evt of ordinaryAdminEvents) {
      notificationsStore.length = 0;
      await notificationService.dispatchCrmEvent({
        eventType: evt.eventType,
        actor: { id: admin1Id.toString(), name: 'Admin One', role: 'ADMIN' },
        enquiry: leadDoc, // Assigned to salesAlphaUnderTlId under tlAlphaId -> mgrAlphaId
        payload: evt.payload
      });
      const recIds = notificationsStore.map((n) => n.recipient.toString()).sort();
      assert.deepStrictEqual(
        recIds,
        [admin1Id.toString(), admin2Id.toString()].sort(),
        `Ordinary Admin activity ${evt.eventType} must notify Active Admins ONLY (actual=${JSON.stringify(recIds)})`
      );
    }
    await fcmDispatchService.waitForIdle();
    pass('1C.8 Ordinary Admin-performed activities on assigned lead strictly notify Active Admins only');

    console.log('\n====================================================');
    console.log(`Phase 1 Suite Summary: ${passedTests} / ${totalTests} passed`);
    console.log('====================================================\n');
  } finally {
    fcmDispatchService.clearPendingTimers();
    setFirebaseMessagingAdapterForTests(null);
    setFirebaseUnconfiguredForTests(false);
    (mongoose.connection as any).readyState = origReadyState;
    (User as any)._isMocked = origUserMocked;
    (Notification as any)._isMocked = origNotifMocked;
    (DeviceToken as any)._isMocked = origDevMocked;
    (NotificationPreference as any)._isMocked = origPrefMocked;
    User.findById = origUserFindById;
    User.find = origUserFind;
    User.findOne = origUserFindOne;
    Notification.prototype.save = origNotifSave;
    Notification.findOne = origNotifFindOne;
    Notification.findById = origNotifFindById;
    Notification.find = origNotifFind;
    Notification.updateOne = origNotifUpdateOne;
    Enquiry.findById = origEnqFindById;
    Enquiry.findOne = origEnqFindOne;
    Enquiry.find = origEnqFind;
    Enquiry.prototype.save = origEnqSave;
    EnquiryActivity.prototype.save = origActSave;
    FollowUpTask.prototype.save = origTaskSave;
    FollowUpTask.find = origTaskFind;
    FollowUpTask.countDocuments = origTaskCount;
    DeviceToken.find = origDevFind;
    NotificationPreference.findOne = origPrefFindOne;
  }
}

runPhase1Tests().catch((err) => {
  console.error('[FAIL] phase1-centralized-notifications.test.ts failed:', err);
  process.exit(1);
});
