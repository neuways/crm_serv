/**
 * Neuways CRM - Data Calling Lead Source & Daily Work Report Fresh Leads Regression Suite
 *
 * Tests all acceptance criteria for:
 *  1. Centralized Data Calling lead source constants, normalization & persistence
 *  2. 15 mixed-source leads (5 Data Calling -> Fresh Leads = 5, Drilldown = 5, Total = 15)
 *  3. Assignment from another employee does not count as recipient's Fresh Lead
 *  4. Adding 1 more Data Calling lead -> 6; adding Website Enquiry -> remains 6
 *  5. Updating an older Data Calling lead does not count today & preserves createdAt
 *  6. Completing a follow-up does not inflate Fresh Leads
 *  7. Reassigning an existing Data Calling lead does not duplicate Fresh Leads
 *  8. Different report date selection & IST midnight boundaries
 *  9. Admin, Manager, and Team Leader views & target employee ID attribution
 * 10. Deleted, archived, and duplicate exclusion rules
 * 11. Live source edit inclusion/exclusion vs finalized historical snapshot protection
 */

import http from 'node:http';
import mongoose, { Types } from 'mongoose';
import { createApp } from '../app.js';
import { authService } from '../services/auth.service.js';
import { dailyWorkReportService } from '../services/daily-work-report.service.js';
import { setFirebaseUnconfiguredForTests } from '../config/firebase.js';
import { User } from '../models/user.model.js';
import { DailyWorkReport } from '../models/daily-work-report.model.js';
import {
  DATA_CALLING_LEAD_SOURCE,
  DEFAULT_LEAD_SOURCE,
  Enquiry,
  LEAD_SOURCE_OPTIONS,
  formatLeadSourceLabel,
  normalizeLeadSource,
} from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { DoNotContact } from '../models/do-not-contact.model.js';
import { LeadAssignmentHistory } from '../models/lead-assignment-history.model.js';
import { Notification } from '../models/notification.model.js';
import { NotificationPreference } from '../models/notification-preference.model.js';
import { DeviceToken } from '../models/device-token.model.js';
import { ScheduledNotificationJob } from '../models/scheduled-notification-job.model.js';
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
  if (obj._id && obj._id !== val) return normalizeId(obj._id);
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

function wrapDoc(raw: Doc, onSave: (doc: Doc) => void): Doc {
  const doc = { ...raw };
  doc.populate = async () => doc;
  doc.toObject = () => ({ ...doc });
  doc.save = async () => {
    doc.updatedAt = new Date();
    onSave(doc);
    return doc;
  };
  return doc;
}

function createQueryChain<T extends Doc>(
  resolver: () => T[] | Promise<T[]>,
  onSave?: (doc: Doc) => void,
) {
  let sortSpec: Record<string, 1 | -1> | null = null;
  let skipVal = 0;
  let limitVal: number | null = null;
  let isLean = false;
  const run = async () => {
    const raw = await resolver();
    let out = raw.map((r) => (onSave && !isLean ? wrapDoc(r, onSave) : { ...r }));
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
    lean: () => {
      isLean = true;
      return chain;
    },
    populate: () => chain,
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
    sort: () => chain,
    lean: () => chain,
    populate: () => chain,
    then: (res: any, rej?: any) => Promise.resolve(resolver()).then(res, rej),
  };
  return chain;
}

