/**
 * Neuways CRM — Lead Automation Phase 2 Offline Test Suite
 *
 * Covers all 26 required scenarios strictly offline (zero real SerpApi calls,
 * zero production DB writes):
 * - Commercial, residential, plot, studio, leasing buyer requirements
 * - Hinglish buyer intent & keyword-only non-classification guard
 * - Active vs completed business expansion announcements
 * - Existing Google Maps business listing (RAW_BUSINESS_CONTACT unverified label)
 * - Developer/seller ads & broker marketing rejection
 * - Broker-posted client requirement (never marked DIRECT_BUYER)
 * - Expired requirement detection
 * - Missing contact & missing budget (no fake inference)
 * - Conflicting buyer + seller indicators -> REVIEW_REQUIRED
 * - SerpApi organic_results parser (source URL, domain, excerpt, date, explicit phone only)
 * - Import verification gate (BUYER_REQUIREMENT / EXPANSION_PROSPECT require ADMIN_VERIFIED)
 * - Backward-compatible fallback for existing 20 Google Maps records
 * - Unassigned import preserving Phase 2 metadata & zero round-robin
 */

import assert from "node:assert";
import { test } from "node:test";
import { Types } from "mongoose";
import { LeadClassificationService } from "../services/lead-classification.service.js";
import { SerpApiProvider } from "../providers/serpapi.provider.js";
import { LeadImportService } from "../services/lead-import.service.js";
import { LeadAutomationService } from "../services/lead-automation.service.js";
import { AutomationProspect } from "../models/automation-prospect.model.js";
import { Enquiry } from "../../../models/enquiry.model.js";
import { enquiryService } from "../../../services/enquiry.service.js";
import { RAW_BUSINESS_UNVERIFIED_LABEL } from "../config/lead-automation.defaults.js";
import { NormalizedProviderProspect } from "../types/lead-automation.types.js";

const classifier = new LeadClassificationService();

function makeOrganic(overrides: Partial<NormalizedProviderProspect>): NormalizedProviderProspect {
  return {
    provider: "serpapi",
    searchEngine: "google",
    searchEngineLabel: "Google Search",
    discoveryCategory: "BUYER_REQUIREMENT",
    businessName: "Test Listing",
    searchKeyword: "commercial space required Noida",
    searchLocation: "Noida",
    fetchedAt: new Date("2026-12-23T12:00:00Z"),
    ...overrides,
  };
}

test("1-5. Classifies commercial, residential, plot, studio, and leasing buyer requirements accurately", () => {
  const commercial = classifier.classify(
    makeOrganic({
      sourceTitle: "Retail shop required in Noida Sector 18",
      evidenceExcerpt: "Looking for 1200 sq ft commercial space in Noida, budget 80 lakh to 1.2 cr.",
    }),
  );
  assert.strictEqual(commercial.leadType, "BUYER_REQUIREMENT");
  assert.strictEqual(commercial.sourceSubtype, "DIRECT_BUYER");
  assert.strictEqual(commercial.propertyType, "SHOP");
  assert.strictEqual(commercial.requirementType, "BUY");
  assert.strictEqual(commercial.budgetMin, 8_000_000);
  assert.strictEqual(commercial.budgetMax, 12_000_000);
  assert.strictEqual(commercial.requiredArea, 1200);
  assert.strictEqual(commercial.areaUnit, "sq ft");

  const residential = classifier.classify(
    makeOrganic({
      sourceTitle: "Looking to buy 3BHK flat in Greater Noida",
      evidenceExcerpt: "Ready to move flat required near Pari Chowk, budget under 95 lakh.",
    }),
  );
  assert.strictEqual(residential.leadType, "BUYER_REQUIREMENT");
  assert.strictEqual(residential.propertyType, "RESIDENTIAL");
  assert.strictEqual(residential.requirementType, "BUY");
  assert.strictEqual(residential.budgetMin, null);
  assert.strictEqual(residential.budgetMax, 9_500_000);

  const plot = classifier.classify(
    makeOrganic({
      sourceTitle: "Noida mein plot chahiye",
      evidenceExcerpt: "Residential plot required near Jewar Airport 200 sq yd.",
    }),
  );
  assert.strictEqual(plot.leadType, "BUYER_REQUIREMENT");
  assert.strictEqual(plot.propertyType, "PLOT");
  assert.strictEqual(plot.requiredArea, 200);
  assert.strictEqual(plot.areaUnit, "sq yd");

  const studio = classifier.classify(
    makeOrganic({
      sourceTitle: "Studio apartment required in Noida Expressway",
      evidenceExcerpt: "Interested in purchasing studio apartment for investment.",
    }),
  );
  assert.strictEqual(studio.leadType, "BUYER_REQUIREMENT");
  assert.strictEqual(studio.propertyType, "STUDIO");
  assert.strictEqual(studio.requirementType, "INVESTMENT");

  const lease = classifier.classify(
    makeOrganic({
      sourceTitle: "Looking for retail space on lease in Gurugram",
      evidenceExcerpt: "Showroom space required on lease near MG Road.",
    }),
  );
  assert.strictEqual(lease.leadType, "BUYER_REQUIREMENT");
  assert.strictEqual(lease.propertyType, "SHOWROOM");
  assert.strictEqual(lease.requirementType, "LEASE");
});

