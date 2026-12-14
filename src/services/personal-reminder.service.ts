import { Types } from 'mongoose';
import {
  IPersonalReminder,
  PersonalReminder,
  PersonalReminderPriority,
  PersonalReminderRepeat,
  PersonalReminderStatus,
  PersonalReminderType
} from '../models/personal-reminder.model.js';
import { Enquiry } from '../models/enquiry.model.js';
import { AuthUser } from '../types/auth.types.js';
import { zonedDateTimeToUtcDate } from '../utils/followUpSchedule.js';
import { isDatabaseError, sanitizeErrorMessage } from '../config/db.js';
import { CRM_BUSINESS_TIMEZONE, notificationJobService } from './notification-job.service.js';

export interface CreatePersonalReminderInput {
  title: string;
  description?: string;
  reminderDate: string;
  reminderTime: string;
  relatedEnquiryId?: string | null;
  reminderType?: PersonalReminderType;
  notifyBeforeMinutes?: number;
  repeatFrequency?: PersonalReminderRepeat;
  priority?: PersonalReminderPriority;
}

export interface UpdatePersonalReminderInput {
  title?: string;
  description?: string;
  reminderDate?: string;
  reminderTime?: string;
  relatedEnquiryId?: string | null;
  reminderType?: PersonalReminderType;
  notifyBeforeMinutes?: number;
  repeatFrequency?: PersonalReminderRepeat;
  priority?: PersonalReminderPriority;
}

export interface ListPersonalRemindersQuery {
  status?: PersonalReminderStatus | 'ALL';
  search?: string;
  fromDate?: string;
  toDate?: string;
  page?: number;
  limit?: number;
}

const VALID_NOTIFY_OFFSETS = new Set([0, 5, 10, 15, 30, 60, 1440]);

export class PersonalReminderService {
  private serialize(doc: IPersonalReminder) {
    return {
      id: doc._id ? doc._id.toString() : '',
      ownerId: doc.ownerId.toString(),
      title: doc.title,
      description: doc.description || '',
      reminderDate: doc.reminderDate,
      reminderTime: doc.reminderTime,
      reminderAt: doc.reminderAt,
      relatedEnquiryId: doc.relatedEnquiryId ? doc.relatedEnquiryId.toString() : null,
      relatedCustomerName: doc.relatedCustomerName || null,
      reminderType: doc.reminderType,
      notifyBeforeMinutes: doc.notifyBeforeMinutes,
      repeatFrequency: doc.repeatFrequency,
      priority: doc.priority,
      status: doc.status,
      scheduleVersion: doc.scheduleVersion || 1,
      completedAt: doc.completedAt || null,
      cancelledAt: doc.cancelledAt || null,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt
    };
  }

  private async resolveRelatedEnquiry(
    relatedEnquiryId?: string | null
  ): Promise<{ id: Types.ObjectId | null; customerName: string | null }> {
    if (!relatedEnquiryId || !Types.ObjectId.isValid(relatedEnquiryId)) {
      return { id: null, customerName: null };
    }
    try {
      const enq = await Enquiry.findById(relatedEnquiryId).select('_id name').lean();
      if (!enq) return { id: null, customerName: null };
      return { id: enq._id as Types.ObjectId, customerName: enq.name || null };
    } catch {
      return { id: null, customerName: null };
    }
  }

