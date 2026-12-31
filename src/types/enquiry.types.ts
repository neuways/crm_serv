import {
  IEnquiry,
  PreferredContactMethod,
  BudgetStatus,
  PurchaseTimeline,
  DecisionMaker,
  RequirementClarity,
  LeadPriority,
  ReadinessPercentage,
  ILeadQualification,
  RejectionReason,
  IRejectionDetails,
  PREDEFINED_REJECTION_REASONS,
  ClosureType,
  REJECTED_REASONS,
  RejectedReason,
  DEAL_LOST_REASONS,
  DealLostReason,
  ALL_CLOSURE_REASONS,
  IMeetingPlan,
  ISiteVisitPlan,
  INegotiationDetails,
  IDealDone,
  ICancellationHistoryItem,
  FollowUpOutcome,
  JUNK_REASONS,
  BOOKED_OUTER_SIDE_REASONS,
  JourneyMilestoneKey,
  IJourneyMilestoneRecord,
  DATA_CALLING_LEAD_SOURCE,
  SERPAPI_LEAD_SOURCE,
  DEFAULT_LEAD_SOURCE,
  LEAD_SOURCE_OPTIONS,
  KNOWN_LEAD_SOURCE_VALUES,
  KnownLeadSource,
  LeadSource,
  LEAD_SOURCE_LABELS,
  LeadOrigin,
  IAutomationMetadata,
  normalizeLeadSource,
  formatLeadSourceLabel,
} from "../models/enquiry.model.js";
import type {
  FollowUpBucket,
  DashboardDatePeriod,
} from "../utils/followUpSchedule.js";

export type { DashboardDatePeriod };

export {
  ClosureType,
  REJECTED_REASONS,
  RejectedReason,
  DEAL_LOST_REASONS,
  DealLostReason,
  JUNK_REASONS,
  BOOKED_OUTER_SIDE_REASONS,
  ALL_CLOSURE_REASONS,
  IMeetingPlan,
  ISiteVisitPlan,
  INegotiationDetails,
  IDealDone,
  ICancellationHistoryItem,
  FollowUpOutcome,
  JourneyMilestoneKey,
  IJourneyMilestoneRecord,
  DATA_CALLING_LEAD_SOURCE,
  SERPAPI_LEAD_SOURCE,
  DEFAULT_LEAD_SOURCE,
  LEAD_SOURCE_OPTIONS,
  KNOWN_LEAD_SOURCE_VALUES,
  KnownLeadSource,
  LeadSource,
  LEAD_SOURCE_LABELS,
  LeadOrigin,
  IAutomationMetadata,
  normalizeLeadSource,
  formatLeadSourceLabel,
};
import { IEnquiryActivity } from "../models/enquiry-activity.model.js";
import { TaskStatus } from "../models/follow-up-task.model.js";
import { QualificationCriteriaInput } from "../utils/qualification-scoring.js";

export interface CreateEnquiryInput {
  name: string;
  mobile: string;
  email?: string;
  projectName?: string;
  preferredLocation?: string;
  requirement?: string;
  budgetMin?: number;
  budgetMax?: number;
  description?: string;
  remark?: string;
  source?: LeadSource;
  preferredContactMethod?: PreferredContactMethod;
  preferredContactTiming?: string;
  assignedToId?: string | null;
  assignmentMethod?: "ROUND_ROBIN" | "MANUAL";
  allowReEnquiry?: boolean;
  confirmAddToDuplicateData?: boolean;
  previousEnquiryId?: string;
  isBulkUpload?: boolean;
}

export interface LeadHierarchyNode {
  id: string;
  name: string;
  role: string;
}

export interface LeadReportingHierarchy {
  assignedUserRole?: string | null;
  salesAgent: LeadHierarchyNode | null;
  teamLeader: LeadHierarchyNode | null;
  manager: LeadHierarchyNode | null;
}

export interface PreviousEnquirySummary {
  id: string;
  customerName: string;
  mobile: string;
  email?: string;
  previousProject?: string;
  previousAssignedAgent?: string;
  previousTeamLeader?: string;
  previousManager?: string;
  previousReportingHierarchy?: LeadReportingHierarchy;
  previousStatus: "Deal Done" | "Rejected";
  previousBudget?: string;
  previousEnquiryDate?: Date | string;
  previousRemarks?: string;
}

export type DuplicateResponseCode =
  | "ACTIVE_LEAD_EXISTS"
  | "INACTIVE_LEAD_FOUND"
  | "PENDING_DUPLICATE_EXISTS"
  | "PREVIOUS_DEAL_COMPLETED"
  | "DNC_RESTRICTED"
  | "IDENTITY_CONFLICT"
  | "DUPLICATE_ADDED"
  | "DUPLICATE_REOPENED"
  | "ALREADY_REOPENED";

export interface DuplicateLeadSummary {
  id?: string;
  leadReferenceId?: string;
  customerName: string;
  maskedMobile: string;
  createdByName?: string;
  assignedAgentName: string;
  reportingTeamLeader?: string;
  reportingManager?: string;
  leadStatus: "ACTIVE" | "CLOSED";
  currentStage?: string;
  currentStageLabel?: string;
  interestedProject?: string;
  leadCreationDate?: Date | string;
  lastFollowUpDate?: Date | string;
  lastFollowUpOutcome?: string;
  lastFollowUpOutcomeLabel?: string;
  lastFollowUpRemark?: string;
  nextFollowUpDate?: Date | string;
  nextFollowUpTime?: string;
  closureDate?: Date | string;
  closureReason?: string;
  dealCompletionDate?: Date | string;
  previousBudget?: string;
  matchType: "MOBILE" | "EMAIL" | "BOTH";
  matchTypeLabel: string;
  isDealDone: boolean;
  isDoNotContact: boolean;
  isRestrictedCrossTeam: boolean;
  canViewLead: boolean;
  canViewExistingLead?: boolean;
  authorizedDestination?: string;
}

export interface PendingDuplicateSummary {
  duplicateId: string;
  previousEnquiryId: string;
  previousCustomerName: string;
  maskedMobile: string;
  existingDuplicateStatus: string;
  firstDetectionDate: Date | string;
  previousLeadStatus: "ACTIVE" | "CLOSED";
  previousAssignedAgent?: string;
  isDoNotContact?: boolean;
  attemptCount?: number;
  canViewDuplicateRecord: boolean;
  authorizedDestination?: string;
}

export type DuplicateListingCategory =
  | "PENDING"
  | "REOPENED"
  | "DNC"
  | "ACTIVE_CONFLICT"
  | "ALL";

export interface DuplicateHistoricalAttempt {
  attemptedAt: Date | string;
  attemptedByName: string;
  attemptedName?: string;
  attemptedMobile?: string;
  attemptedEmail?: string;
  attemptedProjectName?: string;
  attemptedSource?: string;
}

