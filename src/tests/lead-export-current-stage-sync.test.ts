/**
 * Real XLSX Workbook Regression Suite:
 * Excel Export Current Stage Synchronization with CRM currentStageResolver.ts
 *
 * Generates an actual binary .xlsx workbook through leadExportService.exportAllLeads(),
 * reads every cell back via SheetJS (xlsx.read), and verifies exact Column R (Current Stage)
 * & Column U (Latest Follow-up Outcome) values for ALL 20 required scenarios.
 *
 * Strictly isolated — ZERO production MongoDB access, ZERO external calls.
 */

import assert from "node:assert/strict";
import { Types } from "mongoose";
import * as xlsx from "xlsx";
import {
  ALL_LEADS_HEADERS,
  ALL_LEADS_SHEET_NAME,
} from "../utils/styledExcelBuilder.js";
import {
  LeadExportHttpError,
  leadExportService,
} from "../services/lead-export.service.js";
import { Enquiry, EnquiryActivity, FollowUpTask, User } from "../models/index.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";
import type { AuthUser } from "../types/auth.types.js";

function idStr(v: any): string {
  if (!v) return "";
  if (typeof v === "string") return v;
  if (v instanceof Types.ObjectId) return v.toString();
  if (v._id) return idStr(v._id);
  return String(v);
}

function getNested(doc: any, path: string): any {
  return path.split(".").reduce((acc, p) => (acc == null ? undefined : acc[p]), doc);
}

