/**
 * Safe Idempotent Backfill Script: ScheduledNotificationJob
 *
 * Usage:
 *   npx tsx src/scripts/backfill-notification-jobs.ts            # Dry run (default; zero DB writes)
 *   npx tsx src/scripts/backfill-notification-jobs.ts --dry-run  # Explicit dry run
 *   npx tsx src/scripts/backfill-notification-jobs.ts --apply    # Persist missing scheduled jobs idempotently
 */
import dotenv from 'dotenv';
dotenv.config();

import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { PersonalReminder } from '../models/personal-reminder.model.js';
import { ScheduledNotificationJob } from '../models/scheduled-notification-job.model.js';
import { CRM_BUSINESS_TIMEZONE, notificationJobService } from '../services/notification-job.service.js';
import { zonedDateTimeToUtcDate } from '../utils/followUpSchedule.js';

async function main(): Promise<void> {
  const applyMode = process.argv.includes('--apply');
  const dryRun = !applyMode || process.argv.includes('--dry-run');
  const now = new Date();

  console.log('==========================================================');
  console.log('Neuways CRM - Scheduled Notification Jobs Backfill');
  console.log(`Mode: ${dryRun ? 'DRY-RUN (no database modifications)' : 'APPLY (idempotent upsert)'}`);
  console.log('==========================================================');

  await connectDB();

  const tasks = await FollowUpTask.find({
    status: { $in: ['PENDING', 'IN_PROGRESS', 'RESCHEDULED'] }
  })
    .select('_id enquiryId assignedTo purpose followUpDate followUpTime status')
    .lean();

  const enqIds = Array.from(new Set(tasks.map((t) => t.enquiryId?.toString()).filter(Boolean)));
  const activeEnquiries = await Enquiry.find({
    _id: { $in: enqIds },
    status: 'ACTIVE',
    isDoNotContact: { $ne: true },
    'dealDone.isConfirmed': { $ne: true }
  })
    .select('_id name')
    .lean();
  const activeEnqMap = new Map(activeEnquiries.map((e) => [e._id.toString(), e.name]));

  let eligibleTasks = 0;
  let tasksAlreadyHavingJobs = 0;
  let jobsScheduledForTasks = 0;

  for (const task of tasks) {
    const customerName = task.enquiryId ? activeEnqMap.get(task.enquiryId.toString()) : undefined;
    if (!customerName) continue;

    const eventAt = zonedDateTimeToUtcDate(
      task.followUpDate,
      task.followUpTime,
      CRM_BUSINESS_TIMEZONE
    );
    if (!eventAt || eventAt.getTime() < now.getTime() - 24 * 60 * 60_000) {
      continue;
    }

    eligibleTasks += 1;
    const existingCount = await ScheduledNotificationJob.countDocuments({
      taskId: task._id,
      status: { $in: ['PENDING', 'PROCESSING', 'SENT'] }
    });

    if (existingCount > 0) {
      tasksAlreadyHavingJobs += 1;
      continue;
    }

    if (!dryRun) {
      const created = await notificationJobService.scheduleJobsForTask({
        task,
        customerName,
        now
      });
      jobsScheduledForTasks += created;
    }
  }

  const reminders = await PersonalReminder.find({
    isDeleted: { $ne: true },
    status: 'PENDING',
    reminderAt: { $gte: now }
  });

  let eligibleReminders = 0;
  let remindersAlreadyHavingJobs = 0;
  let jobsScheduledForReminders = 0;

  for (const reminder of reminders) {
    eligibleReminders += 1;
    const existingCount = await ScheduledNotificationJob.countDocuments({
      reminderId: reminder._id,
      status: { $in: ['PENDING', 'PROCESSING', 'SENT'] }
    });
    if (existingCount > 0) {
      remindersAlreadyHavingJobs += 1;
      continue;
    }
    if (!dryRun) {
      const created = await notificationJobService.scheduleJobsForPersonalReminder({
        reminder,
        now
      });
      jobsScheduledForReminders += created;
    }
  }

  console.log(`Eligible active follow-up tasks : ${eligibleTasks}`);
  console.log(`Tasks already covered by jobs  : ${tasksAlreadyHavingJobs}`);
  console.log(`Follow-up jobs created         : ${dryRun ? '0 (dry-run)' : jobsScheduledForTasks}`);
  console.log(`Eligible pending reminders     : ${eligibleReminders}`);
  console.log(`Reminders already covered      : ${remindersAlreadyHavingJobs}`);
  console.log(`Reminder jobs created          : ${dryRun ? '0 (dry-run)' : jobsScheduledForReminders}`);
  console.log('Done.');

  await mongoose.disconnect();
}

void main().catch(async (err) => {
  console.error('[BackfillNotificationJobs] Error:', err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