export interface DuplicateRecordItem {
  id: string;
  createdAt: Date | string;
  firstDetectedAt?: Date | string;
  latestAttemptAt?: Date | string;
  attemptCount?: number;
  historicalAttempts?: DuplicateHistoricalAttempt[];
  matchReason: "MOBILE" | "EMAIL" | "BOTH";
  performedByName: string;
  performedById?: string | null;
  canViewDuplicateRecord?: boolean;
  category?: "PENDING" | "REOPENED" | "DNC" | "ACTIVE_CONFLICT";
  isDoNotContact?: boolean;
  hasActiveLeadConflict?: boolean;
  activeLeadConflict?: {
    exists: true;
    customerName?: string;
    maskedMobile?: string;
    assignedAgentName?: string;
    currentStage?: string;
    matchType?: string;
    authorizedDestination?: string;
  };
  reviewStatus?:
    | "PENDING_REVIEW"
    | "REVIEWED"
    | "REOPENED"
    | "DISMISSED"
    | "ACTIVE_LEAD_EXISTS"
    | "DNC_RESTRICTED"
    | "DEAL_DONE"
    | "REJECTED";
  reopenedEnquiryId?: string;
  reopenedAt?: Date | string;
  reopenedByName?: string;
  duplicateReference?: string;
  importId?: string;
  importRowNumber?: number;
  attemptedLead: {
    name: string;
    mobile: string;
    email?: string;
    projectName?: string;
    source?: string;
  };
  previousEnquiry: {
    id: string;
    name: string;
    mobile: string;
    email?: string;
    projectName?: string;
    status: "ACTIVE" | "CLOSED";
    currentStage?: string;
    isDealDone: boolean;
    isRejected: boolean;
    isDoNotContact?: boolean;
    rejectionReason?: string;
    assignedTo?: {
      id: string;
      name: string;
      role: string;
      managerName?: string | null;
      managerRole?: string | null;
      teamLeaderId?: string | null;
      teamLeaderName?: string | null;
      reportingManagerId?: string | null;
      reportingManagerName?: string | null;
    } | null;
    reportingHierarchy?: LeadReportingHierarchy;
    createdAt: Date | string;
    remarks?: string;
  };
}

export interface GetDuplicateRecordsResult {
  duplicateRecords: DuplicateRecordItem[];
  totalCount: number;
  counts?: {
    pending: number;
    reopened: number;
    dnc: number;
    activeConflict: number;
    total: number;
  };
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export type DuplicateType =
  | "MOBILE_MATCH"
  | "EMAIL_MATCH"
  | "BOTH_FIELDS_MATCH"
  | "CROSS_FIELD_MATCH"
  | "CONCURRENT_COLLISION";

export interface DuplicateMatches {
  mobileMatch?: IEnquiry | MatchedEnquirySummary;
  emailMatch?: IEnquiry | MatchedEnquirySummary;
}

export interface MatchedEnquirySummary {
  id: string;
  name: string;
  status: "ACTIVE" | "CLOSED";
  assignedTo?: {
    id: string;
    name: string;
    role: string;
    managerName?: string | null;
    managerRole?: string | null;
    teamLeaderId?: string | null;
    teamLeaderName?: string | null;
    reportingManagerId?: string | null;
    reportingManagerName?: string | null;
  } | null;
  reportingHierarchy?: LeadReportingHierarchy;
  createdAt: Date;
  matchReason: "MOBILE" | "EMAIL" | "BOTH";
}

export interface DuplicateEnquiryResult {
  success: boolean;
  statusCode?: number;
  isDuplicate: true;
  responseCode?: DuplicateResponseCode;
  requiresConfirmation?: boolean;
  isDncRestricted?: boolean;
  duplicateType: DuplicateType;
  message: string;
  matches: DuplicateMatches;
  matchedEnquiries: Array<IEnquiry | MatchedEnquirySummary>;
  isRedFlag?: boolean;
  hasActiveLead?: boolean;
  previousEnquiry?: PreviousEnquirySummary;
  leadSummary?: DuplicateLeadSummary;
  pendingDuplicate?: PendingDuplicateSummary;
  crossFieldMatches?: {
    mobileSummary?: DuplicateLeadSummary;
    emailSummary?: DuplicateLeadSummary;
  };
  duplicateId?: string;
  duplicateRecord?: DuplicateRecordItem;
  pendingCount?: number;
}

export interface SuccessEnquiryResult {
  success: true;
  isDuplicate: false;
  enquiry: IEnquiry;
  isReEnquiry?: boolean;
}

export type CreateEnquiryResult = SuccessEnquiryResult | DuplicateEnquiryResult;

export interface AssignEnquiryInput {
  enquiryId: string;
  assignedToId: string;
}

export interface AssignEnquirySuccessResult {
  success: true;
  enquiry: IEnquiry;
}

export interface AssignEnquiryErrorResult {
  success: false;
  statusCode: 400 | 403 | 404 | 409 | 500;
  message: string;
}

export type AssignEnquiryResult =
  | AssignEnquirySuccessResult
  | AssignEnquiryErrorResult;

export interface AddRemarkInput {
  remark: string;
  confirmContactDetails?: boolean;
}

export interface AddRemarkSuccessResult {
  success: true;
  activity: IEnquiryActivity;
}

export interface AddRemarkWarningResult {
  success: false;
  requiresConfirmation: true;
  statusCode: 400;
  message: string;
  detectedTypes: ("MOBILE" | "EMAIL")[];
}

export interface AddRemarkErrorResult {
  success: false;
  requiresConfirmation?: false;
  statusCode: 400 | 403 | 404 | 500;
  message: string;
}

export type AddRemarkResult =
  | AddRemarkSuccessResult
  | AddRemarkWarningResult
  | AddRemarkErrorResult;

export interface ChangeStatusInput {
  status: "ACTIVE" | "CLOSED";
  reason?: string;
}

export interface RejectEnquiryInput {
  reason: RejectionReason | string;
  remarks?: string;
  closureType?: "REJECTED";
}

export interface RejectEnquirySuccessResult {
  success: true;
  enquiry: IEnquiry;
  activity: IEnquiryActivity;
}

export interface RejectEnquiryErrorResult {
  success: false;
  statusCode: 400 | 403 | 404 | 500;
  message: string;
}

export type RejectEnquiryResult =
  | RejectEnquirySuccessResult
  | RejectEnquiryErrorResult;

export interface DealLostInput {
  reason: DealLostReason | string;
  remarks: string;
  closureType?: "DEAL_LOST";
}

export interface DealLostSuccessResult {
  success: true;
  enquiry: IEnquiry;
  activity: IEnquiryActivity;
}

export interface DealLostErrorResult {
  success: false;
  statusCode: 400 | 403 | 404 | 500;
  message: string;
}

export type DealLostResult = DealLostSuccessResult | DealLostErrorResult;

/**
 * REQ-38: Do Not Contact (DNC) Input and Result Types
 */
export interface EnableDoNotContactInput {
  reason: string;
  remarks: string;
}

export interface RevokeDoNotContactInput {
  reason: string;
  remarks: string;
}

export interface DoNotContactSuccessResult {
  success: true;
  statusCode?: number;
  message: string;
  enquiry?: IEnquiry;
  dncDetails?: any;
  dncRecord?: any;
  cancelledTasksCount?: number;
  affectedEnquiriesCount?: number;
}

export interface DoNotContactErrorResult {
  success: false;
  statusCode: 400 | 403 | 404 | 500;
  message: string;
}

export type DoNotContactResult =
  | DoNotContactSuccessResult
  | DoNotContactErrorResult;

export interface GetDoNotContactResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  isDoNotContact: boolean;
  normalizedMobile?: string;
  dncDetails?: any;
  details?: any;
}

