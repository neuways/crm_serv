import { Schema, model, Document, Types } from "mongoose";
import { normalizeMobile, normalizeEmail } from "../utils/normalization.js";
import type {
  AssignmentActorRole,
  AssignmentEventType,
  AssignmentMethodType,
  AssignmentSourceType,
} from "./lead-assignment-history.model.js";

export type PreferredContactMethod = "CALL" | "WHATSAPP" | "EMAIL";
export type EnquiryStatus = "ACTIVE" | "CLOSED";
export type WorkflowStage =
  | "FOLLOW_UP"
  | "MEETING_PLAN"
  | "SITE_VISIT_PLAN"
  | "DEAL_DONE";
export type FollowUpOutcome =
  | "CONNECTED"
  | "DETAILS_SHARED"
  | "NO_ANSWER"
  | "SWITCHED_OFF"
  | "CALL_BACK_REQUESTED"
  | "MEETING_SCHEDULED"
  | "SITE_VISIT_PLANNED"
  | "MEETING_DONE"
  | "SITE_VISIT_COMPLETED"
  | "NEGOTIATION"
  | "DEAL_DONE"
  | "NOT_INTERESTED"
  | "JUNK"
  | "DEAL_LOST"
  | "BOOKED_OUTER_SIDE"
  | "OTHER";

export interface INegotiationDetails {
  quotedPrice?: number;
  customerOfferedPrice?: number;
  finalNegotiatedAmount?: number;
  paymentTerms?: string;
  remarks?: string;
  updatedBy?: Types.ObjectId | null;
  updatedByName?: string;
  updatedAt?: Date;
}

export interface ICancellationHistoryItem {
  cancellationReason: string;
  cancelledAt: Date;
  cancelledBy?: Types.ObjectId | null;
  cancelledByName?: string;
  previousDate?: string;
  previousTime?: string;
}

export interface IMeetingPlan {
  meetingPlace?: string;
  meetingDate?: string;
  meetingTime?: string;
  projectDetails?: string;
  managerId?: Types.ObjectId | null;
  managerName?: string;
  remarks?: string;
  meetingResult?: string;
  isCompleted: boolean;
  completedAt?: Date;
  updatedAt?: Date;
  status?: "SCHEDULED" | "COMPLETED" | "CANCELLED";
  isCancelled?: boolean;
  cancellationReason?: string;
  cancelledAt?: Date;
  cancelledBy?: Types.ObjectId | null;
  cancelledByName?: string;
  previousDate?: string;
  previousTime?: string;
  cancellationHistory?: ICancellationHistoryItem[];
}

export interface ISiteVisitPlan {
  siteVisitAddress?: string;
  siteVisitDate?: string;
  siteVisitTime?: string;
  projectName?: string;
  managerId?: Types.ObjectId | null;
  managerName?: string;
  remarks?: string;
  visitOutcome?: string;
  isCompleted: boolean;
  completedAt?: Date;
  updatedAt?: Date;
  status?: "SCHEDULED" | "COMPLETED" | "CANCELLED";
  isCancelled?: boolean;
  cancellationReason?: string;
  cancelledAt?: Date;
  cancelledBy?: Types.ObjectId | null;
  cancelledByName?: string;
  previousDate?: string;
  previousTime?: string;
  cancellationHistory?: ICancellationHistoryItem[];
}

export interface IDealDone {
  project?: string;
  propertyType?: string;
  price?: number;
  size?: string;
  remarks?: string;
  isConfirmed: boolean;
  confirmedAt?: Date;
  dealCompletionDate?: string;
  dealCompletionTime?: string;
  submittedAt?: Date;
}

export type JourneyMilestoneKey =
  | "NO_ANSWER"
  | "CALL_BACK_REQUESTED"
  | "CONNECTED"
  | "DETAILS_SHARED"
  | "MEETING_SCHEDULED"
  | "MEETING_DONE"
  | "SITE_VISIT_PLANNED"
  | "SITE_VISIT_COMPLETED"
  | "NEGOTIATION"
  | "DEAL_DONE";

export interface IJourneyMilestoneRecord {
  key: JourneyMilestoneKey;
  label: string;
  percentage: number;
  completedAt: Date;
  completedBy?: Types.ObjectId | null;
  completedByName?: string;
}

export type BudgetStatus =
  | "VERIFIED_BUDGET"
  | "LOAN_PRE_APPROVED"
  | "STRETCH_BUDGET"
  | "UNCONFIRMED";
