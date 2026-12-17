import { Types } from 'mongoose';
import { DevicePlatform, DeviceTokenEnvironment } from '../models/device-token.model.js';

export type NotificationType =
  | 'NEW_LEAD_ASSIGNED'
  | 'LEAD_ASSIGNED'
  | 'LEAD_REASSIGNED'
  | 'NEW_ACTIVITY'
  | 'NEW_FOLLOW_UP'
  | 'MEETING_SCHEDULED'
  | 'MEETING_CANCELLED'
  | 'SITE_VISIT_SCHEDULED'
  | 'SITE_VISIT_CANCELLED'
  | 'WORKFLOW_UPDATE'
  | 'SYSTEM_ALERT'
  | 'RETURNING_CUSTOMER_RE_ENQUIRY'
  | 'DUPLICATE_ENQUIRY'
  | 'FOLLOW_UP_REMINDER'
  | 'FOLLOW_UP_DUE'
  | 'FOLLOW_UP_OVERDUE'
  | 'CALLBACK_REMINDER'
  | 'MEETING_DUE'
  | 'TASK_ASSIGNED'
  | 'TASK_DEADLINE_APPROACHING'
  | 'TASK_OVERDUE'
  | 'TASK_COMPLETED'
  | 'SITE_VISIT_REQUESTED'
  | 'SITE_VISIT_APPROVAL_REQUIRED'
  | 'SITE_VISIT_CONFIRMED'
  | 'SITE_VISIT_DUE'
  | 'SITE_VISIT_COMPLETED'
  | 'PERSONAL_REMINDER'
  | 'PERSONAL_REMINDER_DUE'
  | 'DEAL_COMPLETED'
  | 'DEAL_LOST'
  | 'LEAD_REJECTED'
  | 'SLA_BREACH'
  | 'MANAGER_ESCALATION'
  | 'WORK_REPORT_SUBMITTED'
  | 'DAILY_WORK_REPORT_REMINDER'
  | 'TEST_NOTIFICATION';

export type NotificationPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';

export type NotificationDeliveryStatus =
  | 'PENDING'
  | 'SENT'
  | 'PARTIAL'
  | 'FAILED'
  | 'SKIPPED_PREF'
  | 'NO_ACTIVE_TOKENS'
  | 'UNCONFIGURED';

export type NotificationDeliveryStage =
  | 'CREATED'
  | 'SCHEDULED'
  | 'PROCESSING'
  | 'FCM_ACCEPTED'
  | 'DEVICE_RECEIVED'
  | 'DISPLAY_REQUESTED'
  | 'READ'
  | 'SKIPPED'
  | 'RETRY_PENDING'
  | 'FAILED'
  | 'CANCELLED';

export type NotificationEntityType =
  | 'ENQUIRY'
  | 'FOLLOW_UP_TASK'
  | 'PERSONAL_REMINDER'
  | 'BULK_IMPORT'
  | 'DAILY_WORK_REPORT'
  | 'USER'
  | 'SYSTEM';

export interface LeadNotificationMetadata {
  leadId: string;
  customerName: string;
  mobile: string;
  alternateMobile?: string;
  email?: string;
  projectName?: string;
  propertyType?: string;
  configuration?: string;
  preferredLocation?: string;
  budgetMin?: number | null;
  budgetMax?: number | null;
  budgetRange?: string;
  requirement?: string;
  description?: string;
  remarks?: string;
  enquirySource?: string;
  preferredContactMethod?: string;
  preferredContactTiming?: string;
  enquiryDate?: string;
  status?: string;
  currentStage?: string;
  assignedBy?: string;
  assignedByRole?: string;
  assignedToName?: string;
  assignedToId?: string;
  assignmentDate?: string;
  assignmentType?: 'INITIAL_ASSIGNMENT' | 'REASSIGNMENT' | 'ROUND_ROBIN';
  previousAssigneeName?: string;
  leadOwner?: string;
  [key: string]: unknown;
}

export interface CreateNotificationInput {
  recipient: string | Types.ObjectId;
  sender?: string | Types.ObjectId | null;
  senderName?: string;
  type: NotificationType;
  title: string;
  message: string;
  body?: string;
  relatedEnquiryId?: string | Types.ObjectId | null;
  relatedCustomerName?: string | null;
  relatedStage?: string | null;
  entityType?: NotificationEntityType | null;
  entityId?: string | Types.ObjectId | null;
  priority?: NotificationPriority;
  scheduledAt?: Date | null;
  link?: string | null;
  idempotencyKey?: string | null;
  metadata?: LeadNotificationMetadata | Record<string, unknown>;
  /** Skips automatic async enqueue when caller synchronously dispatches immediately (e.g. sendTestPush). */
  skipAutoEnqueue?: boolean;
}

export interface GetNotificationsQuery {
  page?: number;
  limit?: number;
  unreadOnly?: boolean | string;
  type?: NotificationType;
  entityType?: NotificationEntityType;
}

export interface NotificationResponseItem {
  id: string;
  userId?: string;
  recipient: string;
  sender?: string | null;
  senderName: string;
  type: NotificationType;
  title: string;
  message: string;
  body?: string;
  relatedEnquiryId?: string | null;
  relatedCustomerName?: string | null;
  relatedStage?: string | null;
  entityType?: NotificationEntityType | null;
  entityId?: string | null;
  priority?: NotificationPriority;
  deliveryStatus?: NotificationDeliveryStatus;
  deliveryStage?: NotificationDeliveryStage;
  scheduledAt?: Date | null;
  dispatchedAt?: Date | null;
  fcmAcceptedAt?: Date | null;
  deviceReceivedAt?: Date | null;
  displayRequestedAt?: Date | null;
  clickedAt?: Date | null;
  link?: string | null;
  isRead: boolean;
  readAt?: Date | null;
  metadata?: LeadNotificationMetadata | Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface GetNotificationsResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  notifications: NotificationResponseItem[];
  unreadCount: number;
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasMore: boolean;
  };
}

export interface UnreadCountResult {
  success: boolean;
  unreadCount: number;
}

export interface MarkReadResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  notification?: NotificationResponseItem;
}

export interface MarkAllReadResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  markedCount: number;
}

export interface RegisterDeviceInput {
  token: string;
  platform: DevicePlatform;
  deviceId?: string;
  deviceName?: string;
  browser?: string | null;
  userAgent?: string | null;
  origin?: string | null;
}

export interface RegisterDeviceResult {
  success: boolean;
  statusCode?: number;
  message: string;
  device?: {
    id: string;
    platform: DevicePlatform;
    deviceId: string | null;
    deviceName: string | null;
    browser?: string | null;
    origin?: string | null;
    environment?: DeviceTokenEnvironment;
    isActive: boolean;
    lastSeenAt: Date;
    lastSuccessfulDeliveryAt?: Date | null;
  };
}

export interface UnregisterDeviceInput {
  token?: string;
  deviceId?: string;
}

export interface NotificationPreferenceData {
  pushEnabled: boolean;
  leadAssigned: boolean;
  leadReassigned: boolean;
  followUpReminder: boolean;
  dueTimeReminder: boolean;
  callbackReminder: boolean;
  taskReminder: boolean;
  taskOverdue: boolean;
  siteVisit: boolean;
  personalReminder: boolean;
  dealUpdates: boolean;
  slaEscalation: boolean;
  defaultReminderOffsetMinutes: number;
  updatedAt?: Date;
}

export type UpdateNotificationPreferenceInput = Partial<Omit<NotificationPreferenceData, 'updatedAt'>>;
