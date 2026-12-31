/**
 * Isolated Regression Suite:
 * Bulk Upload Downloadable Template (.xlsx & .csv) & Strict Email-Only Assign To
 *
 * Strictly isolated — ZERO production MongoDB access, ZERO external calls.
 * All Mongoose prototypes/statics are restored in `finally`.
 */

import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import * as xlsx from "xlsx";
import {
  BULK_UPLOAD_INSTRUCTIONS_SHEET_NAME,
  BULK_UPLOAD_LEADS_SHEET_NAME,
  BULK_UPLOAD_TEMPLATE_COLUMNS,
  BULK_UPLOAD_TEMPLATE_CSV_FILENAME,
  BULK_UPLOAD_TEMPLATE_XLSX_FILENAME,
  buildBulkUploadTemplateCsv,
  buildBulkUploadTemplateXlsx,
} from "../utils/bulkUploadTemplateBuilder.js";
import { readZipEntries, readZipEntryXml } from "../utils/styledExcelBuilder.js";
import { BulkImport } from "../models/bulk-import.model.js";
import { Enquiry } from "../models/enquiry.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { LeadAssignmentHistory } from "../models/lead-assignment-history.model.js";
import { User } from "../models/user.model.js";
import { bulkImportService } from "../services/bulk-import.service.js";
import { enquiryService } from "../services/enquiry.service.js";
import { notificationService } from "../services/notification.service.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
import { sanitizeBulkImportPayload } from "../services/marketing-manager.service.js";
import type { AuthUser } from "../types/auth.types.js";

function idStr(v: any): string {
  if (!v) return "";
  if (typeof v === "string") return v;
  if (v instanceof Types.ObjectId) return v.toString();
  if (v._id) return idStr(v._id);
  return String(v);
}

function matchesFilter(doc: any, filter: Record<string, any> = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === "$and") {
      if (!(cond as any[]).every((c) => matchesFilter(doc, c))) return false;
      continue;
    }
    if (k === "$or") {
      if (!(cond as any[]).some((c) => matchesFilter(doc, c))) return false;
      continue;
    }
    const val = doc?.[k];
    if (cond && typeof cond === "object" && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
      if ("$in" in cond) {
        const list = cond.$in as any[];
        if (!list.some((x) => idStr(val) === idStr(x))) return false;
      }
      continue;
    }
    if (cond === null) {
      if (val !== null && val !== undefined) return false;
      continue;
    }
    if (idStr(val) !== idStr(cond)) return false;
  }
  return true;
}

function makeChain(factory: () => any[]) {
  const chain: any = {
    select: () => chain,
    sort: () => chain,
    populate: () => chain,
    lean: () => Promise.resolve(factory()),
    exec: () => Promise.resolve(factory()),
    then: (onFulfilled: any, onRejected: any) => Promise.resolve(factory()).then(onFulfilled, onRejected),
  };
  return chain;
}

function makeSingleChain(factory: () => any) {
  const chain: any = {
    select: () => chain,
    lean: () => Promise.resolve(factory()),
    exec: () => Promise.resolve(factory()),
    then: (onFulfilled: any, onRejected: any) => Promise.resolve(factory()).then(onFulfilled, onRejected),
  };
  return chain;
}

function buildXlsxBuffer(headers: string[], rows: Array<Array<string | number>>): Buffer {
  const ws = xlsx.utils.aoa_to_sheet([headers, ...rows]);
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, "Leads Template");
  return xlsx.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

interface TestUserDoc {
  _id: Types.ObjectId;
  id: string;
  name: string;
  email: string;
  phone: string;
  normalizedPhone: string;
  role: "ADMIN" | "MANAGER" | "TEAM_LEADER" | "SALES" | "MARKETING_MANAGER";
  managerId: Types.ObjectId | null;
  isActive: boolean;
  isTeamActive: boolean;
}

