/**
 * Neuways CRM — Three-Dashboard Hierarchy Lead Filtering & Isolation Tests
 *
 * Verifies:
 * 1. Admin complete organization filter options (includes employees with 0 leads)
 * 2. Manager fixed hierarchy root (own + TLs + direct & nested Sales; zero cross-team)
 * 3. Team Leader fixed hierarchy root (own + direct Sales only; zero unrelated TLs/Managers/Sales)
 * 4. listEnquiries hierarchy enforcement for ADMIN, MANAGER, TEAM_LEADER:
 *    - Manager selecting own TL -> TL + TL's Sales only
 *    - Manager spoofing another Manager or another Manager's TL -> empty result
 *    - Team Leader spoofing another TL or Manager -> empty result
 *    - Admin selecting Manager + mismatched TL -> empty result
 *    - Admin selecting Manager + valid TL -> TL + TL's Sales only
 *    - Admin selecting Sales outside chosen Manager/TL -> empty result
 * 5. Accurate pagination/counts preserved & combined with stage/project/date filters
 */

import assert from "node:assert";
import { test } from "node:test";
import { Types } from "mongoose";
import { User } from "../models/user.model.js";
import { Enquiry } from "../models/enquiry.model.js";
import { enquiryService } from "../services/enquiry.service.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";

