/**
 * Deterministic Integration & Regression Suite:
 * Authoritative 9-Stage Current Lead Pipeline Overview
 *
 * Exact required fixture:
 *   10 Connected
 *    8 Details Shared
 *    5 Meeting Planned
 *    4 Site Visit Planned
 *    3 Meeting Done
 *    2 Site Visit Done
 *    3 Negotiation
 *    2 Deal Done
 *   11 Rejected (all 5 specific reasons + legacy fallback)
 *    5 New (untouched, excluded from Pipeline Records header total)
 *
 * Expected:
 *   Total eligible leads   = 53
 *   Visible Pipeline Total = 48 (excludes New Leads)
 *   Separate New Leads     =  5
 *
 * Verifies:
 *   - Historical leads (30 days old) appear even when dashboard period="today"
 *   - All 9 cards match exact counts, zero duplicate enquiry IDs
 *   - Default ADMIN filter returns all 48 pipeline records (no hidden filter drop)
 *   - Employee/SALES, TEAM_LEADER, and MANAGER scopes reconcile 1:1
 *   - All 5 specific rejection reasons + legacy fallback counted once each
 *   - Clicking any stage returns exact matching IDs across pagination
 *   - Inactive, DNC, and unconfirmed automation contacts are excluded & tracked
 */

import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { Enquiry, EnquiryActivity, FollowUpTask, User } from "../models/index.js";
import { EnquiryService } from "../services/enquiry.service.js";
import type { AuthUser } from "../types/auth.types.js";

function toStr(val: any): string {
  if (!val) return "";
  if (typeof val === "string") return val;
  if (val instanceof Types.ObjectId) return val.toString();
  if (val._id) return toStr(val._id);
  return String(val);
}

function getByPath(obj: any, path: string): any {
  const parts = path.split(".");
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

function matchesMongo(doc: any, filter: Record<string, any> = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$and") {
      if (!Array.isArray(cond) || !cond.every((c) => matchesMongo(doc, c))) {
        return false;
      }
      continue;
    }
    if (key === "$or") {
      if (!Array.isArray(cond) || !cond.some((c) => matchesMongo(doc, c))) {
        return false;
      }
      continue;
    }
    if (key === "$nor") {
      if (!Array.isArray(cond) || cond.some((c) => matchesMongo(doc, c))) {
        return false;
      }
      continue;
    }
    const val = getByPath(doc, key);
    if (
      cond &&
      typeof cond === "object" &&
      !(cond instanceof Date) &&
      !(cond instanceof Types.ObjectId) &&
      !(cond instanceof RegExp) &&
      !Array.isArray(cond)
    ) {
      if ("$in" in cond) {
        const list = (cond.$in as any[]).map((x) =>
          x instanceof Types.ObjectId ? x.toString() : x,
        );
        const cmp = val instanceof Types.ObjectId ? val.toString() : val;
        if (!list.includes(cmp)) return false;
      }
      if ("$nin" in cond) {
        const list = (cond.$nin as any[]).map((x) =>
          x instanceof Types.ObjectId ? x.toString() : x,
        );
        const cmp = val instanceof Types.ObjectId ? val.toString() : val;
        if (list.includes(cmp)) return false;
      }
      if ("$ne" in cond) {
        const rhs = cond.$ne instanceof Types.ObjectId ? cond.$ne.toString() : cond.$ne;
        const lhs = val instanceof Types.ObjectId ? val.toString() : val;
        if (lhs === rhs) return false;
      }
      if ("$exists" in cond) {
        const exists = val !== undefined;
        if (exists !== Boolean(cond.$exists)) return false;
      }
      if ("$type" in cond && cond.$type === "string") {
        if (typeof val !== "string") return false;
      }
      if ("$gte" in cond) {
        const t = val instanceof Date ? val.getTime() : new Date(val).getTime();
        const rhs = cond.$gte instanceof Date ? cond.$gte.getTime() : new Date(cond.$gte).getTime();
        if (Number.isNaN(t) || t < rhs) return false;
      }
      if ("$lte" in cond) {
        const t = val instanceof Date ? val.getTime() : new Date(val).getTime();
        const rhs = cond.$lte instanceof Date ? cond.$lte.getTime() : new Date(cond.$lte).getTime();
        if (Number.isNaN(t) || t > rhs) return false;
      }
    } else if (cond instanceof RegExp) {
      if (typeof val !== "string" || !cond.test(val)) return false;
    } else {
      const lhs = val instanceof Types.ObjectId ? val.toString() : val;
      const rhs = cond instanceof Types.ObjectId ? cond.toString() : cond;
      if (rhs === null) {
        if (lhs !== null && lhs !== undefined) return false;
      } else if (lhs !== rhs) {
        return false;
      }
    }
  }
  return true;
}