export type PurchaseTimeline =
  | "IMMEDIATE"
  | "WITHIN_30_DAYS"
  | "WITHIN_90_DAYS"
  | "ABOVE_90_DAYS";
export type DecisionMaker =
  | "SOLE_DECISION_MAKER"
  | "JOINT_DECISION_MAKER"
  | "INFLUENCER_ONLY";
export type RequirementClarity =
  | "SPECIFIC_UNIT_TYPE"
  | "GENERAL_REQUIREMENT"
  | "EXPLORATORY";
export type LeadPriority = "HOT" | "POSSIBLE";
export type ReadinessPercentage =
  | "10%"
  | "20%"
  | "50%"
  | "70%"
  | "80%"
  | "100%";

export interface ILeadQualification {
  budgetStatus?: BudgetStatus;
  timeline?: PurchaseTimeline;
  decisionMaker?: DecisionMaker;
  needClarity?: RequirementClarity;
  priority?: LeadPriority;
  readinessScore?: number;
  scoreLabel?: ReadinessPercentage;
  calculatedScore?: number;
  notes?: string;
  isQualified: boolean;
  qualifiedAt?: Date;
  qualifiedBy?: Types.ObjectId | null;
  qualifiedByName?: string;
}

export type ClosureType =
  | "REJECTED"
  | "DEAL_LOST"
  | "JUNK"
  | "BOOKED_OUTER_SIDE";

export const PREDEFINED_REJECTION_REASONS = [
  "Budget too high",
  "Property not suitable",
  "Location issue",
  "Payment/loan issue",
  "Chose another property/competitor",
  "Not interested",
  "Junk",
  "Booked in Outer Side",
  "Other",
] as const;

export type RejectionReason = (typeof PREDEFINED_REJECTION_REASONS)[number];

/**
 * REQ-36: Dedicated Predefined Reasons for Lead Rejection (Early-stage disqualification)
 */
export const REJECTED_REASONS = [
  "Not interested",
  "Location issue",
  "Budget mismatch",
  "Budget too high",
  "Property not suitable",
  "Invalid enquiry",
  "Other",
] as const;

export type RejectedReason = (typeof REJECTED_REASONS)[number];

/**
 * REQ-36: Dedicated Predefined Reasons for Deal Lost (Late-stage opportunity loss)
 */
export const DEAL_LOST_REASONS = [
  "Chose another property/competitor",
  "Chose another property / competitor",
  "Payment/loan issue",
  "Payment / loan issue",
  "Pricing issue",
  "Property preference changed",
  "Other",
] as const;

export type DealLostReason = (typeof DEAL_LOST_REASONS)[number];

export const JUNK_REASONS = [
  "Invalid number / unreachable",
  "Duplicate / spam enquiry",
  "No genuine buying intent",
  "Test / accidental enquiry",
  "Junk",
  "Other",
] as const;

export type JunkReason = (typeof JUNK_REASONS)[number];

export const BOOKED_OUTER_SIDE_REASONS = [
  "Booked with another builder / developer",
  "Booked through external broker / channel",
  "Competitor pricing or inventory preference",
  "Location / possession timeline matched elsewhere",
  "Booked in Outer Side",
  "Other",
] as const;

export type BookedOuterSideReason = (typeof BOOKED_OUTER_SIDE_REASONS)[number];

/**
 * Combined list of all permitted closure reasons for Mongoose validation & backward compatibility
 */
export const ALL_CLOSURE_REASONS = Array.from(
  new Set([
    ...PREDEFINED_REJECTION_REASONS,
    ...REJECTED_REASONS,
    ...DEAL_LOST_REASONS,
    ...JUNK_REASONS,
    ...BOOKED_OUTER_SIDE_REASONS,
  ]),
) as string[];

export const DATA_CALLING_LEAD_SOURCE = "DATA_CALLING" as const;
export const SERPAPI_LEAD_SOURCE = "SerpApi" as const;
export const DEFAULT_LEAD_SOURCE = "Website Enquiry" as const;

export const LEAD_SOURCE_OPTIONS = [
  { value: "Website Enquiry", label: "Website Enquiry" },
  { value: "Phone Call", label: "Phone Call / Inbound" },
  { value: "Walk-in", label: "Walk-in Customer" },
  { value: "Referral", label: "Client Referral" },
  { value: "Channel Partner", label: "Channel Partner / Broker" },
  { value: "Digital Campaign", label: "Digital Ad Campaign" },
  { value: "Social Media", label: "Social Media" },
  { value: DATA_CALLING_LEAD_SOURCE, label: "Data Calling" },
  { value: SERPAPI_LEAD_SOURCE, label: "SerpApi" },
] as const;

