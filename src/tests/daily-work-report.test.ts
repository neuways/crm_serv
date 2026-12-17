/**
 * Neuways CRM - Employee Daily Work Report (EOD) Comprehensive Automated Test Suite
 *
 * Covers all 39 backend, security, concurrency, counting, notification, scheduler,
 * Excel export, IST boundary, and error-handling test scenarios in isolation.
 */

import assert from 'node:assert';
import http from 'node:http';
import mongoose, { Types } from 'mongoose';
import * as xlsx from 'xlsx';
import { createApp } from '../app.js';
import { authService } from '../services/auth.service.js';
import { dailyWorkReportService } from '../services/daily-work-report.service.js';
import { notificationJobService } from '../services/notification-job.service.js';
import { NotificationSchedulerService } from '../services/notification-scheduler.service.js';
import { fcmDispatchService } from '../services/fcm-dispatch.service.js';
import { setFirebaseUnconfiguredForTests } from '../config/firebase.js';
import { User } from '../models/user.model.js';
import { DailyWorkReport } from '../models/daily-work-report.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { Notification } from '../models/notification.model.js';
import { ScheduledNotificationJob } from '../models/scheduled-notification-job.model.js';
import { NotificationPreference } from '../models/notification-preference.model.js';
import { DeviceToken } from '../models/device-token.model.js';
import { invalidateUserDirectoryCache } from '../utils/user-directory-cache.js';
import { getIstDateKey, getIstDayBounds } from '../utils/istDate.js';
import { shiftCalendarDateKey } from '../utils/followUpSchedule.js';

let passed = 0;
let failed = 0;

function check(cond: boolean, name: string, detail?: string): void {
  if (cond) {
    passed += 1;
    console.log(`[PASS] ${name}`);
  } else {
    failed += 1;
    console.error(`[FAIL] ${name}${detail ? ` -> ${detail}` : ''}`);
  }
}

type Doc = Record<string, any>;

function normalizeId(val: unknown): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (val instanceof Types.ObjectId) return val.toString();
  const obj = val as { _id?: unknown; toString?: () => string };
  if (obj._id) return normalizeId(obj._id);
  return obj.toString?.() || '';
}

function getNestedValue(obj: any, pathStr: string): any {
  const parts = pathStr.split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

function toComparable(v: unknown): unknown {
  if (v instanceof Types.ObjectId) return v.toString();
  if (v instanceof Date) return v.getTime();
  return v;
}

function matchesCondition(docVal: any, cond: any): boolean {
  if (cond === null) return docVal === null || docVal === undefined;
  if (cond instanceof RegExp) return typeof docVal === 'string' && cond.test(docVal);
  if (
    typeof cond === 'object' &&
    !(cond instanceof Types.ObjectId) &&
    !(cond instanceof Date) &&
    !Array.isArray(cond)
  ) {
    const ops = ['$exists', '$ne', '$in', '$nin', '$not', '$gte', '$lte', '$gt', '$lt'];
    if (ops.some((op) => op in cond)) {
      if ('$exists' in cond) {
        const exists = docVal !== undefined && docVal !== null;
        if ((cond.$exists ? exists : !exists) === false) return false;
      }
      if ('$ne' in cond) {
        const neVal = toComparable(cond.$ne);
        const curVal = toComparable(docVal);
        if (neVal === null) {
          if (curVal === null || curVal === undefined || curVal === '') return false;
        } else if (curVal === neVal) {
          return false;
        }
      }
      if ('$in' in cond) {
        const vals = (cond.$in || []).map((v: any) =>
          v instanceof RegExp ? v : toComparable(v),
        );
        const docComp = toComparable(docVal);
        if (
          !vals.some((v: any) =>
            v instanceof RegExp ? v.test(String(docVal ?? '')) : docComp === v,
          )
        ) {
          return false;
        }
      }
      if ('$nin' in cond) {
        const vals = (cond.$nin || []).map((v: any) => toComparable(v));
        const docComp = toComparable(docVal);
        if (vals.includes(docComp)) return false;
      }
      if ('$gte' in cond || '$lte' in cond || '$gt' in cond || '$lt' in cond) {
        const cur = toComparable(docVal) as any;
        if (cur === undefined || cur === null) return false;
        if ('$gte' in cond && cur < (toComparable(cond.$gte) as any)) return false;
        if ('$lte' in cond && cur > (toComparable(cond.$lte) as any)) return false;
        if ('$gt' in cond && cur <= (toComparable(cond.$gt) as any)) return false;
        if ('$lt' in cond && cur >= (toComparable(cond.$lt) as any)) return false;
      }
      return true;
    }
  }
  return toComparable(docVal) === toComparable(cond);
}

function matchesFilter(doc: Doc, filter: Doc = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    if (key === '$and') {
      if (!(value as Doc[]).every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === '$or') {
      if (!(value as Doc[]).some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (!matchesCondition(getNestedValue(doc, key), value)) return false;
  }
  return true;
}

function createQueryChain<T extends Doc>(resolver: () => T[] | Promise<T[]>) {
  let sortSpec: Record<string, 1 | -1> | null = null;
  let skipVal = 0;
  let limitVal: number | null = null;
  const run = async () => {
    const raw = await resolver();
    let out = raw.map((r) => ({ ...r }));
    if (sortSpec) {
      const entries = Object.entries(sortSpec);
      out.sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = toComparable(getNestedValue(a, field)) as any;
          const bv = toComparable(getNestedValue(b, field)) as any;
          if (av < bv) return dir === 1 ? -1 : 1;
          if (av > bv) return dir === 1 ? 1 : -1;
        }
        return 0;
      });
    }
    if (skipVal > 0) out = out.slice(skipVal);
    if (limitVal !== null) out = out.slice(0, limitVal);
    return out;
  };
  const chain: any = {
    select: () => chain,
    lean: () => chain,
    sort: (s: Record<string, 1 | -1>) => {
      sortSpec = s;
      return chain;
    },
    skip: (n: number) => {
      skipVal = n;
      return chain;
    },
    limit: (n: number) => {
      limitVal = n;
      return chain;
    },
    then: (res: any, rej?: any) => run().then(res, rej),
  };
  return chain;
}

function createSingleChain<T extends Doc | null>(resolver: () => T | Promise<T>) {
  const chain: any = {
    select: () => chain,
    lean: () => chain,
    then: (res: any, rej?: any) => Promise.resolve(resolver()).then(res, rej),
  };
  return chain;
}

function applyUpdatePatch(doc: Doc, update: Doc, isInsert: boolean): void {
  if (isInsert && update.$setOnInsert) {
    for (const [k, v] of Object.entries(update.$setOnInsert)) {
      doc[k] = v;
    }
  }
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      doc[k] = v;
    }
  }
  if (update.$push) {
    for (const [k, v] of Object.entries(update.$push)) {
      const arr = Array.isArray(doc[k]) ? [...doc[k]] : [];
      arr.push(v);
      doc[k] = arr;
    }
  }
  doc.updatedAt = new Date();
}