export interface ChangeStatusSuccessResult {
  success: true;
  enquiry: IEnquiry;
  statusChanged: boolean;
  activity?: IEnquiryActivity;
}

export interface ChangeStatusErrorResult {
  success: false;
  statusCode: 400 | 403 | 404 | 500;
  message: string;
}

export type ChangeStatusResult =
  | ChangeStatusSuccessResult
  | ChangeStatusErrorResult;

export interface ActivityPaginationMetadata {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
}

export interface ActivityHistorySuccessResult {
  success: true;
  activities: IEnquiryActivity[];
  pagination: ActivityPaginationMetadata;
}

export interface ActivityHistoryErrorResult {
  success: false;
  statusCode: 400 | 403 | 404 | 500;
  message: string;
}

export type ActivityHistoryResult =
  | ActivityHistorySuccessResult
  | ActivityHistoryErrorResult;

export interface ListEnquiriesQuery {
  page?: number;
  limit?: number;
  status?: "ACTIVE" | "CLOSED";
  search?: string;
  currentStage?: string;
  stage?: string;
  pipelineStage?: string;
  rejectionReason?: string;
  completedDeals?: boolean | string;
  excludeCompletedDeals?: boolean | string;
  rejected?: boolean | string;
  dealLost?: boolean | string;
  closureType?:
    | "REJECTED"
    | "DEAL_LOST"
    | "JUNK"
    | "BOOKED_OUTER_SIDE"
    | "UNKNOWN"
    | "LEGACY"
    | string;
  lastFollowUpOutcome?: FollowUpOutcome | string;
  unassigned?: boolean | string;
  assignedOnly?: boolean | string;
  includeSelf?: boolean | string;
  createdByMe?: boolean | string;
  managerLeadsOnly?: boolean | string;
  newLeadsOnly?: boolean | string;
  unassignedReason?: string;
  assignedTo?: string;
  excludeAssignedTo?: string;
  managerId?: string;
  teamLeaderId?: string;
  project?: string;
  includeProjects?: boolean | string;
  compact?: "dropdown" | string;
  leadOrigin?: "MANUAL" | "AUTOMATION" | "ALL" | string;
  automationProvider?: string;
  automationSearchEngine?: string;
  automationCategory?: string;
  automationLocation?: string;
  automationVerificationStatus?: string;
  fetchedDateFrom?: string;
  fetchedDateTo?: string;
  importedDateFrom?: string;
  importedDateTo?: string;
  sortBy?: "updatedAt" | "createdAt" | "lastFollowUpAt" | "importRowNumber";
  sortOrder?: "asc" | "desc";
  sortMode?: "MIXED" | "LATEST" | "OLDEST" | "CATEGORY" | "LOCATION";
  period?: DashboardDatePeriod;
  dateField?: "createdAt" | "updatedAt" | "nextFollowUpDate";
  startDate?: string;
  endDate?: string;
}

export interface UnassignedOriginCounts {
  total: number;
  manual: number;
  automation: number;
}

export interface ListEnquiriesResult {
  success: boolean;
  enquiries: IEnquiry[];
  pagination: ActivityPaginationMetadata;
  availableProjects?: string[];
  unassignedCounts?: UnassignedOriginCounts;
}

export interface UpdateEnquiryInput {
  name?: string;
  email?: string | null;
  projectName?: string | null;
  requirement?: string | null;
  preferredLocation?: string | null;
  source?: string | null;
  preferredContactTiming?: string | null;
  budgetMin?: number | null;
  budgetMax?: number | null;
  remark?: string | null;
}

export interface UpdateEnquiryResult {
  success: boolean;
  statusCode: number;
  message?: string;
  enquiry?: IEnquiry;
}

export interface ListCompletedDealsQuery {
  page?: number;
  limit?: number;
  search?: string;
}

export interface ListCompletedDealsResult {
  success: boolean;
  deals: IEnquiry[];
  pagination: ActivityPaginationMetadata;
}

export interface CreateFollowUpInput {
  purpose: "CALL" | "WHATSAPP" | "EMAIL" | "MEETING" | "SITE_VISIT" | "OTHER";
  followUpDate: string;
  followUpTime: string;
  notes: string;
  status?: TaskStatus;
  outcome?: FollowUpOutcome;
  nextFollowUpDate?: string;
  nextFollowUpTime?: string;
  dealCompletionDate?: string;
  dealCompletionTime?: string;
  taskId?: string;
  markCompleted?: boolean;
  leadStatus?: "ACTIVE" | "CLOSED";
  closingReason?: string;
}

export interface UpdateTaskStatusInput {
  status: TaskStatus;
  notes?: string;
  cancellationReason?: string;
  followUpDate?: string;
  followUpTime?: string;
  rescheduledDate?: string;
  rescheduledTime?: string;
}

export interface UpdateTaskStatusResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  task?: any;
  activity?: IEnquiryActivity;
}

export interface FollowUpStageSummary {
  stage: string;
  contacted: number | "N/A";
  detailShared: number | "N/A";
  meeting?: number | "N/A";
  siteVisit?: number | "N/A";
}

export interface ScoredLeadSummary {
  id: string;
  name: string;
  currentStage: string;
  priority: LeadPriority;
  readinessScore: number;
  scoreLabel: ReadinessPercentage;
  calculatedScore: number;
  budgetStatus?: BudgetStatus;
  timeline?: PurchaseTimeline;
  decisionMaker?: DecisionMaker;
  needClarity?: RequirementClarity;
  notes?: string;
  journeyProgress?: number;
  journeyProgressStage?: string;
}

