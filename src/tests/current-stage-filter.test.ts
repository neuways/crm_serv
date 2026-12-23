/**
 * Neuways CRM - Backend Authoritative Current Stage Filter Regression Tests
 * Verifies resolveAuthoritativeJourneyStageForDoc & listEnquiries stage filtering
 * across all 4 roles without modifying DB records or dashboard counts.
 */

import { Types } from "mongoose";
import { resolveAuthoritativeJourneyStageForDoc, EnquiryService } from "../services/enquiry.service.js";
import { Enquiry } from "../models/enquiry.model.js";
import { FollowUpTask } from "../models/follow-up-task.model.js";
import { EnquiryActivity } from "../models/enquiry-activity.model.js";
import { User } from "../models/user.model.js";
import type { AuthUser } from "../types/auth.types.js";

let passed = 0;
function check(cond: boolean, label: string) {
  if (!cond) {
    console.error(`[FAIL] ${label}`);
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`[PASS] ${label}`);
}

function makeChain(items: any[]) {
  const chain: any = {
    select() { return chain; },
    sort() { return chain; },
    skip() { return chain; },
    limit() { return chain; },
    populate() { return chain; },
    lean() { return Promise.resolve(items); },
    then(res: any, rej: any) { return Promise.resolve(items).then(res, rej); },
    catch(rej: any) { return Promise.resolve(items).catch(rej); },
  };
  return chain;
}

