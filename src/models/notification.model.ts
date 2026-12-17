import { Schema, model, Document, Types } from 'mongoose';
import { env } from '../config/env.js';
import {
  NotificationDeliveryStage,
  NotificationDeliveryStatus,
  NotificationEntityType,
  NotificationPriority,
  NotificationType
} from '../types/notification.types.js';

export const NOTIFICATION_TYPES: readonly NotificationType[] = [
  'NEW_LEAD_ASSIGNED',
  'LEAD_ASSIGNED',
  'LEAD_REASSIGNED',
  'NEW_ACTIVITY',
  'NEW_FOLLOW_UP',
  'MEETING_SCHEDULED',
  'MEETING_CANCELLED',
  'SITE_VISIT_SCHEDULED',
  'SITE_VISIT_CANCELLED',
  'WORKFLOW_UPDATE',
  'SYSTEM_ALERT',
  'RETURNING_CUSTOMER_RE_ENQUIRY',
  'DUPLICATE_ENQUIRY',
  'FOLLOW_UP_REMINDER',
  'FOLLOW_UP_DUE',
  'FOLLOW_UP_OVERDUE',
  'CALLBACK_REMINDER',
  'MEETING_DUE',
  'TASK_ASSIGNED',
  'TASK_DEADLINE_APPROACHING',
  'TASK_OVERDUE',
  'TASK_COMPLETED',
  'SITE_VISIT_REQUESTED',
  'SITE_VISIT_APPROVAL_REQUIRED',
  'SITE_VISIT_CONFIRMED',
  'SITE_VISIT_DUE',
  'SITE_VISIT_COMPLETED',
  'PERSONAL_REMINDER',
  'PERSONAL_REMINDER_DUE',
  'DEAL_COMPLETED',
  'DEAL_LOST',
  'LEAD_REJECTED',
  'SLA_BREACH',
  'MANAGER_ESCALATION',
  'WORK_REPORT_SUBMITTED',
  'DAILY_WORK_REPORT_REMINDER',
  'TEST_NOTIFICATION'
] as const;

export interface IDeviceDeliveryResult {
  deviceId?: string | null;
  platform?: string | null;
  tokenSuffix: string;
  accepted: boolean;
  messageId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  attemptedAt: Date;
}

