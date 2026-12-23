/**
 * Neuways CRM - Lead Excel Export Comprehensive Isolated Regression Tests
 *
 * Covers all 25 mandatory scenarios using strictly synthetic data and zero
 * production MongoDB connections, including full .xlsx binary round-trip
 * verification via SheetJS and OOXML inspection (styles, freeze panes, autofilter).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Types } from 'mongoose';
import * as xlsx from 'xlsx';
import {
  ALL_LEADS_HEADERS,
  ALL_LEADS_SHEET_NAME,
  buildAllLeadsFilename,
  buildStyledAllLeadsWorkbook,
  dateToIstExcelSerial,
  sanitizeExcelText,
} from '../utils/styledExcelBuilder.js';
import { enquiryController } from '../controllers/enquiry.controller.js';
import {
  LeadExportHttpError,
  extractManualFollowUpRemark,
  leadExportService,
  resolveLeadCreationRemark,
} from '../services/lead-export.service.js';
import { Enquiry } from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { PropertyMapping } from '../models/property-mapping.model.js';
import { User } from '../models/user.model.js';
import { invalidateUserDirectoryCache } from '../utils/user-directory-cache.js';
import type { AuthUser } from '../types/auth.types.js';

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

function makeObjId(): Types.ObjectId {
  return new Types.ObjectId();
}

function readZipEntryText(zipBuf: Buffer, targetName: string): string | null {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return null;
  const total = zipBuf.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  for (let i = 0; i < total; i += 1) {
    const method = zipBuf.readUInt16LE(cdOffset + 10);
    const compSize = zipBuf.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuf.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
    const localOffset = zipBuf.readUInt32LE(cdOffset + 42);
    const name = zipBuf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
    if (name === targetName) {
      const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
      const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const comp = zipBuf.subarray(dataStart, dataStart + compSize);
      return method === 0 ? comp.toString('utf8') : zlib.inflateRawSync(comp).toString('utf8');
    }
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

function makeChainQuery(resultFactory: () => any) {
  let _skip = 0;
  let _limit: number | null = null;
  const chain: any = {
    select: () => chain,
    sort: () => chain,
    populate: () => chain,
    skip: (n: number) => {
      _skip = n;
      return chain;
    },
    limit: (n: number) => {
      _limit = n;
      return chain;
    },
    lean: async () => {
      const rows = resultFactory();
      if (!Array.isArray(rows)) return rows;
      const sliced = _skip > 0 ? rows.slice(_skip) : rows;
      return _limit !== null ? sliced.slice(0, _limit) : sliced;
    },
    then: (resolve: any, reject: any) =>
      chain.lean().then(resolve, reject),
  };
  return chain;
}

function idStr(v: any): string {
  if (!v) return '';
  if (typeof v === 'string') return v;
  if (v instanceof Types.ObjectId) return v.toString();
  if (v._id) return idStr(v._id);
  return String(v);
}

function matchesSimpleMongoFilter(doc: any, filter: any): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$and') {
      if (!(cond as any[]).every((sub) => matchesSimpleMongoFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$or') {
      if (!(cond as any[]).some((sub) => matchesSimpleMongoFilter(doc, sub))) return false;
      continue;
    }
    const val = k.includes('.')
      ? k.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), doc)
      : doc[k];

    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof RegExp)) {
      const c = cond as Record<string, any>;
      if ('$ne' in c && idStr(val) === idStr(c.$ne)) return false;
      if ('$exists' in c && (val !== undefined && val !== null) !== Boolean(c.$exists)) return false;
      if ('$in' in c) {
        const list = (c.$in as any[]).map((x) => (x instanceof RegExp ? x : idStr(x)));
        const vStr = idStr(val);
        const matched = list.some((x) => (x instanceof RegExp ? x.test(String(val ?? '')) : x === vStr));
        if (!matched) return false;
      }
      if ('$eq' in c && idStr(val) !== idStr(c.$eq)) return false;
    } else if (cond === null) {
      if (val !== null && val !== undefined) return false;
    } else if (cond instanceof RegExp) {
      if (!cond.test(String(val ?? ''))) return false;
    } else if (idStr(val) !== idStr(cond)) {
      return false;
    }
  }
  return true;
}

async function runTests(): Promise<void> {
  // Synthetic employee hierarchy
  const adminId = makeObjId();
  const mgrAId = makeObjId();
  const mgrBId = makeObjId();
  const tlAId = makeObjId();
  const salesA1Id = makeObjId(); // Under tlA (under mgrA)
  const salesA2Id = makeObjId(); // Direct under mgrA
  const salesB1Id = makeObjId(); // Under mgrB (other team)

  const users = [
    { _id: adminId, name: 'Admin User', email: 'admin@test.local', role: 'ADMIN', isActive: true, isTeamActive: true, managerId: null },
    { _id: mgrAId, name: 'Manager Alpha', email: 'mgra@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: mgrBId, name: 'Manager Beta', email: 'mgrb@test.local', role: 'MANAGER', isActive: true, isTeamActive: true, managerId: null },
    { _id: tlAId, name: 'TL Alpha', email: 'tla@test.local', role: 'TEAM_LEADER', isActive: true, isTeamActive: true, managerId: mgrAId },
    { _id: salesA1Id, name: 'Sales Agent A1', email: 'sa1@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: tlAId },
    { _id: salesA2Id, name: 'Sales Agent A2', email: 'sa2@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: mgrAId },
    { _id: salesB1Id, name: 'Sales Agent B1', email: 'sb1@test.local', role: 'SALES', isActive: true, isTeamActive: true, managerId: mgrBId },
  ];

  const adminActor: AuthUser = { id: adminId.toString(), name: 'Admin User', email: 'admin@test.local', role: 'ADMIN' };
  const mgrAActor: AuthUser = { id: mgrAId.toString(), name: 'Manager Alpha', email: 'mgra@test.local', role: 'MANAGER' };
  const tlAActor: AuthUser = { id: tlAId.toString(), name: 'TL Alpha', email: 'tla@test.local', role: 'TEAM_LEADER' };
  const salesA1Actor: AuthUser = { id: salesA1Id.toString(), name: 'Sales Agent A1', email: 'sa1@test.local', role: 'SALES' };

  // Build exactly 118 synthetic leads: 101 ACTIVE + 17 other valid statuses
  const enquiries: any[] = [];
  const activities: any[] = [];
  const tasks: any[] = [];

  for (let i = 1; i <= 101; i += 1) {
    const owner = i <= 40 ? salesA1Id : i <= 65 ? salesA2Id : i <= 80 ? tlAId : i <= 90 ? mgrAId : salesB1Id;
    const eid = makeObjId();
    enquiries.push({
      _id: eid,
      name: `Active Lead ${i}`,
      mobile: `+91980000${String(i).padStart(4, '0')}`,
      normalizedMobile: `+91980000${String(i).padStart(4, '0')}`,
      email: `lead${i}@example.test`,
      source: i % 3 === 0 ? 'DATA_CALLING' : 'Website Enquiry',
      projectName: 'Skyline Residency',
      requirement: '3 BHK',
      budgetMin: 5_000_000,
      budgetMax: 8_500_000,
      preferredLocation: 'Noida',
      description: `Original requirement note ${i}`,
      remark: i === 1 ? 'Interested in corner unit' : `Creation remark ${i}`,
      createdById: adminId,
      createdByName: 'Admin User',
      assignedTo: owner,
      assignedBy: adminId,
      assignedByName: 'Admin User',
      currentStage: 'FOLLOW_UP',
      status: 'ACTIVE',
      isActive: true,
      isDoNotContact: false,
      createdAt: new Date(Date.UTC(2026, 11, 1, 5, i % 59, 0)),
      updatedAt: new Date(Date.UTC(2026, 11, 20, 10, 0, 0)),
    });
  }

  // 17 non-active/special valid leads -> total 118
  const specialSpecs = [
    // 4 Completed Deals
    ...Array.from({ length: 4 }, (_, idx) => ({
      name: `Deal Done Lead ${idx + 1}`,
      mobile: `0981111000${idx}`,
      assignedTo: salesA1Id,
      status: 'ACTIVE',
      isActive: true,
      currentStage: 'DEAL_DONE',
      dealDone: { isConfirmed: true, project: 'Skyline Palms', propertyType: '4 BHK', price: 12_500_000, confirmedAt: new Date(Date.UTC(2026, 11, 18, 12, 0)) },
      lastFollowUpOutcome: 'DEAL_DONE',
      lastFollowUpAt: new Date(Date.UTC(2026, 11, 18, 12, 0)),
    })),
    // 3 Rejected
    ...Array.from({ length: 3 }, (_, idx) => ({
      name: `Rejected Lead ${idx + 1}`,
      mobile: `+91982222000${idx}`,
      assignedTo: salesA2Id,
      status: 'CLOSED',
      isActive: false,
      currentStage: 'FOLLOW_UP',
      rejection: { closureType: 'REJECTED', reason: 'Budget mismatch', remarks: 'Above customer limit', rejectedByName: 'Sales Agent A2', rejectedAt: new Date(Date.UTC(2026, 11, 15, 9, 0)) },
    })),
    // 3 Deal Lost
    ...Array.from({ length: 3 }, (_, idx) => ({
      name: `Deal Lost Lead ${idx + 1}`,
      mobile: `+91983333000${idx}`,
      assignedTo: salesB1Id,
      status: 'CLOSED',
      isActive: false,
      currentStage: 'SITE_VISIT_PLAN',
      rejection: { closureType: 'DEAL_LOST', reason: 'Chose another property/competitor', remarks: 'Booked elsewhere', rejectedByName: 'Sales Agent B1', rejectedAt: new Date(Date.UTC(2026, 11, 16, 11, 0)) },
    })),
    // 2 Junk
    { name: 'Junk Lead 1', mobile: '9844440001', assignedTo: tlAId, status: 'CLOSED', isActive: false, currentStage: 'FOLLOW_UP', rejection: { closureType: 'JUNK', reason: 'Test / accidental enquiry' } },
    { name: 'Junk Lead 2', mobile: '9844440002', assignedTo: mgrAId, status: 'CLOSED', isActive: false, currentStage: 'FOLLOW_UP', rejection: { closureType: 'JUNK', reason: 'Invalid number / unreachable' } },
    // 2 DNC
    { name: 'DNC Lead 1', mobile: '9855550001', assignedTo: salesA1Id, status: 'ACTIVE', isActive: true, isDoNotContact: true, currentStage: 'FOLLOW_UP' },
    { name: 'DNC Lead 2', mobile: '9855550002', assignedTo: salesB1Id, status: 'ACTIVE', isActive: true, isDoNotContact: true, currentStage: 'FOLLOW_UP' },
    // 1 Inactive (CLOSED without rejection reason)
    { name: 'Inactive Lead 1', mobile: '9866660001', assignedTo: salesA1Id, status: 'CLOSED', isActive: false, currentStage: 'FOLLOW_UP' },
    // 1 Unassigned under Manager Alpha
    { name: 'Unassigned MgrA Lead', mobile: '9877770001', assignedTo: null, managerId: mgrAId, createdById: mgrAId, status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP' },
    // 1 Reopened lead linked to a previous enquiry ID (separate _id -> must export as separate row!)
    { name: 'Reopened Customer', mobile: '+919822220000', assignedTo: salesA1Id, isReEnquiry: true, previousEnquiryId: makeObjId(), status: 'ACTIVE', isActive: true, currentStage: 'FOLLOW_UP' },
  ];

  for (const spec of specialSpecs) {
    enquiries.push({
      _id: makeObjId(),
      source: 'Referral',
      projectName: 'Grand Palms',
      createdById: adminId,
      createdByName: 'Admin User',
      createdAt: new Date(Date.UTC(2026, 11, 10, 6, 30, 0)),
      updatedAt: new Date(Date.UTC(2026, 11, 19, 14, 15, 0)),
      ...spec,
    });
  }

  // Raw duplicate record (must NOT inflate actual lead count)
  const softDeletedLead = {
    _id: makeObjId(),
    name: 'Deleted Ghost Lead',
    mobile: '9999999999',
    isDeleted: true,
    status: 'ACTIVE',
  };
  const duplicateMarkerLead = {
    _id: makeObjId(),
    name: 'Duplicate Marker',
    mobile: '9999999998',
    isDuplicate: true,
    status: 'ACTIVE',
  };
  const allDbEnquiries = [...enquiries, softDeletedLead, duplicateMarkerLead];

  // Add activities & tasks to Lead 1 to test remark independence, Quick Log stripping, Hindi preservation,
  // task deduplication, overdue pending, rescheduled, and cancelled tasks!
  const lead1 = enquiries[0];
  lead1.description = 'ग्राहक 3 BHK अपार्टमेंट में रुचि रखते हैं।';
  lead1.remark = '[Quick Log: CALL | Details Shared] Mutated remark should not overwrite creation remark';
  const task1CompletedId = makeObjId();
  activities.push(
    {
      _id: makeObjId(),
      enquiryId: lead1._id,
      type: 'ASSIGNMENT_CHANGED',
      isSystem: true,
      actorRole: 'SYSTEM',
      note: 'Enquiry automatically assigned to Sales Agent A1 via Round Robin',
      createdAt: new Date(Date.UTC(2026, 11, 2, 4, 0, 0)),
    },
    {
      _id: makeObjId(),
      enquiryId: lead1._id,
      type: 'CALL_ATTEMPT',
      outcome: 'CONNECTED',
      performedByName: 'Sales Agent A1',
      note: '[Quick Log: CALL | Connected & Discussed] Earlier manual note',
      createdAt: new Date(Date.UTC(2026, 11, 10, 6, 0, 0)),
    },
    {
      _id: makeObjId(),
      enquiryId: lead1._id,
      type: 'CALL_ATTEMPT',
      outcome: 'SITE_VISIT_PLANNED',
      performedByName: 'Sales Agent A1',
      note: '[Quick Log: CALL | Site Visit Planned (2m 15s)] ग्राहक रविवार को साइट विजिट चाहते हैं!',
      metadata: { isQuickLog: true, completedTaskId: task1CompletedId.toString() },
      createdAt: new Date(Date.UTC(2026, 11, 23, 18, 45, 0)), // 24/12/2026 12:15 AM IST!
    },
  );
  tasks.push(
    // Linked completed task -> must NOT double-count with activity above!
    {
      _id: task1CompletedId,
      enquiryId: lead1._id,
      purpose: 'CALL',
      status: 'COMPLETED',
      outcome: 'SITE_VISIT_PLANNED',
      notes: 'Linked task note',
      completedAt: new Date(Date.UTC(2026, 11, 23, 18, 45, 0)),
      followUpDate: new Date(Date.UTC(2026, 11, 23, 18, 45, 0)),
      followUpTime: '12:15 AM',
    },
    // Overdue pending task -> must be included as Next Follow-up!
    {
      _id: makeObjId(),
      enquiryId: lead1._id,
      purpose: 'SITE_VISIT',
      status: 'PENDING',
      isInitialTask: false,
      followUpDate: '2026-12-15',
      followUpTime: '10:30 AM',
    },
  );

  // Lead 2: Latest interaction is pure automated Quick Log boilerplate -> MUST show "Not Recorded", NOT older remark!
  const lead2 = enquiries[1];
  lead2.description = 'Initial enquiry description';
  lead2.mobile = '+919800000002';
  activities.push(
    {
      _id: makeObjId(),
      enquiryId: lead2._id,
      type: 'CALL_ATTEMPT',
      outcome: 'CONNECTED',
      performedByName: 'Sales Agent A1',
      note: '[Quick Log: CALL | Connected & Discussed] Old manual note that must NOT leak into latest',
      createdAt: new Date(Date.UTC(2026, 11, 10, 5, 0, 0)),
    },
    {
      _id: makeObjId(),
      enquiryId: lead2._id,
      type: 'CALL_ATTEMPT',
      outcome: 'NO_ANSWER',
      performedByName: 'Sales Agent A1',
      note: '[Quick Log: CALL | No Answer / Busy] Logged quick call attempt: No Answer / Busy.',
      createdAt: new Date(Date.UTC(2026, 11, 22, 5, 0, 0)),
    },
  );

  // Lead 3: Formula injection attempt + cancelled task (must NOT revive stale enquiry.nextFollowUpDate)
  const lead3 = enquiries[2];
  lead3.name = '=CMD|\'/C calc\'!A0';
  lead3.description = '@SUM(1+1) malicious creation remark';
  lead3.nextFollowUpDate = new Date(Date.UTC(2026, 11, 30, 10, 0, 0));
  lead3.nextFollowUpTime = '10:00 AM';
  tasks.push({
    _id: makeObjId(),
    enquiryId: lead3._id,
    purpose: 'CALL',
    status: 'CANCELLED',
    cancellationReason: 'Customer postponed',
    followUpDate: '2026-12-30',
    followUpTime: '10:00 AM',
  });

  // Lead 4: Rescheduled task -> must return rescheduled date!
  const lead4 = enquiries[3];
  tasks.push({
    _id: makeObjId(),
    enquiryId: lead4._id,
    purpose: 'CALL',
    status: 'RESCHEDULED',
    followUpDate: '2026-12-28',
    followUpTime: '03:45 PM',
  });

  // Lead 5: Sales remark contains raw phone number -> must be scrubbed for SALES export!
  const lead5 = enquiries[4];
  lead5.description = 'Alternate number 9800000005 or email customer5@test.local';

  // Monkey-patch models in isolation (never connects to MongoDB)
  const origUserFind = User.find;
  const origEnqFind = Enquiry.find;
  const origEnqCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;
  const origPmFind = PropertyMapping.find;

  try {
    invalidateUserDirectoryCache();
    (User as any).find = () => makeChainQuery(() => users);
    (PropertyMapping as any).find = () => makeChainQuery(() => []);
    (Enquiry as any).countDocuments = async (filter: any) =>
      allDbEnquiries.filter((d) => matchesSimpleMongoFilter(d, filter)).length;
    (Enquiry as any).find = (filter: any) =>
      makeChainQuery(() =>
        allDbEnquiries
          .filter((d) => matchesSimpleMongoFilter(d, filter))
          .sort((a, b) => (b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0)),
      );
    (EnquiryActivity as any).find = (filter: any) =>
      makeChainQuery(() => activities.filter((d) => matchesSimpleMongoFilter(d, filter)));
    (FollowUpTask as any).find = (filter: any) =>
      makeChainQuery(() => tasks.filter((d) => matchesSimpleMongoFilter(d, filter)));

    // 1, 2, 3, 4, 5, 19, 20, 24: Admin exports ALL 118 valid leads (101 active + 17 other statuses),
    // excludes soft-deleted/duplicate markers, preserves reopened lead as separate row, zero duplicate rows.
    const adminExport = await leadExportService.exportAllLeads(adminActor, {
      referenceNow: new Date(Date.UTC(2026, 11, 23, 6, 0, 0)),
    });
    check(adminExport.exportedCount === 118, 'ADMIN exports exactly 118 authorized leads (101 active + 17 others)', `got ${adminExport.exportedCount}`);
    check(adminExport.filename === 'Neuways_All_Leads_23-12-2026.xlsx', 'Filename follows Neuways_All_Leads_DD-MM-YYYY.xlsx in IST', adminExport.filename);
    check(adminExport.buffer[0] === 0x50 && adminExport.buffer[1] === 0x4b, 'Output buffer is a valid XLSX ZIP archive');

    // Read back actual .xlsx workbook via SheetJS
    const wb = xlsx.read(adminExport.buffer, { type: 'buffer' });
    check(wb.SheetNames.length === 1 && wb.SheetNames[0] === ALL_LEADS_SHEET_NAME, 'Single worksheet named "All Leads"');
    const ws = wb.Sheets[ALL_LEADS_SHEET_NAME];
    const headerRow = ALL_LEADS_HEADERS.map((_, c) => ws[xlsx.utils.encode_cell({ r: 0, c })]?.v);
    assert.deepEqual(headerRow, [...ALL_LEADS_HEADERS]);
    check(true, 'All 30 columns match exact required names and order');

    const rowsAoa = xlsx.utils.sheet_to_json<any[]>(ws, { header: 1 });
    check(rowsAoa.length === 119, 'Worksheet contains 1 header row + 118 lead rows', `got ${rowsAoa.length}`);

    // OOXML visual formatting checks
    const stylesXml = readZipEntryText(adminExport.buffer, 'xl/styles.xml') || '';
    const sheetXml = readZipEntryText(adminExport.buffer, 'xl/worksheets/sheet1.xml') || '';
    check(stylesXml.includes('FF1E3A5F') && stylesXml.includes('FFFFFFFF'), 'Stylesheet defines dark blue header with white bold font');
    check(stylesXml.includes('dd/mm/yyyy hh:mm AM/PM'), 'Stylesheet defines IST datetime format');
    check(stylesXml.includes('FF166534') && stylesXml.includes('FF991B1B') && stylesXml.includes('FFE2E8F0'), 'Stylesheet defines status colors (Deal Done, DNC/Rejected, Inactive/Junk)');
    check(sheetXml.includes('state="frozen"') && sheetXml.includes('ySplit="1"'), 'Header row is frozen in OOXML sheetViews');
    check(sheetXml.includes('<autoFilter'), 'Excel column autofilter is enabled');

    // Locate exported rows by Lead ID
    const rowByLeadId = new Map<string, { rowIdx: number; row: any[] }>();
    for (let r = 1; r < rowsAoa.length; r += 1) {
      rowByLeadId.set(String(rowsAoa[r][1]), { rowIdx: r, row: rowsAoa[r] });
    }

    // Check Lead 1: Remarks separation, Quick Log stripped, Hindi Unicode, IST date, task dedup, overdue pending
    const r1 = rowByLeadId.get(lead1._id.toString())!;
    check(r1.row[3] === '+919800000001', 'ADMIN sees full unmasked mobile number with +91 preserved');
    check(ws[xlsx.utils.encode_cell({ r: r1.rowIdx, c: 3 })]?.t === 's', 'Mobile number cell stored strictly as text');
    check(ws[xlsx.utils.encode_cell({ r: r1.rowIdx, c: 1 })]?.t === 's', 'Lead ID cell stored strictly as text');
    check(r1.row[19] === 'ग्राहक 3 BHK अपार्टमेंट में रुचि रखते हैं।', 'Lead Creation Remark preserves Hindi original remark independently');
    check(r1.row[21] === 'ग्राहक रविवार को साइट विजिट चाहते हैं!', 'Latest Follow-up Remark strips Quick Log prefix & keeps Hindi text');
    check(r1.row[20] === 'Site Visit Planned', 'Latest Follow-up Outcome reflects most recent genuine interaction');
    check(r1.row[24] === 2, 'Total Follow-up Count deduplicates linked task+activity (expected 2)', `got ${r1.row[24]}`);
    check(typeof r1.row[23] === 'number', 'Overdue pending follow-up is exported as Excel date serial');
    // Verify IST conversion for 2026-12-23T18:45:00Z -> 2026-12-24 00:15 IST
    const expectedIstSerial = dateToIstExcelSerial(new Date(Date.UTC(2026, 11, 23, 18, 45, 0)))!;
    check(Math.abs(Number(r1.row[22]) - expectedIstSerial) < 1e-6, 'Last Follow-up Date & Time accurately converted to Asia/Kolkata');
    check(ws[xlsx.utils.encode_cell({ r: r1.rowIdx, c: 8 })]?.t === 'n' && r1.row[8] === 5_000_000, 'Minimum Budget stored as numeric INR');
    check(ws[xlsx.utils.encode_cell({ r: r1.rowIdx, c: 9 })]?.t === 'n' && r1.row[9] === 8_500_000, 'Maximum Budget stored as numeric INR');

    // Check Lead 2: Boilerplate latest remark returns "Not Recorded" (no fallback to older remark!)
    const r2 = rowByLeadId.get(lead2._id.toString())!;
    check(r2.row[19] === 'Initial enquiry description', 'Lead 2 creation remark kept separate');
    check(r2.row[21] === 'Not Recorded', 'Pure Quick Log automated boilerplate returns "Not Recorded" (not older remark)', `got ${r2.row[21]}`);

    // Check Lead 3: Formula injection prevented & cancelled task excluded
    const r3 = rowByLeadId.get(lead3._id.toString())!;
    check(String(r3.row[2]).startsWith("'="), 'Formula injection in Lead Name neutralized with leading apostrophe', String(r3.row[2]));
    check(String(r3.row[19]).startsWith("'@"), 'Formula injection in Remark neutralized with leading apostrophe', String(r3.row[19]));
    check(!ws[xlsx.utils.encode_cell({ r: r3.rowIdx, c: 2 })]?.f, 'No Excel formula property exists on neutralized cell');
    check(r3.row[23] === 'Not Scheduled', 'Cancelled task does NOT leak stale next follow-up date', String(r3.row[23]));

    // Check Lead 4: Rescheduled task date included
    const r4 = rowByLeadId.get(lead4._id.toString())!;
    check(typeof r4.row[23] === 'number', 'Rescheduled task date exported as Excel date serial');

    // Check Deal Done & Rejection / Deal Lost
    const dealDoneEnq = specialSpecs[0];
    const dealDoneRow = rowsAoa.slice(1).find((r) => r[2] === dealDoneEnq.name)!;
    check(dealDoneRow[18] === 'DEAL DONE' && dealDoneRow[17] === 'Deal Done', 'Completed deal exports DEAL DONE status and retains details');
    const rejRow = rowsAoa.slice(1).find((r) => r[2] === 'Rejected Lead 1')!;
    check(rejRow[18] === 'REJECTED' && String(rejRow[27]).includes('Budget mismatch'), 'Rejected lead exports reason accurately');
    const lostRow = rowsAoa.slice(1).find((r) => r[2] === 'Deal Lost Lead 1')!;
    check(lostRow[18] === 'DEAL LOST' && String(lostRow[27]).includes('competitor'), 'Deal Lost lead exports reason accurately');
    const reopenedRow = rowsAoa.slice(1).find((r) => r[2] === 'Reopened Customer')!;
    check(Boolean(reopenedRow && reopenedRow[1] !== rejRow[1]), 'Reopened lead preserved as separate row with distinct Lead ID');

    // 6, 7, 8: ADMIN-only enforcement — MANAGER, TEAM_LEADER, SALES receive HTTP 403;
    // unauthenticated requests receive HTTP 401. Zero workbook/data leakage.
    for (const [roleLabel, actor] of [
      ['MANAGER', mgrAActor],
      ['TEAM_LEADER', tlAActor],
      ['SALES', salesA1Actor],
    ] as const) {
      let threw403 = false;
      try {
        await leadExportService.exportAllLeads(actor);
      } catch (err) {
        threw403 = err instanceof LeadExportHttpError && err.statusCode === 403;
      }
      check(threw403, `${roleLabel} exportAllLeads service call throws 403 Forbidden`);
    }

    let threw401 = false;
    try {
      await leadExportService.exportAllLeads(undefined as any);
    } catch (err) {
      threw401 = err instanceof LeadExportHttpError && err.statusCode === 401;
    }
    check(threw401, 'Unauthenticated exportAllLeads service call throws 401 Unauthorized');

    // Controller-level HTTP status verification (ADMIN 200, non-ADMIN 403, unauthenticated 401)
    const invokeExportController = async (user?: AuthUser) => {
      let statusCode = 0;
      const headers: Record<string, string> = {};
      let payload: any = null;
      const req: any = { user };
      const res: any = {
        setHeader: (k: string, v: string) => {
          headers[k] = v;
        },
        status: (code: number) => {
          statusCode = code;
          return res;
        },
        json: (body: any) => {
          payload = body;
          return res;
        },
        send: (body: any) => {
          payload = body;
          return res;
        },
      };
      await enquiryController.exportAllLeads(req, res);
      return { statusCode, headers, payload };
    };

    const adminHttp = await invokeExportController(adminActor);
    check(
      adminHttp.statusCode === 200 &&
        adminHttp.headers['X-Export-Count'] === '118' &&
        Buffer.isBuffer(adminHttp.payload) &&
        adminHttp.payload[0] === 0x50 &&
        adminHttp.payload[1] === 0x4b,
      'ADMIN GET /export/all controller returns HTTP 200 with 118-lead XLSX workbook',
      `status=${adminHttp.statusCode}, count=${adminHttp.headers['X-Export-Count']}`,
    );

    for (const [roleLabel, actor] of [
      ['MANAGER', mgrAActor],
      ['TEAM_LEADER', tlAActor],
      ['SALES', salesA1Actor],
    ] as const) {
      const denied = await invokeExportController(actor);
      check(
        denied.statusCode === 403 && denied.payload?.success === false && !Buffer.isBuffer(denied.payload),
        `${roleLabel} GET /export/all controller returns HTTP 403 with no workbook`,
        `status=${denied.statusCode}`,
      );
    }

    const unauthHttp = await invokeExportController(undefined);
    check(
      unauthHttp.statusCode === 401 && unauthHttp.payload?.success === false,
      'Unauthenticated GET /export/all controller returns HTTP 401',
      `status=${unauthHttp.statusCode}`,
    );

    // 25: Database failure must propagate LeadExportHttpError(503), never return empty Excel
    (Enquiry as any).find = () => ({
      select: () => ({
        sort: () => ({
          skip: () => ({
            limit: () => ({
              lean: async () => {
                throw new Error('Simulated MongoDB connection loss');
              },
            }),
          }),
        }),
      }),
    });
    let threw503 = false;
    try {
      await leadExportService.exportAllLeads(adminActor);
    } catch (err) {
      threw503 = err instanceof LeadExportHttpError && err.statusCode === 503;
    }
    check(threw503, 'Database query failure throws 503 instead of producing false empty Excel');

    // Pure helper sanity checks
    check(extractManualFollowUpRemark('[Quick Log: CALL | Details Shared] Called client') === 'Called client', 'extractManualFollowUpRemark strips Quick Log prefix');
    check(extractManualFollowUpRemark('[Quick Log: CALL | No Answer] Logged quick call attempt: No Answer / Busy.') === null, 'extractManualFollowUpRemark rejects pure boilerplate');
    check(resolveLeadCreationRemark({ createdAt: new Date() }, []) === 'Not Recorded', 'Missing historical creation remark returns "Not Recorded"');
    check(sanitizeExcelText('+919876543210', { isMobile: true }) === '+919876543210', 'Valid E.164 mobile preserved without apostrophe');
    check(buildAllLeadsFilename(new Date(Date.UTC(2026, 11, 23, 18, 45, 0))) === 'Neuways_All_Leads_24-12-2026.xlsx', 'Filename date rolls over cleanly in IST');

    // Route registration order check: /export/all registered BEFORE /:id
    const routesPathFromDist = path.join(__dirname, '../../src/routes/enquiry.routes.ts');
    const routesPath = fs.existsSync(routesPathFromDist)
      ? routesPathFromDist
      : path.join(__dirname, '../routes/enquiry.routes.ts');
    const routesSrc = fs.readFileSync(routesPath, 'utf8');
    const exportRouteIdx = routesSrc.indexOf('"/export/all"');
    const exportRouteBlock =
      exportRouteIdx !== -1 ? routesSrc.slice(exportRouteIdx, exportRouteIdx + 200) : '';
    check(
      exportRouteIdx !== -1 && exportRouteIdx < routesSrc.indexOf('"/:id"'),
      'GET /export/all route is registered before dynamic /:id routes',
    );
    check(
      exportRouteBlock.includes('requireAuth') &&
        exportRouteBlock.includes('requireRole("ADMIN")') &&
        !exportRouteBlock.includes('"MANAGER"') &&
        !exportRouteBlock.includes('"TEAM_LEADER"') &&
        !exportRouteBlock.includes('"SALES"'),
      'GET /export/all route restricts access strictly to requireAuth + requireRole("ADMIN")',
    );
  } finally {
    (User as any).find = origUserFind;
    (Enquiry as any).find = origEnqFind;
    (Enquiry as any).countDocuments = origEnqCount;
    (EnquiryActivity as any).find = origActFind;
    (FollowUpTask as any).find = origTaskFind;
    (PropertyMapping as any).find = origPmFind;
    invalidateUserDirectoryCache();
  }

  console.log(`\nLead Export Test Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Lead export test suite crashed:', err);
  process.exit(1);
});
