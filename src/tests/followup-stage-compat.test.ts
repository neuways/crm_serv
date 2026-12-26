import assert from 'node:assert/strict';
import mongoose, { Types } from 'mongoose';
import {
  enquiryService,
  resolveWorkflowStageFilter,
  resolveAuthoritativeJourneyStageForDoc,
} from '../services/enquiry.service.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { User } from '../models/user.model.js';

const ALL_STAGE_FORMATS = [
  'FOLLOW_UP',
  '01. Follow-up',
  'Follow-up',
  '01. FOLLOW-UP',
  'FOLLOW-UP',
] as const;

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS: ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  FAIL: ${name}`);
    console.error('   ', err?.message || err);
  }
}

const makeQuery = (val: any) => {
  const q: any = {
    select() { return q; },
    sort() { return q; },
    skip() { return q; },
    limit() { return q; },
    populate() { return q; },
    lean() { return Promise.resolve(val); },
    exec() { return Promise.resolve(val); },
    then(resolve: any, reject: any) { return Promise.resolve(val).then(resolve, reject); },
    catch(reject: any) { return Promise.resolve(val).catch(reject); },
  };
  return q;
};

function matchesStageFilter(docStage: any, cond: any): boolean {
  if (typeof cond === 'string') return docStage === cond;
  if (cond && typeof cond === 'object' && Array.isArray(cond.$in)) {
    return cond.$in.includes(docStage);
  }
  return false;
}

function collectInArraysForField(obj: any, fieldName: string, out: string[][]) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    if (obj.length === 2 && obj[0] === `$${fieldName}` && Array.isArray(obj[1])) {
      out.push(obj[1]);
    }
    for (const item of obj) collectInArraysForField(item, fieldName, out);
    return;
  }
  if (obj.$in && Array.isArray(obj.$in) && obj.$in.length > 0 && typeof obj.$in[0] === 'string') {
    // caller checks specific field key
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === fieldName && v && typeof v === 'object' && Array.isArray((v as any).$in)) {
      out.push((v as any).$in);
    } else if (k === '$in' && Array.isArray(v) && v.length === 2 && v[0] === `$${fieldName}` && Array.isArray(v[1])) {
      out.push(v[1]);
    } else {
      collectInArraysForField(v, fieldName, out);
    }
  }
}

async function run() {
  console.log('\n=== Follow-up Stage Backward Compatibility Tests ===\n');

  const agentId = new Types.ObjectId('681000000000000000000001');
  const adminId = new Types.ObjectId('681000000000000000000002');
  const now = new Date();
  const futureDate = new Date(now.getTime() + 48 * 3600 * 1000).toISOString().split('T')[0];

  const fixtures = [
    ...ALL_STAGE_FORMATS.map((stage, i) => ({
      _id: new Types.ObjectId(),
      enquiryId: `ENQ-FU-${i + 1}`,
      name: `Lead ${i + 1}`,
      mobile: `980000000${i}`,
      normalizedMobile: `980000000${i}`,
      currentStage: stage,
      status: 'ACTIVE',
      isActive: true,
      isDoNotContact: false,
      assignedTo: agentId,
      dealDone: { isConfirmed: false },
      rejection: null,
      createdAt: now,
      updatedAt: now,
      lastFollowUpAt: now,
      nextFollowUpDate: futureDate,
      nextFollowUpTime: '10:30',
    })),
    {
      _id: new Types.ObjectId(),
      enquiryId: 'ENQ-MTG-1',
      name: 'Meeting Lead',
      mobile: '9800000098',
      normalizedMobile: '9800000098',
      currentStage: 'MEETING_PLAN',
      status: 'ACTIVE',
      isActive: true,
      isDoNotContact: false,
      assignedTo: agentId,
      dealDone: { isConfirmed: false },
      rejection: null,
      createdAt: now,
      updatedAt: now,
      lastFollowUpAt: now,
    },
    {
      _id: new Types.ObjectId(),
      enquiryId: 'ENQ-DEAL-1',
      name: 'Deal Lead',
      mobile: '9800000099',
      normalizedMobile: '9800000099',
      currentStage: 'DEAL_DONE',
      status: 'ACTIVE',
      isActive: true,
      isDoNotContact: false,
      assignedTo: agentId,
      dealDone: { isConfirmed: true },
      rejection: null,
      createdAt: now,
      updatedAt: now,
      lastFollowUpAt: now,
    },
  ];

  await test('01. resolveWorkflowStageFilter supports all 5 formats plus mixed case & whitespace', () => {
    const inputs = [
      ...ALL_STAGE_FORMATS,
      '01.  follow-up',
      'follow-up',
      '  01. Follow-Up  ',
    ];
    for (const raw of inputs) {
      const resolved = resolveWorkflowStageFilter(raw);
      assert.ok(resolved, `Expected non-null resolution for "${raw}"`);
      assert.equal(resolved.canonical, 'FOLLOW_UP', `Canonical mismatch for "${raw}"`);
      for (const alias of ALL_STAGE_FORMATS) {
        assert.equal(resolved.aliases.includes(alias), true, `Missing alias "${alias}" for "${raw}"`);
      }
    }
    assert.equal(resolveWorkflowStageFilter('ALL'), null);
    assert.equal(resolveWorkflowStageFilter(''), null);
  });

  await test('02. resolveAuthoritativeJourneyStageForDoc resolves all 5 formats and preserves higher stage precedence', () => {
    for (const stage of ALL_STAGE_FORMATS) {
      assert.equal(
        resolveAuthoritativeJourneyStageForDoc({ currentStage: stage }),
        'FOLLOW_UP',
        `Failed for "${stage}"`
      );
    }
    assert.equal(
      resolveAuthoritativeJourneyStageForDoc({ currentStage: '01. Follow-up', meetingPlan: { status: 'SCHEDULED', meetingDate: futureDate } }),
      'MEETING_SCHEDULED'
    );
    assert.equal(
      resolveAuthoritativeJourneyStageForDoc({ currentStage: 'Follow-up', dealDone: { isConfirmed: true } }),
      'DEAL_DONE'
    );
  });

  await test('03. normalizeWorkloadWorkflowStage & formatWorkloadWorkflowStageLabel handle all 5 formats and keep "Follow-up" display label', () => {
    for (const stage of ALL_STAGE_FORMATS) {
      assert.equal((enquiryService as any).normalizeWorkloadWorkflowStage(stage), 'FOLLOW_UP', `normalize failed for "${stage}"`);
      assert.equal((enquiryService as any).formatWorkloadWorkflowStageLabel(stage), 'Follow-up', `label failed for "${stage}"`);
    }
    assert.equal((enquiryService as any).normalizeWorkloadWorkflowStage('  01.  follow-up '), 'FOLLOW_UP');
  });

  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origDbDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
  const origEnqFind = Enquiry.find;
  const origEnqCount = Enquiry.countDocuments;
  const origEnqAgg = Enquiry.aggregate;
  const origTaskFind = FollowUpTask.find;
  const origTaskCount = FollowUpTask.countDocuments;
  const origTaskAgg = FollowUpTask.aggregate;
  const origUserFind = User.find;
  const origUserFindById = User.findById;

  Object.defineProperty(mongoose.connection, 'readyState', { get: () => 1, configurable: true });
  Object.defineProperty(mongoose.connection, 'db', { get: () => ({ mock: true }), configurable: true });

  try {
    await test('04. ensureInitialTasksForActiveEnquiries queries all 5 follow-up aliases', async () => {
      const capturedFilters: any[] = [];
      Enquiry.find = ((filter: any) => {
        capturedFilters.push(filter);
        return makeQuery([]);
      }) as any;
      FollowUpTask.find = (() => makeQuery([])) as any;
      await enquiryService.ensureInitialTasksForActiveEnquiries();
      assert.ok(capturedFilters.length > 0, 'Expected Enquiry.find to be called');
      const stageOr = capturedFilters[0].$or;
      assert.ok(Array.isArray(stageOr));
      const inLists: string[][] = [];
      collectInArraysForField(stageOr, 'currentStage', inLists);
      assert.equal(inLists.length, 1, 'Expected single $in clause for currentStage');
      for (const alias of ALL_STAGE_FORMATS) {
        assert.equal(inLists[0].includes(alias), true, `ensureInitialTasks missing alias "${alias}"`);
      }
    });

    await test('05. getDashboardSummary aggregation & fallback countDocuments include all 5 aliases and match 5/5 fixtures', async () => {
      const capturedPipelines: any[] = [];
      const capturedCounts: any[] = [];
      User.find = (() => makeQuery([{ _id: agentId, name: 'Agent 1', role: 'SALES', isActive: true }])) as any;
      User.findById = ((id: any) => makeQuery(String(id) === adminId.toString() ? { _id: adminId, name: 'Admin', role: 'ADMIN', isActive: true } : { _id: agentId, name: 'Agent 1', role: 'SALES', isActive: true })) as any;
      FollowUpTask.find = (() => makeQuery([])) as any;
      FollowUpTask.countDocuments = (() => makeQuery(0)) as any;
      FollowUpTask.aggregate = (() => Promise.resolve([])) as any;

      Enquiry.aggregate = ((pipeline: any[]) => {
        capturedPipelines.push(pipeline);
        // Simulate MongoDB stage1Count matching
        const inLists: string[][] = [];
        collectInArraysForField(pipeline, 'currentStage', inLists);
        const fuList = inLists.find((arr) => arr.includes('FOLLOW_UP'));
        const count = fuList ? fixtures.filter((f) => f.status === 'ACTIVE' && !f.dealDone.isConfirmed && fuList.includes(f.currentStage)).length : 0;
        return Promise.resolve([{
          totalActive: 6,
          stage1Count: count,
          stage2Count: 1,
          stage3Count: 0,
          stage4Count: 1,
          rejectedCount: 0,
          unassignedCount: 0,
          dncCount: 0,
          totalLeads: fixtures.length,
        }]);
      }) as any;

      Enquiry.find = ((filter: any) => makeQuery(fixtures)) as any;
      Enquiry.countDocuments = ((filter: any) => {
        capturedCounts.push(filter);
        if (filter?.currentStage) {
          return makeQuery(fixtures.filter((f) => matchesStageFilter(f.currentStage, filter.currentStage)).length);
        }
        return makeQuery(fixtures.length);
      }) as any;

      await enquiryService.getDashboardSummary({
        id: adminId.toString(),
        name: 'Admin',
        email: 'admin@test.local',
        role: 'ADMIN',
      } as any, { period: 'all' } as any);

      const countInLists: string[][] = [];
      for (const f of capturedCounts) collectInArraysForField(f, 'currentStage', countInLists);
      const fuCountLists = countInLists.filter((arr) => arr.includes('FOLLOW_UP'));
      assert.ok(fuCountLists.length >= 1, 'Expected FOLLOW_UP $in list in dashboard countDocuments');
      for (const arr of fuCountLists) {
        for (const alias of ALL_STAGE_FORMATS) {
          assert.equal(arr.includes(alias), true, `Dashboard countDocuments missing alias "${alias}"`);
        }
      }
      // Verify 5/5 fixtures match with zero duplicates
      const matched = fixtures.filter((f) => fuCountLists[0].includes(f.currentStage));
      assert.equal(matched.length, 5, 'Expected exactly 5 matching follow-up fixtures in dashboard');
    });

    await test('06. getTeamPerformance aggregation includes all 5 aliases for followUpCount', async () => {
      const capturedPipelines: any[] = [];
      const capturedCounts: any[] = [];
      User.find = (() => makeQuery([{ _id: agentId, name: 'Agent 1', role: 'SALES', isActive: true, email: 'a1@test.local' }])) as any;
      FollowUpTask.find = (() => makeQuery([])) as any;
      FollowUpTask.aggregate = (() => Promise.resolve([])) as any;
      Enquiry.find = (() => makeQuery(fixtures)) as any;
      Enquiry.countDocuments = ((filter: any) => {
        capturedCounts.push(filter);
        return makeQuery(fixtures.filter((f) => !filter?.currentStage || matchesStageFilter(f.currentStage, filter.currentStage)).length);
      }) as any;
      Enquiry.aggregate = ((pipeline: any[]) => {
        capturedPipelines.push(pipeline);
        return Promise.resolve([]);
      }) as any;

      await enquiryService.getTeamPerformance({
        id: adminId.toString(),
        name: 'Admin',
        email: 'admin@test.local',
        role: 'ADMIN',
      } as any, { period: 'all' } as any);

      const aggInLists: string[][] = [];
      for (const p of capturedPipelines) collectInArraysForField(p, 'currentStage', aggInLists);
      const fuAggLists = aggInLists.filter((arr) => arr.includes('FOLLOW_UP'));
      assert.ok(fuAggLists.length >= 1, 'Expected FOLLOW_UP $in list in getTeamPerformance aggregation');
      for (const arr of fuAggLists) {
        for (const alias of ALL_STAGE_FORMATS) {
          assert.equal(arr.includes(alias), true, `Team performance agg missing alias "${alias}"`);
        }
      }
      const fuCountFilters = capturedCounts.filter((f) => f?.currentStage && Array.isArray(f.currentStage.$in) && f.currentStage.$in.includes('FOLLOW_UP'));
      for (const f of fuCountFilters) {
        for (const alias of ALL_STAGE_FORMATS) {
          assert.equal(f.currentStage.$in.includes(alias), true, `Team performance fallback count missing alias "${alias}"`);
        }
      }
    });

    await test('07. listEnquiries stage filter matches all 5 fixture formats identically with zero duplicates', async () => {
      User.find = (() => makeQuery([{ _id: agentId, name: 'Agent 1', role: 'SALES', isActive: true }])) as any;
      FollowUpTask.find = (() => makeQuery([])) as any;

      for (const requestedStage of ALL_STAGE_FORMATS) {
        const matchMockDocs = (filter: any) =>
          fixtures.filter((f) => {
            if (filter?.['dealDone.isConfirmed']?.$ne === true && f.dealDone?.isConfirmed === true) {
              return false;
            }
            if (filter?.currentStage?.$nin && filter.currentStage.$nin.includes(f.currentStage)) {
              return false;
            }
            if (Array.isArray(filter?.$and)) {
              for (const clause of filter.$and) {
                if (clause?._id?.$in) {
                  const idSet = new Set(clause._id.$in.map((id: any) => String(id)));
                  if (!idSet.has(String(f._id))) return false;
                }
              }
            }
            return true;
          });

        Enquiry.find = ((filter: any) => makeQuery(matchMockDocs(filter))) as any;
        Enquiry.countDocuments = ((filter: any) => makeQuery(matchMockDocs(filter).length)) as any;

        const res = await enquiryService.listEnquiries(
          { currentStage: requestedStage, page: 1, limit: 25 } as any,
          { id: adminId.toString(), name: 'Admin', email: 'admin@test.local', role: 'ADMIN' } as any
        );
        assert.equal(res.pagination.total, 5, `Expected 5 matching rows for filter "${requestedStage}", got ${res.pagination.total}`);
        assert.equal(res.enquiries.length, 5);
        assert.equal(new Set(res.enquiries.map((d: any) => d.enquiryId)).size, 5, 'Duplicate enquiryIds detected');
      }

      // Also verify newLeadsOnly branch uses all 5 aliases in currentStage.$in
      let newLeadsStageIn: string[] | null = null;
      Enquiry.find = ((filter: any) => {
        const lists: string[][] = [];
        collectInArraysForField(filter, 'currentStage', lists);
        if (lists.length > 0) newLeadsStageIn = lists[0];
        return makeQuery([]);
      }) as any;
      Enquiry.countDocuments = (() => makeQuery(0)) as any;
      await enquiryService.listEnquiries(
        { newLeadsOnly: true, currentStage: '01. Follow-up', page: 1, limit: 25 } as any,
        { id: adminId.toString(), name: 'Admin', email: 'admin@test.local', role: 'ADMIN' } as any
      );
      assert.ok(newLeadsStageIn, 'Expected currentStage $in in newLeadsOnly query');
      for (const alias of ALL_STAGE_FORMATS) {
        assert.equal((newLeadsStageIn as string[]).includes(alias), true, `newLeadsOnly missing alias "${alias}"`);
      }
    });

    await test('08. collectWorkloadRecordsForAgents FOLLOW_UP_STAGE drill-down returns all 5 formats with zero duplicates', async () => {
      Enquiry.find = ((filter: any) => {
        const matched = fixtures.filter(
          (f) => f.status === 'ACTIVE' && matchesStageFilter(f.currentStage, filter.currentStage)
        );
        return makeQuery(matched);
      }) as any;
      FollowUpTask.find = (() => makeQuery([])) as any;

      const res = await (enquiryService as any).collectWorkloadRecordsForAgents(
        [{ id: agentId.toString(), name: 'Agent 1', isActive: true }],
        { category: 'FOLLOW_UP_STAGE', page: 1, limit: 25 }
      );
      assert.equal(res.success, true, `Expected success from collectWorkloadRecordsForAgents, got ${res.message}`);
      const records = res.data?.items || [];
      assert.equal(records.length, 5, `Expected 5 drill-down records, got ${records.length}`);
      assert.equal(new Set(records.map((r: any) => r.enquiryId)).size, 5, 'Duplicate drill-down records detected');
      for (const rec of records) {
        assert.equal(rec.currentStageLabel, 'Follow-up');
      }
    });
  } finally {
    if (origReadyState) {
      Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
    }
    if (origDbDesc) {
      Object.defineProperty(mongoose.connection, 'db', origDbDesc);
    } else {
      delete (mongoose.connection as any).db;
    }
    Enquiry.find = origEnqFind;
    Enquiry.countDocuments = origEnqCount;
    Enquiry.aggregate = origEnqAgg;
    FollowUpTask.find = origTaskFind;
    FollowUpTask.countDocuments = origTaskCount;
    FollowUpTask.aggregate = origTaskAgg;
    User.find = origUserFind;
    User.findById = origUserFindById;
  }

  console.log(`\nFollow-up Stage Compat Tests: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