export interface INotification extends Document {
  recipient: Types.ObjectId;
  userId?: Types.ObjectId;
  sender?: Types.ObjectId | null;
  senderName: string;
  type: NotificationType;
  title: string;
  message: string;
  body?: string;
  relatedEnquiryId?: Types.ObjectId | null;
  relatedCustomerName?: string | null;
  relatedStage?: string | null;
  entityType?: NotificationEntityType | null;
  entityId?: Types.ObjectId | null;
  priority: NotificationPriority;
  deliveryStatus: NotificationDeliveryStatus;
  deliveryStage?: NotificationDeliveryStage;
  deliveryAttempts: number;
  nextRetryAt?: Date | null;
  lastDeliveryError?: string | null;
  fcmMessageIds?: string[];
  scheduledAt?: Date | null;
  dispatchedAt?: Date | null;
  fcmAcceptedAt?: Date | null;
  deviceReceivedAt?: Date | null;
  displayRequestedAt?: Date | null;
  clickedAt?: Date | null;
  deviceResults?: IDeviceDeliveryResult[];
  link?: string | null;
  isRead: boolean;
  readAt?: Date | null;
  idempotencyKey?: string | null;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const notificationSchema = new Schema<INotification>(
  {
    recipient: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Notification recipient is required'],
      index: true
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      index: true
    },
    sender: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    senderName: {
      type: String,
      default: 'System',
      trim: true
    },
    type: {
      type: String,
      required: [true, 'Notification type is required'],
      enum: {
        values: NOTIFICATION_TYPES,
        message: '{VALUE} is not a valid notification type'
      },
      trim: true
    },
    title: {
      type: String,
      required: [true, 'Notification title is required'],
      trim: true
    },
    message: {
      type: String,
      required: [true, 'Notification message is required'],
      trim: true
    },
    body: {
      type: String,
      trim: true
    },
    relatedEnquiryId: {
      type: Schema.Types.ObjectId,
      ref: 'Enquiry',
      default: null,
      index: true
    },
    relatedCustomerName: {
      type: String,
      default: null,
      trim: true
    },
    relatedStage: {
      type: String,
      default: null,
      trim: true
    },
    entityType: {
      type: String,
      enum: ['ENQUIRY', 'FOLLOW_UP_TASK', 'PERSONAL_REMINDER', 'BULK_IMPORT', 'DAILY_WORK_REPORT', 'USER', 'SYSTEM', null],
      default: null
    },
    entityId: {
      type: Schema.Types.ObjectId,
      default: null,
      index: true
    },
    priority: {
      type: String,
      enum: ['LOW', 'NORMAL', 'HIGH', 'URGENT'],
      default: 'NORMAL'
    },
    deliveryStatus: {
      type: String,
      enum: [
        'PENDING',
        'SENT',
        'PARTIAL',
        'FAILED',
        'SKIPPED_PREF',
        'NO_ACTIVE_TOKENS',
        'UNCONFIGURED'
      ],
      default: 'PENDING'
    },
    deliveryStage: {
      type: String,
      enum: [
        'CREATED',
        'SCHEDULED',
        'PROCESSING',
        'FCM_ACCEPTED',
        'DEVICE_RECEIVED',
        'DISPLAY_REQUESTED',
        'READ',
        'SKIPPED',
        'RETRY_PENDING',
        'FAILED',
        'CANCELLED'
      ],
      default: 'CREATED'
    },
    deliveryAttempts: {
      type: Number,
      default: 0
    },
    nextRetryAt: {
      type: Date,
      default: null
    },
    lastDeliveryError: {
      type: String,
      default: null,
      trim: true
    },
    fcmMessageIds: {
      type: [String],
      default: []
    },
    scheduledAt: {
      type: Date,
      default: null
    },
    dispatchedAt: {
      type: Date,
      default: null
    },
    fcmAcceptedAt: {
      type: Date,
      default: null
    },
    deviceReceivedAt: {
      type: Date,
      default: null
    },
    displayRequestedAt: {
      type: Date,
      default: null
    },
    clickedAt: {
      type: Date,
      default: null
    },
    deviceResults: {
      type: [
        {
          deviceId: { type: String, default: null },
          platform: { type: String, default: null },
          tokenSuffix: { type: String, required: true },
          accepted: { type: Boolean, required: true },
          messageId: { type: String, default: null },
          errorCode: { type: String, default: null },
          errorMessage: { type: String, default: null },
          attemptedAt: { type: Date, default: Date.now }
        }
      ],
      default: []
    },
    link: {
      type: String,
      default: null,
      trim: true
    },
    isRead: {
      type: Boolean,
      default: false,
      index: true
    },
    readAt: {
      type: Date,
      default: null
    },
    idempotencyKey: {
      type: String,
      default: null,
      sparse: true,
      index: true
    },
    metadata: {
      type: Schema.Types.Mixed,
      default: {}
    }
  },
  {
    timestamps: true
  }
);

notificationSchema.pre('validate', function (next) {
  if (!this.userId && this.recipient) {
    this.userId = this.recipient;
  }
  if (!this.recipient && this.userId) {
    this.recipient = this.userId;
  }
  if (!this.body && this.message) {
    this.body = this.message;
  }
  if (!this.message && this.body) {
    this.message = this.body;
  }
  if (!this.entityId && this.relatedEnquiryId) {
    this.entityId = this.relatedEnquiryId;
  }
  if (!this.entityType) {
    this.entityType = this.relatedEnquiryId ? 'ENQUIRY' : 'SYSTEM';
  }
  next();
});

// Compound indexes for querying user notifications, pending retry queue, and retention cleanup
notificationSchema.index({ recipient: 1, isRead: 1, createdAt: -1 });
notificationSchema.index({ userId: 1, isRead: 1, createdAt: -1 });
notificationSchema.index({ deliveryStatus: 1, nextRetryAt: 1 });
notificationSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: Math.max(1, env.NOTIFICATION_RETENTION_DAYS) * 24 * 60 * 60 }
);

export const Notification = model<INotification>('Notification', notificationSchema);