async function runTests() {
  console.log("=================================================================");
  console.log("Neuways CRM - Backend Authoritative Current Stage Filter Tests");
  console.log("=================================================================\n");

  // 1. Unit checks for resolveAuthoritativeJourneyStageForDoc
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP" }) === "FOLLOW_UP", "Fresh lead -> FOLLOW_UP");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", lastFollowUpOutcome: "NO_ANSWER" }) === "FOLLOW_UP", "NO_ANSWER only -> FOLLOW_UP");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", lastFollowUpOutcome: "SWITCHED_OFF" }) === "FOLLOW_UP", "SWITCHED_OFF only -> FOLLOW_UP");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", lastFollowUpOutcome: "CONNECTED" }) === "CONNECTED", "CONNECTED -> CONNECTED");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", journeyProgress: 20, journeyProgressStage: "Details Shared" }) === "DETAILS_SHARED", "Details Shared -> DETAILS_SHARED");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", meetingPlan: { meetingDate: "2026-12-28", status: "SCHEDULED" }, lastFollowUpOutcome: "NO_ANSWER" }) === "MEETING_SCHEDULED", "Meeting Planned preserved after NO_ANSWER");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", meetingPlan: { meetingDate: "2026-12-20", isCompleted: true }, lastFollowUpOutcome: "SWITCHED_OFF" }) === "MEETING_DONE", "Meeting Done preserved after SWITCHED_OFF");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", siteVisitPlan: { siteVisitDate: "2026-12-29", status: "SCHEDULED" } }) === "SITE_VISIT_PLANNED", "Site Visit Planned -> SITE_VISIT_PLANNED");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", siteVisitPlan: { siteVisitDate: "2026-12-21", isCompleted: true } }) === "SITE_VISIT_COMPLETED", "Site Visit Done -> SITE_VISIT_COMPLETED");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", negotiation: { finalNegotiatedAmount: 7500000 }, lastFollowUpOutcome: "NO_ANSWER" }) === "NEGOTIATION", "Negotiation preserved after NO_ANSWER");
  check(resolveAuthoritativeJourneyStageForDoc({ currentStage: "FOLLOW_UP", dealDone: { isConfirmed: true } }) === "DEAL_DONE", "Deal Done -> DEAL_DONE");

  // 2. Service filter consistency across all 4 roles
  const origFind = (Enquiry as any).find;
  const origCount = (Enquiry as any).countDocuments;
  const origTaskFind = (FollowUpTask as any).find;
  const origActFind = (EnquiryActivity as any).find;
  const origUserFind = (User as any).find;

  try {
    const adminId = new Types.ObjectId();
    const mgrId = new Types.ObjectId();
    const tlId = new Types.ObjectId();
    const salesId = new Types.ObjectId();

    const actors: AuthUser[] = [
      { id: adminId.toString(), name: "Admin", email: "a@t.local", role: "ADMIN" },
      { id: mgrId.toString(), name: "Manager", email: "m@t.local", role: "MANAGER" },
      { id: tlId.toString(), name: "TL", email: "t@t.local", role: "TEAM_LEADER" },
      { id: salesId.toString(), name: "Sales", email: "s@t.local", role: "SALES" },
    ];

    const users = [
      { _id: adminId, name: "Admin", role: "ADMIN", isActive: true },
      { _id: mgrId, name: "Manager", role: "MANAGER", isActive: true },
      { _id: tlId, name: "TL", role: "TEAM_LEADER", managerId: mgrId, isActive: true },
      { _id: salesId, name: "Sales", role: "SALES", managerId: tlId, isActive: true },
    ];

    const idMeeting = new Types.ObjectId();
    const idNeg = new Types.ObjectId();
    const idFresh = new Types.ObjectId();

    const leads = [
      { _id: idMeeting, name: "Meeting Lead", mobile: "9811111111", status: "ACTIVE", isActive: true, assignedTo: salesId, managerId: mgrId, teamLeaderId: tlId, currentStage: "FOLLOW_UP", lastFollowUpOutcome: "NO_ANSWER", meetingPlan: { meetingDate: "2026-12-28", status: "SCHEDULED" }, createdAt: new Date(), updatedAt: new Date() },
      { _id: idNeg, name: "Neg Lead", mobile: "9822222222", status: "ACTIVE", isActive: true, assignedTo: salesId, managerId: mgrId, teamLeaderId: tlId, currentStage: "FOLLOW_UP", lastFollowUpOutcome: "SWITCHED_OFF", negotiation: { quotedPrice: 8000000 }, createdAt: new Date(), updatedAt: new Date() },
      { _id: idFresh, name: "Fresh Lead", mobile: "9833333333", status: "ACTIVE", isActive: true, assignedTo: salesId, managerId: mgrId, teamLeaderId: tlId, currentStage: "FOLLOW_UP", createdAt: new Date(), updatedAt: new Date() },
    ];

    const applyMockIdFilter = (filter: any) => {
      let rows = [...leads];
      if (filter?.$and && Array.isArray(filter.$and)) {
        for (const clause of filter.$and) {
          if (clause?._id?.$in) {
            const set = new Set(clause._id.$in.map((x: any) => x.toString()));
            rows = rows.filter((l) => set.has(l._id.toString()));
          }
        }
      }
      return rows;
    };

    (User as any).find = () => makeChain(users);
    (Enquiry as any).find = (filter: any) => makeChain(applyMockIdFilter(filter));
    (Enquiry as any).countDocuments = async (filter: any) => applyMockIdFilter(filter).length;
    (FollowUpTask as any).find = () => makeChain([]);
    (EnquiryActivity as any).find = () => makeChain([]);

    const service = new EnquiryService();
    for (const actor of actors) {
      const mRes = await service.listEnquiries({ currentStage: "MEETING_SCHEDULED", status: "ACTIVE" } as any, actor);
      check(mRes.success && mRes.enquiries.length === 1 && mRes.enquiries[0]._id.toString() === idMeeting.toString(), `${actor.role}: MEETING_SCHEDULED filter matches Meeting Planned lead`);

      const nRes = await service.listEnquiries({ currentStage: "NEGOTIATION", status: "ACTIVE" } as any, actor);
      check(nRes.success && nRes.enquiries.length === 1 && nRes.enquiries[0]._id.toString() === idNeg.toString(), `${actor.role}: NEGOTIATION filter matches Negotiation lead`);

      const fRes = await service.listEnquiries({ currentStage: "FOLLOW_UP", status: "ACTIVE" } as any, actor);
      check(fRes.success && fRes.enquiries.length === 1 && fRes.enquiries[0]._id.toString() === idFresh.toString(), `${actor.role}: FOLLOW_UP filter excludes advanced leads`);
    }

    console.log(`\nALL ${passed} BACKEND CURRENT STAGE FILTER ASSERTIONS PASSED.`);
  } finally {
    (Enquiry as any).find = origFind;
    (Enquiry as any).countDocuments = origCount;
    (FollowUpTask as any).find = origTaskFind;
    (EnquiryActivity as any).find = origActFind;
    (User as any).find = origUserFind;
  }
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