async function runTests() {
  let passed = 0;
  const check = async (label: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`PASS: ${label}`);
  };

  // --- Template Builder Tests (pure, no DB) ---

  await check("01. Downloadable XLSX template is real styled workbook with 13 columns, text mobile, frozen header & Instructions sheet", () => {
    assert.equal(BULK_UPLOAD_TEMPLATE_XLSX_FILENAME, "Neuways_Leads_Template.xlsx");
    const buf = buildBulkUploadTemplateXlsx();
    assert.ok(buf.length > 1000, "XLSX buffer should be non-trivial");
    assert.equal(buf[0], 0x50, "ZIP magic byte P");
    assert.equal(buf[1], 0x4b, "ZIP magic byte K");

    const wb = xlsx.read(buf, { type: "buffer" });
    assert.deepEqual(wb.SheetNames, [BULK_UPLOAD_LEADS_SHEET_NAME, BULK_UPLOAD_INSTRUCTIONS_SHEET_NAME]);

    const ws = wb.Sheets[BULK_UPLOAD_LEADS_SHEET_NAME];
    assert.ok(ws, "Leads Template sheet must exist");
    const matrix = xlsx.utils.sheet_to_json<string[]>(ws, { header: 1, defval: "" });
    const headers = matrix[0];
    assert.equal(headers.length, 13);
    assert.deepEqual(headers, BULK_UPLOAD_TEMPLATE_COLUMNS.map((c) => c.header));
    assert.equal(headers[12], "Assign To");

    // Verify mobile numbers are stored strictly as text cells (preserving +91 & leading zeros)
    assert.equal(ws["B2"]?.t, "s");
    assert.equal(ws["B2"]?.v, "+919876543210");
    assert.equal(ws["B3"]?.t, "s");
    assert.equal(ws["B3"]?.v, "09823456789");

    // Verify numeric budget cells
    assert.equal(ws["G2"]?.t, "n");
    assert.equal(ws["H2"]?.t, "n");

    // Verify autofilter and blank + populated Assign To examples (synthetic emails only)
    assert.ok(ws["!autofilter"]?.ref?.startsWith("A1:M"));
    assert.equal(ws["M2"]?.v, "agent@example.com");
    assert.equal(ws["M3"]?.v, "");

    // Verify frozen header row injected in sheet1.xml
    const entries = readZipEntries(buf);
    const sheet1 = entries.find((e) => e.name === "xl/worksheets/sheet1.xml");
    assert.ok(sheet1, "sheet1.xml must exist in archive");
    const sheet1Xml = readZipEntryXml(sheet1);
    assert.ok(sheet1Xml.includes('ySplit="1"'), "Header row must be frozen");
    assert.ok(sheet1Xml.includes('state="frozen"'), "Pane state must be frozen");

    // Verify Instructions sheet documents email-only rule
    const instMatrix = xlsx.utils.sheet_to_json<string[]>(wb.Sheets[BULK_UPLOAD_INSTRUCTIONS_SHEET_NAME], { header: 1, defval: "" });
    const flatInst = instMatrix.flat().join(" ");
    assert.ok(/email/i.test(flatInst) && /not supported/i.test(flatInst), "Instructions must warn that names are not supported");
  });

  await check("02. Downloadable CSV template is valid UTF-8 RFC 4180 CSV with exact 13 headers & leading zeros preserved", () => {
    assert.equal(BULK_UPLOAD_TEMPLATE_CSV_FILENAME, "Neuways_Leads_Template.csv");
    const csv = buildBulkUploadTemplateCsv();
    assert.ok(csv.startsWith("\uFEFF"), "CSV should start with UTF-8 BOM");
    const wb = xlsx.read(Buffer.from(csv, "utf8"), { type: "buffer", raw: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const matrix = xlsx.utils.sheet_to_json<string[]>(ws, { header: 1, defval: "" });
    assert.equal(matrix[0].length, 13);
    assert.deepEqual(matrix[0], BULK_UPLOAD_TEMPLATE_COLUMNS.map((c) => c.header));
    assert.equal(String(matrix[2][1]), "09823456789");
    assert.equal(String(matrix[1][12]), "agent@example.com");
    assert.equal(String(matrix[2][12]), "");
  });

  // --- Full In-Memory Pipeline Tests ---

  const adminId = new Types.ObjectId();
  const mgrAId = new Types.ObjectId();
  const mgrBId = new Types.ObjectId();
  const tlAId = new Types.ObjectId();
  const sandhya1Id = new Types.ObjectId();
  const sandhya2Id = new Types.ObjectId();
  const agentBId = new Types.ObjectId();
  const inactiveId = new Types.ObjectId();
  const dupEmail1Id = new Types.ObjectId();
  const dupEmail2Id = new Types.ObjectId();
  const mmId = new Types.ObjectId();
  const salesSelfId = sandhya1Id;

  const users: TestUserDoc[] = [
    { _id: adminId, id: adminId.toString(), name: "Admin Root", email: "admin@nw.test", phone: "9000000001", normalizedPhone: "9000000001", role: "ADMIN", managerId: null, isActive: true, isTeamActive: true },
    { _id: mgrAId, id: mgrAId.toString(), name: "Manager Alpha", email: "mgr.alpha@nw.test", phone: "9000000002", normalizedPhone: "9000000002", role: "MANAGER", managerId: null, isActive: true, isTeamActive: true },
    { _id: mgrBId, id: mgrBId.toString(), name: "Manager Beta", email: "mgr.beta@nw.test", phone: "9000000003", normalizedPhone: "9000000003", role: "MANAGER", managerId: null, isActive: true, isTeamActive: true },
    { _id: tlAId, id: tlAId.toString(), name: "TL Alpha", email: "tl.alpha@nw.test", phone: "9000000004", normalizedPhone: "9000000004", role: "TEAM_LEADER", managerId: mgrAId, isActive: true, isTeamActive: true },
    // Two employees with the EXACT SAME NAME — proves email-only disambiguation!
    { _id: sandhya1Id, id: sandhya1Id.toString(), name: "Sandhya Sharma", email: "sandhya1@nw.test", phone: "9000000005", normalizedPhone: "9000000005", role: "SALES", managerId: tlAId, isActive: true, isTeamActive: true },
    { _id: sandhya2Id, id: sandhya2Id.toString(), name: "Sandhya Sharma", email: "sandhya2@nw.test", phone: "9000000006", normalizedPhone: "9000000006", role: "SALES", managerId: mgrAId, isActive: true, isTeamActive: true },
    { _id: agentBId, id: agentBId.toString(), name: "Rohan Beta", email: "rohan.beta@nw.test", phone: "9000000007", normalizedPhone: "9000000007", role: "SALES", managerId: mgrBId, isActive: true, isTeamActive: true },
    { _id: inactiveId, id: inactiveId.toString(), name: "Inactive Rep", email: "inactive@nw.test", phone: "9000000008", normalizedPhone: "9000000008", role: "SALES", managerId: mgrAId, isActive: false, isTeamActive: true },
    { _id: dupEmail1Id, id: dupEmail1Id.toString(), name: "Dup One", email: "dup@nw.test", phone: "9000000009", normalizedPhone: "9000000009", role: "SALES", managerId: mgrAId, isActive: true, isTeamActive: true },
    { _id: dupEmail2Id, id: dupEmail2Id.toString(), name: "Dup Two", email: "dup@nw.test", phone: "9000000010", normalizedPhone: "9000000010", role: "SALES", managerId: mgrAId, isActive: true, isTeamActive: true },
    { _id: mmId, id: mmId.toString(), name: "MM Lead", email: "mm@nw.test", phone: "9000000011", normalizedPhone: "9000000011", role: "MARKETING_MANAGER", managerId: null, isActive: true, isTeamActive: true },
  ];

  const adminActor: AuthUser = { id: adminId.toString(), name: "Admin Root", email: "admin@nw.test", role: "ADMIN" };
  const mgrAActor: AuthUser = { id: mgrAId.toString(), name: "Manager Alpha", email: "mgr.alpha@nw.test", role: "MANAGER" };
  const mmActor: AuthUser = { id: mmId.toString(), name: "MM Lead", email: "mm@nw.test", role: "MARKETING_MANAGER" };
  const salesActor: AuthUser = { id: salesSelfId.toString(), name: "Sandhya Sharma", email: "sandhya1@nw.test", role: "SALES" };

  const bulkImportsStore: any[] = [];
  const enquiriesStore: any[] = [
    {
      _id: new Types.ObjectId(),
      name: "Existing Customer",
      mobile: "9899990001",
      normalizedMobile: "+919899990001",
      assignedTo: agentBId,
      status: "ACTIVE",
      isActive: true,
      currentStage: "DETAILS_SHARED",
    },
  ];
  const tasksStore: any[] = [];
  const activitiesStore: any[] = [];
  const historyStore: any[] = [];
  const notificationsStore: any[] = [];

  // Save originals
  const origBulkSave = BulkImport.prototype.save;
  const origBulkFindOne = BulkImport.findOne;
  const origBulkFindById = BulkImport.findById;
  const origBulkFindByIdAndUpdate = BulkImport.findByIdAndUpdate;
  const origEnquirySave = Enquiry.prototype.save;
  const origEnquiryFind = Enquiry.find;
  const origTaskSave = FollowUpTask.prototype.save;
  const origActSave = EnquiryActivity.prototype.save;
  const origHistoryFindOneAndUpdate = (LeadAssignmentHistory as any).findOneAndUpdate;
  const origHistoryCreate = (LeadAssignmentHistory as any).create;
  const origHistorySave = LeadAssignmentHistory.prototype.save;
  const origHistoryIsMocked = (LeadAssignmentHistory as any)._isMocked;
  const origUserFind = User.find;
  const origUserFindById = User.findById;
  const origIsDnc = enquiryService.isMobileDncRestricted;
  const origCreateNotif = notificationService.createNotification;
  const origSetImmediate = globalThis.setImmediate;
  const origReadyState = mongoose.connection.readyState;

  try {
    invalidateUserDirectoryCache();

    // Prevent background auto-run during confirmAndStartImport; tests invoke processImportSequentially deterministically
    (globalThis as any).setImmediate = (_fn: any) => ({}) as any;

    (BulkImport.prototype as any).save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      const idx = bulkImportsStore.findIndex((d) => idStr(d._id) === idStr(this._id));
      if (idx >= 0) bulkImportsStore[idx] = this;
      else bulkImportsStore.push(this);
      return this;
    };
    (BulkImport as any).findOne = (filter: any) =>
      makeSingleChain(() => bulkImportsStore.find((d) => matchesFilter(d, filter)) || null);
    (BulkImport as any).findById = (id: any) =>
      makeSingleChain(() => bulkImportsStore.find((d) => idStr(d._id) === idStr(id)) || null);
    (BulkImport as any).findByIdAndUpdate = async (id: any, update: any) => {
      const doc = bulkImportsStore.find((d) => idStr(d._id) === idStr(id));
      if (!doc) return null;
      const $set = update?.$set || update;
      for (const [k, v] of Object.entries($set)) {
        if (k === "stagedRows" && v === undefined) delete doc.stagedRows;
        else doc[k] = v;
      }
      return doc;
    };

    (Enquiry.prototype as any).save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      enquiriesStore.push(this);
      return this;
    };
    (Enquiry as any).find = (filter: any) =>
      makeChain(() => enquiriesStore.filter((d) => matchesFilter(d, filter)));

    (FollowUpTask.prototype as any).save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      tasksStore.push(this);
      return this;
    };
    (EnquiryActivity.prototype as any).save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      activitiesStore.push(this);
      return this;
    };
    (LeadAssignmentHistory as any)._isMocked = true;
    (LeadAssignmentHistory as any).findOneAndUpdate = async (filter: any, update: any) => {
      const key = filter?.idempotencyKey;
      const existing = key ? historyStore.find((h) => h.idempotencyKey === key) : null;
      if (existing) return existing;
      const doc = { _id: new Types.ObjectId(), ...(update?.$setOnInsert || update || {}) };
      historyStore.push(doc);
      return doc;
    };
    (LeadAssignmentHistory as any).create = async (doc: any) => {
      historyStore.push(doc);
      return doc;
    };
    (LeadAssignmentHistory.prototype as any).save = async function (this: any) {
      if (
        this.idempotencyKey &&
        historyStore.some((h) => h.idempotencyKey === this.idempotencyKey)
      ) {
        const dupErr: any = new Error("Duplicate key error on idempotencyKey");
        dupErr.code = 11000;
        throw dupErr;
      }
      if (!this._id) this._id = new Types.ObjectId();
      historyStore.push(this);
      return this;
    };

    (User as any).find = (filter: any) => {
      if (!filter || Object.keys(filter).length === 0) {
        return makeChain(() => users);
      }
      return makeChain(() =>
        users.filter((u) => {
          if (filter.$or) {
            return filter.$or.some((c: any) => matchesFilter(u, c));
          }
          return matchesFilter(u, filter);
        })
      );
    };
    (User as any).findById = (id: any) =>
      makeSingleChain(() => users.find((u) => idStr(u._id) === idStr(id)) || null);

    enquiryService.isMobileDncRestricted = async () => false;
    notificationService.createNotification = async (payload: any) => {
      notificationsStore.push(payload);
      return payload;
    };

    const headers = BULK_UPLOAD_TEMPLATE_COLUMNS.map((c) => c.header);

    await check("03. Strict email-only matching rejects full names, first names, invalid/unknown/inactive/duplicate emails while disambiguating duplicate-name employees", async () => {
      const rows: Array<Array<string | number>> = [
        // 1. Exact email (mixed case + whitespace) -> sandhya1Id
        ["Lead One", "9810000001", "l1@x.test", "Skyline", "Sector 1", "2 BHK", 5000000, 7000000, "r1", "WEBSITE", "CALL", "10 AM", "  SANDHYA1@NW.TEST  "],
        // 2. Second employee with SAME NAME ("Sandhya Sharma") -> sandhya2Id
        ["Lead Two", "9810000002", "l2@x.test", "", "Sector 2", "3 BHK", 6000000, 8000000, "r2", "WEBSITE", "CALL", "11 AM", "sandhya2@nw.test"],
        // 3. Full name -> MUST BE REJECTED!
        ["Lead NameReject", "9810000003", "l3@x.test", "Skyline", "Sector 1", "2 BHK", 5000000, 7000000, "r3", "WEBSITE", "CALL", "12 PM", "Sandhya Sharma"],
        // 4. First name -> MUST BE REJECTED!
        ["Lead FirstReject", "9810000004", "l4@x.test", "Skyline", "Sector 1", "2 BHK", 5000000, 7000000, "r4", "WEBSITE", "CALL", "1 PM", "Sandhya"],
        // 5. Unknown email -> INVALID
        ["Lead Unknown", "9810000005", "l5@x.test", "Skyline", "Sector 1", "2 BHK", 5000000, 7000000, "r5", "WEBSITE", "CALL", "2 PM", "ghost@nw.test"],
        // 6. Inactive employee email -> INVALID
        ["Lead Inactive", "9810000006", "l6@x.test", "Skyline", "Sector 1", "2 BHK", 5000000, 7000000, "r6", "WEBSITE", "CALL", "3 PM", "inactive@nw.test"],
        // 7. Duplicate email accounts -> AMBIGUOUS
        ["Lead Ambig", "9810000007", "l7@x.test", "Skyline", "Sector 1", "2 BHK", 5000000, 7000000, "r7", "WEBSITE", "CALL", "4 PM", "dup@nw.test"],
        // 8. Blank Assign To -> Unassigned Pool (never auto-assigned to Admin!)
        ["Lead Blank", "9810000008", "l8@x.test", "Skyline", "Sector 1", "2 BHK", 5000000, 7000000, "r8", "WEBSITE", "CALL", "5 PM", ""],
        // 9. Existing CRM duplicate with Assign To -> skipped, NEVER reassigns!
        ["Existing Dup", "9899990001", "dup@x.test", "Skyline", "Sector 1", "2 BHK", 5000000, 7000000, "r9", "WEBSITE", "CALL", "6 PM", "sandhya1@nw.test"],
      ];

      const buf = buildXlsxBuffer(headers, rows);
      const staged = await bulkImportService.parseAndStageFile(buf, "upload.xlsx", buf.length, adminActor);
      assert.equal(staged.suggestedMapping["Assign To"], "assignTo");

      const enquiriesBeforePreview = enquiriesStore.length;
      const historyBeforePreview = historyStore.length;

      const preview = await bulkImportService.previewStagedImport(
        staged.importId,
        staged.suggestedMapping,
        "MANUAL",
        undefined,
        adminActor
      );

      // Zero DB writes during preview
      assert.equal(enquiriesStore.length, enquiriesBeforePreview, "Preview must not create Enquiry records");
      assert.equal(historyStore.length, historyBeforePreview, "Preview must not write assignment history");

      assert.equal(preview.hasAssignToColumn, true);
      assert.equal(preview.totalRows, 9);
      assert.equal(preview.validRows, 3); // Lead One, Lead Two, Lead Blank
      assert.equal(preview.duplicateRows, 1); // Existing Dup
      assert.equal(preview.invalidRows, 5); // Name, First Name, Unknown, Inactive, Ambiguous
      assert.equal(preview.invalidAssignmentRows, 5);
      assert.equal(preview.assignmentSummary.assignedCount, 2);
      assert.equal(preview.assignmentSummary.unassignedCount, 1);

      const fullNameRow = preview.sampleValidatedRows.find((r) => r.name === "Lead NameReject");
      assert.equal(fullNameRow?.assignmentStatus, "INVALID");
      assert.ok(fullNameRow?.reason?.includes("name matching is not supported"));

      const ambigRow = preview.sampleValidatedRows.find((r) => r.name === "Lead Ambig");
      assert.equal(ambigRow?.assignmentStatus, "AMBIGUOUS");

      // Confirm & execute sequentially (without forcing a global assignedToId!)
      const confirmed = await bulkImportService.confirmAndStartImport(
        staged.importId,
        staged.suggestedMapping,
        { method: "MANUAL", assignedToId: null },
        adminActor
      );
      await bulkImportService.processImportSequentially(confirmed._id.toString());

      const job = bulkImportsStore.find((d) => d.importId === staged.importId);
      assert.equal(job.importedCount, 3);
      assert.equal(job.duplicateCount, 1);
      assert.equal(job.invalidCount, 5);
      assert.equal(job.assignedCount, 2);
      assert.equal(job.unassignedCount, 1);

      // Verify exact ObjectId disambiguation of the two Sandhya Sharmas
      const lead1 = enquiriesStore.find((e) => e.name === "Lead One");
      const lead2 = enquiriesStore.find((e) => e.name === "Lead Two");
      const leadBlank = enquiriesStore.find((e) => e.name === "Lead Blank");
      assert.equal(idStr(lead1?.assignedTo), sandhya1Id.toString());
      assert.equal(idStr(lead1?.teamLeaderId), tlAId.toString());
      assert.equal(idStr(lead1?.managerId), mgrAId.toString());
      assert.equal(idStr(lead2?.assignedTo), sandhya2Id.toString()); // Even with blank projectName!
      assert.equal(leadBlank?.assignedTo, null);

      // Verify initial task created with isInitialTask: true and NO fake CONNECTED activity
      const l1Tasks = tasksStore.filter((t) => idStr(t.enquiryId) === idStr(lead1._id));
      assert.equal(l1Tasks.length, 1);
      assert.equal(l1Tasks[0].isInitialTask, true);
      const l1ConnectedActs = activitiesStore.filter(
        (a) => idStr(a.enquiryId) === idStr(lead1._id) && a.type === "CONNECTED"
      );
      assert.equal(l1ConnectedActs.length, 0);

      // Verify existing CRM duplicate was NOT reassigned
      assert.equal(idStr(enquiriesStore[0].assignedTo), agentBId.toString());
      assert.equal(enquiriesStore[0].currentStage, "DETAILS_SHARED");

      // Verify LeadAssignmentHistory persisted with complete attribution & Notification generated
      assert.ok(historyStore.some((h) => idStr(h.enquiryId) === idStr(lead1._id) && idStr(h.assignedTo) === sandhya1Id.toString()));
      const l1History = historyStore.find((h) => idStr(h.enquiryId) === idStr(lead1._id));
      assert.equal(idStr(l1History?.assignedBy), adminId.toString());
      assert.equal(l1History?.assignedByRole, "ADMIN");
      assert.equal(idStr(l1History?.teamLeaderId), tlAId.toString());
      assert.equal(idStr(l1History?.managerId), mgrAId.toString());
      assert.equal(l1History?.assignmentMethod, "BULK_UPLOAD");
      assert.ok(l1History?.assignedAt instanceof Date);
      assert.ok(typeof l1History?.idempotencyKey === "string" && l1History.idempotencyKey.startsWith(`import:${staged.importId}:`));
      const l2History = historyStore.find((h) => idStr(h.enquiryId) === idStr(lead2._id));
      assert.equal(idStr(l2History?.assignedTo), sandhya2Id.toString());
      assert.equal(
        historyStore.filter((h) => idStr(h.enquiryId) === idStr(leadBlank._id)).length,
        0,
        "Blank Assign To must not create an employee assignment history record"
      );
      assert.ok(notificationsStore.some((n) => idStr(n.recipient) === sandhya1Id.toString() && n.type === "NEW_LEAD_ASSIGNED"));
    });

    await check("04. Hierarchy & RBAC restrictions: Manager cannot assign outside team; MM rejects non-blank Assign To; Sales cannot assign to others", async () => {
      const buf = buildXlsxBuffer(headers, [
        ["Cross Team Lead", "9820000001", "", "Skyline", "Loc", "2 BHK", 5000000, 7000000, "", "WEBSITE", "CALL", "", "rohan.beta@nw.test"],
        ["Own Team Lead", "9820000002", "", "Skyline", "Loc", "2 BHK", 5000000, 7000000, "", "WEBSITE", "CALL", "", "sandhya1@nw.test"],
      ]);
      const mgrStaged = await bulkImportService.parseAndStageFile(buf, "mgr.xlsx", buf.length, mgrAActor);
      const mgrPreview = await bulkImportService.previewStagedImport(mgrStaged.importId, mgrStaged.suggestedMapping, "MANUAL", undefined, mgrAActor);
      assert.equal(mgrPreview.validRows, 1);
      assert.equal(mgrPreview.invalidAssignmentRows, 1);
      const crossRow = mgrPreview.sampleValidatedRows.find((r) => r.name === "Cross Team Lead");
      assert.equal(crossRow?.assignmentStatus, "INVALID");
      assert.ok(!crossRow?.reason?.includes("Rohan Beta"), "Must not leak unauthorized employee name");

      // Marketing Manager non-blank Assign To rejected cleanly & sanitized payload preserves status
      const mmStaged = await bulkImportService.parseAndStageFile(buf, "mm.xlsx", buf.length, mmActor);
      const mmPreview = await bulkImportService.previewStagedImport(mmStaged.importId, mmStaged.suggestedMapping, "MANUAL", undefined, mmActor);
      assert.equal(mmPreview.invalidAssignmentRows, 2);
      const sanitized = sanitizeBulkImportPayload(mmPreview, { allowUploaderOwnPreImportPreview: true });
      assert.equal(sanitized.hasAssignToColumn, true);
      assert.equal(sanitized.invalidAssignmentRows, 2);
      assert.equal(sanitized.sampleValidatedRows[0].assignmentStatus, "INVALID");

      // Sales agent trying to assign to sandhya2@nw.test rejected; blank Assign To stays self-owned
      const sBuf = buildXlsxBuffer(headers, [
        ["Other Sales Lead", "9830000001", "", "Skyline", "Loc", "2 BHK", 5000000, 7000000, "", "WEBSITE", "CALL", "", "sandhya2@nw.test"],
        ["Self Blank Lead", "9830000002", "", "Skyline", "Loc", "2 BHK", 5000000, 7000000, "", "WEBSITE", "CALL", "", ""],
      ]);
      const sStaged = await bulkImportService.parseAndStageFile(sBuf, "sales.xlsx", sBuf.length, salesActor);
      const sPreview = await bulkImportService.previewStagedImport(sStaged.importId, sStaged.suggestedMapping, "SELF", undefined, salesActor);
      assert.equal(sPreview.validRows, 1);
      assert.equal(sPreview.invalidAssignmentRows, 1);
      assert.equal(sPreview.assignmentSummary.assignedCount, 1);
      assert.equal(sPreview.assignmentSummary.unassignedCount, 0);
    });

    await check("05. Legacy 12-column template without Assign To preserves existing behavior", async () => {
      const legacyHeaders = headers.slice(0, 12);
      const buf = buildXlsxBuffer(legacyHeaders, [
        ["Legacy Lead", "9840000001", "", "Skyline", "Loc", "2 BHK", 5000000, 7000000, "", "WEBSITE", "CALL", ""],
      ]);
      const staged = await bulkImportService.parseAndStageFile(buf, "legacy.xlsx", buf.length, adminActor);
      assert.equal(staged.suggestedMapping["Assign To"], undefined);
      const preview = await bulkImportService.previewStagedImport(staged.importId, staged.suggestedMapping, "ROUND_ROBIN", undefined, adminActor);
      assert.equal(preview.hasAssignToColumn, false);
      assert.equal(preview.validRows, 1);
    });

    console.log(`\nALL ${passed} BULK UPLOAD TEMPLATE & EMAIL-ONLY ASSIGN TO TESTS PASSED.`);
  } finally {
    invalidateUserDirectoryCache();
    (BulkImport.prototype as any).save = origBulkSave;
    (BulkImport as any).findOne = origBulkFindOne;
    (BulkImport as any).findById = origBulkFindById;
    (BulkImport as any).findByIdAndUpdate = origBulkFindByIdAndUpdate;
    (Enquiry.prototype as any).save = origEnquirySave;
    (Enquiry as any).find = origEnquiryFind;
    (FollowUpTask.prototype as any).save = origTaskSave;
    (EnquiryActivity.prototype as any).save = origActSave;
    (LeadAssignmentHistory as any).findOneAndUpdate = origHistoryFindOneAndUpdate;
    (LeadAssignmentHistory as any).create = origHistoryCreate;
    (LeadAssignmentHistory.prototype as any).save = origHistorySave;
    (LeadAssignmentHistory as any)._isMocked = origHistoryIsMocked;
    (User as any).find = origUserFind;
    (User as any).findById = origUserFindById;
    enquiryService.isMobileDncRestricted = origIsDnc;
    notificationService.createNotification = origCreateNotif;
    (globalThis as any).setImmediate = origSetImmediate;
    assert.equal(mongoose.connection.readyState, origReadyState);
  }
}

runTests().catch((err) => {
  console.error("Test suite failed:", err);
  process.exit(1);
});