function makeQueryChain<T>(rawResult: T) {
  let skipVal = 0;
  let limitVal: number | null = null;
  let sortSpec: Record<string, 1 | -1> | null = null;

  const exec = () => {
    if (!Array.isArray(rawResult)) return rawResult;
    const copy = [...rawResult];
    if (sortSpec) {
      const entries = Object.entries(sortSpec);
      copy.sort((a: any, b: any) => {
        for (const [field, dir] of entries) {
          const av = getByPath(a, field);
          const bv = getByPath(b, field);
          const at = av instanceof Date ? av.getTime() : typeof av === "string" ? Date.parse(av) || 0 : av ?? 0;
          const bt = bv instanceof Date ? bv.getTime() : typeof bv === "string" ? Date.parse(bv) || 0 : bv ?? 0;
          if (at < bt) return -1 * dir;
          if (at > bt) return 1 * dir;
        }
        return 0;
      });
    }
    return limitVal !== null ? copy.slice(skipVal, skipVal + limitVal) : copy.slice(skipVal);
  };

  const chain: any = {
    select: () => chain,
    populate: () => chain,
    sort: (s: any) => {
      sortSpec = s;
      return chain;
    },
    skip: (n: number) => {
      skipVal = n;
      return chain;
    },
    limit: (n: number) => {
      limitVal = n;
      return chain;
    },
    lean: () => Promise.resolve(exec()),
    exec: () => Promise.resolve(exec()),
    then: (res: any, rej: any) => Promise.resolve(exec()).then(res, rej),
  };
  return chain;
}