export const KNOWN_LEAD_SOURCE_VALUES = [
  "Website Enquiry",
  "Phone Call",
  "Walk-in",
  "Referral",
  "Channel Partner",
  "Digital Campaign",
  "Social Media",
  DATA_CALLING_LEAD_SOURCE,
  SERPAPI_LEAD_SOURCE,
] as const;

export type KnownLeadSource = (typeof KNOWN_LEAD_SOURCE_VALUES)[number];
export type LeadSource = KnownLeadSource | (string & {});

export const LEAD_SOURCE_LABELS: Record<KnownLeadSource, string> = {
  "Website Enquiry": "Website Enquiry",
  "Phone Call": "Phone Call / Inbound",
  "Walk-in": "Walk-in Customer",
  Referral: "Client Referral",
  "Channel Partner": "Channel Partner / Broker",
  "Digital Campaign": "Digital Ad Campaign",
  "Social Media": "Social Media",
  DATA_CALLING: "Data Calling",
  SerpApi: "SerpApi",
};

/**
 * Normalizes incoming lead source values while preserving backward compatibility
 * for existing CRM sources, bulk import sources, and legacy strings.
 */
export function normalizeLeadSource(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^data[\s_-]*calling$/i.test(trimmed)) {
    return DATA_CALLING_LEAD_SOURCE;
  }
  return trimmed;
}

/**
 * Formats stored lead source values into human-readable display labels.
 */
export function formatLeadSourceLabel(source?: string | null): string {
  if (typeof source !== "string") return "";
  const trimmed = source.trim();
  if (!trimmed) return "";
  if (trimmed === DATA_CALLING_LEAD_SOURCE) {
    return LEAD_SOURCE_LABELS.DATA_CALLING;
  }
  return LEAD_SOURCE_LABELS[trimmed as KnownLeadSource] || trimmed;
}

export interface IRejectionDetails {
  closureType?: ClosureType;
  reason: string;
  remarks?: string;
  rejectedBy?: Types.ObjectId | null;
  rejectedByName?: string;
  rejectedAt: Date;
  previousStage: WorkflowStage;
}

export type LeadOrigin = "MANUAL" | "AUTOMATION";

export interface IAutomationMetadata {
  provider: string;
  searchEngine: "Google Maps" | "Google Search" | string;
  externalRecordId?: string;
  automationProspectId?: string;
  automationRunId?: string;
  businessName?: string;
  businessLocality?: string;
  requestedLocation?: string;
  googlePlaceId?: string;
  importedAt?: Date;
  prospectType?: string;
  email?: string;
  leadType?: string;
  sourceSubtype?: string;
  propertyType?: string;
  requirementType?: string;
  originalSourceUrl?: string;
  sourceDomain?: string;
  evidenceExcerpt?: string;
  publishedDate?: string;
  verificationStatus?: string;
  placeId?: string;
  dataId?: string;
  cid?: string;
  businessCategory?: string;
  businessAddress?: string;
  city?: string;
  state?: string;
  website?: string;
  googleMapsUrl?: string;
  rating?: number;
  reviewCount?: number;
  searchKeyword?: string;
  searchLocation?: string;
  originalPhone?: string;
  fetchedAt?: Date;
  runId?: string;
  prospectId?: string;
}

export interface IEnquiry extends Document {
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
  description?: string;
  remark?: string;
  source?: string;
  preferredContactMethod?: PreferredContactMethod;
  preferredContactTiming?: string;
  isDoNotContact?: boolean;
  status: EnquiryStatus;
  isActive: boolean;
  assignedTo?: Types.ObjectId | null;
  isAssignmentLocked?: boolean;
  assignedBy?: Types.ObjectId | null;
  assignedByName?: string;
  assignedByRole?: AssignmentActorRole;
  assignmentSource?: AssignmentSourceType;
  assignmentType?: AssignmentEventType;
  assignmentMethod?: AssignmentMethodType;
  assignedAt?: Date | null;
  teamLeaderId?: Types.ObjectId | null;
  currentStage: WorkflowStage;
  meetingPlan?: IMeetingPlan;
  siteVisitPlan?: ISiteVisitPlan;
  dealDone?: IDealDone;
  negotiation?: INegotiationDetails;
  qualification?: ILeadQualification;
  journeyProgress?: number;
  journeyProgressStage?: string;
  journeyProgressUpdatedAt?: Date;
  journeyMilestones?: IJourneyMilestoneRecord[];
  rejection?: IRejectionDetails;
  previousEnquiryId?: Types.ObjectId | null;
  isReEnquiry?: boolean;
  reopenedFromDuplicateId?: Types.ObjectId | null;
  importId?: string;
  importRowNumber?: number;
  unassignedReason?: string | null;
  managerId?: Types.ObjectId | null;
  createdById?: Types.ObjectId | null;
  createdByName?: string;
  lastFollowUpOutcome?: FollowUpOutcome;
  lastFollowUpAt?: Date;
  nextFollowUpDate?: Date;
  nextFollowUpTime?: string;
  nextFollowUpAt?: Date;
  leadOrigin?: LeadOrigin;
  automationMetadata?: IAutomationMetadata;
  createdAt: Date;
  updatedAt: Date;
}