export interface QualificationActiveLeadOption {
  id: string;
  name: string;
  mobile: string;
  currentStage: string;
  projectName?: string;
  lastFollowUpOutcome?: FollowUpOutcome;
  journeyProgress?: number;
  journeyProgressStage?: string;
}

export interface QualificationMatrixSummary {
  isPopulated: boolean;
  percentages: Array<"10%" | "20%" | "50%" | "70%" | "80%" | "100%">;
  hotRow: { values: number[] };
  possRow: { values: number[] };
  totalActiveLeads?: number;
  scoredLeadsCount?: number;
  unscoredLeadsCount?: number;
  hotCount?: number;
  possCount?: number;
  scoredPercentage?: number;
  leads?: ScoredLeadSummary[];
  activeLeadOptions?: QualificationActiveLeadOption[];
}

export interface TaskStatusCounts {
  pending: number;
  inProgress: number;
  completed: number;
  cancelled: number;
  rescheduled: number;
}

export interface ScheduledMilestonesSummary {
  meetings: number;
  siteVisits: number;
  total: number;
  pendingMeetings: number;
  futureMeetings: number;
  pendingSiteVisits: number;
  futureSiteVisits: number;
}

export interface CurrentPipelineRejectionBreakdown {
  junk: number;
  notInterested: number;
  dealLost: number;
  bookedOther: number;
  bookedBySomeone: number;
  legacyRejected: number;
}

export interface CurrentPipelineSummary {
  /** Sum of the 10 visible mutually exclusive pipeline cards (Connected through Deal Lost & Not Interested). */
  total: number;
  /** Separate count of untouched New Leads (displayed in top New Leads KPI, excluded from `total`). */
  newLead: number;
  /** Total eligible CRM leads evaluated across all sales stages, all rejection reasons, and untouched New Leads. */
  totalEligibleLeads?: number;
  connected: number;
  detailsShared: number;
  meetingPlanned: number;
  siteVisitPlanned: number;
  meetingDone: number;
  siteVisitDone: number;
  negotiation: number;
  dealDone: number;
  /** Authoritative count of unique leads whose current terminal classification is DEAL_LOST. */
  dealLost: number;
  /** Authoritative count of unique leads whose current terminal classification is NOT_INTERESTED. */
  notInterested: number;
  /** Preserved parent total of all rejected leads across all 5 reasons + legacy fallback. */
  rejected: number;
  rejectionBreakdown: CurrentPipelineRejectionBreakdown;
  excludedCount?: number;
}

export interface DashboardSummaryData {
  dailyVelocity: number;
  pendingFollowUpsCount: number;
  futureFollowUpsCount: number;
  activePipelineCount: number;
  totalLeadsCount?: number;

  totalLeadsBreakdown?: {
    total: number;
    assigned: number;
    unassigned: number;
    manual: number;
    automation: number;
    bulkUploaded: number;
    inactive: number;
    completedDeals: number;
    closedRejected: number;
    doNotContact: number;
  };

  journeyStageBreakdown?: {
    followUp: number;
    connected: number;
    detailsShared: number;
    meetingPlan: number;
    siteVisitPlan: number;
    negotiation: number;
    dealDone: number;
  };
  currentPipeline?: CurrentPipelineSummary;
  completedDealsCount?: number;
  rejectedCount?: number;
  dealLostCount?: number;
  bookedOuterSideCount?: number;
  junkCount?: number;
  negotiationCount?: number;
  legacyClosedCount?: number;
  activeAgentsCount?: number;
  teamMembersCount?: number;
  stageBreakdown?: {
    followUp: number;
    meetingPlan: number;
    siteVisitPlan: number;
    dealDone: number;
  };
  scheduledMilestones?: ScheduledMilestonesSummary;
  taskStatusCounts?: TaskStatusCounts;
  pendingStages: FollowUpStageSummary[];
  futureStages: FollowUpStageSummary[];
  qualificationMatrix: QualificationMatrixSummary;
}

export interface TeamMemberPerformance {
  id: string;
  name: string;
  email: string;
  role: string;
  isActive: boolean;
  isTeamActive?: boolean;
  managerId?: string | null;
  managerName?: string | null;
  managerRole?: string | null;
  teamLeaderId?: string | null;
  teamLeaderName?: string | null;
  reportingManagerId?: string | null;
  reportingManagerName?: string | null;
  activeLeadsCount: number;
  todayLeadsCount?: number;
  stageWorkload: {
    followUp: number;
    meetingPlan: number;
    siteVisitPlan: number;
  };
  pendingFollowUpsCount: number;
  futureFollowUpsCount: number;
  completedDealsCount: number;
  rejectedCount: number;
  dealLostCount?: number;
  legacyClosedCount?: number;
}

export interface GetTeamPerformanceResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  team?: TeamMemberPerformance[];
}

export interface GetDashboardSummaryResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  data?: DashboardSummaryData;
}

export interface CreateFollowUpResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  followUp?: any;
  activity?: IEnquiryActivity;
  enquiry?: IEnquiry;
}

export interface GetFollowUpsResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  followUps?: any[];
}

export type WorkflowStage =
  | "FOLLOW_UP"
  | "MEETING_PLAN"
  | "SITE_VISIT_PLAN"
  | "DEAL_DONE";

export interface WorkflowStepInput {
  step: WorkflowStage;
  // Step 1: Follow-up
  purpose?: "CALL" | "WHATSAPP" | "EMAIL" | "MEETING" | "SITE_VISIT" | "OTHER";
  outcome?: FollowUpOutcome;
  callDurationSeconds?: number;
  followUpDate?: string;
  followUpTime?: string;
  notes?: string;
  nextFollowUpDate?: string;
  nextFollowUpTime?: string;
  taskId?: string;
  markCompleted?: boolean;
  enquiryUpdate?: {
    projectName?: string;
    preferredLocation?: string;
    requirement?: string;
    budgetMin?: number;
    budgetMax?: number;
    description?: string;
  };
  // Step 2: Meeting Plan
  meetingPlace?: string;
  meetingDate?: string;
  meetingTime?: string;
  projectDetails?: string;
  managerId?: string | null;
  remarks?: string;
  meetingResult?: string;
  // Step 3: Site Visit Plan
  siteVisitAddress?: string;
  siteVisitDate?: string;
  siteVisitTime?: string;
  projectName?: string;
  visitOutcome?: string;
  // Step 4: Deal Done
  project?: string;
  propertyType?: string;
  price?: number;
  size?: string;
  isConfirmed?: boolean;
  dealCompletionDate?: string;
  dealCompletionTime?: string;
  // Common
  action?: "SAVE" | "CANCEL" | "RESCHEDULE";
  isCancelled?: boolean;
  cancellationReason?: string;
  isCompleted?: boolean;
  advanceStage?: boolean;
  leadStatus?: "ACTIVE" | "CLOSED";
  closingReason?: string;
  qualification?: QualificationCriteriaInput;
}

