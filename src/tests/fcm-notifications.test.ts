import http from 'node:http';
import { Types } from 'mongoose';
import { BatchResponse, Message, MulticastMessage } from 'firebase-admin/messaging';
import { createApp } from '../app.js';
import {
  setFirebaseMessagingAdapterForTests,
  setFirebaseUnconfiguredForTests
} from '../config/firebase.js';
import { DeviceToken } from '../models/device-token.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { Notification } from '../models/notification.model.js';
import { NotificationPreference } from '../models/notification-preference.model.js';
import { RefreshToken } from '../models/refresh-token.model.js';
import { User } from '../models/user.model.js';
import { authService } from '../services/auth.service.js';
import { fcmDispatchService } from '../services/fcm-dispatch.service.js';
import { notificationSchedulerService } from '../services/notification-scheduler.service.js';
import { notificationService } from '../services/notification.service.js';
import { userService } from '../services/user.service.js';

type DocRecord = Record<string, any>;

const toComparable = (value: unknown): unknown => {
  if (value instanceof Types.ObjectId) return value.toString();
  if (value instanceof Date) return value.getTime();
  return value;
};

const matchesCondition = (fieldVal: unknown, cond: unknown): boolean => {
  if (
    cond &&
    typeof cond === 'object' &&
    !(cond instanceof Types.ObjectId) &&
    !(cond instanceof Date) &&
    !Array.isArray(cond)
  ) {
    const op = cond as Record<string, unknown>;
    if ('$ne' in op) return toComparable(fieldVal) !== toComparable(op.$ne);
    if ('$in' in op && Array.isArray(op.$in)) {
      const target = toComparable(fieldVal);
      return op.$in.some((item) => toComparable(item) === target);
    }
    if ('$lt' in op) return fieldVal !== null && fieldVal !== undefined && Number(toComparable(fieldVal)) < Number(toComparable(op.$lt));
    if ('$lte' in op) return fieldVal !== null && fieldVal !== undefined && Number(toComparable(fieldVal)) <= Number(toComparable(op.$lte));
    if ('$gt' in op) return fieldVal !== null && fieldVal !== undefined && Number(toComparable(fieldVal)) > Number(toComparable(op.$gt));
    if ('$gte' in op) return fieldVal !== null && fieldVal !== undefined && Number(toComparable(fieldVal)) >= Number(toComparable(op.$gte));
  }
  return toComparable(fieldVal) === toComparable(cond);
};

const matchesFilter = (doc: DocRecord, filter: Record<string, unknown> = {}): boolean => {
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    if (key === '$or' && Array.isArray(value)) {
      if (!value.some((branch) => matchesFilter(doc, branch as Record<string, unknown>))) {
        return false;
      }
      continue;
    }
    if (!matchesCondition(doc[key], value)) {
      return false;
    }
  }
  return true;
};

const applyUpdate = (doc: DocRecord, update: Record<string, any>): void => {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      doc[k] = v;
    }
  }
  if (update.$addToSet) {
    for (const [k, v] of Object.entries(update.$addToSet)) {
      const existingArr = Array.isArray(doc[k]) ? [...doc[k]] : [];
      const additions =
        v && typeof v === 'object' && Array.isArray((v as any).$each) ? (v as any).$each : [v];
      for (const item of additions) {
        if (!existingArr.includes(item)) existingArr.push(item);
      }
      doc[k] = existingArr;
    }
  }
  doc.updatedAt = new Date();
};