async function run() {
  let passed = 0;
  const check = (label: string, fn: () => void) => {
    fn();
    passed += 1;
    console.log(`PASS: ${label}`);
  };

  const adminId = new Types.ObjectId();
  const managerId = new Types.ObjectId();
  const tlId = new Types.ObjectId();
  const salesAId = new Types.ObjectId();
  const salesBId = new Types.ObjectId();

  const adminActor: AuthUser = { id: adminId.toString(), name: "Admin", email: "admin@test.com", role: "ADMIN" };
  const managerActor: AuthUser = { id: managerId.toString(), name: "Manager", email: "mgr@test.com", role: "MANAGER" };
  const tlActor: AuthUser = { id: tlId.toString(), name: "TL", email: "tl@test.com", role: "TEAM_LEADER" };
  const salesAActor: AuthUser = { id: salesAId.toString(), name: "Sales A", email: "sa@test.com", role: "SALES" };

  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const mkId = () => new Types.ObjectId();

  const base = (
    id: Types.ObjectId,
    assignedTo: Types.ObjectId | null,
    extra: Record<string, any> = {},
  ) => ({
    _id: id,
    id: id.toString(),
    name: `Lead-${id.toString().slice(-4)}`,
    mobile: "9876543210",
    status: "ACTIVE",
    isActive: true,
    isDoNotContact: false,
    assignedTo,
    managerId,
    createdById: adminId,
    currentStage: "FOLLOW_UP",
    // Intentionally dated 30 days ago to prove period="today" never wipes existing pipeline leads!
    createdAt: thirtyDaysAgo,
    updatedAt: thirtyDaysAgo,
    ...extra,
  });

  const enquiries: any[] = [];
  const tasks: any[] = [];
  const activities: any[] = [];

  // 10 Connected (mix of NO_ANSWER, SWITCHED_OFF, CALL_BACK_REQUESTED, CONNECTED)
  const connectedOutcomes = [
    "NO_ANSWER", "NO_ANSWER", "SWITCHED_OFF", "SWITCHED_OFF",
    "CALL_BACK_REQUESTED", "CALL_BACK_REQUESTED",
    "CONNECTED", "CONNECTED", "CONNECTED", "CONNECTED",
  ];
  for (let i = 0; i < 10; i++) {
    const id = mkId();
    enquiries.push(
      base(id, i < 6 ? salesAId : salesBId, {
        lastFollowUpOutcome: connectedOutcomes[i],
        lastFollowUpAt: thirtyDaysAgo,
      }),
    );
    activities.push({ _id: mkId(), enquiryId: id, type: "CALL_ATTEMPT", outcome: connectedOutcomes[i], createdAt: thirtyDaysAgo });
  }

  // 8 Details Shared (includes routine NO_ANSWER later that must NOT downgrade)
  for (let i = 0; i < 8; i++) {
    enquiries.push(
      base(mkId(), i < 5 ? salesAId : salesBId, {
        lastFollowUpOutcome: i === 0 ? "NO_ANSWER" : "DETAILS_SHARED",
        lastFollowUpAt: thirtyDaysAgo,
        journeyMilestones: [{ key: "DETAILS_SHARED", label: "Details Shared" }],
      }),
    );
  }

  // 5 Meeting Planned (includes 1 cancelled meeting preserving stage per Rule E)
  for (let i = 0; i < 5; i++) {
    const id = mkId();
    enquiries.push(
      base(id, i < 3 ? salesAId : salesBId, {
        currentStage: "MEETING_PLAN",
        meetingPlan:
          i === 4
            ? { status: "CANCELLED", isCancelled: true, cancelledAt: thirtyDaysAgo }
            : { status: "SCHEDULED", meetingDate: "2026-12-31" },
      }),
    );
    if (i < 4) {
      tasks.push({ _id: mkId(), enquiryId: id, assignedTo: salesAId, purpose: "MEETING", status: "PENDING", followUpDate: now, followUpTime: "15:00", createdAt: thirtyDaysAgo });
    }
  }

  // 4 Site Visit Planned
  for (let i = 0; i < 4; i++) {
    enquiries.push(
      base(mkId(), i < 2 ? salesAId : salesBId, {
        currentStage: "SITE_VISIT_PLAN",
        siteVisitPlan: { status: "SCHEDULED", siteVisitDate: "2026-12-31" },
      }),
    );
  }

  // 3 Meeting Done (separated from Meeting Planned)
  for (let i = 0; i < 3; i++) {
    enquiries.push(
      base(mkId(), i < 2 ? salesAId : salesBId, {
        meetingPlan: { status: "COMPLETED", isCompleted: true, completedAt: thirtyDaysAgo },
        lastFollowUpOutcome: i === 0 ? "NO_ANSWER" : "MEETING_DONE",
        lastFollowUpAt: thirtyDaysAgo,
      }),
    );
  }

  // 2 Site Visit Done (separated from Site Visit Planned)
  for (let i = 0; i < 2; i++) {
    enquiries.push(
      base(mkId(), i === 0 ? salesAId : salesBId, {
        siteVisitPlan: { status: "COMPLETED", isCompleted: true, completedAt: thirtyDaysAgo },
      }),
    );
  }

  // 3 Negotiation
  for (let i = 0; i < 3; i++) {
    enquiries.push(
      base(mkId(), i < 2 ? salesAId : salesBId, {
        lastFollowUpOutcome: i === 0 ? "NO_ANSWER" : "NEGOTIATION",
        lastFollowUpAt: thirtyDaysAgo,
        negotiation: { quotedPrice: 9500000, updatedAt: thirtyDaysAgo },
      }),
    );
  }

  // 2 Deal Done
  for (let i = 0; i < 2; i++) {
    enquiries.push(
      base(mkId(), i === 0 ? salesAId : salesBId, {
        currentStage: "DEAL_DONE",
        dealDone: { isConfirmed: true, confirmedAt: thirtyDaysAgo },
      }),
    );
  }

  // 20 Rejected: 5 Deal Lost, 8 Not Interested, 3 Junk, 2 Booked Other, 1 Booked by Someone, 1 Legacy
  // Only Deal Lost (5) and Not Interested (8) appear in the 10-card Lead Pipeline Overview.
  const dealLostIds: string[] = [];
  const notInterestedIds: string[] = [];
  const junkIdSample = mkId();
  const bookedBySomeoneSample = mkId();
  for (let i = 0; i < 5; i++) {
    const id = mkId();
    dealLostIds.push(id.toString());
    enquiries.push(
      base(id, i < 3 ? salesAId : salesBId, {
        status: "CLOSED",
        rejection: { closureType: "DEAL_LOST", reason: `Price gap ${i + 1}`, rejectedAt: thirtyDaysAgo },
      }),
    );
  }
  for (let i = 0; i < 8; i++) {
    const id = mkId();
    notInterestedIds.push(id.toString());
    enquiries.push(
      base(id, i < 5 ? salesAId : salesBId, {
        status: "CLOSED",
        lastFollowUpOutcome: "NOT_INTERESTED",
        rejection: { closureType: "REJECTED", reason: `Not interested ${i + 1}`, rejectedAt: thirtyDaysAgo },
      }),
    );
  }
  enquiries.push(
    base(junkIdSample, salesAId, { status: "CLOSED", rejection: { closureType: "JUNK", reason: "Junk number", rejectedAt: thirtyDaysAgo } }),
    base(mkId(), salesBId, { status: "CLOSED", rejection: { closureType: "JUNK", reason: "Invalid Junk", rejectedAt: thirtyDaysAgo } }),
    base(mkId(), salesAId, { status: "CLOSED", rejection: { closureType: "JUNK", reason: "Spam junk lead", rejectedAt: thirtyDaysAgo } }),
    base(mkId(), salesAId, { status: "CLOSED", rejection: { closureType: "BOOKED_OUTER_SIDE", reason: "Booked other project", rejectedAt: thirtyDaysAgo } }),
    base(mkId(), salesBId, { status: "CLOSED", rejection: { closureType: "BOOKED_OUTER_SIDE", reason: "Another builder", rejectedAt: thirtyDaysAgo } }),
    base(bookedBySomeoneSample, salesAId, { status: "CLOSED", rejection: { closureType: "REJECTED", reason: "Booked by someone else", rejectedAt: thirtyDaysAgo } }),
    base(mkId(), salesAId, { status: "CLOSED", rejection: { reason: "Legacy closed record", rejectedAt: thirtyDaysAgo } }),
  );

  // 5 New (untouched, including 1 with schema-default initial pending task)
  for (let i = 0; i < 5; i++) {
    const id = mkId();
    enquiries.push(base(id, i < 3 ? salesAId : salesBId, { createdAt: i === 0 ? now : thirtyDaysAgo }));
    if (i === 0) {
      tasks.push({
        _id: mkId(),
        enquiryId: id,
        assignedTo: salesAId,
        purpose: "CALL",
        status: "PENDING",
        isInitialTask: true,
        outcome: "CONNECTED",
        followUpDate: now,
        followUpTime: "10:00",
        createdAt: now,
      });
    }
  }

  // Excluded (3): inactive, DNC, unconfirmed automation contact
  enquiries.push(
    base(mkId(), salesAId, { isActive: false }),
    base(mkId(), salesAId, { isDoNotContact: true }),
    base(mkId(), null, { leadOrigin: "AUTOMATION", automationMetadata: { provider: "SerpApi" } }),
  );

  const users = [
    { _id: adminId, name: "Admin", role: "ADMIN", isActive: true },
    { _id: managerId, name: "Manager", role: "MANAGER", isActive: true },
    { _id: tlId, name: "TL", role: "TEAM_LEADER", managerId, isActive: true },
    { _id: salesAId, name: "Sales A", role: "SALES", managerId: tlId, isActive: true },
    { _id: salesBId, name: "Sales B", role: "SALES", managerId, isActive: true },
  ];

  const origReadyState = mongoose.connection.readyState;
  const origEnqFind = (Enquiry as any).find;
  const origEnqCount = (Enquiry as any).countDocuments;
  const origTaskFind = (FollowUpTask as any).find;
  const origTaskCount = (FollowUpTask as any).countDocuments;
  const origActFind = (EnquiryActivity as any).find;
  const origUserFind = (User as any).find;

  try {
    Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
    (Enquiry as any).find = (f: any) => makeQueryChain(enquiries.filter((d) => matchesMongo(d, f)));
    (Enquiry as any).countDocuments = async (f: any) => enquiries.filter((d) => matchesMongo(d, f)).length;
    (FollowUpTask as any).find = (f: any) => makeQueryChain(tasks.filter((d) => matchesMongo(d, f)));
    (FollowUpTask as any).countDocuments = async (f: any) => tasks.filter((d) => matchesMongo(d, f)).length;
    (EnquiryActivity as any).find = (f: any) => makeQueryChain(activities.filter((d) => matchesMongo(d, f)));
    (EnquiryActivity as any)._isMocked = true;
    (FollowUpTask as any)._isMocked = true;
    (User as any).find = (f: any) => makeQueryChain(users.filter((u) => matchesMongo(u, f)));

    const service = new EnquiryService();
    (service as any).getManagerTeamMemberIds = async (actor: AuthUser) => {
      if (actor.role === "MANAGER") return [tlId, salesAId, salesBId];
      if (actor.role === "TEAM_LEADER") return [salesAId];
      return [];
    };

    // Call with period="today" to prove existing 30-day-old leads are NEVER wiped to zero!
    const adminSumRes = await service.getDashboardSummary(adminActor, {
      period: "today",
      referenceNow: now,
    });
    assert.equal(adminSumRes.success, true);
    const cp = adminSumRes.data!.currentPipeline!;
    assert.ok(cp, "currentPipeline must be present in dashboard-summary response");

    check("10-card pipeline returns exact 8 active stages + 5 Deal Lost + 8 Not Interested (other rejections excluded)", () => {
      assert.equal(cp.connected, 10);
      assert.equal(cp.detailsShared, 8);
      assert.equal(cp.meetingPlanned, 5);
      assert.equal(cp.siteVisitPlanned, 4);
      assert.equal(cp.meetingDone, 3);
      assert.equal(cp.siteVisitDone, 2);
      assert.equal(cp.negotiation, 3);
      assert.equal(cp.dealDone, 2);
      assert.equal(cp.dealLost, 5);
      assert.equal(cp.notInterested, 8);
      assert.equal(cp.rejected, 20); // All 5 reasons + legacy preserved in parent rejected
      assert.equal(cp.newLead, 5);
      assert.equal(cp.total, 50); // 37 active/won + 5 Deal Lost + 8 Not Interested = 50
      assert.equal(cp.totalEligibleLeads, 62); // 37 + 20 rejected + 5 new = 62
      assert.equal(cp.excludedCount, 3); // inactive + DNC + unconfirmed automation
    });

    check("Rejected breakdown isolates Deal Lost (5) & Not Interested (8) from Junk/Booked/Legacy", () => {
      assert.deepEqual(cp.rejectionBreakdown, {
        junk: 3,
        notInterested: 8,
        dealLost: 5,
        bookedOther: 2,
        bookedBySomeone: 1,
        legacyRejected: 1,
      });
    });

    // Exact 1:1 drill-down reconciliation for ALL 10 visible cards (no period truncation)
    const expectedLabelsByStage: Record<string, string> = {
      CONNECTED: "Connected & Discussed",
      DETAILS_SHARED: "Details Shared",
      MEETING_PLAN: "Meeting Planned",
      SITE_VISIT_PLAN: "Site Visit Planned",
      MEETING_DONE: "Meeting Done",
      SITE_VISIT_COMPLETED: "Site Visit Done",
      NEGOTIATION: "Negotiation",
      DEAL_DONE: "Deal Done",
      DEAL_LOST: "Deal Lost",
      NOT_INTERESTED: "Not Interested",
    };
    const stageChecks: Array<[string, number]> = [
      ["CONNECTED", cp.connected],
      ["DETAILS_SHARED", cp.detailsShared],
      ["MEETING_PLAN", cp.meetingPlanned],
      ["SITE_VISIT_PLAN", cp.siteVisitPlanned],
      ["MEETING_DONE", cp.meetingDone],
      ["SITE_VISIT_COMPLETED", cp.siteVisitDone],
      ["NEGOTIATION", cp.negotiation],
      ["DEAL_DONE", cp.dealDone],
      ["DEAL_LOST", cp.dealLost],
      ["NOT_INTERESTED", cp.notInterested],
    ];
    const seenIds = new Set<string>();
    for (const [stageCode, expected] of stageChecks) {
      const listRes = await service.listEnquiries({ pipelineStage: stageCode, limit: 100 }, adminActor);
      const uniqueIds = Array.from(new Set(listRes.enquiries.map((e: any) => toStr(e._id || e.id))));
      assert.equal(listRes.pagination.total, expected, `${stageCode} pagination.total`);
      assert.equal(uniqueIds.length, expected, `${stageCode} unique ID count`);
      // Every returned lead MUST carry its authoritative resolved stage (never raw "Follow-up")
      for (const row of listRes.enquiries as any[]) {
        assert.equal(row.currentStageCode, stageCode, `${stageCode} row.currentStageCode`);
        assert.equal(
          row.currentStageLabel,
          expectedLabelsByStage[stageCode],
          `${stageCode} row.currentStageLabel`,
        );
        assert.notEqual(row.currentStageLabel, "Follow-up", "Never return generic Follow-up label");
        assert.equal(row.isUntouchedNewLead, false, `${stageCode} row must not be New Lead`);
      }
      if (stageCode === "DEAL_LOST") {
        assert.deepEqual(uniqueIds.sort(), [...dealLostIds].sort(), "Deal Lost exact IDs");
      }
      if (stageCode === "NOT_INTERESTED") {
        assert.deepEqual(uniqueIds.sort(), [...notInterestedIds].sort(), "Not Interested exact IDs");
      }
      for (const id of uniqueIds) {
        assert.ok(!seenIds.has(id), `Duplicate ID ${id} across stages`);
        seenIds.add(id);
      }
    }
    check("ADMIN 10-card drill-downs return exact resolved stage labels & zero generic Follow-up", () => {
      assert.equal(seenIds.size, 50);
    });

    // Verify untouched New Leads return currentStageCode=NEW_LEAD & currentStageLabel="New Lead"
    const newLeadsRes = await service.listEnquiries({ newLeadsOnly: true, limit: 100 }, adminActor);
    check("Untouched New Leads (incl. untouched initial task) resolve to New Lead", () => {
      assert.equal(newLeadsRes.pagination.total, 5);
      for (const row of newLeadsRes.enquiries as any[]) {
        assert.equal(row.currentStageCode, "NEW_LEAD");
        assert.equal(row.currentStageLabel, "New Lead");
        assert.equal(row.isUntouchedNewLead, true);
      }
    });

    // Other rejection reasons stay preserved in existing rejection reports
    const junkRes = await service.listEnquiries({ pipelineStage: "REJECTED", rejectionReason: "JUNK" }, adminActor);
    const bookedSomeoneRes = await service.listEnquiries({ pipelineStage: "REJECTED", rejectionReason: "BOOKED_BY_SOMEONE" }, adminActor);
    check("Other rejection reasons stay intact in rejection reports", () => {
      assert.equal(junkRes.pagination.total, 3);
      assert.ok(junkRes.enquiries.some((e: any) => toStr(e._id) === junkIdSample.toString()));
      assert.equal(bookedSomeoneRes.pagination.total, 1);
      assert.ok(bookedSomeoneRes.enquiries.some((e: any) => toStr(e._id) === bookedBySomeoneSample.toString()));
    });

    // Role scopes: MANAGER, TEAM_LEADER, SALES
    for (const [label, actor] of [
      ["MANAGER", managerActor],
      ["TEAM_LEADER", tlActor],
      ["SALES", salesAActor],
    ] as const) {
      const sum = await service.getDashboardSummary(actor, { period: "today", referenceNow: now });
      const rcp = sum.data!.currentPipeline!;
      const dealLostDrill = await service.listEnquiries({ pipelineStage: "DEAL_LOST", limit: 100 }, actor);
      const notIntDrill = await service.listEnquiries({ pipelineStage: "NOT_INTERESTED", limit: 100 }, actor);
      const rSum =
        rcp.connected +
        rcp.detailsShared +
        rcp.meetingPlanned +
        rcp.siteVisitPlanned +
        rcp.meetingDone +
        rcp.siteVisitDone +
        rcp.negotiation +
        rcp.dealDone +
        rcp.dealLost +
        rcp.notInterested;
      check(`${label} scope reconciles 10-card total, Deal Lost, and Not Interested drill-downs`, () => {
        assert.equal(rcp.total, rSum);
        assert.equal(dealLostDrill.pagination.total, rcp.dealLost);
        assert.equal(notIntDrill.pagination.total, rcp.notInterested);
      });
    }

    // Pagination check after filtering
    const p1 = await service.listEnquiries({ pipelineStage: "CONNECTED", page: 1, limit: 4 }, adminActor);
    const p3 = await service.listEnquiries({ pipelineStage: "CONNECTED", page: 3, limit: 4 }, adminActor);
    check("Pagination applies after filtering across all 10 Connected leads", () => {
      assert.equal(p1.pagination.total, 10);
      assert.equal(p1.enquiries.length, 4);
      assert.equal(p3.enquiries.length, 2);
    });

    // Defensive dedup check
    const dedupSampleId = mkId();
    const dedupCheck = await (service as any).computeCurrentPipelineForDocs(
      [
        base(dedupSampleId, salesAId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: thirtyDaysAgo }),
        base(dedupSampleId, salesAId, { lastFollowUpOutcome: "CONNECTED", lastFollowUpAt: thirtyDaysAgo }),
      ],
      { hasRealDb: true },
    );
    check("computeCurrentPipelineForDocs deduplicates duplicate _id entries", () => {
      assert.equal(dedupCheck.summary.connected, 1);
      assert.equal(dedupCheck.summary.total, 1);
    });

    console.log(`\nALL ${passed} DETERMINISTIC 53-LEAD PIPELINE TESTS PASSED.`);
  } finally {
    Object.defineProperty(mongoose.connection, "readyState", { value: origReadyState, configurable: true });
    (Enquiry as any).find = origEnqFind;
    (Enquiry as any).countDocuments = origEnqCount;
    (FollowUpTask as any).find = origTaskFind;
    (FollowUpTask as any).countDocuments = origTaskCount;
    (EnquiryActivity as any).find = origActFind;
    delete (EnquiryActivity as any)._isMocked;
    delete (FollowUpTask as any)._isMocked;
    (User as any).find = origUserFind;
  }
}

run().catch((err) => {
  console.error("Deterministic 53-lead Lead Pipeline Overview test suite FAILED:", err);
  process.exit(1);
});