const rejectionDetailsSchema = new Schema<IRejectionDetails>(
  {
    closureType: {
      type: String,
      trim: true,
      enum: {
        values: ["REJECTED", "DEAL_LOST", "JUNK", "BOOKED_OUTER_SIDE"],
        message: "{VALUE} is not a valid closure type",
      },
      required: false,
    },
    reason: {
      type: String,
      trim: true,
      enum: {
        values: ALL_CLOSURE_REASONS,
        message: "{VALUE} is not a valid closure reason",
      },
    },
    remarks: {
      type: String,
      trim: true,
    },
    rejectedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
    rejectedByName: {
      type: String,
      trim: true,
    },
    rejectedAt: {
      type: Date,
    },
    previousStage: {
      type: String,
      enum: ["FOLLOW_UP", "MEETING_PLAN", "SITE_VISIT_PLAN", "DEAL_DONE"],
    },
  },
  { _id: false },
);

const enquirySchema = new Schema<IEnquiry>(
  {
    name: {
      type: String,
      required: [true, "Enquiry name is required"],
      trim: true,
    },
    mobile: {
      type: String,
      required: [true, "Enquiry mobile number is required"],
      trim: true,
    },
    normalizedMobile: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      trim: true,
    },
    normalizedEmail: {
      type: String,
      lowercase: true,
      trim: true,
    },
    projectName: {
      type: String,
      trim: true,
    },
    preferredLocation: {
      type: String,
      trim: true,
      maxlength: [200, "Preferred location cannot exceed 200 characters"],
    },
    requirement: {
      type: String,
      trim: true,
    },
    budgetMin: {
      type: Number,
      min: [0, "Budget minimum cannot be negative"],
    },
    budgetMax: {
      type: Number,
      min: [0, "Budget maximum cannot be negative"],
    },
    description: {
      type: String,
      trim: true,
    },
    remark: {
      type: String,
      trim: true,
      maxlength: [2000, "Remark cannot exceed 2000 characters"],
    },
    source: {
      type: String,
      trim: true,
    },
    preferredContactMethod: {
      type: String,
      enum: {
        values: ["CALL", "WHATSAPP", "EMAIL"],
        message:
          "{VALUE} is not a valid contact method. Allowed: CALL, WHATSAPP, EMAIL",
      },
    },
    preferredContactTiming: {
      type: String,
      trim: true,
    },
    isDoNotContact: {
      type: Boolean,
      default: false,
      index: true,
    },
    status: {
      type: String,
      enum: {
        values: ["ACTIVE", "CLOSED"],
        message: "{VALUE} is not a valid enquiry status",
      },
      default: "ACTIVE",
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    assignedTo: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    isAssignmentLocked: {
      type: Boolean,
      default: false,
    },
    assignedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    assignedByName: {
      type: String,
      trim: true,
    },
    assignedByRole: {
      type: String,
      enum: [
        "ADMIN",
        "MANAGER",
        "TEAM_LEADER",
        "SALES",
        "MARKETING_MANAGER",
        "SYSTEM",
        "UNKNOWN",
      ],
    },
    assignmentSource: {
      type: String,
      enum: [
        "ADMIN",
        "MANAGER",
        "TEAM_LEADER",
        "SELF",
        "OTHER_USER",
        "AUTOMATIC",
        "UNKNOWN_LEGACY",
      ],
    },
    assignmentType: {
      type: String,
      enum: [
        "INITIAL_ASSIGNMENT",
        "SELF_ASSIGNMENT",
        "MANUAL_ASSIGNMENT",
        "ROUND_ROBIN",
        "AUTO_ASSIGNMENT",
        "BULK_ASSIGNMENT",
        "REASSIGNMENT",
        "TRANSFER",
        "UNASSIGNMENT",
      ],
    },
    assignmentMethod: {
      type: String,
      enum: [
        "MANUAL",
        "ROUND_ROBIN",
        "BULK_UPLOAD",
        "BULK_ASSIGN",
        "AUTO",
        "RE_ENQUIRY",
        "TRANSFER",
        "SYSTEM",
        "LEGACY",
      ],
    },
    assignedAt: {
      type: Date,
      default: null,
    },
    teamLeaderId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    currentStage: {
      type: String,
      enum: {
        values: ["FOLLOW_UP", "MEETING_PLAN", "SITE_VISIT_PLAN", "DEAL_DONE"],
        message: "{VALUE} is not a valid workflow stage",
      },
      default: "FOLLOW_UP",
    },
    meetingPlan: {
      meetingPlace: { type: String, trim: true },
      meetingDate: { type: String, trim: true },
      meetingTime: { type: String, trim: true },
      projectDetails: { type: String, trim: true },
      managerId: { type: Schema.Types.ObjectId, ref: "User", default: null },
      managerName: { type: String, trim: true },
      remarks: { type: String, trim: true },
      meetingResult: { type: String, trim: true },
      isCompleted: { type: Boolean, default: false },
      completedAt: { type: Date },
      updatedAt: { type: Date },
      status: {
        type: String,
        enum: ["SCHEDULED", "COMPLETED", "CANCELLED"],
      },
      isCancelled: { type: Boolean, default: false },
      cancellationReason: { type: String, trim: true },
      cancelledAt: { type: Date },
      cancelledBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      cancelledByName: { type: String, trim: true },
      previousDate: { type: String, trim: true },
      previousTime: { type: String, trim: true },
      cancellationHistory: [
        {
          cancellationReason: { type: String, trim: true },
          cancelledAt: { type: Date, default: Date.now },
          cancelledBy: {
            type: Schema.Types.ObjectId,
            ref: "User",
            default: null,
          },
          cancelledByName: { type: String, trim: true },
          previousDate: { type: String, trim: true },
          previousTime: { type: String, trim: true },
        },
      ],
    },
    siteVisitPlan: {
      siteVisitAddress: { type: String, trim: true },
      siteVisitDate: { type: String, trim: true },
      siteVisitTime: { type: String, trim: true },
      projectName: { type: String, trim: true },
      managerId: { type: Schema.Types.ObjectId, ref: "User", default: null },
      managerName: { type: String, trim: true },
      remarks: { type: String, trim: true },
      visitOutcome: { type: String, trim: true },
      isCompleted: { type: Boolean, default: false },
      completedAt: { type: Date },
      updatedAt: { type: Date },
      status: {
        type: String,
        enum: ["SCHEDULED", "COMPLETED", "CANCELLED"],
      },
      isCancelled: { type: Boolean, default: false },
      cancellationReason: { type: String, trim: true },
      cancelledAt: { type: Date },
      cancelledBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      cancelledByName: { type: String, trim: true },
      previousDate: { type: String, trim: true },
      previousTime: { type: String, trim: true },
      cancellationHistory: [
        {
          cancellationReason: { type: String, trim: true },
          cancelledAt: { type: Date, default: Date.now },
          cancelledBy: {
            type: Schema.Types.ObjectId,
            ref: "User",
            default: null,
          },
          cancelledByName: { type: String, trim: true },
          previousDate: { type: String, trim: true },
          previousTime: { type: String, trim: true },
        },
      ],
    },
    dealDone: {
      project: { type: String, trim: true },
      propertyType: { type: String, trim: true },
      price: { type: Number, min: 0 },
      size: { type: String, trim: true },
      remarks: { type: String, trim: true },
      isConfirmed: { type: Boolean, default: false },
      confirmedAt: { type: Date },
      dealCompletionDate: { type: String, trim: true },
      dealCompletionTime: { type: String, trim: true },
      submittedAt: { type: Date },
    },
    negotiation: {
      quotedPrice: { type: Number, min: 0 },
      customerOfferedPrice: { type: Number, min: 0 },
      finalNegotiatedAmount: { type: Number, min: 0 },
      paymentTerms: { type: String, trim: true },
      remarks: { type: String, trim: true },
      updatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      updatedByName: { type: String, trim: true },
      updatedAt: { type: Date },
    },
    journeyProgress: {
      type: Number,
      min: 0,
      max: 100,
    },
    journeyProgressStage: {
      type: String,
      trim: true,
    },
    journeyProgressUpdatedAt: {
      type: Date,
    },
    journeyMilestones: {
      type: [
        {
          _id: false,
          key: {
            type: String,
            enum: [
              "NO_ANSWER",
              "CALL_BACK_REQUESTED",
              "CONNECTED",
              "DETAILS_SHARED",
              "MEETING_SCHEDULED",
              "MEETING_DONE",
              "SITE_VISIT_PLANNED",
              "SITE_VISIT_COMPLETED",
              "NEGOTIATION",
              "DEAL_DONE",
            ],
            required: true,
          },
          label: { type: String, required: true, trim: true },
          percentage: { type: Number, required: true, min: 0, max: 100 },
          completedAt: { type: Date, required: true },
          completedBy: {
            type: Schema.Types.ObjectId,
            ref: "User",
            default: null,
          },
          completedByName: { type: String, trim: true },
        },
      ],
      default: [],
    },
    qualification: {
      budgetStatus: {
        type: String,
        enum: {
          values: [
            "VERIFIED_BUDGET",
            "LOAN_PRE_APPROVED",
            "STRETCH_BUDGET",
            "UNCONFIRMED",
          ],
          message: "{VALUE} is not a valid budget status",
        },
      },
      timeline: {
        type: String,
        enum: {
          values: [
            "IMMEDIATE",
            "WITHIN_30_DAYS",
            "WITHIN_90_DAYS",
            "ABOVE_90_DAYS",
          ],
          message: "{VALUE} is not a valid timeline",
        },
      },
      decisionMaker: {
        type: String,
        enum: {
          values: [
            "SOLE_DECISION_MAKER",
            "JOINT_DECISION_MAKER",
            "INFLUENCER_ONLY",
          ],
          message: "{VALUE} is not a valid decision maker role",
        },
      },
      needClarity: {
        type: String,
        enum: {
          values: ["SPECIFIC_UNIT_TYPE", "GENERAL_REQUIREMENT", "EXPLORATORY"],
          message: "{VALUE} is not a valid need clarity value",
        },
      },
      priority: {
        type: String,
        enum: {
          values: ["HOT", "POSSIBLE"],
          message: "{VALUE} is not a valid lead priority",
        },
      },
      readinessScore: {
        type: Number,
      },
      scoreLabel: {
        type: String,
        enum: {
          values: ["10%", "20%", "50%", "70%", "80%", "100%"],
          message: "{VALUE} is not a valid score label",
        },
      },
      calculatedScore: {
        type: Number,
        min: 0,
        max: 100,
      },
      notes: { type: String, trim: true },
      isQualified: { type: Boolean, default: false },
      qualifiedAt: { type: Date },
      qualifiedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      qualifiedByName: { type: String, trim: true },
    },
    rejection: {
      type: rejectionDetailsSchema,
      default: undefined,
    },
    previousEnquiryId: {
      type: Schema.Types.ObjectId,
      ref: "Enquiry",
      default: null,
      index: true,
    },
    isReEnquiry: {
      type: Boolean,
      default: false,
    },
    reopenedFromDuplicateId: {
      type: Schema.Types.ObjectId,
      ref: "EnquiryActivity",
      default: null,
    },
    importId: {
      type: String,
      trim: true,
      index: true,
      sparse: true,
    },
    importRowNumber: {
      type: Number,
    },
    unassignedReason: {
      type: String,
      trim: true,
      default: null,
    },
    managerId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    createdById: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    createdByName: {
      type: String,
      trim: true,
    },
    lastFollowUpOutcome: {
      type: String,
      enum: [
        "CONNECTED",
        "DETAILS_SHARED",
        "NO_ANSWER",
        "SWITCHED_OFF",
        "CALL_BACK_REQUESTED",
        "MEETING_SCHEDULED",
        "SITE_VISIT_PLANNED",
        "MEETING_DONE",
        "SITE_VISIT_COMPLETED",
        "NEGOTIATION",
        "DEAL_DONE",
        "NOT_INTERESTED",
        "JUNK",
        "DEAL_LOST",
        "BOOKED_OUTER_SIDE",
        "OTHER",
      ],
    },
    lastFollowUpAt: {
      type: Date,
    },
    nextFollowUpDate: {
      type: Date,
    },
    nextFollowUpTime: {
      type: String,
      trim: true,
    },
    nextFollowUpAt: {
      type: Date,
    },
    leadOrigin: {
      type: String,
      enum: ["MANUAL", "AUTOMATION"],
      required: false,
      default: undefined,
      index: true,
    },
    automationMetadata: {
      type: new Schema<IAutomationMetadata>(
        {
          provider: { type: String, trim: true },
          searchEngine: { type: String, trim: true },
          externalRecordId: { type: String, trim: true },
          automationProspectId: { type: String, trim: true },
          automationRunId: { type: String, trim: true },
          businessName: { type: String, trim: true },
          businessLocality: { type: String, trim: true },
          requestedLocation: { type: String, trim: true },
          googlePlaceId: { type: String, trim: true },
          importedAt: { type: Date },
          prospectType: { type: String, trim: true },
          email: { type: String, trim: true },
          leadType: { type: String, trim: true },
          sourceSubtype: { type: String, trim: true },
          propertyType: { type: String, trim: true },
          requirementType: { type: String, trim: true },
          originalSourceUrl: { type: String, trim: true },
          sourceDomain: { type: String, trim: true },
          evidenceExcerpt: { type: String, trim: true },
          publishedDate: { type: String, trim: true },
          verificationStatus: { type: String, trim: true },
          placeId: { type: String, trim: true },
          dataId: { type: String, trim: true },
          cid: { type: String, trim: true },
          businessCategory: { type: String, trim: true },
          businessAddress: { type: String, trim: true },
          city: { type: String, trim: true },
          state: { type: String, trim: true },
          website: { type: String, trim: true },
          googleMapsUrl: { type: String, trim: true },
          rating: { type: Number },
          reviewCount: { type: Number },
          searchKeyword: { type: String, trim: true },
          searchLocation: { type: String, trim: true },
          originalPhone: { type: String, trim: true },
          fetchedAt: { type: Date },
          runId: { type: String, trim: true },
          prospectId: { type: String, trim: true },
        },
        { _id: false },
      ),
      required: false,
      default: undefined,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: function (doc, ret: Record<string, any>) {
        if (ret.rejection && !ret.rejection.reason) {
          delete ret.rejection;
        }
        return ret;
      },
    },
    toObject: {
      transform: function (doc, ret: Record<string, any>) {
        if (ret.rejection && !ret.rejection.reason) {
          delete ret.rejection;
        }
        return ret;
      },
    },
  },
);

