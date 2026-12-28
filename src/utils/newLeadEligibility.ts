import { Types } from "mongoose";

/**
 * Error thrown when historical follow-up activity or task records cannot be
 * queried reliably while evaluating New Leads eligibility.
 * Callers MUST fail closed (HTTP 503) rather than classifying leads as untouched.
 */
export class NewLeadEligibilityError extends Error {
  statusCode = 503;
  code = "NEW_LEADS_ELIGIBILITY_UNAVAILABLE";

  constructor(
    message = "Unable to verify New Leads follow-up history right now. Please try again.",
  ) {
    super(message);
    this.name = "NewLeadEligibilityError";
  }
}

/**
 * Activity types representing a genuine employee follow-up, call attempt,
 * interaction remark, workflow progression, task status change, closure, or DNC action.
 *
 * Explicitly excluded so newly created, imported, or reassigned untouched leads remain NEW:
 * - ENQUIRY_CREATED, BULK_IMPORTED, LEAD_ASSIGNED, ASSIGNMENT_CHANGED
 * - DUPLICATE_DETECTED, DUPLICATE_MATCH_DETECTED, DUPLICATE_REOPENED
 * - WORK_REPORT_SUBMITTED, LEAD_UPDATED (metadata-only edits)
 */
export const NON_NEW_LEAD_ACTIVITY_TYPES = [
  "REMARK_ADDED",
  "REMARK",
  "CALL_ATTEMPT",
  "MEETING_PLANNED",
  "MEETING_COMPLETED",
  "MEETING_CANCELLED",
  "SITE_VISIT_PLANNED",
  "SITE_VISIT_COMPLETED",
  "SITE_VISIT_CANCELLED",
  "DEAL_COMPLETED",
  "TASK_STATUS_CHANGED",
  "WORKFLOW_STAGE_CHANGED",
  "STATUS_CHANGED",
  "STATUS_CHANGE",
  "LEAD_REJECTED",
  "DEAL_LOST",
  "DO_NOT_CONTACT_ENABLED",
  "DO_NOT_CONTACT_REVOKED",
  "JOURNEY_MILESTONE_CORRECTED",
] as const;

export const NON_NEW_LEAD_ACTIVITY_TYPE_SET = new Set<string>(
  NON_NEW_LEAD_ACTIVITY_TYPES,
);

const FOLLOW_UP_STAGE_ALIASES_UPPER = new Set<string>([
  "FOLLOW_UP",
  "FOLLOW-UP",
  "FOLLOW UP",
  "01. FOLLOW-UP",
  "01. FOLLOW_UP",
  "01. FOLLOW UP",
]);

const ELIGIBILITY_QUERY_CHUNK_SIZE = 1000;

const toRefIdString = (raw: unknown): string | null => {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (raw instanceof Types.ObjectId) return raw.toString();
  if (typeof raw === "object") {
    const obj = raw as { _id?: unknown; id?: unknown; toString?: () => string };
    if (obj._id) return toRefIdString(obj._id);
    if (obj.id) return toRefIdString(obj.id);
    if (typeof obj.toString === "function") {
      const s = obj.toString();
      return s && s !== "[object Object]" ? s : null;
    }
  }
  return null;
};

const hasNonEmptyString = (val: unknown): boolean =>
  typeof val === "string" && val.trim().length > 0;

/**
 * Returns true if the given activity document proves an employee has already
 * performed a genuine follow-up, interaction, outcome, manual scheduling,
 * or workflow action on the enquiry.
 *
 * System-only events, initial enquiry creation remarks, assignment/reassignment
 * history, duplicate alerts, and metadata-only edits return false.
 */
export function isQualifyingFollowUpActivityForNewLeads(act: any): boolean {
  if (!act || typeof act !== "object") return false;
  if (act.isSystem === true) return false;
  if (String(act.actorRole || "").trim().toUpperCase() === "SYSTEM") {
    return false;
  }
  if (act.metadata?.isInitialRemark === true) return false;
  if (act.metadata?.isSystemSync === true) return false;

  // Any explicit follow-up outcome on a non-system activity disqualifies NEW,
  // regardless of creator, performer, owner, or legacy activity type.
  if (
    hasNonEmptyString(act.outcome) ||
    hasNonEmptyString(act.metadata?.outcome) ||
    hasNonEmptyString(act.metadata?.interactionOutcome)
  ) {
    return true;
  }

  const typeUpper = String(act.type || "").trim().toUpperCase();
  if (!typeUpper) return false;
  return NON_NEW_LEAD_ACTIVITY_TYPE_SET.has(typeUpper);
}

