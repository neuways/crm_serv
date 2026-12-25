import { Router } from "express";
import { enquiryController } from "../controllers/enquiry.controller.js";
import { requireAuth, requireRole } from "../middlewares/auth.middleware.js";
import { createRateLimiter } from "../middlewares/rate-limit.middleware.js";

const enquiryRouter = Router();

const duplicateCheckRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 60,
  keyPrefix: "dup-check",
});

const duplicateConfirmRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 30,
  keyPrefix: "dup-confirm",
});

// GET /api/v1/enquiries - Protected: Retrieve paginated enquiries (scoped by role)
enquiryRouter.get(
  "/",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.list,
);

// GET /api/v1/enquiries/export/all - Protected: ADMIN only - Export all authorized leads across all statuses as Excel (.xlsx)
// Registered strictly BEFORE any dynamic /:id routes
enquiryRouter.get(
  "/export/all",
  requireAuth,
  requireRole("ADMIN"),
  enquiryController.exportAllLeads,
);

// GET/POST /api/v1/enquiries/export/unassigned - Protected: ADMIN only - Export unassigned leads (.xlsx)
enquiryRouter.get(
  "/export/unassigned",
  requireAuth,
  requireRole("ADMIN"),
  enquiryController.exportUnassignedLeads,
);
enquiryRouter.post(
  "/export/unassigned",
  requireAuth,
  requireRole("ADMIN"),
  enquiryController.exportUnassignedLeads,
);

// GET /api/v1/enquiries/follow-ups/schedule - Protected: Retrieve simplified Pending / Today / Future follow-up buckets
enquiryRouter.get(
  "/follow-ups/schedule",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getFollowUpSchedule,
);

// GET /api/v1/enquiries/follow-ups/manager-pending - Protected: Manager & Admin overdue follow-ups and 6-stage agent breakdown
enquiryRouter.get(
  "/follow-ups/manager-pending",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER"),
  enquiryController.getManagerPendingFollowUps,
);

// GET /api/v1/enquiries/follow-ups/pending-overdue - Protected: Role-scoped overdue follow-ups (SALES own, MANAGER team, ADMIN org-wide)
enquiryRouter.get(
  "/follow-ups/pending-overdue",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getPendingOverdueFollowUps,
);

// GET /api/v1/enquiries/qualification/journey-overview - Protected: Role-scoped Lead Qualification backed by follow-up Customer Journey Progress
enquiryRouter.get(
  "/qualification/journey-overview",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getLeadQualificationOverview,
);

enquiryRouter.get(
  "/created-count",
  requireAuth,
  requireRole("ADMIN"),
  enquiryController.countCreatedLeads,
);

// GET /api/v1/enquiries/dashboard-summary - Protected: Retrieve aggregated KPI & stage data for dashboard
enquiryRouter.get(
  "/dashboard-summary",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getDashboardSummary,
);

// GET /api/v1/enquiries/completed-deals - Protected: Retrieve finalized property deals (scoped by role)
enquiryRouter.get(
  "/completed-deals",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.listCompletedDeals,
);

// GET /api/v1/enquiries/duplicates - Protected: Retrieve role-scoped duplicate records (excluding bulk upload)
enquiryRouter.get(
  "/duplicates",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getDuplicates,
);

// GET /api/v1/enquiries/duplicates/count - Protected: Retrieve quick total duplicate count for role
enquiryRouter.get(
  "/duplicates/count",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getDuplicatesCount,
);

// GET /api/v1/enquiries/duplicates/:id - Protected: Direct duplicate record lookup with strict ownership authorization
enquiryRouter.get(
  "/duplicates/:id",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getDuplicateById,
);

// POST /api/v1/enquiries/duplicates/check - Protected: Read-only blur/debounced duplicate pre-check (rate-limited)
enquiryRouter.post(
  "/duplicates/check",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  duplicateCheckRateLimiter,
  enquiryController.checkDuplicates,
);

// POST /api/v1/enquiries/duplicates/confirm - Protected: Confirm adding eligible inactive/DNC duplicate to review queue
enquiryRouter.post(
  "/duplicates/confirm",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  duplicateConfirmRateLimiter,
  enquiryController.confirmAddDuplicate,
);