export interface QualifyLeadInput extends QualificationCriteriaInput {}

export interface QualifyLeadResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  enquiry?: IEnquiry;
  activity?: IEnquiryActivity;
}

export interface WorkflowStepResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  enquiry?: IEnquiry;
  activity?: IEnquiryActivity;
  followUp?: any;
}

export interface GetSingleEnquiryResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  enquiry?: IEnquiry;
}

export interface ActiveManagerSummary {
  id: string;
  name: string;
  email: string;
  role?: "ADMIN" | "MANAGER";
}

export interface GetManagersResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  managers?: ActiveManagerSummary[];
}

export type TeamMembershipStatusLabel =
  | "Available"
  | "Assigned to your team"
  | "Deactivated in your team"
  | "Assigned to another team";

export interface EligibleAgentSummary {
  id: string;
  name: string;
  email: string;
  role: string;
  isActive: boolean;
  isTeamActive: boolean;
  managerId: string | null;
  managerName: string | null;
  teamLeaderId?: string | null;
  teamLeaderName?: string | null;
  reportingManagerId?: string | null;
  reportingManagerName?: string | null;
  managerRole?: string | null;
  canAssign: boolean;
  isAssignedToCurrentManager: boolean;
  statusLabel: TeamMembershipStatusLabel;
  activeLeadsCount?: number;
}

export interface GetTeamRosterResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  agents?: EligibleAgentSummary[];
  teamLeaders?: EligibleAgentSummary[];
}

export interface AssignTeamAgentResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  agent?: EligibleAgentSummary;
  assignedLeadsCount?: number;
  failedLeadsCount?: number;
}

export interface UpdateTeamMemberStatusResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  agent?: EligibleAgentSummary;
}

export interface DeleteEnquiryResult {
  success: boolean;
  statusCode?: number;
  message: string;
}

export type ReportPeriod =
  | "today"
  | "yesterday"
  | "week"
  | "7d"
  | "month"
  | "custom"
  | "all";

export interface NegotiationInput {
  quotedPrice?: number;
  customerOfferedPrice?: number;
  finalNegotiatedAmount?: number;
  paymentTerms?: string;
  remarks?: string;
}

export interface DealDoneQuickInput {
  project?: string;
  propertyType?: string;
  price?: number;
  size?: string;
  remarks?: string;
  isConfirmed?: boolean;
  dealCompletionDate?: string;
  dealCompletionTime?: string;
}

export interface QuickMeetingScheduleInput {
  meetingDate: string;
  meetingTime: string;
  meetingType?: string;
  meetingLocation: string;
  remarks?: string;
}

export interface QuickSiteVisitScheduleInput {
  visitDate: string;
  visitTime: string;
  arrangement: "SELF" | "WITH_MANAGER";
  managerId?: string;
  visitLocation: string;
  projectName?: string;
  remarks?: string;
}

export interface QuickActivityInput {
  purpose?: "CALL" | "WHATSAPP" | "EMAIL" | "MEETING" | "SITE_VISIT" | "OTHER";
  outcome: FollowUpOutcome;
  notes?: string;
  callDurationSeconds?: number;
  nextFollowUpDate?: string;
  nextFollowUpTime?: string;
  dealCompletionDate?: string;
  dealCompletionTime?: string;
  advanceStage?: boolean;
  taskId?: string;
  interactionId?: string;
  markCompleted?: boolean;
  negotiation?: NegotiationInput;
  closureReason?: string;
  dealDoneDetails?: DealDoneQuickInput;
  meetingDetails?: QuickMeetingScheduleInput;
  siteVisitDetails?: QuickSiteVisitScheduleInput;
}

export interface QuickActivityResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  enquiry?: IEnquiry;
  activity?: IEnquiryActivity;
  followUp?: any;
  futureFollowUp?: any;
  interactionCompleted?: boolean;
  completedInteractionId?: string | null;
}

export interface TeamActivityReportQuery {
  period?: ReportPeriod;
  startDate?: string;
  endDate?: string;
  employeeId?: string;
  managerId?: string;
}

export type AccountabilityStatus = "ACTIVE_TODAY" | "LOW_ACTIVITY" | "INACTIVE";

export interface EmployeeWorkSummary {
  employeeId: string;
  name: string;
  email: string;
  role: "MANAGER" | "TEAM_LEADER" | "SALES" | "ADMIN";
  isActive: boolean;
  managerId: string | null;
  managerName: string | null;
  managerRole?: string | null;
  teamLeaderId?: string | null;
  teamLeaderName?: string | null;
  reportingManagerId?: string | null;
  reportingManagerName?: string | null;
  assignedLeadsCount?: number;
  totalCallsLogged: number;
  connectedCount: number;
  noAnswerBusyCount: number;
  switchedOffCount: number;
  callbackRequestedCount: number;
  meetingAgreedCount: number;
  notInterestedCount: number;
  meetingsScheduledCount: number;
  meetingsCompletedCount: number;
  meetingsCount?: number;
  siteVisitsCompletedCount: number;
  dealsClosedCount: number;
  totalDealValue: number;
  pendingOverdueCount: number;
  pendingTodayCount: number;
  totalActivitiesCount: number;
  lastActiveAt: Date | string | null;
  activityStatus: AccountabilityStatus;
}

export interface TeamActivityReportSummary {
  totalCallsLogged: number;
  connectedCount: number;
  unansweredCount: number;
  callbackRequestedCount: number;
  meetingsCount: number;
  siteVisitsCompletedCount: number;
  dealsClosedCount: number;
  totalDealValue: number;
  pendingOverdueCount: number;
  totalAssignedLeads?: number;
  activeEmployeesCount: number;
  lowActivityEmployeesCount: number;
  inactiveEmployeesCount: number;
}

export interface TeamActivityReportResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  period?: ReportPeriod;
  rangeStart?: Date;
  rangeEnd?: Date;
  employees?: EmployeeWorkSummary[];
  managers?: Array<{ id: string; name: string }>;
  summary?: TeamActivityReportSummary;
}

export interface ActivityFeedQuery {
  period?: ReportPeriod;
  startDate?: string;
  endDate?: string;
  employeeId?: string;
  managerId?: string;
  outcome?: string;
  activityType?: string;
  enquiryId?: string;
  search?: string;
  page?: number;
  limit?: number;
}

export interface ActivityFeedResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  activities?: any[];
  employees?: Array<{ id: string; name: string; role: string }>;
  pagination?: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasMore: boolean;
  };
}

export interface SubmitWorkReportInput {
  summaryNotes?: string;
  period?: ReportPeriod;
}

export interface SubmitWorkReportResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  activity?: IEnquiryActivity;
}