async function httpRequest(
  port: number,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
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
            // Non-JSON
          }
          resolve({ status: res.statusCode || 0, json });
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
  console.log('Neuways CRM - Data Calling & Fresh Leads Regression Suite');
  console.log('============================================================');

  // 0. Centralized constants & normalization checks
  check(
    DATA_CALLING_LEAD_SOURCE === 'DATA_CALLING' &&
      DEFAULT_LEAD_SOURCE === 'Website Enquiry' &&
      LEAD_SOURCE_OPTIONS.some((o) => o.value === 'DATA_CALLING' && o.label === 'Data Calling') &&
      formatLeadSourceLabel('DATA_CALLING') === 'Data Calling' &&
      normalizeLeadSource('Data Calling') === 'DATA_CALLING' &&
      normalizeLeadSource('DATA_CALLING') === 'DATA_CALLING' &&
      normalizeLeadSource('Website Enquiry') === 'Website Enquiry',
    '0. Centralized Lead Source constants, label formatting & normalization preserved',
  );

  setFirebaseUnconfiguredForTests(true);
  const origReady = mongoose.connection.readyState;
  const origDb = (mongoose.connection as any).db;
  (mongoose.connection as any).readyState = 1;
  (mongoose.connection as any).db = { mock: true };

  const usersStore: Doc[] = [];
  const enquiriesStore: Doc[] = [];
  const activitiesStore: Doc[] = [];
  const tasksStore: Doc[] = [];
  const reportsStore: Doc[] = [];
  const assignmentHistoryStore: Doc[] = [];
  const notificationsStore: Doc[] = [];
  const jobsStore: Doc[] = [];

  const applyMockPatch = (doc: Doc, update: Doc = {}) => {
    if (update.$set) {
      Object.assign(doc, update.$set);
    }
    if (update.$addToSet) {
      for (const [k, v] of Object.entries(update.$addToSet)) {
        const arr = Array.isArray(doc[k]) ? doc[k] : [];
        const items =
          v && typeof v === 'object' && '$each' in (v as Doc)
            ? ((v as Doc).$each as unknown[])
            : [v];
        for (const item of items) arr.push(item);
        doc[k] = arr;
      }
    }
    if (!update.$set && !update.$addToSet) {
      for (const [k, v] of Object.entries(update)) {
        if (!k.startsWith('$')) doc[k] = v;
      }
    }
    doc.updatedAt = new Date();
  };

  const upsertEnquiry = (doc: Doc) => {
    const idStr = normalizeId(doc._id);
    const idx = enquiriesStore.findIndex((e) => normalizeId(e._id) === idStr);
    const copy = { ...doc };
    delete copy.save;
    delete copy.populate;
    delete copy.toObject;
    if (!copy.createdAt) copy.createdAt = new Date();
    if (!copy.updatedAt) copy.updatedAt = new Date();
    if (idx >= 0) {
      enquiriesStore[idx] = { ...enquiriesStore[idx], ...copy };
    } else {
      enquiriesStore.push(copy);
    }
  };

  (User as any)._isMocked = true;
  (User as any).find = (filter: Doc = {}) =>
    createQueryChain(() => usersStore.filter((u) => matchesFilter(u, filter)));
  (User as any).findById = (id: unknown) =>
    createSingleChain(() => {
      const idStr = normalizeId(id);
      const found = usersStore.find((u) => normalizeId(u._id) === idStr);
      return found ? { ...found } : null;
    });
  (User as any).findOne = (filter: Doc = {}) =>
    createSingleChain(() => {
      const found = usersStore.find((u) => matchesFilter(u, filter));
      return found ? { ...found } : null;
    });

  (Enquiry as any)._isMocked = true;
  (Enquiry as any).find = (filter: Doc = {}) =>
    createQueryChain(
      () => enquiriesStore.filter((e) => matchesFilter(e, filter)),
      upsertEnquiry,
    );
  (Enquiry as any).findById = (id: unknown) =>
    createSingleChain(() => {
      const idStr = normalizeId(id);
      const found = enquiriesStore.find((e) => normalizeId(e._id) === idStr);
      return found ? wrapDoc(found, upsertEnquiry) : null;
    });
  (Enquiry as any).findOne = (filter: Doc = {}) =>
    createSingleChain(() => {
      const found = enquiriesStore.find((e) => matchesFilter(e, filter));
      return found ? wrapDoc(found, upsertEnquiry) : null;
    });
  (Enquiry as any).countDocuments = async (filter: Doc = {}) =>
    enquiriesStore.filter((e) => matchesFilter(e, filter)).length;
  const origEnquirySave = (Enquiry.prototype as any).save;
  (Enquiry.prototype as any).save = async function () {
    const raw = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    if (!raw._id) raw._id = new Types.ObjectId();
    if (!raw.createdAt) raw.createdAt = new Date();
    raw.updatedAt = new Date();
    this._id = raw._id;
    this.createdAt = raw.createdAt;
    this.updatedAt = raw.updatedAt;
    upsertEnquiry(raw);
    return this;
  };

  (EnquiryActivity as any)._isMocked = true;
  (EnquiryActivity as any).find = (filter: Doc = {}) =>
    createQueryChain(() => activitiesStore.filter((a) => matchesFilter(a, filter)));
  const origActivitySave = (EnquiryActivity.prototype as any).save;
  (EnquiryActivity.prototype as any).save = async function () {
    const doc = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    if (!doc._id) doc._id = new Types.ObjectId();
    doc.createdAt = doc.createdAt || new Date();
    activitiesStore.push(doc);
    return doc;
  };

  (FollowUpTask as any)._isMocked = true;
  (FollowUpTask as any).find = (filter: Doc = {}) =>
    createQueryChain(() => tasksStore.filter((t) => matchesFilter(t, filter)));
  const origTaskSave = (FollowUpTask.prototype as any).save;
  (FollowUpTask.prototype as any).save = async function () {
    const doc = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    if (!doc._id) doc._id = new Types.ObjectId();
    doc.createdAt = doc.createdAt || new Date();
    tasksStore.push(doc);
    return doc;
  };
  (FollowUpTask as any).updateMany = async () => ({ matchedCount: 0, modifiedCount: 0 });

  (DoNotContact as any)._isMocked = true;
  (DoNotContact as any).findOne = () => createSingleChain(() => null);
  (DoNotContact as any).find = () => createQueryChain(() => []);

  (LeadAssignmentHistory as any)._isMocked = true;
  (LeadAssignmentHistory as any).findOne = (filter: Doc = {}) =>
    createSingleChain(() => assignmentHistoryStore.find((h) => matchesFilter(h, filter)) || null);
  (LeadAssignmentHistory as any).find = (filter: Doc = {}) =>
    createQueryChain(() => assignmentHistoryStore.filter((h) => matchesFilter(h, filter)));
  (LeadAssignmentHistory as any).create = async (payload: Doc) => {
    const doc = { _id: new Types.ObjectId(), createdAt: new Date(), ...payload };
    assignmentHistoryStore.push(doc);
    return doc;
  };
  const origHistorySave = (LeadAssignmentHistory.prototype as any).save;
  (LeadAssignmentHistory.prototype as any).save = async function () {
    const doc = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    if (!doc._id) doc._id = new Types.ObjectId();
    doc.createdAt = doc.createdAt || new Date();
    doc.updatedAt = new Date();
    assignmentHistoryStore.push(doc);
    this._id = doc._id;
    return this;
  };

  (DailyWorkReport as any)._isMocked = true;
  (DailyWorkReport as any).find = (filter: Doc = {}) =>
    createQueryChain(() => reportsStore.filter((r) => matchesFilter(r, filter)));
  (DailyWorkReport as any).findOne = (filter: Doc = {}) =>
    createSingleChain(() => {
      const found = reportsStore.find((r) => matchesFilter(r, filter));
      return found ? { ...found } : null;
    });
  (DailyWorkReport as any).updateOne = async (filter: Doc, update: Doc) => {
    const found = reportsStore.find((r) => matchesFilter(r, filter));
    if (!found) return { matchedCount: 0, modifiedCount: 0 };
    if (update.$set) Object.assign(found, update.$set);
    return { matchedCount: 1, modifiedCount: 1 };
  };

  (Notification as any)._isMocked = true;
  (Notification as any).find = (filter: Doc = {}) =>
    createQueryChain(() => notificationsStore.filter((n) => matchesFilter(n, filter)));
  (Notification as any).findOne = (filter: Doc = {}) =>
    createSingleChain(() => notificationsStore.find((n) => matchesFilter(n, filter)) || null);
  (Notification as any).findById = (id: unknown) =>
    createSingleChain(() => {
      const idStr = normalizeId(id);
      return notificationsStore.find((n) => normalizeId(n._id) === idStr) || null;
    });
  (Notification as any).countDocuments = async (filter: Doc = {}) =>
    notificationsStore.filter((n) => matchesFilter(n, filter)).length;
  const origNotifSave = (Notification.prototype as any).save;
  (Notification.prototype as any).save = async function () {
    const doc = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    if (!doc._id) doc._id = new Types.ObjectId();
    doc.createdAt = doc.createdAt || new Date();
    doc.updatedAt = new Date();
    notificationsStore.push(doc);
    this._id = doc._id;
    return this;
  };
  (Notification as any).updateOne = async (filter: Doc, update: Doc) => {
    const doc = notificationsStore.find((n) => matchesFilter(n, filter));
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    applyMockPatch(doc, update);
    return { matchedCount: 1, modifiedCount: 1 };
  };
  (Notification as any).updateMany = async (filter: Doc, update: Doc) => {
    let count = 0;
    for (const doc of notificationsStore) {
      if (matchesFilter(doc, filter)) {
        applyMockPatch(doc, update);
        count += 1;
      }
    }
    return { matchedCount: count, modifiedCount: count };
  };
  (NotificationPreference as any)._isMocked = true;
  (NotificationPreference as any).findOne = () => createSingleChain(() => null);
  (DeviceToken as any)._isMocked = true;
  (DeviceToken as any).find = () => createQueryChain(() => []);
  (ScheduledNotificationJob as any)._isMocked = true;
  (ScheduledNotificationJob as any).find = (filter: Doc = {}) =>
    createQueryChain(() => jobsStore.filter((j) => matchesFilter(j, filter)));
  (ScheduledNotificationJob as any).findOne = (filter: Doc = {}) =>
    createSingleChain(() => jobsStore.find((j) => matchesFilter(j, filter)) || null);
  const origJobSave = (ScheduledNotificationJob.prototype as any).save;
  (ScheduledNotificationJob.prototype as any).save = async function () {
    const doc = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    if (!doc._id) doc._id = new Types.ObjectId();
    doc.createdAt = doc.createdAt || new Date();
    doc.updatedAt = new Date();
    const idx = jobsStore.findIndex((j) => normalizeId(j._id) === normalizeId(doc._id));
    if (idx >= 0) jobsStore[idx] = doc;
    else jobsStore.push(doc);
    this._id = doc._id;
    return this;
  };
  (ScheduledNotificationJob as any).findOneAndUpdate = async (
    filter: Doc,
    update: Doc,
    opts: Doc = {},
  ) => {
    let doc = jobsStore.find((j) => matchesFilter(j, filter));
    if (!doc && opts.upsert) {
      doc = { _id: new Types.ObjectId(), ...filter, createdAt: new Date() };
      jobsStore.push(doc);
    }
    if (!doc) return null;
    applyMockPatch(doc, update);
    return doc;
  };
  (ScheduledNotificationJob as any).updateOne = async (filter: Doc, update: Doc) => {
    const doc = jobsStore.find((j) => matchesFilter(j, filter));
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    applyMockPatch(doc, update);
    return { matchedCount: 1, modifiedCount: 1 };
  };
  (ScheduledNotificationJob as any).updateMany = async (filter: Doc, update: Doc) => {
    let count = 0;
    for (const doc of jobsStore) {
      if (matchesFilter(doc, filter)) {
        applyMockPatch(doc, update);
        count += 1;
      }
    }
    return { matchedCount: count, modifiedCount: count };
  };

  const now = new Date();
  const todayKey = getIstDateKey(now);
  const yesterdayKey = shiftCalendarDateKey(todayKey, -1);
  const joinedLongAgo = new Date(Date.now() - 30 * 86_400_000);

  const adminId = new Types.ObjectId();
  const mgrId = new Types.ObjectId();
  const tlId = new Types.ObjectId();
  const sales1Id = new Types.ObjectId();
  const sales2Id = new Types.ObjectId();

  usersStore.push(
    {
      _id: adminId,
      name: 'Admin Chief',
      email: 'admin@neuways.test',
      role: 'ADMIN',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: joinedLongAgo,
    },
    {
      _id: mgrId,
      name: 'Manager Priya',
      email: 'mgr@neuways.test',
      role: 'MANAGER',
      isActive: true,
      isTeamActive: true,
      managerId: null,
      createdAt: joinedLongAgo,
    },
    {
      _id: tlId,
      name: 'TL Arjun',
      email: 'tl@neuways.test',
      role: 'TEAM_LEADER',
      isActive: true,
      isTeamActive: true,
      managerId: mgrId,
      createdAt: joinedLongAgo,
    },
    {
      _id: sales1Id,
      name: 'Sales Riya',
      email: 'riya@neuways.test',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: tlId,
      createdAt: joinedLongAgo,
    },
    {
      _id: sales2Id,
      name: 'Sales Kabir',
      email: 'kabir@neuways.test',
      role: 'SALES',
      isActive: true,
      isTeamActive: true,
      managerId: tlId,
      createdAt: joinedLongAgo,
    },
  );
  invalidateUserDirectoryCache();

  const makeToken = (u: Doc) =>
    authService.generateToken({
      id: u._id.toString(),
      email: u.email,
      role: u.role,
    });

  const adminToken = makeToken(usersStore[0]);
  const mgrToken = makeToken(usersStore[1]);
  const tlToken = makeToken(usersStore[2]);
  const sales1Token = makeToken(usersStore[3]);
  const sales2Token = makeToken(usersStore[4]);

  const app = createApp();
  const server = app.listen(0);
  const port = (server.address() as any).port as number;

  try {
    // 1. Create 15 leads for Sales Riya:
    //    5 Data Calling, 3 Website Enquiry, 2 Social Media, 4 Phone Call, 1 Referral
    let phoneCounter = 9100000000;
    const createLead = async (token: string, name: string, source: string, assignedToId?: string) => {
      phoneCounter += 1;
      return httpRequest(port, 'POST', '/api/v1/enquiries', token, {
        name,
        mobile: String(phoneCounter),
        source,
        projectName: 'Skyline',
        ...(assignedToId ? { assignedToId } : {}),
      });
    };

    const createdDcIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const res = await createLead(sales1Token, `DC Lead ${i}`, 'DATA_CALLING');
      if (res.json?.data?.enquiry?.id || res.json?.data?.enquiry?._id) {
        createdDcIds.push(res.json.data.enquiry.id || res.json.data.enquiry._id);
      }
    }
    const createdWebIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const res = await createLead(sales1Token, `Web Lead ${i}`, 'Website Enquiry');
      if (res.json?.data?.enquiry?.id || res.json?.data?.enquiry?._id) {
        createdWebIds.push(res.json.data.enquiry.id || res.json.data.enquiry._id);
      }
    }
    for (let i = 1; i <= 2; i++) {
      await createLead(sales1Token, `Social Lead ${i}`, 'Social Media');
    }
    for (let i = 1; i <= 4; i++) {
      await createLead(sales1Token, `Phone Lead ${i}`, 'Phone Call');
    }
    await createLead(sales1Token, 'Referral Lead 1', 'Referral');

    // Verify persistence of Data Calling after fetch (refresh)
    const fetchOneRes = await httpRequest(
      port,
      'GET',
      `/api/v1/enquiries/${createdDcIds[0]}`,
      sales1Token,
    );
    check(
      fetchOneRes.status === 200 && fetchOneRes.json?.data?.enquiry?.source === 'DATA_CALLING',
      '1a. Data Calling source persists in database and returns DATA_CALLING on reload',
    );

    const sales1ReportRes = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);
    const sales1DrillRes = await httpRequest(
      port,
      'GET',
      `/api/v1/daily-work-reports/employees/${sales1Id.toString()}/drilldown?metric=freshLeads`,
      sales1Token,
    );
    check(
      enquiriesStore.filter((e) => normalizeId(e.createdById) === sales1Id.toString()).length === 15 &&
        sales1ReportRes.json?.data?.freshLeads === 5 &&
        sales1DrillRes.json?.data?.pagination?.total === 5 &&
        sales1DrillRes.json?.data?.records?.length === 5 &&
        sales1DrillRes.json?.data?.records?.every((r: any) => r.source === 'DATA_CALLING'),
      '1b. 15 mixed-source leads -> Total Leads = 15, Fresh Leads = 5, Inspection Records = 5 (only DATA_CALLING)',
    );

    // 2. Another employee creates a Data Calling lead and assigns it to Sales Riya -> Fresh Leads remains 5
    const otherCreatedRes = await createLead(
      adminToken,
      'Admin DC Assigned To Riya',
      'DATA_CALLING',
      sales1Id.toString(),
    );
    const afterOtherAssigned = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);
    check(
      otherCreatedRes.status === 201 && afterOtherAssigned.json?.data?.freshLeads === 5,
      '2. Data Calling lead created by another employee & assigned to Riya does not increment Riya Fresh Leads (remains 5)',
    );

    // 3. Riya creates one more Data Calling lead -> becomes 6
    await createLead(sales1Token, 'DC Lead 6', 'DATA_CALLING');
    const afterSixth = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);
    check(
      afterSixth.json?.data?.freshLeads === 6,
      '3. Creating one more Data Calling lead increments Fresh Leads to 6',
    );

    // 4. Riya creates a Website Enquiry lead -> remains 6
    await createLead(sales1Token, 'Web Lead 4', 'Website Enquiry');
    const afterExtraWeb = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);
    check(
      afterExtraWeb.json?.data?.freshLeads === 6,
      '4. Creating a Website Enquiry lead keeps Fresh Leads at 6',
    );

    // 5. Riya updates an older Data Calling lead -> Today's Fresh Leads remains 6 and createdAt is preserved
    const oldCreatedAt = new Date(getIstDayBounds(yesterdayKey).startUtc.getTime() + 10 * 3600_000);
    const olderDcId = new Types.ObjectId();
    enquiriesStore.push({
      _id: olderDcId,
      name: 'Older DC Lead',
      mobile: '9988001122',
      normalizedMobile: '+919988001122',
      source: 'DATA_CALLING',
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'FOLLOW_UP',
      createdById: sales1Id,
      assignedTo: sales1Id,
      managerId: mgrId,
      createdAt: oldCreatedAt,
      updatedAt: oldCreatedAt,
    });
    const updateOlderRes = await httpRequest(
      port,
      'PATCH',
      `/api/v1/enquiries/${olderDcId.toString()}`,
      sales1Token,
      { projectName: 'Updated Skyline' },
    );
    const storedOlder = enquiriesStore.find((e) => normalizeId(e._id) === olderDcId.toString());
    const afterOlderUpdate = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);
    check(
      updateOlderRes.status === 200 &&
        new Date(storedOlder!.createdAt).getTime() === oldCreatedAt.getTime() &&
        afterOlderUpdate.json?.data?.freshLeads === 6,
      '5. Updating an older Data Calling lead preserves createdAt and keeps today Fresh Leads = 6',
    );

    // 6. Completing a follow-up does not inflate Fresh Leads
    activitiesStore.push({
      _id: new Types.ObjectId(),
      enquiryId: olderDcId,
      performedBy: sales1Id,
      type: 'FOLLOW_UP_ADDED',
      outcome: 'CONNECTED',
      note: 'Spoke with client',
      createdAt: new Date(),
    });
    const afterFollowUp = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);
    check(
      afterFollowUp.json?.data?.freshLeads === 6,
      '6. Completing a follow-up keeps Fresh Leads at 6',
    );

    // 7. Reassigning an existing Data Calling lead does not duplicate Fresh Lead count
    const reassignRes = await httpRequest(
      port,
      'PATCH',
      `/api/v1/enquiries/${createdDcIds[0]}/assign`,
      adminToken,
      { assignedToId: sales2Id.toString() },
    );
    const afterReassignRiya = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);
    const afterReassignKabir = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales2Token);
    check(
      reassignRes.status === 200 &&
        afterReassignRiya.json?.data?.freshLeads === 6 &&
        afterReassignKabir.json?.data?.freshLeads === 0,
      '7. Reassigning a Data Calling lead keeps creator Fresh Leads = 6 and does not credit assignee',
    );

    // 8. Select different report date -> only Data Calling leads created on that date are counted
    const yesterdayReport = await httpRequest(
      port,
      'GET',
      `/api/v1/daily-work-reports/me?date=${yesterdayKey}`,
      sales1Token,
    );
    check(
      yesterdayReport.status === 200 && yesterdayReport.json?.data?.freshLeads === 1,
      '8. Selecting yesterday returns only the 1 older Data Calling lead created yesterday',
    );

    // 9. IST midnight boundary verification
    const boundaryEmpId = new Types.ObjectId();
    enquiriesStore.push(
      {
        _id: new Types.ObjectId(),
        name: 'Before IST Midnight',
        mobile: '9800000001',
        source: 'DATA_CALLING',
        status: 'ACTIVE',
        createdById: boundaryEmpId,
        createdAt: new Date('2026-12-16T18:29:59.999Z'), // 23:59:59.999 IST on 2026-12-16
      },
      {
        _id: new Types.ObjectId(),
        name: 'At IST Midnight',
        mobile: '9800000002',
        source: 'DATA_CALLING',
        status: 'ACTIVE',
        createdById: boundaryEmpId,
        createdAt: new Date('2026-12-16T18:30:00.000Z'), // 00:00:00.000 IST on 2026-12-17
      },
    );
    const istBatch = await dailyWorkReportService.computeAutomaticMetricsBatch({
      employeeIds: [boundaryEmpId.toString()],
      startDateKey: '2026-12-16',
      endDateKey: '2026-12-17',
    });
    check(
      istBatch.get(`${boundaryEmpId.toString()}::2026-12-16`)?.counts.freshLeads === 1 &&
        istBatch.get(`${boundaryEmpId.toString()}::2026-12-17`)?.counts.freshLeads === 1,
      '9. IST midnight boundary separates 18:29:59.999Z (Dec 16) from 18:30:00.000Z (Dec 17)',
    );

    // 10. Admin, Manager, and TL employee reports use target employee ID (not reviewer ID) & match drilldown
    const [adminEmpRes, mgrEmpRes, tlEmpRes, tlTeamRes, tlDrillRes] = await Promise.all([
      httpRequest(port, 'GET', `/api/v1/daily-work-reports/employees/${sales1Id.toString()}`, adminToken),
      httpRequest(port, 'GET', `/api/v1/daily-work-reports/employees/${sales1Id.toString()}`, mgrToken),
      httpRequest(port, 'GET', `/api/v1/daily-work-reports/employees/${sales1Id.toString()}`, tlToken),
      httpRequest(port, 'GET', '/api/v1/daily-work-reports/team?limit=50', tlToken),
      httpRequest(
        port,
        'GET',
        `/api/v1/daily-work-reports/employees/${sales1Id.toString()}/drilldown?metric=freshLeads`,
        tlToken,
      ),
    ]);
    const tlRowForRiya = (tlTeamRes.json?.data?.reports || []).find(
      (r: any) => r.employeeId === sales1Id.toString(),
    );
    check(
      adminEmpRes.json?.data?.report?.freshLeads === 6 &&
        mgrEmpRes.json?.data?.report?.freshLeads === 6 &&
        tlEmpRes.json?.data?.report?.freshLeads === 6 &&
        tlRowForRiya?.freshLeads === 6 &&
        tlDrillRes.json?.data?.pagination?.total === 6,
      '10. Admin, Manager & TL reports compute target employee Fresh Leads = 6 and match drilldown count',
    );

    // 11. Deleted, archived, and duplicate exclusion
    enquiriesStore.push(
      {
        _id: new Types.ObjectId(),
        name: 'Soft Deleted DC',
        mobile: '9800000011',
        source: 'DATA_CALLING',
        createdById: sales1Id,
        createdAt: new Date(),
        isDeleted: true,
      },
      {
        _id: new Types.ObjectId(),
        name: 'Archived DC',
        mobile: '9800000012',
        source: 'DATA_CALLING',
        createdById: sales1Id,
        createdAt: new Date(),
        isArchived: true,
      },
      {
        _id: new Types.ObjectId(),
        name: 'Duplicate DC',
        mobile: '9800000013',
        source: 'DATA_CALLING',
        createdById: sales1Id,
        createdAt: new Date(),
        isDuplicate: true,
      },
    );
    const afterExclusions = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);
    check(
      afterExclusions.json?.data?.freshLeads === 6,
      '11. Deleted, archived, and duplicate-marked DATA_CALLING leads are excluded',
    );

    // 12. Live source edits (Website Enquiry -> DATA_CALLING -> Website Enquiry) & finalized historical snapshot protection
    await httpRequest(port, 'PATCH', `/api/v1/enquiries/${createdWebIds[0]}`, sales1Token, {
      source: 'DATA_CALLING',
    });
    const afterSwitchToDc = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);
    await httpRequest(port, 'PATCH', `/api/v1/enquiries/${createdWebIds[0]}`, sales1Token, {
      source: 'Website Enquiry',
    });
    const afterSwitchAway = await httpRequest(port, 'GET', '/api/v1/daily-work-reports/me', sales1Token);

    const finalizedPastKey = shiftCalendarDateKey(todayKey, -3);
    reportsStore.push({
      _id: new Types.ObjectId(),
      employeeId: sales1Id,
      reportDate: finalizedPastKey,
      status: 'SUBMITTED',
      totalCallsDone: 20,
      callsConnected: 10,
      freshLeads: 9,
      siteVisitsDone: 0,
      meetingsDone: 0,
      closuresDone: 0,
      finalizedAt: new Date(Date.now() - 2 * 86_400_000),
      revisionHistory: [],
    });
    const finalizedPastRes = await httpRequest(
      port,
      'GET',
      `/api/v1/daily-work-reports/me?date=${finalizedPastKey}`,
      sales1Token,
    );
    check(
      afterSwitchToDc.json?.data?.freshLeads === 7 &&
        afterSwitchAway.json?.data?.freshLeads === 6 &&
        finalizedPastRes.json?.data?.freshLeads === 9,
      '12. Live source edits update Fresh Leads (6 -> 7 -> 6) while finalized historical snapshots stay locked (9)',
    );
  } finally {
    server.close();
    (mongoose.connection as any).readyState = origReady;
    (mongoose.connection as any).db = origDb;
    (Enquiry.prototype as any).save = origEnquirySave;
    (EnquiryActivity.prototype as any).save = origActivitySave;
    (FollowUpTask.prototype as any).save = origTaskSave;
    (LeadAssignmentHistory.prototype as any).save = origHistorySave;
    (Notification.prototype as any).save = origNotifSave;
    (ScheduledNotificationJob.prototype as any).save = origJobSave;
    delete (User as any)._isMocked;
    delete (Enquiry as any)._isMocked;
    delete (EnquiryActivity as any)._isMocked;
    delete (FollowUpTask as any)._isMocked;
    delete (DoNotContact as any)._isMocked;
    delete (LeadAssignmentHistory as any)._isMocked;
    delete (DailyWorkReport as any)._isMocked;
    delete (Notification as any)._isMocked;
    delete (NotificationPreference as any)._isMocked;
    delete (DeviceToken as any)._isMocked;
    delete (ScheduledNotificationJob as any)._isMocked;
  }

  console.log('------------------------------------------------------------');
  console.log(`Data Calling Suite Summary: ${passed} passed, ${failed} failed`);
  console.log('------------------------------------------------------------');
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test failure:', err);
  process.exit(1);
});