const makeChainableQuery = <T>(resolver: () => T | Promise<T>) => {
  let limitCount: number | null = null;
  let skipCount = 0;
  let sortSpec: Record<string, number> | null = null;

  const exec = async (): Promise<any> => {
    const res = await resolver();
    if (!Array.isArray(res)) return res;
    let out = [...res];
    if (sortSpec) {
      const entries = Object.entries(sortSpec);
      out.sort((a: any, b: any) => {
        for (const [k, dir] of entries) {
          const av = toComparable(a[k]) as any;
          const bv = toComparable(b[k]) as any;
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    if (skipCount > 0) out = out.slice(skipCount);
    if (limitCount !== null) out = out.slice(0, limitCount);
    return out;
  };

  const chain: any = {
    select: () => chain,
    lean: () => chain,
    populate: () => chain,
    sort: (spec: Record<string, number>) => {
      sortSpec = spec;
      return chain;
    },
    skip: (n: number) => {
      skipCount = n;
      return chain;
    },
    limit: (n: number) => {
      limitCount = n;
      return chain;
    },
    exec: () => exec(),
    then: (onFulfilled: any, onRejected: any) => exec().then(onFulfilled, onRejected),
    catch: (onRejected?: any) => exec().catch(onRejected),
    finally: (onFinally?: any) => exec().finally(onFinally)
  };
  return chain;
};

async function runFcmTests(): Promise<void> {
  console.log('====================================================');
  console.log('Starting Backend FCM Push Notification Test Suite');
  console.log('====================================================\n');

  let passed = 0;
  let failed = 0;

  const assert = (condition: boolean, name: string, detail?: string): void => {
    if (condition) {
      console.log(`[PASS] ${name}`);
      passed += 1;
    } else {
      console.error(`[FAIL] ${name}${detail ? ` - ${detail}` : ''}`);
      failed += 1;
    }
  };

  // In-memory stores
  const users = new Map<string, DocRecord>();
  const notifications: DocRecord[] = [];
  const deviceTokens: DocRecord[] = [];
  const preferences: DocRecord[] = [];
  const enquiries: DocRecord[] = [];
  const tasks: DocRecord[] = [];

  const adminId = new Types.ObjectId();
  const managerId = new Types.ObjectId();
  const salesId = new Types.ObjectId();
  const otherSalesId = new Types.ObjectId();
  const inactiveSalesId = new Types.ObjectId();
  const rateLimitUserId = new Types.ObjectId();

  const seedUsers = [
    {
      _id: adminId,
      id: adminId.toString(),
      name: 'Admin One',
      email: 'admin@neuways.test',
      role: 'ADMIN',
      isActive: true
    },
    {
      _id: managerId,
      id: managerId.toString(),
      name: 'Manager One',
      email: 'manager@neuways.test',
      role: 'MANAGER',
      isActive: true
    },
    {
      _id: salesId,
      id: salesId.toString(),
      name: 'Sales One',
      email: 'sales1@neuways.test',
      role: 'SALES',
      managerId,
      isActive: true
    },
    {
      _id: otherSalesId,
      id: otherSalesId.toString(),
      name: 'Sales Two',
      email: 'sales2@neuways.test',
      role: 'SALES',
      managerId,
      isActive: true
    },
    {
      _id: inactiveSalesId,
      id: inactiveSalesId.toString(),
      name: 'Inactive Agent',
      email: 'inactive@neuways.test',
      role: 'SALES',
      isActive: false
    },
    {
      _id: rateLimitUserId,
      id: rateLimitUserId.toString(),
      name: 'Rate Limit User',
      email: 'ratelimit@neuways.test',
      role: 'SALES',
      isActive: true
    }
  ];
  for (const u of seedUsers) users.set(u.id, u);

  // Save originals to restore cleanly at end of test
  const origUserFindById = User.findById;
  const origUserFind = User.find;
  const origUserSave = (User as any).prototype.save;
  const origNotifSave = Notification.prototype.save;
  const origNotifFindOne = Notification.findOne;
  const origNotifFindById = Notification.findById;
  const origNotifFind = Notification.find;
  const origNotifCount = Notification.countDocuments;
  const origNotifUpdateOne = Notification.updateOne;
  const origDevFindOneAndUpdate = DeviceToken.findOneAndUpdate;
  const origDevUpdateMany = DeviceToken.updateMany;
  const origDevFind = DeviceToken.find;
  const origDevFindOne = DeviceToken.findOne;
  const origPrefFindOne = NotificationPreference.findOne;
  const origPrefFindOneAndUpdate = NotificationPreference.findOneAndUpdate;
  const origEnqFind = Enquiry.find;
  const origTaskFind = FollowUpTask.find;
  const origRefreshUpdateMany = RefreshToken.updateMany;

  // Patch models in-memory
  (User as any)._isMocked = true;
  (User as any).findById = (id: unknown) =>
    makeChainableQuery(() => users.get(String(id)) || null);
  (User as any).find = (filter: Record<string, unknown> = {}) =>
    makeChainableQuery(() => Array.from(users.values()).filter((u) => matchesFilter(u, filter)));

  (Notification as any)._isMocked = true;
  (Notification as any).prototype.save = async function (this: any) {
    if (!this._id) this._id = new Types.ObjectId();
    const now = new Date();
    const record: DocRecord = {
      _id: this._id,
      recipient: this.recipient,
      userId: this.userId || this.recipient,
      sender: this.sender ?? null,
      senderName: this.senderName || 'System',
      type: this.type,
      title: this.title,
      message: this.message,
      body: this.body || this.message,
      relatedEnquiryId: this.relatedEnquiryId ?? null,
      relatedCustomerName: this.relatedCustomerName ?? null,
      relatedStage: this.relatedStage ?? null,
      entityType: this.entityType ?? (this.relatedEnquiryId ? 'ENQUIRY' : 'SYSTEM'),
      entityId: this.entityId ?? this.relatedEnquiryId ?? null,
      priority: this.priority || 'NORMAL',
      deliveryStatus: this.deliveryStatus || 'PENDING',
      deliveryAttempts: this.deliveryAttempts ?? 0,
      nextRetryAt: this.nextRetryAt ?? null,
      lastDeliveryError: this.lastDeliveryError ?? null,
      fcmMessageIds: this.fcmMessageIds ?? [],
      link: this.link ?? null,
      isRead: Boolean(this.isRead),
      readAt: this.readAt ?? null,
      idempotencyKey: this.idempotencyKey ?? null,
      metadata: this.metadata || {},
      createdAt: this.createdAt || now,
      updatedAt: now
    };
    record.save = async () => {
      record.updatedAt = new Date();
      return record;
    };
    const existingIdx = notifications.findIndex((n) => n._id.toString() === record._id.toString());
    if (existingIdx >= 0) {
      notifications[existingIdx] = Object.assign(notifications[existingIdx], record);
    } else {
      notifications.push(record);
    }
    return record;
  };
  (Notification as any).findOne = (filter: Record<string, unknown>) =>
    makeChainableQuery(() => notifications.find((n) => matchesFilter(n, filter)) || null);
  (Notification as any).findById = (id: unknown) =>
    makeChainableQuery(() => notifications.find((n) => n._id.toString() === String(id)) || null);
  (Notification as any).find = (filter: Record<string, unknown> = {}) =>
    makeChainableQuery(() => notifications.filter((n) => matchesFilter(n, filter)));
  (Notification as any).countDocuments = async (filter: Record<string, unknown> = {}) =>
    notifications.filter((n) => matchesFilter(n, filter)).length;
  (Notification as any).updateOne = async (filter: Record<string, unknown>, update: Record<string, any>) => {
    const doc = notifications.find((n) => matchesFilter(n, filter));
    if (!doc) return { modifiedCount: 0 };
    applyUpdate(doc, update);
    return { modifiedCount: 1 };
  };

  (DeviceToken as any)._isMocked = true;
  (DeviceToken as any).findOneAndUpdate = async (
    filter: Record<string, unknown>,
    update: Record<string, any>
  ) => {
    let doc = deviceTokens.find((d) => matchesFilter(d, filter));
    if (!doc) {
      doc = {
        _id: new Types.ObjectId(),
        createdAt: new Date(),
        updatedAt: new Date()
      };
      deviceTokens.push(doc);
    }
    applyUpdate(doc, update);
    return doc;
  };
  (DeviceToken as any).updateMany = async (
    filter: Record<string, unknown>,
    update: Record<string, any>
  ) => {
    let modifiedCount = 0;
    for (const d of deviceTokens) {
      if (matchesFilter(d, filter)) {
        applyUpdate(d, update);
        modifiedCount += 1;
      }
    }
    return { modifiedCount };
  };
  (DeviceToken as any).find = (filter: Record<string, unknown> = {}) =>
    makeChainableQuery(() => deviceTokens.filter((d) => matchesFilter(d, filter)));
  (DeviceToken as any).findOne = (filter: Record<string, unknown> = {}) =>
    makeChainableQuery(() => deviceTokens.find((d) => matchesFilter(d, filter)) || null);

  (NotificationPreference as any)._isMocked = true;
  (NotificationPreference as any).findOne = (filter: Record<string, unknown>) =>
    makeChainableQuery(() => preferences.find((p) => matchesFilter(p, filter)) || null);
  (NotificationPreference as any).findOneAndUpdate = async (
    filter: Record<string, unknown>,
    update: Record<string, any>
  ) => {
    const existing = preferences.find((p) => matchesFilter(p, filter));
    if (existing) {
      applyUpdate(existing, update);
      return existing;
    }
    const created: DocRecord = {
      _id: new Types.ObjectId(),
      pushEnabled: true,
      leadAssigned: true,
      leadReassigned: true,
      followUpReminder: true,
      taskReminder: true,
      taskOverdue: true,
      siteVisit: true,
      dealUpdates: true,
      slaEscalation: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...(update.$setOnInsert || {})
    };
    preferences.push(created);
    applyUpdate(created, update);
    return created;
  };

  (Enquiry as any).find = (filter: Record<string, unknown> = {}) =>
    makeChainableQuery(() => enquiries.filter((e) => matchesFilter(e, filter)));
  (FollowUpTask as any).find = (filter: Record<string, unknown> = {}) =>
    makeChainableQuery(() => tasks.filter((t) => matchesFilter(t, filter)));
  (RefreshToken as any).updateMany = async () => ({ modifiedCount: 0 });

  const sentMulticastPayloads: MulticastMessage[] = [];
  let multicastResponder: (msg: MulticastMessage) => Promise<BatchResponse> = async (msg) => ({
    successCount: msg.tokens.length,
    failureCount: 0,
    responses: msg.tokens.map((_t, idx) => ({
      success: true,
      messageId: `fcm-msg-${Date.now()}-${idx}`
    }))
  });

  const app = createApp();
  let server: http.Server | undefined;
  let baseUrl = '';

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server?.address();
      if (addr && typeof addr !== 'string') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });

  const requestJson = async (
    method: string,
    path: string,
    token?: string,
    body?: unknown
  ): Promise<{ status: number; json: any; headers: Headers }> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json, headers: res.headers };
  };

  const salesToken = authService.generateToken({
    id: salesId.toString(),
    email: 'sales1@neuways.test',
    role: 'SALES'
  });
  const otherSalesToken = authService.generateToken({
    id: otherSalesId.toString(),
    email: 'sales2@neuways.test',
    role: 'SALES'
  });
  const adminToken = authService.generateToken({
    id: adminId.toString(),
    email: 'admin@neuways.test',
    role: 'ADMIN'
  });
  const rateLimitToken = authService.generateToken({
    id: rateLimitUserId.toString(),
    email: 'ratelimit@neuways.test',
    role: 'SALES'
  });

  try {
    // 1. Graceful UNCONFIGURED Firebase behavior before adapter is configured
    setFirebaseMessagingAdapterForTests(null);
    setFirebaseUnconfiguredForTests(true);
    await requestJson('POST', '/api/v1/notifications/register-device', salesToken, {
      token: 'unconfigured_token_123456',
      platform: 'web',
      deviceId: 'dev-unconf'
    });
    const unconfNotif = await notificationService.createNotification({
      recipient: salesId,
      type: 'NEW_LEAD_ASSIGNED',
      title: 'Lead Assigned',
      message: 'You have been assigned lead Rahul Verma.'
    });
    await fcmDispatchService.waitForIdle();
    const storedUnconf = notifications.find((n) => n._id.toString() === unconfNotif?._id.toString());
    assert(
      storedUnconf?.deliveryStatus === 'UNCONFIGURED',
      'Unconfigured Firebase saves in-app notification with deliveryStatus=UNCONFIGURED'
    );

    // Enable mocked Firebase messaging adapter
    setFirebaseUnconfiguredForTests(false);
    setFirebaseMessagingAdapterForTests({
      send: async (_msg: Message) => 'single-id-1',
      sendEachForMulticast: async (msg: MulticastMessage) => {
        sentMulticastPayloads.push(msg);
        return multicastResponder(msg);
      }
    });

    // 2. Multi-device registration (Web, Android, iOS), deduplication, rotation, validation
    const rWeb = await requestJson('POST', '/api/v1/notifications/register-device', salesToken, {
      token: 'web_token_sales1_alpha_12345',
      platform: 'web',
      deviceId: 'chrome-win-1',
      deviceName: 'Chrome Desktop'
    });
    const rAndroid = await requestJson('POST', '/api/v1/notifications/register-device', salesToken, {
      token: 'android_token_sales1_beta_12345',
      platform: 'android',
      deviceId: 'pixel-9-pro',
      deviceName: 'Pixel 9 Pro'
    });
    const rIos = await requestJson('POST', '/api/v1/notifications/register-device', salesToken, {
      token: 'ios_token_sales1_gamma_12345',
      platform: 'ios',
      deviceId: 'iphone-16',
      deviceName: 'iPhone 16'
    });
    assert(
      rWeb.status === 200 && rAndroid.status === 200 && rIos.status === 200,
      'User can register Web, Android, and iOS devices simultaneously'
    );

    // Duplicate registration of same token should upsert rather than duplicate
    const countBeforeDup = deviceTokens.length;
    await requestJson('POST', '/api/v1/notifications/register-device', salesToken, {
      token: 'web_token_sales1_alpha_12345',
      platform: 'web',
      deviceId: 'chrome-win-1',
      deviceName: 'Chrome Desktop Renamed'
    });
    assert(deviceTokens.length === countBeforeDup, 'Duplicate device token registration does not create duplicate row');

    // Token rotation for same (userId, deviceId, platform) deactivates previous token
    await requestJson('POST', '/api/v1/notifications/register-device', salesToken, {
      token: 'web_token_sales1_rotated_99999',
      platform: 'web',
      deviceId: 'chrome-win-1',
      deviceName: 'Chrome Desktop'
    });
    const oldWebTokenRow = deviceTokens.find((d) => d.token === 'web_token_sales1_alpha_12345');
    assert(
      oldWebTokenRow?.isActive === false && oldWebTokenRow?.invalidationReason === 'TOKEN_ROTATED',
      'Rotated token on same deviceId automatically deactivates stale token'
    );

    // Validation failure on invalid platform / short token
    const badPlatformRes = await requestJson('POST', '/api/v1/notifications/register-device', salesToken, {
      token: 'short',
      platform: 'desktop'
    });
    assert(badPlatformRes.status === 400, 'Rejects invalid platform or short FCM token with HTTP 400');

    // 3. Cross-user ownership reclaim & strict unregister ownership
    await requestJson('POST', '/api/v1/notifications/register-device', otherSalesToken, {
      token: 'ios_token_sales1_gamma_12345',
      platform: 'ios',
      deviceId: 'shared-ipad'
    });
    const reclaimed = deviceTokens.find((d) => d.token === 'ios_token_sales1_gamma_12345');
    assert(
      reclaimed?.userId?.toString() === otherSalesId.toString() && reclaimed?.isActive === true,
      'Re-registering an existing token under another authenticated user safely transfers ownership'
    );

    // Sales1 tries to unregister Sales2's reclaimed token -> must deactivate 0 rows
    const unauthorizedUnreg = await requestJson('DELETE', '/api/v1/notifications/unregister-device', salesToken, {
      token: 'ios_token_sales1_gamma_12345'
    });
    assert(
      unauthorizedUnreg.status === 200 &&
        unauthorizedUnreg.json?.data?.deactivatedCount === 0 &&
        reclaimed?.isActive === true,
      'User cannot deactivate another user device token'
    );

    // 4. Logout cleanup hook (only deactivates logged-out device token for verified user)
    const logoutRes = await requestJson('POST', '/api/v1/auth/logout', salesToken, {
      deviceToken: 'web_token_sales1_rotated_99999'
    });
    const loggedOutRow = deviceTokens.find((d) => d.token === 'web_token_sales1_rotated_99999');
    const stillActiveAndroid = deviceTokens.find((d) => d.token === 'android_token_sales1_beta_12345');
    assert(
      logoutRes.status === 200 &&
        loggedOutRow?.isActive === false &&
        stillActiveAndroid?.isActive === true,
      'Logout hook deactivates only current device token while preserving other devices'
    );

    // 5. PII sanitization + cross-platform push payload structure
    sentMulticastPayloads.length = 0;
    const piiNotif = await notificationService.createNotification({
      recipient: salesId,
      sender: managerId,
      senderName: 'Manager One',
      type: 'NEW_LEAD_ASSIGNED',
      title: 'Lead +919876543210 Assigned',
      message: 'Call customer VIP at +91 9876543210 or email secret.vip@gmail.com for ₹ 1,25,00,000 flat.',
      relatedEnquiryId: new Types.ObjectId(),
      relatedCustomerName: 'VIP Client',
      priority: 'HIGH',
      link: '/sales/leads/123/workflow'
    });
    await fcmDispatchService.waitForIdle();
    const sentPiiMsg = sentMulticastPayloads[0];
    const serializedPush = JSON.stringify({
      notification: sentPiiMsg?.notification,
      androidNotification: sentPiiMsg?.android?.notification,
      apnsAps: sentPiiMsg?.apns?.payload?.aps,
      data: sentPiiMsg?.data
    });
    assert(
      Boolean(sentPiiMsg) &&
        !sentPiiMsg.notification &&
        !sentPiiMsg.webpush?.notification &&
        !serializedPush.includes('9876543210') &&
        !serializedPush.includes('secret.vip@gmail.com') &&
        !serializedPush.includes('1,25,00,000') &&
        Boolean(sentPiiMsg.data?.title) &&
        Boolean(sentPiiMsg.data?.body) &&
        sentPiiMsg.data?.icon === '/pwa-192x192.png' &&
        sentPiiMsg.data?.badge === '/notification-badge.png' &&
        sentPiiMsg.android?.priority === 'high' &&
        Boolean(sentPiiMsg.android?.notification?.title) &&
        sentPiiMsg.apns?.headers?.['apns-priority'] === '10' &&
        sentPiiMsg.webpush?.headers?.TTL === '86400' &&
        sentPiiMsg.data?.link === '/sales/leads/123/workflow' &&
        (!sentPiiMsg.webpush?.fcmOptions?.link ||
          sentPiiMsg.webpush.fcmOptions.link.startsWith('https://')),
      'Push notification strips phone/email/currency PII, uses SW-driven webpush data payload, and configures Android/APNs/Webpush delivery options'
    );

    // 6. Strict cross-user privacy on notifications API (even Admin cannot mark Sales1 private notification)
    const crossReadRes = await requestJson(
      'PATCH',
      `/api/v1/notifications/${piiNotif?._id.toString()}/read`,
      adminToken
    );
    assert(
      crossReadRes.status === 403,
      'Strict recipient privacy blocks other users (including Admin) from marking private notification read'
    );

    // 7. User preferences GET/PATCH and selective gating
    const prefUpdateRes = await requestJson('PATCH', '/api/v1/notifications/preferences', salesToken, {
      leadAssigned: false
    });
    assert(
      prefUpdateRes.status === 200 && prefUpdateRes.json?.data?.preferences?.leadAssigned === false,
      'User can update notification category preferences via PATCH /preferences'
    );
    sentMulticastPayloads.length = 0;
    const skippedPrefNotif = await notificationService.createNotification({
      recipient: salesId,
      type: 'LEAD_ASSIGNED',
      title: 'Suppressed Lead Push',
      message: 'Lead assigned while preference is off.'
    });
    await fcmDispatchService.waitForIdle();
    const skippedPrefStored = notifications.find(
      (n) => n._id.toString() === skippedPrefNotif?._id.toString()
    );
    assert(
      skippedPrefStored?.deliveryStatus === 'SKIPPED_PREF' && sentMulticastPayloads.length === 0,
      'Disabling category preference skips push delivery (SKIPPED_PREF) while retaining in-app record'
    );

    const allowedPrefNotif = await notificationService.createNotification({
      recipient: salesId,
      type: 'FOLLOW_UP_REMINDER',
      title: 'Follow-up Due',
      message: 'Reminder for follow-up call shortly.'
    });
    await fcmDispatchService.waitForIdle();
    const allowedPrefStored = notifications.find(
      (n) => n._id.toString() === allowedPrefNotif?._id.toString()
    );
    assert(
      allowedPrefStored?.deliveryStatus === 'SENT' && sentMulticastPayloads.length === 1,
      'Unmuted category continues delivering push notifications'
    );

    // 8. Inactive employee enforcement + deactivation helper
    deviceTokens.push({
      _id: new Types.ObjectId(),
      userId: inactiveSalesId,
      token: 'inactive_user_stale_token_12345',
      platform: 'android',
      isActive: true,
      lastSeenAt: new Date()
    });
    const inactiveNotif = await notificationService.createNotification({
      recipient: inactiveSalesId,
      type: 'TASK_ASSIGNED',
      title: 'Task For Deactivated User',
      message: 'Should never send push.'
    });
    await fcmDispatchService.waitForIdle();
    const inactiveStored = notifications.find(
      (n) => n._id.toString() === inactiveNotif?._id.toString()
    );
    const staleTokenAfter = deviceTokens.find((d) => d.token === 'inactive_user_stale_token_12345');
    assert(
      inactiveStored?.deliveryStatus === 'SKIPPED_PREF' && staleTokenAfter?.isActive === false,
      'Inactive employee notifications skip push and deactivate any remaining active tokens'
    );

    // Also verify userService.updateEmployeeStatus deactivates tokens on deactivation
    const activeTargetUser = {
      _id: new Types.ObjectId(),
      id: '',
      name: 'Deactivate Test',
      email: 'deact@neuways.test',
      role: 'SALES',
      isActive: true,
      managerId: null,
      assignedPropertyIds: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      save: async function (this: any) {
        return this;
      }
    };
    activeTargetUser.id = activeTargetUser._id.toString();
    users.set(activeTargetUser.id, activeTargetUser);
    deviceTokens.push({
      _id: new Types.ObjectId(),
      userId: activeTargetUser._id,
      token: 'employee_deactivation_hook_token',
      platform: 'web',
      isActive: true,
      lastSeenAt: new Date()
    });
    await userService.updateEmployeeStatus(
      activeTargetUser.id,
      false,
      { id: adminId.toString(), name: 'Admin One', email: 'admin@neuways.test', role: 'ADMIN' }
    );
    const hookDeactivatedToken = deviceTokens.find((d) => d.token === 'employee_deactivation_hook_token');
    assert(
      hookDeactivatedToken?.isActive === false &&
        hookDeactivatedToken?.invalidationReason === 'USER_DEACTIVATED',
      'Employee deactivation hook automatically invalidates all user FCM tokens'
    );

    // 9. Batch >500 chunking (550 active tokens -> 2 multicast calls)
    const bulkUserId = new Types.ObjectId();
    users.set(bulkUserId.toString(), {
      _id: bulkUserId,
      id: bulkUserId.toString(),
      name: 'Bulk Device User',
      email: 'bulkdev@neuways.test',
      role: 'SALES',
      isActive: true
    });
    for (let i = 0; i < 550; i += 1) {
      deviceTokens.push({
        _id: new Types.ObjectId(),
        userId: bulkUserId,
        token: `bulk_device_token_${String(i).padStart(4, '0')}_xxxxxxxx`,
        platform: 'web',
        isActive: true,
        lastSeenAt: new Date()
      });
    }
    sentMulticastPayloads.length = 0;
    const bulkNotif = await notificationService.createNotification({
      recipient: bulkUserId,
      type: 'SLA_BREACH',
      title: 'Urgent SLA Escalation',
      message: 'Overdue high-priority escalation.'
    });
    await fcmDispatchService.waitForIdle();
    const bulkStored = notifications.find((n) => n._id.toString() === bulkNotif?._id.toString());
    assert(
      sentMulticastPayloads.length === 2 &&
        sentMulticastPayloads[0].tokens.length === 500 &&
        sentMulticastPayloads[1].tokens.length === 50 &&
        bulkStored?.deliveryStatus === 'SENT',
      'Multicast dispatch splits >500 tokens into compliant 500-token batches'
    );

    // 10. Invalid token permanent cleanup + transient failure retry scheduling + quota tracking
    const retryUserId = new Types.ObjectId();
    users.set(retryUserId.toString(), {
      _id: retryUserId,
      id: retryUserId.toString(),
      name: 'Retry User',
      email: 'retry@neuways.test',
      role: 'SALES',
      isActive: true
    });
    deviceTokens.push(
      {
        _id: new Types.ObjectId(),
        userId: retryUserId,
        token: 'bad_unregistered_token_001',
        platform: 'web',
        isActive: true,
        lastSeenAt: new Date()
      },
      {
        _id: new Types.ObjectId(),
        userId: retryUserId,
        token: 'transient_quota_token_002',
        platform: 'android',
        isActive: true,
        lastSeenAt: new Date()
      }
    );
    multicastResponder = async (msg) => ({
      successCount: 0,
      failureCount: msg.tokens.length,
      responses: msg.tokens.map((tok) =>
        tok === 'bad_unregistered_token_001'
          ? {
              success: false,
              error: { code: 'messaging/registration-token-not-registered', message: 'Not registered' } as any
            }
          : {
              success: false,
              error: { code: 'messaging/quota-exceeded', message: 'Quota exceeded' } as any
            }
      )
    });
    const metricsBeforeErr = fcmDispatchService.getMetrics();
    const errNotif = await notificationService.createNotification({
      recipient: retryUserId,
      type: 'TASK_OVERDUE',
      title: 'Overdue Task',
      message: 'Task is overdue.'
    });
    await fcmDispatchService.waitForIdle();
    const metricsAfterErr = fcmDispatchService.getMetrics();
    const badTokRow = deviceTokens.find((d) => d.token === 'bad_unregistered_token_001');
    const transientTokRow = deviceTokens.find((d) => d.token === 'transient_quota_token_002');
    const storedErrNotif = notifications.find((n) => n._id.toString() === errNotif?._id.toString());
    assert(
      badTokRow?.isActive === false &&
        badTokRow?.invalidationReason === 'FCM_INVALID_OR_UNREGISTERED' &&
        transientTokRow?.isActive === true &&
        storedErrNotif?.deliveryStatus === 'FAILED' &&
        Boolean(storedErrNotif?.nextRetryAt) &&
        metricsAfterErr.quotaExceededEvents > metricsBeforeErr.quotaExceededEvents &&
        metricsAfterErr.retriesScheduled > metricsBeforeErr.retriesScheduled,
      'Permanently invalid tokens deactivate cleanly while quota/transient failures keep token and schedule backoff retry'
    );

    // Clear retry timer and verify scheduler manual retry sweep succeeds once healthy
    fcmDispatchService.clearPendingTimers();
    multicastResponder = async (msg) => ({
      successCount: msg.tokens.length,
      failureCount: 0,
      responses: msg.tokens.map((_t, idx) => ({ success: true, messageId: `recovered-${idx}` }))
    });
    if (storedErrNotif) storedErrNotif.nextRetryAt = new Date(Date.now() - 1000);
    await fcmDispatchService.dispatchNotificationById(errNotif!._id.toString(), { attempt: 2 });
    assert(
      storedErrNotif?.deliveryStatus === 'SENT' && storedErrNotif?.deliveryAttempts === 2,
      'Failed push retry recovers cleanly when FCM becomes available'
    );

    // 11. Event dispatch & type/entityType API filter
    await notificationService.dispatchCrmEvent({
      eventType: 'SITE_VISIT_CONFIRMED',
      actor: { id: managerId.toString(), name: 'Manager One', role: 'MANAGER' },
      enquiry: { _id: new Types.ObjectId(), name: 'Client Sharma', projectName: 'Skyline', assignedTo: salesId }
    });
    await notificationService.dispatchCrmEvent({
      eventType: 'TASK_COMPLETED',
      actor: { id: salesId.toString(), name: 'Sales One', role: 'SALES' },
      enquiry: { _id: new Types.ObjectId(), name: 'Client Sharma', projectName: 'Skyline', assignedTo: salesId },
      payload: { taskId: new Types.ObjectId().toString(), purpose: 'CALL' }
    });
    await fcmDispatchService.waitForIdle();

    const managerTaskNotif = notifications.find(
      (n) => n.recipient?.toString() === managerId.toString() && n.type === 'TASK_COMPLETED'
    );
    assert(
      Boolean(managerTaskNotif) && managerTaskNotif?.entityType === 'FOLLOW_UP_TASK',
      'TASK_COMPLETED dispatches hierarchical FOLLOW_UP_TASK notification to manager/admins'
    );

    const filteredRes = await requestJson(
      'GET',
      '/api/v1/notifications?type=FOLLOW_UP_REMINDER&entityType=SYSTEM',
      salesToken
    );
    assert(
      filteredRes.status === 200 &&
        Array.isArray(filteredRes.json?.data?.notifications) &&
        filteredRes.json.data.notifications.length >= 1 &&
        filteredRes.json.data.notifications.every(
          (n: any) => n.type === 'FOLLOW_UP_REMINDER' && n.entityType === 'SYSTEM'
        ),
      'GET /api/v1/notifications supports type and entityType filters scoped strictly to authenticated user'
    );

    // 12. Sliding-window rate limiting returns HTTP 429 + Retry-After
    let hit429 = false;
    let sawRetryAfter = false;
    for (let i = 0; i < 23; i += 1) {
      const rlRes = await requestJson('POST', '/api/v1/notifications/register-device', rateLimitToken, {
        token: `rl_token_${i}_1234567890`,
        platform: 'web'
      });
      if (rlRes.status === 429) {
        hit429 = true;
        sawRetryAfter = Boolean(rlRes.headers.get('retry-after'));
        break;
      }
    }
    assert(hit429 && sawRetryAfter, 'Notification device registration rate limiter returns HTTP 429 with Retry-After');

    // 13. Database unavailable graceful 503 response
    (DeviceToken as any)._isMocked = false;
    const dbDownRes = await requestJson('POST', '/api/v1/notifications/register-device', salesToken, {
      token: 'db_down_token_123456',
      platform: 'web'
    });
    (DeviceToken as any)._isMocked = true;
    assert(dbDownRes.status === 503, 'Returns HTTP 503 ServiceUnavailable gracefully when database is unreachable');

    console.log(`\nSummary: ${passed} passed, ${failed} failed`);
    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    fcmDispatchService.clearPendingTimers();
    notificationSchedulerService.stop();
    setFirebaseUnconfiguredForTests(false);
    setFirebaseMessagingAdapterForTests(null);

    User.findById = origUserFindById;
    User.find = origUserFind;
    (User as any).prototype.save = origUserSave;
    delete (User as any)._isMocked;

    Notification.prototype.save = origNotifSave;
    Notification.findOne = origNotifFindOne;
    Notification.findById = origNotifFindById;
    Notification.find = origNotifFind;
    Notification.countDocuments = origNotifCount;
    Notification.updateOne = origNotifUpdateOne;
    delete (Notification as any)._isMocked;

    DeviceToken.findOneAndUpdate = origDevFindOneAndUpdate;
    DeviceToken.updateMany = origDevUpdateMany;
    DeviceToken.find = origDevFind;
    DeviceToken.findOne = origDevFindOne;
    delete (DeviceToken as any)._isMocked;

    NotificationPreference.findOne = origPrefFindOne;
    NotificationPreference.findOneAndUpdate = origPrefFindOneAndUpdate;
    delete (NotificationPreference as any)._isMocked;

    Enquiry.find = origEnqFind;
    FollowUpTask.find = origTaskFind;
    RefreshToken.updateMany = origRefreshUpdateMany;

    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
  }
}

runFcmTests().catch((err) => {
  console.error('Fatal error in fcm-notifications test suite:', err);
  process.exit(1);
});