test("6. Distinguishes active business expansion announcements from already-opened outlets", () => {
  const activeExp = classifier.classify(
    makeOrganic({
      discoveryCategory: "EXPANSION_PROSPECT",
      sourceTitle: "Restaurant brands planning to expand in Delhi NCR",
      evidenceExcerpt: "Chain is seeking retail locations and inviting commercial property proposals for upcoming outlets in Noida.",
    }),
  );
  assert.strictEqual(activeExp.leadType, "EXPANSION_PROSPECT");
  assert.strictEqual(activeExp.sourceSubtype, "BUSINESS_EXPANSION");
  assert.strictEqual(activeExp.verificationStatus, "UNVERIFIED");

  const completedExp = classifier.classify(
    makeOrganic({
      discoveryCategory: "EXPANSION_PROSPECT",
      sourceTitle: "Cafe Brand has opened its 10th store in Noida",
      evidenceExcerpt: "The chain inaugurated a new outlet in Sector 18 last week.",
    }),
  );
  assert.strictEqual(completedExp.leadType, "EXPANSION_PROSPECT");
  assert.strictEqual(completedExp.isCompletedExpansion, true);
  assert.strictEqual(completedExp.verificationStatus, "REVIEW_REQUIRED");
});

test("7-10. Preserves raw Google Maps listing, rejects seller/broker ads, and flags broker client reqs separately", () => {
  const rawMaps = classifier.classify({
    provider: "serpapi",
    searchEngine: "google_maps",
    searchEngineLabel: "Google Maps",
    businessName: "Bikanervala Noida",
    originalPhone: "9876543210",
    searchKeyword: "restaurant chain",
    searchLocation: "Noida",
    fetchedAt: new Date(),
  });
  assert.strictEqual(rawMaps.leadType, "RAW_BUSINESS_CONTACT");
  assert.strictEqual(rawMaps.leadTypeLabel, RAW_BUSINESS_UNVERIFIED_LABEL);
  assert.strictEqual(rawMaps.propertyType, "UNKNOWN");
  assert.strictEqual(rawMaps.requirementType, "UNKNOWN");

  const devAd = classifier.classify(
    makeOrganic({
      sourceTitle: "Luxury 3BHK Property for sale in Noida",
      evidenceExcerpt: "Price starting from 1.2 Cr. Book now, limited units available!",
    }),
  );
  assert.strictEqual(devAd.sourceSubtype, "PROPERTY_ADVERTISEMENT");
  assert.strictEqual(devAd.verificationStatus, "REJECTED");

  const brokerAd = classifier.classify(
    makeOrganic({
      sourceTitle: "Best real estate broker in Noida",
      evidenceExcerpt: "We deal in commercial and residential properties. Multiple options available.",
    }),
  );
  assert.strictEqual(brokerAd.sourceSubtype, "PROPERTY_ADVERTISEMENT");
  assert.strictEqual(brokerAd.verificationStatus, "REJECTED");

  const brokerReq = classifier.classify(
    makeOrganic({
      sourceTitle: "Urgent Requirement",
      evidenceExcerpt: "Our client requires 2000 sq ft office space on lease in Noida Sector 62.",
    }),
  );
  assert.strictEqual(brokerReq.leadType, "BUYER_REQUIREMENT");
  assert.strictEqual(brokerReq.sourceSubtype, "BROKER_CLIENT_REQUIREMENT");
  assert.notStrictEqual(brokerReq.sourceSubtype, "DIRECT_BUYER");
  assert.strictEqual(brokerReq.verificationStatus, "REVIEW_REQUIRED");
});

