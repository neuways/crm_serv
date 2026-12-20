import mongoose, { Types } from 'mongoose';
import { Notification, INotification } from '../models/notification.model.js';
import { User } from '../models/user.model.js';
import { fcmDispatchService } from './fcm-dispatch.service.js';
import {
  getActiveAdminRecipients,
  resolveActorAndSubjectRecipients,
  resolveRecipientsByIds,
  extractHierarchyUserId,
  ResolvedNotificationRecipient,
  ResolveHierarchyRecipientsInput
} from '../utils/notification-hierarchy.js';
import {
  buildNotificationRoute,
  NotificationRouteKind
} from '../utils/notification-routes.js';
import {
  CreateNotificationInput,
  GetNotificationsQuery,
  GetNotificationsResult,
  UnreadCountResult,
  MarkReadResult,
  MarkAllReadResult,
  NotificationDeliveryStatus,
  NotificationEntityType,
  NotificationPriority,
  NotificationResponseItem,
  NotificationType
} from '../types/notification.types.js';
import { AuthUser } from '../types/auth.types.js';

function sanitizeErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message.replace(/[\r\n]+/g, ' ').slice(0, 500);
  }
  return String(err).slice(0, 500);
}

export type CrmEventType =
  | 'NEW_LEAD_CREATED'
  | 'LEAD_REASSIGNED'
  | 'STATUS_CHANGED'
  | 'STAGE_ADVANCED'
  | 'LEAD_QUALIFIED'
  | 'REMARK_ADDED'
  | 'FOLLOW_UP_CREATED'
  | 'NEXT_FOLLOW_UP_SCHEDULED'
  | 'MEETING_SCHEDULED'
  | 'MEETING_CANCELLED'
  | 'SITE_VISIT_SCHEDULED'
  | 'SITE_VISIT_CANCELLED'
  | 'DEAL_DONE'
  | 'LEAD_REJECTED'
  | 'DEAL_LOST'
  | 'UNASSIGNED_LEAD'
  | 'RE_ENQUIRY'
  | 'DUPLICATE_ENQUIRY'
  | 'HIERARCHICAL_ACTIVITY'
  | 'WORK_REPORT_SUBMITTED'
  | 'TASK_ASSIGNED'
  | 'TASK_COMPLETED'
  | 'FOLLOW_UP_REMINDER'
  | 'FOLLOW_UP_OVERDUE'
  | 'TASK_DEADLINE_APPROACHING'
  | 'TASK_OVERDUE'
  | 'SITE_VISIT_REQUESTED'
  | 'SITE_VISIT_APPROVAL_REQUIRED'
  | 'SITE_VISIT_CONFIRMED'
  | 'SITE_VISIT_COMPLETED'
  | 'SLA_BREACH'
  | 'MANAGER_ESCALATION';

export interface CrmNotificationEvent {
  eventType: CrmEventType;
  actor: {
    id: string;
    name: string;
    role: string;
  };
  enquiry: {
    _id: any;
    name?: string;
    projectName?: string;
    currentStage?: string;
    assignedTo?: any;
    updatedAt?: Date | string;
    __v?: number;
    [key: string]: any;
  };
  payload?: Record<string, any>;
}

export class NotificationService {
  private resolveDefaultPriority(type: NotificationType): NotificationPriority {
    if (
      type === 'SLA_BREACH' ||
      type === 'MANAGER_ESCALATION' ||
      type === 'TASK_OVERDUE' ||
      type === 'FOLLOW_UP_OVERDUE'
    ) {
      return 'URGENT';
    }
    if (
      type === 'NEW_LEAD_ASSIGNED' ||
      type === 'LEAD_ASSIGNED' ||
      type === 'LEAD_REASSIGNED' ||
      type === 'RETURNING_CUSTOMER_RE_ENQUIRY' ||
      type === 'TASK_DEADLINE_APPROACHING' ||
      type === 'FOLLOW_UP_REMINDER' ||
      type === 'SITE_VISIT_APPROVAL_REQUIRED' ||
      type === 'SITE_VISIT_CONFIRMED'
    ) {
      return 'HIGH';
    }
    return 'NORMAL';
  }

  /**
   * Transforms an INotification document into a standardized client response item.
   */
  private toResponseItem(doc: INotification | any): NotificationResponseItem {
    const recipientStr = doc.recipient ? doc.recipient.toString() : '';
    const relatedEnquiryIdStr = doc.relatedEnquiryId ? doc.relatedEnquiryId.toString() : null;
    const entityType: NotificationEntityType =
      doc.entityType || (relatedEnquiryIdStr ? 'ENQUIRY' : 'SYSTEM');
    const entityIdStr = doc.entityId ? doc.entityId.toString() : relatedEnquiryIdStr;

    return {
      id: doc._id ? doc._id.toString() : doc.id,
      userId: doc.userId ? doc.userId.toString() : recipientStr || undefined,
      recipient: recipientStr,
      sender: doc.sender ? doc.sender.toString() : null,
      senderName: doc.senderName || 'System',
      type: doc.type,
      title: doc.title,
      message: doc.message,
      body: doc.body || doc.message,
      relatedEnquiryId: relatedEnquiryIdStr,
      relatedCustomerName: doc.relatedCustomerName || null,
      relatedStage: doc.relatedStage || null,
      entityType,
      entityId: entityIdStr,
      priority: doc.priority || this.resolveDefaultPriority(doc.type),
      deliveryStatus: (doc.deliveryStatus as NotificationDeliveryStatus) || 'PENDING',
      deliveryStage: doc.deliveryStage || (doc.isRead ? 'READ' : 'CREATED'),
      scheduledAt: doc.scheduledAt || null,
      dispatchedAt: doc.dispatchedAt || null,
      fcmAcceptedAt: doc.fcmAcceptedAt || null,
      deviceReceivedAt: doc.deviceReceivedAt || null,
      displayRequestedAt: doc.displayRequestedAt || null,
      clickedAt: doc.clickedAt || null,
      link: doc.link || null,
      isRead: Boolean(doc.isRead),
      readAt: doc.readAt || null,
      metadata: doc.metadata || {},
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt
    };
  }

  /**
   * Persists an in-app notification with strict idempotency and deduplication safeguards.
   * If an idempotencyKey is supplied and already exists, returns the existing record without creating a duplicate.
   */
  async createNotification(input: CreateNotificationInput): Promise<INotification | null> {
    try {
      if (!input.recipient) {
        return null;
      }

      // If disconnected and not running in an in-memory test harness with mocked model, skip to avoid buffering timeout
      const isConnected = mongoose.connection.readyState === 1 && Boolean((mongoose.connection as any).db);
      const isMocked = Boolean((Notification as any)._isMocked);
      if (!isConnected && !isMocked) {
        return null;
      }

      const recipientId = typeof input.recipient === 'string'
        ? new Types.ObjectId(input.recipient)
        : input.recipient;

      // Deduplication check via idempotency key
      if (input.idempotencyKey && input.idempotencyKey.trim()) {
        const key = input.idempotencyKey.trim();
        const existing = await Notification.findOne({ idempotencyKey: key });
        if (existing) {
          return existing;
        }
      }

      const senderId = input.sender
        ? (typeof input.sender === 'string' ? new Types.ObjectId(input.sender) : input.sender)
        : null;

      const enquiryId = input.relatedEnquiryId
        ? (typeof input.relatedEnquiryId === 'string' ? new Types.ObjectId(input.relatedEnquiryId) : input.relatedEnquiryId)
        : null;

      const entityId = input.entityId
        ? (typeof input.entityId === 'string' ? new Types.ObjectId(input.entityId) : input.entityId)
        : enquiryId;

      const trimmedMessage = input.message.trim();
      const isFutureScheduled =
        Boolean(input.scheduledAt) && new Date(input.scheduledAt as Date).getTime() > Date.now() + 5_000;
      const notification = new Notification({
        recipient: recipientId,
        userId: recipientId,
        sender: senderId,
        senderName: input.senderName?.trim() || 'System',
        type: input.type,
        title: input.title.trim(),
        message: trimmedMessage,
        body: (input.body || trimmedMessage).trim(),
        relatedEnquiryId: enquiryId,
        relatedCustomerName: input.relatedCustomerName?.trim() || null,
        relatedStage: input.relatedStage?.trim() || null,
        entityType: input.entityType || (enquiryId ? 'ENQUIRY' : 'SYSTEM'),
        entityId,
        priority: input.priority || this.resolveDefaultPriority(input.type),
        deliveryStage: isFutureScheduled ? 'SCHEDULED' : 'CREATED',
        scheduledAt: input.scheduledAt ?? null,
        link: input.link?.trim() || null,
        isRead: false,
        idempotencyKey: input.idempotencyKey?.trim() || null,
        metadata: input.metadata || {}
      });

      const saved = await notification.save();
      if (!input.skipAutoEnqueue) {
        fcmDispatchService.enqueueNotification(saved);
      }
      return saved;
    } catch (err: any) {
      // E11000 duplicate key race check for idempotencyKey
      if (err?.code === 11000 || err?.message?.includes('E11000')) {
        if (input.idempotencyKey) {
          const existing = await Notification.findOne({ idempotencyKey: input.idempotencyKey.trim() });
          if (existing) return existing;
        }
      }
      console.error('[NotificationService] Failed to create notification:', err?.message || err);
      return null;
    }
  }

