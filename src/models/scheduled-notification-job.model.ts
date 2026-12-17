import { Schema, model, Document, Types } from 'mongoose';
import { NotificationType } from '../types/notification.types.js';

export type ScheduledJobCategory =
  | 'FOLLOW_UP'
  | 'MEETING'
  | 'SITE_VISIT'
  | 'CALLBACK'
  | 'PERSONAL_REMINDER'
  | 'DAILY_WORK_REPORT_REMINDER'
  | 'TEST_REMINDER';

export type ScheduledJobTimingPhase = 'ADVANCE' | 'DUE' | 'OVERDUE';

export type ScheduledJobStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'SENT'
  | 'SKIPPED'
  | 'CANCELLED'
  | 'FAILED';

export interface IScheduledNotificationJob extends Document {
  recipientId: Types.ObjectId;
  enquiryId?: Types.ObjectId | null;
  taskId?: Types.ObjectId | null;
  reminderId?: Types.ObjectId | null;
  sourceCategory: ScheduledJobCategory;
  timingPhase: ScheduledJobTimingPhase;
  notificationType: NotificationType;
  scheduledAt: Date;
  eventAt: Date;
  reminderOffsetMinutes: number;
  status: ScheduledJobStatus;
  scheduleVersion: number;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt?: Date | null;
  processedAt?: Date | null;
  sentAt?: Date | null;
  lastError?: string | null;
  cancelReason?: string | null;
  deduplicationKey: string;
  lockedAt?: Date | null;
  lockExpiresAt?: Date | null;
  workerId?: string | null;
  expiresAt?: Date | null;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const scheduledNotificationJobSchema = new Schema<IScheduledNotificationJob>(
  {
    recipientId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    enquiryId: {
      type: Schema.Types.ObjectId,
      ref: 'Enquiry',
      default: null,
      index: true
    },
    taskId: {
      type: Schema.Types.ObjectId,
      ref: 'FollowUpTask',
      default: null,
      index: true
    },
    reminderId: {
      type: Schema.Types.ObjectId,
      ref: 'PersonalReminder',
      default: null,
      index: true
    },
    sourceCategory: {
      type: String,
      required: true,
      enum: ['FOLLOW_UP', 'MEETING', 'SITE_VISIT', 'CALLBACK', 'PERSONAL_REMINDER', 'DAILY_WORK_REPORT_REMINDER', 'TEST_REMINDER']
    },
    timingPhase: {
      type: String,
      required: true,
      enum: ['ADVANCE', 'DUE', 'OVERDUE']
    },
    notificationType: {
      type: String,
      required: true,
      trim: true
    },
    scheduledAt: {
      type: Date,
      required: true,
      index: true
    },
    eventAt: {
      type: Date,
      required: true
    },
    reminderOffsetMinutes: {
      type: Number,
      default: 5
    },
    status: {
      type: String,
      required: true,
      enum: ['PENDING', 'PROCESSING', 'SENT', 'SKIPPED', 'CANCELLED', 'FAILED'],
      default: 'PENDING',
      index: true
    },
    scheduleVersion: {
      type: Number,
      default: 1,
      min: 1
    },
    attemptCount: {
      type: Number,
      default: 0,
      min: 0
    },
    maxAttempts: {
      type: Number,
      default: 5,
      min: 1
    },
    nextRetryAt: {
      type: Date,
      default: null,
      index: true
    },
    processedAt: {
      type: Date,
      default: null
    },
    sentAt: {
      type: Date,
      default: null
    },
    lastError: {
      type: String,
      default: null,
      trim: true,
      maxlength: 1000
    },
    cancelReason: {
      type: String,
      default: null,
      trim: true,
      maxlength: 300
    },
    deduplicationKey: {
      type: String,
      required: true,
      trim: true
    },
    lockedAt: {
      type: Date,
      default: null
    },
    lockExpiresAt: {
      type: Date,
      default: null,
      index: true
    },
    workerId: {
      type: String,
      default: null,
      trim: true
    },
    expiresAt: {
      type: Date,
      default: null
    },
    metadata: {
      type: Schema.Types.Mixed,
      default: {}
    }
  },
  {
    timestamps: true,
    collection: 'scheduled_notification_jobs'
  }
);

scheduledNotificationJobSchema.index({ deduplicationKey: 1 }, { unique: true, sparse: true });
scheduledNotificationJobSchema.index({ status: 1, scheduledAt: 1, nextRetryAt: 1 });
scheduledNotificationJobSchema.index({ status: 1, lockExpiresAt: 1 });
scheduledNotificationJobSchema.index({ recipientId: 1, status: 1, scheduledAt: 1 });
scheduledNotificationJobSchema.index({ taskId: 1, status: 1, scheduleVersion: 1 });
scheduledNotificationJobSchema.index({ reminderId: 1, status: 1, scheduleVersion: 1 });
scheduledNotificationJobSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, sparse: true });

export const ScheduledNotificationJob = model<IScheduledNotificationJob>(
  'ScheduledNotificationJob',
  scheduledNotificationJobSchema
);
