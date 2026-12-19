/**
 * Neuways CRM - Customer Name & Email Inline Edit API Tests
 *
 * Verifies non-destructively (in-memory Mongoose mocks + live Express routes):
 * 1. Admin edits customer name (trimmed, Indian & international names, activity recorded).
 * 2. Manager edits an authorized team lead's name & email.
 * 3. Team Leader edits an authorized subordinate's lead name & email.
 * 4. Sales Agent edits their assigned lead's name & email.
 * 5. Unauthorized employees (other Sales agent, cross-team Manager, cross-team TL) receive 403.
 * 6. Empty / whitespace-only / null customer name is rejected with 400.
 * 7. Invalid email formats are rejected with 400; duplicate active email returns 409.
 * 8. Missing email can be added via PATCH /api/v1/enquiries/:id.
 * 9. Existing email can be updated or cleared (email/normalizedEmail unset cleanly without "" collision).
 * 10. Persistence across GET /api/v1/enquiries/:id, non-clobbering partial updates,
 *     phone/mobile immutability, and single LEAD_UPDATED activity creation without rewriting history.
 */

import http from "http";
import mongoose, { Types } from "mongoose";
import { createApp } from "../app.js";
import { Enquiry, IEnquiry } from "../models/enquiry.model.js";
import { User, IUser } from "../models/user.model.js";
import {
  EnquiryActivity,
  AppendOnlyViolationError,
} from "../models/enquiry-activity.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { SecurityLog } from "../models/security-log.model.js";
import { authService } from "../services/auth.service.js";
import { invalidateUserDirectoryCache } from "../utils/user-directory-cache.js";

function makeThenableQuery<T>(result: T) {
  const query: any = {
    populate() {
      return query;
    },
    select() {
      return query;
    },
    sort() {
      return query;
    },
    limit() {
      return query;
    },
    lean() {
      return Promise.resolve(result);
    },
    then(onFulfilled: any, onRejected: any) {
      return Promise.resolve(result).then(onFulfilled, onRejected);
    },
  };
  return query;
}