/**
 * Returns true if the given FollowUpTask proves an employee has manually
 * initiated, completed, rescheduled, cancelled, updated, or logged an outcome
 * on a follow-up workflow.
 *
 * System-generated untouched initial pending tasks (`isInitialTask: true`,
 * `status: 'PENDING'`, with zero manual mutation metadata) return false so
 * untouched leads remain NEW even after their initial automatic due time passes.
 */
export function isQualifyingFollowUpTaskForNewLeads(task: any): boolean {
  if (!task || typeof task !== "object") return false;

  // Non-initial tasks (manually scheduled follow-ups, callbacks, retries,
  // meetings, site visits, etc.) always indicate follow-up workflow started.
  if (task.isInitialTask !== true) return true;

  const statusUpper = String(task.status || "").trim().toUpperCase();
  if (statusUpper !== "PENDING") return true;

  // Initial task that was manually updated, rescheduled, given a non-default outcome,
  // or had its status mutated by an employee immediately disqualifies NEW.
  // Note: FollowUpTask schema defaults `outcome` to 'CONNECTED' on creation, so an
  // untouched PENDING initial task carrying only that default without any mutation
  // metadata must remain eligible as a NEW lead.
  const outcomeUpper = String(task.outcome || "").trim().toUpperCase();
  const isSchemaDefaultInitialOutcome =
    outcomeUpper === "CONNECTED" &&
    !task.completedAt &&
    !task.completedBy &&
    !task.statusChangedAt &&
    !task.statusChangedBy &&
    !hasNonEmptyString(task.previousStatus);
  if (outcomeUpper && !isSchemaDefaultInitialOutcome) return true;
  if (hasNonEmptyString(task.previousStatus)) return true;
  if (task.previousFollowUpDate || task.previousFollowUpTime) return true;
  if (task.rescheduledDate || task.rescheduledTime) return true;
  if (task.completedAt || task.completedBy) return true;
  if (task.statusChangedAt || task.statusChangedBy) return true;
  if (hasNonEmptyString(task.cancellationReason)) return true;

  return false;
}

/**
 * Authoritative summary-level eligibility check for New Leads.
 * MUST always be combined with `findHistoricallyProcessedEnquiryIds()`
 * before classifying any lead as NEW — summary fields alone are NOT sufficient.
 */
export function isEnquiryDocEligibleForNewLeads(
  doc: any,
  options?: {
    isUnconfirmedAutomation?: (d: any) => boolean;
  },
): boolean {
  if (!doc || typeof doc !== "object") return false;
  if (options?.isUnconfirmedAutomation?.(doc)) return false;
  if (doc.status && doc.status !== "ACTIVE") return false;
  if (doc.isActive === false) return false;
  if (doc.isDoNotContact === true) return false;
  if (doc.dealDone?.isConfirmed === true) return false;
  if (doc.rejection?.reason || doc.rejection?.closureType) return false;

  const rawStage = String(doc.currentStage || "FOLLOW_UP")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ");
  if (!FOLLOW_UP_STAGE_ALIASES_UPPER.has(rawStage)) return false;

  if (doc.lastFollowUpOutcome || doc.lastFollowUpAt) return false;
  if (doc.qualification?.isQualified === true) return false;
  if (typeof doc.journeyProgress === "number" && doc.journeyProgress > 0) {
    return false;
  }
  if (Array.isArray(doc.journeyMilestones) && doc.journeyMilestones.length > 0) {
    return false;
  }

  if (
    doc.meetingPlan?.meetingDate ||
    doc.meetingPlan?.isCompleted === true ||
    doc.meetingPlan?.isCancelled === true ||
    doc.meetingPlan?.status
  ) {
    return false;
  }
  if (
    doc.siteVisitPlan?.siteVisitDate ||
    doc.siteVisitPlan?.isCompleted === true ||
    doc.siteVisitPlan?.isCancelled === true ||
    doc.siteVisitPlan?.status
  ) {
    return false;
  }
  if (
    doc.negotiation?.updatedAt ||
    (doc.negotiation?.quotedPrice !== undefined &&
      doc.negotiation?.quotedPrice !== null) ||
    (doc.negotiation?.customerOfferedPrice !== undefined &&
      doc.negotiation?.customerOfferedPrice !== null) ||
    (doc.negotiation?.finalNegotiatedAmount !== undefined &&
      doc.negotiation?.finalNegotiatedAmount !== null)
  ) {
    return false;
  }

  return true;
}

