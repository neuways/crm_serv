import { Schema, model, Document, Types } from 'mongoose';
import type { UserRole } from './user.model.js';

export type DailyWorkReportDbStatus = 'DRAFT' | 'SUBMITTED';
export type DailyWorkReportStatus = 'PENDING' | DailyWorkReportDbStatus;

export type DailyReportRevisionAction =
  | 'DRAFT_SAVED'
  | 'SUBMITTED'
  | 'UPDATED'
  | 'METRICS_REFRESHED'
  | 'FINALIZED';

export interface IDailyReportRevisionEntry {
  updatedAt: Date;
  updatedBy: Types.ObjectId;
  updatedByName: string;
  action: DailyReportRevisionAction;
  previousValues?: {
    totalCallsDone?: number | null;
    callsConnected?: number | null;
    remarks?: string;
    status?: DailyWorkReportDbStatus;
  };
  newValues?: {
    totalCallsDone?: number | null;
    callsConnected?: number | null;
    remarks?: string;
    status?: DailyWorkReportDbStatus;
  };
}

export interface IDailyWorkReport extends Document {
  employeeId: Types.ObjectId;
  employeeCode: string;
  employeeName: string;
  employeeRole: UserRole;
  reportingManagerId?: Types.ObjectId | null;
  reportingManagerName?: string | null;
  reportingTeamLeaderId?: Types.ObjectId | null;
  reportingTeamLeaderName?: string | null;
  reportDate: string; // Canonical Asia/Kolkata YYYY-MM-DD business date key
  totalCallsDone: number | null;
  callsConnected: number | null;
  freshLeads: number;
  siteVisitsDone: number;
  meetingsDone: number;
  closuresDone: number;
  remarks: string;
  status: DailyWorkReportDbStatus;
  submittedAt?: Date | null;
  lastUpdatedAt: Date;
  metricsUpdatedAt?: Date | null;
  finalizedAt?: Date | null;
  submissionNotificationSentAt?: Date | null;
  revisionHistory: IDailyReportRevisionEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const revisionEntrySchema = new Schema<IDailyReportRevisionEntry>(
  {
    updatedAt: { type: Date, required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedByName: { type: String, required: true, trim: true },
    action: {
      type: String,
      enum: ['DRAFT_SAVED', 'SUBMITTED', 'UPDATED', 'METRICS_REFRESHED', 'FINALIZED'],
      required: true,
    },
    previousValues: { type: Schema.Types.Mixed, default: undefined },
    newValues: { type: Schema.Types.Mixed, default: undefined },
  },
  { _id: false },
);

const dailyWorkReportSchema = new Schema<IDailyWorkReport>(
  {
    employeeId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'employeeId is required'],
    },
    employeeCode: {
      type: String,
      required: true,
      trim: true,
    },
    employeeName: {
      type: String,
      required: true,
      trim: true,
    },
    employeeRole: {
      type: String,
      enum: ['ADMIN', 'MANAGER', 'TEAM_LEADER', 'SALES'],
      required: true,
    },
    reportingManagerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    reportingManagerName: {
      type: String,
      default: null,
      trim: true,
    },
    reportingTeamLeaderId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    reportingTeamLeaderName: {
      type: String,
      default: null,
      trim: true,
    },
    reportDate: {
      type: String,
      required: [true, 'reportDate (YYYY-MM-DD IST) is required'],
      match: [/^\d{4}-\d{2}-\d{2}$/, 'reportDate must be in YYYY-MM-DD format'],
      trim: true,
    },
    totalCallsDone: {
      type: Number,
      default: null,
      min: [0, 'Total calls done cannot be negative'],
      validate: {
        validator: (v: number | null | undefined) =>
          v === null || v === undefined || (Number.isInteger(v) && v >= 0),
        message: 'Total calls done must be a non-negative integer',
      },
    },
    callsConnected: {
      type: Number,
      default: null,
      min: [0, 'Calls connected cannot be negative'],
      validate: {
        validator: function (this: IDailyWorkReport, v: number | null | undefined) {
          if (v === null || v === undefined) return true;
          if (!Number.isInteger(v) || v < 0) return false;
          if (
            this.totalCallsDone !== null &&
            this.totalCallsDone !== undefined &&
            v > this.totalCallsDone
          ) {
            return false;
          }
          return true;
        },
        message: 'Calls connected must be a non-negative integer and cannot exceed total calls done',
      },
    },
    freshLeads: {
      type: Number,
      default: 0,
      min: 0,
    },
    siteVisitsDone: {
      type: Number,
      default: 0,
      min: 0,
    },
    meetingsDone: {
      type: Number,
      default: 0,
      min: 0,
    },
    closuresDone: {
      type: Number,
      default: 0,
      min: 0,
    },
    remarks: {
      type: String,
      default: '',
      trim: true,
      maxlength: [1000, 'Remarks cannot exceed 1000 characters'],
    },
    status: {
      type: String,
      enum: ['DRAFT', 'SUBMITTED'],
      required: true,
      default: 'DRAFT',
    },
    submittedAt: {
      type: Date,
      default: null,
    },
    lastUpdatedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    metricsUpdatedAt: {
      type: Date,
      default: null,
    },
    finalizedAt: {
      type: Date,
      default: null,
    },
    submissionNotificationSentAt: {
      type: Date,
      default: null,
    },
    revisionHistory: {
      type: [revisionEntrySchema],
      default: [],
    },
  },
  {
    timestamps: true,
    collection: 'daily_work_reports',
  },
);

// Strictly one report per employee per IST business date
dailyWorkReportSchema.index(
  { employeeId: 1, reportDate: 1 },
  { unique: true, name: 'unique_employee_report_date' },
);
dailyWorkReportSchema.index({ reportDate: 1, status: 1 });
dailyWorkReportSchema.index({ employeeId: 1, reportDate: -1 });
dailyWorkReportSchema.index({ employeeRole: 1, reportDate: -1 });
dailyWorkReportSchema.index({ reportingManagerId: 1, reportDate: -1 });
dailyWorkReportSchema.index({ reportingTeamLeaderId: 1, reportDate: -1 });
dailyWorkReportSchema.index({ status: 1, finalizedAt: 1, reportDate: 1 });

export const DailyWorkReport = model<IDailyWorkReport>(
  'DailyWorkReport',
  dailyWorkReportSchema,
);
