import { Schema, model, Document, Types } from 'mongoose';

export type DevicePlatform = 'web' | 'android' | 'ios';
export type DeviceTokenEnvironment = 'production' | 'development' | 'unknown';

export interface IDeviceToken extends Document {
  userId: Types.ObjectId;
  token: string;
  platform: DevicePlatform;
  deviceId?: string | null;
  deviceName?: string | null;
  browser?: string | null;
  userAgent?: string | null;
  origin?: string | null;
  environment?: DeviceTokenEnvironment;
  isActive: boolean;
  lastSeenAt: Date;
  lastSuccessfulDeliveryAt?: Date | null;
  invalidatedAt?: Date | null;
  invalidationReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const deviceTokenSchema = new Schema<IDeviceToken>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'userId is required for device token registration'],
      index: true
    },
    token: {
      type: String,
      required: [true, 'FCM registration token is required'],
      trim: true,
      maxlength: [4096, 'FCM token length exceeded']
    },
    platform: {
      type: String,
      required: [true, 'Device platform is required'],
      enum: {
        values: ['web', 'android', 'ios'],
        message: '{VALUE} is not a supported platform (web, android, ios)'
      }
    },
    deviceId: {
      type: String,
      default: null,
      trim: true,
      maxlength: [256, 'deviceId length exceeded']
    },
    deviceName: {
      type: String,
      default: null,
      trim: true,
      maxlength: [160, 'deviceName length exceeded']
    },
    browser: {
      type: String,
      default: null,
      trim: true,
      maxlength: [120, 'browser length exceeded']
    },
    userAgent: {
      type: String,
      default: null,
      trim: true,
      maxlength: [300, 'userAgent length exceeded']
    },
    origin: {
      type: String,
      default: null,
      trim: true,
      maxlength: [255, 'origin length exceeded']
    },
    environment: {
      type: String,
      enum: ['production', 'development', 'unknown'],
      default: 'unknown'
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true
    },
    lastSeenAt: {
      type: Date,
      default: Date.now
    },
    lastSuccessfulDeliveryAt: {
      type: Date,
      default: null
    },
    invalidatedAt: {
      type: Date,
      default: null
    },
    invalidationReason: {
      type: String,
      default: null,
      trim: true
    }
  },
  {
    timestamps: true,
    collection: 'device_tokens'
  }
);

// Prevent duplicate active device tokens across users/browsers and enforce fast user delivery lookups
deviceTokenSchema.index({ token: 1 }, { unique: true });
deviceTokenSchema.index({ userId: 1, isActive: 1, platform: 1 });
deviceTokenSchema.index({ userId: 1, deviceId: 1, platform: 1 }, { sparse: true });

export const DeviceToken = model<IDeviceToken>('DeviceToken', deviceTokenSchema);