  /**
   * Retrieves paginated notifications with strict role-based isolation:
   * - Sales Agents access strictly their own notifications.
   * - Managers access their own notifications.
   * - Admins access their notifications (or organization notifications if filtered).
   */
  async getNotifications(actor: AuthUser, query: GetNotificationsQuery = {}): Promise<GetNotificationsResult> {
    try {
      const page = Math.max(1, Math.floor(query.page || 1));
      const limit = Math.min(100, Math.max(1, Math.floor(query.limit || 20)));
      const skip = (page - 1) * limit;

      const filter: Record<string, any> = {
        recipient: new Types.ObjectId(actor.id)
      };

      if (query.unreadOnly === true || query.unreadOnly === 'true') {
        filter.isRead = false;
      }

      if (query.type) {
        filter.type = query.type;
      }

      if (query.entityType) {
        filter.entityType = query.entityType;
      }

      const [docs, total, unreadCount] = await Promise.all([
        Notification.find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit),
        Notification.countDocuments(filter),
        Notification.countDocuments({ recipient: new Types.ObjectId(actor.id), isRead: false })
      ]);

      const totalPages = Math.ceil(total / limit) || 1;

      return {
        success: true,
        notifications: docs.map((d) => this.toResponseItem(d)),
        unreadCount,
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasMore: page < totalPages
        }
      };
    } catch (err: any) {
      console.error('[NotificationService] getNotifications error:', err?.message || err);
      return {
        success: false,
        statusCode: 500,
        message: 'Failed to retrieve notifications',
        notifications: [],
        unreadCount: 0,
        pagination: { total: 0, page: 1, limit: 20, totalPages: 1, hasMore: false }
      };
    }
  }

  /**
   * Retrieves unread count for badge indicators without loading list payload.
   */
  async getUnreadCount(actor: AuthUser): Promise<UnreadCountResult> {
    try {
      const count = await Notification.countDocuments({
        recipient: new Types.ObjectId(actor.id),
        isRead: false
      });
      return {
        success: true,
        unreadCount: count
      };
    } catch (err: any) {
      console.error('[NotificationService] getUnreadCount error:', err?.message || err);
      return {
        success: false,
        unreadCount: 0
      };
    }
  }

  /**
   * Marks a single notification as read, enforcing ownership.
   */
  async markAsRead(notificationId: string, actor: AuthUser): Promise<MarkReadResult> {
    try {
      if (!notificationId || !Types.ObjectId.isValid(notificationId)) {
        return {
          success: false,
          statusCode: 400,
          message: 'Invalid notification ID format'
        };
      }

      const notification = await Notification.findById(notificationId);
      if (!notification) {
        return {
          success: false,
          statusCode: 404,
          message: 'Notification not found'
        };
      }

      // Strict privacy: Only the recipient can mark their own private notification as read
      if (notification.recipient.toString() !== actor.id) {
        return {
          success: false,
          statusCode: 403,
          message: 'Access denied: You cannot modify notifications belonging to another employee'
        };
      }

      notification.isRead = true;
      notification.readAt = new Date();
      notification.deliveryStage = 'READ';
      await notification.save();

      return {
        success: true,
        notification: this.toResponseItem(notification)
      };
    } catch (err: any) {
      console.error('[NotificationService] markAsRead error:', err?.message || err);
      return {
        success: false,
        statusCode: 500,
        message: 'Failed to mark notification as read'
      };
    }
  }

  /**
   * Records click-through engagement timestamp and marks notification as read for its owner.
   */
  async markAsClicked(notificationId: string, actor: AuthUser): Promise<MarkReadResult> {
    try {
      if (!notificationId || !Types.ObjectId.isValid(notificationId)) {
        return {
          success: false,
          statusCode: 400,
          message: 'Invalid notification ID format'
        };
      }

      const notification = await Notification.findById(notificationId);
      if (!notification) {
        return {
          success: false,
          statusCode: 404,
          message: 'Notification not found'
        };
      }

      if (notification.recipient.toString() !== actor.id) {
        return {
          success: false,
          statusCode: 403,
          message: 'Access denied: You cannot modify notifications belonging to another employee'
        };
      }

      const now = new Date();
      if (!notification.clickedAt) {
        notification.clickedAt = now;
      }
      if (!notification.isRead) {
        notification.isRead = true;
        notification.readAt = now;
      }
      notification.deliveryStage = 'READ';
      await notification.save();

      return {
        success: true,
        notification: this.toResponseItem(notification)
      };
    } catch (err: any) {
      console.error('[NotificationService] markAsClicked error:', err?.message || err);
      return {
        success: false,
        statusCode: 500,
        message: 'Failed to record notification click'
      };
    }
  }

  /**
   * Records genuine client/service-worker acknowledgement without falsely marking the notification as read.
   */
  async acknowledgeDelivery(
    notificationId: string,
    actor: AuthUser,
    stage: 'DEVICE_RECEIVED' | 'DISPLAY_REQUESTED',
    telemetry?: { deviceId?: string | null; platform?: string | null; origin?: string | null }
  ): Promise<MarkReadResult> {
    try {
      if (!notificationId || !Types.ObjectId.isValid(notificationId)) {
        return {
          success: false,
          statusCode: 400,
          message: 'Invalid notification ID format'
        };
      }

      const notification = await Notification.findById(notificationId);
      if (!notification) {
        return {
          success: false,
          statusCode: 404,
          message: 'Notification not found'
        };
      }

      if (notification.recipient.toString() !== actor.id) {
        return {
          success: false,
          statusCode: 403,
          message: 'Access denied: You cannot acknowledge another employee notification'
        };
      }

      const now = new Date();
      if (!notification.deviceReceivedAt) {
        notification.deviceReceivedAt = now;
      }
      if (stage === 'DISPLAY_REQUESTED' && !notification.displayRequestedAt) {
        notification.displayRequestedAt = now;
      }
      if (notification.deliveryStage !== 'READ') {
        notification.deliveryStage = stage;
      }
      await notification.save();

      if (process.env.NODE_ENV !== 'test') {
        const rawDev = typeof telemetry?.deviceId === 'string' ? telemetry.deviceId.trim() : '';
        const maskedDev = !rawDev
          ? 'unknown'
          : rawDev.length <= 8
            ? `***${rawDev.slice(-4)}`
            : `${rawDev.slice(0, 6)}...${rawDev.slice(-4)}`;
        console.log(
          `[FCM_DISPATCH][ACK] notificationId=${notificationId} stage=${stage} deviceId=${maskedDev} platform=${telemetry?.platform || 'unknown'} origin=${telemetry?.origin || 'unknown'}`
        );
      }

      return {
        success: true,
        notification: this.toResponseItem(notification)
      };
    } catch (err: unknown) {
      console.error('[NotificationService] acknowledgeDelivery error:', sanitizeErrorMessage(err));
      return {
        success: false,
        statusCode: 500,
        message: 'Failed to record delivery acknowledgement'
      };
    }
  }

  /**
   * Marks all notifications for the authenticated user as read.
   */
  async markAllAsRead(actor: AuthUser): Promise<MarkAllReadResult> {
    try {
      const result = await Notification.updateMany(
        {
          recipient: new Types.ObjectId(actor.id),
          isRead: false
        },
        {
          $set: {
            isRead: true,
            readAt: new Date(),
            deliveryStage: 'READ'
          }
        }
      );

      return {
        success: true,
        markedCount: result.modifiedCount || 0
      };
    } catch (err: any) {
      console.error('[NotificationService] markAllAsRead error:', err?.message || err);
      return {
        success: false,
        statusCode: 500,
        message: 'Failed to mark all notifications as read',
        markedCount: 0
      };
    }
  }

  /**
   * Helper to retrieve active Admin IDs, safely working in both MongoDB Atlas and mocked test environments.
   */
  async getActiveAdminIds(excludeUserId?: string): Promise<string[]> {
    try {
      const admins = await getActiveAdminRecipients(excludeUserId);
      return admins.map((a) => a.id);
    } catch (err: any) {
      console.error('[NotificationService] Error fetching active admin IDs:', sanitizeErrorMessage(err));
      return [];
    }
  }

  private formatActorRoleLabel(role?: string): string {
    if (role === 'SALES') return 'Sales Agent';
    if (role === 'TEAM_LEADER') return 'Team Leader';
    if (role === 'MANAGER') return 'Manager';
    if (role === 'ADMIN') return 'Admin';
    return 'System';
  }

  /**
   * Resolves supervisor + Admin notification recipients following the reporting hierarchy:
   * - SALES       -> Acting Sales Agent + TL + Manager + Active Admins
   * - TEAM_LEADER -> Acting TL + Manager + Active Admins
   * - MANAGER     -> Acting Manager + Active Admins
   * - ADMIN       -> Active Admins only
   *
   * Never excludes the acting employee when eligible and active.
   */
  private async resolveHierarchicalRecipients(
    actor: { id: string; role: string },
    enquiry?: { managerId?: any; assignedTo?: any; [key: string]: any } | null,
    _includeAdminsOnAdminActor = true
  ): Promise<string[]> {
    const resolved = await resolveActorAndSubjectRecipients({
      actor,
      enquiry,
      subjectUserId: enquiry?.assignedTo,
      includeActorHierarchy: true,
      includeActiveAdmins: true
    });
    return resolved.map((r) => r.id);
  }

  /**
   * Resolves normalized recipient records (with roles for role-aware route construction).
   */
  async resolveEventRecipients(
    options: ResolveHierarchyRecipientsInput
  ): Promise<ResolvedNotificationRecipient[]> {
    return resolveActorAndSubjectRecipients(options);
  }

  /**
   * Builds a role-appropriate notification route via the centralized route builder utility.
   */
  private resolveRecipientLink(
    recipientRole: string | null | undefined,
    kind: NotificationRouteKind,
    leadId?: unknown,
    query?: Record<string, string | number | null | undefined>
  ): string {
    return buildNotificationRoute({
      role: recipientRole,
      kind,
      leadId,
      query
    });
  }

  /**
   * Dispatches isolated notification writes per resolved recipient so one failure
   * never blocks delivery to any other recipient in the hierarchy.
   */
  private async dispatchToResolvedRecipients(
    recipients: ResolvedNotificationRecipient[],
    buildPayload: (recipient: ResolvedNotificationRecipient) => CreateNotificationInput | null
  ): Promise<void> {
    if (!recipients || recipients.length === 0) return;

    const payloads: CreateNotificationInput[] = [];
    for (const recipient of recipients) {
      const built = buildPayload(recipient);
      if (built) payloads.push(built);
    }

    if (payloads.length === 0) return;
    await Promise.allSettled(payloads.map((item) => this.createNotification(item)));
  }

  /**
   * Centralized global CRM event dispatcher for all approved CRM lifecycle events.
   * Uses the centralized hierarchical recipient resolver and role-aware route builder,
   * while isolating errors so notification failures never abort core CRM transactions.
   */
  async dispatchCrmEvent(event: CrmNotificationEvent): Promise<void> {
    try {
      const { eventType, actor, enquiry, payload = {} } = event;
      if (eventType !== 'WORK_REPORT_SUBMITTED' && (!enquiry || !enquiry._id)) return;

      const enquiryId = enquiry?._id ? enquiry._id.toString() : '';
      const customerName = enquiry?.name || payload.customerName || 'Lead';
      const projectName = enquiry?.projectName || payload.projectName || 'General';
      const stage = enquiry?.currentStage || payload.currentStage || 'FOLLOW_UP';
      const actorIdStr = extractHierarchyUserId(actor?.id) || null;
      const actorName = actor?.name || 'System';
      const actorRoleLabel = this.formatActorRoleLabel(actor?.role);

      switch (eventType) {
        case 'NEW_LEAD_CREATED': {
          const {
            assignedToId,
            assigneeName,
            isRoundRobinAssignment = false,
            metadata = {}
          } = payload;
          const cleanAssigneeId = extractHierarchyUserId(assignedToId ?? enquiry?.assignedTo);
          const cleanProjectName = enquiry?.projectName || payload.projectName || '';
          const projectStr = cleanProjectName ? ` for property "${cleanProjectName}"` : '';
          const creationDate = enquiry?.createdAt
            ? new Date(enquiry.createdAt).toISOString()
            : new Date().toISOString();

          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: cleanAssigneeId,
            includeActorHierarchy: true,
            includeSubjectHierarchy: Boolean(cleanAssigneeId),
            includeActiveAdmins: true
          });

          const isSalesSelfCreated = actor?.role === 'SALES' && (!cleanAssigneeId || cleanAssigneeId === actorIdStr);

          await this.dispatchToResolvedRecipients(recipients, (recipient) => {
            const isAssignee = Boolean(cleanAssigneeId && recipient.id === cleanAssigneeId);
            const link = this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId);

            if (isAssignee) {
              return {
                recipient: recipient.id,
                sender: actorIdStr,
                senderName:
                  actor?.name || (isRoundRobinAssignment ? 'System / Round Robin' : 'Management'),
                type: 'NEW_LEAD_ASSIGNED',
                title: `New Lead Assigned: ${customerName}`,
                message: `A new enquiry for "${customerName}" has been assigned to you.`,
                relatedEnquiryId: enquiryId,
                relatedCustomerName: customerName,
                relatedStage: stage,
                link,
                idempotencyKey: `lead_assigned_${enquiryId}_${recipient.id}_initial`,
                metadata
              };
            }

            if (isSalesSelfCreated) {
              return {
                recipient: recipient.id,
                sender: actorIdStr,
                senderName: actorName,
                type: 'NEW_LEAD_ASSIGNED',
                title: 'New Lead Created',
                message: `${actorRoleLabel} ${actorName} created a new lead "${customerName}"${projectStr}.`,
                relatedEnquiryId: enquiryId,
                relatedCustomerName: customerName,
                relatedStage: stage,
                link,
                idempotencyKey: `lead_created_admin_${enquiryId}_${recipient.id}`,
                metadata: {
                  ...metadata,
                  leadId: enquiryId,
                  customerName,
                  projectName: cleanProjectName || 'N/A',
                  salesAgentId: actorIdStr,
                  salesAgentName: actorName,
                  assigneeId: cleanAssigneeId || actorIdStr,
                  assigneeName: actorName,
                  isSupervisorSummary: true,
                  creationDate,
                  createdAt: creationDate,
                  createdBy: actorName,
                  createdByRole: actor?.role || 'SALES',
                  eventType: 'NEW_LEAD_CREATED'
                }
              };
            }

            const hasExplicitAssignee = Boolean(cleanAssigneeId);
            return {
              recipient: recipient.id,
              sender: actorIdStr,
              senderName: actorName,
              type: hasExplicitAssignee ? 'NEW_LEAD_ASSIGNED' : 'SYSTEM_ALERT',
              title: hasExplicitAssignee
                ? `New Lead Assigned: ${customerName}`
                : `New Lead Created: ${customerName}`,
              message: hasExplicitAssignee
                ? `New lead "${customerName}"${projectStr} was assigned to ${assigneeName || 'assignee'}${isRoundRobinAssignment ? ' via Round Robin' : ''}${actorIdStr ? ` by ${actorName} (${actorRoleLabel})` : ''}.`
                : `New lead "${customerName}"${projectStr} was created${actorIdStr ? ` by ${actorName} (${actorRoleLabel})` : ''} and awaits assignment.`,
              relatedEnquiryId: enquiryId,
              relatedCustomerName: customerName,
              relatedStage: stage,
              link,
              idempotencyKey: `lead_created_admin_${enquiryId}_${recipient.id}`,
              metadata: {
                ...metadata,
                leadId: enquiryId,
                customerName,
                projectName: cleanProjectName || 'N/A',
                assigneeId: cleanAssigneeId || undefined,
                assigneeName: assigneeName || undefined,
                isSupervisorSummary: true,
                creationDate,
                createdAt: creationDate,
                createdBy: actorName,
                createdByRole: actor?.role || 'SYSTEM',
                eventType: 'NEW_LEAD_CREATED'
              }
            };
          });
          break;
        }

        case 'LEAD_REASSIGNED': {
          const {
            isReassignment,
            isSameAgent,
            assigneeId,
            assigneeName,
            previousAssigneeName,
            assignmentVersion = (enquiry as any).__v ?? (enquiry.updatedAt ? new Date(enquiry.updatedAt).getTime() : 0),
            metadata = {}
          } = payload;

          if (isSameAgent) break;
          const cleanAssigneeId = extractHierarchyUserId(assigneeId ?? enquiry?.assignedTo);
          if (!cleanAssigneeId) break;

          // Resolve full hierarchy for the new assignee (Sales/TL/Manager) + acting user + active Admins
          // Previous assignee is intentionally NOT passed here so unrelated previous agents remain excluded.
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: cleanAssigneeId,
            includeActorHierarchy: true,
            includeSubjectHierarchy: true,
            includeActiveAdmins: true
          });

          const notifType: NotificationType = isReassignment ? 'LEAD_REASSIGNED' : 'LEAD_ASSIGNED';

          await this.dispatchToResolvedRecipients(recipients, (recipient) => {
            const isTargetAssignee = recipient.id === cleanAssigneeId;
            const link = this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId);

            if (isTargetAssignee) {
              return {
                recipient: recipient.id,
                sender: actorIdStr,
                senderName: actor?.name || 'Management',
                type: notifType,
                title: isReassignment ? `Lead Reassigned: ${customerName}` : `Lead Assigned: ${customerName}`,
                message: isReassignment
                  ? `Lead "${customerName}" has been reassigned to you${previousAssigneeName ? ` from ${previousAssigneeName}` : ''}.`
                  : `Lead "${customerName}" has been assigned to you.`,
                relatedEnquiryId: enquiryId,
                relatedCustomerName: customerName,
                relatedStage: stage,
                link,
                idempotencyKey: `lead_assigned_${enquiryId}_${recipient.id}_${assignmentVersion}`,
                metadata
              };
            }

            const keyPrefix = recipient.role === 'ADMIN' ? 'lead_reassigned_admin' : 'lead_reassigned_sup';
            return {
              recipient: recipient.id,
              sender: actorIdStr,
              senderName: actorName,
              type: notifType,
              title: isReassignment ? `Lead Reassigned: ${customerName}` : `Lead Assigned: ${customerName}`,
              message: `${actorRoleLabel} ${actorName} ${isReassignment ? 'reassigned' : 'assigned'} lead "${customerName}" to ${assigneeName || 'Assignee'}${previousAssigneeName ? ` from ${previousAssigneeName}` : ''}.`,
              relatedEnquiryId: enquiryId,
              relatedCustomerName: customerName,
              relatedStage: stage,
              link,
              idempotencyKey: `${keyPrefix}_${enquiryId}_${recipient.id}_${assignmentVersion}`,
              metadata: {
                ...metadata,
                assigneeId: cleanAssigneeId,
                assigneeName: assigneeName || undefined,
                isSupervisorSummary: true,
                eventType: isReassignment ? 'LEAD_REASSIGNED' : 'LEAD_ASSIGNED',
                actorName,
                actorRole: actor?.role || 'SYSTEM',
                timestamp: new Date().toISOString()
              }
            };
          });
          break;
        }

        case 'STATUS_CHANGED': {
          const {
            currentStatus,
            newStatus,
            reason,
            statusVersion = (enquiry as any).__v ?? (enquiry.updatedAt ? new Date(enquiry.updatedAt).getTime() : Date.now())
          } = payload;

          const reasonStr = reason ? ` Reason: ${reason}` : '';
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'WORKFLOW_UPDATE',
            title: `Lead Status Updated: ${customerName}`,
            message: `${actorName} (${actor?.role || 'USER'}) updated "${customerName}" status from ${currentStatus} to ${newStatus}.${reasonStr}`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: enquiry.currentStage || newStatus,
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `lead_status_${enquiryId}_${recipient.id}_${currentStatus}_to_${newStatus}_${statusVersion}`,
            metadata: {
              leadId: enquiryId,
              customerName,
              projectName: enquiry.projectName || 'N/A',
              eventType: 'STATUS_CHANGED',
              previousStatus: currentStatus,
              newStatus,
              actorName,
              actorRole: actor?.role,
              reason: reason || undefined,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'STAGE_ADVANCED': {
          const stageVersion = (enquiry as any).__v ?? (enquiry.updatedAt ? new Date(enquiry.updatedAt).getTime() : 0);
          const cleanProjectName = enquiry.projectName?.trim() || 'N/A';

          const title = 'Stage Advanced';
          const message = `Lead "${customerName}" advanced to stage ${enquiry.currentStage}. Performed by ${actorName} (${actorRoleLabel}). Property: ${cleanProjectName}.`;

          const stageMeta = {
            leadId: enquiryId,
            customerName,
            projectName: cleanProjectName,
            eventType: 'STAGE_ADVANCED',
            currentStage: enquiry.currentStage,
            stage: enquiry.currentStage,
            actorName,
            actorRole: actorRoleLabel,
            timestamp: new Date().toISOString()
          };

          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'WORKFLOW_UPDATE',
            title,
            message,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: enquiry.currentStage || null,
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `advance_${enquiryId}_${recipient.id}_${enquiry.currentStage}_${stageVersion}`,
            metadata: stageMeta
          }));
          break;
        }

        case 'LEAD_QUALIFIED': {
          const { calculatedScore, priority, scoreLabel, notes } = payload;
          const qualifyVersion = (enquiry as any).__v ?? (enquiry.updatedAt ? new Date(enquiry.updatedAt).getTime() : 0);

          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'WORKFLOW_UPDATE',
            title: `Lead Qualified: ${customerName}`,
            message: `${actorName} (${actor?.role || 'USER'}) qualified lead "${customerName}" (Score: ${calculatedScore}/100, Priority: ${priority}).`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: enquiry.currentStage || 'QUALIFIED',
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `qualify_${enquiryId}_${recipient.id}_${qualifyVersion}`,
            metadata: {
              leadId: enquiryId,
              customerName,
              projectName: enquiry.projectName || 'N/A',
              eventType: 'LEAD_QUALIFIED',
              calculatedScore,
              scoreLabel,
              priority,
              actorName,
              actorRole: actor?.role,
              notes: notes || undefined,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'REMARK_ADDED': {
          const { snippet, activityId } = payload;
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'NEW_ACTIVITY',
            title: `Remark Added: ${customerName}`,
            message: `${actorName} (${actor?.role || 'USER'}) added a remark on lead "${customerName}": "${snippet}"`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: enquiry.currentStage || null,
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `remark_${enquiryId}_${recipient.id}_${activityId}`,
            metadata: {
              leadId: enquiryId,
              customerName,
              projectName: enquiry.projectName || 'N/A',
              eventType: 'REMARK_ADDED',
              remarkSummary: snippet,
              actorName,
              actorRole: actor?.role,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'FOLLOW_UP_CREATED': {
          const { purpose, followUpDate, followUpTime, nextFollowUpDate, nextFollowUpTime, outcome, followUpId } = payload;
          const targetDate = nextFollowUpDate || followUpDate;
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'NEW_FOLLOW_UP',
            title: `New Follow-up Scheduled: ${customerName}`,
            message: `${actorName} (${actor?.role || 'USER'}) scheduled a follow-up for "${customerName}" (${purpose}) on ${targetDate}.`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: enquiry.currentStage || null,
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `followup_${enquiryId}_${recipient.id}_${followUpId}`,
            metadata: {
              leadId: enquiryId,
              customerName,
              projectName: enquiry.projectName || 'N/A',
              eventType: 'NEW_FOLLOW_UP',
              purpose,
              followUpDate,
              followUpTime,
              nextFollowUpDate,
              nextFollowUpTime,
              outcome,
              actorName,
              actorRole: actor?.role,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'NEXT_FOLLOW_UP_SCHEDULED': {
          const {
            followUpId = enquiryId,
            purpose = 'CALL',
            nextFollowUpDate,
            nextFollowUpTime,
            outcomeLabel,
            previousStage,
            currentStage,
            notes
          } = payload;

          if (
            !nextFollowUpDate ||
            !String(nextFollowUpDate).trim() ||
            !nextFollowUpTime ||
            !String(nextFollowUpTime).trim()
          ) {
            break;
          }

          const cleanProjectName = enquiry?.projectName?.trim() || 'N/A';
          const displayDate = formatFollowUpDate(nextFollowUpDate);
          const displayTime = formatFollowUpTime(nextFollowUpTime);

          const title = 'Next Follow-up Scheduled';
          const outcomePart = outcomeLabel ? ` Outcome: ${outcomeLabel}.` : '';
          const stagePart = currentStage || previousStage ? ` Stage: ${currentStage || previousStage}.` : '';
          const remarkPart = notes ? ` Remark: "${String(notes).trim().slice(0, 120)}".` : '';
          const message = `A next follow-up has been scheduled for ${customerName} on ${displayDate} at ${displayTime}. Scheduled by ${actorName} (${actorRoleLabel}). Property: ${cleanProjectName}.${outcomePart}${stagePart}${remarkPart}`;

          // Actionable follow-up schedule on an assigned lead coordinates with assignee hierarchy + Admins;
          // unassigned lead notifications resolve strictly to Active Admins.
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo,
            includeSubjectHierarchy: Boolean(extractHierarchyUserId(enquiry?.assignedTo))
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'NEW_FOLLOW_UP',
            title,
            message,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: 'FOLLOW_UP',
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `next_followup_${enquiryId}_${recipient.id}_${followUpId}`,
            metadata: {
              leadId: enquiryId,
              customerName,
              projectName: cleanProjectName,
              nextFollowUpDate: displayDate,
              nextFollowUpTime: displayTime,
              purpose,
              outcomeLabel: outcomeLabel || undefined,
              previousStage: previousStage || undefined,
              currentStage: currentStage || undefined,
              remarks: notes || undefined,
              scheduledBy: actorName,
              scheduledByRole: actorRoleLabel,
              stage: currentStage || 'FOLLOW_UP',
              notificationCreatedAt: new Date().toISOString()
            }
          }));
          break;
        }

        case 'MEETING_SCHEDULED':
        case 'SITE_VISIT_SCHEDULED': {
          const isSiteVisit = eventType === 'SITE_VISIT_SCHEDULED';
          const { date = '', time = '', meetingMgrId, visitMgrId, project, proj } = payload;
          const cleanProjectName =
            (isSiteVisit ? proj : project) || enquiry.projectName?.trim() || (isSiteVisit ? 'Site' : 'N/A');
          const displayDate = formatFollowUpDate(date) || date;
          const displayTime = formatFollowUpTime(time) || time;
          const targetMgrId = isSiteVisit ? visitMgrId : meetingMgrId;
          const relatedStage = isSiteVisit ? 'SITE_VISIT_PLAN' : 'MEETING_PLAN';

          const title = isSiteVisit ? 'Site Visit Scheduled' : 'Meeting Scheduled';
          const message = isSiteVisit
            ? `A site visit has been scheduled for ${customerName} at ${cleanProjectName} on ${displayDate} at ${displayTime}. Scheduled by ${actorName} (${actorRoleLabel}).`
            : `A meeting has been scheduled with ${customerName} on ${displayDate} at ${displayTime}. Scheduled by ${actorName} (${actorRoleLabel}). Property: ${cleanProjectName}.`;

          const eventMeta = isSiteVisit
            ? {
                leadId: enquiryId,
                customerName,
                projectName: cleanProjectName,
                eventType: 'SITE_VISIT_SCHEDULED',
                siteVisitDate: date,
                siteVisitTime: time,
                displaySiteVisitDate: displayDate,
                displaySiteVisitTime: displayTime,
                scheduledBy: actorName,
                scheduledByRole: actorRoleLabel,
                stage: relatedStage,
                timestamp: new Date().toISOString()
              }
            : {
                leadId: enquiryId,
                customerName,
                projectName: cleanProjectName,
                eventType: 'MEETING_SCHEDULED',
                meetingDate: date,
                meetingTime: time,
                displayMeetingDate: displayDate,
                displayMeetingTime: displayTime,
                scheduledBy: actorName,
                scheduledByRole: actorRoleLabel,
                stage: relatedStage,
                timestamp: new Date().toISOString()
              };

          // Client meetings and site visits require operational coordination with assigned owner hierarchy
          // and any explicitly designated attending manager.
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo,
            additionalUserIds: targetMgrId ? [targetMgrId] : [],
            includeSubjectHierarchy: Boolean(extractHierarchyUserId(enquiry?.assignedTo))
          });
          const keyPrefix = isSiteVisit ? 'sitevisit' : 'meeting';

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: eventType,
            title,
            message,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage,
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `${keyPrefix}_${enquiryId}_${recipient.id}_${date}_${time}`,
            metadata: eventMeta
          }));
          break;
        }

        case 'MEETING_CANCELLED':
        case 'SITE_VISIT_CANCELLED': {
          const isSiteVisit = eventType === 'SITE_VISIT_CANCELLED';
          const {
            date = '',
            time = '',
            meetingMgrId,
            visitMgrId,
            project,
            proj,
            cancellationReason = 'Not specified'
          } = payload;
          const cleanProjectName =
            (isSiteVisit ? proj : project) || enquiry.projectName?.trim() || (isSiteVisit ? 'Site' : 'N/A');
          const displayDate = formatFollowUpDate(date) || date;
          const displayTime = formatFollowUpTime(time) || time;
          const targetMgrId = isSiteVisit ? visitMgrId : meetingMgrId;
          const relatedStage = isSiteVisit ? 'SITE_VISIT_PLAN' : 'MEETING_PLAN';
          const cancelledVersion = payload.cancelledVersion || Date.now();
          const scheduleText = displayDate
            ? ` on ${displayDate}${displayTime ? ` at ${displayTime}` : ''}`
            : '';

          const title = isSiteVisit ? 'Site Visit Cancelled' : 'Meeting Cancelled';
          const message = isSiteVisit
            ? `The site visit scheduled for ${customerName} at ${cleanProjectName}${scheduleText} has been cancelled by ${actorName} (${actorRoleLabel}). Reason: ${cancellationReason}`
            : `The meeting scheduled with ${customerName}${scheduleText} has been cancelled by ${actorName} (${actorRoleLabel}). Reason: ${cancellationReason}`;

          const cancelMeta = isSiteVisit
            ? {
                leadId: enquiryId,
                customerName,
                projectName: cleanProjectName,
                eventType: 'SITE_VISIT_CANCELLED',
                siteVisitDate: date,
                siteVisitTime: time,
                displaySiteVisitDate: displayDate,
                displaySiteVisitTime: displayTime,
                cancellationReason,
                cancelledBy: actorName,
                cancelledByRole: actorRoleLabel,
                stage: relatedStage,
                timestamp: new Date().toISOString()
              }
            : {
                leadId: enquiryId,
                customerName,
                projectName: cleanProjectName,
                eventType: 'MEETING_CANCELLED',
                meetingDate: date,
                meetingTime: time,
                displayMeetingDate: displayDate,
                displayMeetingTime: displayTime,
                cancellationReason,
                cancelledBy: actorName,
                cancelledByRole: actorRoleLabel,
                stage: relatedStage,
                timestamp: new Date().toISOString()
              };

          // Cancellations alert assigned owner hierarchy and attending manager cleanly.
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo,
            additionalUserIds: targetMgrId ? [targetMgrId] : [],
            includeSubjectHierarchy: Boolean(extractHierarchyUserId(enquiry?.assignedTo))
          });
          const keyPrefix = isSiteVisit ? 'sitevisit_cancel' : 'meeting_cancel';

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: eventType,
            title,
            message,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage,
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `${keyPrefix}_${enquiryId}_${recipient.id}_${date}_${time}_${cancelledVersion}`,
            metadata: cancelMeta
          }));
          break;
        }

        case 'DEAL_DONE': {
          const { project = enquiry.projectName || 'Site' } = payload;
          const assignedToStr = extractHierarchyUserId(enquiry?.assignedTo);
          // Terminal deal win notifies assigned owner hierarchy + Admins.
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: assignedToStr,
            includeSubjectHierarchy: Boolean(assignedToStr)
          });
          const assigneeNode = assignedToStr
            ? recipients.find((r) => r.id === assignedToStr)
            : undefined;
          const assigneeDisplayName = payload.assignedUserName || assigneeNode?.name || 'Sales Agent';

          const dealDoneMeta = {
            leadId: enquiryId,
            customerName,
            projectName: project,
            eventType: 'DEAL_DONE',
            actorName,
            actorRole: actorRoleLabel,
            assignedUserName: assigneeDisplayName,
            stage: 'DEAL_DONE',
            timestamp: new Date().toISOString()
          };

          await this.dispatchToResolvedRecipients(recipients, (recipient) => {
            const link = this.resolveRecipientLink(recipient.role, 'COMPLETED_DEAL', enquiryId);
            if (recipient.role === 'ADMIN') {
              return {
                recipient: recipient.id,
                sender: actorIdStr,
                senderName: actorName,
                type: 'WORKFLOW_UPDATE',
                title: `Company Deal Closed: ${customerName}`,
                message: `Deal closed successfully for "${customerName}" at ${project}!`,
                relatedEnquiryId: enquiryId,
                relatedCustomerName: customerName,
                relatedStage: 'DEAL_DONE',
                link,
                idempotencyKey: `deal_done_admin_${enquiryId}_${recipient.id}`,
                metadata: dealDoneMeta
              };
            }
            if ((recipient.role === 'MANAGER' || recipient.role === 'TEAM_LEADER') && recipient.id !== assignedToStr) {
              return {
                recipient: recipient.id,
                sender: actorIdStr,
                senderName: actorName,
                type: 'WORKFLOW_UPDATE',
                title: `Team Deal Closed: ${customerName}`,
                message: `Team member ${assigneeDisplayName} closed deal for "${customerName}" at ${project}!`,
                relatedEnquiryId: enquiryId,
                relatedCustomerName: customerName,
                relatedStage: 'DEAL_DONE',
                link,
                idempotencyKey: `deal_done_mgr_${enquiryId}_${recipient.id}`,
                metadata: dealDoneMeta
              };
            }
            return {
              recipient: recipient.id,
              sender: actorIdStr,
              senderName: actorName,
              type: 'WORKFLOW_UPDATE',
              title: `Deal Done Confirmed: ${customerName}`,
              message: `Deal closed successfully for "${customerName}" at ${project}!`,
              relatedEnquiryId: enquiryId,
              relatedCustomerName: customerName,
              relatedStage: 'DEAL_DONE',
              link,
              idempotencyKey: `deal_done_${enquiryId}_${recipient.id}`,
              metadata: dealDoneMeta
            };
          });
          break;
        }

        case 'LEAD_REJECTED':
        case 'DEAL_LOST': {
          const isDealLost = eventType === 'DEAL_LOST';
          const { reason } = payload;
          const assignedToStr = extractHierarchyUserId(enquiry?.assignedTo);
          // Terminal rejection / Deal Lost removes an active opportunity from the assignee's pipeline (REQ-36).
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: assignedToStr,
            includeSubjectHierarchy: Boolean(assignedToStr)
          });
          const assigneeNode = assignedToStr
            ? recipients.find((r) => r.id === assignedToStr)
            : undefined;
          const assigneeDisplayName = payload.assignedUserName || assigneeNode?.name || 'Sales Agent';
          const keyPrefix = isDealLost ? 'deal_lost' : 'lead_rejected';

          await this.dispatchToResolvedRecipients(recipients, (recipient) => {
            const link = this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId);

            if (recipient.role === 'ADMIN') {
              return {
                recipient: recipient.id,
                sender: actorIdStr,
                senderName: actorName,
                type: 'WORKFLOW_UPDATE',
                title: isDealLost ? `Deal Lost: ${customerName}` : `Lead Rejected: ${customerName}`,
                message: isDealLost
                  ? `Lead "${customerName}" was marked Deal Lost. Reason: ${reason}.`
                  : `Lead "${customerName}" was marked rejected/lost. Reason: ${reason}.`,
                relatedEnquiryId: enquiryId,
                relatedCustomerName: customerName,
                relatedStage: 'CLOSED',
                link,
                idempotencyKey: `${keyPrefix}_${enquiryId}_${recipient.id}`
              };
            }

            if ((recipient.role === 'MANAGER' || recipient.role === 'TEAM_LEADER') && recipient.id !== assignedToStr) {
              return {
                recipient: recipient.id,
                sender: actorIdStr,
                senderName: actorName,
                type: 'WORKFLOW_UPDATE',
                title: isDealLost ? `Team Deal Lost: ${customerName}` : `Team Lead Rejected: ${customerName}`,
                message: isDealLost
                  ? `Team lead "${customerName}" (assigned to ${assigneeDisplayName}) was marked Deal Lost. Reason: ${reason}.`
                  : `Team lead "${customerName}" (assigned to ${assigneeDisplayName}) was marked rejected/lost. Reason: ${reason}.`,
                relatedEnquiryId: enquiryId,
                relatedCustomerName: customerName,
                relatedStage: 'CLOSED',
                link,
                idempotencyKey: `${keyPrefix}_${enquiryId}_${recipient.id}`
              };
            }

            return {
              recipient: recipient.id,
              sender: actorIdStr,
              senderName: actorName,
              type: 'WORKFLOW_UPDATE',
              title: isDealLost ? `Opportunity Deal Lost: ${customerName}` : `Lead Rejected: ${customerName}`,
              message: isDealLost
                ? recipient.id === actorIdStr
                  ? `You marked lead "${customerName}" as Deal Lost. Reason: ${reason}.`
                  : `Your assigned lead "${customerName}" was marked Deal Lost by ${actorName}. Reason: ${reason}.`
                : recipient.id === actorIdStr
                ? `You marked lead "${customerName}" as rejected/lost. Reason: ${reason}.`
                : `Your assigned lead "${customerName}" was marked rejected/lost by ${actorName}. Reason: ${reason}.`,
              relatedEnquiryId: enquiryId,
              relatedCustomerName: customerName,
              relatedStage: 'CLOSED',
              link,
              idempotencyKey: `${keyPrefix}_${enquiryId}_${recipient.id}`
            };
          });
          break;
        }

        case 'UNASSIGNED_LEAD': {
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            includeSubjectHierarchy: false,
            includeActorHierarchy: true,
            includeActiveAdmins: true
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'SYSTEM_ALERT',
            title: `Unassigned Lead: ${customerName}`,
            message: `Enquiry "${customerName}" for property "${projectName}" was saved unassigned. Please assign manually.`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: stage,
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `unassigned_alert_${enquiryId}_${recipient.id}`
          }));
          break;
        }

        case 'RE_ENQUIRY': {
          const { recipientIds = [], previousStatus, metadata = {} } = payload;
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo,
            additionalUserIds: Array.isArray(recipientIds) ? recipientIds : [],
            includeSubjectHierarchy: Boolean(extractHierarchyUserId(enquiry?.assignedTo))
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'RETURNING_CUSTOMER_RE_ENQUIRY',
            title: 'Returning Customer — New Lead Created',
            message: `A new enquiry for "${customerName}" (returning customer, previous status: ${previousStatus}) has been created.`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: stage,
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `re_enquiry_${enquiryId}_${recipient.id}`,
            metadata
          }));
          break;
        }

        case 'DUPLICATE_ENQUIRY': {
          const {
            recipientIds = [],
            isDealDone = false,
            detectionTimestamp = Date.now(),
            metadata = {}
          } = payload;
          const recipients = await resolveRecipientsByIds(
            Array.isArray(recipientIds) ? recipientIds : []
          );
          const routeKind: NotificationRouteKind = isDealDone ? 'COMPLETED_DEAL' : 'LEAD_DETAIL';

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'DUPLICATE_ENQUIRY',
            title: 'Duplicate Enquiry Detected',
            message: 'A new enquiry matching your existing lead has been submitted.',
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: enquiry.currentStage || enquiry.status || stage,
            link: this.resolveRecipientLink(recipient.role, routeKind, enquiryId),
            idempotencyKey: `duplicate_${enquiryId}_${recipient.id}_${detectionTimestamp}`,
            metadata
          }));
          break;
        }

        case 'HIERARCHICAL_ACTIVITY': {
          const {
            activityId = Date.now().toString(),
            outcome = '',
            outcomeLabel = '',
            purpose = 'CALL',
            note = '',
            previousStage,
            currentStage,
            nextFollowUpDate,
            nextFollowUpTime,
            callDurationSeconds
          } = payload;

          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo
          });

          const readableOutcome = outcomeLabel || outcome || 'Follow-up Update';
          const resolvedPrevStage = previousStage || stage;
          const resolvedCurrStage = currentStage || enquiry.currentStage || stage;
          const scheduleSnippet =
            nextFollowUpDate && nextFollowUpTime
              ? ` Next Follow-up: ${formatFollowUpDate(nextFollowUpDate) || nextFollowUpDate} at ${formatFollowUpTime(nextFollowUpTime)}.`
              : '';
          const cleanSnippet = note ? ` Note: "${String(note).trim().slice(0, 140)}"` : '';

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'NEW_ACTIVITY',
            title: `${readableOutcome}: ${customerName}`,
            message: `${actorName} (${actorRoleLabel}) logged ${readableOutcome} via ${purpose} for "${customerName}" (Stage: ${resolvedPrevStage} -> ${resolvedCurrStage}).${cleanSnippet}${scheduleSnippet}`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: resolvedCurrStage,
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `hier_act_${enquiryId}_${recipient.id}_${activityId}`,
            metadata: {
              leadId: enquiryId,
              customerName,
              projectName,
              eventType: 'HIERARCHICAL_ACTIVITY',
              outcome,
              outcomeLabel: readableOutcome,
              previousStage: resolvedPrevStage,
              currentStage: resolvedCurrStage,
              remarks: note || undefined,
              nextFollowUpDate: nextFollowUpDate || undefined,
              nextFollowUpTime: nextFollowUpTime || undefined,
              purpose,
              callDurationSeconds,
              actorId: actorIdStr,
              actorName,
              actorRole: actor?.role,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'WORK_REPORT_SUBMITTED': {
          const {
            activityId = Date.now().toString(),
            summaryNotes = '',
            statsSummary = '',
            period = 'today',
            dailyWorkReportId,
            reportDate,
            formattedDate
          } = payload;

          // Daily Work Report (EOD) submission event path
          if (dailyWorkReportId || reportDate) {
            const isAdminActor = actor?.role === 'ADMIN';
            const resolvedRecipients = await this.resolveEventRecipients({
              actor,
              enquiry: null,
              includeSubjectHierarchy: false,
              includeActorHierarchy: !isAdminActor,
              includeActiveAdmins: true
            });

            // Upward hierarchy + Admins for employees; follow existing Admin policy when Admin submits
            const targetRecipients = isAdminActor
              ? resolvedRecipients
              : resolvedRecipients.filter((rec) => rec.id !== actorIdStr);

            const dateLabel = formattedDate || reportDate || 'today';
            await this.dispatchToResolvedRecipients(targetRecipients, (recipient) => ({
              recipient: recipient.id,
              sender: actorIdStr,
              senderName: actorName,
              type: 'WORK_REPORT_SUBMITTED',
              title: 'Daily Work Report Submitted',
              message: `${actorName} submitted the daily work report for ${dateLabel}.`,
              relatedEnquiryId: null,
              relatedCustomerName: null,
              relatedStage: null,
              entityType: 'DAILY_WORK_REPORT',
              entityId: dailyWorkReportId ? String(dailyWorkReportId) : null,
              priority: 'NORMAL',
              link: this.resolveRecipientLink(recipient.role, 'DAILY_WORK_REPORT', undefined, {
                tab: recipient.id === actorIdStr ? 'my-report' : 'team',
                employeeId: actorIdStr,
                date: reportDate ? String(reportDate) : undefined
              }),
              idempotencyKey: `daily_work_report_submitted_${actorIdStr || actorName}_${reportDate || 'today'}_${recipient.id}`,
              metadata: {
                eventType: 'WORK_REPORT_SUBMITTED',
                dailyWorkReportId: dailyWorkReportId ? String(dailyWorkReportId) : undefined,
                reportDate: reportDate ? String(reportDate) : undefined,
                actorId: actorIdStr,
                actorName,
                actorRole: actor?.role,
                statsSummary,
                timestamp: new Date().toISOString()
              }
            }));
            break;
          }

          // Legacy quick accountability work summary path (preserved for backward compatibility)
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry: null,
            includeSubjectHierarchy: false,
            includeActorHierarchy: true,
            includeActiveAdmins: true
          });

          const remarksSnippet = summaryNotes ? ` Notes: "${String(summaryNotes).trim().slice(0, 140)}"` : '';
          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'WORKFLOW_UPDATE',
            title: `Daily Work Summary: ${actorName} (${actorRoleLabel})`,
            message: `${actorName} (${actorRoleLabel}) submitted a ${period} work report${statsSummary ? ` (${statsSummary})` : ''}.${remarksSnippet}`,
            relatedEnquiryId: null,
            relatedCustomerName: null,
            relatedStage: null,
            link: this.resolveRecipientLink(recipient.role, 'ACTIVITIES', undefined, {
              employeeId: actorIdStr
            }),
            idempotencyKey: `work_report_${actorIdStr || actorName}_${recipient.id}_${activityId}`,
            metadata: {
              eventType: 'WORK_REPORT_SUBMITTED',
              actorId: actorIdStr,
              actorName,
              actorRole: actor?.role,
              period,
              statsSummary,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'TASK_ASSIGNED': {
          const targetId = extractHierarchyUserId(payload.assigneeId ?? enquiry?.assignedTo);
          if (!targetId) break;
          const taskId = payload.taskId ? String(payload.taskId) : enquiryId;
          const purpose = payload.purpose ? String(payload.purpose) : 'Follow-up';

          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: targetId,
            includeSubjectHierarchy: true
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'TASK_ASSIGNED',
            title: `New Task Assigned: ${customerName}`,
            message: `${actorName} assigned ${recipient.id === targetId ? 'you' : 'a team member'} a ${purpose.toLowerCase()} task for "${customerName}" (${projectName}).`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: stage,
            entityType: 'FOLLOW_UP_TASK',
            entityId: payload.taskId ? String(payload.taskId) : enquiryId,
            priority: 'HIGH',
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey:
              payload.idempotencyKey && recipient.id === targetId
                ? payload.idempotencyKey
                : `task_assigned_${taskId}_${recipient.id}`,
            metadata: {
              eventType: 'TASK_ASSIGNED',
              taskId,
              purpose,
              leadId: enquiryId,
              customerName,
              projectName,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'TASK_COMPLETED': {
          const taskId = payload.taskId ? String(payload.taskId) : enquiryId;
          const purpose = payload.purpose ? String(payload.purpose) : 'Follow-up';
          const recipients = await this.resolveEventRecipients({
            actor,
            enquiry,
            subjectUserId: enquiry?.assignedTo
          });

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: 'TASK_COMPLETED',
            title: `Task Completed: ${customerName}`,
            message: `${actorName} (${actorRoleLabel}) completed the ${purpose.toLowerCase()} task for "${customerName}".`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: stage,
            entityType: 'FOLLOW_UP_TASK',
            entityId: payload.taskId ? String(payload.taskId) : enquiryId,
            priority: 'NORMAL',
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `task_completed_${taskId}_${recipient.id}`,
            metadata: {
              eventType: 'TASK_COMPLETED',
              taskId,
              purpose,
              leadId: enquiryId,
              customerName,
              projectName,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'FOLLOW_UP_REMINDER':
        case 'FOLLOW_UP_OVERDUE':
        case 'TASK_DEADLINE_APPROACHING':
        case 'TASK_OVERDUE': {
          const explicitIds: unknown[] = Array.isArray(payload.recipientIds)
            ? payload.recipientIds
            : payload.recipientId
            ? [payload.recipientId]
            : [];
          const recipients =
            explicitIds.length > 0
              ? await resolveRecipientsByIds(explicitIds)
              : await this.resolveEventRecipients({
                  actor,
                  enquiry,
                  subjectUserId: enquiry?.assignedTo
                });

          const isOverdue = eventType === 'FOLLOW_UP_OVERDUE' || eventType === 'TASK_OVERDUE';
          const purpose = payload.purpose ? String(payload.purpose) : 'Follow-up';
          const taskId = payload.taskId ? String(payload.taskId) : enquiryId;

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: eventType,
            title:
              payload.title ||
              (isOverdue ? `Overdue ${purpose}: ${customerName}` : `Upcoming ${purpose}: ${customerName}`),
            message:
              payload.message ||
              (isOverdue
                ? `Action required: ${purpose} task for "${customerName}" is overdue.`
                : `Reminder: ${purpose} with "${customerName}" is approaching.`),
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: stage,
            entityType: 'FOLLOW_UP_TASK',
            entityId: payload.taskId ? String(payload.taskId) : enquiryId,
            priority: isOverdue ? 'URGENT' : 'HIGH',
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: payload.idempotencyKey || `${eventType.toLowerCase()}_${taskId}_${recipient.id}`,
            metadata: {
              eventType,
              taskId,
              purpose,
              leadId: enquiryId,
              customerName,
              projectName,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'SITE_VISIT_REQUESTED':
        case 'SITE_VISIT_APPROVAL_REQUIRED':
        case 'SITE_VISIT_CONFIRMED':
        case 'SITE_VISIT_COMPLETED': {
          const explicitIds: unknown[] = Array.isArray(payload.recipientIds)
            ? payload.recipientIds
            : [];
          const recipients =
            explicitIds.length > 0
              ? await resolveRecipientsByIds(explicitIds)
              : await this.resolveEventRecipients({
                  actor,
                  enquiry,
                  subjectUserId: enquiry?.assignedTo,
                  includeSubjectHierarchy:
                    eventType === 'SITE_VISIT_CONFIRMED'
                      ? Boolean(extractHierarchyUserId(enquiry?.assignedTo))
                      : undefined
                });

          const defaultTitles: Record<string, string> = {
            SITE_VISIT_REQUESTED: `Site Visit Requested: ${customerName}`,
            SITE_VISIT_APPROVAL_REQUIRED: `Site Visit Approval Required: ${customerName}`,
            SITE_VISIT_CONFIRMED: `Site Visit Confirmed: ${customerName}`,
            SITE_VISIT_COMPLETED: `Site Visit Completed: ${customerName}`
          };
          const defaultMessages: Record<string, string> = {
            SITE_VISIT_REQUESTED: `${actorName} requested a site visit for "${customerName}" (${projectName}).`,
            SITE_VISIT_APPROVAL_REQUIRED: `Approval needed for "${customerName}" site visit (${projectName}).`,
            SITE_VISIT_CONFIRMED: `Site visit for "${customerName}" (${projectName}) has been confirmed.`,
            SITE_VISIT_COMPLETED: `Site visit for "${customerName}" (${projectName}) has been marked completed.`
          };
          const eventVersion = payload.version || (enquiry as any).__v || Date.now();

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: eventType,
            title: payload.title || defaultTitles[eventType],
            message: payload.message || defaultMessages[eventType],
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: stage,
            entityType: 'ENQUIRY',
            entityId: enquiryId,
            priority:
              eventType === 'SITE_VISIT_APPROVAL_REQUIRED' || eventType === 'SITE_VISIT_CONFIRMED'
                ? 'HIGH'
                : 'NORMAL',
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey:
              payload.idempotencyKey || `${eventType.toLowerCase()}_${enquiryId}_${recipient.id}_${eventVersion}`,
            metadata: {
              eventType,
              leadId: enquiryId,
              customerName,
              projectName,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        case 'SLA_BREACH':
        case 'MANAGER_ESCALATION': {
          const explicitIds: unknown[] = Array.isArray(payload.recipientIds)
            ? payload.recipientIds
            : [];
          const recipients =
            explicitIds.length > 0
              ? await resolveRecipientsByIds(explicitIds)
              : await this.resolveEventRecipients({
                  actor,
                  enquiry,
                  subjectUserId: enquiry?.assignedTo
                });

          const escalationKey =
            payload.idempotencyKey || `${eventType.toLowerCase()}_${enquiryId}_${new Date().toISOString().slice(0, 10)}`;

          await this.dispatchToResolvedRecipients(recipients, (recipient) => ({
            recipient: recipient.id,
            sender: actorIdStr,
            senderName: actorName,
            type: eventType,
            title:
              payload.title ||
              (eventType === 'SLA_BREACH'
                ? `SLA Breach Alert: ${customerName}`
                : `Manager Escalation: ${customerName}`),
            message:
              payload.message ||
              `Urgent escalation: Lead "${customerName}" (${projectName}) requires immediate supervisory review.`,
            relatedEnquiryId: enquiryId,
            relatedCustomerName: customerName,
            relatedStage: stage,
            entityType: 'ENQUIRY',
            entityId: enquiryId,
            priority: 'URGENT',
            link: this.resolveRecipientLink(recipient.role, 'LEAD_DETAIL', enquiryId),
            idempotencyKey: `${escalationKey}_${recipient.id}`,
            metadata: {
              eventType,
              leadId: enquiryId,
              customerName,
              projectName,
              timestamp: new Date().toISOString()
            }
          }));
          break;
        }

        default:
          break;
      }
    } catch (dispatchErr) {
      console.error('[NotificationService] Centralized event dispatch error:', sanitizeErrorMessage(dispatchErr));
    }
  }

  /**
   * Dispatches notifications when a Next Follow-up is scheduled via the centralized dispatcher.
   */
  async notifyNextFollowUpScheduled(input: NextFollowUpNotificationInput): Promise<void> {
    try {
      const {
        actor,
        enquiry,
        followUpId,
        purpose = 'CALL',
        nextFollowUpDate,
        nextFollowUpTime,
        outcomeLabel,
        previousStage,
        currentStage,
        notes
      } = input;

      // Strict guard: Next follow-up date and time must both be present and non-empty
      if (!nextFollowUpDate || !String(nextFollowUpDate).trim() || !nextFollowUpTime || !String(nextFollowUpTime).trim()) {
        return;
      }

      await this.dispatchCrmEvent({
        eventType: 'NEXT_FOLLOW_UP_SCHEDULED',
        actor,
        enquiry,
        payload: {
          followUpId,
          purpose,
          nextFollowUpDate,
          nextFollowUpTime,
          outcomeLabel,
          previousStage,
          currentStage,
          notes
        }
      });
    } catch (dispatchErr) {
      console.error('[NotificationService] notifyNextFollowUpScheduled error:', sanitizeErrorMessage(dispatchErr));
    }
  }
}

export interface NextFollowUpNotificationInput {
  actor: {
    id: string;
    name: string;
    role: string;
  };
  enquiry: {
    _id: any;
    name?: string;
    projectName?: string;
    currentStage?: string;
    assignedTo?: any;
    managerId?: any;
    [key: string]: any;
  };
  followUpId: string;
  purpose?: string;
  nextFollowUpDate: string;
  nextFollowUpTime: string;
  outcomeLabel?: string;
  previousStage?: string;
  currentStage?: string;
  notes?: string;
}

export function formatFollowUpDate(dateInput: string | Date): string {
  if (!dateInput) return '';
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    const ymdMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (ymdMatch) {
      const year = parseInt(ymdMatch[1], 10);
      const monthIndex = parseInt(ymdMatch[2], 10) - 1;
      const day = parseInt(ymdMatch[3], 10);
      const months = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'
      ];
      const dayStr = day < 10 ? `0${day}` : `${day}`;
      const monthStr = months[monthIndex] || ymdMatch[2];
      return `${dayStr} ${monthStr} ${year}`;
    }
  }
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return String(dateInput);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
}

export function formatFollowUpTime(timeInput: string): string {
  if (!timeInput) return '';
  const trimmed = timeInput.trim();
  if (/am|pm/i.test(trimmed)) return trimmed;
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (match) {
    let hour = parseInt(match[1], 10);
    const minute = match[2];
    const ampm = hour >= 12 ? 'PM' : 'AM';
    hour = hour % 12;
    if (hour === 0) hour = 12;
    const hourStr = hour < 10 ? `0${hour}` : `${hour}`;
    return `${hourStr}:${minute} ${ampm}`;
  }
  return trimmed;
}

export const notificationService = new NotificationService();
