import { Schema, model, Document, Types } from 'mongoose';

export type NotificationPreferenceKey =
  | 'leadAssigned'
  | 'leadReassigned'
  | 'followUpReminder'
  | 'taskReminder'
  | 'taskOverdue'
  | 'siteVisit'
  | 'dealUpdates'
  | 'slaEscalation';

export interface INotificationPreference extends Document {
  userId: Types.ObjectId;
  pushEnabled: boolean;
  leadAssigned: boolean;
  leadReassigned: boolean;
  followUpReminder: boolean;
  taskReminder: boolean;
  taskOverdue: boolean;
  siteVisit: boolean;
  dealUpdates: boolean;
  slaEscalation: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const notificationPreferenceSchema = new Schema<INotificationPreference>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'userId is required for notification preferences'],
      unique: true,
      index: true
    },
    pushEnabled: { type: Boolean, default: true },
    leadAssigned: { type: Boolean, default: true },
    leadReassigned: { type: Boolean, default: true },
    followUpReminder: { type: Boolean, default: true },
    taskReminder: { type: Boolean, default: true },
    taskOverdue: { type: Boolean, default: true },
    siteVisit: { type: Boolean, default: true },
    dealUpdates: { type: Boolean, default: true },
    slaEscalation: { type: Boolean, default: true }
  },
  {
    timestamps: true,
    collection: 'notification_preferences'
  }
);

export const NotificationPreference = model<INotificationPreference>(
  'NotificationPreference',
  notificationPreferenceSchema
);