function matchesMongo(doc: any, filter: Record<string, any> = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === "$and") {
      if (!(cond as any[]).every((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (k === "$or") {
      if (!(cond as any[]).some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    if (k === "$nor") {
      if ((cond as any[]).some((c) => matchesMongo(doc, c))) return false;
      continue;
    }
    const val = k.includes(".") ? getNested(doc, k) : doc[k];
    if (cond && typeof cond === "object" && !(cond instanceof Types.ObjectId) && !(cond instanceof Date) && !(cond instanceof RegExp)) {
      if ("$ne" in cond && idStr(val) === idStr(cond.$ne)) return false;
      if ("$in" in cond && !(cond.$in as any[]).some((x) => idStr(val) === idStr(x))) return false;
      if ("$eq" in cond && idStr(val) !== idStr(cond.$eq)) return false;
      if ("$exists" in cond && (val !== undefined && val !== null) !== Boolean(cond.$exists)) return false;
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
  let _skip = 0;
  let _limit: number | null = null;
  const resolve = () => {
    const rows = factory();
    const sliced = _skip > 0 ? rows.slice(_skip) : rows;
    return _limit !== null ? sliced.slice(0, _limit) : sliced;
  };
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
    lean: async () => resolve(),
    then: (onFulfilled: any, onRejected?: any) => Promise.resolve(resolve()).then(onFulfilled, onRejected),
  };
  return chain;
}

async function runTests() {
  let passed = 0;
  const pass = (label: string) => {
    passed += 1;
    console.log(`  PASS: ${label}`);
  };

  console.log("\n=== Excel Export Current Stage Synchronization Suite ===\n");

  const adminId = new Types.ObjectId();
  const mgrId = new Types.ObjectId();
  const tlId = new Types.ObjectId();
  const salesAId = new Types.ObjectId();
  const salesBId = new Types.ObjectId();

  const users = [
    { _id: adminId, name: "Admin", email: "admin@nw.test", role: "ADMIN", isActive: true, isTeamActive: true },
    { _id: mgrId, name: "Manager One", email: "mgr@nw.test", role: "MANAGER", isActive: true, isTeamActive: true },
    { _id: tlId, name: "TL One", email: "tl@nw.test", role: "TEAM_LEADER", managerId: mgrId, isActive: true, isTeamActive: true },
    { _id: salesAId, name: "Sales A", email: "sa@nw.test", role: "SALES", managerId: tlId, isActive: true, isTeamActive: true },
    { _id: salesBId, name: "Sales B", email: "sb@nw.test", role: "SALES", managerId: tlId, isActive: true, isTeamActive: true },
  ];

  const adminActor: AuthUser = { id: adminId.toString(), name: "Admin", email: "admin@nw.test", role: "ADMIN" };
  const salesActor: AuthUser = { id: salesAId.toString(), name: "Sales A", email: "sa@nw.test", role: "SALES" };

  const baseDate = new Date("2026-12-20T06:00:00.000Z");
  const laterDate = new Date("2026-12-25T09:00:00.000Z");

  const enquiries: any[] = [];
  const activities: any[] = [];
  const tasks: any[] = [];

  const addLead = (
    label: string,
    overrides: Record<string, any> = {},
    opts?: { acts?: any[]; tasks?: any[] },
  ) => {
    const _id = new Types.ObjectId();
    enquiries.push({
      _id,
      name: label,
      mobile: `+9198000${String(enquiries.length + 1).padStart(5, "0")}`,
      normalizedMobile: `+9198000${String(enquiries.length + 1).padStart(5, "0")}`,
      email: `lead${enquiries.length + 1}@nw.test`,
      source: "Website",
      projectName: "Skyline",
      status: "ACTIVE",
      isActive: true,
      isDoNotContact: false,
      assignedTo: salesAId,
      createdById: mgrId,
      createdByName: "Manager One",
      currentStage: "FOLLOW_UP",
      createdAt: baseDate,
      updatedAt: laterDate,
      ...overrides,
    });
    for (const a of opts?.acts || []) {
      activities.push({ _id: new Types.ObjectId(), enquiryId: _id, performedBy: salesAId, performedByName: "Sales A", actorRole: "SALES", isSystem: false, createdAt: laterDate, ...a });
    }
    for (const t of opts?.tasks || []) {
      tasks.push({ _id: new Types.ObjectId(), enquiryId: _id, assignedTo: salesAId, createdAt: baseDate, ...t });
    }
    return _id.toString();
  };

  // Expected matrix: [label, leadId, expectedCurrentStage (Col R), expectedLatestOutcome (Col U)]
  const expectations: Array<[string, string, string, string]> = [];

  // 1. Untouched New Lead (with untouched initial pending task carrying schema-default CONNECTED)
  expectations.push([
    "01. Untouched New Lead",
    addLead(
      "Case 01 New Lead",
      { lastFollowUpOutcome: null, lastFollowUpAt: null },
      {
        acts: [{ type: "ASSIGNMENT_CHANGED", isSystem: true, actorRole: "SYSTEM", note: "Assigned to Sales A" }],
        tasks: [{ purpose: "CALL", status: "PENDING", isInitialTask: true, outcome: "CONNECTED", followUpDate: "2026-12-30", followUpTime: "06:00 PM" }],
      },
    ),
    "New Lead",
    "",
  ]);

  // 2. No Answer -> Connected & Discussed
  expectations.push([
    "02. First genuine No Answer",
    addLead(
      "Case 02 No Answer",
      { lastFollowUpOutcome: "NO_ANSWER", lastFollowUpAt: laterDate },
      { acts: [{ type: "CALL_ATTEMPT", outcome: "NO_ANSWER", note: "Rang out" }] },
    ),
    "Connected & Discussed",
    "No Answer / Busy",
  ]);

  // 3. Switched Off -> Connected & Discussed
  expectations.push([
    "03. First genuine Switched Off",
    addLead(
      "Case 03 Switched Off",
      { lastFollowUpOutcome: "SWITCHED_OFF", lastFollowUpAt: laterDate },
      { acts: [{ type: "CALL_ATTEMPT", outcome: "SWITCHED_OFF", note: "Switched off" }] },
    ),
    "Connected & Discussed",
    "Switched Off / Not Reachable",
  ]);

  // 4. Callback Requested -> Connected & Discussed
  expectations.push([
    "04. First genuine Callback",
    addLead(
      "Case 04 Callback",
      { lastFollowUpOutcome: "CALL_BACK_REQUESTED", lastFollowUpAt: laterDate },
      { acts: [{ type: "CALL_ATTEMPT", outcome: "CALL_BACK_REQUESTED", note: "Call back tomorrow" }] },
    ),
    "Connected & Discussed",
    "Call Back Requested",
  ]);

  // 5. Details Shared + No Answer -> Details Shared (Latest Outcome stays No Answer / Busy)
  expectations.push([
    "05. Details Shared + No Answer",
    addLead(
      "Case 05 Details Shared",
      {
        lastFollowUpOutcome: "NO_ANSWER",
        lastFollowUpAt: laterDate,
        journeyMilestones: [{ key: "DETAILS_SHARED", completedAt: baseDate }],
      },
      { acts: [{ type: "CALL_ATTEMPT", outcome: "NO_ANSWER", note: "No response after brochure" }] },
    ),
    "Details Shared",
    "No Answer / Busy",
  ]);

  // 6. Meeting Planned + Callback Requested -> Meeting Planned
  expectations.push([
    "06. Meeting Planned + Callback",
    addLead(
      "Case 06 Meeting Planned",
      {
        currentStage: "MEETING_PLAN",
        lastFollowUpOutcome: "CALL_BACK_REQUESTED",
        lastFollowUpAt: laterDate,
        meetingPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", meetingDate: "2026-12-31", meetingTime: "11:00 AM" },
      },
      { acts: [{ type: "CALL_ATTEMPT", outcome: "CALL_BACK_REQUESTED", note: "Confirm timing later" }] },
    ),
    "Meeting Planned",
    "Call Back Requested",
  ]);

  // 7. Meeting Done + Switched Off -> Meeting Done (NOT Meeting Completed!)
  expectations.push([
    "07. Meeting Done + Switched Off",
    addLead(
      "Case 07 Meeting Done",
      {
        currentStage: "MEETING_PLAN",
        lastFollowUpOutcome: "SWITCHED_OFF",
        lastFollowUpAt: laterDate,
        meetingPlan: { isCompleted: true, completedAt: baseDate, status: "COMPLETED" },
      },
      { acts: [{ type: "CALL_ATTEMPT", outcome: "SWITCHED_OFF", note: "Phone off after meeting" }] },
    ),
    "Meeting Done",
    "Switched Off / Not Reachable",
  ]);

  // 8. Site Visit Planned
  expectations.push([
    "08. Site Visit Planned",
    addLead(
      "Case 08 Site Visit Planned",
      {
        currentStage: "SITE_VISIT_PLAN",
        lastFollowUpOutcome: "SITE_VISIT_PLANNED",
        lastFollowUpAt: laterDate,
        siteVisitPlan: { isScheduled: true, isCompleted: false, status: "SCHEDULED", siteVisitDate: "2027-01-02", siteVisitTime: "10:30 AM" },
      },
    ),
    "Site Visit Planned",
    "Site Visit Planned",
  ]);

  // 9. Site Visit Done (NOT Site Visit Completed!)
  expectations.push([
    "09. Site Visit Done",
    addLead(
      "Case 09 Site Visit Done",
      {
        currentStage: "SITE_VISIT_PLAN",
        lastFollowUpOutcome: "SITE_VISIT_COMPLETED",
        lastFollowUpAt: laterDate,
        siteVisitPlan: { isCompleted: true, completedAt: laterDate, status: "COMPLETED" },
      },
    ),
    "Site Visit Done",
    "Site Visit Completed",
  ]);

  // 10. Negotiation + No Answer -> Negotiation
  expectations.push([
    "10. Negotiation + No Answer",
    addLead(
      "Case 10 Negotiation",
      {
        currentStage: "SITE_VISIT_PLAN",
        lastFollowUpOutcome: "NO_ANSWER",
        lastFollowUpAt: laterDate,
        negotiation: { isActive: true, quotedPrice: 8500000, updatedAt: baseDate },
      },
      { acts: [{ type: "CALL_ATTEMPT", outcome: "NO_ANSWER", note: "Pending price reply" }] },
    ),
    "Negotiation",
    "No Answer / Busy",
  ]);

  // 11. Deal Done
  expectations.push([
    "11. Deal Done",
    addLead(
      "Case 11 Deal Done",
      {
        status: "CLOSED",
        currentStage: "DEAL_DONE",
        lastFollowUpOutcome: "DEAL_DONE",
        lastFollowUpAt: laterDate,
        dealDone: { isConfirmed: true, confirmedAt: laterDate },
      },
    ),
    "Deal Done",
    "Deal Done",
  ]);

  // 12. All 5 specific rejection reasons + legacy Rejected
  expectations.push([
    "12a. Rejected -> Junk",
    addLead("Case 12a Junk", { status: "CLOSED", isActive: false, rejection: { closureType: "JUNK", reason: "Junk number" }, lastFollowUpOutcome: "JUNK" }),
    "Junk",
    "Junk",
  ]);
  expectations.push([
    "12b. Rejected -> Not Interested",
    addLead("Case 12b Not Interested", { status: "CLOSED", isActive: false, rejection: { closureType: "REJECTED", reason: "Not Interested" }, lastFollowUpOutcome: "NOT_INTERESTED" }),
    "Not Interested",
    "Not Interested",
  ]);
  expectations.push([
    "12c. Rejected -> Deal Lost",
    addLead("Case 12c Deal Lost", { status: "CLOSED", isActive: false, rejection: { closureType: "DEAL_LOST", reason: "Deal Lost" }, lastFollowUpOutcome: "DEAL_LOST" }),
    "Deal Lost",
    "Deal Lost",
  ]);
  expectations.push([
    "12d. Rejected -> Booked Other",
    addLead("Case 12d Booked Other", { status: "CLOSED", isActive: false, rejection: { closureType: "BOOKED_OUTER_SIDE", reason: "Booked Other project" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" }),
    "Booked Other",
    "Booked Outside",
  ]);
  expectations.push([
    "12e. Rejected -> Booked by Someone",
    addLead("Case 12e Booked by Someone", { status: "CLOSED", isActive: false, rejection: { closureType: "BOOKED_OUTER_SIDE", reason: "Booked by Someone" }, lastFollowUpOutcome: "BOOKED_OUTER_SIDE" }),
    "Booked by Someone",
    "Booked Outside",
  ]);
  expectations.push([
    "12f. Legacy Rejected (no specific reason)",
    addLead("Case 12f Legacy Rejected", { status: "CLOSED", isActive: false, rejection: { closureType: "REJECTED", reason: "Closed legacy" } }),
    "Rejected",
    "",
  ]);

  // 13. Reassigned lead with prior genuine interaction stays Connected & Discussed (NOT New Lead!)
  expectations.push([
    "13. Reassigned interacted lead",
    addLead(
      "Case 13 Reassigned",
      { assignedTo: salesBId, createdById: salesAId, currentStage: "FOLLOW_UP", lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: laterDate },
      { acts: [{ type: "CALL_ATTEMPT", performedBy: salesAId, outcome: "CONNECTED", note: "Initial discussion before transfer" }] },
    ),
    "Connected & Discussed",
    "Connected & Discussed",
  ]);

  // 14. Legacy numbered stage 02. Meeting Plan with active MEETING task
  expectations.push([
    "14. Legacy 02. Meeting Plan",
    addLead(
      "Case 14 Legacy Meeting Plan",
      { currentStage: "02. Meeting Plan", lastFollowUpOutcome: "MEETING_SCHEDULED", lastFollowUpAt: laterDate },
      { tasks: [{ purpose: "MEETING", status: "PENDING", followUpDate: "2027-01-03", followUpTime: "04:00 PM" }] },
    ),
    "Meeting Planned",
    "Meeting Agreed",
  ]);

  const origUserFind = User.find;
  const origEnqFind = Enquiry.find;
  const origEnqCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;

  try {
    invalidateUserDirectoryCache();
    (User as any).find = () => makeChain(() => users);
    (Enquiry as any).countDocuments = async (f: any) => enquiries.filter((d) => matchesMongo(d, f)).length;
    (Enquiry as any).find = (f: any) => makeChain(() => enquiries.filter((d) => matchesMongo(d, f)));
    (EnquiryActivity as any).find = (f: any) => makeChain(() => activities.filter((d) => matchesMongo(d, f)));
    (FollowUpTask as any).find = (f: any) => makeChain(() => tasks.filter((d) => matchesMongo(d, f)));

    // Authorization preserved: SALES still gets 403
    let salesDenied = false;
    try {
      await leadExportService.exportAllLeads(salesActor);
    } catch (err) {
      salesDenied = err instanceof LeadExportHttpError && err.statusCode === 403;
    }
    assert.ok(salesDenied, "SALES must remain forbidden (403) from exportAllLeads");
    pass("Authorized export scope preserved (SALES denied 403)");

    // Generate real binary .xlsx workbook and read back via SheetJS
    const result = await leadExportService.exportAllLeads(adminActor, {
      referenceNow: new Date("2026-12-30T12:00:00.000Z"),
    });
    assert.equal(result.exportedCount, expectations.length, "Exported row count must match eligible records");

    const wb = xlsx.read(result.buffer, { type: "buffer" });
    assert.deepEqual(wb.SheetNames, [ALL_LEADS_SHEET_NAME], "Worksheet name preserved");
    const ws = wb.Sheets[ALL_LEADS_SHEET_NAME];
    const aoa = xlsx.utils.sheet_to_json<any[]>(ws, { header: 1 });
    assert.deepEqual(aoa[0], [...ALL_LEADS_HEADERS], "Exact 30-column header order preserved");
    assert.equal(aoa[0][17], "Current Stage", "Column R (index 17) is Current Stage");
    assert.equal(aoa[0][20], "Latest Follow-up Outcome", "Column U (index 20) is Latest Follow-up Outcome");
    assert.equal(aoa.length, expectations.length + 1, "1 header row + exact data rows");
    pass("Workbook structure, worksheet name, 30-column headers & row count preserved");

    const rowByLeadId = new Map<string, any[]>();
    for (let r = 1; r < aoa.length; r += 1) {
      const stageCell = String(aoa[r][17] ?? "");
      assert.notEqual(stageCell, "Follow-up", `Row ${r} must NEVER export generic "Follow-up" as Current Stage`);
      assert.notEqual(stageCell, "Meeting Completed", `Row ${r} must export "Meeting Done", not "Meeting Completed"`);
      assert.notEqual(stageCell, "Site Visit Completed", `Row ${r} must export "Site Visit Done", not "Site Visit Completed"`);
      rowByLeadId.set(String(aoa[r][1]), aoa[r]);
    }
    pass("Zero generic 'Follow-up', 'Meeting Completed', or 'Site Visit Completed' cells in Column R");

    for (const [caseName, leadId, expectedStage, expectedOutcome] of expectations) {
      const row = rowByLeadId.get(leadId);
      assert.ok(row, `${caseName}: missing exported row for ${leadId}`);
      assert.equal(String(row[17] ?? ""), expectedStage, `${caseName}: Column R Current Stage mismatch`);
      assert.equal(String(row[20] ?? ""), expectedOutcome, `${caseName}: Column U Latest Follow-up Outcome mismatch`);
      pass(`${caseName} -> Col R="${expectedStage}", Col U="${expectedOutcome}"`);
    }

    console.log(`\nSummary: ${passed} passed, 0 failed\n`);
  } finally {
    (User as any).find = origUserFind;
    (Enquiry as any).find = origEnqFind;
    (Enquiry as any).countDocuments = origEnqCount;
    (EnquiryActivity as any).find = origActFind;
    (FollowUpTask as any).find = origTaskFind;
    invalidateUserDirectoryCache();
  }
}

runTests().catch((err) => {
  console.error("Excel Export Current Stage Sync suite FAILED:", err);
  process.exit(1);
});