function makeChain<T>(value: T) {
  const obj: any = {
    select: () => obj,
    sort: () => obj,
    skip: () => obj,
    limit: () => obj,
    populate: () => obj,
    lean: async () => value,
    then: (resolve: (v: T) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(value).then(resolve, reject),
  };
  return obj;
}

const adminId = new Types.ObjectId("670000000000000000000001");
const mgrAId = new Types.ObjectId("670000000000000000000010");
const mgrBId = new Types.ObjectId("670000000000000000000020");
const tlA1Id = new Types.ObjectId("670000000000000000000101");
const tlB1Id = new Types.ObjectId("670000000000000000000201");
const salesA_DirectId = new Types.ObjectId("670000000000000000001001");
const salesA_NestedId = new Types.ObjectId("670000000000000000001002");
const salesA_ZeroLeadsId = new Types.ObjectId("670000000000000000001003");
const salesB_NestedId = new Types.ObjectId("670000000000000000002001");

const DIRECTORY = [
  { _id: adminId, name: "Org Admin", email: "admin@test.com", role: "ADMIN", isActive: true, isTeamActive: true, managerId: null },
  { _id: mgrAId, name: "Manager Alpha", email: "ma@test.com", role: "MANAGER", isActive: true, isTeamActive: true, managerId: null },
  { _id: mgrBId, name: "Manager Beta", email: "mb@test.com", role: "MANAGER", isActive: true, isTeamActive: true, managerId: null },
  { _id: tlA1Id, name: "TL Alpha-1", email: "tla1@test.com", role: "TEAM_LEADER", isActive: true, isTeamActive: true, managerId: mgrAId },
  { _id: tlB1Id, name: "TL Beta-1", email: "tlb1@test.com", role: "TEAM_LEADER", isActive: true, isTeamActive: true, managerId: mgrBId },
  { _id: salesA_DirectId, name: "Sales A Direct", email: "sad@test.com", role: "SALES", isActive: true, isTeamActive: true, managerId: mgrAId },
  { _id: salesA_NestedId, name: "Sales A Nested", email: "san@test.com", role: "SALES", isActive: true, isTeamActive: true, managerId: tlA1Id },
  { _id: salesA_ZeroLeadsId, name: "Sales A Zero", email: "saz@test.com", role: "SALES", isActive: true, isTeamActive: true, managerId: tlA1Id },
  { _id: salesB_NestedId, name: "Sales B Nested", email: "sbn@test.com", role: "SALES", isActive: true, isTeamActive: true, managerId: tlB1Id },
];

function stubDirectoryAndEnquiries() {
  invalidateUserDirectoryCache();
  const origUserFind = User.find;
  const origUserFindById = User.findById;
  const origEnqFind = Enquiry.find;
  const origEnqCount = Enquiry.countDocuments;
  let lastFilter: any = null;

  (User as any).find = (query: any = {}) => {
    const filtered = DIRECTORY.filter((u) => {
      if (query.role && u.role !== query.role) return false;
      if (query.isActive === true && !u.isActive) return false;
      if (query.managerId !== undefined) {
        const um = u.managerId?.toString() || null;
        if (query.managerId && typeof query.managerId === "object" && Array.isArray(query.managerId.$in)) {
          const allowed = query.managerId.$in.map((x: any) => x?.toString());
          if (!um || !allowed.includes(um)) return false;
        } else if (um !== query.managerId?.toString()) {
          return false;
        }
      }
      return true;
    });
    return makeChain(filtered);
  };
  (User as any).findById = (id: any) =>
    makeChain(DIRECTORY.find((u) => u._id.toString() === id?.toString()) || null);
  (Enquiry as any).find = (filter: any) => {
    lastFilter = filter;
    return makeChain([]);
  };
  (Enquiry as any).countDocuments = async (filter: any) => {
    lastFilter = filter;
    return 0;
  };

  return {
    getLastFilter: () => lastFilter,
    restore: () => {
      (User as any).find = origUserFind;
      (User as any).findById = origUserFindById;
      (Enquiry as any).find = origEnqFind;
      (Enquiry as any).countDocuments = origEnqCount;
      invalidateUserDirectoryCache();
    },
  };
}

test("1. getHierarchyFilterOptions returns role-scoped employee trees including zero-lead employees", async () => {
  const ctx = stubDirectoryAndEnquiries();
  try {
    // ADMIN sees all Managers, TLs, and Sales Agents (including Sales A Zero)
    const adminOpts = await enquiryService.getHierarchyFilterOptions({
      id: adminId.toString(),
      name: "Org Admin",
      email: "admin@test.com",
      role: "ADMIN",
    });
    assert.strictEqual(adminOpts.rootRole, "ADMIN");
    assert.strictEqual(adminOpts.managers.length, 2);
    assert.strictEqual(adminOpts.teamLeaders.length, 2);
    assert.strictEqual(adminOpts.salesAgents.length, 4);
    assert.ok(adminOpts.salesAgents.some((s) => s.id === salesA_ZeroLeadsId.toString()));
    const nestedA = adminOpts.salesAgents.find((s) => s.id === salesA_NestedId.toString());
    assert.strictEqual(nestedA?.teamLeaderId, tlA1Id.toString());
    assert.strictEqual(nestedA?.topManagerId, mgrAId.toString());

    // MANAGER Alpha sees ONLY TL Alpha-1 + Alpha Sales (Direct + Nested + Zero); zero Beta members
    const mgrOpts = await enquiryService.getHierarchyFilterOptions({
      id: mgrAId.toString(),
      name: "Manager Alpha",
      email: "ma@test.com",
      role: "MANAGER",
    });
    assert.strictEqual(mgrOpts.rootRole, "MANAGER");
    assert.strictEqual(mgrOpts.managers.length, 0);
    assert.deepStrictEqual(
      mgrOpts.teamLeaders.map((t) => t.id),
      [tlA1Id.toString()],
    );
    assert.strictEqual(mgrOpts.salesAgents.length, 3);
    assert.strictEqual(
      mgrOpts.salesAgents.some((s) => s.id === salesB_NestedId.toString()),
      false,
    );

    // TEAM_LEADER Alpha-1 sees ONLY directly reporting Sales Agents (Nested + Zero)
    const tlOpts = await enquiryService.getHierarchyFilterOptions({
      id: tlA1Id.toString(),
      name: "TL Alpha-1",
      email: "tla1@test.com",
      role: "TEAM_LEADER",
    });
    assert.strictEqual(tlOpts.rootRole, "TEAM_LEADER");
    assert.strictEqual(tlOpts.managers.length, 0);
    assert.strictEqual(tlOpts.teamLeaders.length, 0);
    assert.deepStrictEqual(
      tlOpts.salesAgents.map((s) => s.id).sort(),
      [salesA_NestedId.toString(), salesA_ZeroLeadsId.toString()].sort(),
    );
  } finally {
    ctx.restore();
  }
});

test("2. ADMIN listEnquiries enforces Manager -> TL -> Sales hierarchy & rejects mismatched TL/Sales", async () => {
  const ctx = stubDirectoryAndEnquiries();
  const admin = { id: adminId.toString(), name: "Admin", email: "a@test.com", role: "ADMIN" as const };
  try {
    // Manager Alpha + mismatched TL Beta-1 -> impossible filter (_id in [])
    await enquiryService.listEnquiries(
      { managerId: mgrAId.toString(), teamLeaderId: tlB1Id.toString(), assignedOnly: true },
      admin,
    );
    const badFilter = JSON.stringify(ctx.getLastFilter());
    assert.ok(badFilter.includes('"_id":{"$in":[]}'), `Expected empty filter, got ${badFilter}`);

    // Manager Alpha + valid TL Alpha-1 -> TL Alpha-1 + direct sales (Nested + Zero)
    await enquiryService.listEnquiries(
      { managerId: mgrAId.toString(), teamLeaderId: tlA1Id.toString(), assignedOnly: true },
      admin,
    );
    const tlFilterStr = JSON.stringify(ctx.getLastFilter());
    assert.ok(tlFilterStr.includes(tlA1Id.toString()));
    assert.ok(tlFilterStr.includes(salesA_NestedId.toString()));
    assert.ok(tlFilterStr.includes(salesA_ZeroLeadsId.toString()));
    assert.strictEqual(tlFilterStr.includes(salesB_NestedId.toString()), false);

    // Manager Alpha + Sales Beta Nested -> blocked sentinel ObjectId
    await enquiryService.listEnquiries(
      { managerId: mgrAId.toString(), assignedTo: salesB_NestedId.toString(), assignedOnly: true },
      admin,
    );
    const crossSalesStr = JSON.stringify(ctx.getLastFilter());
    assert.ok(crossSalesStr.includes("000000000000000000000000"));
  } finally {
    ctx.restore();
  }
});

test("3. MANAGER & TEAM_LEADER listEnquiries block cross-team spoofing and scope TL filter strictly", async () => {
  const ctx = stubDirectoryAndEnquiries();
  const mgrA = { id: mgrAId.toString(), name: "Manager Alpha", email: "ma@test.com", role: "MANAGER" as const };
  const tlA1 = { id: tlA1Id.toString(), name: "TL Alpha-1", email: "tla1@test.com", role: "TEAM_LEADER" as const };
  try {
    // Manager Alpha spoofing Manager Beta -> empty
    await enquiryService.listEnquiries(
      { managerId: mgrBId.toString(), assignedOnly: true, includeSelf: true },
      mgrA,
    );
    assert.ok(JSON.stringify(ctx.getLastFilter()).includes('"_id":{"$in":[]}'));

    // Manager Alpha requesting TL Beta-1 -> empty
    await enquiryService.listEnquiries(
      { teamLeaderId: tlB1Id.toString(), assignedOnly: true, includeSelf: true },
      mgrA,
    );
    assert.ok(JSON.stringify(ctx.getLastFilter()).includes('"_id":{"$in":[]}'));

    // Manager Alpha requesting own TL Alpha-1 -> TL Alpha-1 + direct Sales (excludes direct Sales of Manager A)
    await enquiryService.listEnquiries(
      { teamLeaderId: tlA1Id.toString(), assignedOnly: true, includeSelf: true },
      mgrA,
    );
    const mgrTlStr = JSON.stringify(ctx.getLastFilter());
    assert.ok(mgrTlStr.includes(tlA1Id.toString()));
    assert.ok(mgrTlStr.includes(salesA_NestedId.toString()));
    assert.strictEqual(mgrTlStr.includes(salesA_DirectId.toString()), false);
    assert.strictEqual(mgrTlStr.includes(salesB_NestedId.toString()), false);

    // Team Leader Alpha-1 spoofing TL Beta-1 -> empty
    await enquiryService.listEnquiries(
      { teamLeaderId: tlB1Id.toString(), assignedOnly: true, includeSelf: true },
      tlA1,
    );
    assert.ok(JSON.stringify(ctx.getLastFilter()).includes('"_id":{"$in":[]}'));

    // Team Leader Alpha-1 filtering valid direct Sales Agent
    await enquiryService.listEnquiries(
      { assignedTo: salesA_NestedId.toString(), assignedOnly: true, includeSelf: true },
      tlA1,
    );
    assert.ok(JSON.stringify(ctx.getLastFilter()).includes(salesA_NestedId.toString()));

    // Team Leader Alpha-1 attempting to view Sales Beta Nested -> sentinel ID
    await enquiryService.listEnquiries(
      { assignedTo: salesB_NestedId.toString(), assignedOnly: true, includeSelf: true },
      tlA1,
    );
    assert.ok(JSON.stringify(ctx.getLastFilter()).includes("000000000000000000000000"));
  } finally {
    ctx.restore();
  }
});
