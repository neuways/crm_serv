/**
 * Marketing Manager Role — Security, Confidentiality, Performance Matrix & Assignment Tests
 *
 * Uses isolated in-memory mocked Mongoose models and a real Express HTTP app (never touches production MongoDB).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { Types } from 'mongoose';
import { createApp } from '../app.js';
import { User } from '../models/user.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { LeadAssignmentHistory } from '../models/lead-assignment-history.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { authService } from '../services/auth.service.js';
import { userService } from '../services/user.service.js';
import { enquiryService } from '../services/enquiry.service.js';
import { notificationService } from '../services/notification.service.js';
import * as xlsx from 'xlsx';
import { bulkImportService } from '../services/bulk-import.service.js';
import { BulkImport } from '../models/bulk-import.model.js';
import { propertyMappingService } from '../services/property-mapping.service.js';
import { invalidateUserDirectoryCache } from '../utils/user-directory-cache.js';
import {
  MM_OUTCOME_COLUMNS,
  sanitizeBulkImportPayload,
  sanitizeContactText,
} from '../services/marketing-manager.service.js';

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

const run = async () => {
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

  console.log('\n=== Marketing Manager Security & Integration Suite ===\n');

  // Deterministic fixed IST reference clock: 2026-12-28 03:30 PM IST (10:00:00 UTC)
  // Prevents tests from depending on the wall-clock time when npm test runs.
  const RealDate = globalThis.Date;
  const FIXED_NOW_ISO = '2026-12-28T10:00:00.000Z';
  const FIXED_NOW_MS = RealDate.parse(FIXED_NOW_ISO);
  const FixedDate = function (this: any, ...args: any[]) {
    if (!new.target) return new RealDate(FIXED_NOW_MS).toString();
    if (args.length === 0) return new RealDate(FIXED_NOW_MS);
    if (args.length === 1) return new RealDate(args[0]);
    return new RealDate(
      args[0],
      args[1],
      args[2] ?? 1,
      args[3] ?? 0,
      args[4] ?? 0,
      args[5] ?? 0,
      args[6] ?? 0,
    );
  } as unknown as DateConstructor;
  Object.defineProperty(FixedDate, 'prototype', { value: RealDate.prototype });
  Object.setPrototypeOf(FixedDate, RealDate);
  FixedDate.now = () => FIXED_NOW_MS;
  FixedDate.parse = RealDate.parse;
  FixedDate.UTC = RealDate.UTC;
  globalThis.Date = FixedDate;

  // --- Fixture IDs ---
  const adminId = new Types.ObjectId();
  const mm1Id = new Types.ObjectId();
  const mm2Id = new Types.ObjectId();
  const mmInactiveId = new Types.ObjectId();
  const mgr1Id = new Types.ObjectId();
  const mgr2Id = new Types.ObjectId();
  const tl1Id = new Types.ObjectId();
  const tl2Id = new Types.ObjectId();
  const sa1Id = new Types.ObjectId(); // under tl1 -> mgr1
  const sa2Id = new Types.ObjectId(); // under tl1 -> mgr1 (zero leads!)
  const saDirectId = new Types.ObjectId(); // direct under mgr1
  const saInactiveId = new Types.ObjectId(); // inactive sales agent

  const usersStore: any[] = [
    { _id: adminId, name: 'Super Admin', email: 'admin@neuways.test', phone: '9000000001', role: 'ADMIN', isActive: true, managerId: null },
    { _id: mm1Id, name: 'Priya MM', email: 'mm1@neuways.test', phone: '9000000002', role: 'MARKETING_MANAGER', isActive: true, managerId: null },
    { _id: mm2Id, name: 'Riya MM', email: 'mm2@neuways.test', phone: '9000000003', role: 'MARKETING_MANAGER', isActive: true, managerId: null },
    { _id: mmInactiveId, name: 'Old MM', email: 'mm.old@neuways.test', phone: '9000000004', role: 'MARKETING_MANAGER', isActive: false, managerId: null },
    { _id: mgr1Id, name: 'Arun Verma', email: 'arun.secret@neuways.test', phone: '9111111111', role: 'MANAGER', isActive: true, managerId: null },
    { _id: mgr2Id, name: 'Vikram Manager', email: 'vikram.secret@neuways.test', phone: '9111111112', role: 'MANAGER', isActive: true, managerId: null },
    { _id: tl1Id, name: 'Monu TL', email: 'monu.secret@neuways.test', phone: '9222222221', role: 'TEAM_LEADER', isActive: true, managerId: mgr1Id },
    { _id: tl2Id, name: 'Kiran TL', email: 'kiran.secret@neuways.test', phone: '9222222222', role: 'TEAM_LEADER', isActive: true, managerId: mgr2Id },
    { _id: sa1Id, name: 'Mohit Shah', email: 'mohit.secret@neuways.test', phone: '9333333331', role: 'SALES', isActive: true, managerId: tl1Id },
    { _id: sa2Id, name: 'Zero Lead Agent', email: 'zero.secret@neuways.test', phone: '9333333332', role: 'SALES', isActive: true, managerId: tl1Id },
    { _id: saDirectId, name: 'Direct Agent', email: 'direct.secret@neuways.test', phone: '9333333333', role: 'SALES', isActive: true, managerId: mgr1Id },
    { _id: saInactiveId, name: 'Inactive Agent', email: 'inactive.secret@neuways.test', phone: '9333333334', role: 'SALES', isActive: false, managerId: tl1Id },
  ];

  // Synthetic private contact values that must NEVER appear in ANY Marketing Manager API response
  const secretMobiles = ['9876543210', '9812345678', '9900112233', '9777666555', '9666555444'];
  const secretEmails = [
    'rahul.private@example.com',
    'anita.private@example.com',
    'arun.secret@neuways.test',
    'mohit.secret@neuways.test',
  ];
  const secretLast4 = ['3210', '5678', '2233', '6555'];

  const now = new Date();
  const tomorrow = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);

  const leadAssigned1 = new Types.ObjectId();
  const leadAssigned2 = new Types.ObjectId();
  const leadManual1 = new Types.ObjectId();
  const leadManual2 = new Types.ObjectId();
  const leadManual3 = new Types.ObjectId();
  const leadBulk1 = new Types.ObjectId();
  const leadBulk2 = new Types.ObjectId();
  const leadAuto1 = new Types.ObjectId();
  const leadLegacy1 = new Types.ObjectId();

  const enquiriesStore: any[] = [
    {
      _id: leadAssigned1, enquiryId: 'NW-10001', name: 'Rahul Sharma',
      mobile: secretMobiles[0], normalizedMobile: secretMobiles[0],
      email: secretEmails[0], normalizedEmail: secretEmails[0],
      assignedTo: sa1Id, assignedAt: now, status: 'ACTIVE', isActive: true,
      currentStage: 'SITE_VISIT_PLAN', leadOrigin: 'MANUAL', source: 'Direct',
      createdAt: new Date(now.getTime() - 100000),
      budgetMin: 5000000, budgetMax: 9000000, remark: 'Private VIP budget 90L',
    },
    {
      _id: leadAssigned2, enquiryId: 'NW-10002', name: 'Anita Rao',
      mobile: secretMobiles[1], normalizedMobile: secretMobiles[1],
      email: secretEmails[1], normalizedEmail: secretEmails[1],
      assignedTo: mgr1Id, assignedAt: now, status: 'ACTIVE', isActive: true,
      currentStage: 'FOLLOW_UP', leadOrigin: 'MANUAL', source: 'Direct',
      dealDone: { isConfirmed: true, confirmedAt: now },
      createdAt: new Date(now.getTime() - 90000),
    },
    {
      _id: leadManual1, enquiryId: 'NW-20001', name: 'Manual FIFO First',
      mobile: secretMobiles[2], normalizedMobile: secretMobiles[2],
      email: 'fifo1@private.test', normalizedEmail: 'fifo1@private.test',
      assignedTo: null, status: 'ACTIVE', isActive: true, isDoNotContact: false,
      currentStage: 'FOLLOW_UP', leadOrigin: 'MANUAL', source: 'Meta Ads',
      createdAt: new Date(now.getTime() - 80000),
    },
    {
      _id: leadManual2, enquiryId: 'NW-20002', name: 'Manual FIFO Second',
      mobile: secretMobiles[3], normalizedMobile: secretMobiles[3],
      email: 'fifo2@private.test', normalizedEmail: 'fifo2@private.test',
      assignedTo: null, status: 'ACTIVE', isActive: true, isDoNotContact: false,
      currentStage: 'FOLLOW_UP', leadOrigin: 'MANUAL', source: 'Google Ads',
      createdAt: new Date(now.getTime() - 70000),
    },
    {
      _id: leadManual3, enquiryId: 'NW-20003', name: 'Manual FIFO Third',
      mobile: secretMobiles[4], normalizedMobile: secretMobiles[4],
      email: 'fifo3@private.test', normalizedEmail: 'fifo3@private.test',
      assignedTo: null, status: 'ACTIVE', isActive: true, isDoNotContact: false,
      currentStage: 'FOLLOW_UP', leadOrigin: 'MANUAL', source: 'Direct',
      createdAt: new Date(now.getTime() - 60000),
    },
    {
      _id: leadBulk1, enquiryId: 'NW-30001', name: 'Bulk Customer One',
      mobile: '9555444333', normalizedMobile: '9555444333',
      email: 'bulk1@private.test', normalizedEmail: 'bulk1@private.test',
      assignedTo: null, status: 'ACTIVE', isActive: true, isDoNotContact: false,
      currentStage: 'FOLLOW_UP', leadOrigin: 'MANUAL', importId: 'IMP-TEST-001', source: 'Bulk Upload',
      createdAt: new Date(now.getTime() - 50000),
    },
    {
      _id: leadBulk2, enquiryId: 'NW-30002', name: 'Bulk Customer Two',
      mobile: '9444333222', normalizedMobile: '9444333222',
      email: 'bulk2@private.test', normalizedEmail: 'bulk2@private.test',
      assignedTo: null, status: 'ACTIVE', isActive: true, isDoNotContact: false,
      currentStage: 'FOLLOW_UP', leadOrigin: 'MANUAL', importId: 'IMP-TEST-001', source: 'Bulk Upload',
      createdAt: new Date(now.getTime() - 40000),
    },
    {
      _id: leadAuto1, enquiryId: 'NW-40001', name: 'SerpApi Business Lead',
      mobile: '9123409876', normalizedMobile: '9123409876',
      email: 'serp@private.test', normalizedEmail: 'serp@private.test',
      assignedTo: null, status: 'ACTIVE', isActive: true, isDoNotContact: false,
      currentStage: 'FOLLOW_UP', leadOrigin: 'AUTOMATION', source: 'SerpApi',
      automationMetadata: { provider: 'serpapi', prospectId: 'p-123' },
      createdAt: new Date(now.getTime() - 30000),
    },
    {
      _id: leadLegacy1, enquiryId: 'NW-50001', name: 'Legacy Ambiguous Lead',
      mobile: '9012345678', normalizedMobile: '9012345678',
      assignedTo: null, status: 'ACTIVE', isActive: true, isDoNotContact: false,
      currentStage: 'FOLLOW_UP', leadOrigin: undefined, source: 'Unknown',
      createdAt: new Date(now.getTime() - 20000),
    },
  ];

  // Tasks: 4 pending for Mohit (sa1Id): 2 today, 2 future
  const tasksStore: any[] = [
    { _id: new Types.ObjectId(), enquiryId: leadAssigned1, assignedTo: sa1Id, status: 'PENDING', followUpDate: now, followUpTime: '11:00' },
    { _id: new Types.ObjectId(), enquiryId: leadAssigned1, assignedTo: sa1Id, status: 'IN_PROGRESS', followUpDate: now, followUpTime: '14:00' },
    { _id: new Types.ObjectId(), enquiryId: leadAssigned1, assignedTo: sa1Id, status: 'PENDING', followUpDate: tomorrow, followUpTime: '10:00' },
    { _id: new Types.ObjectId(), enquiryId: leadAssigned1, assignedTo: sa1Id, status: 'RESCHEDULED', followUpDate: tomorrow, followUpTime: '16:00' },
    { _id: new Types.ObjectId(), enquiryId: leadAssigned1, assignedTo: sa1Id, status: 'CANCELLED', followUpDate: now, followUpTime: '09:00' },
  ];

  // Activities: cover ALL 15 canonical outcomes for sa1Id, plus 1 duplicate metadata.taskId, plus 1 system event!
  const dupTaskId = new Types.ObjectId();
  const activitiesStore: any[] = MM_OUTCOME_COLUMNS.map((col, idx) => ({
    _id: new Types.ObjectId(),
    enquiryId: idx % 2 === 0 ? leadAssigned1 : leadAssigned2, // leadAssigned2 is owned by mgr1 (tests reassignment attribution preservation!)
    performedBy: sa1Id,
    actorRole: 'SALES',
    isSystem: false,
    type: 'CALL_ATTEMPT',
    outcome: col.key,
    metadata: idx === 0 ? { taskId: dupTaskId } : {},
    createdAt: now,
  }));
  // Duplicate activity referencing same taskId -> must NOT double-count!
  activitiesStore.push({
    _id: new Types.ObjectId(),
    enquiryId: leadAssigned1,
    performedBy: sa1Id,
    actorRole: 'SALES',
    isSystem: false,
    type: 'TASK_STATUS_CHANGED',
    outcome: 'NO_ANSWER',
    metadata: { taskId: dupTaskId },
    createdAt: now,
  });
  // System event -> must be ignored!
  activitiesStore.push({
    _id: new Types.ObjectId(),
    enquiryId: leadAssigned1,
    performedBy: sa1Id,
    actorRole: 'SYSTEM',
    isSystem: true,
    type: 'CALL_ATTEMPT',
    outcome: 'CONNECTED',
    createdAt: now,
  });

  const historyStore: any[] = [];
  const origFind = {
    UserFind: User.find,
    UserFindById: User.findById,
    UserFindOne: User.findOne,
    EnqFind: Enquiry.find,
    EnqFindById: Enquiry.findById,
    EnqCount: Enquiry.countDocuments,
    EnqFindOneAndUpdate: Enquiry.findOneAndUpdate,
    EnqUpdateOne: Enquiry.updateOne,
    TaskFind: FollowUpTask.find,
    ActFind: EnquiryActivity.find,
    PropFind: PropertyMapping.find,
    CreateNotif: notificationService.createNotification,
    FindDup: enquiryService.findDuplicates,
    IsDnc: enquiryService.isMobileDncRestricted,
    EnqSave: (Enquiry.prototype as any).save,
    UserSave: (User.prototype as any).save,
    TaskSave: (FollowUpTask.prototype as any).save,
    ActSave: (EnquiryActivity.prototype as any).save,
    HistSave: (LeadAssignmentHistory.prototype as any).save,
  };

  const matchSimple = (doc: any, filter: Record<string, any> = {}): boolean => {
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$or') {
        if (!v.some((clause: any) => matchSimple(doc, clause))) return false;
        continue;
      }
      if (k === '$and') {
        if (!v.every((clause: any) => matchSimple(doc, clause))) return false;
        continue;
      }
      if (k === '$nor') {
        if (v.some((clause: any) => matchSimple(doc, clause))) return false;
        continue;
      }
      const docVal = k.includes('.') ? k.split('.').reduce((a, p) => a?.[p], doc) : doc[k];
      if (v === null) {
        if (docVal !== null && docVal !== undefined) return false;
      } else if (v && typeof v === 'object' && !(v instanceof Types.ObjectId) && !(v instanceof Date) && !(v instanceof RegExp)) {
        if ('$in' in v && !v.$in.map(String).includes(String(docVal))) return false;
        if ('$ne' in v && String(docVal) === String(v.$ne)) return false;
        if ('$exists' in v && (docVal !== undefined) !== v.$exists) return false;
        if ('$type' in v && v.$type === 'string' && typeof docVal !== 'string') return false;
        if ('$regex' in v) {
          const rx = new RegExp(v.$regex, v.$options || '');
          if (!rx.test(String(docVal || ''))) return false;
        }
        if ('$gte' in v && !(new Date(docVal) >= new Date(v.$gte))) return false;
        if ('$lt' in v && !(new Date(docVal) < new Date(v.$lt))) return false;
      } else if (v instanceof RegExp) {
        if (!v.test(String(docVal || ''))) return false;
      } else if (String(docVal) !== String(v)) {
        return false;
      }
    }
    return true;
  };

  // Wire mocks
  (LeadAssignmentHistory as any)._isMocked = true;
  (PropertyMapping as any)._isMocked = true;
  User.find = ((filter: any) => makeQuery(usersStore.filter((u) => matchSimple(u, filter)))) as any;
  User.findById = ((id: any) => makeQuery(usersStore.find((u) => String(u._id) === String(id)) || null)) as any;
  User.findOne = ((filter: any) => makeQuery(usersStore.find((u) => matchSimple(u, filter)) || null)) as any;
  (User.prototype as any).save = async function () {
    usersStore.push(this.toObject ? this.toObject() : this);
    return this;
  };
  PropertyMapping.find = (() => makeQuery([])) as any;
  Enquiry.find = ((filter: any) => makeQuery(enquiriesStore.filter((e) => matchSimple(e, filter)))) as any;
  Enquiry.findById = ((id: any) => makeQuery(enquiriesStore.find((e) => String(e._id) === String(id)) || null)) as any;
  Enquiry.countDocuments = (async (filter: any) => enquiriesStore.filter((e) => matchSimple(e, filter)).length) as any;
  Enquiry.findOneAndUpdate = (async (filter: any, update: any) => {
    const idx = enquiriesStore.findIndex((e) => matchSimple(e, filter));
    if (idx < 0) return null;
    if (update?.$set) Object.assign(enquiriesStore[idx], update.$set);
    return enquiriesStore[idx];
  }) as any;
  Enquiry.updateOne = (async () => ({ modifiedCount: 1 })) as any;
  (Enquiry.prototype as any).save = async function () {
    const doc = this.toObject ? this.toObject() : this;
    if (!doc._id) doc._id = new Types.ObjectId();
    if (!doc.createdAt) doc.createdAt = new Date();
    enquiriesStore.push(doc);
    return doc;
  };
  FollowUpTask.find = ((filter: any) => makeQuery(tasksStore.filter((t) => matchSimple(t, filter)))) as any;
  (FollowUpTask.prototype as any).save = async function () {
    tasksStore.push(this.toObject ? this.toObject() : this);
    return this;
  };
  EnquiryActivity.find = ((filter: any) => makeQuery(activitiesStore.filter((a) => matchSimple(a, filter)))) as any;
  (EnquiryActivity.prototype as any).save = async function () {
    activitiesStore.push(this.toObject ? this.toObject() : this);
    return this;
  };
  (LeadAssignmentHistory.prototype as any).save = async function () {
    historyStore.push(this.toObject ? this.toObject() : this);
    return this;
  };
  notificationService.createNotification = (async () => null) as any;
  enquiryService.findDuplicates = (async (mob?: string) => {
    const clean = String(mob || '').replace(/\D/g, '').slice(-10);
    return enquiriesStore.filter((e) => String(e.normalizedMobile || '').replace(/\D/g, '').slice(-10) === clean);
  }) as any;
  enquiryService.isMobileDncRestricted = (async () => false) as any;

  invalidateUserDirectoryCache();

  const mmToken = authService.generateToken({
    id: mm1Id.toString(), email: 'mm1@neuways.test', role: 'MARKETING_MANAGER', name: 'Priya MM',
  } as any);
  const mmInactiveToken = authService.generateToken({
    id: mmInactiveId.toString(), email: 'mm.old@neuways.test', role: 'MARKETING_MANAGER', name: 'Old MM',
  } as any);
  const adminToken = authService.generateToken({
    id: adminId.toString(), email: 'admin@neuways.test', role: 'ADMIN', name: 'Super Admin',
  } as any);
  const salesToken = authService.generateToken({
    id: sa1Id.toString(), email: 'mohit.secret@neuways.test', role: 'SALES', name: 'Mohit Shah',
  } as any);

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;

  const reqJson = async (
    method: string,
    path: string,
    token?: string,
    body?: any
  ): Promise<{ status: number; body: any; raw: string }> => {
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
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => (raw += chunk));
          res.on('end', () => {
            let parsed: any = raw;
            try { parsed = JSON.parse(raw); } catch { /* text */ }
            resolve({ status: res.statusCode || 0, body: parsed, raw });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  };

  const assertNoConfidentialLeak = (raw: string, label: string) => {
    for (const m of secretMobiles) {
      assert.equal(raw.includes(m), false, `[PRIVACY LEAK in ${label}] raw mobile ${m} leaked!`);
    }
    for (const l4 of secretLast4) {
      assert.equal(raw.includes(l4), false, `[PRIVACY LEAK in ${label}] last 4 digits ${l4} leaked!`);
    }
    for (const em of secretEmails) {
      assert.equal(raw.includes(em), false, `[PRIVACY LEAK in ${label}] email ${em} leaked!`);
    }
  };

  try {
    // --- ROLE & ACCESS TESTS ---
    await test('01. ADMIN can create MARKETING_MANAGER; non-ADMIN is denied', async () => {
      const created = await userService.createEmployee(
        { name: 'New MM', email: 'newmm@neuways.test', role: 'MARKETING_MANAGER', temporaryPassword: 'Password@123' },
        { id: adminId.toString(), role: 'ADMIN', name: 'Super Admin', email: 'admin@neuways.test' } as any
      );
      assert.equal(created.role, 'MARKETING_MANAGER');
      assert.equal(created.managerId, null);

      await assert.rejects(
        () => userService.createEmployee(
          { name: 'Bad MM', email: 'badmm@neuways.test', role: 'MARKETING_MANAGER', temporaryPassword: 'Password@123' },
          { id: mgr1Id.toString(), role: 'MANAGER', name: 'Arun Verma', email: 'arun.secret@neuways.test' } as any
        ),
        /ADMIN/i
      );
    });

    await test('02. Deactivated MARKETING_MANAGER is denied', async () => {
      const res = await reqJson('GET', '/api/v1/marketing-manager/dashboard', mmInactiveToken);
      assert.equal(res.status, 401);
    });

    await test('03. MARKETING_MANAGER is denied on existing restricted CRM APIs', async () => {
      for (const path of [
        '/api/v1/enquiries',
        '/api/v1/users',
        '/api/v1/team-performance/employees',
        '/api/v1/enquiries/export/all',
        '/api/v1/lead-automation/overview',
        '/api/v1/security-logs',
      ]) {
        const res = await reqJson('GET', path, mmToken);
        assert.equal(res.status, 403, `Expected 403 on ${path} for MARKETING_MANAGER, got ${res.status}`);
      }
    });

    await test('04. Non-MARKETING_MANAGER roles are denied on /api/v1/marketing-manager/*', async () => {
      assert.equal((await reqJson('GET', '/api/v1/marketing-manager/dashboard', salesToken)).status, 403);
      assert.equal((await reqJson('GET', '/api/v1/marketing-manager/dashboard', adminToken)).status, 403);
    });

    // --- HIERARCHY & PRIVACY TESTS ---
    await test('05. Hierarchy options exclude ADMIN, MARKETING_MANAGER, inactive, and employee PII', async () => {
      const res = await reqJson('GET', '/api/v1/marketing-manager/hierarchy-options', mmToken);
      assert.equal(res.status, 200);
      assertNoConfidentialLeak(res.raw, 'hierarchy-options');
      const all = [...res.body.data.managers, ...res.body.data.teamLeaders, ...res.body.data.salesAgents];
      assert.equal(all.some((u: any) => u.role === 'ADMIN' || u.role === 'MARKETING_MANAGER'), false);
      assert.equal(all.some((u: any) => u.id === saInactiveId.toString()), false);
      assert.equal(all.some((u: any) => u.id === sa2Id.toString()), true, 'Zero-lead employee must be visible');
    });

    // --- DASHBOARD SUMMARY ---
    await test('06. Dashboard excludes AI Automation & legacy ambiguous leads and deduplicates unique active follow-up leads', async () => {
      const res = await reqJson('GET', '/api/v1/marketing-manager/dashboard?period=month', mmToken);
      assert.equal(res.status, 200);
      assertNoConfidentialLeak(res.raw, 'dashboard');
      assert.equal(res.body.data.manualUnassignedLeads, 3);
      assert.equal(res.body.data.bulkUploadedUnassignedLeads, 2);
      assert.equal(res.body.data.availableUnassignedLeads, 5);
      // leadAssigned1 has 4 active tasks (2 today, 2 future) -> unique-lead bucket sum is exactly 1 (never inflated to 4!)
      assert.equal(
        res.body.data.totalPendingFollowUps +
          res.body.data.todaysFollowUps +
          res.body.data.futureFollowUps,
        1
      );
      assert.ok(res.body.data.totalPendingFollowUps <= res.body.data.totalAssignedLeads);
      assert.equal(res.body.data.totalDealDone, 1);
    });

    // --- TEAM PERFORMANCE MATRIX (ALL 23 COLUMNS & 15 OUTCOMES) ---
    await test('07. Team Performance returns all 15 outcomes, deduplicates unique-lead follow-ups, excludes system events, preserves reassignment attribution', async () => {
      const res = await reqJson('GET', '/api/v1/marketing-manager/team-performance?period=month', mmToken);
      assert.equal(res.status, 200);
      assertNoConfidentialLeak(res.raw, 'team-performance');
      assert.equal(res.body.data.columns.outcomes.length, 15);

      const mohit = res.body.data.rows.find((r: any) => r.employeeId === sa1Id.toString());
      assert.ok(mohit, 'Mohit Shah row must exist');
      assert.equal(typeof mohit.newLeads, 'number', 'New Leads must be numeric');
      assert.equal(mohit.totalAssignedLeads, 1);
      assert.ok(mohit.pendingFollowUps <= mohit.totalAssignedLeads, 'Pending unique leads must never exceed assigned leads');
      assert.equal(
        mohit.pendingFollowUps + mohit.todaysFollowUps + mohit.futureFollowUps,
        1,
        '4 tasks on 1 lead must collapse to 1 unique authoritative follow-up bucket'
      );
      assert.equal(mohit.completedFollowUps, 15, 'Dup taskId and system event must NOT double count');
      for (const col of MM_OUTCOME_COLUMNS) {
        assert.equal(mohit.outcomes[col.key], 1, `Expected outcome ${col.key} = 1`);
      }

      // Manager row personal work must be 0 (not inflated by Mohit's work)
      const arun = res.body.data.rows.find((r: any) => r.employeeId === mgr1Id.toString());
      assert.equal(arun.completedFollowUps, 0);
      const arunTotal = res.body.data.rows.find((r: any) => r.employeeId === `${mgr1Id.toString()}::TEAM_TOTAL`);
      assert.equal(arunTotal.completedFollowUps, 15, 'Team Total includes subordinate work');
    });

    // --- CLICKABLE DRILL-DOWN MATCHING ---
    await test('08. Drill-down for active follow-up metric matches Matrix unique-lead count identically and masks PII', async () => {
      const mat = await reqJson('GET', '/api/v1/marketing-manager/team-performance?period=month', mmToken);
      const mohit = mat.body.data.rows.find((r: any) => r.employeeId === sa1Id.toString());
      const metric = mohit.pendingFollowUps > 0 ? 'PENDING_FOLLOW_UPS' : mohit.todaysFollowUps > 0 ? 'TODAYS_FOLLOW_UPS' : 'FUTURE_FOLLOW_UPS';
      const expectedCount =
        metric === 'PENDING_FOLLOW_UPS'
          ? mohit.pendingFollowUps
          : metric === 'TODAYS_FOLLOW_UPS'
            ? mohit.todaysFollowUps
            : mohit.futureFollowUps;
      assert.equal(expectedCount, 1);

      const res = await reqJson(
        'GET',
        `/api/v1/marketing-manager/team-performance/stage?employeeId=${sa1Id.toString()}&metric=${metric}&period=month&page=1&limit=10`,
        mmToken
      );
      assert.equal(res.status, 200);
      assertNoConfidentialLeak(res.raw, 'stage-follow-up');
      assert.equal(res.body.data.total, expectedCount);
      assert.equal(res.body.data.rows.length, expectedCount);
      assert.equal(res.body.data.rows[0].customerName, 'Rahul Sharma');
      assert.equal(res.body.data.rows[0].mobile, '**********');
      assert.equal(res.body.data.rows[0].email, '****');
    });

    await test('09. Outcome drill-down SITE_VISIT_PLANNED returns exact 1 record with interaction timestamp', async () => {
      const res = await reqJson(
        'GET',
        `/api/v1/marketing-manager/team-performance/stage?employeeId=${sa1Id.toString()}&metric=SITE_VISIT_PLANNED&period=month&page=1&limit=10`,
        mmToken
      );
      assert.equal(res.status, 200);
      assertNoConfidentialLeak(res.raw, 'stage-outcome');
      assert.equal(res.body.data.total, 1);
      assert.equal(res.body.data.isOutcomeDrilldown, true);
      assert.equal(res.body.data.rows[0].interactionOutcome, 'SITE_VISIT_PLANNED');
      assert.ok(res.body.data.rows[0].interactionAt);
    });

    // --- MANUAL LEAD CREATION & DUPLICATE SANITIZATION ---
    await test('10. Manual lead creation & duplicate check never echo raw mobile or email', async () => {
      const dup = await reqJson('POST', '/api/v1/marketing-manager/leads', mmToken, {
        name: 'Dup Attempt',
        mobile: secretMobiles[0],
        email: secretEmails[0],
      });
      assert.equal(dup.status, 409);
      assertNoConfidentialLeak(dup.raw, 'duplicate-response');

      const fresh = await reqJson('POST', '/api/v1/marketing-manager/leads', mmToken, {
        name: 'Brand New Customer',
        mobile: '9888777666',
        email: 'brandnew@private.test',
        source: 'Meta Ads',
      });
      assert.equal(fresh.status, 201);
      assert.equal(fresh.raw.includes('9888777666'), false);
      assert.equal(fresh.raw.includes('brandnew@private.test'), false);
      assert.equal(fresh.body.data.mobile, '**********');
      assert.equal(fresh.body.data.email, '****');
      assert.equal(fresh.body.data.assignmentStatus, 'UNASSIGNED');
    });

    // --- BULK IMPORT SANITIZATION ---
    await test('11. Bulk import sanitizer strips raw contact values and phone/email from errors', () => {
      const clean = sanitizeBulkImportPayload({
        importId: 'IMP-1',
        status: 'COMPLETED',
        totalRows: 2,
        importedCount: 1,
        duplicateCount: 1,
        previewRows: [{ Mobile: '9876543210', Email: 'a@b.com' }],
        rowErrors: [
          { rowNumber: 3, category: 'DUPLICATE', customerIdentifier: '9876543210', reason: 'Duplicate mobile 9876543210 and email rahul@example.com' },
        ],
      });
      const raw = JSON.stringify(clean);
      assert.equal(raw.includes('9876543210'), false);
      assert.equal(raw.includes('rahul@example.com'), false);
      assert.equal(raw.includes('a@b.com'), false);
      assert.deepEqual(clean.previewRows, []);
      assert.equal(clean.rowErrors[0].rowNumber, 3);
    });

    // --- UNASSIGNED POOLS & ASSIGNMENT SECURITY ---
    await test('12. Unassigned pools strictly separate Manual vs Bulk and exclude Automation/Legacy', async () => {
      const man = await reqJson('GET', '/api/v1/marketing-manager/unassigned-leads?pool=MANUAL&page=1&limit=10', mmToken);
      assert.equal(man.status, 200);
      assertNoConfidentialLeak(man.raw, 'unassigned-manual');
      assert.equal(man.body.data.rows.some((r: any) => r.id === leadAuto1.toString()), false);
      assert.equal(man.body.data.rows.some((r: any) => r.id === leadLegacy1.toString()), false);
      assert.equal(man.body.data.rows.some((r: any) => r.id === leadBulk1.toString()), false);

      const bulk = await reqJson('GET', '/api/v1/marketing-manager/unassigned-leads?pool=BULK_UPLOADED&page=1&limit=10', mmToken);
      assert.equal(bulk.status, 200);
      assert.equal(bulk.body.data.total, 2);
      assert.equal(bulk.body.data.rows[0].mobile, '**********');
    });

    await test('13. Rejects assigning automation lead, reassigning assigned lead, or assigning to ADMIN/MM/inactive', async () => {
      assert.equal(
        (await reqJson('POST', '/api/v1/marketing-manager/assignments/single', mmToken, {
          leadId: leadAuto1.toString(), recipientId: sa1Id.toString(),
        })).status,
        403
      );
      assert.equal(
        (await reqJson('POST', '/api/v1/marketing-manager/assignments/single', mmToken, {
          leadId: leadAssigned1.toString(), recipientId: sa2Id.toString(),
        })).status,
        403
      );
      assert.equal(
        (await reqJson('POST', '/api/v1/marketing-manager/assignments/single', mmToken, {
          leadId: leadManual1.toString(), recipientId: mm2Id.toString(),
        })).status,
        403
      );
      assert.equal(
        (await reqJson('POST', '/api/v1/marketing-manager/assignments/single', mmToken, {
          leadId: leadManual1.toString(), recipientId: saInactiveId.toString(),
        })).status,
        400
      );
    });

    await test('14. Quantity distribution validates excess/duplicates/decimals and allocates FIFO', async () => {
      assert.equal(
        (await reqJson('POST', '/api/v1/marketing-manager/assignments/quantity', mmToken, {
          pool: 'BULK_UPLOADED',
          allocations: [{ recipientId: sa1Id.toString(), quantity: 99 }],
        })).status,
        400
      );
      assert.equal(
        (await reqJson('POST', '/api/v1/marketing-manager/assignments/quantity', mmToken, {
          pool: 'BULK_UPLOADED',
          allocations: [
            { recipientId: sa1Id.toString(), quantity: 1 },
            { recipientId: sa1Id.toString(), quantity: 1 },
          ],
        })).status,
        400
      );
      assert.equal(
        (await reqJson('POST', '/api/v1/marketing-manager/assignments/quantity', mmToken, {
          pool: 'BULK_UPLOADED',
          allocations: [{ recipientId: sa1Id.toString(), quantity: 1.5 }],
        })).status,
        400
      );

      const ok = await reqJson('POST', '/api/v1/marketing-manager/assignments/quantity', mmToken, {
        pool: 'MANUAL',
        idempotencyKey: 'idem-qty-1',
        allocations: [
          { recipientId: mgr1Id.toString(), quantity: 1 },
          { recipientId: tl1Id.toString(), quantity: 1 },
        ],
      });
      assert.equal(ok.status, 200);
      assertNoConfidentialLeak(ok.raw, 'quantity-assign');
      assert.equal(ok.body.data.assignedCount, 2);
      // FIFO check: leadManual1 -> mgr1, leadManual2 -> tl1
      assert.equal(String(enquiriesStore.find((e) => String(e._id) === leadManual1.toString()).assignedTo), mgr1Id.toString());
      assert.equal(String(enquiriesStore.find((e) => String(e._id) === leadManual2.toString()).assignedTo), tl1Id.toString());
      assert.equal(historyStore.some((h) => h.assignedByRole === 'MARKETING_MANAGER'), true);

      // Idempotent retry returns exact same summary without assigning extra leads
      const replay = await reqJson('POST', '/api/v1/marketing-manager/assignments/quantity', mmToken, {
        pool: 'MANUAL',
        idempotencyKey: 'idem-qty-1',
        allocations: [
          { recipientId: mgr1Id.toString(), quantity: 1 },
          { recipientId: tl1Id.toString(), quantity: 1 },
        ],
      });
      assert.equal(replay.status, 200);
      assert.equal(replay.body.data.assignedCount, 2);
    });

    await test('15. Concurrent single assignment allows only ONE winner', async () => {
      const [r1, r2] = await Promise.all([
        reqJson('POST', '/api/v1/marketing-manager/assignments/single', mmToken, {
          leadId: leadManual3.toString(), recipientId: sa1Id.toString(),
        }),
        reqJson('POST', '/api/v1/marketing-manager/assignments/single', mmToken, {
          leadId: leadManual3.toString(), recipientId: sa2Id.toString(),
        }),
      ]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(statuses, [200, 403], 'Second concurrent claim must fail');
    });

    await test('16. Text sanitizer masks embedded mobile and email values', () => {
      const cleaned = sanitizeContactText('Call 9876543210 or mail test.user@gmail.com');
      assert.equal(cleaned.includes('9876543210'), false);
      assert.equal(cleaned.includes('test.user@gmail.com'), false);
      assert.equal(cleaned.includes('**********'), true);
      assert.equal(cleaned.includes('****'), true);
    });

    await test('17. Dashboard Overview returns 16 stage rows + totals, excludes activity-only TODAY inflation, and keeps TODAY invariant across periods', async () => {
      // Independent hand-computed workload at FIXED_NOW = 2026-12-28 03:30 PM IST:
      // - Historical interactions in activitiesStore (15 canonical outcomes + 1 dup taskId + 1 system event)
      //   belong strictly to Team Performance / Daily Work Report, NOT remaining Today's Follow-ups.
      // - leadAssigned1 (sa1Id, SITE_VISIT_PLAN) has tasks at 11:00 (past), 14:00 (past), +2d 10:00, +2d 16:00,
      //   plus CANCELLED 09:00 -> collapses by priority (PENDING > TODAY > FUTURE) to 1 unique PENDING lead.
      // - leadAssigned2 (dealDone.isConfirmed=true) is terminal -> excluded from outstanding workload.
      // - leadManual1 (mgr1Id), leadManual2 (tl1Id), leadManual3 (sa1/sa2) assigned in Tests 14-15 each have
      //   1 initial task at 2026-12-28 06:00 PM IST (> 03:30 PM IST) -> 3 unique TODAY (NEW_NO_INTERACTION).
      const expectedTodayTotal = 3;
      const expectedPendingTotal = 1;
      const expectedFutureTotal = 0;

      const res = await reqJson('GET', '/api/v1/marketing-manager/dashboard/overview?period=month', mmToken);
      assert.equal(res.status, 200);
      assertNoConfidentialLeak(res.raw, 'dashboard-overview');
      assert.equal(res.body.data.rows.length, 16);
      assert.equal(res.body.data.rows[0].stageKey, 'NEW_NO_INTERACTION');
      assert.equal(res.body.data.rows[0].stageLabel, 'New / No Interaction');

      const sumCol = (field: string) =>
        res.body.data.rows.reduce((s: number, r: any) => s + Number(r[field] || 0), 0);
      assert.equal(res.body.data.totals.newLeads, sumCol('newLeads'));
      assert.equal(res.body.data.totals.todaysLeads, sumCol('todaysLeads'));
      assert.equal(res.body.data.totals.pendingLeads, sumCol('pendingLeads'));
      assert.equal(res.body.data.totals.futureLeads, sumCol('futureLeads'));
      assert.equal(
        res.body.data.totals.todaysLeads,
        expectedTodayTotal,
        'Historical interactions, dup taskId, and system events must NOT inflate Today\'s Follow-ups',
      );
      assert.equal(
        res.body.data.rows[0].todaysLeads,
        expectedTodayTotal,
        'All 3 untouched initial follow-ups scheduled for 06:00 PM IST belong in NEW_NO_INTERACTION',
      );
      assert.equal(
        res.body.data.totals.pendingLeads,
        expectedPendingTotal,
        'leadAssigned1 (4 active tasks: 2 elapsed today + 2 future) collapses to 1 unique PENDING lead',
      );
      assert.equal(
        res.body.data.totals.futureLeads,
        expectedFutureTotal,
        'leadAssigned1\'s future tasks are shadowed by its overdue tasks under Pending > Today > Future priority',
      );

      // Yesterday filter must keep Today's workload identical for the same reference timestamp
      const yest = await reqJson('GET', '/api/v1/marketing-manager/dashboard/overview?period=yesterday', mmToken);
      assert.equal(yest.status, 200);
      assert.equal(yest.body.data.totals.todaysLeads, expectedTodayTotal);
      assert.equal(yest.body.data.totals.pendingLeads, expectedPendingTotal);
      assert.equal(yest.body.data.totals.futureLeads, expectedFutureTotal);
    });

    await test('18. Dashboard drill-down /dashboard/leads reconciles explicit site visit schedules (A-E), masks PII, and paginates correctly', async () => {
      // Snapshot stores so isolated site visit fixtures do not affect Tests 19-26
      const prevEnqLen = enquiriesStore.length;
      const prevTaskLen = tasksStore.length;
      const prevActLen = activitiesStore.length;

      // Explicit isolated site visit schedule fixtures evaluated at 2026-12-28 03:30 PM IST:
      // A. Scheduled today at a future time (05:00 PM IST) -> TODAY
      const svTodayId = new Types.ObjectId();
      // B. Scheduled tomorrow (2026-12-29 11:00 AM IST) -> FUTURE
      const svTomorrowId = new Types.ObjectId();
      // C. Scheduled earlier today, unresolved (01:00 PM IST) -> PENDING
      const svPastTodayId = new Types.ObjectId();
      // D. Completed site visit without outstanding work -> EXCLUDED from outstanding workload
      const svCompletedId = new Types.ObjectId();
      // E. Site visit activity recorded today (12:53 PM IST) for next month (2027-01-15 04:30 PM IST) -> FUTURE
      const svNextMonthId = new Types.ObjectId();

      const svMobiles = ['9001144551', '9001144552', '9001144553', '9001144554', '9001144555'];
      const svEmails = ['sv.a@private.test', 'sv.b@private.test', 'sv.c@private.test', 'sv.d@private.test', 'sv.e@private.test'];

      const baseSv = (id: Types.ObjectId, code: string, name: string, idx: number, extra: Record<string, any> = {}) => ({
        _id: id,
        enquiryId: code,
        name,
        mobile: svMobiles[idx],
        normalizedMobile: svMobiles[idx],
        email: svEmails[idx],
        normalizedEmail: svEmails[idx],
        assignedTo: sa1Id,
        assignedAt: new Date('2026-12-28T06:00:00.000Z'),
        status: 'ACTIVE',
        isActive: true,
        isDoNotContact: false,
        currentStage: 'SITE_VISIT_PLAN',
        leadOrigin: 'MANUAL',
        source: 'Direct',
        createdAt: new Date('2026-12-27T06:00:00.000Z'),
        ...extra,
      });

      const assertNoSvLeak = (raw: string, label: string) => {
        assertNoConfidentialLeak(raw, label);
        for (const m of svMobiles) assert.equal(raw.includes(m), false, `[PRIVACY LEAK in ${label}] ${m}`);
        for (const em of svEmails) assert.equal(raw.includes(em), false, `[PRIVACY LEAK in ${label}] ${em}`);
      };

      try {
        enquiriesStore.push(
          baseSv(svTodayId, 'NW-SV-A', 'SV Today Future', 0, { lastFollowUpOutcome: 'SITE_VISIT_PLANNED' }),
          baseSv(svTomorrowId, 'NW-SV-B', 'SV Tomorrow', 1, { lastFollowUpOutcome: 'SITE_VISIT_PLANNED' }),
          baseSv(svPastTodayId, 'NW-SV-C', 'SV Earlier Today Overdue', 2, { lastFollowUpOutcome: 'SITE_VISIT_PLANNED' }),
          baseSv(svCompletedId, 'NW-SV-D', 'SV Completed', 3, {
            lastFollowUpOutcome: 'SITE_VISIT_COMPLETED',
            siteVisitPlan: { isCompleted: true },
          }),
          baseSv(svNextMonthId, 'NW-SV-E', 'SV Next Month', 4, {
            lastFollowUpOutcome: 'SITE_VISIT_PLANNED',
            lastFollowUpAt: new Date('2026-12-28T07:23:00.000Z'),
            siteVisitPlan: { visitDate: new Date('2027-01-15T06:00:00.000Z'), visitTime: '04:30 PM' },
          }),
        );
        tasksStore.push(
          { _id: new Types.ObjectId(), enquiryId: svTodayId, assignedTo: sa1Id, purpose: 'SITE_VISIT', status: 'PENDING', followUpDate: new Date('2026-12-28T06:00:00.000Z'), followUpTime: '05:00 PM' },
          { _id: new Types.ObjectId(), enquiryId: svTomorrowId, assignedTo: sa1Id, purpose: 'SITE_VISIT', status: 'PENDING', followUpDate: new Date('2026-12-29T06:00:00.000Z'), followUpTime: '11:00 AM' },
          { _id: new Types.ObjectId(), enquiryId: svPastTodayId, assignedTo: sa1Id, purpose: 'SITE_VISIT', status: 'PENDING', followUpDate: new Date('2026-12-28T06:00:00.000Z'), followUpTime: '01:00 PM' },
          { _id: new Types.ObjectId(), enquiryId: svCompletedId, assignedTo: sa1Id, purpose: 'SITE_VISIT', status: 'COMPLETED', followUpDate: new Date('2026-12-28T06:00:00.000Z'), followUpTime: '02:00 PM' },
          { _id: new Types.ObjectId(), enquiryId: svNextMonthId, assignedTo: sa1Id, purpose: 'SITE_VISIT', status: 'PENDING', followUpDate: new Date('2027-01-15T06:00:00.000Z'), followUpTime: '04:30 PM' },
        );
        activitiesStore.push(
          { _id: new Types.ObjectId(), enquiryId: svCompletedId, performedBy: sa1Id, actorRole: 'SALES', isSystem: false, type: 'CALL_ATTEMPT', outcome: 'SITE_VISIT_COMPLETED', createdAt: new Date('2026-12-28T09:00:00.000Z') },
          { _id: new Types.ObjectId(), enquiryId: svNextMonthId, performedBy: sa1Id, actorRole: 'SALES', isSystem: false, type: 'CALL_ATTEMPT', outcome: 'SITE_VISIT_PLANNED', createdAt: new Date('2026-12-28T07:23:00.000Z') },
        );

        const ov = await reqJson('GET', '/api/v1/marketing-manager/dashboard/overview?period=month', mmToken);
        assert.equal(ov.status, 200);
        assertNoSvLeak(ov.raw, 'overview-with-sv');

        // Independent expectations: base (TODAY=3, PENDING=1 [leadAssigned1 SV], FUTURE=0) + A,B,C,D,E
        assert.equal(ov.body.data.totals.todaysLeads, 4);
        assert.equal(ov.body.data.totals.pendingLeads, 2);
        assert.equal(ov.body.data.totals.futureLeads, 2);

        const svRow = ov.body.data.rows.find((r: any) => r.stageKey === 'SITE_VISIT_PLANNED');
        assert.ok(svRow);
        assert.equal(svRow.todaysLeads, 1);
        assert.equal(svRow.pendingLeads, 2);
        assert.equal(svRow.futureLeads, 2);

        // TODAY ALL drill-down + masking + pagination metadata
        const drillTodayAll = await reqJson(
          'GET',
          '/api/v1/marketing-manager/dashboard/leads?metric=TODAYS_LEADS&outcome=ALL&period=month&page=1&limit=10',
          mmToken,
        );
        assert.equal(drillTodayAll.status, 200);
        assertNoSvLeak(drillTodayAll.raw, 'drill-today-all');
        assert.equal(drillTodayAll.body.data.total, 4);
        assert.equal(drillTodayAll.body.data.page, 1);
        assert.equal(drillTodayAll.body.data.limit, 10);
        assert.equal(drillTodayAll.body.data.totalPages, 1);
        assert.equal(drillTodayAll.body.data.rows.length, 4);
        assert.equal(drillTodayAll.body.data.rows.every((r: any) => r.mobile === '**********' && r.email === '****'), true);
        assert.equal(drillTodayAll.body.data.rows.some((r: any) => r.id === svCompletedId.toString()), false);

        // Positive TODAY SITE_VISIT_PLANNED drill-down (Fixture A only)
        const drillSvToday = await reqJson(
          'GET',
          '/api/v1/marketing-manager/dashboard/leads?metric=TODAYS_LEADS&outcome=SITE_VISIT_PLANNED&period=month&page=1&limit=10',
          mmToken,
        );
        assert.equal(drillSvToday.status, 200);
        assertNoSvLeak(drillSvToday.raw, 'drill-sv-today');
        assert.equal(drillSvToday.body.data.total, svRow.todaysLeads);
        assert.deepEqual(
          drillSvToday.body.data.rows.map((r: any) => r.id),
          [svTodayId.toString()],
        );
        assert.equal(drillSvToday.body.data.rows[0].interactionOutcome, 'SITE_VISIT_PLANNED');
        assert.equal(drillSvToday.body.data.rows[0].followUpDateTime, '2026-12-28 05:00 PM');
        assert.equal(drillSvToday.body.data.rows[0].mobile, '**********');
        assert.equal(drillSvToday.body.data.rows[0].email, '****');

        // PENDING SITE_VISIT_PLANNED drill-down (leadAssigned1 + Fixture C)
        const drillSvPending = await reqJson(
          'GET',
          '/api/v1/marketing-manager/dashboard/leads?metric=PENDING_LEADS&outcome=SITE_VISIT_PLANNED&period=month&page=1&limit=10',
          mmToken,
        );
        assert.equal(drillSvPending.status, 200);
        assertNoSvLeak(drillSvPending.raw, 'drill-sv-pending');
        assert.equal(drillSvPending.body.data.total, svRow.pendingLeads);
        assert.deepEqual(
          drillSvPending.body.data.rows.map((r: any) => r.id).sort(),
          [leadAssigned1.toString(), svPastTodayId.toString()].sort(),
        );
        const pendingFixtureC = drillSvPending.body.data.rows.find((r: any) => r.id === svPastTodayId.toString());
        assert.equal(pendingFixtureC.followUpDateTime, '2026-12-28 01:00 PM');
        assert.equal(drillSvPending.body.data.rows.some((r: any) => r.id === svCompletedId.toString()), false);

        // FUTURE SITE_VISIT_PLANNED drill-down (Fixture B + Fixture E recorded today for next month)
        const drillSvFuture = await reqJson(
          'GET',
          '/api/v1/marketing-manager/dashboard/leads?metric=FUTURE_LEADS&outcome=SITE_VISIT_PLANNED&period=month&page=1&limit=10',
          mmToken,
        );
        assert.equal(drillSvFuture.status, 200);
        assertNoSvLeak(drillSvFuture.raw, 'drill-sv-future');
        assert.equal(drillSvFuture.body.data.total, svRow.futureLeads);
        assert.deepEqual(
          drillSvFuture.body.data.rows.map((r: any) => r.id).sort(),
          [svTomorrowId.toString(), svNextMonthId.toString()].sort(),
        );
        const futureFixtureB = drillSvFuture.body.data.rows.find((r: any) => r.id === svTomorrowId.toString());
        const futureFixtureE = drillSvFuture.body.data.rows.find((r: any) => r.id === svNextMonthId.toString());
        assert.equal(futureFixtureB.followUpDateTime, '2026-12-29 11:00 AM');
        assert.equal(futureFixtureE.followUpDateTime, '2027-01-15 04:30 PM');

        // Completed site visit (Fixture D) excluded from FUTURE ALL as well
        const drillFutureAll = await reqJson(
          'GET',
          '/api/v1/marketing-manager/dashboard/leads?metric=FUTURE_LEADS&outcome=ALL&period=month&page=99&limit=10',
          mmToken,
        );
        assert.equal(drillFutureAll.status, 200);
        assert.equal(drillFutureAll.body.data.total, 2);
        assert.equal(drillFutureAll.body.data.page, 1, 'Out-of-range page must clamp safely to totalPages');
        assert.equal(drillFutureAll.body.data.rows.some((r: any) => r.id === svCompletedId.toString()), false);
      } finally {
        enquiriesStore.length = prevEnqLen;
        tasksStore.length = prevTaskLen;
        activitiesStore.length = prevActLen;
      }
    });

    await test('19. GET /property-options returns sanitized names only; other roles denied on new endpoints', async () => {
      PropertyMapping.find = (() =>
        makeQuery([{ _id: new Types.ObjectId(), propertyName: 'Greenfield Heights', agentIds: [sa1Id] }])) as any;
      const res = await reqJson('GET', '/api/v1/marketing-manager/property-options', mmToken);
      assert.equal(res.status, 200);
      assertNoConfidentialLeak(res.raw, 'property-options');
      assert.equal(res.body.data.properties[0].propertyName, 'Greenfield Heights');

      assert.equal((await reqJson('GET', '/api/v1/marketing-manager/dashboard/overview', salesToken)).status, 403);
      assert.equal((await reqJson('GET', '/api/v1/marketing-manager/dashboard/leads?metric=NEW_LEADS', adminToken)).status, 403);
      assert.equal((await reqJson('GET', '/api/v1/marketing-manager/property-options', salesToken)).status, 403);
    });

    await test('20. POST /leads supports Round Robin (with unassigned fallback) and Manual assignment without leaking PII', async () => {
      const origRR = propertyMappingService.getNextRoundRobinAgent;
      try {
        propertyMappingService.getNextRoundRobinAgent = (async () => ({
          success: true,
          assignedAgent: { id: sa2Id.toString(), name: 'Zero Lead Agent' },
        })) as any;
        const rrOk = await reqJson('POST', '/api/v1/marketing-manager/leads', mmToken, {
          name: 'RR Customer',
          mobile: '9700112200',
          email: 'rr@private.test',
          projectName: 'Greenfield Heights',
          assignmentMethod: 'ROUND_ROBIN',
        });
        assert.equal(rrOk.status, 201);
        assert.equal(rrOk.raw.includes('9700112200'), false);
        assert.equal(rrOk.raw.includes('rr@private.test'), false);
        assert.equal(rrOk.body.data.assignmentStatus, 'ASSIGNED');
        assert.equal(rrOk.body.data.assigneeName, 'Zero Lead Agent');
        assert.equal(rrOk.body.data.mobile, '**********');

        propertyMappingService.getNextRoundRobinAgent = (async () => ({
          success: false,
          reason: 'NO_ACTIVE_AGENTS',
        })) as any;
        const rrFallback = await reqJson('POST', '/api/v1/marketing-manager/leads', mmToken, {
          name: 'RR Fallback Customer',
          mobile: '9700112211',
          projectName: 'Unmapped Project',
          assignmentMethod: 'ROUND_ROBIN',
        });
        assert.equal(rrFallback.status, 201);
        assert.equal(rrFallback.body.data.assignmentStatus, 'UNASSIGNED');
        assert.equal(rrFallback.body.data.isUnassigned, true);

        const manOk = await reqJson('POST', '/api/v1/marketing-manager/leads', mmToken, {
          name: 'Manual Create Customer',
          mobile: '9700112222',
          assignmentMethod: 'MANUAL',
          assignedToId: tl1Id.toString(),
        });
        assert.equal(manOk.status, 201);
        assert.equal(manOk.body.data.assigneeName, 'Monu TL');

        const manBadRole = await reqJson('POST', '/api/v1/marketing-manager/leads', mmToken, {
          name: 'Bad Role Assign',
          mobile: '9700112233',
          assignmentMethod: 'MANUAL',
          assignedToId: mm2Id.toString(),
        });
        assert.equal(manBadRole.status, 403);
      } finally {
        propertyMappingService.getNextRoundRobinAgent = origRR;
      }
    });

    await test('21. GET /dashboard/sections returns Pending, Today, Future (16 stages each), Qualification Matrix & New Leads total', async () => {
      const res = await reqJson('GET', '/api/v1/marketing-manager/dashboard/sections?period=month', mmToken);
      assert.equal(res.status, 200);
      assertNoConfidentialLeak(res.raw, 'dashboard-sections');
      const d = res.body.data;
      assert.equal(d.pending.stages.length, 16);
      assert.equal(d.today.stages.length, 16);
      assert.equal(d.future.stages.length, 16);
      assert.equal(d.today.timeZone, 'Asia/Kolkata');
      assert.equal(d.today.total, d.today.stages.reduce((s: number, r: any) => s + r.count, 0));
      assert.equal(d.pending.total, d.pending.stages.reduce((s: number, r: any) => s + r.count, 0));
      assert.equal(d.future.total, d.future.stages.reduce((s: number, r: any) => s + r.count, 0));
      assert.ok(d.qualification.totalCompletedDeals >= 1, 'Completed Deal fixture must appear in qualification matrix');
    });

    await test('22. GET /dashboard/new-leads strictly masks contacts, excludes automation leads, and marks eligible assignability', async () => {
      const res = await reqJson('GET', '/api/v1/marketing-manager/dashboard/new-leads?period=month&page=1&limit=50', mmToken);
      assert.equal(res.status, 200);
      assertNoConfidentialLeak(res.raw, 'dashboard-new-leads');
      assert.equal(res.body.data.rows.some((r: any) => r.id === leadAuto1.toString()), false);
      assert.equal(res.body.data.rows.every((r: any) => r.mobile === '**********' && r.email === '****'), true);
      const assignedRow = res.body.data.rows.find((r: any) => r.id === leadAssigned1.toString());
      if (assignedRow) {
        assert.equal(assignedRow.canAssign, false);
        assert.equal(assignedRow.assignmentStatus, 'ASSIGNED');
      }
      const bulkRow = res.body.data.rows.find((r: any) => r.id === leadBulk1.toString());
      assert.ok(bulkRow, 'Eligible unassigned bulk lead must appear');
      assert.equal(bulkRow.canAssign, true);
    });

    await test('23. Count -> Employee Breakdown -> Matching Leads reconciles identically across sections & qualification', async () => {
      const sec = await reqJson('GET', '/api/v1/marketing-manager/dashboard/sections?period=month', mmToken);
      const expectedNewTotal = sec.body.data.newLeadsTotal;

      const bdNew = await reqJson('GET', '/api/v1/marketing-manager/dashboard/breakdown?metric=NEW_LEADS&outcome=ALL&period=month', mmToken);
      assert.equal(bdNew.status, 200);
      assertNoConfidentialLeak(bdNew.raw, 'breakdown-new');
      const sumBd = bdNew.body.data.rows.reduce((s: number, r: any) => s + r.matchingCount, 0);
      assert.equal(bdNew.body.data.total, expectedNewTotal);
      assert.equal(sumBd, expectedNewTotal);

      // Verify second click matches first row count identically
      const firstRow = bdNew.body.data.rows[0];
      const leadsRow = await reqJson(
        'GET',
        `/api/v1/marketing-manager/dashboard/leads?metric=NEW_LEADS&outcome=ALL&employeeId=${encodeURIComponent(firstRow.employeeId)}&period=month&page=1&limit=50`,
        mmToken
      );
      assert.equal(leadsRow.status, 200);
      assertNoConfidentialLeak(leadsRow.raw, 'leads-second-click');
      assert.equal(leadsRow.body.data.total, firstRow.matchingCount);
      assert.equal(leadsRow.body.data.rows[0].mobile, '**********');
      assert.equal(leadsRow.body.data.rows[0].email, '****');

      // Qualification breakdown & second click reconciliation
      const qTotal = sec.body.data.qualification.totalCompletedDeals;
      const bdQual = await reqJson('GET', '/api/v1/marketing-manager/dashboard/breakdown?metric=QUALIFICATION&qualCategory=COMPLETED&qualPct=100&period=month', mmToken);
      assert.equal(bdQual.status, 200);
      assert.equal(bdQual.body.data.total, qTotal);
      const leadsQual = await reqJson('GET', '/api/v1/marketing-manager/dashboard/leads?metric=QUALIFICATION&qualCategory=COMPLETED&qualPct=100&period=month&page=1&limit=50', mmToken);
      assert.equal(leadsQual.status, 200);
      assert.equal(leadsQual.body.data.total, qTotal);

      // Non-MM roles denied
      assert.equal((await reqJson('GET', '/api/v1/marketing-manager/dashboard/sections', salesToken)).status, 403);
      assert.equal((await reqJson('GET', '/api/v1/marketing-manager/dashboard/new-leads', adminToken)).status, 403);
      assert.equal((await reqJson('GET', '/api/v1/marketing-manager/dashboard/breakdown?metric=NEW_LEADS', salesToken)).status, 403);
    });

    await test('24. Marketing Manager bulk-import template returns safe static CSV and sanitized preview shape', async () => {
      const tpl = await reqJson('GET', '/api/v1/marketing-manager/bulk-import/template', mmToken);
      assert.equal(tpl.status, 200);
      assert.ok(tpl.raw.includes('Customer Name'));
      assert.equal((await reqJson('GET', '/api/v1/marketing-manager/bulk-import/template', salesToken)).status, 403);

      const clean = sanitizeBulkImportPayload({
        importId: 'IMP-SAFE',
        status: 'PENDING_CONFIRMATION',
        totalRows: 5,
        validRows: 3,
        duplicateRows: 1,
        invalidRows: 1,
        previewRows: [{ Mobile: '9876543210' }],
      });
      assert.equal(clean.validRows, 3);
      assert.equal(clean.duplicateRows, 1);
      assert.equal(clean.invalidRows, 1);
      assert.deepEqual(clean.previewRows, []);
      assert.deepEqual(clean.sampleValidatedRows, []);
      assert.equal(JSON.stringify(clean).includes('9876543210'), false);

      // Regression: sampleValidatedRows preserves `name` and safe `projectName` while masking contacts
      const previewClean = sanitizeBulkImportPayload({
        importId: 'IMP-PREVIEW-REG',
        status: 'PENDING_CONFIRMATION',
        totalRows: 2,
        validRows: 1,
        duplicateRows: 1,
        invalidRows: 0,
        missingPropertyRows: 1,
        sampleValidatedRows: [
          {
            rowNumber: 2,
            name: 'Priya Sharma',
            mobile: '9876543210',
            email: 'priya@private.test',
            projectName: 'Skyline Residency 9876543210',
            status: 'VALID',
          },
          {
            rowNumber: 3,
            name: 'Dup Row',
            mobile: '9811122233',
            status: 'DUPLICATE',
            reason: 'Matches mobile 9811122233',
          },
        ],
      });
      assert.equal(previewClean.sampleValidatedRows[0].name, 'Priya Sharma');
      assert.equal(previewClean.sampleValidatedRows[0].mobile, '**********');
      assert.equal(previewClean.sampleValidatedRows[0].email, '****');
      assert.equal(previewClean.sampleValidatedRows[0].projectName.includes('9876543210'), false);
      assert.equal(previewClean.sampleValidatedRows[1].reason.includes('9811122233'), false);
      assert.equal(JSON.stringify(previewClean).includes('9876543210'), false);
      assert.equal(JSON.stringify(previewClean).includes('9811122233'), false);
    });

    await test('25. Own-file pre-import preview shows uploader sample values while enforcing ownership, active status, and masking everywhere else', async () => {
      // 25a. sanitizeBulkImportPayload with allowUploaderOwnPreImportPreview=true on upload (status undefined)
      const uploadPreview = sanitizeBulkImportPayload(
        {
          importId: 'IMP-OWN-1',
          totalRows: 6,
          detectedHeaders: ['A', 'B', 'C', 'D'],
          previewRows: [
            { _originalRowNumber: 2, A: 'Rahul Sharma', B: '9876543210', C: 'rahul@file.test', D: 'Noida' },
            { _originalRowNumber: 3, A: 'Amit Kumar', B: '9812345678', C: 'amit@file.test', D: 'Delhi' },
            { _originalRowNumber: 4, A: 'Priya Singh', B: '9823456789', C: 'priya@file.test', D: 'Gurgaon' },
            { _originalRowNumber: 5, A: 'R4', B: '9834567890', C: 'r4@file.test', D: 'Noida' },
            { _originalRowNumber: 6, A: 'R5', B: '9845678901', C: 'r5@file.test', D: 'Delhi' },
            { _originalRowNumber: 7, A: 'R6', B: '9856789012', C: 'r6@file.test', D: 'Pune' },
          ],
        },
        { allowUploaderOwnPreImportPreview: true }
      );
      assert.equal(uploadPreview.previewRows.length, 5, 'Should cap previewRows to 5 rows');
      assert.equal(uploadPreview.previewRows[0]._originalRowNumber, undefined, 'Should strip _originalRowNumber');
      assert.equal(uploadPreview.previewRows[0].A, 'Rahul Sharma');
      assert.equal(uploadPreview.previewRows[0].B, '9876543210');
      assert.equal(uploadPreview.previewRows[0].C, 'rahul@file.test');

      // 25b. allowUploaderOwnPreImportPreview=true preserves own sampleValidatedRows but still masks duplicate reason strings
      const step3Preview = sanitizeBulkImportPayload(
        {
          importId: 'IMP-OWN-1',
          status: 'PENDING_CONFIRMATION',
          totalRows: 2,
          validRows: 1,
          duplicateRows: 1,
          invalidRows: 0,
          sampleValidatedRows: [
            {
              rowNumber: 2,
              name: 'Rahul Sharma',
              mobile: '9876543210',
              email: 'rahul@file.test',
              projectName: 'Sector 128 Noida',
              status: 'VALID',
            },
            {
              rowNumber: 3,
              name: 'Dup Lead',
              mobile: '9811122233',
              status: 'DUPLICATE',
              reason: 'Matches existing CRM mobile 9999888877 / existing@crm.test',
            },
          ],
        },
        { allowUploaderOwnPreImportPreview: true }
      );
      assert.equal(step3Preview.sampleValidatedRows[0].mobile, '9876543210');
      assert.equal(step3Preview.sampleValidatedRows[0].email, 'rahul@file.test');
      assert.equal(step3Preview.sampleValidatedRows[0].projectName, 'Sector 128 Noida');
      assert.equal(step3Preview.sampleValidatedRows[1].reason.includes('9999888877'), false, 'Existing CRM phone in reason must stay masked');
      assert.equal(step3Preview.sampleValidatedRows[1].reason.includes('existing@crm.test'), false, 'Existing CRM email in reason must stay masked');

      // 25c. Non-PENDING_CONFIRMATION status refuses raw preview even if flag is mistakenly passed
      for (const nonActiveStatus of ['QUEUED', 'PROCESSING', 'COMPLETED', 'CANCELLED', 'FAILED']) {
        const locked = sanitizeBulkImportPayload(
          {
            importId: 'IMP-DONE',
            status: nonActiveStatus,
            totalRows: 1,
            previewRows: [{ A: 'Secret', B: '9876543210' }],
            sampleValidatedRows: [{ rowNumber: 2, name: 'Secret', mobile: '9876543210', email: 's@test.com', status: 'VALID' }],
          },
          { allowUploaderOwnPreImportPreview: true }
        );
        assert.deepEqual(locked.previewRows, [], `${nonActiveStatus} must never return previewRows`);
        assert.equal(locked.sampleValidatedRows[0].mobile, '**********', `${nonActiveStatus} must mask mobile`);
        assert.equal(locked.sampleValidatedRows[0].email, '****', `${nonActiveStatus} must mask email`);
      }

      // 25d. HTTP ownership & active-status guards on /bulk-import/preview + masked history/status
      const origBulkFindOne = BulkImport.findOne;
      const origPreviewFn = bulkImportService.previewStagedImport;
      const origGetStatus = bulkImportService.getImportStatus;
      const origListImports = bulkImportService.listImports;
      try {
        // Another user's import -> 403
        BulkImport.findOne = (async () => ({
          importId: 'IMP-OTHER',
          uploadedBy: mm2Id,
          status: 'PENDING_CONFIRMATION',
        })) as any;
        const otherRes = await reqJson('POST', '/api/v1/marketing-manager/bulk-import/preview', mmToken, {
          importId: 'IMP-OTHER',
          columnMapping: { A: 'name', B: 'mobile' },
        });
        assert.equal(otherRes.status, 403);

        // Completed import -> 409
        BulkImport.findOne = (async () => ({
          importId: 'IMP-COMPLETED',
          uploadedBy: mm1Id,
          status: 'COMPLETED',
        })) as any;
        const doneRes = await reqJson('POST', '/api/v1/marketing-manager/bulk-import/preview', mmToken, {
          importId: 'IMP-COMPLETED',
          columnMapping: { A: 'name', B: 'mobile' },
        });
        assert.equal(doneRes.status, 409);

        // Own PENDING_CONFIRMATION import -> 200 with own values & sanitized reason
        BulkImport.findOne = (async () => ({
          importId: 'IMP-ACTIVE',
          uploadedBy: mm1Id,
          status: 'PENDING_CONFIRMATION',
        })) as any;
        bulkImportService.previewStagedImport = (async () => ({
          importId: 'IMP-ACTIVE',
          totalRows: 2,
          validRows: 1,
          duplicateRows: 1,
          invalidRows: 0,
          missingPropertyRows: 0,
          assignmentSummary: { assignedTarget: 'Unassigned', willAssignCount: 0, willBeUnassignedCount: 1 },
          sampleValidatedRows: [
            { rowNumber: 2, name: 'Rahul Sharma', mobile: '9876543210', projectName: 'Alpha Towers', status: 'VALID' },
            { rowNumber: 3, name: 'Dup Row', mobile: '9811122233', status: 'DUPLICATE', reason: 'Mobile duplicate' },
          ],
        })) as any;
        const okPreview = await reqJson('POST', '/api/v1/marketing-manager/bulk-import/preview', mmToken, {
          importId: 'IMP-ACTIVE',
          columnMapping: { A: 'name', B: 'mobile' },
        });
        assert.equal(okPreview.status, 200);
        assert.equal(okPreview.body.data.sampleValidatedRows[0].mobile, '9876543210');
        assert.equal(okPreview.body.data.sampleValidatedRows[1].reason, 'Mobile duplicate');

        // Status and History MUST stay strictly masked
        bulkImportService.getImportStatus = (async () => ({
          importId: 'IMP-ACTIVE',
          status: 'COMPLETED',
          originalFilename: 'leads.xlsx',
          totalRows: 1,
          importedCount: 1,
          previewRows: [{ A: 'Rahul', B: '9876543210' }],
          sampleValidatedRows: [{ rowNumber: 2, name: 'Rahul', mobile: '9876543210', email: 'r@test.com', status: 'VALID' }],
          rowErrors: [{ rowNumber: 3, category: 'INVALID', field: 'mobile', reason: 'Bad phone 9876543210' }],
        })) as any;
        bulkImportService.listImports = (async () => ([
          {
            importId: 'IMP-ACTIVE',
            status: 'COMPLETED',
            originalFilename: 'leads.xlsx',
            totalRows: 1,
            importedCount: 1,
            previewRows: [{ A: 'Rahul', B: '9876543210' }],
            rowErrors: [{ rowNumber: 3, category: 'INVALID', field: 'mobile', reason: 'Bad mail rahul@test.com' }],
          },
        ])) as any;

        const statusRes = await reqJson('GET', '/api/v1/marketing-manager/bulk-import/status/IMP-ACTIVE', mmToken);
        assert.equal(statusRes.status, 200);
        assert.equal(statusRes.raw.includes('9876543210'), false, 'Status endpoint must remain strictly masked');
        assert.deepEqual(statusRes.body.data.previewRows, []);

        const histRes = await reqJson('GET', '/api/v1/marketing-manager/bulk-import/history', mmToken);
        assert.equal(histRes.status, 200);
        assert.equal(histRes.raw.includes('9876543210'), false, 'History endpoint must remain strictly masked');
        assert.equal(histRes.raw.includes('rahul@test.com'), false, 'History endpoint must mask emails');
        assert.deepEqual(histRes.body.data[0].previewRows, []);
      } finally {
        BulkImport.findOne = origBulkFindOne;
        bulkImportService.previewStagedImport = origPreviewFn;
        bulkImportService.getImportStatus = origGetStatus;
        bulkImportService.listImports = origListImports;
      }
    });

    await test('26. 13-column 4-row XLSX/CSV preserves full numeric phone digits, leading zeros, zero values, blank-header alignment, and rejects missing preview fallback', async () => {
      const origBulkFindOne = BulkImport.findOne;
      const origBulkSave = BulkImport.prototype.save;
      BulkImport.findOne = (async () => null) as any;
      BulkImport.prototype.save = (async function (this: any) { return this; }) as any;
      try {
        // Build 13-column worksheet with a blank spacer column in the middle to verify alignment
        const headers = [
          'Customer Name *', 'Mobile Number *', 'Email Address', 'Project Name',
          'Preferred Location', 'Requirement', 'Budget Min', 'Budget Max',
          'Remarks / Notes', 'Lead Source', 'Preferred Contact Method',
          'Preferred Contact Timing', 'Optional Blank Col',
        ];
        const rows = [
          ['Rajesh Sharma', 919876543210, 'rajesh.sharma@example.com', 'Emerald Heights', 'Whitefield', '3 BHK', 8500000, 12000000, 'Park facing #1', 'WEBSITE', 'CALL', 'Morning', ''],
          ['Priya Patel', 919823456789, 'priya.p@samplemail.com', 'Neuways Grandeur', 'Electronic City', '2 BHK', 0, 7500000, 'Ready tower B', 'HOUSING.COM', 'WHATSAPP', 'Afternoon', ''],
          ['Amit Verma', '09811223344', 'amit.verma@domain.org', 'Sapphire Towers', 'Indiranagar', '4 BHK', 20000000, 30000000, 'Corner unit', 'CAMPAIGN_99ACRES', 'CALL', 'Evening', ''],
          ['Sneha Kulkarni', '+919870011223', 'sneha.k@company.in', 'Neuways Grandeur', 'HSR Layout', '2 BHK', 6000000, 8000000, '9.19877E+11', 'DIRECT_WALKIN', 'WHATSAPP', 'Weekend', ''],
        ];
        const wb = xlsx.utils.book_new();
        const aoa = [headers.slice(0, 3).concat([''], headers.slice(3)), ...rows.map((r) => r.slice(0, 3).concat([''], r.slice(3)))];
        const ws = xlsx.utils.aoa_to_sheet(aoa);
        // Simulate Excel scientific-notation display format on numeric phone cells
        ws['B2'].z = '0.00000E+00';
        ws['B3'].z = '0.00000E+00';
        xlsx.utils.book_append_sheet(wb, ws, 'Leads');
        const xlsxBuf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

        const staged = await bulkImportService.parseAndStageFile(xlsxBuf, 'test-13col.xlsx', xlsxBuf.length, {
          id: mm1Id.toString(),
          role: 'MARKETING_MANAGER',
          name: 'Priya MM',
          email: 'mm1@neuways.test',
        } as any);
        const sanitized = sanitizeBulkImportPayload(staged, { allowUploaderOwnPreImportPreview: true });

        assert.equal(sanitized.totalRows, 4);
        assert.equal(sanitized.detectedHeaders.length, 13);
        assert.equal(sanitized.previewRows.length, 4);

        const sampleFor = (hdr: string) =>
          sanitized.previewRows.map((r: any) => String(r[hdr] ?? '').trim()).filter((v: string) => v.length > 0).slice(0, 3).join(' | ');

        assert.equal(sampleFor('Customer Name *'), 'Rajesh Sharma | Priya Patel | Amit Verma');
        assert.equal(sampleFor('Mobile Number *'), '919876543210 | 919823456789 | 09811223344');
        assert.equal(sampleFor('Email Address'), 'rajesh.sharma@example.com | priya.p@samplemail.com | amit.verma@domain.org');
        assert.equal(sampleFor('Project Name'), 'Emerald Heights | Neuways Grandeur | Sapphire Towers');
        assert.equal(sampleFor('Preferred Location'), 'Whitefield | Electronic City | Indiranagar');
        assert.equal(sampleFor('Budget Min'), '8500000 | 0 | 20000000');
        assert.equal(sampleFor('Remarks / Notes'), 'Park facing #1 | Ready tower B | Corner unit');
        assert.equal(sanitized.previewRows[3]['Remarks / Notes'], '9.19877E+11', 'Scientific notation stored as text must NOT invent digits');
        assert.equal(sanitized.previewRows[3]['Mobile Number *'], '+919870011223');
        assert.equal(sampleFor('Optional Blank Col'), '', 'Genuinely blank column must stay empty');

        // CSV with leading zeros & country code
        const csvText = [
          'Customer Name *,Mobile Number *,Email Address,Project Name,Budget Min',
          'Rajesh Sharma,09876543210,rajesh@example.com,Emerald Heights,0',
          'Priya Patel,+919823456789,priya@example.com,Neuways Grandeur,5500000',
        ].join('\n');
        const csvBuf = Buffer.from(csvText, 'utf-8');
        const stagedCsv = await bulkImportService.parseAndStageFile(csvBuf, 'test-leads.csv', csvBuf.length, {
          id: mm1Id.toString(),
          role: 'MARKETING_MANAGER',
          name: 'Priya MM',
          email: 'mm1@neuways.test',
        } as any);
        const sanitizedCsv = sanitizeBulkImportPayload(stagedCsv, { allowUploaderOwnPreImportPreview: true });
        assert.equal(sanitizedCsv.previewRows[0]['Mobile Number *'], '09876543210');
        assert.equal(sanitizedCsv.previewRows[0]['Budget Min'], '0');
        assert.equal(sanitizedCsv.previewRows[1]['Mobile Number *'], '+919823456789');
      } finally {
        BulkImport.findOne = origBulkFindOne;
        BulkImport.prototype.save = origBulkSave;
      }
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    globalThis.Date = RealDate;
    User.find = origFind.UserFind;
    User.findById = origFind.UserFindById;
    User.findOne = origFind.UserFindOne;
    Enquiry.find = origFind.EnqFind;
    Enquiry.findById = origFind.EnqFindById;
    Enquiry.countDocuments = origFind.EnqCount;
    Enquiry.findOneAndUpdate = origFind.EnqFindOneAndUpdate;
    Enquiry.updateOne = origFind.EnqUpdateOne;
    FollowUpTask.find = origFind.TaskFind;
    EnquiryActivity.find = origFind.ActFind;
    PropertyMapping.find = origFind.PropFind;
    notificationService.createNotification = origFind.CreateNotif;
    enquiryService.findDuplicates = origFind.FindDup;
    enquiryService.isMobileDncRestricted = origFind.IsDnc;
    (Enquiry.prototype as any).save = origFind.EnqSave;
    (User.prototype as any).save = origFind.UserSave;
    (FollowUpTask.prototype as any).save = origFind.TaskSave;
    (EnquiryActivity.prototype as any).save = origFind.ActSave;
    (LeadAssignmentHistory.prototype as any).save = origFind.HistSave;
    (LeadAssignmentHistory as any)._isMocked = false;
    (PropertyMapping as any)._isMocked = false;
    invalidateUserDirectoryCache();
  }

  console.log(`\nMarketing Manager Suite: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
};

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
