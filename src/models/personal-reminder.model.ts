import { Schema, model, Document, Types } from 'mongoose';

export type PersonalReminderType =
  | 'GENERAL'
  | 'CALLBACK'
  | 'MEETING'
  | 'SITE_VISIT'
  | 'FOLLOW_UP';

export type PersonalReminderRepeat = 'ONCE' | 'DAILY' | 'WEEKLY' | 'MONTHLY';
export type PersonalReminderPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
export type PersonalReminderStatus = 'PENDING' | 'COMPLETED' | 'CANCELLED' | 'MISSED';

export interface IPersonalReminder extends Document {
  _id: Types.ObjectId;
  ownerId: Types.ObjectId;
  createdBy: Types.ObjectId;
  title: string;
  description: string;
  reminderDate: string; // YYYY-MM-DD (IST business date)
  reminderTime: string; // e.g. 10:30 AM (IST)
  reminderAt: Date; // canonical UTC timestamp
  relatedEnquiryId?: Types.ObjectId | null;
  relatedCustomerName?: string | null;
  reminderType: PersonalReminderType;
  notifyBeforeMinutes: number;
  repeatFrequency: PersonalReminderRepeat;
  priority: PersonalReminderPriority;
  status: PersonalReminderStatus;
  scheduleVersion: number;
  completedAt?: Date | null;
  cancelledAt?: Date | null;
  isDeleted: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const personalReminderSchema = new Schema<IPersonalReminder>(
  {
    ownerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    title: {
      type: String,
      required: [true, 'Reminder title is required'],
      trim: true,
      maxlength: [200, 'Title cannot exceed 200 characters']
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: [1500, 'Description cannot exceed 1500 characters']
    },
    reminderDate: {
      type: String,
      required: [true, 'Reminder date is required'],
      trim: true
    },
    reminderTime: {
      type: String,
      required: [true, 'Reminder time is required'],
      trim: true
    },
    reminderAt: {
      type: Date,
      required: [true, 'Canonical UTC reminderAt timestamp is required'],
      index: true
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
      trim: true,
      maxlength: 200
    },
    reminderType: {
      type: String,
      enum: ['GENERAL', 'CALLBACK', 'MEETING', 'SITE_VISIT', 'FOLLOW_UP'],
      default: 'GENERAL'
    },
    notifyBeforeMinutes: {
      type: Number,
      enum: [0, 5, 10, 15, 30, 60, 1440],
      default: 5
    },
    repeatFrequency: {
      type: String,
      enum: ['ONCE', 'DAILY', 'WEEKLY', 'MONTHLY'],
      default: 'ONCE'
    },
    priority: {
      type: String,
      enum: ['LOW', 'NORMAL', 'HIGH', 'URGENT'],
      default: 'NORMAL'
    },
    status: {
      type: String,
      enum: ['PENDING', 'COMPLETED', 'CANCELLED', 'MISSED'],
      default: 'PENDING',
      index: true
    },
    scheduleVersion: {
      type: Number,
      default: 1,
      min: 1
    },
    completedAt: {
      type: Date,
      default: null
    },
    cancelledAt: {
      type: Date,
      default: null
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true
    },
    deletedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true,
    collection: 'personal_reminders'
  }
);

personalReminderSchema.index({ ownerId: 1, isDeleted: 1, status: 1, reminderAt: 1 });
personalReminderSchema.index({ ownerId: 1, isDeleted: 1, createdAt: -1 });

export const PersonalReminder = model<IPersonalReminder>(
  'PersonalReminder',
  personalReminderSchema
);
