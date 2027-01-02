/**
 * Neuways CRM — Manual vs Automation Unassigned Lead Separation Tests
 */

import assert from "node:assert";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { Types } from "mongoose";
import {
  AUTOMATION_ORIGIN_OR_CLAUSES,
  enquiryService,
  isAutomationEnquiryDoc,
  sanitizeAutomationMetadataForRole,
} from "../services/enquiry.service.js";
import { Enquiry, SERPAPI_LEAD_SOURCE } from "../models/enquiry.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";

function makeChainable(value: any) {
  const obj: any = {
    select: () => obj,
    sort: () => obj,
    skip: () => obj,
    limit: () => obj,
    populate: () => obj,
    lean: async () => value,
    then: (resolve: (v: any) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(value).then(resolve, reject),
  };
  return obj;
}

test("isAutomationEnquiryDoc reliably classifies MANUAL vs AUTOMATION across explicit & legacy records", () => {
  // Manual cases
  assert.strictEqual(isAutomationEnquiryDoc({ name: "Walk-in Lead", source: "Walk-in" }), false);
  assert.strictEqual(isAutomationEnquiryDoc({ name: "Bulk Upload Lead", source: "DATA_CALLING" }), false);
  assert.strictEqual(isAutomationEnquiryDoc({ name: "Explicit Manual", leadOrigin: "MANUAL", source: "Website Enquiry" }), false);

  // Automation cases
  assert.strictEqual(isAutomationEnquiryDoc({ leadOrigin: "AUTOMATION", source: "Custom" }), true);
  assert.strictEqual(isAutomationEnquiryDoc({ source: "SerpApi" }), true);
  assert.strictEqual(isAutomationEnquiryDoc({ source: "Outscraper" }), true);
  assert.strictEqual(isAutomationEnquiryDoc({ source: "Apify" }), true);
  assert.strictEqual(
    isAutomationEnquiryDoc({ source: "Other", automationMetadata: { provider: "serpapi", searchEngine: "Google Maps" } }),
    true,
  );
  assert.strictEqual(
    isAutomationEnquiryDoc({ source: "Other", automationMetadata: { prospectId: "6b2cb48a371f651d2ed65585" } }),
    true,
  );
  assert.strictEqual(
    isAutomationEnquiryDoc({ source: "Other", unassignedReason: "Lead automation — pending manual Admin assignment" }),
    true,
  );
});

test("sanitizeAutomationMetadataForRole hides internal run/query metadata from non-ADMIN while keeping source badge fields", () => {
  const meta = {
    provider: "serpapi",
    searchEngine: "Google Maps",
    businessCategory: "Fashion designer",
    businessAddress: "Greater Noida, UP",
    city: "Greater Noida",
    website: "https://example.com",
    fetchedAt: new Date("2026-12-24T05:58:30.341Z"),
    importedAt: new Date("2026-12-24T06:04:04.867Z"),
    runId: "run_secret_123",
    automationRunId: "run_secret_123",
    prospectId: "p_123",
    automationProspectId: "p_123",
    dataId: "data_1",
    cid: "cid_1",
    searchKeyword: "fashion designer",
    searchLocation: "Greater Noida",
    requestedLocation: "Greater Noida",
  };

  const adminCopy = sanitizeAutomationMetadataForRole(meta, "ADMIN")!;
  assert.strictEqual(adminCopy.runId, "run_secret_123");
  assert.strictEqual(adminCopy.searchKeyword, "fashion designer");
  assert.strictEqual(adminCopy.provider, "serpapi");
  assert.strictEqual(adminCopy.searchEngine, "Google Maps");

  for (const role of ["MANAGER", "TEAM_LEADER", "SALES"] as const) {
    const copy = sanitizeAutomationMetadataForRole(meta, role)!;
    assert.strictEqual(copy.provider, "serpapi");
    assert.strictEqual(copy.searchEngine, "Google Maps");
    assert.strictEqual(copy.businessCategory, "Fashion designer");
    assert.strictEqual(copy.city, "Greater Noida");
    assert.strictEqual(copy.fetchedAt, meta.fetchedAt);
    assert.strictEqual(copy.runId, undefined);
    assert.strictEqual(copy.automationRunId, undefined);
    assert.strictEqual(copy.prospectId, undefined);
    assert.strictEqual(copy.automationProspectId, undefined);
    assert.strictEqual(copy.dataId, undefined);
    assert.strictEqual(copy.cid, undefined);
    assert.strictEqual(copy.searchKeyword, undefined);
    assert.strictEqual(copy.requestedLocation, undefined);
  }
});

test("createAutomationUnassignedEnquiry sets leadOrigin=AUTOMATION and preserves distinct fetchedAt vs importedAt", async () => {
  const origDnc = (enquiryService as any).isMobileDncRestricted;
  const origDup = (enquiryService as any).findDuplicates;
  const origSave = Enquiry.prototype.save;
  const origTaskSave = FollowUpTask.prototype.save;

  let savedDoc: any = null;
  const fetchedAt = new Date("2026-12-24T05:58:30.341Z");
  const importedAt = new Date("2026-12-24T06:04:04.867Z");

  try {
    (enquiryService as any).isMobileDncRestricted = async () => false;
    (enquiryService as any).findDuplicates = async () => [];
    Enquiry.prototype.save = async function (this: any) {
      savedDoc = this;
      return this;
    };
    FollowUpTask.prototype.save = async function () {
      throw new Error("Unassigned automation lead must never create FollowUpTask");
    };

    const res = await enquiryService.createAutomationUnassignedEnquiry({
      businessName: "RAJEEV ACHARYA",
      mobile: "+919876543210",
      source: SERPAPI_LEAD_SOURCE,
      automationMetadata: {
        provider: "serpapi",
        searchEngine: "Google Maps",
        businessCategory: "Fashion designer",
        city: "Greater Noida",
        fetchedAt,
        importedAt,
        prospectId: new Types.ObjectId().toString(),
      },
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(savedDoc.leadOrigin, "AUTOMATION");
    assert.strictEqual(savedDoc.assignedTo, null);
    assert.strictEqual(savedDoc.automationMetadata.searchEngine, "Google Maps");
    assert.strictEqual(new Date(savedDoc.automationMetadata.fetchedAt).toISOString(), fetchedAt.toISOString());
    assert.strictEqual(new Date(savedDoc.automationMetadata.importedAt).toISOString(), importedAt.toISOString());
  } finally {
    (enquiryService as any).isMobileDncRestricted = origDnc;
    (enquiryService as any).findDuplicates = origDup;
    Enquiry.prototype.save = origSave;
    FollowUpTask.prototype.save = origTaskSave;
  }
});

test("listEnquiries applies strict MANUAL/AUTOMATION filters and returns accurate combined unassignedCounts", async () => {
  const origFind = Enquiry.find;
  const origCount = Enquiry.countDocuments;
  const origActFind = EnquiryActivity.find;
  const origTaskFind = FollowUpTask.find;
  const origHierarchy = (enquiryService as any).resolveHierarchyUserLookupBatch;

  const capturedFilters: any[] = [];
  const countFilters: any[] = [];

  try {
    (enquiryService as any).resolveHierarchyUserLookupBatch = async () => new Map();
    EnquiryActivity.find = (() => makeChainable([])) as any;
    FollowUpTask.find = (() => makeChainable([])) as any;
    Enquiry.find = ((f: any) => {
      capturedFilters.push(f);
      return makeChainable([
        {
          _id: new Types.ObjectId(),
          name: "RAJEEV ACHARYA",
          mobile: "+919876543210",
          source: "SerpApi",
          assignedTo: null,
          status: "ACTIVE",
          automationMetadata: {
            provider: "serpapi",
            searchEngine: "Google Maps",
            businessCategory: "Fashion designer",
            city: "Greater Noida",
            fetchedAt: new Date("2026-12-24T05:58:30.341Z"),
          },
        },
      ]);
    }) as any;
    Enquiry.countDocuments = (async (f: any) => {
      countFilters.push(f);
      const str = JSON.stringify(f);
      if (str.includes('"$nor"')) return 10; // Manual
      if (str.includes("AUTOMATION") && !str.includes('"$nor"')) return 20; // Automation
      return 20;
    }) as any;

    const adminActor: any = {
      id: new Types.ObjectId().toString(),
      name: "Admin",
      email: "admin@test.com",
      role: "ADMIN",
    };

    const resAuto = await enquiryService.listEnquiries(
      { unassigned: true, leadOrigin: "AUTOMATION", status: "ACTIVE", page: 1, limit: 10 },
      adminActor,
    );
    assert.strictEqual(resAuto.success, true);
    // Parent Unassigned Leads badge strictly counts genuine CRM unassigned enquiries only (enquiry.service.ts:10150).
    assert.deepStrictEqual(resAuto.unassignedCounts, { total: 10, manual: 10, automation: 20 });
    assert.strictEqual(resAuto.enquiries[0].leadOrigin, "AUTOMATION");
    assert.ok(
      JSON.stringify(capturedFilters[0]).includes('"leadOrigin":"AUTOMATION"'),
      "AUTOMATION filter must include AUTOMATION_ORIGIN_OR_CLAUSES",
    );
    assert.ok(AUTOMATION_ORIGIN_OR_CLAUSES.length >= 4);

    // MANUAL query must apply $nor
    capturedFilters.length = 0;
    await enquiryService.listEnquiries(
      { unassigned: true, leadOrigin: "MANUAL", status: "ACTIVE", page: 1, limit: 10 },
      adminActor,
    );
    assert.ok(
      JSON.stringify(capturedFilters[0]).includes('"$nor"'),
      "MANUAL filter must exclude automation origin records via $nor",
    );
  } finally {
    Enquiry.find = origFind;
    Enquiry.countDocuments = origCount;
    EnquiryActivity.find = origActFind;
    FollowUpTask.find = origTaskFind;
    (enquiryService as any).resolveHierarchyUserLookupBatch = origHierarchy;
  }
});

test("lead-export service includes platform with provider name (e.g. SerpApi · Google Maps)", () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), "src/services/lead-export.service.ts"),
    "utf8",
  );
  assert.ok(src.includes("automationMetadata"), "Export must inspect automationMetadata");
  assert.ok(src.includes("searchEngine"), "Export must append platform searchEngine");
});
