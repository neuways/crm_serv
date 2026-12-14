/**
 * Safe, Idempotent Assignment History Backfill Script (Dry-Run by Default)
 *
 * USAGE:
 *   Dry-run preview (default, zero DB writes):
 *     npx tsx server/src/scripts/backfill-assignment-history.ts --dry-run
 *
 *   Apply backfill (only after reviewing dry-run summary):
 *     npx tsx server/src/scripts/backfill-assignment-history.ts --apply --batch-size=250
 *
 * GUARANTEES:
 * - Never deletes or alters customer info, createdById, createdAt, or existing follow-ups.
 * - Uses deterministic `idempotencyKey` (`migrated-activity:<activityId>` and
 *   `migrated-enquiry-current:<enquiryId>`) so re-runs cannot duplicate history records.
 * - Marks genuinely missing historical attribution explicitly as `UNKNOWN_LEGACY` / `UNKNOWN`
 *   instead of guessing or substituting `createdById`.
 */

import dotenv from 'dotenv';
import mongoose, { Types } from 'mongoose';
import { connectDB } from '../config/db.js';
import { Enquiry } from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import {
  AssignmentActorRole,
  AssignmentEventType,
  AssignmentMethodType,
  AssignmentSourceType,
  LeadAssignmentHistory,
} from '../models/lead-assignment-history.model.js';
import {
  loadEmployeeDirectoryMap,
  resolveSupervisorChainForUser,
} from '../services/hierarchy-auth.service.js';

dotenv.config();

interface CliFlags {
  apply: boolean;
  batchSize: number;
}

function parseFlags(): CliFlags {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  let batchSize = 200;
  for (const arg of args) {
    if (arg.startsWith('--batch-size=')) {
      const n = Number(arg.split('=')[1]);
      if (Number.isFinite(n) && n >= 10 && n <= 2000) {
        batchSize = Math.floor(n);
      }
    }
  }
  return { apply, batchSize };
}

const toIdString = (raw: unknown): string | null => {
  if (!raw) return null;
  if (typeof raw === 'string') return raw.trim() || null;
  if (raw instanceof Types.ObjectId) return raw.toString();
  const obj = raw as { _id?: unknown; toString?: () => string };
  if (obj._id) return toIdString(obj._id);
  const s = obj.toString?.();
  return s && s !== '[object Object]' ? s : null;
};

