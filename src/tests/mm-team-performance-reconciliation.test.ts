/**
 * Marketing Manager Team Performance Matrix — Reconciliation, Deduplication,
 * End-to-End Follow-up Flow (Scenarios A-F), Export & RBAC Regression Suite
 *
 * Uses isolated in-memory mocked Mongoose models and a real Express HTTP app (zero production DB access).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { Types } from 'mongoose';
import * as xlsx from 'xlsx';
import { createApp } from '../app.js';
import { User } from '../models/user.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { authService } from '../services/auth.service.js';
import { invalidateUserDirectoryCache } from '../utils/user-directory-cache.js';
import { MM_OUTCOME_COLUMNS } from '../services/marketing-manager.service.js';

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
    } else if (
      v &&
      typeof v === 'object' &&
      !(v instanceof Types.ObjectId) &&
      !(v instanceof Date) &&
      !(v instanceof RegExp)
    ) {
      if ('$in' in v && !v.$in.map(String).includes(String(docVal))) return false;
      if ('$ne' in v && String(docVal) === String(v.$ne)) return false;
      if ('$exists' in v && (docVal !== undefined) !== v.$exists) return false;
      if ('$gte' in v && !(new Date(docVal) >= new Date(v.$gte))) return false;
      if ('$lt' in v && !(new Date(docVal) < new Date(v.$lt))) return false;
    } else if (String(docVal) !== String(v)) {
      return false;
    }
  }
  return true;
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

  console.log('\n=== Marketing Manager Team Performance Reconciliation Suite ===\n');

  const adminId = new Types.ObjectId();
  const mmId = new Types.ObjectId();
  const mgrAId = new Types.ObjectId();
  const mgrBId = new Types.ObjectId();
  const tlAId = new Types.ObjectId();
  const sandhyaId = new Types.ObjectId();
  const mohitId = new Types.ObjectId();
  const saDirectId = new Types.ObjectId();
  const saZeroId = new Types.ObjectId();
  const agentAId = new Types.ObjectId();
  const agentBId = new Types.ObjectId();

  const usersStore: any[] = [
    { _id: adminId, name: 'Admin User', email: 'admin@rec.test', phone: '9000000001', role: 'ADMIN', isActive: true, managerId: null },
    { _id: mmId, name: 'Priya MM', email: 'mm@rec.test', phone: '9000000002', role: 'MARKETING_MANAGER', isActive: true, managerId: null },
    { _id: mgrAId, name: 'Arun Manager', email: 'arun.secret@rec.test', phone: '9111111111', role: 'MANAGER', isActive: true, managerId: null },
    { _id: mgrBId, name: '=HYPERLINK("http://evil")', email: 'formula.secret@rec.test', phone: '9111111112', role: 'MANAGER', isActive: true, managerId: null },
    { _id: tlAId, name: 'Monu TL', email: 'monu.secret@rec.test', phone: '9222222221', role: 'TEAM_LEADER', isActive: true, managerId: mgrAId },
    { _id: sandhyaId, name: 'Sandhya Agent', email: 'sandhya.secret@rec.test', phone: '9333333331', role: 'SALES', isActive: true, managerId: tlAId },
    { _id: mohitId, name: 'Mohit Agent', email: 'mohit.secret@rec.test', phone: '9333333332', role: 'SALES', isActive: true, managerId: tlAId },
    { _id: saDirectId, name: 'Direct Agent', email: 'direct.secret@rec.test', phone: '9333333333', role: 'SALES', isActive: true, managerId: mgrAId },
    { _id: saZeroId, name: 'Zero Activity Agent', email: 'zero.secret@rec.test', phone: '9333333334', role: 'SALES', isActive: true, managerId: mgrBId },
    { _id: agentAId, name: 'Scenario Agent A', email: 'agenta.secret@rec.test', phone: '9333333335', role: 'SALES', isActive: true, managerId: mgrBId },
    { _id: agentBId, name: 'Scenario Agent B', email: 'agentb.secret@rec.test', phone: '9333333336', role: 'SALES', isActive: true, managerId: mgrBId },
  ];

  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const twoDaysAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);
  const tomorrow = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);

  let enquiriesStore: any[] = [];
  let tasksStore: any[] = [];
  let activitiesStore: any[] = [];

  const orig = {
    UserFind: User.find,
    UserFindById: User.findById,
    UserFindOne: User.findOne,
    EnqFind: Enquiry.find,
    TaskFind: FollowUpTask.find,
    ActFind: EnquiryActivity.find,
  };

  User.find = ((f: any) => makeQuery(usersStore.filter((u) => matchSimple(u, f)))) as any;
  User.findById = ((id: any) => makeQuery(usersStore.find((u) => String(u._id) === String(id)) || null)) as any;
  User.findOne = ((f: any) => makeQuery(usersStore.find((u) => matchSimple(u, f)) || null)) as any;
  Enquiry.find = ((f: any) => makeQuery(enquiriesStore.filter((e) => matchSimple(e, f)))) as any;
  FollowUpTask.find = ((f: any) => makeQuery(tasksStore.filter((t) => matchSimple(t, f)))) as any;
  EnquiryActivity.find = ((f: any) => makeQuery(activitiesStore.filter((a) => matchSimple(a, f)))) as any;

  invalidateUserDirectoryCache();

  const mmToken = authService.generateToken({ id: mmId.toString(), email: 'mm@rec.test', role: 'MARKETING_MANAGER', name: 'Priya MM' } as any);
  const adminToken = authService.generateToken({ id: adminId.toString(), email: 'admin@rec.test', role: 'ADMIN', name: 'Admin User' } as any);
  const salesToken = authService.generateToken({ id: sandhyaId.toString(), email: 'sandhya.secret@rec.test', role: 'SALES', name: 'Sandhya Agent' } as any);
  const mgrToken = authService.generateToken({ id: mgrAId.toString(), email: 'arun.secret@rec.test', role: 'MANAGER', name: 'Arun Manager' } as any);

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;

  const reqBuffer = (path: string, token: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; buf: Buffer }> =>
    new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET', headers: { Authorization: `Bearer ${token}` } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, buf: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });

  const reqJson = async (path: string, token: string) => {
    const r = await reqBuffer(path, token);
    const raw = r.buf.toString('utf8');
    return { status: r.status, raw, body: raw ? JSON.parse(raw) : {} };
  };

  try {
    // -----------------------------------------------------------------
    // TEST 01: Sandhya (21 assigned, 33 raw tasks) & Mohit (3 assigned, 5 raw tasks)
    //          + all 15 outcomes, legacy createdById, label aliases, automation separation
    // -----------------------------------------------------------------
    const sandhyaLeads: Types.ObjectId[] = Array.from({ length: 21 }, () => new Types.ObjectId());
    const mohitLeads: Types.ObjectId[] = Array.from({ length: 3 }, () => new Types.ObjectId());
    const rawAutoLead = new Types.ObjectId();
    const convertedAutoLead = mohitLeads[0];

    enquiriesStore = [
      // Sandhya: 21 eligible assigned leads (10 untouched new, 11 touched)
      ...sandhyaLeads.map((id, i) => ({
        _id: id, enquiryId: `NW-S${String(i + 1).padStart(2, '0')}`,
        name: `Sandhya Lead ${i + 1}`,
        mobile: `987654${String(1000 + i)}`,
        email: `sandhya.cust${i}@private.test`,
        assignedTo: sandhyaId, assignedAt: now, status: 'ACTIVE', isActive: true, isDoNotContact: false,
        currentStage: i < 10 ? '01. Follow-up' : 'CONNECTED',
        ...(i >= 10 ? { lastFollowUpOutcome: 'CONNECTED', lastFollowUpAt: now, journeyProgress: 10 } : {}),
        leadOrigin: 'MANUAL', source: 'Direct', createdAt: now,
      })),
      // 1 unconfirmed raw automation doc assigned to Sandhya -> MUST be excluded!
      {
        _id: rawAutoLead, enquiryId: 'NW-AUTO-RAW', name: 'Raw SerpApi Contact',
        mobile: '9899999999', email: 'raw.serp@private.test',
        assignedTo: sandhyaId, assignedAt: now, status: 'ACTIVE', isActive: true,
        currentStage: 'FOLLOW_UP', leadOrigin: 'AUTOMATION', source: 'SerpApi',
        unassignedReason: 'AUTOMATION_POOL', automationMetadata: { provider: 'serpapi', prospectId: 'raw-1' },
        createdAt: now,
      },
      // Mohit: 3 eligible assigned leads (lead 0 is converted automation-origin -> MUST be included!)
      ...mohitLeads.map((id, i) => ({
        _id: id, enquiryId: `NW-M${String(i + 1).padStart(2, '0')}`,
        name: `Mohit Lead ${i + 1}`,
        mobile: `977654${String(2000 + i)}`,
        assignedTo: mohitId, assignedAt: now, status: 'ACTIVE', isActive: true, isDoNotContact: false,
        currentStage: i === 2 ? 'DEAL_DONE' : 'FOLLOW_UP',
        ...(i === 2 ? { dealDone: { isConfirmed: true, confirmedAt: now } } : {}),
        leadOrigin: i === 0 ? 'AUTOMATION' : 'MANUAL',
        ...(i === 0 ? { source: 'SerpApi', automationMetadata: { provider: 'serpapi', prospectId: 'conv-1', convertedAt: now } } : { source: 'Direct' }),
        createdAt: now,
      })),
    ];

    // 33 raw active tasks for Sandhya across ONLY 12 unique leads:
    // - Leads 0..7 (8 leads): 20 raw overdue tasks (duplicates/retries/rescheduled!) -> 8 unique PENDING
    // - Leads 8..10 (3 leads): 6 raw future tasks -> 3 unique FUTURE
    // - Lead 11 (1 lead): 1 overdue + 1 future -> MUST classify strictly as PENDING (priority: overdue wins!) => total PENDING = 9, FUTURE = 3
    // - Lead 12..13: completed/cancelled (excluded)
    // - rawAutoLead: 5 raw pending tasks (excluded!)
    tasksStore = [];
    for (let i = 0; i < 8; i++) {
      tasksStore.push({ _id: new Types.ObjectId(), enquiryId: sandhyaLeads[i], assignedTo: sandhyaId, status: 'PENDING', followUpDate: yesterday, followUpTime: '10:00' });
      tasksStore.push({ _id: new Types.ObjectId(), enquiryId: sandhyaLeads[i], assignedTo: sandhyaId, status: 'RESCHEDULED', followUpDate: twoDaysAgo, followUpTime: '11:00' });
      if (i < 4) {
        tasksStore.push({ _id: new Types.ObjectId(), enquiryId: sandhyaLeads[i], assignedTo: sandhyaId, status: 'IN_PROGRESS', followUpDate: yesterday, followUpTime: '09:00' });
      }
    }
    for (let i = 8; i < 11; i++) {
      tasksStore.push({ _id: new Types.ObjectId(), enquiryId: sandhyaLeads[i], assignedTo: sandhyaId, status: 'PENDING', followUpDate: tomorrow, followUpTime: '10:00' });
      tasksStore.push({ _id: new Types.ObjectId(), enquiryId: sandhyaLeads[i], assignedTo: sandhyaId, status: 'RESCHEDULED', followUpDate: tomorrow, followUpTime: '15:00' });
    }
    tasksStore.push({ _id: new Types.ObjectId(), enquiryId: sandhyaLeads[11], assignedTo: sandhyaId, status: 'PENDING', followUpDate: yesterday, followUpTime: '08:00' });
    tasksStore.push({ _id: new Types.ObjectId(), enquiryId: sandhyaLeads[11], assignedTo: sandhyaId, status: 'PENDING', followUpDate: tomorrow, followUpTime: '11:00' });
    for (let i = 0; i < 5; i++) {
      tasksStore.push({ _id: new Types.ObjectId(), enquiryId: rawAutoLead, assignedTo: sandhyaId, status: 'PENDING', followUpDate: yesterday, followUpTime: '10:00' });
    }
    // Completed & Cancelled tasks (must NEVER count)
    tasksStore.push({ _id: new Types.ObjectId(), enquiryId: sandhyaLeads[12], assignedTo: sandhyaId, status: 'COMPLETED', followUpDate: yesterday, followUpTime: '10:00' });
    tasksStore.push({ _id: new Types.ObjectId(), enquiryId: sandhyaLeads[13], assignedTo: sandhyaId, status: 'CANCELLED', followUpDate: yesterday, followUpTime: '10:00' });

    // 5 raw active tasks for Mohit across 3 leads:
    // - lead 0 (convertedAutoLead): 2 overdue tasks, ONE with STALE task.assignedTo = sandhyaId -> MUST credit Mohit ONCE!
    // - lead 1: 1 overdue + 1 future -> MUST classify strictly as PENDING (1)
    // - lead 2 (DEAL_DONE): 1 overdue -> MUST be excluded!
    tasksStore.push({ _id: new Types.ObjectId(), enquiryId: convertedAutoLead, assignedTo: sandhyaId, status: 'PENDING', followUpDate: yesterday, followUpTime: '10:00' });
    tasksStore.push({ _id: new Types.ObjectId(), enquiryId: convertedAutoLead, assignedTo: mohitId, status: 'RESCHEDULED', followUpDate: twoDaysAgo, followUpTime: '11:00' });
    tasksStore.push({ _id: new Types.ObjectId(), enquiryId: mohitLeads[1], assignedTo: mohitId, status: 'PENDING', followUpDate: yesterday, followUpTime: '10:00' });
    tasksStore.push({ _id: new Types.ObjectId(), enquiryId: mohitLeads[1], assignedTo: mohitId, status: 'PENDING', followUpDate: tomorrow, followUpTime: '10:00' });
    tasksStore.push({ _id: new Types.ObjectId(), enquiryId: mohitLeads[2], assignedTo: mohitId, status: 'PENDING', followUpDate: yesterday, followUpTime: '10:00' });

    // Activities covering ALL 15 outcomes for Sandhya:
    // - includes legacy createdById-only activity (NO performedBy)
    // - includes display label alias ("Meeting Planned", "Switched Off / Not Reachable")
    // - includes metadata.interactionOutcome
    // - includes duplicate metadata.taskId (deduped!) & system event (ignored!)
    const dupTaskId = new Types.ObjectId();
    activitiesStore = MM_OUTCOME_COLUMNS.map((col, idx) => ({
      _id: new Types.ObjectId(),
      enquiryId: sandhyaLeads[idx % sandhyaLeads.length],
      ...(idx === 0 ? { createdById: sandhyaId } : { performedBy: sandhyaId }),
      actorRole: 'SALES',
      isSystem: false,
      type: 'CALL_ATTEMPT',
      ...(idx === 1
        ? { outcome: 'Switched Off / Not Reachable' }
        : idx === 5
          ? { outcome: undefined, metadata: { interactionOutcome: 'Meeting Planned' } }
          : { outcome: col.key, metadata: idx === 0 ? { taskId: dupTaskId } : {} }),
      createdAt: now,
    }));
    // Duplicate taskId + system event + rawAutoLead event (must ALL be excluded)
    activitiesStore.push(
      { _id: new Types.ObjectId(), enquiryId: sandhyaLeads[0], performedBy: sandhyaId, actorRole: 'SALES', isSystem: false, type: 'TASK_STATUS_CHANGED', outcome: 'NO_ANSWER', metadata: { taskId: dupTaskId }, createdAt: now },
      { _id: new Types.ObjectId(), enquiryId: sandhyaLeads[0], performedBy: sandhyaId, actorRole: 'SYSTEM', isSystem: true, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', metadata: {}, createdAt: now },
      { _id: new Types.ObjectId(), enquiryId: rawAutoLead, performedBy: sandhyaId, actorRole: 'SALES', isSystem: false, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', metadata: {}, createdAt: now },
    );

    let matrixData: any;
    await test('01. Sandhya (21 assigned / 33 raw tasks) & Mohit (3 assigned / 5 raw tasks) collapse to exact unique leads and obey Pending <= Assigned', async () => {
      const res = await reqJson('/api/v1/marketing-manager/team-performance?period=month', mmToken);
      assert.equal(res.status, 200);
      matrixData = res.body.data;
      const byId = new Map<string, any>(matrixData.rows.map((r: any) => [r.employeeId, r]));

      const sandhya = byId.get(sandhyaId.toString());
      assert.equal(sandhya.totalAssignedLeads, 21);
      // Fixture attaches CALL_ATTEMPT activities & non-initial tasks to sandhyaLeads[0..9],
      // and lastFollowUpOutcome='CONNECTED' to sandhyaLeads[10..20] -> 0 genuinely untouched New Leads.
      assert.equal(sandhya.newLeads, 0);
      assert.equal(sandhya.pendingFollowUps, 9);
      assert.equal(sandhya.todaysFollowUps, 0);
      assert.equal(sandhya.futureFollowUps, 3);
      assert.ok(sandhya.pendingFollowUps <= sandhya.totalAssignedLeads);
      assert.ok(sandhya.pendingFollowUps + sandhya.todaysFollowUps + sandhya.futureFollowUps <= sandhya.totalAssignedLeads);

      const mohit = byId.get(mohitId.toString());
      assert.equal(mohit.totalAssignedLeads, 3);
      // Fixture attaches non-initial PENDING/RESCHEDULED tasks to mohitLeads[0..1], and DEAL_DONE to mohitLeads[2] -> 0 untouched New Leads.
      assert.equal(mohit.newLeads, 0);
      assert.equal(mohit.pendingFollowUps, 2); // lead 0 (even with stale task!) + lead 1; lead 2 excluded
      assert.equal(mohit.todaysFollowUps, 0);
      assert.equal(mohit.futureFollowUps, 0); // lead 1 overdue wins over future
      assert.ok(mohit.pendingFollowUps <= mohit.totalAssignedLeads);

      // Zero activity agent returns numeric 0 (never undefined/blank)
      const zero = byId.get(saZeroId.toString());
      assert.strictEqual(zero.newLeads, 0);
      assert.strictEqual(zero.pendingFollowUps, 0);

      // Organization Total sums individual rows once (no Team Total double counting)
      assert.equal(matrixData.grandTotal.totalAssignedLeads, 24);
      assert.equal(matrixData.grandTotal.newLeads, 0);
      assert.equal(matrixData.grandTotal.pendingFollowUps, 11);
      assert.equal(matrixData.grandTotal.futureFollowUps, 3);
    });

    await test('02. All 15 outcomes captured including legacy createdById-only & label/metadata aliases; duplicates/system/auto excluded', async () => {
      const sandhya = matrixData.rows.find((r: any) => r.employeeId === sandhyaId.toString());
      for (const col of MM_OUTCOME_COLUMNS) {
        assert.equal(sandhya.outcomes[col.key], 1, `Expected outcome ${col.key} = 1, got ${sandhya.outcomes[col.key]}`);
      }
    });

    await test('03. Single-employee, Team Total, and Org Total drill-downs match Matrix counts identically and stay masked', async () => {
      const sPend = await reqJson(`/api/v1/marketing-manager/team-performance/stage?employeeId=${sandhyaId}&metric=PENDING_FOLLOW_UPS&period=month&limit=50`, mmToken);
      assert.equal(sPend.status, 200);
      assert.equal(sPend.body.data.total, 9);
      assert.ok(sPend.body.data.rows.every((r: any) => r.mobile === '**********' && r.email === '****'));

      const mPend = await reqJson(`/api/v1/marketing-manager/team-performance/stage?employeeId=${mohitId}&metric=PENDING_FOLLOW_UPS&period=month&limit=50`, mmToken);
      assert.equal(mPend.status, 200);
      assert.equal(mPend.body.data.total, 2);

      const tlNew = await reqJson(`/api/v1/marketing-manager/team-performance/stage?employeeId=${encodeURIComponent(`${tlAId}::TEAM_TOTAL`)}&metric=NEW_LEADS&period=month&limit=50`, mmToken);
      assert.equal(tlNew.status, 200);
      assert.equal(tlNew.body.data.total, 0);

      const orgPend = await reqJson('/api/v1/marketing-manager/team-performance/stage?employeeId=ALL&metric=PENDING_FOLLOW_UPS&period=month&limit=50', mmToken);
      assert.equal(orgPend.status, 200);
      assert.equal(orgPend.body.data.total, 11);
    });

    // -----------------------------------------------------------------
    // TEST 04: End-to-End Lifecycle Scenarios A -> F
    // -----------------------------------------------------------------
    await test('04. Scenarios A-F: new lead -> CONNECTED+future -> overdue -> NO_ANSWER+retry -> reassign A->B -> B completes', async () => {
      const leadId = new Types.ObjectId();
      const task1Id = new Types.ObjectId();
      const task2Id = new Types.ObjectId();

      // Scenario A: Agent A owns 1 new lead
      enquiriesStore = [{
        _id: leadId, enquiryId: 'NW-E2E-1', name: 'E2E Lead',
        mobile: '9666666666', assignedTo: agentAId, assignedAt: now,
        status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP', leadOrigin: 'MANUAL', createdAt: now,
      }];
      tasksStore = [];
      activitiesStore = [];

      let m = await reqJson('/api/v1/marketing-manager/team-performance?period=month', mmToken);
      let a = m.body.data.rows.find((r: any) => r.employeeId === agentAId.toString());
      let b = m.body.data.rows.find((r: any) => r.employeeId === agentBId.toString());
      assert.equal(a.totalAssignedLeads, 1);
      assert.equal(a.newLeads, 1);
      assert.equal(a.pendingFollowUps, 0);

      // Scenario B: A logs CONNECTED & schedules follow-up tomorrow
      enquiriesStore[0].currentStage = 'CONNECTED';
      enquiriesStore[0].lastFollowUpOutcome = 'CONNECTED';
      enquiriesStore[0].lastFollowUpAt = now;
      enquiriesStore[0].journeyProgress = 10;
      tasksStore.push({ _id: task1Id, enquiryId: leadId, assignedTo: agentAId, status: 'PENDING', followUpDate: tomorrow, followUpTime: '11:00' });
      activitiesStore.push({ _id: new Types.ObjectId(), enquiryId: leadId, performedBy: agentAId, actorRole: 'SALES', isSystem: false, type: 'CALL_ATTEMPT', outcome: 'CONNECTED', createdAt: now });

      m = await reqJson('/api/v1/marketing-manager/team-performance?period=month', mmToken);
      a = m.body.data.rows.find((r: any) => r.employeeId === agentAId.toString());
      assert.equal(a.newLeads, 0);
      assert.equal(a.futureFollowUps, 1);
      assert.equal(a.pendingFollowUps, 0);
      assert.equal(a.outcomes.CONNECTED, 1);

      // Scenario C: Task becomes overdue
      tasksStore[0].followUpDate = yesterday;
      m = await reqJson('/api/v1/marketing-manager/team-performance?period=month', mmToken);
      a = m.body.data.rows.find((r: any) => r.employeeId === agentAId.toString());
      assert.equal(a.pendingFollowUps, 1);
      assert.equal(a.futureFollowUps, 0);

      // Scenario D: A logs NO_ANSWER + system generates 1-hour retry task (must stay 1 unique overdue lead, 1 NO_ANSWER activity!)
      activitiesStore.push({ _id: new Types.ObjectId(), enquiryId: leadId, performedBy: agentAId, actorRole: 'SALES', isSystem: false, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', createdAt: now });
      activitiesStore.push({ _id: new Types.ObjectId(), enquiryId: leadId, performedBy: agentAId, actorRole: 'SYSTEM', isSystem: true, type: 'CALL_ATTEMPT', outcome: 'NO_ANSWER', createdAt: now });
      tasksStore.push({ _id: task2Id, enquiryId: leadId, assignedTo: agentAId, status: 'PENDING', followUpDate: yesterday, followUpTime: '12:00' });

      m = await reqJson('/api/v1/marketing-manager/team-performance?period=month', mmToken);
      a = m.body.data.rows.find((r: any) => r.employeeId === agentAId.toString());
      assert.equal(a.pendingFollowUps, 1);
      assert.equal(a.outcomes.NO_ANSWER, 1);

      // Scenario E: Lead reassigned from A -> B (stale task.assignedTo stays agentAId!)
      enquiriesStore[0].assignedTo = agentBId;
      m = await reqJson('/api/v1/marketing-manager/team-performance?period=month', mmToken);
      a = m.body.data.rows.find((r: any) => r.employeeId === agentAId.toString());
      b = m.body.data.rows.find((r: any) => r.employeeId === agentBId.toString());
      assert.equal(a.totalAssignedLeads, 0);
      assert.equal(a.pendingFollowUps, 0);
      assert.equal(a.outcomes.CONNECTED, 1); // Historical work stays with A!
      assert.equal(a.outcomes.NO_ANSWER, 1);
      assert.equal(b.totalAssignedLeads, 1);
      assert.equal(b.pendingFollowUps, 1); // Current workload moves to B!
      assert.equal(b.outcomes.CONNECTED, 0);
      assert.equal(m.body.data.grandTotal.totalAssignedLeads, 1);

      // Scenario F: B completes tasks and logs DETAILS_SHARED
      tasksStore[0].status = 'COMPLETED';
      tasksStore[1].status = 'COMPLETED';
      activitiesStore.push({ _id: new Types.ObjectId(), enquiryId: leadId, performedBy: agentBId, actorRole: 'SALES', isSystem: false, type: 'CALL_ATTEMPT', outcome: 'DETAILS_SHARED', createdAt: now });

      m = await reqJson('/api/v1/marketing-manager/team-performance?period=month', mmToken);
      b = m.body.data.rows.find((r: any) => r.employeeId === agentBId.toString());
      assert.equal(b.pendingFollowUps, 0);
      assert.equal(b.outcomes.DETAILS_SHARED, 1);
    });

    await test('05. Excel export has unified 21-col Team Performance & preserved 23-col Historical Activity sheets, numeric totals, formula neutralization, zero PII & strict RBAC', async () => {
      const exp = await reqBuffer('/api/v1/marketing-manager/team-performance/export?period=month', mmToken);
      assert.equal(exp.status, 200);
      const wb = xlsx.read(exp.buf, { type: 'buffer' });
      assert.deepEqual(wb.SheetNames, ['Team Performance', 'Historical Activity']);

      // Sheet 1: Unified 21-column matrix matching approved UI table
      const wsUnified = wb.Sheets['Team Performance'];
      assert.ok(wsUnified, 'Team Performance sheet must exist');
      const aoaUnified: any[][] = xlsx.utils.sheet_to_json(wsUnified, { header: 1, defval: '' });
      const expectedUnifiedHeaders = [
        'Sr. No.',
        'Employee Name',
        'Role',
        'Assigned Leads',
        'New Leads',
        'Pending Leads',
        "Today's Leads",
        'Future Leads',
        'Connected & Discussed',
        'Details Shared',
        'Meeting Planned',
        'Site Visit Planned',
        'Meeting Done',
        'Site Visit Done',
        'Negotiation',
        'Deal Done',
        'Not Interested',
        'Deal Lost',
        'Junk',
        'Booked Other',
        'Booked by Someone',
      ];
      assert.equal(aoaUnified[3].length, 21);
      assert.deepEqual(aoaUnified[3], expectedUnifiedHeaders);
      assert.ok(wsUnified['!autofilter'], 'Sheet 1 enables Excel autofilter');
      const unifiedTotalRow = aoaUnified.find((row) => row[1] === 'Organization Total');
      assert.ok(unifiedTotalRow, 'Sheet 1 includes Organization Total row');
      for (let colIdx = 3; colIdx < 21; colIdx++) {
        assert.equal(typeof unifiedTotalRow[colIdx], 'number', `Sheet 1 total column ${colIdx} must be numeric`);
      }
      const unifiedFormulaRow = aoaUnified.find((row) => String(row[1] || '').includes('HYPERLINK'));
      assert.ok(unifiedFormulaRow && String(unifiedFormulaRow[1]).startsWith("'="), 'Sheet 1 neutralizes formula injection');
      const unifiedDumped = JSON.stringify(aoaUnified);
      assert.equal(unifiedDumped.includes('9666666666'), false);
      assert.equal(unifiedDumped.includes('agenta.secret@rec.test'), false);

      // Sheet 2: Preserved 23-column historical activity outcomes export contract
      const wsHist = wb.Sheets['Historical Activity'];
      assert.ok(wsHist, 'Historical Activity sheet must exist');
      const aoaHist: any[][] = xlsx.utils.sheet_to_json(wsHist, { header: 1, defval: '' });
      const expectedHistHeaders = [
        'Sr. No.',
        'Employee Name',
        'Employee Role',
        'Total Assigned Leads',
        'New Leads',
        'Pending Follow-ups',
        "Today's Follow-ups",
        'Future Follow-ups',
        ...MM_OUTCOME_COLUMNS.map((c) => c.label),
      ];
      assert.equal(aoaHist[3].length, 23);
      assert.deepEqual(aoaHist[3], expectedHistHeaders);
      const histTotalRow = aoaHist.find((row) => row[1] === 'Organization Total');
      assert.ok(histTotalRow, 'Sheet 2 includes Organization Total row');
      for (let colIdx = 3; colIdx < 23; colIdx++) {
        assert.equal(typeof histTotalRow[colIdx], 'number', `Sheet 2 total column ${colIdx} must be numeric`);
      }
      const histFormulaRow = aoaHist.find((row) => String(row[1] || '').includes('HYPERLINK'));
      assert.ok(histFormulaRow && String(histFormulaRow[1]).startsWith("'="), 'Sheet 2 neutralizes formula injection');
      const histDumped = JSON.stringify(aoaHist);
      assert.equal(histDumped.includes('9666666666'), false);
      assert.equal(histDumped.includes('agenta.secret@rec.test'), false);

      // Strict RBAC checks
      assert.equal((await reqBuffer('/api/v1/marketing-manager/team-performance/export', adminToken)).status, 403);
      assert.equal((await reqBuffer('/api/v1/marketing-manager/team-performance/export', salesToken)).status, 403);
      assert.equal((await reqBuffer('/api/v1/marketing-manager/team-performance/export', mgrToken)).status, 403);
      assert.equal((await reqBuffer('/api/v1/enquiries/export/all', mmToken)).status, 403);
    });
  } finally {
    server.close();
    User.find = orig.UserFind;
    User.findById = orig.UserFindById;
    User.findOne = orig.UserFindOne;
    Enquiry.find = orig.EnqFind;
    FollowUpTask.find = orig.TaskFind;
    EnquiryActivity.find = orig.ActFind;
    invalidateUserDirectoryCache();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
};

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
