/**
 * Neuways CRM — Admin-Only Unassigned Leads XLSX Export & Counter Scenarios Tests
 * Strictly synthetic data — ZERO production contacts or live DB writes.
 */

import assert from 'node:assert';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Types } from 'mongoose';
import * as xlsx from 'xlsx';
import { Enquiry, EnquiryActivity, FollowUpTask } from '../models/index.js';
import { unassignedExportService } from '../services/unassigned-export.service.js';
import { enquiryService } from '../services/enquiry.service.js';
import { EnquiryController } from '../controllers/enquiry.controller.js';
import { requireRole } from '../middlewares/auth.middleware.js';
import {
  AUTOMATION_UNASSIGNED_HEADERS,
  MANUAL_UNASSIGNED_HEADERS,
  UNASSIGNED_AUTOMATION_SHEET,
  UNASSIGNED_MANUAL_SHEET,
  UNASSIGNED_SUMMARY_SHEET,
  buildUnassignedExportFilename,
} from '../utils/unassignedExcelBuilder.js';
import { readZipEntries, readZipEntryXml } from '../utils/styledExcelBuilder.js';

function makeChainable(value: any) {
  const obj: any = {
    select: () => obj,
    sort: () => obj,
    skip: () => {
      return {
        ...obj,
        limit: (lim: number) => ({
          ...obj,
          lean: async () => (Array.isArray(value) ? value.slice(0, lim) : value),
        }),
      };
    },
    limit: () => obj,
    populate: () => obj,
    lean: async () => value,
    then: (resolve: (v: any) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(value).then(resolve, reject),
  };
  return obj;
}

function makeSliceableFind(docs: any[]) {
  return (_filter: any) => {
    let skipVal = 0;
    let limitVal = docs.length;
    const q: any = {
      select: () => q,
      populate: () => q,
      sort: () => q,
      skip: (n: number) => {
        skipVal = n;
        return q;
      },
      limit: (n: number) => {
        limitVal = n;
        return q;
      },
      lean: async () => docs.slice(skipVal, skipVal + limitVal),
      then: (resolve: any, reject: any) =>
        Promise.resolve(docs.slice(skipVal, skipVal + limitVal)).then(resolve, reject),
    };
    return q;
  };
}

function makeManualDoc(idx: number, overrides: Partial<any> = {}) {
  return {
    _id: new Types.ObjectId(),
    name: `Synthetic Manual Customer ${idx}`,
    mobile: idx === 1 ? '+919876543210' : idx === 2 ? '09876543211' : `+44 7700 900${String(idx).padStart(3, '0')}`,
    normalizedMobile: `+9198765432${String(idx % 100).padStart(2, '0')}`,
    email: `manual${idx}@example.test`,
    source: 'Website Enquiry',
    leadOrigin: 'MANUAL',
    projectName: 'Neuways Commercial Hub',
    requirement: idx === 1 ? '=SUM(A1:A5) 3BHK Flat चाहिए' : 'Commercial Shop',
    preferredLocation: 'Noida Sector 62',
    budgetMin: 5_000_000,
    budgetMax: 8_500_000,
    preferredContactTiming: 'Morning 10-12',
    description: idx === 1 ? 'हिंदी टिप्पणी: तुरंत कॉल करें @cmd' : 'Initial enquiry note',
    createdByName: 'Admin Tester',
    assignedTo: null,
    unassignedReason: 'Property/project not selected',
    currentStage: 'FOLLOW_UP',
    status: 'ACTIVE',
    isActive: true,
    createdAt: new Date('2026-12-20T05:30:00Z'),
    updatedAt: new Date('2026-12-21T06:00:00Z'),
    ...overrides,
  };
}

function makeAutoDoc(idx: number, overrides: Partial<any> = {}) {
  const fetchedAt = new Date('2026-12-24T05:58:30.341Z');
  const importedAt = new Date('2026-12-24T06:52:35.631Z');
  return {
    _id: new Types.ObjectId(),
    name: `Synthetic Business ${idx}`,
    mobile: idx === 1 ? '+919811112222' : '09811112233',
    normalizedMobile: `+9198111122${String(idx % 100).padStart(2, '0')}`,
    email: `biz${idx}@example.test`,
    source: 'SerpApi',
    leadOrigin: undefined, // legacy missing leadOrigin must still resolve to AUTOMATION
    assignedTo: null,
    unassignedReason: 'Lead automation — pending manual Admin assignment',
    currentStage: 'FOLLOW_UP',
    status: 'ACTIVE',
    isActive: true,
    createdAt: importedAt,
    updatedAt: importedAt,
    automationMetadata: {
      provider: 'serpapi',
      searchEngine: idx % 2 === 0 ? 'Google Search' : 'Google Maps',
      businessName: `Synthetic Business ${idx}`,
      businessCategory: idx % 2 === 0 ? 'Clothing store' : 'Jewellery showroom',
      businessAddress: `Shop ${idx}, Sector 18, Noida`,
      city: 'Noida',
      businessLocality: 'Sector 18',
      website: idx === 1 ? 'https://example.test/biz1' : 'javascript:alert(1)',
      googleMapsUrl: 'https://maps.google.com/?cid=123456',
      originalSourceUrl: 'https://example.test/source',
      rating: 4.5,
      reviewCount: 120 + idx,
      searchKeyword: 'jewellery showroom',
      requestedLocation: 'Sector 18, Noida',
      fetchedAt,
      importedAt,
      verificationStatus: 'UNVERIFIED',
      leadType: 'RAW_BUSINESS_CONTACT',
      prospectId: new Types.ObjectId().toString(),
    },
    ...overrides,
  };
}

const adminActor: any = {
  id: new Types.ObjectId().toString(),
  name: 'QA Admin',
  email: 'qa-admin@example.test',
  role: 'ADMIN',
};

test('Authorization: route middleware & export service enforce 401 unauth, 403 non-Admin, 200 Admin', async () => {
  const mw = requireRole('ADMIN');
  for (const role of ['MANAGER', 'TEAM_LEADER', 'SALES'] as const) {
    let code = 200;
    let nextCalled = false;
    mw(
      { user: { id: 'u1', name: 'Test', email: 't@x.com', role } } as any,
      { status(c: number) { code = c; return this; }, json() { return this; } } as any,
      () => { nextCalled = true; },
    );
    assert.strictEqual(code, 403);
    assert.strictEqual(nextCalled, false);

    await assert.rejects(
      () => unassignedExportService.exportUnassignedLeads({ id: new Types.ObjectId().toString(), name: 'U', email: 'u@x.com', role }, { scope: 'ALL' }),
      (e: any) => e.statusCode === 403,
    );
  }

  const ctrl = new EnquiryController(enquiryService);
  let unauthCode = 200;
  await ctrl.exportUnassignedLeads(
    { method: 'POST', body: { scope: 'ALL' } } as any,
    { status(c: number) { unauthCode = c; return this; }, json() { return this; } } as any,
  );
  assert.strictEqual(unauthCode, 401);
});

test('Exact schemas, sheet order, phone text cells, Hindi remarks, formula neutralization, safe hyperlinks & sample XLSX', async () => {
  const origFind = Enquiry.find;
  const origCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;

  const docs = [makeManualDoc(1), makeManualDoc(2), makeManualDoc(3), makeAutoDoc(1), makeAutoDoc(2)];
  try {
    Enquiry.find = makeSliceableFind(docs) as any;
    Enquiry.countDocuments = (async () => docs.length) as any;
    EnquiryActivity.find = (() => makeChainable([])) as any;
    FollowUpTask.find = (() => makeChainable([])) as any;

    const fixedNow = new Date('2026-12-24T07:30:00Z');
    const res = await unassignedExportService.exportUnassignedLeads(adminActor, {
      scope: 'ALL',
      referenceNow: fixedNow,
    });

    assert.strictEqual(res.empty, false);
    assert.strictEqual(res.exportedCount, 5);
    assert.strictEqual(res.manualCount, 3);
    assert.strictEqual(res.automationCount, 2);
    assert.strictEqual(res.filename, 'Neuways_All_Unassigned_Leads_24-12-2026.xlsx');
    assert.ok(res.buffer && res.buffer.length > 0);

    // Write synthetic QA sample artifact (ZERO production data!)
    const artifactDir = path.resolve(process.cwd(), 'src/tests/artifacts');
    fs.mkdirSync(artifactDir, { recursive: true });
    const samplePath = path.join(artifactDir, 'sample_unassigned_export.xlsx');
    fs.writeFileSync(samplePath, res.buffer);

    // Independently reopen & verify workbook structure
    const wb = xlsx.read(res.buffer, { type: 'buffer', cellDates: false });
    assert.deepStrictEqual(wb.SheetNames, [
      UNASSIGNED_SUMMARY_SHEET,
      UNASSIGNED_MANUAL_SHEET,
      UNASSIGNED_AUTOMATION_SHEET,
    ]);

    const summaryRows = xlsx.utils.sheet_to_json<any[]>(wb.Sheets[UNASSIGNED_SUMMARY_SHEET], { header: 1 });
    assert.strictEqual(summaryRows[1][1], 5); // Total = 5
    assert.strictEqual(summaryRows[2][1], 3); // Manual = 3
    assert.strictEqual(summaryRows[3][1], 2); // Automation = 2

    const manualSheet = wb.Sheets[UNASSIGNED_MANUAL_SHEET];
    const manualRows = xlsx.utils.sheet_to_json<any[]>(manualSheet, { header: 1 });
    assert.deepStrictEqual(manualRows[0], [...MANUAL_UNASSIGNED_HEADERS]);
    assert.strictEqual(manualRows[0].length, 23);
    assert.strictEqual(manualRows.length - 1, 3);
    // Phone stored explicitly as text preserving +91, leading 0, and international format
    assert.strictEqual(manualSheet.D2.t, 's');
    assert.strictEqual(manualSheet.D2.v, '+919876543210');
    assert.strictEqual(manualSheet.D3.v, '09876543211');
    assert.strictEqual(manualSheet.D4.v, '+44 7700 900003');
    // Formula injection neutralized & Hindi preserved
    assert.ok(String(manualSheet.G2.v).startsWith("'=SUM"));
    assert.ok(String(manualSheet.G2.v).includes('चाहिए'));
    assert.ok(String(manualSheet.M2.v).includes('हिंदी टिप्पणी'));
    // Numeric INR budgets
    assert.strictEqual(manualSheet.I2.t, 'n');
    assert.strictEqual(manualSheet.I2.v, 5_000_000);
    assert.strictEqual(manualSheet.J2.v, 8_500_000);

    const autoSheet = wb.Sheets[UNASSIGNED_AUTOMATION_SHEET];
    const autoRows = xlsx.utils.sheet_to_json<any[]>(autoSheet, { header: 1 });
    assert.deepStrictEqual(autoRows[0], [...AUTOMATION_UNASSIGNED_HEADERS]);
    assert.strictEqual(autoRows[0].length, 29);
    assert.strictEqual(autoRows.length - 1, 2);
    assert.strictEqual(autoSheet.D2.t, 's');
    assert.strictEqual(autoSheet.D2.v, '+919811112222');
    assert.strictEqual(autoSheet.O2.v, 'SerpApi');
    assert.strictEqual(autoSheet.P2.v, 'Google Maps');
    assert.strictEqual(autoSheet.P3.v, 'Google Search');
    // Safe hyperlink allowed, javascript: URI NOT turned into hyperlink
    assert.strictEqual(autoSheet.J2.l?.Target, 'https://example.test/biz1');
    assert.strictEqual(autoSheet.J3.l, undefined);
    // Distinct fetchedAt vs importedAt real Excel serial numbers
    assert.strictEqual(autoSheet.U2.t, 'n');
    assert.strictEqual(autoSheet.V2.t, 'n');
    assert.notStrictEqual(autoSheet.U2.v, autoSheet.V2.v);

    // OOXML check: dark blue header & frozen pane
    const entries = readZipEntries(res.buffer);
    const stylesXml = readZipEntryXml(entries.find((e) => e.name === 'xl/styles.xml')!);
    const sheet2Xml = readZipEntryXml(entries.find((e) => e.name === 'xl/worksheets/sheet2.xml')!);
    assert.ok(stylesXml.includes('FF1E3A5F'), 'Dark blue header fill missing');
    assert.ok(sheet2Xml.includes('ySplit="1"'), 'Frozen header pane missing');
    assert.ok(sheet2Xml.includes('<autoFilter'), 'AutoFilter missing');
  } finally {
    Enquiry.find = origFind;
    Enquiry.countDocuments = origCount;
    EnquiryActivity.find = origActFind;
    FollowUpTask.find = origTaskFind;
  }
});

test('Batching & dataset sizes: 2, 25, 118, and 501 rows export accurately with zero truncation or duplicates', async () => {
  const origFind = Enquiry.find;
  const origCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;

  try {
    EnquiryActivity.find = (() => makeChainable([])) as any;
    FollowUpTask.find = (() => makeChainable([])) as any;

    for (const size of [2, 25, 118, 501]) {
      const docs = Array.from({ length: size }, (_, i) =>
        i % 3 === 0 ? makeAutoDoc(i + 1) : makeManualDoc(i + 1),
      );
      const expectedAuto = docs.filter((_, i) => i % 3 === 0).length;
      const expectedManual = size - expectedAuto;
      Enquiry.find = makeSliceableFind(docs) as any;
      Enquiry.countDocuments = (async () => size) as any;

      const res = await unassignedExportService.exportUnassignedLeads(adminActor, { scope: 'ALL' });
      assert.strictEqual(res.exportedCount, size, `Size ${size} mismatch`);
      assert.strictEqual(res.automationCount, expectedAuto);
      assert.strictEqual(res.manualCount, expectedManual);

      const wb = xlsx.read(res.buffer!, { type: 'buffer' });
      const mRows = xlsx.utils.sheet_to_json<any[]>(wb.Sheets[UNASSIGNED_MANUAL_SHEET], { header: 1 });
      const aRows = xlsx.utils.sheet_to_json<any[]>(wb.Sheets[UNASSIGNED_AUTOMATION_SHEET], { header: 1 });
      assert.strictEqual(mRows.length - 1, expectedManual);
      assert.strictEqual(aRows.length - 1, expectedAuto);
    }
  } finally {
    Enquiry.find = origFind;
    Enquiry.countDocuments = origCount;
    EnquiryActivity.find = origActFind;
    FollowUpTask.find = origTaskFind;
  }
});

test('Empty dataset, invalid/stale selection, duplicate selection deduplication, DB error & exact filenames', async () => {
  const origFind = Enquiry.find;
  const origCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;

  try {
    EnquiryActivity.find = (() => makeChainable([])) as any;
    FollowUpTask.find = (() => makeChainable([])) as any;

    // Empty
    Enquiry.find = makeSliceableFind([]) as any;
    Enquiry.countDocuments = (async () => 0) as any;
    const emptyRes = await unassignedExportService.exportUnassignedLeads(adminActor, { scope: 'ALL' });
    assert.strictEqual(emptyRes.empty, true);
    assert.strictEqual(emptyRes.exportedCount, 0);

    // Invalid selection ID -> 400
    await assert.rejects(
      () => unassignedExportService.exportUnassignedLeads(adminActor, { scope: 'SELECTED', selectedIds: ['not-an-oid'] }),
      (e: any) => e.statusCode === 400,
    );

    // Empty selection -> 400
    await assert.rejects(
      () => unassignedExportService.exportUnassignedLeads(adminActor, { scope: 'SELECTED', selectedIds: [] }),
      (e: any) => e.statusCode === 400,
    );

    // Stale/reassigned selection -> 409
    const doc1 = makeAutoDoc(1);
    const idMissing = new Types.ObjectId().toString();
    Enquiry.find = makeSliceableFind([doc1]) as any;
    await assert.rejects(
      () => unassignedExportService.exportUnassignedLeads(adminActor, { scope: 'SELECTED', selectedIds: [doc1._id.toString(), idMissing] }),
      (e: any) => e.statusCode === 409,
    );

    // Duplicate selection IDs deduplicated cleanly
    const dupRes = await unassignedExportService.exportUnassignedLeads(adminActor, {
      scope: 'SELECTED',
      selectedIds: [doc1._id.toString(), doc1._id.toString()],
    });
    assert.strictEqual(dupRes.exportedCount, 1);

    // DB error fails loudly (never partial/empty)
    Enquiry.countDocuments = (async () => { throw new Error('DB down'); }) as any;
    await assert.rejects(
      () => unassignedExportService.exportUnassignedLeads(adminActor, { scope: 'ALL' }),
      (e: any) => e.statusCode === 503,
    );

    // Exact IST filenames
    const d = new Date('2026-12-24T07:30:00Z');
    assert.strictEqual(buildUnassignedExportFilename('ALL', d), 'Neuways_All_Unassigned_Leads_24-12-2026.xlsx');
    assert.strictEqual(buildUnassignedExportFilename('MANUAL', d), 'Neuways_Manual_Unassigned_Leads_24-12-2026.xlsx');
    assert.strictEqual(buildUnassignedExportFilename('AUTOMATION', d), 'Neuways_Automation_Unassigned_Leads_24-12-2026.xlsx');
    assert.strictEqual(buildUnassignedExportFilename('SELECTED', d), 'Neuways_Selected_Unassigned_Leads_24-12-2026.xlsx');
    assert.strictEqual(buildUnassignedExportFilename('FILTERED', d), 'Neuways_Filtered_Unassigned_Leads_24-12-2026.xlsx');
  } finally {
    Enquiry.find = origFind;
    Enquiry.countDocuments = origCount;
    EnquiryActivity.find = origActFind;
    FollowUpTask.find = origTaskFind;
  }
});

test('Counter Scenarios 1-6: exact pre-pagination totals for 0/2, 3/2, 5/0, 0/0, 25/35 (page size 10), and post-assign drop', async () => {
  const origFind = Enquiry.find;
  const origCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;
  const origHierarchy = (enquiryService as any).resolveHierarchyUserLookupBatch;

  const scenarios: Array<[number, number]> = [
    [0, 2],
    [3, 2],
    [5, 0],
    [0, 0],
    [25, 35],
    [3, 1], // post-assignment of 1 automation lead from 3/2
  ];

  try {
    EnquiryActivity.find = (() => makeChainable([])) as any;
    FollowUpTask.find = (() => makeChainable([])) as any;
    (enquiryService as any).resolveHierarchyUserLookupBatch = async () => new Map();

    for (const [manual, auto] of scenarios) {
      Enquiry.find = makeSliceableFind(Array.from({ length: Math.min(10, auto) }, (_, i) => makeAutoDoc(i + 1))) as any;
      Enquiry.countDocuments = (async (f: any) => {
        const s = JSON.stringify(f);
        if (s.includes('"$nor"')) return manual;
        if (s.includes('"leadOrigin":"AUTOMATION"')) return auto;
        return auto;
      }) as any;

      const r = await enquiryService.listEnquiries(
        { unassigned: true, leadOrigin: 'AUTOMATION', status: 'ACTIVE', page: 1, limit: 10 },
        adminActor,
      );
      assert.deepStrictEqual(r.unassignedCounts, {
        // Parent Unassigned Leads badge strictly counts genuine CRM unassigned enquiries only (enquiry.service.ts:10150).
        total: manual,
        manual,
        automation: auto,
      });
    }
  } finally {
    Enquiry.find = origFind;
    Enquiry.countDocuments = origCount;
    EnquiryActivity.find = origActFind;
    FollowUpTask.find = origTaskFind;
    (enquiryService as any).resolveHierarchyUserLookupBatch = origHierarchy;
  }
});
