import { Schema, model, Document, Types } from "mongoose";

export type DuplicateRecordStatus =
  | "PENDING"
  | "REOPENED"
  | "RESOLVED_BY_ACTIVE"
  | "DISMISSED";

export type DuplicateMatchReason = "MOBILE" | "EMAIL" | "BOTH";

export interface IDuplicateAttemptedLead {
  name: string;
  mobile: string;
  normalizedMobile: string;
  email?: string;
  normalizedEmail?: string;
  projectName?: string;
  preferredLocation?: string;
  requirement?: string;
  budgetMin?: number;
  budgetMax?: number;
  source?: string;
  remark?: string;
  description?: string;
}

export interface IDuplicateRecord extends Document {
  previousEnquiryId: Types.ObjectId;
  pendingLockKey: string;
  status: DuplicateRecordStatus;
  matchReason: DuplicateMatchReason;
  matchedNormalizedMobile?: string;
  matchedNormalizedEmail?: string;
  isBulkUpload: boolean;
  isDoNotContact: boolean;
  attemptedLead: IDuplicateAttemptedLead;
  attemptedBy?: Types.ObjectId | null;
  attemptedByName: string;
  attemptedAt: Date;
  firstDetectedAt: Date;
  latestAttemptAt: Date;
  attemptCount: number;
  duplicateReference?: string;
  sourceActivityId?: Types.ObjectId | null;
  reopenedEnquiryId?: Types.ObjectId | null;
  reopenedBy?: Types.ObjectId | null;
  reopenedByName?: string;
  reopenedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const duplicateRecordSchema = new Schema<IDuplicateRecord>(
  {
    previousEnquiryId: {
      type: Schema.Types.ObjectId,
      ref: "Enquiry",
      required: true,
      index: true,
    },
    pendingLockKey: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: ["PENDING", "REOPENED", "RESOLVED_BY_ACTIVE", "DISMISSED"],
      default: "PENDING",
      index: true,
    },
    matchReason: {
      type: String,
      enum: ["MOBILE", "EMAIL", "BOTH"],
      default: "MOBILE",
      required: true,
    },
    matchedNormalizedMobile: {
      type: String,
      trim: true,
      index: true,
    },
    matchedNormalizedEmail: {
      type: String,
      trim: true,
      lowercase: true,
      index: true,
    },
    isBulkUpload: {
      type: Boolean,
      default: false,
      index: true,
    },
    isDoNotContact: {
      type: Boolean,
      default: false,
      index: true,
    },
    attemptedLead: {
      name: { type: String, required: true, trim: true },
      mobile: { type: String, required: true, trim: true },
      normalizedMobile: { type: String, required: true, trim: true },
      email: { type: String, trim: true },
      normalizedEmail: { type: String, trim: true, lowercase: true },
      projectName: { type: String, trim: true },
      preferredLocation: { type: String, trim: true },
      requirement: { type: String, trim: true },
      budgetMin: { type: Number },
      budgetMax: { type: Number },
      source: { type: String, trim: true },
      remark: { type: String, trim: true },
      description: { type: String, trim: true },
    },
    attemptedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    attemptedByName: {
      type: String,
      trim: true,
      default: "Submitting Employee",
    },
    attemptedAt: {
      type: Date,
      default: Date.now,
    },
    firstDetectedAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    latestAttemptAt: {
      type: Date,
      default: Date.now,
    },
    attemptCount: {
      type: Number,
      default: 1,
      min: 1,
    },
    duplicateReference: {
      type: String,
      trim: true,
    },
    sourceActivityId: {
      type: Schema.Types.ObjectId,
      ref: "EnquiryActivity",
      default: null,
    },
    reopenedEnquiryId: {
      type: Schema.Types.ObjectId,
      ref: "Enquiry",
      default: null,
    },
    reopenedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reopenedByName: {
      type: String,
      trim: true,
    },
    reopenedAt: {
      type: Date,
    },
  },
  {
    timestamps: true,
  },
);

// Enforces atomically at the MongoDB index level that only ONE unresolved manual
// pending duplicate can exist per matching previous enquiry across concurrent tabs/retries/agents.
duplicateRecordSchema.index(
  { pendingLockKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: "PENDING",
      isBulkUpload: false,
    },
    name: "unique_pending_manual_duplicate_lock",
  },
);

duplicateRecordSchema.index({ status: 1, isBulkUpload: 1, firstDetectedAt: -1 });
duplicateRecordSchema.index({ previousEnquiryId: 1, status: 1 });
duplicateRecordSchema.index({ matchedNormalizedMobile: 1, status: 1 });
duplicateRecordSchema.index({ matchedNormalizedEmail: 1, status: 1 });
duplicateRecordSchema.index({ sourceActivityId: 1 }, { sparse: true });

export const DuplicateRecord = model<IDuplicateRecord>(
  "DuplicateRecord",
  duplicateRecordSchema,
  "duplicate_records",
);
