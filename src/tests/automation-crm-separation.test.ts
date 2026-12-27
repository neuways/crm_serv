/**
 * Isolated Regression Tests — Complete Separation of Automation Prospects from CRM Enquiries
 *
 * Uses in-memory mocks only (NO production MongoDB, NO live SerpApi, NO FCM notifications).
 */

import assert from "node:assert/strict";
import { Types } from "mongoose";
import * as xlsx from "xlsx";
import { Enquiry } from "../models/enquiry.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { AutomationProspect } from "../modules/lead-automation/models/automation-prospect.model.js";
import { leadImportService } from "../modules/lead-automation/services/lead-import.service.js";
import { leadAutomationService } from "../modules/lead-automation/services/lead-automation.service.js";
import {
  enquiryService,
  isUnconfirmedAutomationEnquiryDoc,
} from "../services/enquiry.service.js";
import { evaluateMigrationEligibility } from "../scripts/separate-automation-prospects.js";

async function runTests() {
  let passed = 0;
  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  }

  // Save originals to restore cleanly
  const origFindById = AutomationProspect.findById;
  const origFindOneAndUpdate = AutomationProspect.findOneAndUpdate;
  const origUpdateOne = AutomationProspect.updateOne;
  const origProspectFind = AutomationProspect.find;
  const origProspectCount = AutomationProspect.countDocuments;
  const origEnqCount = Enquiry.countDocuments;
  const origEnqFind = Enquiry.find;
  const origEnqFindOne = Enquiry.findOne;
  const origTaskFind = FollowUpTask.find;
  const origActivityFind = EnquiryActivity.find;
  const origDnc = (enquiryService as any).isMobileDncRestricted;

  try {
    // 1. Pool promotion creates ZERO CRM enquiries and marks inAutomationPool=true
    await test("01. Pool promotion never creates CRM Enquiry documents", async () => {
      const pid = new Types.ObjectId();
      const prospectDoc: any = {
        _id: pid,
        businessName: "Apex Textiles",
        normalizedPhone: "+919876543210",
        importStatus: "ELIGIBLE",
        verificationStatus: "UNVERIFIED",
        leadType: "RAW_BUSINESS_CONTACT",
        inAutomationPool: false,
        conversionStatus: "UNCONVERTED",
        crmLeadId: null,
      };
      let updatedPayload: any = null;
      (AutomationProspect as any).findById = async () => prospectDoc;
      (AutomationProspect as any).findOneAndUpdate = async (_filter: any, _update: any) => {
        return { ...prospectDoc };
      };
      (AutomationProspect as any).updateOne = async (_filter: any, update: any) => {
        updatedPayload = update;
        return { modifiedCount: 1 };
      };
      (enquiryService as any).isMobileDncRestricted = async () => false;
      (Enquiry as any).findOne = () => ({
        select: () => ({
          lean: async () => null,
        }),
      });
      let createCalled = false;
      (Enquiry as any).create = async () => {
        createCalled = true;
        throw new Error("Enquiry.create must never be called!");
      };

      const res = await leadImportService.importProspectById(pid.toString());
      assert.equal(res.outcome, "IMPORTED");
      assert.equal(res.addedToPool, true);
      assert.equal(createCalled, false);
      assert.equal(updatedPayload.$set.inAutomationPool, true);
      assert.equal(updatedPayload.$set.importStatus, "ELIGIBLE");
    });

    // 2. DNC blocked prospect is excluded from pool promotion
    await test("02. DNC restricted contact is blocked from Automation Leads pool", async () => {
      const pid = new Types.ObjectId();
      const prospectDoc: any = {
        _id: pid,
        businessName: "DNC Business",
        normalizedPhone: "+919999888877",
        importStatus: "ELIGIBLE",
        leadType: "RAW_BUSINESS_CONTACT",
        inAutomationPool: false,
      };
      (AutomationProspect as any).findById = async () => prospectDoc;
      (AutomationProspect as any).findOneAndUpdate = async () => ({ ...prospectDoc });
      (enquiryService as any).isMobileDncRestricted = async () => true;
      (AutomationProspect as any).updateOne = async () => ({ modifiedCount: 1 });

      const res = await leadImportService.importProspectById(pid.toString());
      assert.equal(res.outcome, "DNC_BLOCKED");
    });

    // 3. Hard guard blocks legacy createAutomationUnassignedEnquiry
    await test("03. Legacy createAutomationUnassignedEnquiry is hard-blocked", async () => {
      const res = await enquiryService.createAutomationUnassignedEnquiry({
        businessName: "Legacy Auto Corp",
        mobile: "9876500001",
        source: "SerpApi",
        automationMetadata: {
          provider: "serpapi",
          searchEngine: "Google Maps",
        },
      });
      assert.equal(res.success, false);
      assert.equal(res.statusCode, 403);
      assert.equal((res as any).responseCode, "AUTOMATION_SEPARATION_ENFORCED");
    });

    // 4. Unconfirmed automation doc vs genuinely assigned automation-origin CRM lead
    await test("04. Unconfirmed automation excluded while assigned/converted automation-origin preserved", () => {
      const unconfirmed = {
        leadOrigin: "AUTOMATION",
        assignedTo: null,
        lastFollowUpAt: null,
        dealDone: { isConfirmed: false },
      };
      const assignedAutoOrigin = {
        leadOrigin: "AUTOMATION",
        assignedTo: new Types.ObjectId(),
        lastFollowUpAt: null,
        dealDone: { isConfirmed: false },
      };
      const interactedAutoOrigin = {
        leadOrigin: "AUTOMATION",
        assignedTo: null,
        lastFollowUpAt: new Date(),
        dealDone: { isConfirmed: false },
      };
      const manualUnassigned = {
        leadOrigin: "MANUAL",
        assignedTo: null,
        lastFollowUpAt: null,
      };
      assert.equal(isUnconfirmedAutomationEnquiryDoc(unconfirmed), true);
      assert.equal(isUnconfirmedAutomationEnquiryDoc(assignedAutoOrigin), false);
      assert.equal(isUnconfirmedAutomationEnquiryDoc(interactedAutoOrigin), false);
      assert.equal(isUnconfirmedAutomationEnquiryDoc(manualUnassigned), false);
    });

    // 5. Excel export stores phone as text cell (`t: "s"`) and protects against formula injection
    await test("05. Excel export preserves phone numbers as text and neutralizes formula injection", async () => {
      const sampleRows = [
        {
          _id: new Types.ObjectId(),
          businessName: "=CMD|' /C calc'!A0",
          originalPhone: "+919876543210",
          normalizedPhone: "+919876543210",
          email: "info@example.com",
          businessCategory: "Jewellery",
          businessLocality: "Sector 18",
          city: "Noida",
          state: "UP",
          businessAddress: "+Plot 12, Noida",
          website: "https://example.com",
          searchEngineLabel: "Google Maps",
          provider: "serpapi",
          fetchedAt: new Date("2026-01-15T06:00:00Z"),
          importStatus: "ELIGIBLE",
          inAutomationPool: true,
          conversionStatus: "UNCONVERTED",
        },
      ];
      (AutomationProspect as any).find = () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => sampleRows,
          }),
        }),
      });

      const { buffer, exportedCount } = await leadAutomationService.exportCallingPoolExcel({
        scope: "all",
      });
      assert.equal(exportedCount, 1);

      const wb = xlsx.read(buffer, { type: "buffer" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      assert.equal(ws["B2"].v, "'=CMD|' /C calc'!A0");
      assert.equal(ws["G2"].v, "'+Plot 12, Noida");
      assert.equal(ws["C2"].t, "s");
      assert.equal(ws["C2"].v, "+919876543210");
      assert.equal(ws["A1"].v, "Serial Number");
      assert.equal(ws["C1"].v, "Mobile Number");
      assert.equal(ws["K1"].v, "Fetched Date");
    });

    // 6. Print data strictly excludes DNC, rejected, and converted records
    await test("06. Print data excludes DNC, rejected, and converted records", async () => {
      const sampleRows = [
        {
          _id: new Types.ObjectId(),
          businessName: "Eligible Store",
          originalPhone: "+919811111111",
          importStatus: "ELIGIBLE",
          verificationStatus: "UNVERIFIED",
          conversionStatus: "UNCONVERTED",
          inAutomationPool: true,
        },
        {
          _id: new Types.ObjectId(),
          businessName: "Converted Store",
          originalPhone: "+919822222222",
          importStatus: "ELIGIBLE",
          verificationStatus: "UNVERIFIED",
          conversionStatus: "CONVERTED",
          inAutomationPool: true,
        },
        {
          _id: new Types.ObjectId(),
          businessName: "DNC Store",
          originalPhone: "+919833333333",
          importStatus: "DNC_BLOCKED",
          verificationStatus: "UNVERIFIED",
          conversionStatus: "UNCONVERTED",
          inAutomationPool: true,
        },
        {
          _id: new Types.ObjectId(),
          businessName: "Rejected Store",
          originalPhone: "+919844444444",
          importStatus: "ELIGIBLE",
          verificationStatus: "REJECTED",
          conversionStatus: "UNCONVERTED",
          inAutomationPool: true,
        },
      ];
      (AutomationProspect as any).find = () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => sampleRows,
          }),
        }),
      });

      const printData = await leadAutomationService.getCallingPoolPrintData({
        scope: "filtered",
      });
      assert.equal(printData.total, 1);
      assert.equal(printData.items[0].businessName, "Eligible Store");
    });

    // 7. Calling pool count stays completely independent of CRM Enquiries
    await test("07. Calling pool counts query AutomationProspect only", async () => {
      let enqCountCalled = false;
      (Enquiry as any).countDocuments = async () => {
        enqCountCalled = true;
        return 999;
      };
      let call = 0;
      (AutomationProspect as any).countDocuments = async () => {
        call++;
        return call === 1 ? 181 : 5;
      };
      const counts = await leadAutomationService.getCallingPoolCount();
      assert.equal(enqCountCalled, false);
      assert.equal(counts.unconverted, 181);
      assert.equal(counts.converted, 5);
      assert.equal(counts.total, 186);
    });

    // 8. Migration eligibility strictly protects genuine records & catches ambiguous records
    await test("08. Migration eligibility protects assigned, interacted, edited, and ambiguous records", () => {
      const baseAuto = {
        leadOrigin: "AUTOMATION",
        source: "SerpApi",
        assignedTo: null,
        normalizedMobile: "+919876543210",
        currentStage: "FOLLOW_UP",
        status: "ACTIVE",
        unassignedReason: "Lead automation — pending manual Admin assignment",
      };
      assert.equal(
        evaluateMigrationEligibility({
          enquiry: baseAuto,
          assignmentHistoryCount: 0,
          genuineActivityCount: 0,
          nonInitialTaskCount: 0,
        }).eligible,
        true,
      );
      assert.equal(
        evaluateMigrationEligibility({
          enquiry: { ...baseAuto, assignedTo: new Types.ObjectId() },
          assignmentHistoryCount: 0,
          genuineActivityCount: 0,
          nonInitialTaskCount: 0,
        }).category,
        "PROTECTED_ASSIGNED",
      );
      assert.equal(
        evaluateMigrationEligibility({
          enquiry: baseAuto,
          assignmentHistoryCount: 1,
          genuineActivityCount: 0,
          nonInitialTaskCount: 0,
        }).category,
        "PROTECTED_HISTORY_ASSIGNED",
      );
      assert.equal(
        evaluateMigrationEligibility({
          enquiry: baseAuto,
          assignmentHistoryCount: 0,
          genuineActivityCount: 2,
          nonInitialTaskCount: 0,
        }).category,
        "PROTECTED_INTERACTION",
      );
      assert.equal(
        evaluateMigrationEligibility({
          enquiry: { ...baseAuto, projectName: "ATS Greens" },
          assignmentHistoryCount: 0,
          genuineActivityCount: 0,
          nonInitialTaskCount: 0,
        }).category,
        "PROTECTED_MANUAL_EDIT",
      );
      assert.equal(
        evaluateMigrationEligibility({
          enquiry: { ...baseAuto, currentStage: "MEETING_PLAN" },
          assignmentHistoryCount: 0,
          genuineActivityCount: 0,
          nonInitialTaskCount: 0,
        }).category,
        "PROTECTED_WORKFLOW_PROGRESS",
      );
      assert.equal(
        evaluateMigrationEligibility({
          enquiry: { ...baseAuto, dealDone: { isConfirmed: true } },
          assignmentHistoryCount: 0,
          genuineActivityCount: 0,
          nonInitialTaskCount: 0,
        }).category,
        "PROTECTED_DEAL_OR_CLOSURE",
      );
      assert.equal(
        evaluateMigrationEligibility({
          enquiry: { ...baseAuto, normalizedMobile: "", mobile: "" },
          assignmentHistoryCount: 0,
          genuineActivityCount: 0,
          nonInitialTaskCount: 0,
        }).category,
        "AMBIGUOUS_MISSING_PHONE",
      );
    });

    // 9. New Leads listing strictly excludes unconfirmed automation contacts while keeping manual, bulk & assigned/converted CRM leads
    await test("09. listEnquiries(newLeadsOnly=true) excludes unconfirmed SerpApi contacts and matches pagination total", async () => {
      const adminId = new Types.ObjectId();
      const salesId = new Types.ObjectId();
      const now = new Date();
      const makeDoc = (overrides: Record<string, any>) => ({
        _id: new Types.ObjectId(),
        status: "ACTIVE",
        isActive: true,
        currentStage: "FOLLOW_UP",
        assignedTo: salesId,
        lastFollowUpAt: null,
        lastFollowUpOutcome: null,
        dealDone: { isConfirmed: false },
        createdAt: now,
        updatedAt: now,
        ...overrides,
      });

      const manualDocs = Array.from({ length: 10 }, (_, i) =>
        makeDoc({ name: `Manual Lead ${i + 1}`, leadOrigin: "MANUAL" }),
      );
      const bulkDocs = Array.from({ length: 5 }, (_, i) =>
        makeDoc({
          name: `Bulk Lead ${i + 1}`,
          leadOrigin: "MANUAL",
          importId: "bulk_batch_1",
        }),
      );
      const unconfirmedAutoDocs = Array.from({ length: 20 }, (_, i) =>
        makeDoc({
          name: `SerpApi Business ${i + 1}`,
          leadOrigin: "AUTOMATION",
          source: "SerpApi",
          assignedTo: null,
          unassignedReason: "Lead automation — pending manual Admin assignment",
          automationMetadata: {
            provider: "serpapi",
            searchEngine: i % 2 === 0 ? "Google Maps" : "Google Search",
          },
        }),
      );
      const convertedAssignedAutoDoc = makeDoc({
        name: "Converted Auto Customer",
        leadOrigin: "AUTOMATION",
        source: "SerpApi",
        assignedTo: salesId,
      });

      const dataset = [
        ...manualDocs,
        ...bulkDocs,
        ...unconfirmedAutoDocs,
        convertedAssignedAutoDoc,
      ];

      (Enquiry as any).find = (filter: Record<string, any>) => {
        const filterDocs = () => {
          if (Array.isArray(filter?._id?.$in)) {
            const allowed = new Set(filter._id.$in.map((x: any) => String(x)));
            return dataset.filter((d) => allowed.has(String(d._id)));
          }
          return dataset;
        };
        const obj: any = {
          select: () => obj,
          populate: () => obj,
          sort: () => obj,
          skip: (n: number) => ({
            limit: (l: number) => ({
              lean: async () => filterDocs().slice(n, n + l),
              then: (resolve: any, reject: any) =>
                Promise.resolve(filterDocs().slice(n, n + l)).then(resolve, reject),
            }),
            then: (resolve: any, reject: any) =>
              Promise.resolve(filterDocs().slice(n)).then(resolve, reject),
          }),
          limit: (l: number) => ({
            lean: async () => filterDocs().slice(0, l),
          }),
          lean: async () => filterDocs(),
          then: (resolve: any, reject: any) =>
            Promise.resolve(filterDocs()).then(resolve, reject),
        };
        return obj;
      };
      (Enquiry as any).countDocuments = async (filter: Record<string, any>) => {
        if (Array.isArray(filter?._id?.$in)) {
          return filter._id.$in.length;
        }
        return dataset.length;
      };
      (FollowUpTask as any).find = () => {
        const emptyObj: any = {
          sort: () => emptyObj,
          select: () => emptyObj,
          lean: async () => [],
          then: (resolve: any, reject: any) => Promise.resolve([]).then(resolve, reject),
        };
        return emptyObj;
      };
      (EnquiryActivity as any).find = () => {
        const emptyObj: any = {
          sort: () => emptyObj,
          select: () => emptyObj,
          lean: async () => [],
          then: (resolve: any, reject: any) => Promise.resolve([]).then(resolve, reject),
        };
        return emptyObj;
      };

      const res = await enquiryService.listEnquiries(
        {
          newLeadsOnly: true,
          status: "ACTIVE",
          excludeCompletedDeals: true,
          page: 1,
          limit: 100,
        },
        { id: adminId.toString(), email: "admin@neuways.com", role: "ADMIN", name: "Admin" },
      );

      assert.equal(res.success, true);
      assert.equal(res.pagination.total, 16); // 10 manual + 5 bulk + 1 assigned/converted auto-origin
      assert.equal(res.enquiries.length, 16);
      assert.equal(
        res.enquiries.some((e: any) => e.name.startsWith("SerpApi Business")),
        false,
      );
      assert.equal(
        res.enquiries.some((e: any) => e.name === "Converted Auto Customer"),
        true,
      );
    });

    // 10. isEnquiryUnprocessedForNewLeads directly blocks unconfirmed automation contacts
    await test("10. isEnquiryUnprocessedForNewLeads blocks unconfirmed automation but allows genuine leads", () => {
      const check = (enquiryService as any).isEnquiryUnprocessedForNewLeads.bind(
        enquiryService,
      );
      const unconfirmedAuto = {
        status: "ACTIVE",
        isActive: true,
        currentStage: "FOLLOW_UP",
        assignedTo: null,
        leadOrigin: "AUTOMATION",
        source: "SerpApi",
        unassignedReason: "Lead automation — pending manual Admin assignment",
      };
      const genuineManual = {
        status: "ACTIVE",
        isActive: true,
        currentStage: "FOLLOW_UP",
        assignedTo: new Types.ObjectId(),
        leadOrigin: "MANUAL",
      };
      const convertedAssigned = {
        status: "ACTIVE",
        isActive: true,
        currentStage: "FOLLOW_UP",
        assignedTo: new Types.ObjectId(),
        leadOrigin: "AUTOMATION",
        source: "SerpApi",
      };
      assert.equal(check(unconfirmedAuto), false);
      assert.equal(check(genuineManual), true);
      assert.equal(check(convertedAssigned), true);
    });

    console.log(`\nALL ${passed} AUTOMATION-CRM SEPARATION TESTS PASSED.`);
  } finally {
    (AutomationProspect as any).findById = origFindById;
    (AutomationProspect as any).findOneAndUpdate = origFindOneAndUpdate;
    (AutomationProspect as any).updateOne = origUpdateOne;
    (AutomationProspect as any).find = origProspectFind;
    (AutomationProspect as any).countDocuments = origProspectCount;
    (Enquiry as any).countDocuments = origEnqCount;
    (Enquiry as any).find = origEnqFind;
    (Enquiry as any).findOne = origEnqFindOne;
    (FollowUpTask as any).find = origTaskFind;
    (EnquiryActivity as any).find = origActivityFind;
    (enquiryService as any).isMobileDncRestricted = origDnc;
  }
}

runTests().catch((err) => {
  console.error("Test suite failed:", err);
  process.exit(1);
});
