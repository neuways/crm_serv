import { Schema, model, Document, Types } from 'mongoose';

export type AssignmentSourceType =
  | 'ADMIN'
  | 'MANAGER'
  | 'TEAM_LEADER'
  | 'SELF'
  | 'OTHER_USER'
  | 'AUTOMATIC'
  | 'UNKNOWN_LEGACY';

export type AssignmentEventType =
  | 'INITIAL_ASSIGNMENT'
  | 'SELF_ASSIGNMENT'
  | 'MANUAL_ASSIGNMENT'
  | 'ROUND_ROBIN'
  | 'AUTO_ASSIGNMENT'
  | 'BULK_ASSIGNMENT'
  | 'REASSIGNMENT'
  | 'TRANSFER'
  | 'UNASSIGNMENT';

export type AssignmentMethodType =
  | 'MANUAL'
  | 'ROUND_ROBIN'
  | 'BULK_UPLOAD'
  | 'BULK_ASSIGN'
  | 'AUTO'
  | 'RE_ENQUIRY'
  | 'TRANSFER'
  | 'SYSTEM'
  | 'LEGACY';

export type AssignmentActorRole =
  | 'ADMIN'
  | 'MANAGER'
  | 'TEAM_LEADER'
  | 'SALES'
  | 'MARKETING_MANAGER'
  | 'SYSTEM'
  | 'UNKNOWN';

export class AssignmentHistoryAppendOnlyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssignmentHistoryAppendOnlyError';
  }
}

export interface ILeadAssignmentHistory extends Document {
  enquiryId: Types.ObjectId;
  previousAssignedTo?: Types.ObjectId | null;
  previousAssignedToName?: string | null;
  assignedTo?: Types.ObjectId | null;
  assignedToName?: string | null;
  assignedToRole?: 'ADMIN' | 'MANAGER' | 'TEAM_LEADER' | 'SALES' | null;
  assignedBy?: Types.ObjectId | null;
  assignedByName: string;
  assignedByRole: AssignmentActorRole;
  assignmentSource: AssignmentSourceType;
  assignmentType: AssignmentEventType;
  assignmentMethod: AssignmentMethodType;
  assignmentReason?: string | null;
  teamLeaderId?: Types.ObjectId | null;
  managerId?: Types.ObjectId | null;
  isSystem: boolean;
  idempotencyKey?: string;
  assignedAt: Date;
  createdAt: Date;
}

const ASSIGNMENT_SOURCE_VALUES: AssignmentSourceType[] = [
  'ADMIN',
  'MANAGER',
  'TEAM_LEADER',
  'SELF',
  'OTHER_USER',
  'AUTOMATIC',
  'UNKNOWN_LEGACY',
];

const ASSIGNMENT_TYPE_VALUES: AssignmentEventType[] = [
  'INITIAL_ASSIGNMENT',
  'SELF_ASSIGNMENT',
  'MANUAL_ASSIGNMENT',
  'ROUND_ROBIN',
  'AUTO_ASSIGNMENT',
  'BULK_ASSIGNMENT',
  'REASSIGNMENT',
  'TRANSFER',
  'UNASSIGNMENT',
];

const ASSIGNMENT_METHOD_VALUES: AssignmentMethodType[] = [
  'MANUAL',
  'ROUND_ROBIN',
  'BULK_UPLOAD',
  'BULK_ASSIGN',
  'AUTO',
  'RE_ENQUIRY',
  'TRANSFER',
  'SYSTEM',
  'LEGACY',
];

const ASSIGNMENT_ROLE_VALUES: AssignmentActorRole[] = [
  'ADMIN',
  'MANAGER',
  'TEAM_LEADER',
  'SALES',
  'MARKETING_MANAGER',
  'SYSTEM',
  'UNKNOWN',
];

const leadAssignmentHistorySchema = new Schema<ILeadAssignmentHistory>(
  {
    enquiryId: {
      type: Schema.Types.ObjectId,
      ref: 'Enquiry',
      required: [true, 'LeadAssignmentHistory requires enquiryId'],
    },
    previousAssignedTo: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    previousAssignedToName: {
      type: String,
      trim: true,
      default: null,
    },
    assignedTo: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    assignedToName: {
      type: String,
      trim: true,
      default: null,
    },
    assignedToRole: {
      type: String,
      enum: ['ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'],
      default: null,
    },
    assignedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    assignedByName: {
      type: String,
      required: true,
      trim: true,
      default: 'Unknown / Legacy',
    },
    assignedByRole: {
      type: String,
      enum: ASSIGNMENT_ROLE_VALUES,
      required: true,
      default: 'UNKNOWN',
    },
    assignmentSource: {
      type: String,
      enum: ASSIGNMENT_SOURCE_VALUES,
      required: true,
      default: 'UNKNOWN_LEGACY',
    },
    assignmentType: {
      type: String,
      enum: ASSIGNMENT_TYPE_VALUES,
      required: true,
      default: 'INITIAL_ASSIGNMENT',
    },
    assignmentMethod: {
      type: String,
      enum: ASSIGNMENT_METHOD_VALUES,
      required: true,
      default: 'MANUAL',
    },
    assignmentReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },
    teamLeaderId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    managerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    isSystem: {
      type: Boolean,
      default: false,
    },
    idempotencyKey: {
      type: String,
      trim: true,
      default: undefined,
    },
    assignedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

// Append-only safeguards
leadAssignmentHistorySchema.pre('save', function (next) {
  if (!this.isNew) {
    return next(
      new AssignmentHistoryAppendOnlyError(
        'LeadAssignmentHistory is append-only: existing history records cannot be modified'
      )
    );
  }
  next();
});

for (const method of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne'] as const) {
  leadAssignmentHistorySchema.pre(method, function (next) {
    return next(
      new AssignmentHistoryAppendOnlyError(
        `LeadAssignmentHistory is append-only: query operation "${method}" is prohibited`
      )
    );
  });
}

for (const method of ['deleteOne', 'deleteMany', 'findOneAndDelete'] as const) {
  leadAssignmentHistorySchema.pre(method, { document: false, query: true }, function (next) {
    return next(
      new AssignmentHistoryAppendOnlyError(
        `LeadAssignmentHistory is append-only: query operation "${method}" is prohibited`
      )
    );
  });
}

// Query & attribution indexes
leadAssignmentHistorySchema.index({ assignedTo: 1, assignedAt: -1 });
leadAssignmentHistorySchema.index({ assignedBy: 1, assignedAt: -1 });
leadAssignmentHistorySchema.index({ enquiryId: 1, assignedAt: -1 });
leadAssignmentHistorySchema.index({ previousAssignedTo: 1, assignedAt: -1 });
leadAssignmentHistorySchema.index({ assignmentType: 1, assignedAt: -1 });
leadAssignmentHistorySchema.index({ assignedTo: 1, assignmentSource: 1, assignedAt: -1 });
leadAssignmentHistorySchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    name: 'unique_assignment_history_idempotency_key',
  }
);

export const LeadAssignmentHistory = model<ILeadAssignmentHistory>(
  'LeadAssignmentHistory',
  leadAssignmentHistorySchema,
  'lead_assignment_history'
);