export type FollowUpStageCategory =
  | "CONNECTED"
  | "DETAILS"
  | "MEETING"
  | "SITE_VISIT";

export type FollowUpSevenStageKey =
  | "CONNECTED"
  | "DETAILS_SHARED"
  | "MEETING_SCHEDULED"
  | "MEETING_DONE"
  | "SITE_VISIT_PLANNED"
  | "SITE_VISIT_COMPLETED"
  | "DEAL_DONE";

export type FollowUpActiveCurrentStageKey =
  | "CONNECTED"
  | "DETAILS_SHARED"
  | "MEETING_SCHEDULED"
  | "MEETING_DONE"
  | "SITE_VISIT_PLANNED"
  | "SITE_VISIT_COMPLETED"
  | "NEGOTIATION";

export interface SalesFollowUpActiveCurrentStageCounts {
  connected: number;
  detailsShared: number;
  meetingPlanned: number;
  meetingDone: number;
  siteVisitPlanned: number;
  siteVisitDone: number;
  negotiation: number;
}

export type FollowUpNineCategoryKey =
  | "NO_ANSWER"
  | "CALL_BACK_REQUESTED"
  | "CONNECTED"
  | "DETAILS_SHARED"
  | "MEETING_SCHEDULED"
  | "MEETING_DONE"
  | "SITE_VISIT_PLANNED"
  | "SITE_VISIT_COMPLETED"
  | "NEGOTIATION";

export type FollowUpTenCategoryKey = FollowUpNineCategoryKey | "DEAL_DONE";

export type FutureFollowUpActivityKey =
  | "DETAILS_SHARED"
  | "MEETING_SCHEDULED"
  | "MEETING_DONE"
  | "SITE_VISIT_PLANNED"
  | "SITE_VISIT_COMPLETED"
  | "DEAL_DONE";
export type FutureFollowUpMatrixCellValue = number | "N/A";

export interface FutureFollowUpMatrixRow {
  stageKey: FollowUpSevenStageKey;
  stageLabel: string;
  detailsShared: FutureFollowUpMatrixCellValue;
  meetingPlanned: FutureFollowUpMatrixCellValue;
  meetingDone: FutureFollowUpMatrixCellValue;
  siteVisitPlanned: FutureFollowUpMatrixCellValue;
  siteVisitDone: FutureFollowUpMatrixCellValue;
  dealDone: FutureFollowUpMatrixCellValue;
  total: number;
}

export interface SalesFollowUpStageCounts {
  connected: number;
  details: number;
  meeting: number;
  siteVisitPlanned: number;
}

export interface SalesFollowUpSevenStageCounts {
  connected: number;
  detailsShared: number;
  meetingPlanned: number;
  meetingDone: number;
  siteVisitPlanned: number;
  siteVisitDone: number;
  dealDone: number;
}

export interface SalesFollowUpNineStageCounts {
  noAnswer: number;
  callBackRequested: number;
  connected: number;
  detailsShared: number;
  meetingPlanned: number;
  meetingDone: number;
  siteVisitPlanned: number;
  siteVisitDone: number;
  negotiation: number;
}

export interface SalesFollowUpTenStageCounts extends SalesFollowUpNineStageCounts {
  dealDone: number;
}

export interface SalesFollowUpOutcomeCategorySummary {
  pending: SalesFollowUpNineStageCounts;
  today: SalesFollowUpTenStageCounts;
  future: SalesFollowUpNineStageCounts;
  totals: {
    pending: number;
    today: number;
    future: number;
  };
}

export interface SalesFollowUpItem {
  enquiryId: string;
  taskId?: string;
  customerName: string;
  mobile: string;
  normalizedMobile?: string;
  projectName?: string;
  preferredContactMethod?: PreferredContactMethod;
  isDoNotContact?: boolean;
  followUpDate: string;
  followUpTime: string;
  scheduledAt: string;
  bucket: FollowUpBucket;
  stageCategory?: FollowUpStageCategory;
  stageKey?: FollowUpSevenStageKey;
  outcomeStageKey?: FollowUpTenCategoryKey;
  currentStageCode?: string;
  currentStageLabel?: string;
  activityKey?: FutureFollowUpActivityKey;
  futureStageKey?: FollowUpSevenStageKey;
  futureStageLabel?: string;
  futureNextActivityLabel?: string;
  purpose: "CALL" | "WHATSAPP" | "EMAIL" | "MEETING" | "SITE_VISIT" | "OTHER";
  taskStatus: TaskStatus;
  currentStage: WorkflowStage;
  assignedAgentId?: string;
  assignedAgentName?: string;
  assignedAgentRole?: string | null;
  teamLeaderId?: string | null;
  teamLeaderName?: string | null;
  reportingManagerId?: string | null;
  reportingManagerName?: string | null;
  reportingHierarchy?: LeadReportingHierarchy;
  journeyProgress?: number;
  journeyProgressStage?: string;
  journeyMilestones?: IJourneyMilestoneRecord[];
  negotiation?: INegotiationDetails;
  dealDone?: IDealDone;
  meetingPlan?: IMeetingPlan;
  siteVisitPlan?: ISiteVisitPlan;
  lastActivity?: string;
  lastActivityAt?: string;
  lastFollowUpOutcome?: FollowUpOutcome;
  previousRemark: string;
  nextScheduledAction: string;
}

export interface SalesFollowUpScheduleCounts {
  pending: number;
  today: number;
  future: number;
}

export interface SalesFollowUpScheduleStageSummary {
  pending: SalesFollowUpStageCounts;
  today: SalesFollowUpStageCounts;
  future: SalesFollowUpStageCounts;
}

export interface SalesFollowUpScheduleSevenStageSummary {
  pending: SalesFollowUpSevenStageCounts;
  today: SalesFollowUpSevenStageCounts;
  future: SalesFollowUpSevenStageCounts;
}

export interface SalesFollowUpOutcomesSummary {
  negotiation: number;
  dealLost: number;
  bookedOuterSide: number;
  junk: number;
}

export interface SalesFollowUpScheduleData {
  businessTimezone: string;
  evaluatedAt: string;
  nextTransitionAt?: string;
  counts: SalesFollowUpScheduleCounts;
  stageCounts?: SalesFollowUpScheduleStageSummary;
  sevenStageCounts?: SalesFollowUpScheduleSevenStageSummary;
  outcomeStageCounts?: SalesFollowUpOutcomeCategorySummary;
  activeCurrentStageCounts?: {
    pending: SalesFollowUpActiveCurrentStageCounts;
    today: SalesFollowUpActiveCurrentStageCounts;
    future: SalesFollowUpActiveCurrentStageCounts;
    totals: {
      pending: number;
      today: number;
      future: number;
    };
  };
  excludedUntouchedNewLeadsCount?: {
    pending: number;
    today: number;
    future: number;
    total: number;
  };
  futureStageMatrix?: FutureFollowUpMatrixRow[];
  futureMatrixTotal?: number;
  outcomesSummary?: SalesFollowUpOutcomesSummary;
  pending: SalesFollowUpItem[];
  today: SalesFollowUpItem[];
  future: SalesFollowUpItem[];
  qualificationMatrix?: QualificationMatrixSummary;
}

export interface GetSalesFollowUpScheduleResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  data?: SalesFollowUpScheduleData;
}

export interface CorrectJourneyProgressInput {
  targetMilestoneKey: JourneyMilestoneKey | null;
  reason: string;
}

export interface CorrectJourneyProgressResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  enquiry?: IEnquiry;
  activity?: IEnquiryActivity;
}

export type ManagerPendingStageKey = FollowUpActiveCurrentStageKey;

export interface ManagerPendingOverdueLeadItem {
  enquiryId: string;
  taskId?: string;
  customerName: string;
  mobile: string;
  normalizedMobile?: string;
  projectName?: string;
  preferredContactMethod?: PreferredContactMethod;
  price?: string;
  assignedAgentId: string;
  assignedAgentName: string;
  assignedAgentRole?: string | null;
  teamLeaderId?: string | null;
  teamLeaderName?: string | null;
  reportingManagerId?: string | null;
  reportingManagerName?: string | null;
  reportingHierarchy?: LeadReportingHierarchy;
  currentStage: WorkflowStage;
  currentStageLabel: string;
  stageKey: ManagerPendingStageKey;
  stageLabel: string;
  stageCategory: FollowUpStageCategory;
  lastFollowUpOutcome?: FollowUpOutcome;
  lastFollowUpOutcomeLabel: string;
  scheduledDate: string;
  scheduledTime: string;
  scheduledAt: string;
  overdueSinceLabel: string;
  overdueDurationLabel: string;
  overdueMinutes: number;
  purpose: "CALL" | "WHATSAPP" | "EMAIL" | "MEETING" | "SITE_VISIT" | "OTHER";
  taskStatus: TaskStatus;
  previousRemark: string;
  isDoNotContact?: boolean;
  journeyProgress?: number;
  journeyProgressStage?: string;
  journeyMilestones?: IJourneyMilestoneRecord[];
  negotiation?: INegotiationDetails;
  dealDone?: IDealDone;
  meetingPlan?: IMeetingPlan;
  siteVisitPlan?: ISiteVisitPlan;
}

export interface ManagerPendingAgentBreakdownItem {
  stageKey: ManagerPendingStageKey;
  stageLabel: string;
  stageCategory: FollowUpStageCategory;
  agentId: string;
  agentName: string;
  pendingCount: number;
}

export interface ManagerPendingStageGroup {
  stageKey: ManagerPendingStageKey;
  stageLabel: string;
  stageCategory: FollowUpStageCategory;
  totalPending: number;
  agents: Array<{
    agentId: string;
    agentName: string;
    pendingCount: number;
  }>;
}

export interface ManagerPendingFollowUpsQuery {
  stageKey?: ManagerPendingStageKey;
  agentId?: string;
  search?: string;
  page?: number;
  limit?: number;
  period?: DashboardDatePeriod;
  referenceNow?: Date;
}

export interface ManagerPendingFollowUpsResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  data?: {
    businessTimezone: string;
    evaluatedAt: string;
    totalOverdueCount: number;
    excludedUntouchedNewLeadsCount?: number;
    stages: ManagerPendingStageGroup[];
    agentBreakdown: ManagerPendingAgentBreakdownItem[];
    items: ManagerPendingOverdueLeadItem[];
    pagination: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    };
  };
}

export type JourneyQualificationPercentageLabel =
  | "0%"
  | "5%"
  | "10%"
  | "20%"
  | "30%"
  | "40%"
  | "50%"
  | "60%"
  | "80%"
  | "100%";
export type MatrixQualificationPercentageLabel =
  | "0%"
  | "5%"
  | "10%"
  | "20%"
  | "30%"
  | "40%"
  | "50%"
  | "60%"
  | "80%"
  | "100%";
export type MatrixQualificationCategory = "HOT" | "WARM" | "COLD" | "COMPLETED";

export interface QualifiedJourneyProspectItem {
  enquiryId: string;
  customerName: string;
  mobile: string;
  projectName?: string;
  requirement?: string;
  budgetMin?: number;
  budgetMax?: number;
  currentStage: WorkflowStage;
  currentStageCode?: string;
  currentStageLabel: string;
  resolvedCurrentStageLabel?: string;
  assignedAgentId?: string;
  assignedAgentName: string;
  assignedAgentRole?: string | null;
  teamLeaderId?: string | null;
  teamLeaderName?: string | null;
  reportingManagerId?: string | null;
  reportingManagerName?: string | null;
  reportingHierarchy?: LeadReportingHierarchy;
  currentInteractionOutcome?: FollowUpOutcome;
  currentInteractionOutcomeLabel: string;
  journeyProgress: number;
  journeyProgressLabel: JourneyQualificationPercentageLabel;
  journeyProgressStage: string;
  matrixPercentage?: number;
  matrixPercentageLabel?: MatrixQualificationPercentageLabel;
  qualificationCategory?: MatrixQualificationCategory;
  priority: "HOT" | "POSSIBLE";
  isBantQualified: boolean;
  calculatedScore?: number;
  scoreLabel?: string;
  budgetStatus?: string;
  timeline?: string;
  decisionMaker?: string;
  needClarity?: string;
  qualificationNotes?: string;
  lastActivity?: string;
  lastActivityAt?: string;
  nextFollowUpDate?: string;
  nextFollowUpTime?: string;
}

export interface LeadQualificationOverviewQuery {
  category?: MatrixQualificationCategory;
  priority?: "HOT" | "POSSIBLE";
  journeyProgress?: number;
  matrixProgress?: number;
  search?: string;
  page?: number;
  limit?: number;
  period?: DashboardDatePeriod;
  /**
   * Reporting period used ONLY to split untouched NEW_LEAD records inside COLD:
   *  - createdAt inside newLeadsPeriod  -> 0% COLD (matches Dashboard New Leads KPI)
   *  - createdAt outside newLeadsPeriod -> 10% COLD (preserves truthful "New Lead" stage label)
   * Full live inventory (Total Cold, Warm, Hot, Completed) is NEVER truncated by newLeadsPeriod.
   */
  newLeadsPeriod?: DashboardDatePeriod;
}

export interface QualificationJourneyStageRow {
  percentage: number;
  percentageLabel: JourneyQualificationPercentageLabel;
  stageLabel: string;
  leadCount: number;
  hotCount: number;
  possibleCount: number;
}

