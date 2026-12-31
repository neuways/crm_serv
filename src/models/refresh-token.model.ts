import { Schema, model, Document, Types } from 'mongoose';

export type RefreshTokenRevokeReason =
  | 'LOGOUT'
  | 'ROTATED'
  | 'REUSE_DETECTED'
  | 'PASSWORD_CHANGED'
  | 'USER_DEACTIVATED'
  | 'SESSION_SUPERSEDED';

export interface IRefreshToken extends Document {
  userId: Types.ObjectId;
  familyId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt?: Date | null;
  revokedReason?: RefreshTokenRevokeReason | null;
  replacedByTokenHash?: string | null;
  rotationAttemptIdHash?: string | null;
  sessionStartedAt?: Date | null;
  absoluteExpiresAt?: Date | null;
  skipPasswordChange: boolean;
  createdByIp?: string | null;
  userAgent?: string | null;
  lastUsedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const refreshTokenSchema = new Schema<IRefreshToken>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    familyId: {
      type: String,
      required: true,
      index: true
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
      index: true
    },
    expiresAt: {
      type: Date,
      required: true
    },
    revokedAt: {
      type: Date,
      default: null
    },
    revokedReason: {
      type: String,
      enum: [
        'LOGOUT',
        'ROTATED',
        'REUSE_DETECTED',
        'PASSWORD_CHANGED',
        'USER_DEACTIVATED',
        'SESSION_SUPERSEDED',
        null
      ],
      default: null
    },
    replacedByTokenHash: {
      type: String,
      default: null
    },
    rotationAttemptIdHash: {
      type: String,
      default: null
    },
    sessionStartedAt: {
      type: Date,
      default: null
    },
    absoluteExpiresAt: {
      type: Date,
      default: null
    },
    skipPasswordChange: {
      type: Boolean,
      default: false
    },
    createdByIp: {
      type: String,
      default: null
    },
    userAgent: {
      type: String,
      default: null
    },
    lastUsedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true,
    collection: 'refresh_tokens'
  }
);

// Automatically expire refresh token records from MongoDB once past expiresAt
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
refreshTokenSchema.index({ userId: 1, revokedAt: 1, expiresAt: 1 });
refreshTokenSchema.index({ familyId: 1, revokedAt: 1 });

export const RefreshToken = model<IRefreshToken>('RefreshToken', refreshTokenSchema);
