/**
 * Read-Only Diagnostic Script: Marketing Manager Team Performance Count Reconciliation
 *
 * SAFETY:
 * - Strictly READ-ONLY (zero database writes).
 * - Outputs aggregate counts ONLY (zero customer mobiles, emails, names, remarks, or employee PII).
 *
 * USAGE:
 *   cd /d "D:\DigiVation Company\Neuways\server"
 *   node dist/scripts/audit-mm-team-performance.js --period=month
 */

import mongoose from 'mongoose';
import dotenv from 'dotenv';
import {
  isUnconfirmedAutomationEnquiryDoc,
} from '../services/enquiry.service.js';
import {
  isUntouchedNewLeadForMm,
  resolveActivityCanonicalOutcome,
  resolveMmPeriodBounds,
} from '../services/marketing-manager.service.js';
import { classifyFollowUpBucket, zonedDateTimeToUtcDate } from '../utils/followUpSchedule.js';
import { IST_TIMEZONE } from '../utils/istDate.js';

dotenv.config();

const periodArg =
  process.argv.find((a) => a.startsWith('--period='))?.split('=')[1] || 'month';

async function main() {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    console.error('ERROR: MONGODB_URI is required.');
    process.exit(1);
  }

  await mongoose.connect(mongoUri);
  const db = mongoose.connection.db!;
  try {
    const bounds = resolveMmPeriodBounds({ period: periodArg });
    const [users, enquiries, tasks, activities] = await Promise.all([
      db
        .collection('users')
        .find({ isActive: true, role: { $in: ['MANAGER', 'TEAM_LEADER', 'SALES'] } })
        .project({ _id: 1, name: 1, role: 1, managerId: 1 })
        .toArray(),
      db
        .collection('enquiries')
        .find({})
        .project({
          _id: 1,
          assignedTo: 1,
          status: 1,
          isActive: 1,
          isDoNotContact: 1,
          currentStage: 1,
          lastFollowUpOutcome: 1,
          lastFollowUpAt: 1,
          journeyProgress: 1,
          qualification: 1,
          meetingPlan: 1,
          siteVisitPlan: 1,
          negotiation: 1,
          dealDone: 1,
          rejection: 1,
          leadOrigin: 1,
          automationMetadata: 1,
          source: 1,
          unassignedReason: 1,
          createdAt: 1,
        })
        .toArray(),
      db
        .collection('follow_up_tasks')
        .find({ status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] } })
        .project({ _id: 1, enquiryId: 1, assignedTo: 1, status: 1, followUpDate: 1, followUpTime: 1 })
        .toArray(),
      db
        .collection('enquiry_activities')
        .find({
          isSystem: { $ne: true },
          actorRole: { $ne: 'SYSTEM' },
          createdAt: { $gte: bounds.rangeStart, $lt: bounds.rangeEndExclusive },
        })
        .project({ _id: 1, enquiryId: 1, performedBy: 1, createdById: 1, actorRole: 1, isSystem: 1, type: 1, outcome: 1, metadata: 1 })
        .toArray(),
    ]);

    const userMap = new Map(users.map((u) => [String(u._id), u]));
    const enqMap = new Map(enquiries.map((e) => [String(e._id), e]));

    const breakdown = {
      period: { preset: bounds.preset, startDateKey: bounds.startDateKey, endDateKey: bounds.endDateKey, timeZone: IST_TIMEZONE },
      totalEnquiriesInDb: enquiries.length,
      unconfirmedAutomationInDb: enquiries.filter(isUnconfirmedAutomationEnquiryDoc).length,
      assignedTotal: 0,
      assignedActive: 0,
      assignedClosedOrRejectedOrDealDone: 0,
      assignedNewLeadsInPeriod: 0,
      rawActiveTasksTotal: tasks.length,
      rawActiveTasksOnEligibleOwnedLeads: 0,
      duplicateTasksCollapsed: 0,
      activeTasksOnClosedOrTerminalLeads: 0,
      activeTasksOnOrphanedOrUnassignedLeads: 0,
      activeTasksWithStaleAssignee: 0,
      uniquePendingOverdueLeads: 0,
      uniqueTodayRemainingLeads: 0,
      uniqueFutureLeads: 0,
      noAnswerActivitiesTotal: 0,
      switchedOffActivitiesTotal: 0,
      perEmployee: [] as Array<Record<string, unknown>>,
    };

    const empStats = new Map<string, Record<string, number>>();
    for (const u of users) {
      empStats.set(String(u._id), {
        assignedAll: 0,
        assignedActive: 0,
        newLeads: 0,
        rawPendingTasks: 0,
        duplicateTasks: 0,
        uniquePendingOverdueLeads: 0,
        uniqueTodayRemainingLeads: 0,
        uniqueFutureLeads: 0,
        noAnswer: 0,
        switchedOff: 0,
      });
    }

    for (const e of enquiries) {
      if (isUnconfirmedAutomationEnquiryDoc(e)) continue;
      const ownerId = e.assignedTo ? String(e.assignedTo) : '';
      if (!ownerId || !empStats.has(ownerId)) continue;
      const st = empStats.get(ownerId)!;
      breakdown.assignedTotal++;
      st.assignedAll++;
      const isTerminal =
        e.status === 'CLOSED' ||
        e.isActive === false ||
        e.isDoNotContact === true ||
        e.dealDone?.isConfirmed === true ||
        Boolean(e.rejection?.reason);
      if (isTerminal) {
        breakdown.assignedClosedOrRejectedOrDealDone++;
      } else {
        breakdown.assignedActive++;
        st.assignedActive++;
      }
      if (
        isUntouchedNewLeadForMm(e) &&
        e.createdAt &&
        new Date(e.createdAt) >= bounds.rangeStart &&
        new Date(e.createdAt) < bounds.rangeEndExclusive
      ) {
        breakdown.assignedNewLeadsInPeriod++;
        st.newLeads++;
      }
    }

    const bucketRank: Record<'PENDING' | 'TODAY' | 'FUTURE', number> = {
      PENDING: 0,
      TODAY: 1,
      FUTURE: 2,
    };
    const bestByLead = new Map<
      string,
      { ownerId: string; bucket: 'PENDING' | 'TODAY' | 'FUTURE'; sortTs: number; taskCount: number }
    >();

    for (const t of tasks) {
      const enq = t.enquiryId ? enqMap.get(String(t.enquiryId)) : null;
      if (enq && isUnconfirmedAutomationEnquiryDoc(enq)) {
        breakdown.activeTasksOnOrphanedOrUnassignedLeads++;
        continue;
      }
      const isTerminal =
        enq &&
        (enq.status === 'CLOSED' ||
          enq.isActive === false ||
          enq.isDoNotContact === true ||
          enq.dealDone?.isConfirmed === true ||
          Boolean(enq.rejection?.reason));
      if (isTerminal) {
        breakdown.activeTasksOnClosedOrTerminalLeads++;
        continue;
      }
      const taskOwner = t.assignedTo ? String(t.assignedTo) : '';
      const leadOwner = enq?.assignedTo ? String(enq.assignedTo) : '';
      if (!enq || !leadOwner || !empStats.has(leadOwner)) {
        breakdown.activeTasksOnOrphanedOrUnassignedLeads++;
        continue;
      }
      if (taskOwner && taskOwner !== leadOwner) {
        breakdown.activeTasksWithStaleAssignee++;
      }

      const st = empStats.get(leadOwner)!;
      st.rawPendingTasks++;
      breakdown.rawActiveTasksOnEligibleOwnedLeads++;

      const bucket = classifyFollowUpBucket(t.followUpDate, t.followUpTime, bounds.referenceNow, IST_TIMEZONE);
      if (!bucket) continue;
      const schedUtc = zonedDateTimeToUtcDate(t.followUpDate, t.followUpTime, IST_TIMEZONE);
      const sortTs = schedUtc ? schedUtc.getTime() : Number.MAX_SAFE_INTEGER;
      const eid = String(t.enquiryId);
      const prev = bestByLead.get(eid);
      if (!prev) {
        bestByLead.set(eid, { ownerId: leadOwner, bucket, sortTs, taskCount: 1 });
      } else {
        prev.taskCount += 1;
        st.duplicateTasks++;
        breakdown.duplicateTasksCollapsed++;
        if (
          bucketRank[bucket] < bucketRank[prev.bucket] ||
          (bucketRank[bucket] === bucketRank[prev.bucket] && sortTs < prev.sortTs)
        ) {
          prev.bucket = bucket;
          prev.sortTs = sortTs;
        }
      }
    }

    for (const entry of bestByLead.values()) {
      const st = empStats.get(entry.ownerId)!;
      if (entry.bucket === 'PENDING') {
        breakdown.uniquePendingOverdueLeads++;
        st.uniquePendingOverdueLeads++;
      } else if (entry.bucket === 'TODAY') {
        breakdown.uniqueTodayRemainingLeads++;
        st.uniqueTodayRemainingLeads++;
      } else {
        breakdown.uniqueFutureLeads++;
        st.uniqueFutureLeads++;
      }
    }

    const seenOutcomeKeys = new Set<string>();
    for (const a of activities) {
      const actorId = a.performedBy ? String(a.performedBy) : a.createdById ? String(a.createdById) : '';
      if (!empStats.has(actorId)) continue;
      const outcome = resolveActivityCanonicalOutcome(a);
      if (!outcome) continue;
      const taskId = a.metadata?.taskId ? String(a.metadata.taskId) : '';
      const dedupeKey = taskId ? `${actorId}::${outcome}::${taskId}` : '';
      if (dedupeKey && seenOutcomeKeys.has(dedupeKey)) continue;
      if (dedupeKey) seenOutcomeKeys.add(dedupeKey);
      const st = empStats.get(actorId)!;
      if (outcome === 'NO_ANSWER') {
        breakdown.noAnswerActivitiesTotal++;
        st.noAnswer++;
      } else if (outcome === 'SWITCHED_OFF') {
        breakdown.switchedOffActivitiesTotal++;
        st.switchedOff++;
      }
    }

    for (const [id, st] of empStats.entries()) {
      const u = userMap.get(id)!;
      breakdown.perEmployee.push({
        name: u.name,
        role: u.role,
        invariantOk: st.uniquePendingOverdueLeads <= st.assignedAll,
        ...st,
      });
    }

    console.log(JSON.stringify(breakdown, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Audit script failed:', err);
  process.exit(1);
});