const createMockUser = (data: Partial<IUser>): IUser => {
  const id = new Types.ObjectId();
  return {
    ...data,
    _id: id,
    id: id.toString(),
    name: data.name || "Test User",
    email: data.email || "user@Neuways.com",
    passwordHash: "$2a$12$somehash",
    role: data.role || "SALES",
    isActive: data.isActive !== undefined ? data.isActive : true,
    managerId: data.managerId ?? null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as IUser;
};

const createMockEnquiry = (
  data: Partial<IEnquiry>,
  assignedToDoc?: IUser | null,
): IEnquiry => {
  const id = new Types.ObjectId();
  const doc: any = {
    _id: id,
    id: id.toString(),
    name: data.name ?? "Initial Prospect",
    mobile: data.mobile ?? "9876543210",
    normalizedMobile: data.normalizedMobile ?? "+919876543210",
    email: data.email,
    normalizedEmail: data.email ? data.email.trim().toLowerCase() : undefined,
    projectName: data.projectName ?? "Skyline Towers",
    requirement: data.requirement ?? "3 BHK",
    preferredLocation: data.preferredLocation ?? "Noida",
    source: data.source ?? "WEBSITE",
    budgetMin: data.budgetMin ?? 5000000,
    budgetMax: data.budgetMax ?? 8500000,
    remark: data.remark ?? "Priority callback lead",
    status: data.status ?? "ACTIVE",
    isActive: data.isActive !== undefined ? data.isActive : true,
    assignedTo: data.assignedTo ?? assignedToDoc?._id ?? null,
    managerId: data.managerId ?? null,
    createdAt: new Date("2026-12-01T08:00:00.000Z"),
    updatedAt: new Date("2026-12-01T08:00:00.000Z"),
    save: async function () {
      this.updatedAt = new Date();
      return this;
    },
    populate: async function () {
      return this;
    },
    toObject: function () {
      return { ...this };
    },
  };
  return doc as IEnquiry;
};

async function runTests() {
  console.log("====================================================");
  console.log("Starting Name & Email Inline Edit API Test Suite");
  console.log("====================================================\n");

  let passed = 0;
  let failed = 0;

  const assert = (condition: boolean, name: string, detail?: string) => {
    if (condition) {
      console.log(`[PASS] ${name}`);
      passed++;
    } else {
      console.error(`[FAIL] ${name}${detail ? ` - ${detail}` : ""}`);
      failed++;
    }
  };

  const origBufferCommands = mongoose.get("bufferCommands");
  mongoose.set("bufferCommands", false);
  invalidateUserDirectoryCache();
  const app = createApp();
  let server: http.Server | undefined;
  let baseUrl = "";

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server!.address() as { port: number };
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });

  // Team A: Admin -> ManagerA -> TL_A -> SalesA
  // Team B: ManagerB -> SalesB
  const adminUser = createMockUser({
    name: "Admin Boss",
    email: "admin@Neuways.com",
    role: "ADMIN",
  });
  const managerA = createMockUser({
    name: "Manager Alpha",
    email: "managerA@Neuways.com",
    role: "MANAGER",
  });
  const tlA = createMockUser({
    name: "Team Leader Alpha",
    email: "tlA@Neuways.com",
    role: "TEAM_LEADER",
    managerId: managerA._id,
  });
  const salesA = createMockUser({
    name: "Sales Agent Alpha",
    email: "salesA@Neuways.com",
    role: "SALES",
    managerId: tlA._id,
  });
  const managerB = createMockUser({
    name: "Manager Beta",
    email: "managerB@Neuways.com",
    role: "MANAGER",
  });
  const tlB = createMockUser({
    name: "Team Leader Beta",
    email: "tlB@Neuways.com",
    role: "TEAM_LEADER",
    managerId: managerB._id,
  });
  const salesB = createMockUser({
    name: "Sales Agent Beta",
    email: "salesB@Neuways.com",
    role: "SALES",
    managerId: managerB._id,
  });

  const usersList = [
    adminUser,
    managerA,
    tlA,
    salesA,
    managerB,
    tlB,
    salesB,
  ];
  const usersMap = new Map<string, IUser>(usersList.map((u) => [u.id, u]));
  const enquiriesMap = new Map<string, IEnquiry>();
  const savedActivities: any[] = [];

  // Historical activity that must NEVER be modified or rewritten
  const historicalActivity = {
    _id: new Types.ObjectId(),
    id: new Types.ObjectId().toString(),
    enquiryId: null as any,
    type: "CREATED",
    note: "Lead created with original details",
    performedByName: "System",
    createdAt: new Date("2026-12-01T08:00:00.000Z"),
  };

  const tokens = {
    ADMIN: authService.generateToken({
      id: adminUser.id,
      email: adminUser.email,
      role: "ADMIN",
    }),
    MANAGER_A: authService.generateToken({
      id: managerA.id,
      email: managerA.email,
      role: "MANAGER",
    }),
    TL_A: authService.generateToken({
      id: tlA.id,
      email: tlA.email,
      role: "TEAM_LEADER",
    }),
    SALES_A: authService.generateToken({
      id: salesA.id,
      email: salesA.email,
      role: "SALES",
    }),
    MANAGER_B: authService.generateToken({
      id: managerB.id,
      email: managerB.email,
      role: "MANAGER",
    }),
    TL_B: authService.generateToken({
      id: tlB.id,
      email: tlB.email,
      role: "TEAM_LEADER",
    }),
    SALES_B: authService.generateToken({
      id: salesB.id,
      email: salesB.email,
      role: "SALES",
    }),
  };

  const originals = {
    UserFindById: User.findById,
    UserFind: User.find,
    EnquiryFindById: Enquiry.findById,
    EnquiryFindOne: Enquiry.findOne,
    ActivitySave: EnquiryActivity.prototype.save,
    ActivityFind: EnquiryActivity.find,
    FollowUpFind: FollowUpTask.find,
    SecurityLogSave: SecurityLog.prototype.save,
  };

  SecurityLog.prototype.save = async function (this: any) {
    return this;
  };

  User.findById = ((id: any) => ({
    select: () => Promise.resolve(usersMap.get(id?.toString()) || null),
  })) as any;

  User.find = ((query: any = {}) => {
    const filtered = usersList.filter((u) => {
      if (query.isActive !== undefined && u.isActive !== query.isActive)
        return false;
      if (query.role) {
        if (typeof query.role === "string" && u.role !== query.role)
          return false;
        if (query.role?.$in && !query.role.$in.includes(u.role)) return false;
      }
      if (query.managerId !== undefined) {
        const mId = u.managerId?.toString() || null;
        if (query.managerId === null && mId !== null) return false;
        if (query.managerId && mId !== query.managerId.toString()) return false;
      }
      return true;
    });
    return makeThenableQuery(filtered);
  }) as any;

  Enquiry.findById = ((id: any) => {
    const doc = enquiriesMap.get(id?.toString()) || null;
    return makeThenableQuery(doc);
  }) as any;

  const mockedFindOne = (query: any = {}) => {
    const excludeId = query._id?.$ne?.toString();
    const match = Array.from(enquiriesMap.values()).find((e) => {
      if (excludeId && e.id === excludeId) return false;
      if (query.isActive !== undefined && e.isActive !== query.isActive)
        return false;
      if (
        query.normalizedEmail !== undefined &&
        e.normalizedEmail !== query.normalizedEmail
      )
        return false;
      return true;
    });
    return makeThenableQuery(match || null);
  };
  (mockedFindOne as any)._isMocked = true;
  Enquiry.findOne = mockedFindOne as any;

  EnquiryActivity.find = ((query: any = {}) => {
    const idStr = query.enquiryId?.toString();
    const list = [historicalActivity, ...savedActivities].filter(
      (a) => !idStr || a.enquiryId?.toString() === idStr,
    );
    return makeThenableQuery(list);
  }) as any;

  FollowUpTask.find = (() => makeThenableQuery([])) as any;

  EnquiryActivity.prototype.save = async function (this: any) {
    if (!this.isNew) {
      throw new AppendOnlyViolationError(
        "EnquiryActivity is append-only: existing activity records cannot be modified",
      );
    }
    const doc = {
      _id: this._id || new Types.ObjectId(),
      id: (this._id || new Types.ObjectId()).toString(),
      enquiryId: this.enquiryId,
      performedBy: this.performedBy,
      performedByName: this.performedByName,
      actorRole: this.actorRole,
      type: this.type,
      note: this.note,
      metadata: this.metadata || {},
      createdAt: this.createdAt || new Date(),
    };
    savedActivities.push(doc);
    return doc as any;
  };

  const patchEnquiry = async (
    id: string,
    token: string,
    body: Record<string, unknown>,
  ) => {
    const res = await fetch(`${baseUrl}/api/v1/enquiries/${id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as any;
    return { status: res.status, json };
  };

  const getEnquiry = async (id: string, token: string) => {
    const res = await fetch(`${baseUrl}/api/v1/enquiries/${id}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    const json = (await res.json()) as any;
    return { status: res.status, json };
  };

  try {
    const leadA = createMockEnquiry(
      {
        name: "Original Prospect",
        mobile: "9876543210",
        normalizedMobile: "+919876543210",
        email: undefined,
        projectName: "Emerald Heights",
        requirement: "4 BHK",
        preferredLocation: "Gurugram",
        source: "WEBSITE",
        budgetMin: 10000000,
        budgetMax: 15000000,
        remark: "VIP buyer",
        assignedTo: salesA._id,
        managerId: managerA._id,
      },
      salesA,
    );
    historicalActivity.enquiryId = leadA._id;
    enquiriesMap.set(leadA.id, leadA);

    const otherLead = createMockEnquiry(
      {
        name: "Other Existing Lead",
        mobile: "9988776655",
        normalizedMobile: "+919988776655",
        email: "existing@example.com",
        assignedTo: salesB._id,
        managerId: managerB._id,
      },
      salesB,
    );
    enquiriesMap.set(otherLead.id, otherLead);

    // 1. Admin edits customer name (trims spaces, supports international name, single activity created)
    {
      const activityCountBefore = savedActivities.length;
      const { status, json } = await patchEnquiry(leadA.id, tokens.ADMIN, {
        name: "  José María García-Pérez  ",
      });
      assert(status === 200 && json.success === true, "1. Admin edits customer name -> 200");
      assert(
        json.data?.enquiry?.name === "José María García-Pérez",
        "1a. Trims leading/trailing spaces and supports international names",
      );
      assert(
        leadA.projectName === "Emerald Heights" &&
          leadA.budgetMin === 10000000 &&
          leadA.mobile === "9876543210" &&
          leadA.email === undefined,
        "1b. Other fields remain untouched when updating name",
      );
      assert(
        savedActivities.length === activityCountBefore + 1,
        "1c. Generates exactly one EnquiryActivity record (no duplicates)",
      );
      const act = savedActivities[savedActivities.length - 1];
      assert(
        act.type === "LEAD_UPDATED" &&
          act.performedByName === "Admin Boss" &&
          act.metadata?.fieldChanges?.[0]?.field === "name" &&
          act.metadata?.fieldChanges?.[0]?.previousValue === "Original Prospect" &&
          act.metadata?.fieldChanges?.[0]?.updatedValue === "José María García-Pérez" &&
          Boolean(act.createdAt),
        "1d. Activity captures field, previousValue, updatedValue, updatedBy, timestamp",
      );
      assert(
        historicalActivity.note === "Lead created with original details",
        "1e. Historical activity record is not rewritten",
      );
    }

    // 2. Manager edits authorized lead (also adds missing email!)
    {
      const { status, json } = await patchEnquiry(leadA.id, tokens.MANAGER_A, {
        email: "  rahul.sharma@example.com  ",
      });
      assert(
        status === 200 && json.success === true,
        "2 & 8. Manager adds missing email -> 200",
      );
      assert(
        json.data?.enquiry?.email === "rahul.sharma@example.com" &&
          leadA.normalizedEmail === "rahul.sharma@example.com",
        "2a. Email trimmed & normalizedEmail persisted",
      );
      assert(
        leadA.name === "José María García-Pérez",
        "2b. Updating email does not overwrite name",
      );
    }

    // 3. Team Leader edits authorized team lead
    {
      const { status, json } = await patchEnquiry(leadA.id, tokens.TL_A, {
        name: "Rahul Sharma",
      });
      assert(
        status === 200 && json.data?.enquiry?.name === "Rahul Sharma",
        "3. Team Leader edits authorized subordinate's lead name",
      );
    }

    // 4. Sales Agent edits their assigned lead
    {
      const { status, json } = await patchEnquiry(leadA.id, tokens.SALES_A, {
        email: "rahul.kumar@example.com",
      });
      assert(
        status === 200 && json.data?.enquiry?.email === "rahul.kumar@example.com",
        "4 & 9a. Sales Agent updates existing email on assigned lead",
      );
    }

    // 5. Unauthorized employees cannot edit another team's/agent's lead
    {
      const salesBRes = await patchEnquiry(leadA.id, tokens.SALES_B, {
        name: "Hacked Name",
      });
      const mgrBRes = await patchEnquiry(leadA.id, tokens.MANAGER_B, {
        name: "Hacked Name",
      });
      const tlBRes = await patchEnquiry(leadA.id, tokens.TL_B, {
        email: "hacked@example.com",
      });
      assert(salesBRes.status === 403, "5a. Other Sales Agent blocked with 403");
      assert(mgrBRes.status === 403, "5b. Cross-team Manager blocked with 403");
      assert(tlBRes.status === 403, "5c. Cross-team TL blocked with 403");
      assert(
        leadA.name === "Rahul Sharma" &&
          leadA.email === "rahul.kumar@example.com",
        "5d. Unauthorized attempts leave lead unchanged",
      );
    }

    // 6. Empty / whitespace-only / null customer name rejected
    {
      const emptyRes = await patchEnquiry(leadA.id, tokens.ADMIN, { name: "" });
      const spaceRes = await patchEnquiry(leadA.id, tokens.ADMIN, {
        name: "    ",
      });
      const nullRes = await patchEnquiry(leadA.id, tokens.ADMIN, {
        name: null,
      });
      assert(emptyRes.status === 400, "6a. Empty name rejected with 400");
      assert(spaceRes.status === 400, "6b. Whitespace-only name rejected with 400");
      assert(nullRes.status === 400, "6c. Null name rejected with 400");
      assert(leadA.name === "Rahul Sharma", "6d. Original name preserved");
    }

    // 7. Invalid email & duplicate email rejected
    {
      const bad1 = await patchEnquiry(leadA.id, tokens.ADMIN, {
        email: "not-an-email",
      });
      const bad2 = await patchEnquiry(leadA.id, tokens.ADMIN, {
        email: "rahul@domain",
      });
      const dup = await patchEnquiry(leadA.id, tokens.ADMIN, {
        email: "EXISTING@example.com",
      });
      assert(bad1.status === 400, "7a. Malformed email rejected with 400");
      assert(bad2.status === 400, "7b. Domain without TLD rejected with 400");
      assert(dup.status === 409, "7c. Duplicate active normalizedEmail rejected with 409");
      assert(
        leadA.email === "rahul.kumar@example.com",
        "7d. Rejected email attempts preserve original email",
      );
    }

    // 9 & 10. Clearing email unsets email/normalizedEmail cleanly (no "" collision across 2 leads) + persists via GET
    {
      const clearA = await patchEnquiry(leadA.id, tokens.SALES_A, {
        email: null,
      });
      const clearB = await patchEnquiry(otherLead.id, tokens.ADMIN, {
        email: "   ",
      });
      assert(
        clearA.status === 200 &&
          leadA.email === undefined &&
          leadA.normalizedEmail === undefined,
        "9b. Clearing email with null unsets email & normalizedEmail",
      );
      assert(
        clearB.status === 200 &&
          otherLead.email === undefined &&
          otherLead.normalizedEmail === undefined,
        "9c. Clearing second lead email with blank string succeeds without unique index collision",
      );

      const refetch = await getEnquiry(leadA.id, tokens.SALES_A);
      assert(
        refetch.status === 200 &&
          refetch.json?.data?.enquiry?.name === "Rahul Sharma" &&
          refetch.json?.data?.enquiry?.email === undefined,
        "10. GET /api/v1/enquiries/:id reflects persisted Name & cleared Email after refresh",
      );
    }

    // 14. Phone number remains immutable even if mobile is injected in PATCH body
    {
      const { status } = await patchEnquiry(leadA.id, tokens.ADMIN, {
        name: "Rahul Verma",
        mobile: "7000000001",
      });
      assert(
        status === 200 &&
          leadA.name === "Rahul Verma" &&
          leadA.mobile === "9876543210",
        "14. Phone number (mobile) cannot be modified through PATCH /enquiries/:id",
      );
    }
  } finally {
    User.findById = originals.UserFindById;
    User.find = originals.UserFind;
    Enquiry.findById = originals.EnquiryFindById;
    Enquiry.findOne = originals.EnquiryFindOne;
    EnquiryActivity.prototype.save = originals.ActivitySave;
    EnquiryActivity.find = originals.ActivityFind;
    FollowUpTask.find = originals.FollowUpFind;
    SecurityLog.prototype.save = originals.SecurityLogSave;
    invalidateUserDirectoryCache();
    mongoose.set("bufferCommands", origBufferCommands);
    if (server) {
      server.close();
      server.closeAllConnections?.();
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error("Fatal test failure:", err);
  process.exit(1);
});