// POST /api/v1/enquiries/duplicates/reopen - Protected: Reopen duplicate enquiry as a new linked lead
enquiryRouter.post(
  "/duplicates/reopen",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.reopenDuplicate,
);

// GET /api/v1/enquiries/managers - Protected: Retrieve active manager accounts for meeting/site visit plans
enquiryRouter.get(
  "/managers",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getManagers,
);

// GET /api/v1/enquiries/hierarchy-filter-options - Protected: Role-scoped employee directory for hierarchy lead filtering
enquiryRouter.get(
  "/hierarchy-filter-options",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER"),
  enquiryController.getHierarchyFilterOptions,
);

// GET /api/v1/enquiries/team - Protected: Retrieve team performance metrics (ADMIN, MANAGER & personal metrics for SALES)
enquiryRouter.get(
  "/team",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getTeam,
);

// GET /api/v1/enquiries/team/workload-records - Protected: Retrieve team-wide KPI drilldown records across team members
enquiryRouter.get(
  "/team/workload-records",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getTeamWorkloadRecords,
);

// GET /api/v1/enquiries/team/:agentId/workload-records - Protected: Retrieve filtered workload drilldown records for a specific agent
enquiryRouter.get(
  "/team/:agentId/workload-records",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getTeamMemberWorkloadRecords,
);

// GET /api/v1/enquiries/team-activity-report - Protected: Retrieve employee daily work & call accountability metrics
enquiryRouter.get(
  "/team-activity-report",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getTeamActivityReport,
);

// GET /api/v1/enquiries/activity-feed - Protected: Retrieve role-scoped cross-lead chronological activity stream
enquiryRouter.get(
  "/activity-feed",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getActivityFeed,
);

// POST /api/v1/enquiries/work-report/submit - Protected: Submit daily work report upward (Sales -> Manager + Admin, Manager -> Admin)
enquiryRouter.post(
  "/work-report/submit",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.submitWorkReport,
);

// GET /api/v1/enquiries/team/roster - Protected: Retrieve all sales agents with team membership status (ADMIN & MANAGER)
enquiryRouter.get(
  "/team/roster",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER"),
  enquiryController.getTeamRoster,
);

// POST /api/v1/enquiries/team/assign - Protected: Assign available sales agent to manager's team (ADMIN & MANAGER)
enquiryRouter.post(
  "/team/assign",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER"),
  enquiryController.assignAgentToTeam,
);

// PATCH /api/v1/enquiries/team/members/:agentId/status - Protected: Activate/deactivate team membership (ADMIN & MANAGER)
enquiryRouter.patch(
  "/team/members/:agentId/status",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER"),
  enquiryController.updateTeamMemberStatus,
);

// POST /api/v1/enquiries/team/members/:agentId/remove - Protected: Safely remove agent from team with active lead transfer (ADMIN & MANAGER)
enquiryRouter.post(
  "/team/members/:agentId/remove",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER"),
  enquiryController.removeTeamMember,
);

// POST /api/v1/enquiries - Protected: Only authenticated ADMIN, MANAGER, or SALES employees can create enquiries
enquiryRouter.post(
  "/",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.create,
);

// POST /api/v1/enquiries/bulk-assign - Protected: Batch assign enquiries (ADMIN & MANAGER)
enquiryRouter.post(
  "/bulk-assign",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER"),
  enquiryController.bulkAssign,
);

// PATCH /api/v1/enquiries/:id/assign - Protected: Only authenticated ADMIN or MANAGER can assign/reassign enquiries
enquiryRouter.patch(
  "/:id/assign",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER"),
  enquiryController.assign,
);

// POST /api/v1/enquiries/:id/remarks - Protected: Authenticated ADMIN, MANAGER, or SALES employees can add remarks
enquiryRouter.post(
  "/:id/remarks",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.addRemark,
);

// PATCH /api/v1/enquiries/:id/status - Protected: Authenticated ADMIN, MANAGER (any enquiry), SALES (assigned enquiry only)
enquiryRouter.patch(
  "/:id/status",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.changeStatus,
);