// ---------------------------------------------------------------------------------
// Document Pre-Validation Hook: Normalization & Lifecycle Synchronization
// ---------------------------------------------------------------------------------
enquirySchema.pre("validate", function (next) {
  // Mobile normalization
  if (this.mobile) {
    try {
      this.normalizedMobile = normalizeMobile(this.mobile);
    } catch (err) {
      return next(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // Email normalization
  if (this.email) {
    this.normalizedEmail = normalizeEmail(this.email);
  } else {
    this.normalizedEmail = undefined;
  }

  // Prevent contradictory document state
  if (
    this.status === "CLOSED" &&
    this.isActive === true &&
    this.isModified("isActive") &&
    !this.isModified("status")
  ) {
    return next(
      new Error(
        "Contradictory state: status is CLOSED but isActive is set to true",
      ),
    );
  }
  if (
    this.status === "ACTIVE" &&
    this.isActive === false &&
    this.isModified("isActive") &&
    !this.isModified("status")
  ) {
    return next(
      new Error(
        "Contradictory state: status is ACTIVE but isActive is set to false",
      ),
    );
  }

  // Synchronize isActive flag with enquiry status
  if (this.status === "CLOSED") {
    this.isActive = false;
  } else if (this.status === "ACTIVE") {
    this.isActive = true;
    this.rejection = undefined;
  }

  // Lifecycle invariant: unrejected leads must never hold empty or incomplete rejection metadata
  if (!this.rejection?.reason) {
    this.rejection = undefined;
  }

  next();
});

// ---------------------------------------------------------------------------------
// Query Middleware: Enforce Lifecycle Invariant on Query Updates (updateOne, findOneAndUpdate)
// ---------------------------------------------------------------------------------
enquirySchema.pre(
  ["updateOne", "findOneAndUpdate", "updateMany"],
  function (next) {
    const update = this.getUpdate() as Record<string, any> | null;
    if (!update) return next();

    const hasSet = Boolean(update.$set);
    const status = update.$set?.status ?? update.status;
    const isActive = update.$set?.isActive ?? update.isActive;

    // Prevent contradictory updates
    if (status === "CLOSED" && isActive === true) {
      return next(
        new Error(
          "Contradictory update rejected: status cannot be CLOSED while isActive is true",
        ),
      );
    }
    if (status === "ACTIVE" && isActive === false) {
      return next(
        new Error(
          "Contradictory update rejected: status cannot be ACTIVE while isActive is false",
        ),
      );
    }

    // Synchronize isActive when status is updated
    if (status === "CLOSED") {
      if (hasSet) {
        update.$set.isActive = false;
      } else {
        update.isActive = false;
      }
    } else if (status === "ACTIVE") {
      if (hasSet) {
        update.$set.isActive = true;
      } else {
        update.isActive = true;
      }
    }

    // Synchronize status when isActive is updated without explicit status
    if (status === undefined && isActive !== undefined) {
      if (isActive === false) {
        if (hasSet) {
          update.$set.status = "CLOSED";
        } else {
          update.status = "CLOSED";
        }
      } else if (isActive === true) {
        if (hasSet) {
          update.$set.status = "ACTIVE";
        } else {
          update.status = "ACTIVE";
        }
      }
    }

    // Normalize mobile if modified in query update
    const mobile = update.$set?.mobile ?? update.mobile;
    if (mobile) {
      try {
        const normalized = normalizeMobile(mobile);
        if (hasSet) {
          update.$set.normalizedMobile = normalized;
        } else {
          update.normalizedMobile = normalized;
        }
      } catch (err) {
        return next(err instanceof Error ? err : new Error(String(err)));
      }
    }

    // Normalize email if modified in query update
    if (hasSet && "email" in update.$set) {
      update.$set.normalizedEmail = normalizeEmail(update.$set.email);
    } else if ("email" in update) {
      update.normalizedEmail = normalizeEmail(update.email);
    }

    next();
  },
);

// ---------------------------------------------------------------------------------
// Database Indexes
// ---------------------------------------------------------------------------------

// 1. Unique partial index on normalizedMobile for active enquiries
enquirySchema.index(
  { normalizedMobile: 1 },
  {
    unique: true,
    partialFilterExpression: { isActive: true },
    name: "unique_active_normalized_mobile",
  },
);

// 2. Unique partial index on normalizedEmail for active enquiries where email is a string
enquirySchema.index(
  { normalizedEmail: 1 },
  {
    unique: true,
    partialFilterExpression: {
      isActive: true,
      normalizedEmail: { $type: "string" },
    },
    name: "unique_active_normalized_email",
  },
);

// 3. Query support indexes
enquirySchema.index({ assignedTo: 1, status: 1 });
enquirySchema.index({ assignedTo: 1, status: 1, nextFollowUpAt: 1 });
enquirySchema.index({ assignedTo: 1, status: 1, createdAt: -1 });
enquirySchema.index({ assignedTo: 1, lastFollowUpOutcome: 1, status: 1 });
enquirySchema.index({ "rejection.closureType": 1, status: 1 });
enquirySchema.index({ assignedTo: 1, managerId: 1, status: 1 });
enquirySchema.index({ assignedTo: 1, assignmentSource: 1, assignedBy: 1, status: 1 });
enquirySchema.index({ assignedTo: 1, status: 1, lastFollowUpOutcome: 1, currentStage: 1 });
enquirySchema.index({ assignedTo: 1, "dealDone.isConfirmed": 1, "dealDone.confirmedAt": -1 });
enquirySchema.index({ teamLeaderId: 1, status: 1 });
enquirySchema.index({ status: 1, currentStage: 1, createdAt: -1 });
enquirySchema.index({
  "dealDone.isConfirmed": 1,
  status: 1,
  "dealDone.confirmedAt": -1,
});
enquirySchema.index({ unassignedReason: 1 });
enquirySchema.index({ createdById: 1, createdAt: -1 });
enquirySchema.index({ createdById: 1, source: 1, createdAt: -1 });
enquirySchema.index({ createdAt: -1 });
enquirySchema.index({ updatedAt: -1 });
enquirySchema.index({ importId: 1, importRowNumber: 1 }, { sparse: true });
enquirySchema.index(
  { reopenedFromDuplicateId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      reopenedFromDuplicateId: { $type: "objectId" },
    },
    name: "unique_reopened_duplicate_record",
  },
);

export const Enquiry = model<IEnquiry>("Enquiry", enquirySchema, "enquiries");