  async createReminder(actor: AuthUser, input: CreatePersonalReminderInput) {
    try {
      const reminderAt = zonedDateTimeToUtcDate(
        input.reminderDate,
        input.reminderTime,
        CRM_BUSINESS_TIMEZONE
      );
      if (!reminderAt) {
        return {
          success: false,
          statusCode: 400,
          message: 'A valid reminder date and time (IST) are required.'
        };
      }

      const notifyBeforeMinutes =
        typeof input.notifyBeforeMinutes === 'number' &&
        VALID_NOTIFY_OFFSETS.has(input.notifyBeforeMinutes)
          ? input.notifyBeforeMinutes
          : 5;

      const related = await this.resolveRelatedEnquiry(input.relatedEnquiryId);

      const doc = new PersonalReminder({
        ownerId: new Types.ObjectId(actor.id),
        createdBy: new Types.ObjectId(actor.id),
        title: input.title.trim(),
        description: (input.description || '').trim(),
        reminderDate: input.reminderDate.trim(),
        reminderTime: input.reminderTime.trim(),
        reminderAt,
        relatedEnquiryId: related.id,
        relatedCustomerName: related.customerName,
        reminderType: input.reminderType || 'GENERAL',
        notifyBeforeMinutes,
        repeatFrequency: input.repeatFrequency || 'ONCE',
        priority: input.priority || 'NORMAL',
        status: 'PENDING',
        scheduleVersion: 1
      });

      const saved = await doc.save();
      await notificationJobService.scheduleJobsForPersonalReminder({ reminder: saved });

      return {
        success: true,
        statusCode: 201,
        reminder: this.serialize(saved)
      };
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return {
          success: false,
          statusCode: 503,
          message: 'Database service temporarily unavailable.'
        };
      }
      console.error('[PersonalReminder] create error:', sanitizeErrorMessage(err));
      return { success: false, statusCode: 500, message: 'Failed to create personal reminder.' };
    }
  }

  async listReminders(actor: AuthUser, query: ListPersonalRemindersQuery = {}) {
    try {
      const page = Math.max(1, Math.floor(query.page || 1));
      const limit = Math.min(50, Math.max(1, Math.floor(query.limit || 20)));
      const skip = (page - 1) * limit;

      const filter: Record<string, unknown> = {
        ownerId: new Types.ObjectId(actor.id),
        isDeleted: { $ne: true }
      };

      if (query.status && query.status !== 'ALL') {
        filter.status = query.status;
      }

      if (query.search && query.search.trim()) {
        const escaped = query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escaped, 'i');
        filter.$or = [{ title: regex }, { description: regex }, { relatedCustomerName: regex }];
      }

      if (query.fromDate || query.toDate) {
        const range: Record<string, Date> = {};
        if (query.fromDate) {
          const start = zonedDateTimeToUtcDate(query.fromDate, '00:00', CRM_BUSINESS_TIMEZONE);
          if (start) range.$gte = start;
        }
        if (query.toDate) {
          const end = zonedDateTimeToUtcDate(query.toDate, '23:59', CRM_BUSINESS_TIMEZONE);
          if (end) range.$lte = end;
        }
        if (Object.keys(range).length > 0) {
          filter.reminderAt = range;
        }
      }

      const [docs, total, pendingCount] = await Promise.all([
        PersonalReminder.find(filter)
          .sort({ status: 1, reminderAt: 1, createdAt: -1 })
          .skip(skip)
          .limit(limit),
        PersonalReminder.countDocuments(filter),
        PersonalReminder.countDocuments({
          ownerId: new Types.ObjectId(actor.id),
          isDeleted: { $ne: true },
          status: 'PENDING'
        })
      ]);

      const totalPages = Math.max(1, Math.ceil(total / limit));
      return {
        success: true,
        statusCode: 200,
        reminders: docs.map((d) => this.serialize(d)),
        pendingCount,
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasMore: page < totalPages
        }
      };
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return {
          success: false,
          statusCode: 503,
          message: 'Database service temporarily unavailable.',
          reminders: [],
          pendingCount: 0,
          pagination: { total: 0, page: 1, limit: 20, totalPages: 1, hasMore: false }
        };
      }
      console.error('[PersonalReminder] list error:', sanitizeErrorMessage(err));
      return {
        success: false,
        statusCode: 500,
        message: 'Failed to load reminders.',
        reminders: [],
        pendingCount: 0,
        pagination: { total: 0, page: 1, limit: 20, totalPages: 1, hasMore: false }
      };
    }
  }

  private async findOwnedReminder(
    reminderId: string,
    actor: AuthUser
  ): Promise<{ doc?: IPersonalReminder; error?: { statusCode: number; message: string } }> {
    if (!reminderId || !Types.ObjectId.isValid(reminderId)) {
      return { error: { statusCode: 400, message: 'Invalid reminder ID format.' } };
    }
    const doc = await PersonalReminder.findOne({ _id: reminderId, isDeleted: { $ne: true } });
    if (!doc) {
      return { error: { statusCode: 404, message: 'Personal reminder not found.' } };
    }
    if (doc.ownerId.toString() !== actor.id) {
      return {
        error: { statusCode: 403, message: 'Access denied: Personal reminders are private to their owner.' }
      };
    }
    return { doc };
  }

  async updateReminder(reminderId: string, actor: AuthUser, input: UpdatePersonalReminderInput) {
    try {
      const { doc, error } = await this.findOwnedReminder(reminderId, actor);
      if (error || !doc) {
        return { success: false, statusCode: error?.statusCode || 404, message: error?.message };
      }

      const nextDate = input.reminderDate !== undefined ? input.reminderDate.trim() : doc.reminderDate;
      const nextTime = input.reminderTime !== undefined ? input.reminderTime.trim() : doc.reminderTime;
      const scheduleChanged =
        nextDate !== doc.reminderDate ||
        nextTime !== doc.reminderTime ||
        (input.notifyBeforeMinutes !== undefined &&
          input.notifyBeforeMinutes !== doc.notifyBeforeMinutes);

      if (input.title !== undefined) doc.title = input.title.trim();
      if (input.description !== undefined) doc.description = input.description.trim();
      if (input.reminderType !== undefined) doc.reminderType = input.reminderType;
      if (input.repeatFrequency !== undefined) doc.repeatFrequency = input.repeatFrequency;
      if (input.priority !== undefined) doc.priority = input.priority;
      if (
        input.notifyBeforeMinutes !== undefined &&
        VALID_NOTIFY_OFFSETS.has(input.notifyBeforeMinutes)
      ) {
        doc.notifyBeforeMinutes = input.notifyBeforeMinutes;
      }

      if (input.relatedEnquiryId !== undefined) {
        if (input.relatedEnquiryId) {
          const related = await this.resolveRelatedEnquiry(input.relatedEnquiryId);
          doc.relatedEnquiryId = related.id;
          doc.relatedCustomerName = related.customerName;
        } else {
          doc.relatedEnquiryId = null;
          doc.relatedCustomerName = null;
        }
      }

      if (scheduleChanged || doc.status !== 'PENDING') {
        const nextAt = zonedDateTimeToUtcDate(nextDate, nextTime, CRM_BUSINESS_TIMEZONE);
        if (!nextAt) {
          return {
            success: false,
            statusCode: 400,
            message: 'A valid reminder date and time (IST) are required.'
          };
        }
        doc.reminderDate = nextDate;
        doc.reminderTime = nextTime;
        doc.reminderAt = nextAt;
        if (doc.status === 'CANCELLED' || doc.status === 'MISSED') {
          doc.status = 'PENDING';
          doc.cancelledAt = null;
        }
        doc.scheduleVersion = (doc.scheduleVersion || 1) + 1;
      }

      const saved = await doc.save();

      if (scheduleChanged && saved.status === 'PENDING') {
        await notificationJobService.cancelJobsForReminder(
          saved._id.toString(),
          'REMINDER_RESCHEDULED_OR_UPDATED'
        );
        await notificationJobService.scheduleJobsForPersonalReminder({ reminder: saved });
      }

      return {
        success: true,
        statusCode: 200,
        reminder: this.serialize(saved)
      };
    } catch (err: unknown) {
      if (isDatabaseError(err)) {
        return { success: false, statusCode: 503, message: 'Database service temporarily unavailable.' };
      }
      console.error('[PersonalReminder] update error:', sanitizeErrorMessage(err));
      return { success: false, statusCode: 500, message: 'Failed to update personal reminder.' };
    }
  }

  async completeReminder(reminderId: string, actor: AuthUser) {
    try {
      const { doc, error } = await this.findOwnedReminder(reminderId, actor);
      if (error || !doc) {
        return { success: false, statusCode: error?.statusCode || 404, message: error?.message };
      }

      doc.status = 'COMPLETED';
      doc.completedAt = new Date();
      doc.scheduleVersion = (doc.scheduleVersion || 1) + 1;
      const saved = await doc.save();

      await notificationJobService.cancelJobsForReminder(
        saved._id.toString(),
        'REMINDER_COMPLETED'
      );

      return { success: true, statusCode: 200, reminder: this.serialize(saved) };
    } catch (err: unknown) {
      console.error('[PersonalReminder] complete error:', sanitizeErrorMessage(err));
      return { success: false, statusCode: 500, message: 'Failed to complete reminder.' };
    }
  }

  async cancelReminder(reminderId: string, actor: AuthUser) {
    try {
      const { doc, error } = await this.findOwnedReminder(reminderId, actor);
      if (error || !doc) {
        return { success: false, statusCode: error?.statusCode || 404, message: error?.message };
      }

      doc.status = 'CANCELLED';
      doc.cancelledAt = new Date();
      doc.scheduleVersion = (doc.scheduleVersion || 1) + 1;
      const saved = await doc.save();

      await notificationJobService.cancelJobsForReminder(
        saved._id.toString(),
        'REMINDER_CANCELLED'
      );

      return { success: true, statusCode: 200, reminder: this.serialize(saved) };
    } catch (err: unknown) {
      console.error('[PersonalReminder] cancel error:', sanitizeErrorMessage(err));
      return { success: false, statusCode: 500, message: 'Failed to cancel reminder.' };
    }
  }

  async deleteReminder(reminderId: string, actor: AuthUser) {
    try {
      const { doc, error } = await this.findOwnedReminder(reminderId, actor);
      if (error || !doc) {
        return { success: false, statusCode: error?.statusCode || 404, message: error?.message };
      }

      doc.isDeleted = true;
      doc.deletedAt = new Date();
      doc.status = 'CANCELLED';
      doc.scheduleVersion = (doc.scheduleVersion || 1) + 1;
      await doc.save();

      await notificationJobService.cancelJobsForReminder(
        doc._id.toString(),
        'REMINDER_DELETED'
      );

      return { success: true, statusCode: 200, message: 'Reminder deleted successfully.' };
    } catch (err: unknown) {
      console.error('[PersonalReminder] delete error:', sanitizeErrorMessage(err));
      return { success: false, statusCode: 500, message: 'Failed to delete reminder.' };
    }
  }
}

export const personalReminderService = new PersonalReminderService();