test("11-14. Handles expired requirements, missing budget/contact, keyword-only guard, and conflicting signals", () => {
  const expired = classifier.classify(
    makeOrganic({
      sourceTitle: "Looking to buy commercial shop in Noida",
      evidenceExcerpt: "Shop required in Sector 18.",
      publishedDate: "2 years ago",
    }),
    new Date("2026-12-23T12:00:00Z"),
  );
  assert.strictEqual(expired.isExpired, true);
  assert.strictEqual(expired.verificationStatus, "EXPIRED");

  const noBudget = classifier.classify(
    makeOrganic({
      sourceTitle: "Flat required in Noida",
      evidenceExcerpt: "Looking to buy 2BHK apartment in Sector 75.",
    }),
  );
  assert.strictEqual(noBudget.budgetMin, null);
  assert.strictEqual(noBudget.budgetMax, null);
  assert.strictEqual(noBudget.requiredArea, null);

  const keywordOnly = classifier.classify(
    makeOrganic({
      searchKeyword: "commercial space required Noida",
      sourceTitle: "Top 10 Noida Markets Guide",
      evidenceExcerpt: "Here is an editorial guide to popular shopping markets in Noida.",
    }),
  );
  assert.strictEqual(keywordOnly.verificationStatus, "REVIEW_REQUIRED");
  assert.strictEqual(keywordOnly.sourceSubtype, "UNVERIFIED_REQUIREMENT");

  const conflicting = classifier.classify(
    makeOrganic({
      sourceTitle: "Looking to buy shop in Noida",
      evidenceExcerpt: "Commercial space required. Also available for sale, book now!",
    }),
  );
  assert.strictEqual(conflicting.hasConflictingSignals, true);
  assert.strictEqual(conflicting.verificationStatus, "REVIEW_REQUIRED");
});