// PATCH /api/v1/enquiries/:id/reject - Protected: Authenticated ADMIN, MANAGER, or assigned SALES
enquiryRouter.patch(
  "/:id/reject",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.rejectLead,
);

// REQ-36: PATCH /api/v1/enquiries/:id/deal-lost - Protected: Authenticated ADMIN, MANAGER, or assigned SALES
enquiryRouter.patch(
  "/:id/deal-lost",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.markDealLost,
);

// GET /api/v1/enquiries/:id/activities - Protected: Authenticated ADMIN, MANAGER, or SALES employees can view activity history
enquiryRouter.get(
  "/:id/activities",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getActivities,
);

// POST /api/v1/enquiries/:id/follow-ups - Protected: Authenticated employees can record follow-ups
enquiryRouter.post(
  "/:id/follow-ups",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.createFollowUp,
);

// POST /api/v1/enquiries/:id/quick-activity - Protected: 1-click call/interaction outcome logging
enquiryRouter.post(
  "/:id/quick-activity",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.logQuickActivity,
);

// GET /api/v1/enquiries/:id/follow-ups - Protected: Authenticated employees can view follow-ups
enquiryRouter.get(
  "/:id/follow-ups",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getFollowUps,
);

// PATCH /api/v1/enquiries/:id/follow-ups/:taskId/status - Protected: Authenticated employees can update task status
enquiryRouter.patch(
  "/:id/follow-ups/:taskId/status",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.updateTaskStatus,
);

// GET /api/v1/enquiries/:id - Protected: Retrieve single enquiry details (scoped by role)
enquiryRouter.get(
  "/:id",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getById,
);

// PATCH /api/v1/enquiries/:id - Protected: Update editable lead fields (e.g. remark) within role scope
enquiryRouter.patch(
  "/:id",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.update,
);

// PATCH /api/v1/enquiries/:id/workflow - Protected: Record sequential workflow step
enquiryRouter.patch(
  "/:id/workflow",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.saveWorkflowStep,
);

// PATCH /api/v1/enquiries/:id/journey-progress/correct - Protected: Admin-only audited journey milestone correction
enquiryRouter.patch(
  "/:id/journey-progress/correct",
  requireAuth,
  requireRole("ADMIN"),
  enquiryController.correctJourneyProgress,
);

// PATCH /api/v1/enquiries/:id/meeting/cancel - Protected: Cancel scheduled meeting plan
enquiryRouter.patch(
  "/:id/meeting/cancel",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.cancelMeetingPlan,
);

// PATCH /api/v1/enquiries/:id/site-visit/cancel - Protected: Cancel scheduled site visit plan
enquiryRouter.patch(
  "/:id/site-visit/cancel",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.cancelSiteVisitPlan,
);

// PATCH /api/v1/enquiries/:id/qualification - Protected: Record lead qualification scoring
enquiryRouter.patch(
  "/:id/qualification",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.qualifyLead,
);

// PATCH /api/v1/enquiries/:id/do-not-contact/enable - Protected: Enable Do Not Contact restriction
enquiryRouter.patch(
  "/:id/do-not-contact/enable",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.enableDoNotContact,
);

// PATCH /api/v1/enquiries/:id/do-not-contact/revoke - Protected: Revoke Do Not Contact restriction (MANAGER & ADMIN only)
enquiryRouter.patch(
  "/:id/do-not-contact/revoke",
  requireAuth,
  requireRole("ADMIN", "MANAGER"),
  enquiryController.revokeDoNotContact,
);

// GET /api/v1/enquiries/:id/do-not-contact - Protected: Get Do Not Contact status and history
enquiryRouter.get(
  "/:id/do-not-contact",
  requireAuth,
  requireRole("ADMIN", "MANAGER", "TEAM_LEADER", "SALES"),
  enquiryController.getDoNotContactStatus,
);

// DELETE /api/v1/enquiries/:id - Protected: Authenticated ADMIN can delete lead (restricted to ADMIN, 403 for others)
enquiryRouter.delete("/:id", requireAuth, enquiryController.deleteEnquiry);

export { enquiryRouter };
