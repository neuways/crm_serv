/**
 * Standalone Notification Worker entrypoint for optional dedicated Render Background Workers.
 * Runs the same durable MongoDB ScheduledNotificationJob poller safely without starting HTTP.
 */
import dotenv from 'dotenv';
dotenv.config();

import { connectDB } from '../config/db.js';
import { ensureFirebaseAdminInitialized } from '../config/firebase.js';
import { notificationSchedulerService } from '../services/notification-scheduler.service.js';

const startWorker = async (): Promise<void> => {
  await connectDB();
  ensureFirebaseAdminInitialized();
  notificationSchedulerService.start();

  const shutdown = (signal: string) => {
    console.log(`[NotificationWorker] Received ${signal}. Stopping scheduler gracefully...`);
    notificationSchedulerService.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
};

void startWorker().catch((err) => {
  console.error('[NotificationWorker] Startup error:', err);
  process.exit(1);
});