async function httpRequest(
  port: number,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; json: any; buffer: Buffer }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let json: any = null;
          try {
            json = JSON.parse(buffer.toString('utf-8'));
          } catch {
            // Binary or non-JSON
          }
          resolve({ status: res.statusCode || 0, json, buffer });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTests() {
  console.log('============================================================');
  console.log('Neuways CRM - Daily Work Report (EOD) Comprehensive Test Suite');
  console.log('============================================================');

  setFirebaseUnconfiguredForTests(true);

  const origReady = mongoose.connection.readyState;
  const origDb = (mongoose.connection as any).db;
  (mongoose.connection as any).readyState = 1;
  (mongoose.connection as any).db = { mock: true };

  const usersStore: Doc[] = [];
  const reportsStore: Doc[] = [];
  const enquiriesStore: Doc[] = [];
  const activitiesStore: Doc[] = [];
  const tasksStore: Doc[] = [];
  const notificationsStore: Doc[] = [];
  const jobsStore: Doc[] = [];

  // Mock User
  (User as any)._isMocked = true;
  (User as any).find = (filter: Doc = {}) =>
    createQueryChain(() => usersStore.filter((u) => matchesFilter(u, filter)));
  (User as any).findById = (id: unknown) =>
    createSingleChain(() => {
      const idStr = normalizeId(id);
      const found = usersStore.find((u) => u._id.toString() === idStr);
      return found ? { ...found } : null;
    });

  // Mock DailyWorkReport with atomic unique index enforcement on (employeeId, reportDate)
  (DailyWorkReport as any)._isMocked = true;
  (DailyWorkReport as any).find = (filter: Doc = {}) =>
    createQueryChain(() => reportsStore.filter((r) => matchesFilter(r, filter)));
  (DailyWorkReport as any).findOne = (filter: Doc = {}) =>
    createSingleChain(() => {
      const found = reportsStore.find((r) => matchesFilter(r, filter));
      return found ? { ...found } : null;
    });
  (DailyWorkReport as any).findOneAndUpdate = async (
    filter: Doc,
    update: Doc,
    opts: { upsert?: boolean; new?: boolean } = {},
  ) => {
    let existing = reportsStore.find((r) => matchesFilter(r, filter));
    if (!existing) {
      if (!opts.upsert) return null;
      const empId = normalizeId(filter.employeeId || update.$setOnInsert?.employeeId);
      const rDate = filter.reportDate || update.$setOnInsert?.reportDate;
      // Enforce unique compound key (employeeId + reportDate)
      const dup = reportsStore.find(
        (r) => normalizeId(r.employeeId) === empId && r.reportDate === rDate,
      );
      if (dup) {
        const err: any = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      }
      existing = {
        _id: new Types.ObjectId(),
        employeeId: new Types.ObjectId(empId),
        reportDate: rDate,
        freshLeads: 0,
        siteVisitsDone: 0,
        meetingsDone: 0,
        closuresDone: 0,
        remarks: '',
        revisionHistory: [],
        createdAt: new Date(),
      };
      applyUpdatePatch(existing, update, true);
      reportsStore.push(existing);
      return { ...existing };
    }
    applyUpdatePatch(existing, update, false);
    return { ...existing };
  };
  (DailyWorkReport as any).updateOne = async (filter: Doc, update: Doc) => {
    const existing = reportsStore.find((r) => matchesFilter(r, filter));
    if (!existing) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdatePatch(existing, update, false);
    return { matchedCount: 1, modifiedCount: 1 };
  };

  // Mock Enquiry
  (Enquiry as any)._isMocked = true;
  (Enquiry as any).find = (filter: Doc = {}) =>
    createQueryChain(() => enquiriesStore.filter((e) => matchesFilter(e, filter)));

  // Mock EnquiryActivity
  (EnquiryActivity as any)._isMocked = true;
  (EnquiryActivity as any).find = (filter: Doc = {}) =>
    createQueryChain(() => activitiesStore.filter((a) => matchesFilter(a, filter)));

  // Mock FollowUpTask
  (FollowUpTask as any)._isMocked = true;
  (FollowUpTask as any).find = (filter: Doc = {}) =>
    createQueryChain(() => tasksStore.filter((t) => matchesFilter(t, filter)));

  // Mock Notification
  (Notification as any)._isMocked = true;
  (Notification as any).findOne = async (filter: Doc) => {
    const found = notificationsStore.find((n) => matchesFilter(n, filter));
    return found ? { ...found } : null;
  };
  (Notification as any).find = (filter: Doc = {}) =>
    createQueryChain(() => notificationsStore.filter((n) => matchesFilter(n, filter)));
  (Notification as any).findById = (id: unknown) =>
    createSingleChain(() => {
      const idStr = normalizeId(id);
      const found = notificationsStore.find((n) => n._id.toString() === idStr);
      return found ? { ...found } : null;
    });
  (Notification as any).updateOne = async (filter: Doc, update: Doc) => {
    const found = notificationsStore.find((n) => matchesFilter(n, filter));
    if (!found) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdatePatch(found, update, false);
    return { matchedCount: 1, modifiedCount: 1 };
  };
  (Notification as any).countDocuments = async (filter: Doc = {}) =>
    notificationsStore.filter((n) => matchesFilter(n, filter)).length;
  (Notification.prototype as any).save = async function () {
    const doc = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    if (
      doc.idempotencyKey &&
      notificationsStore.some((n) => n.idempotencyKey === doc.idempotencyKey)
    ) {
      const err: any = new Error('E11000 duplicate key error');
      err.code = 11000;
      throw err;
    }
    if (!doc._id) doc._id = new Types.ObjectId();
    doc.createdAt = doc.createdAt || new Date();
    doc.updatedAt = new Date();
    notificationsStore.push(doc);
    return doc;
  };

  // Mock ScheduledNotificationJob
  (ScheduledNotificationJob as any)._isMocked = true;
  (ScheduledNotificationJob as any).findOne = async (filter: Doc) => {
    const found = jobsStore.find((j) => matchesFilter(j, filter));
    return found ? { ...found } : null;
  };
  (ScheduledNotificationJob as any).find = (filter: Doc = {}) =>
    createQueryChain(() => jobsStore.filter((j) => matchesFilter(j, filter)));
  (ScheduledNotificationJob as any).countDocuments = async (filter: Doc = {}) =>
    jobsStore.filter((j) => matchesFilter(j, filter)).length;
  (ScheduledNotificationJob as any).updateMany = async (filter: Doc, update: Doc) => {
    let modified = 0;
    for (const j of jobsStore) {
      if (matchesFilter(j, filter)) {
        applyUpdatePatch(j, update, false);
        modified += 1;
      }
    }
    return { matchedCount: modified, modifiedCount: modified };
  };
  (ScheduledNotificationJob as any).updateOne = async (filter: Doc, update: Doc) => {
    const j = jobsStore.find((row) => matchesFilter(row, filter));
    if (!j) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdatePatch(j, update, false);
    return { matchedCount: 1, modifiedCount: 1 };
  };
  (ScheduledNotificationJob as any).findOneAndUpdate = async (filter: Doc, update: Doc) => {
    const matches = jobsStore
      .filter((j) => matchesFilter(j, filter))
      .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());
    if (matches.length === 0) return null;
    const j = matches[0];
    applyUpdatePatch(j, update, false);
    return { ...j };
  };
  (ScheduledNotificationJob.prototype as any).save = async function () {
    const doc = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    if (
      doc.deduplicationKey &&
      jobsStore.some((j) => j.deduplicationKey === doc.deduplicationKey)
    ) {
      const err: any = new Error('E11000 duplicate key error');
      err.code = 11000;
      throw err;
    }
    if (!doc._id) doc._id = new Types.ObjectId();
    doc.createdAt = doc.createdAt || new Date();
    doc.updatedAt = new Date();
    jobsStore.push(doc);
    return doc;
  };

  (NotificationPreference as any)._isMocked = true;
  (NotificationPreference as any).findOne = () => createSingleChain(() => null);
  (DeviceToken as any)._isMocked = true;
  (DeviceToken as any).find = () => createQueryChain(() => []);

  // Seed Hierarchy Users
  const now = new Date();
  const todayKey = getIstDateKey(now);
  const yesterdayKey = shiftCalendarDateKey(todayKey, -1);
  const tomorrowKey = shiftCalendarDateKey(todayKey, 1);
  const joinedLongAgo = new Date(Date.now() - 30 * 86_400_000);

  const adminId = new Types.ObjectId();
  const mgr1Id = new Types.ObjectId();
  const mgr2Id = new Types.ObjectId();
  const tl1Id = new Types.ObjectId();
  const tl2Id = new Types.ObjectId();
  const salesDirectMgr1Id = new Types.ObjectId();
  const salesUnderTl1Id = new Types.ObjectId();
  const salesUnderTl2Id = new Types.ObjectId();
  const salesUnderMgr2Id = new Types.ObjectId();

  // Additional sales agents for pagination (> 10 total records)
  const extraSalesIds = Array.from({ length: 6 }, () => new Types.ObjectId());

  usersStore.push(
    {
      _id: adminId,
      name: 'Admin User',
      email: 'admin@neuways.test',
      role: 'ADMIN',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    },
    {
      _id: mgr1Id,
      name: 'Manager Alpha',
      email: 'mgr1@neuways.test',
      role: 'MANAGER',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    },
    {
      _id: mgr2Id,
      name: 'Manager Beta',
      email: 'mgr2@neuways.test',
      role: 'MANAGER',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    },
    {
      _id: tl1Id,
      name: 'TL One',
      email: 'tl1@neuways.test',
      role: 'TEAM_LEADER',
      isActive: true,
      isTeamActive: true,
      managerId: mgr1Id,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    },
    {
      _id: tl2Id,
      name: 'TL Two',
      email: 'tl2@neuways.test',
      role: 'TEAM_LEADER',
      isActive: true,
      isTeamActive: true,
      managerId: mgr2Id,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    },
    {
      _id: salesDirectMgr1Id,
      name: 'Mohit Shah',
      email: 'mohit@neuways.test',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: mgr1Id,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    },
    {
      _id: salesUnderTl1Id,
      name: 'Sales Under TL1',
      email: 'salestl1@neuways.test',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: tl1Id,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    },
    {
      _id: salesUnderTl2Id,
      name: 'Sales Under TL2',
      email: 'salestl2@neuways.test',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: tl2Id,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    },
    {
      _id: salesUnderMgr2Id,
      name: 'Sales Beta',
      email: 'salesbeta@neuways.test',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: mgr2Id,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    },
    ...extraSalesIds.map((id, idx) => ({
      _id: id,
      name: `Extra Agent ${idx + 1}`,
      email: `extra${idx + 1}@neuways.test`,
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: tl1Id,
      createdAt: joinedLongAgo,
      updatedAt: joinedLongAgo,
    })),
  );
  invalidateUserDirectoryCache();

  const makeToken = (u: Doc) =>
    authService.generateToken({
      id: u._id.toString(),
      email: u.email,
      role: u.role,
    });

  const adminToken = makeToken(usersStore[0]);
  const mgr1Token = makeToken(usersStore[1]);
  const mgr2Token = makeToken(usersStore[2]);
  const tl1Token = makeToken(usersStore[3]);
  const mohitToken = makeToken(usersStore[5]);
  const salesUnderTl1Token = makeToken(usersStore[6]);

  // Seed CRM Activity & Lead Data for Automatic Counting Tests (11-17)
  const todayMiddayUtc = new Date(getIstDayBounds(todayKey).startUtc.getTime() + 12 * 3600_000);
  const oldDateUtc = new Date(getIstDayBounds(todayKey).startUtc.getTime() - 5 * 86_400_000);

  // 11 & 12: Sales Under TL1 creates 4 DATA_CALLING leads today (1 assigned to another agent!)
  // + 3 non-Data Calling leads (Website Enquiry, Social Media, Walk-in) that MUST NOT count as Fresh Leads
  // + Admin assigns 5 existing DATA_CALLING leads (created by Admin) to Sales Under TL1 -> Expected Fresh Leads for Sales Under TL1 = 4!
  for (let i = 0; i < 4; i++) {
    enquiriesStore.push({
      _id: new Types.ObjectId(),
      name: `Fresh Customer ${i + 1}`,
      mobile: `987654321${i}`,
      projectName: 'Skyline Towers',
      source: 'DATA_CALLING',
      status: 'ACTIVE',
      currentStage: 'FOLLOW_UP',
      createdById: salesUnderTl1Id,
      assignedTo: i === 3 ? salesDirectMgr1Id : salesUnderTl1Id, // lead #4 assigned to Mohit, created by salesUnderTl1
      managerId: mgr1Id,
      createdAt: new Date(todayMiddayUtc.getTime() + i * 60_000),
    });
  }
  for (const [idx, otherSource] of ['Website Enquiry', 'Social Media', 'Walk-in'].entries()) {
    enquiriesStore.push({
      _id: new Types.ObjectId(),
      name: `Non Data Calling Lead ${idx + 1}`,
      mobile: `987654000${idx}`,
      projectName: 'Skyline Towers',
      source: otherSource,
      status: 'ACTIVE',
      currentStage: 'FOLLOW_UP',
      createdById: salesUnderTl1Id,
      assignedTo: salesUnderTl1Id,
      managerId: mgr1Id,
      createdAt: new Date(todayMiddayUtc.getTime() + (idx + 10) * 60_000),
    });
  }
  for (let i = 0; i < 5; i++) {
    enquiriesStore.push({
      _id: new Types.ObjectId(),
      name: `Admin Assigned Lead ${i + 1}`,
      mobile: `999888777${i}`,
      projectName: 'Green Valley',
      source: 'DATA_CALLING',
      status: 'ACTIVE',
      currentStage: 'FOLLOW_UP',
      createdById: adminId,
      assignedTo: salesUnderTl1Id,
      managerId: mgr1Id,
      createdAt: oldDateUtc,
      updatedAt: todayMiddayUtc, // Updated/assigned today, NOT created today by salesUnderTl1!
    });
  }

  // 13 & 14: Site Visits Done for Sales Under TL1
  const visitLeadId = new Types.ObjectId();
  enquiriesStore.push({
    _id: visitLeadId,
    name: 'Site Visit Customer',
    mobile: '9112233445',
    projectName: 'Skyline Towers',
    status: 'ACTIVE',
    currentStage: 'SITE_VISIT_PLAN',
    assignedTo: salesUnderTl1Id,
    createdById: adminId,
    createdAt: oldDateUtc,
  });
  // Excluded: SITE_VISIT_PLANNED & SITE_VISIT_CANCELLED & pending task
  activitiesStore.push(
    {
      _id: new Types.ObjectId(),
      enquiryId: visitLeadId,
      performedBy: salesUnderTl1Id,
      type: 'SITE_VISIT_PLANNED',
      outcome: 'SITE_VISIT_PLANNED',
      note: 'Planned visit',
      createdAt: todayMiddayUtc,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: visitLeadId,
      performedBy: salesUnderTl1Id,
      type: 'SITE_VISIT_CANCELLED',
      note: 'Cancelled visit',
      createdAt: todayMiddayUtc,
    },
  );
  // Repeated save of the SAME completed site visit (same date, time, address) -> counts as 1!
  activitiesStore.push(
    {
      _id: new Types.ObjectId(),
      enquiryId: visitLeadId,
      performedBy: salesUnderTl1Id,
      type: 'SITE_VISIT_COMPLETED',
      outcome: 'SITE_VISIT_COMPLETED',
      note: 'Morning visit completed',
      metadata: { step: 'SITE_VISIT_PLAN', date: todayKey, time: '10:30 AM', address: 'Phase 1' },
      createdAt: new Date(todayMiddayUtc.getTime() + 10_000),
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: visitLeadId,
      performedBy: salesUnderTl1Id,
      type: 'SITE_VISIT_COMPLETED',
      outcome: 'SITE_VISIT_COMPLETED',
      note: 'Morning visit completed (duplicate save)',
      metadata: { step: 'SITE_VISIT_PLAN', date: todayKey, time: '10:30 AM', address: 'Phase 1' },
      createdAt: new Date(todayMiddayUtc.getTime() + 20_000),
    },
    // Second genuinely separate completed site visit on the SAME lead -> total = 2!
    {
      _id: new Types.ObjectId(),
      enquiryId: visitLeadId,
      performedBy: salesUnderTl1Id,
      type: 'SITE_VISIT_COMPLETED',
      outcome: 'SITE_VISIT_COMPLETED',
      note: 'Afternoon visit completed',
      metadata: { step: 'SITE_VISIT_PLAN', date: todayKey, time: '04:00 PM', address: 'Phase 2' },
      createdAt: new Date(todayMiddayUtc.getTime() + 300_000),
    },
  );

  // 15: Meetings Done (exclude planned/cancelled; deduplicate task+activity representations)
  const meetingLead1 = new Types.ObjectId();
  const meetingTaskId = new Types.ObjectId();
  enquiriesStore.push({
    _id: meetingLead1,
    name: 'Meeting Customer',
    mobile: '9223344556',
    status: 'ACTIVE',
    currentStage: 'MEETING_PLAN',
    assignedTo: salesUnderTl1Id,
    createdById: adminId,
    createdAt: oldDateUtc,
  });
  activitiesStore.push(
    {
      _id: new Types.ObjectId(),
      enquiryId: meetingLead1,
      performedBy: salesUnderTl1Id,
      type: 'MEETING_PLANNED',
      outcome: 'MEETING_SCHEDULED',
      note: 'Planned',
      createdAt: todayMiddayUtc,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: meetingLead1,
      performedBy: salesUnderTl1Id,
      type: 'MEETING_COMPLETED',
      outcome: 'MEETING_DONE',
      note: 'Completed meeting 1',
      metadata: { taskId: meetingTaskId.toString() },
      createdAt: new Date(todayMiddayUtc.getTime() + 60_000),
    },
    // Same taskId represented via TASK_STATUS_CHANGED -> must deduplicate to 1!
    {
      _id: new Types.ObjectId(),
      enquiryId: meetingLead1,
      performedBy: salesUnderTl1Id,
      type: 'TASK_STATUS_CHANGED',
      note: 'Task completed',
      metadata: { taskId: meetingTaskId.toString(), purpose: 'MEETING', newStatus: 'COMPLETED' },
      createdAt: new Date(todayMiddayUtc.getTime() + 61_000),
    },
  );
  // Also matching completed FollowUpTask -> must NOT double-count!
  tasksStore.push({
    _id: meetingTaskId,
    enquiryId: meetingLead1,
    assignedTo: salesUnderTl1Id,
    completedBy: salesUnderTl1Id,
    purpose: 'MEETING',
    status: 'COMPLETED',
    completedAt: new Date(todayMiddayUtc.getTime() + 60_000),
  });

  // 16: Closures Done (exclude negotiation, lost, repeated updates, and deals closed by another agent)
  const closedBySalesTl1Lead = new Types.ObjectId();
  const closedByOtherReassignedLead = new Types.ObjectId();
  const lostLead = new Types.ObjectId();
  const negotiationLead = new Types.ObjectId();

  enquiriesStore.push(
    {
      _id: closedBySalesTl1Lead,
      name: 'Deal Customer A',
      mobile: '9334455667',
      projectName: 'Skyline Towers',
      status: 'ACTIVE',
      currentStage: 'DEAL_DONE',
      assignedTo: salesUnderTl1Id,
      createdById: adminId,
      dealDone: { isConfirmed: true, confirmedAt: todayMiddayUtc, price: 8500000, project: 'Skyline Towers' },
      createdAt: oldDateUtc,
    },
    {
      _id: closedByOtherReassignedLead,
      name: 'Closed By Beta Reassigned',
      mobile: '9445566778',
      status: 'ACTIVE',
      currentStage: 'DEAL_DONE',
      assignedTo: salesUnderTl1Id, // Reassigned to SalesUnderTL1, but closed by SalesBeta!
      createdById: adminId,
      dealDone: { isConfirmed: true, confirmedAt: todayMiddayUtc, price: 5000000 },
      createdAt: oldDateUtc,
    },
    {
      _id: lostLead,
      name: 'Deal Lost Lead',
      mobile: '9556677889',
      status: 'CLOSED',
      currentStage: 'FOLLOW_UP',
      assignedTo: salesUnderTl1Id,
      rejection: { closureType: 'DEAL_LOST', reason: 'Pricing issue', rejectedAt: todayMiddayUtc },
      createdAt: oldDateUtc,
    },
    {
      _id: negotiationLead,
      name: 'Negotiation Lead',
      mobile: '9667788990',
      status: 'ACTIVE',
      currentStage: 'SITE_VISIT_PLAN',
      lastFollowUpOutcome: 'NEGOTIATION',
      assignedTo: salesUnderTl1Id,
      createdAt: oldDateUtc,
    },
  );
  activitiesStore.push(
    {
      _id: new Types.ObjectId(),
      enquiryId: closedBySalesTl1Lead,
      performedBy: salesUnderTl1Id,
      type: 'DEAL_COMPLETED',
      outcome: 'DEAL_DONE',
      note: 'Deal closed',
      createdAt: todayMiddayUtc,
    },
    // Repeated update of same deal -> must still count as 1!
    {
      _id: new Types.ObjectId(),
      enquiryId: closedBySalesTl1Lead,
      performedBy: salesUnderTl1Id,
      type: 'DEAL_COMPLETED',
      outcome: 'DEAL_DONE',
      note: 'Deal details updated',
      createdAt: new Date(todayMiddayUtc.getTime() + 120_000),
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: closedByOtherReassignedLead,
      performedBy: salesUnderMgr2Id,
      type: 'DEAL_COMPLETED',
      outcome: 'DEAL_DONE',
      note: 'Closed by Sales Beta',
      createdAt: todayMiddayUtc,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: lostLead,
      performedBy: salesUnderTl1Id,
      type: 'DEAL_LOST',
      outcome: 'DEAL_LOST',
      note: 'Lost',
      createdAt: todayMiddayUtc,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: negotiationLead,
      performedBy: salesUnderTl1Id,
      type: 'CALL_ATTEMPT',
      outcome: 'NEGOTIATION',
      note: 'Negotiating',
      createdAt: todayMiddayUtc,
    },
  );

  // 17: Historical accuracy across stage changes (Monday meeting -> Tuesday negotiation -> Friday deal closure)
  const monKey = shiftCalendarDateKey(todayKey, -4);
  const tueKey = shiftCalendarDateKey(todayKey, -3);
  const friKey = shiftCalendarDateKey(todayKey, -1); // yesterday
  const monUtc = new Date(getIstDayBounds(monKey).startUtc.getTime() + 11 * 3600_000);
  const tueUtc = new Date(getIstDayBounds(tueKey).startUtc.getTime() + 11 * 3600_000);
  const friUtc = new Date(getIstDayBounds(friKey).startUtc.getTime() + 15 * 3600_000);
  const journeyLeadId = new Types.ObjectId();
  enquiriesStore.push({
    _id: journeyLeadId,
    name: 'Historical Journey Lead',
    mobile: '9778899001',
    status: 'ACTIVE',
    currentStage: 'DEAL_DONE', // Current stage is DEAL_DONE!
    assignedTo: mohitToken ? salesDirectMgr1Id : salesDirectMgr1Id,
    createdById: adminId,
    dealDone: { isConfirmed: true, confirmedAt: friUtc, price: 6500000 },
    createdAt: oldDateUtc,
  });
  activitiesStore.push(
    {
      _id: new Types.ObjectId(),
      enquiryId: journeyLeadId,
      performedBy: salesDirectMgr1Id,
      type: 'CALL_ATTEMPT',
      outcome: 'MEETING_DONE', // Quick-log meeting done on Monday!
      note: 'Monday meeting completed',
      createdAt: monUtc,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: journeyLeadId,
      performedBy: salesDirectMgr1Id,
      type: 'CALL_ATTEMPT',
      outcome: 'NEGOTIATION',
      note: 'Tuesday negotiation',
      createdAt: tueUtc,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: journeyLeadId,
      performedBy: salesDirectMgr1Id,
      type: 'DEAL_COMPLETED',
      outcome: 'DEAL_DONE',
      note: 'Friday closure',
      createdAt: friUtc,
    },
  );

  // Start HTTP Server on ephemeral port
  const app = createApp();
  const server = app.listen(0);
  const port = (server.address() as any).port as number;

  try {
    // Test 1: Save draft
    const draftRes = await httpRequest(port, 'PUT', '/api/v1/daily-work-reports/me/draft', salesUnderTl1Token, {
      totalCallsDone: 25,
      remarks: 'Working on morning leads',
    });
    check(
      draftRes.status === 200 &&
        draftRes.json?.data?.status === 'DRAFT' &&
        draftRes.json?.data?.totalCallsDone === 25 &&
        draftRes.json?.data?.callsConnected === null,
      '1. Employee saves a draft with partial manual fields',
    );

    // Test 8 & 9: Validation checks (connected > total, negative numbers)
    const exceedRes = await httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/submit', salesUnderTl1Token, {
      totalCallsDone: 10,
      callsConnected: 12,
    });
    check(exceedRes.status === 400, '8. Connected calls cannot exceed total calls');

    const negRes = await httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/submit', salesUnderTl1Token, {
      totalCallsDone: -5,
      callsConnected: 0,
    });
    check(negRes.status === 400, '9. Negative numbers are rejected');

    // Test 10: Zero calls handled safely without NaN/Infinity
    const zeroDraftRes = await httpRequest(port, 'PUT', '/api/v1/daily-work-reports/me/draft', mohitToken, {
      totalCallsDone: 0,
      callsConnected: 0,
      remarks: 'Training day',
    });
    check(
      zeroDraftRes.status === 200 && zeroDraftRes.json?.data?.connectionRate === 0,
      '10. Zero calls handled cleanly (0% without NaN/Infinity)',
    );

    // Test 11-16: Verify automatic counts for Sales Under TL1
    const autoReportRes = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', salesUnderTl1Token);
    const autoData = autoReportRes.json?.data;
    check(
      autoData?.freshLeads === 4,
      '11 & 12. Fresh leads = 4 (DATA_CALLING created by employee only; excludes other sources & 5 assigned leads)',
    );
    check(autoData?.siteVisitsDone === 2, '13 & 14. Site visits done = 2 (excludes planned/cancelled, deduplicates repeated save, counts 2 separate visits)');
    check(autoData?.meetingsDone === 1, '15. Meetings done = 1 (excludes planned, deduplicates task+activity)');
    check(autoData?.closuresDone === 1, '16. Closures done = 1 (excludes lost/negotiation/repeated updates/closed by other agent)');

    // Test 17: Historical counts survive subsequent stage changes
    const monDetail = await dailyWorkReportService.getEmployeeReportDetails(
      { id: salesDirectMgr1Id.toString(), name: 'Mohit Shah', email: 'mohit@neuways.test', role: 'SALES' },
      salesDirectMgr1Id.toString(),
      { date: monKey },
    );
    const friDetail = await dailyWorkReportService.getEmployeeReportDetails(
      { id: salesDirectMgr1Id.toString(), name: 'Mohit Shah', email: 'mohit@neuways.test', role: 'SALES' },
      salesDirectMgr1Id.toString(),
      { date: friKey },
    );
    check(
      monDetail.report.meetingsDone === 1 && friDetail.report.closuresDone === 1,
      '17. Historical counts survive subsequent stage changes (Mon meeting=1, Fri closure=1)',
    );

    // Test 2, 31, 32: Submit report & verify hierarchy notification + no duplicate on edit
    notificationsStore.length = 0;
    const submitRes = await httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/submit', salesUnderTl1Token, {
      totalCallsDone: 40,
      callsConnected: 20,
      remarks: 'Good progress today\n=CMD|"calc"!A0', // Also tests Excel formula injection sanitization later!
    });
    await fcmDispatchService.waitForIdle();
    const submittedAtFirst = submitRes.json?.data?.submittedAt;
    check(
      submitRes.status === 201 &&
        submitRes.json?.data?.status === 'SUBMITTED' &&
        submitRes.json?.data?.connectionRate === 50 &&
        Boolean(submittedAtFirst),
      '2. Employee submits a report with server-computed CRM snapshot & 50% rate',
    );

    const submitNotifRecipients = notificationsStore
      .filter((n) => n.type === 'WORK_REPORT_SUBMITTED')
      .map((n) => n.recipient.toString())
      .sort();
    const expectedNotifRecipients = [tl1Id.toString(), mgr1Id.toString(), adminId.toString()].sort();
    check(
      JSON.stringify(submitNotifRecipients) === JSON.stringify(expectedNotifRecipients),
      '31. Sales under TL submission notifies Reporting TL + Reporting Manager + Admin (not self or other team)',
    );

    // Test 3 & 32: Update same-day report -> preserves submittedAt, records revisionHistory, does NOT resend notification
    const notifCountBeforeEdit = notificationsStore.length;
    const updateRes = await httpRequest(port, 'PATCH', '/api/v1/daily-work-reports/me/update', salesUnderTl1Token, {
      totalCallsDone: 50,
      callsConnected: 25,
      remarks: '=HYPERLINK("http://evil.com","click")',
    });
    await fcmDispatchService.waitForIdle();
    check(
      updateRes.status === 200 &&
        updateRes.json?.data?.submittedAt === submittedAtFirst &&
        updateRes.json?.data?.totalCallsDone === 50 &&
        updateRes.json?.data?.revisionHistory?.length >= 2,
      '3. Same-day update preserves initial submittedAt and logs revision history',
    );
    check(
      notificationsStore.length === notifCountBeforeEdit,
      '32. Report edits do not duplicate submission notifications',
    );

    // Test 6 & 7: Duplicate & Concurrent submission creates strictly ONE report & ONE notification
    notificationsStore.length = 0;
    const concurrentResults = await Promise.all([
      httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/submit', mohitToken, {
        totalCallsDone: 30,
        callsConnected: 15,
        remarks: 'Concurrent 1',
      }),
      httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/submit', mohitToken, {
        totalCallsDone: 30,
        callsConnected: 15,
        remarks: 'Concurrent 2',
      }),
      httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/submit', mohitToken, {
        totalCallsDone: 30,
        callsConnected: 15,
        remarks: 'Concurrent 3',
      }),
    ]);
    await fcmDispatchService.waitForIdle();
    const mohitReportsToday = reportsStore.filter(
      (r) => normalizeId(r.employeeId) === salesDirectMgr1Id.toString() && r.reportDate === todayKey,
    );
    const mohitSubNotifs = notificationsStore.filter((n) => n.type === 'WORK_REPORT_SUBMITTED');
    check(
      concurrentResults.every((r) => r.status === 200 || r.status === 201) &&
        mohitReportsToday.length === 1 &&
        mohitSubNotifs.length === 2, // Manager Alpha + Admin User ONLY
      '6 & 7. Concurrent submission creates 1 report and notifies Manager + Admin once',
    );

    // Draft after submit blocked
    const draftAfterSubmit = await httpRequest(port, 'PUT', '/api/v1/daily-work-reports/me/draft', mohitToken, {
      totalCallsDone: 10,
      callsConnected: 5,
    });
    check(draftAfterSubmit.status === 409, '6b. Draft save blocked after submission (409)');

    // Test 4, 5, 37: Previous-day & future-date editing blocked through API
    const prevEditRes = await httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/submit', mohitToken, {
      date: yesterdayKey,
      totalCallsDone: 10,
      callsConnected: 5,
    });
    const prevPatchRes = await httpRequest(port, 'PATCH', '/api/v1/daily-work-reports/me/update', mohitToken, {
      date: yesterdayKey,
      totalCallsDone: 10,
      callsConnected: 5,
    });
    const futureRes = await httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/submit', mohitToken, {
      date: tomorrowKey,
      totalCallsDone: 10,
      callsConnected: 5,
    });
    check(
      prevEditRes.status === 403 && prevPatchRes.status === 403,
      '4 & 37. Previous-day report creation/editing blocked by server clock (403)',
    );
    check(futureRes.status === 400, '5. Future-date report submission blocked (400)');

    // Test 35: IST midnight boundary check
    const beforeMidnightIst = new Date('2026-12-16T18:29:59.000Z'); // 23:59:59 IST on 2026-12-16
    const atMidnightIst = new Date('2026-12-16T18:30:00.000Z'); // 00:00:00 IST on 2026-12-17
    check(
      getIstDateKey(beforeMidnightIst) === '2026-12-16' &&
        getIstDateKey(atMidnightIst) === '2026-12-17',
      '35a. IST midnight boundary maps 18:29:59Z -> Dec 16 and 18:30:00Z -> Dec 17',
    );
    let midnightBlocked = false;
    try {
      await dailyWorkReportService.updateReport(
        { id: salesUnderTl1Id.toString(), name: 'Sales Under TL1', email: 'salestl1@neuways.test', role: 'SALES' },
        { date: '2026-12-16', totalCallsDone: 60, callsConnected: 30 },
        { referenceNow: atMidnightIst },
      );
    } catch (e: any) {
      midnightBlocked = e?.statusCode === 403;
    }
    check(midnightBlocked, '35b. At 00:00:00 IST, previous IST day becomes read-only (403)');

    // Test 36: Same-day automatic metrics refresh after submission + safe past finalization
    const lateVisitEnqId = new Types.ObjectId();
    enquiriesStore.push({
      _id: lateVisitEnqId,
      name: 'Evening Visit Client',
      mobile: '9000011112',
      status: 'ACTIVE',
      currentStage: 'SITE_VISIT_PLAN',
      assignedTo: salesDirectMgr1Id,
      createdById: adminId,
      createdAt: oldDateUtc,
    });
    activitiesStore.push({
      _id: new Types.ObjectId(),
      enquiryId: lateVisitEnqId,
      performedBy: salesDirectMgr1Id,
      type: 'SITE_VISIT_COMPLETED',
      outcome: 'SITE_VISIT_COMPLETED',
      note: 'Evening visit at 6 PM',
      createdAt: new Date(todayMiddayUtc.getTime() + 600_000),
    });
    const refreshedRes = await httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/refresh', mohitToken, {});
    check(
      refreshedRes.status === 200 &&
        refreshedRes.json?.data?.siteVisitsDone === 1 &&
        refreshedRes.json?.data?.totalCallsDone === 30,
      '36. Same-day automatic metrics refresh after submission updates counts without touching manual calls',
    );

    // Safe past finalization check
    reportsStore.push({
      _id: new Types.ObjectId(),
      employeeId: salesDirectMgr1Id,
      employeeCode: formatEmpCodeForTest(salesDirectMgr1Id),
      employeeName: 'Mohit Shah',
      employeeRole: 'SALES',
      reportDate: friKey,
      totalCallsDone: 18,
      callsConnected: 9,
      freshLeads: 0,
      siteVisitsDone: 0,
      meetingsDone: 0,
      closuresDone: 0, // Unfinalized past report!
      remarks: 'Friday manual notes',
      status: 'SUBMITTED',
      submittedAt: friUtc,
      lastUpdatedAt: friUtc,
      finalizedAt: null,
      revisionHistory: [],
    });
    const finRes = await dailyWorkReportService.finalizePastUnfinalizedReports(new Date());
    const finalizedFriDoc = reportsStore.find(
      (r) => normalizeId(r.employeeId) === salesDirectMgr1Id.toString() && r.reportDate === friKey,
    );
    check(
      finRes.finalizedCount >= 1 &&
        finalizedFriDoc?.closuresDone === 1 &&
        finalizedFriDoc?.totalCallsDone === 18 &&
        Boolean(finalizedFriDoc?.finalizedAt),
      '36b. Safe daily finalization stamps past metrics without overwriting manual values',
    );

    // Test 18-25: Role-Based Hierarchy Authorization & Security
    const adminTeamRes = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/team?limit=50', adminToken);
    const adminTeamIds = (adminTeamRes.json?.data?.reports || []).map((r: any) => r.employeeId);
    check(
      adminTeamRes.status === 200 &&
        adminTeamIds.includes(mgr1Id.toString()) &&
        adminTeamIds.includes(tl1Id.toString()) &&
        adminTeamIds.includes(salesUnderTl1Id.toString()) &&
        adminTeamIds.includes(salesUnderMgr2Id.toString()) &&
        !adminTeamIds.includes(adminId.toString()),
      '18. Admin views all authorized Managers, TLs and Sales Agents',
    );

    const mgr1TeamRes = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/team?limit=50', mgr1Token);
    const mgr1TeamIds = (mgr1TeamRes.json?.data?.reports || []).map((r: any) => r.employeeId);
    check(
      mgr1TeamRes.status === 200 &&
        mgr1TeamIds.includes(salesDirectMgr1Id.toString()) &&
        mgr1TeamIds.includes(tl1Id.toString()) &&
        mgr1TeamIds.includes(salesUnderTl1Id.toString()) &&
        !mgr1TeamIds.includes(mgr2Id.toString()) &&
        !mgr1TeamIds.includes(salesUnderMgr2Id.toString()) &&
        !mgr1TeamIds.includes(adminId.toString()),
      '19-22. Manager views direct Sales, reporting TLs, nested TL Sales, and NEVER another Manager team or Admin',
    );

    const tl1TeamRes = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/team?limit=50', tl1Token);
    const tl1TeamIds = (tl1TeamRes.json?.data?.reports || []).map((r: any) => r.employeeId);
    check(
      tl1TeamRes.status === 200 &&
        tl1TeamIds.includes(salesUnderTl1Id.toString()) &&
        !tl1TeamIds.includes(salesDirectMgr1Id.toString()) &&
        !tl1TeamIds.includes(salesUnderTl2Id.toString()) &&
        !tl1TeamIds.includes(mgr1Id.toString()),
      '23. TL views strictly their own reporting Sales Agents',
    );

    const salesTeamAttempt = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/team', mohitToken);
    const salesOtherDetail = await httpRequest(
      port,
      'GET',
      `/api/v1/daily-work-reports/employees/${salesUnderTl1Id.toString()}`,
      mohitToken,
    );
    const mgrCrossDetail = await httpRequest(
      port,
      'GET',
      `/api/v1/daily-work-reports/employees/${salesUnderMgr2Id.toString()}`,
      mgr1Token,
    );
    const unauthRes = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me');
    check(
      salesTeamAttempt.status === 403 &&
        salesOtherDetail.status === 403 &&
        mgrCrossDetail.status === 403 &&
        unauthRes.status === 401,
      '24 & 25. Sales cannot access team or other employee reports (403); Manager blocked across teams (403); unauthenticated blocked (401)',
    );

    // Test 26 & 34: Pending employees appear in Team Reports, pagination (10/page), summary over complete dataset
    const page1Res = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/team?page=1&limit=10', adminToken);
    const page2Res = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/team?page=2&limit=10', adminToken);
    const p1Reports = page1Res.json?.data?.reports || [];
    const p2Reports = page2Res.json?.data?.reports || [];
    const p1Ids = new Set(p1Reports.map((r: any) => r.employeeId));
    const overlap = p2Reports.some((r: any) => p1Ids.has(r.employeeId));
    const pendingRow = [...p1Reports, ...p2Reports].find(
      (r: any) => r.employeeId === salesUnderMgr2Id.toString(),
    );
    const summaryObj = page1Res.json?.data?.summary;
    // Overall connection rate: Mohit (15/30) + SalesUnderTL1 (25/50) = 40/80 = 50%
    check(
      Boolean(pendingRow && pendingRow.status === 'PENDING' && pendingRow.totalCallsDone === null && pendingRow.closuresDone === 1),
      '26. Pending employees appear in team reports with live CRM counts and null manual fields',
    );
    check(
      p1Reports.length === 10 &&
        p2Reports.length === 4 && // 14 eligible non-admin employees total
        !overlap &&
        summaryObj?.totalEmployees === 14 &&
        summaryObj?.reportsSubmitted === 2 &&
        summaryObj?.reportsPending === 12 &&
        summaryObj?.totalCalls === 80 &&
        summaryObj?.callsConnected === 40 &&
        summaryObj?.overallConnectionRate === 50,
      '34. Pagination (10/page, no duplicate/missing rows) and complete-dataset summary totals are accurate',
    );

    // Test 27-30: 7:00 PM IST Daily Report Reminder & Idempotency
    notificationsStore.length = 0;
    jobsStore.length = 0;
    const scheduler = new NotificationSchedulerService();
    const sevenPmIst = new Date(getIstDayBounds(todayKey).startUtc.getTime() + 19 * 3600_000 + 60_000);
    // Make TL1 have a DRAFT report to test DRAFT reminder too!
    await dailyWorkReportService.saveDraft(
      { id: tl1Id.toString(), name: 'TL One', email: 'tl1@neuways.test', role: 'TEAM_LEADER' },
      { totalCallsDone: 5, remarks: 'Draft' },
    );
    await scheduler.runCycle(sevenPmIst);
    // Run a second cycle (retry / second worker / catch-up at 7:15 PM IST)
    await scheduler.runCycle(new Date(sevenPmIst.getTime() + 15 * 60_000));
    await fcmDispatchService.waitForIdle();

    const reminderNotifs = notificationsStore.filter((n) => n.type === 'DAILY_WORK_REPORT_REMINDER');
    const remindedIds = reminderNotifs.map((n) => n.recipient.toString());
    check(
      !remindedIds.includes(salesUnderTl1Id.toString()) &&
        !remindedIds.includes(mohitToken ? salesDirectMgr1Id.toString() : ''),
      '27. Submitted employees receive no 7 PM reminder',
    );
    check(
      remindedIds.includes(tl1Id.toString()) &&
        remindedIds.filter((id) => id === tl1Id.toString()).length === 1,
      '28. Draft employees receive exactly one 7 PM reminder',
    );
    const pendingRemSample = reminderNotifs.find((n) => n.recipient.toString() === mgr1Id.toString());
    check(
      remindedIds.includes(mgr1Id.toString()) &&
        pendingRemSample?.title === 'Daily Work Report Pending' &&
        pendingRemSample?.message === 'Please submit your daily work report for today before the end of the day.' &&
        pendingRemSample?.link?.includes('/manager/daily-work-report') &&
        reminderNotifs.length === 12, // 14 non-admin employees minus 2 submitted = 12 reminders total even across 2 scheduler cycles!
      '29 & 30. Pending employees receive 1 reminder with exact copy/link; scheduler retries produce 0 duplicates',
    );

    // Test 33: Excel Export permissions, completeness & formula injection prevention
    const salesExportAttempt = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/team/export', mohitToken);
    const adminExportRes = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/team/export', adminToken);
    const mgr2ExportRes = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/team/export', mgr2Token);
    const wb = xlsx.read(adminExportRes.buffer, { type: 'buffer' });
    const sheetRows = xlsx.utils.sheet_to_json<Record<string, any>>(wb.Sheets[wb.SheetNames[0]]);
    const salesTl1ExportRow = sheetRows.find((r) => r['Employee Name'] === 'Sales Under TL1');
    const wbMgr2 = xlsx.read(mgr2ExportRes.buffer, { type: 'buffer' });
    const mgr2Rows = xlsx.utils.sheet_to_json<Record<string, any>>(wbMgr2.Sheets[wbMgr2.SheetNames[0]]);
    check(
      salesExportAttempt.status === 403 &&
        adminExportRes.status === 200 &&
        sheetRows.length === 14 &&
        String(salesTl1ExportRow?.['Remarks'] || '').startsWith("'=HYPERLINK") &&
        mgr2Rows.every((r) => r['Employee Name'] !== 'Mohit Shah'),
      '33. Excel export enforces permissions, exports all 14 filtered rows, and neutralizes formula injection',
    );

    // Test 38 (Drilldown consistency & PII restriction)
    const drillRes = await httpRequest(
      port,
      'GET',
      `/api/v1/daily-work-reports/employees/${salesUnderTl1Id.toString()}/drilldown?metric=freshLeads`,
      tl1Token,
    );
    check(
      drillRes.status === 200 &&
        drillRes.json?.data?.records?.length === 4 &&
        drillRes.json?.data?.records?.every((r: any) => r.source === 'DATA_CALLING'),
      '38. Drill-down returns exact 4 matching Data Calling Fresh Leads for counter = 4',
    );

    // Test 39: Failed CRM metric query returns error/unavailable instead of silent zero
    const origFind = Enquiry.find;
    (Enquiry as any).find = () => {
      throw new Error('Simulated MongoDB timeout');
    };
    const failedMetricRes = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', mohitToken);
    const failedRefreshRes = await httpRequest(port, 'POST', '/api/v1/daily-work-reports/me/refresh', mohitToken, {});
    (Enquiry as any).find = origFind;
    check(
      failedMetricRes.status === 200 &&
        failedMetricRes.json?.data?.metricsUnavailable === true &&
        failedRefreshRes.status === 503,
      '39. Failed metric queries expose metricsUnavailable/503 error state instead of silently returning zero',
    );
  } finally {
    server.close();
    (mongoose.connection as any).readyState = origReady;
    (mongoose.connection as any).db = origDb;
    delete (User as any)._isMocked;
    delete (DailyWorkReport as any)._isMocked;
    delete (Enquiry as any)._isMocked;
    delete (EnquiryActivity as any)._isMocked;
    delete (FollowUpTask as any)._isMocked;
    delete (Notification as any)._isMocked;
    delete (ScheduledNotificationJob as any)._isMocked;
    delete (NotificationPreference as any)._isMocked;
    delete (DeviceToken as any)._isMocked;
  }

  console.log('------------------------------------------------------------');
  console.log(`Daily Work Report Suite Summary: ${passed} passed, ${failed} failed`);
  console.log('------------------------------------------------------------');
  if (failed > 0) {
    process.exit(1);
  }
}

function formatEmpCodeForTest(id: Types.ObjectId): string {
  return `EMP-${id.toString().slice(-6).toUpperCase()}`;
}

runTests().catch((err) => {
  console.error('Fatal test suite error:', err);
  process.exit(1);
});