async function runBackfill(): Promise<void> {
  const flags = parseFlags();
  console.log(
    `[BackfillAssignmentHistory] Starting in ${flags.apply ? 'APPLY (WRITE)' : 'DRY-RUN (READ-ONLY)'} mode (batchSize=${flags.batchSize})...`
  );

  await connectDB();

  try {
    const byId = await loadEmployeeDirectoryMap();
    const totalEnquiries = await Enquiry.countDocuments({ assignedTo: { $ne: null } });
    const totalAssignmentActivities = await EnquiryActivity.countDocuments({
      type: 'ASSIGNMENT_CHANGED',
    });

    console.log(`[BackfillAssignmentHistory] Assigned enquiries found: ${totalEnquiries}`);
    console.log(
      `[BackfillAssignmentHistory] Historical ASSIGNMENT_CHANGED activities found: ${totalAssignmentActivities}`
    );

    let activityHistoryCreated = 0;
    let activityHistorySkippedExisting = 0;
    let enquiryFallbackHistoryCreated = 0;
    let enquiryFallbackUnknownLegacy = 0;
    let enquiryDocsEnriched = 0;

    // 1. Replay verifiable ASSIGNMENT_CHANGED activities idempotently
    const actCursor = EnquiryActivity.find({ type: 'ASSIGNMENT_CHANGED' })
      .sort({ createdAt: 1 })
      .lean()
      .cursor({ batchSize: flags.batchSize });

    for await (const act of actCursor as AsyncIterable<any>) {
      const enquiryId = toIdString(act.enquiryId);
      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) continue;

      const idemKey = `migrated-activity:${String(act._id)}`;
      const existing = await LeadAssignmentHistory.exists({ idempotencyKey: idemKey });
      if (existing) {
        activityHistorySkippedExisting += 1;
        continue;
      }

      const meta = (act.metadata || {}) as Record<string, unknown>;
      const actorId = toIdString(act.performedBy);
      const actorNode = actorId ? byId.get(actorId) : undefined;
      const toAgentId = toIdString(meta.newAssignedTo || meta.assignedTo || meta.targetAgentId);
      const prevAgentId = toIdString(meta.previousAssignedTo);
      const toAgentNode = toAgentId ? byId.get(toAgentId) : undefined;
      const prevAgentNode = prevAgentId ? byId.get(prevAgentId) : undefined;

      const isSystemActor =
        act.isSystem === true ||
        act.actorRole === 'SYSTEM' ||
        meta.method === 'ROUND_ROBIN' ||
        meta.method === 'AUTO';

      let assignmentSource: AssignmentSourceType = 'UNKNOWN_LEGACY';
      let assignedByRole: AssignmentActorRole = 'UNKNOWN';
      let assignedByName = act.performedByName || 'Unknown / Legacy';

      if (isSystemActor) {
        assignmentSource = 'AUTOMATIC';
        assignedByRole = 'SYSTEM';
        assignedByName = 'System';
      } else if (actorId && toAgentId && actorId === toAgentId) {
        assignmentSource = 'SELF';
        assignedByRole = actorNode?.role || (act.actorRole as AssignmentActorRole) || 'SALES';
        assignedByName = actorNode?.name || act.performedByName || 'Self';
      } else if (actorNode || act.actorRole) {
        const r = (actorNode?.role || act.actorRole) as AssignmentActorRole;
        assignedByRole = r || 'UNKNOWN';
        assignedByName = actorNode?.name || act.performedByName || 'Authorized User';
        if (r === 'ADMIN') assignmentSource = 'ADMIN';
        else if (r === 'MANAGER') assignmentSource = 'MANAGER';
        else if (r === 'TEAM_LEADER') assignmentSource = 'TEAM_LEADER';
        else if (r === 'SALES') assignmentSource = 'OTHER_USER';
      }

      const chain = toAgentId
        ? resolveSupervisorChainForUser(toAgentId, byId)
        : { user: null, teamLeader: null, manager: null };

      const assignmentType: AssignmentEventType =
        !toAgentId
          ? 'UNASSIGNMENT'
          : prevAgentId && prevAgentId !== toAgentId
          ? 'REASSIGNMENT'
          : isSystemActor
          ? meta.method === 'ROUND_ROBIN'
            ? 'ROUND_ROBIN'
            : 'AUTO_ASSIGNMENT'
          : assignmentSource === 'SELF'
          ? 'SELF_ASSIGNMENT'
          : 'MANUAL_ASSIGNMENT';

      const assignmentMethod: AssignmentMethodType =
        meta.method === 'ROUND_ROBIN'
          ? 'ROUND_ROBIN'
          : meta.method === 'BULK_UPLOAD'
          ? 'BULK_UPLOAD'
          : meta.method === 'BULK_ASSIGN'
          ? 'BULK_ASSIGN'
          : isSystemActor
          ? 'SYSTEM'
          : 'MANUAL';

      if (flags.apply) {
        try {
          await LeadAssignmentHistory.create({
            enquiryId: new Types.ObjectId(enquiryId),
            previousAssignedTo:
              prevAgentId && Types.ObjectId.isValid(prevAgentId)
                ? new Types.ObjectId(prevAgentId)
                : null,
            previousAssignedToName: prevAgentNode?.name || null,
            assignedTo:
              toAgentId && Types.ObjectId.isValid(toAgentId)
                ? new Types.ObjectId(toAgentId)
                : null,
            assignedToName: toAgentNode?.name || null,
            assignedToRole: toAgentNode?.role || null,
            assignedBy:
              !isSystemActor && actorId && Types.ObjectId.isValid(actorId)
                ? new Types.ObjectId(actorId)
                : null,
            assignedByName,
            assignedByRole,
            assignmentSource,
            assignmentType,
            assignmentMethod,
            assignmentReason: typeof act.note === 'string' ? act.note.slice(0, 500) : null,
            teamLeaderId: chain.teamLeader?._id || null,
            managerId: chain.manager?._id || null,
            isSystem: isSystemActor,
            idempotencyKey: idemKey,
            assignedAt: act.createdAt || new Date(),
          });
        } catch (err: any) {
          if (err?.code === 11000) {
            activityHistorySkippedExisting += 1;
            continue;
          }
          throw err;
        }
      }
      activityHistoryCreated += 1;
    }

    // 2. Ensure currently assigned leads without ANY history record get a truthful snapshot
    //    (explicitly marking missing assigner metadata as UNKNOWN_LEGACY, never guessing).
    const enquiryCursor = Enquiry.find({ assignedTo: { $ne: null } })
      .select(
        '_id assignedTo assignedBy assignedByName assignedByRole assignmentSource assignmentType assignmentMethod assignedAt teamLeaderId managerId createdAt'
      )
      .lean()
      .cursor({ batchSize: flags.batchSize });

    for await (const lead of enquiryCursor as AsyncIterable<any>) {
      const enquiryId = toIdString(lead._id);
      const assigneeId = toIdString(lead.assignedTo);
      if (!enquiryId || !assigneeId) continue;

      const assigneeNode = byId.get(assigneeId);
      const chain = resolveSupervisorChainForUser(assigneeId, byId);
      const assignedById = toIdString(lead.assignedBy);
      const assignedByNode = assignedById ? byId.get(assignedById) : undefined;

      // Determine truthful attribution without substituting createdById
      let assignmentSource: AssignmentSourceType =
        (lead.assignmentSource as AssignmentSourceType) || 'UNKNOWN_LEGACY';
      let assignedByRole: AssignmentActorRole =
        (lead.assignedByRole as AssignmentActorRole) || 'UNKNOWN';
      let assignedByName =
        (typeof lead.assignedByName === 'string' && lead.assignedByName.trim()) ||
        'Unknown / Legacy';

      if (assignedById && assignedByNode) {
        assignedByRole = assignedByNode.role;
        assignedByName = assignedByNode.name;
        assignmentSource =
          assignedById === assigneeId
            ? 'SELF'
            : assignedByNode.role === 'ADMIN'
            ? 'ADMIN'
            : assignedByNode.role === 'MANAGER'
            ? 'MANAGER'
            : assignedByNode.role === 'TEAM_LEADER'
            ? 'TEAM_LEADER'
            : 'OTHER_USER';
      } else if (!lead.assignmentSource) {
        assignmentSource = 'UNKNOWN_LEGACY';
        assignedByRole = 'UNKNOWN';
        assignedByName = 'Unknown / Legacy';
      }

      const needsLeadEnrichment =
        !lead.assignmentSource ||
        !lead.assignedByRole ||
        (!lead.teamLeaderId && Boolean(chain.teamLeader));

      if (needsLeadEnrichment) {
        enquiryDocsEnriched += 1;
        if (flags.apply) {
          await Enquiry.updateOne(
            { _id: new Types.ObjectId(enquiryId) },
            {
              $set: {
                assignmentSource,
                assignedByRole,
                assignedByName,
                assignmentMethod: lead.assignmentMethod || 'LEGACY',
                ...(chain.teamLeader && !lead.teamLeaderId
                  ? { teamLeaderId: chain.teamLeader._id }
                  : {}),
              },
            }
          );
        }
      }

      const hasAnyHistory = await LeadAssignmentHistory.exists({
        enquiryId: new Types.ObjectId(enquiryId),
      });
      if (hasAnyHistory) continue;

      const fallbackKey = `migrated-enquiry-current:${enquiryId}`;
      const existingFallback = await LeadAssignmentHistory.exists({
        idempotencyKey: fallbackKey,
      });
      if (existingFallback) continue;

      if (assignmentSource === 'UNKNOWN_LEGACY') {
        enquiryFallbackUnknownLegacy += 1;
      }

      if (flags.apply) {
        try {
          await LeadAssignmentHistory.create({
            enquiryId: new Types.ObjectId(enquiryId),
            previousAssignedTo: null,
            assignedTo: new Types.ObjectId(assigneeId),
            assignedToName: assigneeNode?.name || null,
            assignedToRole: assigneeNode?.role || null,
            assignedBy:
              assignedById && Types.ObjectId.isValid(assignedById)
                ? new Types.ObjectId(assignedById)
                : null,
            assignedByName,
            assignedByRole,
            assignmentSource,
            assignmentType: lead.assignmentType || 'INITIAL_ASSIGNMENT',
            assignmentMethod: lead.assignmentMethod || 'LEGACY',
            assignmentReason: 'Backfilled current ownership snapshot',
            teamLeaderId: chain.teamLeader?._id || null,
            managerId: chain.manager?._id || null,
            isSystem: assignmentSource === 'AUTOMATIC',
            idempotencyKey: fallbackKey,
            assignedAt: lead.assignedAt || lead.createdAt || new Date(),
          });
        } catch (err: any) {
          if (err?.code === 11000) continue;
          throw err;
        }
      }
      enquiryFallbackHistoryCreated += 1;
    }

    console.log('\n[BackfillAssignmentHistory] Summary:');
    console.log(`- Mode: ${flags.apply ? 'APPLIED TO DATABASE' : 'DRY-RUN (NO CHANGES WRITTEN)'}`);
    console.log(`- Activity events backfilled: ${activityHistoryCreated}`);
    console.log(`- Activity events already present (skipped): ${activityHistorySkippedExisting}`);
    console.log(`- Legacy/current snapshots queued: ${enquiryFallbackHistoryCreated}`);
    console.log(`- Marked UNKNOWN_LEGACY (missing historical assigner): ${enquiryFallbackUnknownLegacy}`);
    console.log(`- Enquiries with attribution metadata enriched: ${enquiryDocsEnriched}`);
  } finally {
    await mongoose.disconnect();
  }
}

runBackfill().catch((err) => {
  console.error('[BackfillAssignmentHistory] Fatal error:', err);
  process.exit(1);
});