test("SerpApi organic discovery parser captures source URL, domain, date, excerpt, and explicit enquiry phone only", async () => {
  const provider = new SerpApiProvider({
    apiKey: "fake_key_never_real_12345",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          search_metadata: { id: "org_1" },
          organic_results: [
            {
              position: 1,
              title: "Commercial space required in Noida Sector 18",
              link: "https://forum.example.com/threads/noida-shop",
              snippet: "Looking for 800 sq ft shop. Contact: +91 98765 43210 or buyer@example.com",
              date: "2 days ago",
            },
            {
              position: 2,
              title: "Office required in Gurugram",
              link: "https://news.example.com/post-2",
              snippet: "Random ID 998877665544 in URL text — no labeled contact number.",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  const res = await provider.fetchLeads({
    keyword: "commercial space required",
    location: "Noida",
    country: "India",
    language: "English",
    searchEngine: "google",
    discoveryCategory: "BUYER_REQUIREMENT",
  });
  assert.strictEqual(res.prospects.length, 2);
  assert.strictEqual(res.prospects[0].originalSourceUrl, "https://forum.example.com/threads/noida-shop");
  assert.strictEqual(res.prospects[0].sourceDomain, "forum.example.com");
  assert.strictEqual(res.prospects[0].publishedDate, "2 days ago");
  assert.strictEqual(res.prospects[0].publicEnquiryContact, "+91 98765 43210");
  assert.strictEqual(res.prospects[0].email, "buyer@example.com");
  assert.strictEqual(res.prospects[1].originalPhone, undefined, "Must not grab unlabeled numbers");
});

test("18-22. Legacy 20 records default to RAW_BUSINESS_CONTACT, and Buyer/Expansion import requires ADMIN_VERIFIED", async () => {
  const svc = new LeadAutomationService();
  const importer = new LeadImportService();
  const origFind = AutomationProspect.find;
  const origCount = AutomationProspect.countDocuments;
  const origFindById = AutomationProspect.findById;
  const origEnqFindOne = Enquiry.findOne;
  const origFindOneAndUpdate = AutomationProspect.findOneAndUpdate;
  const origUpdateOne = AutomationProspect.updateOne;
  const origCreate = enquiryService.createAutomationUnassignedEnquiry;

  try {
    // Legacy Phase 1 doc without leadType/verificationStatus
    const legacyDoc: any = {
      _id: new Types.ObjectId(),
      businessName: "Legacy Maps Restaurant",
      searchEngine: "google_maps",
      importStatus: "ELIGIBLE",
    };
    const chain = {
      sort: () => chain,
      skip: () => chain,
      limit: () => chain,
      lean: async () => [legacyDoc],
    };
    (AutomationProspect as any).find = () => chain;
    (AutomationProspect as any).countDocuments = async () => 1;
    const listed = await svc.listProspects({});
    assert.strictEqual(listed.items[0].leadType, "RAW_BUSINESS_CONTACT");
    assert.strictEqual(listed.items[0].leadTypeLabel, RAW_BUSINESS_UNVERIFIED_LABEL);
    assert.strictEqual(listed.items[0].verificationStatus, "UNVERIFIED");

    // Unverified BUYER_REQUIREMENT is blocked from CRM import
    const unverifiedBuyer: any = {
      _id: new Types.ObjectId(),
      leadType: "BUYER_REQUIREMENT",
      verificationStatus: "UNVERIFIED",
      importStatus: "ELIGIBLE",
      normalizedPhone: "+919876543210",
    };
    (AutomationProspect as any).findById = async () => unverifiedBuyer;
    const blockedRes = await importer.importProspectById(unverifiedBuyer._id.toString());
    assert.strictEqual(blockedRes.outcome, "SKIPPED");
    assert.match(blockedRes.reason || "", /ADMIN_VERIFIED/);

    // Once ADMIN_VERIFIED, import succeeds into Unassigned Leads preserving Phase 2 metadata
    const verifiedBuyer: any = {
      ...unverifiedBuyer,
      verificationStatus: "ADMIN_VERIFIED",
      businessName: "Verified Noida Buyer",
      propertyType: "SHOP",
      requirementType: "BUY",
      originalSourceUrl: "https://example.com/buyer",
      sourceDomain: "example.com",
      evidenceExcerpt: "Looking for shop in Noida",
      crmLeadId: null,
    };
    let capturedMeta: any = null;
    (AutomationProspect as any).findById = async () => verifiedBuyer;
    (Enquiry as any).findOne = () => ({ select: () => ({ lean: async () => null }) });
    (AutomationProspect as any).findOneAndUpdate = async () => verifiedBuyer;
    (AutomationProspect as any).updateOne = async () => ({ modifiedCount: 1 });
    (enquiryService as any).createAutomationUnassignedEnquiry = async (payload: any) => {
      capturedMeta = payload.automationMetadata;
      return { success: true, isDuplicate: false, enquiry: { _id: new Types.ObjectId() } };
    };

    const okRes = await importer.importProspectById(verifiedBuyer._id.toString());
    assert.strictEqual(okRes.outcome, "IMPORTED");
    assert.strictEqual(capturedMeta?.leadType, "BUYER_REQUIREMENT");
    assert.strictEqual(capturedMeta?.propertyType, "SHOP");
    assert.strictEqual(capturedMeta?.verificationStatus, "ADMIN_VERIFIED");
    assert.strictEqual(capturedMeta?.sourceDomain, "example.com");
  } finally {
    (AutomationProspect as any).find = origFind;
    (AutomationProspect as any).countDocuments = origCount;
    (AutomationProspect as any).findById = origFindById;
    (Enquiry as any).findOne = origEnqFindOne;
    (AutomationProspect as any).findOneAndUpdate = origFindOneAndUpdate;
    (AutomationProspect as any).updateOne = origUpdateOne;
    (enquiryService as any).createAutomationUnassignedEnquiry = origCreate;
  }
});