/**
 * Authoritative ALL-TIME batched check against EnquiryActivity and FollowUpTask.
 *
 * - Never filters by date range (changing Today / Week / Month filters can never
 *   make a previously contacted lead become NEW again).
 * - Never filters by performer/owner (reassignment never resets history).
 * - Chunks large ID lists to avoid N+1 queries and oversized $in arrays.
 * - Fails CLOSED: throws `NewLeadEligibilityError` if either query fails or
 *   returns an invalid response, never silently returning an empty set.
 */
export async function findHistoricallyProcessedEnquiryIds(
  enquiryIds: ReadonlyArray<string | Types.ObjectId>,
  models: {
    EnquiryActivity: any;
    FollowUpTask: any;
  },
  options?: {
    canQueryActivities?: boolean;
    canQueryTasks?: boolean;
  },
): Promise<Set<string>> {
  const processedIds = new Set<string>();
  const uniqueIdStrings = Array.from(
    new Set(
      enquiryIds
        .map((id) => toRefIdString(id))
        .filter((id): id is string => Boolean(id)),
    ),
  );
  if (uniqueIdStrings.length === 0) return processedIds;

  const canQueryActivities = options?.canQueryActivities ?? true;
  const canQueryTasks = options?.canQueryTasks ?? true;

  for (let i = 0; i < uniqueIdStrings.length; i += ELIGIBILITY_QUERY_CHUNK_SIZE) {
    const chunkStrs = uniqueIdStrings.slice(i, i + ELIGIBILITY_QUERY_CHUNK_SIZE);
    const chunkObjIds = chunkStrs.map((id) =>
      Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : id,
    );

    const activityPromise: Promise<any[]> =
      canQueryActivities && typeof models.EnquiryActivity?.find === "function"
        ? (async () => {
            try {
              let aq: any = models.EnquiryActivity.find({
                enquiryId: { $in: chunkObjIds },
              });
              if (typeof aq?.select === "function") {
                aq = aq.select("enquiryId type outcome isSystem actorRole metadata");
              }
              if (typeof aq?.lean === "function") aq = aq.lean();
              const rows = await aq;
              if (!Array.isArray(rows)) {
                throw new Error("Invalid EnquiryActivity query response");
              }
              return rows;
            } catch {
              throw new NewLeadEligibilityError();
            }
          })()
        : Promise.resolve([]);

    const taskPromise: Promise<any[]> =
      canQueryTasks && typeof models.FollowUpTask?.find === "function"
        ? (async () => {
            try {
              let tq: any = models.FollowUpTask.find({
                enquiryId: { $in: chunkObjIds },
              });
              if (typeof tq?.select === "function") {
                tq = tq.select(
                  "enquiryId status isInitialTask outcome previousStatus previousFollowUpDate previousFollowUpTime rescheduledDate rescheduledTime completedAt completedBy statusChangedAt statusChangedBy cancellationReason",
                );
              }
              if (typeof tq?.lean === "function") tq = tq.lean();
              const rows = await tq;
              if (!Array.isArray(rows)) {
                throw new Error("Invalid FollowUpTask query response");
              }
              return rows;
            } catch {
              throw new NewLeadEligibilityError();
            }
          })()
        : Promise.resolve([]);

    const [activityRows, taskRows] = await Promise.all([
      activityPromise,
      taskPromise,
    ]);

    for (const act of activityRows) {
      if (!isQualifyingFollowUpActivityForNewLeads(act)) continue;
      const eid = toRefIdString(act?.enquiryId);
      if (eid) processedIds.add(eid);
    }

    for (const task of taskRows) {
      if (!isQualifyingFollowUpTaskForNewLeads(task)) continue;
      const eid = toRefIdString(task?.enquiryId);
      if (eid) processedIds.add(eid);
    }
  }

  return processedIds;
}