export interface LeadQualificationOverviewResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  data?: {
    businessTimezone: string;
    evaluatedAt: string;
    isPopulated: boolean;
    percentages: JourneyQualificationPercentageLabel[];
    stages: QualificationJourneyStageRow[];
    hotRow: { values: number[] };
    possRow: { values: number[] };
    matrixPercentages?: MatrixQualificationPercentageLabel[];
    matrixPercentValues?: number[];
    matrixHotRow?: { values: number[] };
    matrixWarmRow?: { values: number[] };
    matrixColdRow?: { values: number[] };
    matrixPossRow?: { values: number[] };
    matrixHotCount?: number;
    matrixWarmCount?: number;
    matrixColdCount?: number;
    matrixPossCount?: number;
    completedDealsCount?: number;
    matrixTotalLeads?: number;
    totalActiveLeads: number;
    progressedLeadsCount: number;
    bantQualifiedCount: number;
    hotCount: number;
    possCount: number;
    activeLeadOptions: Array<{
      id: string;
      name: string;
      mobile: string;
      currentStage: string;
      projectName?: string;
      lastFollowUpOutcome?: FollowUpOutcome;
      journeyProgress?: number;
      journeyProgressStage?: string;
    }>;
    reconciliation?: {
      totalExaminedLeads: number;
      totalEligibleCrmLeads: number;
      classified: {
        hot: number;
        warm: number;
        cold: number;
        completed: number;
        totalActive: number;
        totalClassified: number;
      };
      excluded: {
        rejected: number;
        rejectionBreakdown: {
          junk: number;
          notInterested: number;
          dealLost: number;
          bookedOther: number;
          bookedBySomeone: number;
          legacyRejected: number;
        };
        dnc: number;
        inactive: number;
        unconfirmedAutomation: number;
        otherExcluded: number;
      };
      unresolved: number;
      duplicateIdsCount: number;
      unexplainedDifference: number;
    };
    prospects: QualifiedJourneyProspectItem[];
    pagination: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    };
  };
}

export type AgentWorkloadCategory =
  | "ACTIVE_LEADS"
  | "TODAY_LEADS"
  | "FOLLOW_UP_STAGE"
  | "MEETING_STAGE"
  | "SITE_VISIT_STAGE"
  | "PENDING_TASKS"
  | "FUTURE_TASKS"
  | "COMPLETED_DEALS"
  | "REJECTED_LOST";

export interface AgentWorkloadRecordItem {
  id: string;
  enquiryId: string;
  taskId?: string;
  customerName: string;
  mobile: string;
  projectName?: string;
  currentStage: WorkflowStage | string;
  currentStageLabel: string;
  status: "ACTIVE" | "CLOSED";
  isDoNotContact?: boolean;
  assignedAgentId: string;
  assignedAgentName: string;
  assignedAgentRole?: string | null;
  teamLeaderId?: string | null;
  teamLeaderName?: string | null;
  reportingManagerId?: string | null;
  reportingManagerName?: string | null;
  reportingHierarchy?: LeadReportingHierarchy;
  lastFollowUpOutcome?: FollowUpOutcome | string;
  lastFollowUpOutcomeLabel?: string;
  journeyProgress?: number;
  journeyProgressStage?: string;
  remark?: string;
  createdAt?: string;
  updatedAt?: string;
  todayStageKey?: FollowUpTenCategoryKey;
  todayStageLabel?: string;
  todayActivityNote?: string;
  todayActivityAt?: string;
  taskPurpose?:
    | "CALL"
    | "WHATSAPP"
    | "EMAIL"
    | "MEETING"
    | "SITE_VISIT"
    | "OTHER";
  taskStatus?: TaskStatus;
  scheduledDate?: string;
  scheduledTime?: string;
  scheduledAt?: string;
  isOverdue?: boolean;
  isUntrackedMilestone?: boolean;
  nextFollowUpDate?: string;
  nextFollowUpTime?: string;
  propertyType?: string;
  dealPrice?: number;
  unitSize?: string;
  confirmedAt?: string;
  dealRemarks?: string;
  closureType?: string;
  closureReason?: string;
  closedAt?: string;
  closedRemarks?: string;
  previousStage?: string;
}

export interface GetAgentWorkloadRecordsQuery {
  category: AgentWorkloadCategory;
  search?: string;
  stage?: string;
  stageKey?: FollowUpTenCategoryKey;
  project?: string;
  purpose?: string;
  taskStatus?: string;
  outcome?: string;
  closureType?: string;
  page?: number;
  limit?: number;
  period?: DashboardDatePeriod;
  referenceNow?: Date;
}

export interface GetTeamWorkloadRecordsQuery extends GetAgentWorkloadRecordsQuery {
  agentId?: string;
}

export interface GetAgentWorkloadRecordsResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  data?: {
    businessTimezone: string;
    evaluatedAt: string;
    agent: {
      id: string;
      name: string;
      email: string;
      isActive: boolean;
    };
    category: AgentWorkloadCategory;
    unfilteredTotal: number;
    availableProjects: string[];
    availableAgents?: Array<{ id: string; name: string }>;
    items: AgentWorkloadRecordItem[];
    pagination: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    };
  };
}

export interface RemoveTeamMemberInput {
  reassignToAgentId?: string | null;
  reason?: string;
}

export interface RemoveTeamMemberResult {
  success: boolean;
  statusCode?: number;
  message?: string;
  data?: {
    removedAgent: {
      id: string;
      name: string;
      email: string;
      isActive: boolean;
      isTeamActive: boolean;
      managerId: string | null;
    };
    reassignedLeadsCount: number;
    reassignedTarget: {
      mode: "SALES_AGENT" | "MANAGER_POOL";
      id: string | null;
      name: string;
    };
  };
}

export interface ReopenDuplicateInput {
  duplicateId: string;
  assignedToId?: string | null;
}

export interface ReopenDuplicateSuccessResult {
  success: true;
  statusCode: 201;
  responseCode?: DuplicateResponseCode;
  message: string;
  data: {
    id: string;
    status: "ACTIVE";
    enquiry: IEnquiry;
    duplicateId: string;
    previousEnquiryId: string;
    isReEnquiry: boolean;
    authorizedDestination?: string;
  };
}

export interface ReopenDuplicateErrorResult {
  success: false;
  statusCode: 400 | 403 | 404 | 409 | 500;
  responseCode?: DuplicateResponseCode;
  error?: string;
  message: string;
  hasActiveLead?: boolean;
  existingLeadId?: string;
  reopenedEnquiryId?: string;
  leadSummary?: DuplicateLeadSummary;
}

export type ReopenDuplicateResult =
  | ReopenDuplicateSuccessResult
  | ReopenDuplicateErrorResult;
