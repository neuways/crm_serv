import { Request, Response } from "express";
import { Types } from "mongoose";
import { z } from "zod";
import { EnquiryService, enquiryService } from "../services/enquiry.service.js";
import { NewLeadEligibilityError } from "../utils/newLeadEligibility.js";
import { CreateEnquiryInput } from "../types/enquiry.types.js";
import { sanitizeErrorMessage } from "../config/db.js";
import {
  mapOutcomeToSevenStageKey,
  mapOutcomeToTenCategoryKey,
  normalizeDashboardDatePeriod,
  normalizeFutureActivityKey,
} from "../utils/followUpSchedule.js";
import {
  validateFutureDateTime,
  validateOutcomeSchedulePolicy,
} from "../utils/followUpValidation.js";
import { normalizeEmail } from "../utils/normalization.js";
import {
  LeadExportHttpError,
  leadExportService,
} from "../services/lead-export.service.js";
import { unassignedExportService } from "../services/unassigned-export.service.js";
import type { UnassignedExportScope } from "../utils/unassignedExcelBuilder.js";

/**
 * Zod schema for enquiry assignment payload validation.
 */
export const assignEnquirySchema = z
  .object({
    assignedToId: z.string().trim().optional(),
    assignedTo: z.string().trim().optional(),
    reason: z.string().trim().max(500).optional(),
    reassignmentReason: z.string().trim().max(500).optional(),
  })
  .transform((data, ctx) => {
    const resolvedId = (data.assignedToId || data.assignedTo || "").trim();
    if (!resolvedId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "assignedToId is required",
      });
      return z.NEVER;
    }
    if (!Types.ObjectId.isValid(resolvedId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "assignedToId must be a valid MongoDB ObjectId",
      });
      return z.NEVER;
    }
    return {
      assignedToId: resolvedId,
      reason:
        (data.reason || data.reassignmentReason || "").trim() || undefined,
    };
  });

/**
 * Zod schema for adding a remark to an enquiry.
 */
export const addRemarkSchema = z.object({
  remark: z
    .string({ required_error: "Remark content is required" })
    .trim()
    .min(1, { message: "Remark cannot be empty" })
    .max(2000, { message: "Remark cannot exceed 2000 characters" }),
  confirmContactDetails: z.boolean().optional().default(false),
});

/**
 * Zod schema for updating enquiry status (ACTIVE <-> CLOSED).
 */
export const changeStatusSchema = z.object({
  status: z.enum(["ACTIVE", "CLOSED"], {
    errorMap: () => ({ message: "Status must be 'ACTIVE' or 'CLOSED'" }),
  }),
  reason: z.string().trim().optional(),
});

export const reopenDuplicateSchema = z.object({
  duplicateId: z
    .string({ required_error: "duplicateId is required" })
    .trim()
    .min(1, { message: "duplicateId is required" }),
  assignedToId: z.string().trim().optional().nullable(),
});

/**
 * Zod schema for follow-up creation payload validation.
 */
export const createFollowUpSchema = z
  .object({
    purpose: z.enum(
      ["CALL", "WHATSAPP", "EMAIL", "MEETING", "SITE_VISIT", "OTHER"],
      {
        errorMap: () => ({
          message:
            "Purpose must be CALL, WHATSAPP, EMAIL, MEETING, SITE_VISIT, or OTHER",
        }),
      },
    ),
    followUpDate: z
      .string({ required_error: "Follow-up date is required" })
      .trim()
      .min(1, { message: "Follow-up date is required" }),
    followUpTime: z
      .string({ required_error: "Follow-up time is required" })
      .trim()
      .min(1, { message: "Follow-up time is required" }),
    notes: z
      .string({ required_error: "Follow-up remark/notes cannot be empty" })
      .trim()
      .min(1, { message: "Follow-up remark/notes cannot be empty" })
      .max(2000, { message: "Follow-up notes cannot exceed 2000 characters" }),
    status: z
      .enum(["PENDING", "IN_PROGRESS", "COMPLETED", "CANCELLED", "RESCHEDULED"])
      .optional(),
    outcome: z
      .enum(
        [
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
        {
          errorMap: () => ({ message: "Invalid follow-up outcome" }),
        },
      )
      .optional(),
    nextFollowUpDate: z.string().trim().optional().nullable(),
    nextFollowUpTime: z.string().trim().optional().nullable(),
    dealCompletionDate: z.string().trim().optional().nullable(),
    dealCompletionTime: z.string().trim().optional().nullable(),
    taskId: z.string().trim().optional(),
    markCompleted: z.boolean().optional(),
    leadStatus: z.enum(["ACTIVE", "CLOSED"]).optional(),
    closingReason: z.string().trim().optional(),
  })
  .superRefine((data, ctx) => {
    const requestedStatus = data.status || "COMPLETED";
    const shouldCompleteActive =
      typeof data.markCompleted === "boolean"
        ? data.markCompleted
        : requestedStatus === "COMPLETED";

    const hasNextFields =
      (data.nextFollowUpDate !== undefined && data.nextFollowUpDate !== null) ||
      (data.nextFollowUpTime !== undefined && data.nextFollowUpTime !== null);

    // For completed/outcome-logged follow-ups (or whenever an explicit outcome is logged with next-schedule expectation),
    // enforce the centralized outcome-wise date/time policy.
    if (shouldCompleteActive || data.outcome === "CALL_BACK_REQUESTED" || hasNextFields) {
      const outcomeToValidate = data.outcome || "CONNECTED";
      const validation = validateOutcomeSchedulePolicy({
        outcome: outcomeToValidate,
        nextFollowUpDate: data.nextFollowUpDate,
        nextFollowUpTime: data.nextFollowUpTime,
        dealCompletionDate: data.dealCompletionDate,
        dealCompletionTime: data.dealCompletionTime,
      });
      if (!validation.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: validation.message,
          path: [validation.field],
        });
      }
    }

    if (data.leadStatus === "CLOSED" && !(data.closingReason && data.closingReason.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Closing reason is required when setting lead status to CLOSED",
        path: ["closingReason"],
      });
    }
  });

/**
 * Zod schema for incoming HTTP request payload validation.
 */
/**
 * Zod schema for updating follow-up task status.
 */
export const updateTaskStatusSchema = z
  .object({
    status: z.enum(
      ["PENDING", "IN_PROGRESS", "COMPLETED", "CANCELLED", "RESCHEDULED"],
      {
        errorMap: () => ({
          message:
            "Status must be PENDING, IN_PROGRESS, COMPLETED, CANCELLED, or RESCHEDULED",
        }),
      },
    ),
    notes: z
      .string()
      .trim()
      .max(2000, { message: "Notes cannot exceed 2000 characters" })
      .optional(),
    cancellationReason: z.string().trim().optional(),
    followUpDate: z.string().trim().optional(),
    followUpTime: z.string().trim().optional(),
    rescheduledDate: z.string().trim().optional(),
    rescheduledTime: z.string().trim().optional(),
  })
  .refine(
    (data) => {
      if (data.status === "CANCELLED") {
        return Boolean(
          data.cancellationReason && data.cancellationReason.trim(),
        );
      }
      return true;
    },
    {
      message: "Cancellation reason is mandatory when cancelling a task",
      path: ["cancellationReason"],
    },
  )
  .superRefine((data, ctx) => {
    if (data.status === "RESCHEDULED") {
      const date = data.rescheduledDate || data.followUpDate;
      const time = data.rescheduledTime || data.followUpTime;
      const check = validateFutureDateTime({
        rawDate: date,
        rawTime: time,
        dateField: "nextFollowUpDate",
        timeField: "nextFollowUpTime",
      });
      if (!check.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: check.message,
          path: [check.field === "nextFollowUpTime" ? "rescheduledTime" : "rescheduledDate"],
        });
      }
    }
  });

export const checkDuplicateSchema = z
  .object({
    mobile: z.string().trim().optional().or(z.literal("")),
    email: z.string().trim().optional().or(z.literal("")),
  })
  .refine(
    (data) =>
      Boolean(
        (data.mobile && data.mobile.trim().length > 0) ||
          (data.email && data.email.trim().length > 0),
      ),
    {
      message: "Either mobile number or email address is required.",
    },
  );

export const createEnquirySchema = z
  .object({
    name: z
      .string({ required_error: "Enquiry name is required" })
      .trim()
      .min(1, { message: "Enquiry name is required" }),
    mobile: z
      .string({ required_error: "Enquiry mobile number is required" })
      .trim()
      .min(1, { message: "Enquiry mobile number is required" }),
    email: z
      .string()
      .trim()
      .email({ message: "Invalid email address format" })
      .optional()
      .or(z.literal("")),
    projectName: z.string().trim().optional(),
    preferredLocation: z.string().trim().optional(),
    requirement: z.string().trim().optional(),
    budgetMin: z
      .number({ invalid_type_error: "Minimum budget must be a number" })
      .min(0, { message: "Minimum budget cannot be negative" })
      .optional(),
    budgetMax: z
      .number({ invalid_type_error: "Maximum budget must be a number" })
      .min(0, { message: "Maximum budget cannot be negative" })
      .optional(),
    description: z.string().trim().optional(),
    remark: z
      .string()
      .trim()
      .max(2000, { message: "Remark cannot exceed 2000 characters" })
      .optional(),
    source: z.string().trim().max(200).optional(),
    preferredContactMethod: z
      .enum(["CALL", "WHATSAPP", "EMAIL"], {
        errorMap: () => ({
          message: "Preferred contact method must be CALL, WHATSAPP, or EMAIL",
        }),
      })
      .optional(),
    preferredContactTiming: z.string().trim().optional(),
    assignedToId: z.string().trim().optional(),
    allowReEnquiry: z.boolean().optional(),
    previousEnquiryId: z.string().trim().optional(),
    confirmAddToDuplicateData: z.boolean().optional(),
  })
  .refine(
    (data) => {
      if (
        typeof data.budgetMin === "number" &&
        typeof data.budgetMax === "number"
      ) {
        return data.budgetMin <= data.budgetMax;
      }
      return true;
    },
    {
      message: "Minimum budget cannot exceed maximum budget",
      path: ["budgetMin"],
    },
  );

export const updateEnquirySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { message: "Customer name is required" })
    .max(200, { message: "Customer name cannot exceed 200 characters" })
    .optional(),
  email: z
    .union([
      z
        .string()
        .trim()
        .max(254, { message: "Email address cannot exceed 254 characters" })
        .refine(
          (val) =>
            val === "" || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val),
          { message: "Please provide a valid email address" },
        ),
      z.null(),
    ])
    .optional(),
  source: z.string().trim().max(200).nullish(),
  projectName: z.string().trim().nullish(),
  requirement: z.string().trim().nullish(),
  preferredLocation: z.string().trim().nullish(),
  preferredContactTiming: z.string().trim().nullish(),
  budgetMin: z.number().finite().min(0).nullish(),
  budgetMax: z.number().finite().min(0).nullish(),
  remark: z
    .string()
    .trim()
    .max(2000, { message: "Remark cannot exceed 2000 characters" })
    .optional()
    .nullable(),
});

export class EnquiryController {
  constructor(private service: EnquiryService = enquiryService) {}

  /**
   * HTTP POST handler to create an enquiry.
   * Intercepts duplicates, cross-field collisions, and input validation errors.
   */
  create = async (req: Request, res: Response): Promise<Response> => {
    try {
      // 1. Validate payload schema
      const parseResult = createEnquirySchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: messages.join(". "),
        });
      }

      // Convert empty string email to undefined
      const validatedData = parseResult.data;
      const input: CreateEnquiryInput = {
        ...validatedData,
        email: validatedData.email ? validatedData.email : undefined,
      };

      // 2. Delegate to Enquiry Service
      const result = await this.service.createEnquiry(input, req.user);

      // 3. Handle Confirmed Pending Duplicate Added Result (HTTP 201)
      if (result.isDuplicate && result.responseCode === "DUPLICATE_ADDED") {
        return res.status(201).json({
          success: true,
          responseCode: result.responseCode,
          isDuplicate: true,
          isDncRestricted: result.isDncRestricted,
          duplicateType: result.duplicateType,
          message: result.message,
          data: {
            duplicateId: result.duplicateId,
            pendingCount: result.pendingCount,
            responseCode: result.responseCode,
            isDncRestricted: result.isDncRestricted,
            matches: result.matches,
            matchedEnquiries: result.matchedEnquiries,
            ...(result.leadSummary ? { leadSummary: result.leadSummary } : {}),
            ...(result.previousEnquiry
              ? { previousEnquiry: result.previousEnquiry }
              : {}),
          },
        });
      }

      // 4. Handle Duplicate / Conflict / Confirmation Required Result (HTTP 409 Conflict)
      if (result.isDuplicate) {
        return res.status(result.statusCode || 409).json({
          success: false,
          isDuplicate: true,
          responseCode: result.responseCode,
          requiresConfirmation: result.requiresConfirmation,
          isDncRestricted: result.isDncRestricted,
          hasActiveLead: result.hasActiveLead,
          isRedFlag: result.isRedFlag,
          duplicateType: result.duplicateType,
          message: result.message,
          data: {
            matches: result.matches,
            matchedEnquiries: result.matchedEnquiries,
            responseCode: result.responseCode,
            requiresConfirmation: result.requiresConfirmation,
            isDncRestricted: result.isDncRestricted,
            hasActiveLead: result.hasActiveLead,
            isRedFlag: result.isRedFlag,
            ...(result.leadSummary ? { leadSummary: result.leadSummary } : {}),
            ...(result.pendingDuplicate
              ? { pendingDuplicate: result.pendingDuplicate }
              : {}),
            ...(result.crossFieldMatches
              ? { crossFieldMatches: result.crossFieldMatches }
              : {}),
            ...(result.previousEnquiry
              ? { previousEnquiry: result.previousEnquiry }
              : {}),
          },
        });
      }

      // 4. Handle Success Result (HTTP 201 Created)
      return res.status(201).json({
        success: true,
        message: "Enquiry created successfully.",
        data: {
          enquiry: result.enquiry,
        },
      });
    } catch (err: unknown) {
      // 5. Handle Business & Domain Validation Errors from Service (HTTP 400)
      const errorMessage = (err as Error)?.message || "An error occurred";
      const statusCode = (err as any)?.statusCode;
      if (
        statusCode === 403 ||
        errorMessage.includes("Access denied") ||
        errorMessage.includes("Forbidden")
      ) {
        return res.status(403).json({
          success: false,
          error: "Forbidden",
          message: errorMessage,
        });
      }
      if (
        errorMessage.includes("required") ||
        errorMessage.includes("Invalid") ||
        errorMessage.includes("cannot exceed") ||
        errorMessage.includes("not a valid")
      ) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: errorMessage,
        });
      }

      // 6. Safe 500 Internal Server Error (Never exposes stack traces, credentials, or internal details)
      console.error(
        "[EnquiryController] Unexpected error during enquiry creation:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while processing the enquiry.",
      });
    }
  };

  /**
   * HTTP PATCH handler to assign an existing enquiry to an employee.
   * Restricted to ADMIN and MANAGER roles via middleware.
   */
  /**
   * HTTP PATCH handler to update editable lead fields (e.g. remark) within role scope.
   */
  update = async (req: Request, res: Response): Promise<Response> => {
    try {
      res.setHeader?.("X-Lead-Update", "profile-v2");
      const { id: enquiryId } = req.params;
      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const parseResult = updateEnquirySchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: messages.join(". "),
        });
      }
      if (
        !Object.values(parseResult.data).some((value) => value !== undefined)
      ) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message:
            "No editable enquiry fields received. Check the request payload.",
        });
      }
      const result = await this.service.updateEnquiry(
        enquiryId,
        parseResult.data,
        req.user,
      );
      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : result.statusCode === 409
                ? "Conflict"
                : "Validation Error";
        return res.status(result.statusCode).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }
      let saved = result.enquiry;
      const changes = Object.entries(parseResult.data).filter(
        ([key, value]) => key !== "remark" && value !== undefined,
      );
      if (changes.length) {
        const latest = await this.service.getEnquiryById(enquiryId, req.user);
        if (!latest.success || !latest.enquiry) {
          return res.status(latest.statusCode || 500).json({
            success: false,
            error: "Verification failed",
            message: latest.message || "Unable to verify the saved enquiry.",
          });
        }
        const record = latest.enquiry;
        const mismatches = changes.filter(([key, value]) => {
          if (key === "email") {
            const expectedEmail =
              normalizeEmail(typeof value === "string" ? value : null) ?? null;
            const actualEmail =
              normalizeEmail(
                typeof record.email === "string" ? record.email : null,
              ) ?? null;
            return actualEmail !== expectedEmail;
          }
          const expected = value === "" ? null : value;
          return (record[key as keyof typeof record] ?? null) !== expected;
        });
        if (mismatches.length) {
          return res.status(409).json({
            success: false,
            error: "Update mismatch",
            message:
              "Saved values differ for: " +
              mismatches.map(([key]) => key).join(", "),
          });
        }
        saved = record;
      }
      return res.status(200).json({
        success: true,
        message: result.message || "Enquiry updated successfully.",
        data: {
          enquiry: saved,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] update error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while updating the enquiry.",
      });
    }
  };

  assign = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const parseResult = assignEnquirySchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: messages.join(". "),
        });
      }

      const result = await this.service.assignEnquiry(
        enquiryId,
        parseResult.data.assignedToId,
        req.user,
        parseResult.data.reason
          ? { reason: parseResult.data.reason }
          : undefined,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 500
              ? "Internal Server Error"
              : "Validation Error";
        return res.status(result.statusCode).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: "Enquiry successfully assigned.",
        data: {
          enquiry: result.enquiry,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] Unexpected error during enquiry assignment:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while assigning the enquiry.",
      });
    }
  };

  /**
   * HTTP POST handler to add an immutable remark to an enquiry.
   * Authorized for ADMIN, MANAGER, and SALES employees.
   */
  addRemark = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const parseResult = addRemarkSchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: messages.join(". "),
        });
      }

      const result = await this.service.addRemark(
        enquiryId,
        parseResult.data,
        req.user,
      );

      if (!result.success) {
        if (result.requiresConfirmation) {
          return res.status(400).json({
            success: false,
            requiresConfirmation: true,
            error: "Contact Details Detected",
            message: result.message,
            data: {
              detectedTypes: result.detectedTypes,
            },
          });
        }

        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 500
              ? "Internal Server Error"
              : "Validation Error";
        return res.status(result.statusCode).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(201).json({
        success: true,
        message: "Remark added successfully.",
        data: {
          activity: result.activity,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] Unexpected error during remark creation:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while adding the remark.",
      });
    }
  };

  /**
   * HTTP PATCH handler to update enquiry status (ACTIVE <-> CLOSED).
   * Restricted by role (ADMIN, MANAGER for any enquiry; SALES for assigned enquiries).
   */
  changeStatus = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const parseResult = changeStatusSchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: messages.join(". "),
        });
      }

      const result = await this.service.changeStatus(
        enquiryId,
        parseResult.data,
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: result.statusChanged
          ? "Enquiry status updated successfully."
          : "Status unchanged.",
        data: {
          enquiry: result.enquiry,
          statusChanged: result.statusChanged,
          ...(result.activity ? { activity: result.activity } : {}),
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] Unexpected error during status update:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while updating enquiry status.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve paginated activity history for an enquiry.
   * Authorized for ADMIN, MANAGER, and SALES.
   */
  getActivities = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
      const limit = req.query.limit
        ? parseInt(req.query.limit as string, 10)
        : 20;

      if (isNaN(page) || page < 1) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Page must be a positive integer",
        });
      }

      if (isNaN(limit) || limit < 1) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Limit must be a positive integer",
        });
      }

      const result = await this.service.getActivityHistory(
        enquiryId,
        page,
        limit,
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          activities: result.activities,
          pagination: result.pagination,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] Unexpected error during activity history retrieval:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving enquiry activity history.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve paginated enquiries with role-based scoping:
   * ADMIN & MANAGER can view all enquiries; SALES can view only assigned enquiries.
   */
  list = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const rawPage = req.query.page
        ? parseInt(req.query.page as string, 10)
        : 1;
      const rawLimit = req.query.limit
        ? parseInt(req.query.limit as string, 10)
        : 20;
      const page = !isNaN(rawPage) && rawPage > 0 ? rawPage : 1;
      const limit = !isNaN(rawLimit) && rawLimit > 0 ? rawLimit : 20;
      const status = req.query.status as "ACTIVE" | "CLOSED" | undefined;
      const search = req.query.search as string | undefined;
      const completedDeals = req.query.completedDeals as string | undefined;
      const excludeCompletedDeals = req.query.excludeCompletedDeals as
        | string
        | undefined;
      const rejected = req.query.rejected as string | undefined;
      const dealLost = req.query.dealLost as string | undefined;
      const closureType = req.query.closureType as string | undefined;
      const lastFollowUpOutcome =
        typeof req.query.lastFollowUpOutcome === "string" &&
        req.query.lastFollowUpOutcome.trim()
          ? req.query.lastFollowUpOutcome.trim().toUpperCase()
          : undefined;
      const unassigned =
        req.query.unassigned === "true"
          ? true
          : req.query.unassigned === "false"
            ? false
            : undefined;
      const assignedOnly =
        req.query.assignedOnly === "true"
          ? true
          : req.query.assignedOnly === "false"
            ? false
            : undefined;
      const includeSelf = req.query.includeSelf === "true" ? true : undefined;
      const createdByMe = req.query.createdByMe === "true" ? true : undefined;
      const managerLeadsOnly =
        req.query.managerLeadsOnly === "true" ? true : undefined;
      const newLeadsOnly = req.query.newLeadsOnly === "true" ? true : undefined;
      const unassignedReason = req.query.unassignedReason as string | undefined;
      const assignedTo = req.query.assignedTo as string | undefined;
      const excludeAssignedTo = req.query.excludeAssignedTo as
        | string
        | undefined;
      const managerId = req.query.managerId as string | undefined;
      const teamLeaderId =
        typeof req.query.teamLeaderId === "string" &&
        req.query.teamLeaderId.trim()
          ? req.query.teamLeaderId.trim()
          : undefined;
      const project = req.query.project as string | undefined;
      const includeProjects =
        req.query.includeProjects === "true" ? true : undefined;
      const compact =
        typeof req.query.compact === "string" && req.query.compact.trim()
          ? req.query.compact.trim()
          : undefined;
      const rawLeadOrigin =
        typeof req.query.leadOrigin === "string" && req.query.leadOrigin.trim()
          ? req.query.leadOrigin.trim().toUpperCase()
          : undefined;
      const leadOrigin =
        rawLeadOrigin === "MANUAL" || rawLeadOrigin === "AUTOMATION"
          ? rawLeadOrigin
          : undefined;
      const automationProvider =
        typeof req.query.automationProvider === "string" &&
        req.query.automationProvider.trim()
          ? req.query.automationProvider.trim()
          : undefined;
      const automationSearchEngine =
        typeof req.query.automationSearchEngine === "string" &&
        req.query.automationSearchEngine.trim()
          ? req.query.automationSearchEngine.trim()
          : undefined;
      const automationCategory =
        typeof req.query.automationCategory === "string" &&
        req.query.automationCategory.trim()
          ? req.query.automationCategory.trim()
          : undefined;
      const automationLocation =
        typeof req.query.automationLocation === "string" &&
        req.query.automationLocation.trim()
          ? req.query.automationLocation.trim()
          : undefined;
      const automationVerificationStatus =
        typeof req.query.automationVerificationStatus === "string" &&
        req.query.automationVerificationStatus.trim()
          ? req.query.automationVerificationStatus.trim()
          : undefined;
      const fetchedDateFrom =
        typeof req.query.fetchedDateFrom === "string" &&
        req.query.fetchedDateFrom.trim()
          ? req.query.fetchedDateFrom.trim()
          : undefined;
      const fetchedDateTo =
        typeof req.query.fetchedDateTo === "string" &&
        req.query.fetchedDateTo.trim()
          ? req.query.fetchedDateTo.trim()
          : undefined;
      const importedDateFrom =
        typeof req.query.importedDateFrom === "string" &&
        req.query.importedDateFrom.trim()
          ? req.query.importedDateFrom.trim()
          : undefined;
      const importedDateTo =
        typeof req.query.importedDateTo === "string" &&
        req.query.importedDateTo.trim()
          ? req.query.importedDateTo.trim()
          : undefined;
      const rawStage =
        typeof req.query.currentStage === "string"
          ? req.query.currentStage.trim()
          : typeof req.query.stage === "string"
            ? req.query.stage.trim()
            : undefined;
      const currentStage =
        rawStage && rawStage.toUpperCase() !== "ALL" ? rawStage : undefined;
      const rawPipelineStage =
        typeof req.query.pipelineStage === "string"
          ? req.query.pipelineStage.trim()
          : undefined;
      const pipelineStage =
        rawPipelineStage && rawPipelineStage.toUpperCase() !== "ALL"
          ? rawPipelineStage
          : undefined;
      const rawRejectionReason =
        typeof req.query.rejectionReason === "string"
          ? req.query.rejectionReason.trim()
          : undefined;
      const rejectionReason =
        rawRejectionReason && rawRejectionReason.toUpperCase() !== "ALL"
          ? rawRejectionReason
          : undefined;
      const rawSortBy =
        typeof req.query.sortBy === "string"
          ? req.query.sortBy.trim()
          : undefined;
      const sortBy =
        rawSortBy === "updatedAt" ||
        rawSortBy === "createdAt" ||
        rawSortBy === "lastFollowUpAt" ||
        rawSortBy === "importRowNumber"
          ? rawSortBy
          : undefined;
      const rawSortOrder =
        typeof req.query.sortOrder === "string"
          ? req.query.sortOrder.trim().toLowerCase()
          : undefined;
      const sortOrder =
        rawSortOrder === "asc" || rawSortOrder === "desc"
          ? rawSortOrder
          : undefined;
      const rawSortMode =
        typeof req.query.sortMode === "string"
          ? req.query.sortMode.trim().toUpperCase()
          : undefined;
      const sortMode =
        rawSortMode === "MIXED" ||
        rawSortMode === "LATEST" ||
        rawSortMode === "OLDEST" ||
        rawSortMode === "CATEGORY" ||
        rawSortMode === "LOCATION"
          ? rawSortMode
          : undefined;
      const rawDateField =
        typeof req.query.dateField === "string"
          ? req.query.dateField.trim()
          : undefined;
      const dateField =
        rawDateField === "createdAt" ||
        rawDateField === "updatedAt" ||
        rawDateField === "nextFollowUpDate"
          ? rawDateField
          : undefined;
      const startDate =
        typeof req.query.startDate === "string" && req.query.startDate.trim()
          ? req.query.startDate.trim()
          : undefined;
      const endDate =
        typeof req.query.endDate === "string" && req.query.endDate.trim()
          ? req.query.endDate.trim()
          : undefined;

      const period = normalizeDashboardDatePeriod(req.query.period);
      const result = await this.service.listEnquiries(
        {
          page,
          limit,
          status,
          search,
          completedDeals,
          excludeCompletedDeals,
          rejected,
          dealLost,
          closureType,
          lastFollowUpOutcome,
          unassigned,
          assignedOnly,
          includeSelf,
          createdByMe,
          managerLeadsOnly,
          newLeadsOnly,
          unassignedReason,
          ...(period ? { period } : {}),
          assignedTo,
          excludeAssignedTo,
          managerId,
          teamLeaderId,
          project,
          includeProjects,
          compact,
          leadOrigin,
          automationProvider,
          automationSearchEngine,
          automationCategory,
          automationLocation,
          automationVerificationStatus,
          fetchedDateFrom,
          fetchedDateTo,
          importedDateFrom,
          importedDateTo,
          currentStage,
          ...(pipelineStage ? { pipelineStage } : {}),
          ...(rejectionReason ? { rejectionReason } : {}),
          sortBy,
          sortOrder,
          sortMode,
          dateField,
          startDate,
          endDate,
        },
        req.user,
      );

      return res.status(200).json({
        success: true,
        message: "Enquiries retrieved successfully.",
        data: {
          enquiries: result.enquiries,
          pagination: result.pagination,
          ...(result.availableProjects
            ? { availableProjects: result.availableProjects }
            : {}),
          ...(result.unassignedCounts
            ? { unassignedCounts: result.unassignedCounts }
            : {}),
        },
      });
    } catch (err: unknown) {
      if (err instanceof NewLeadEligibilityError || (err as any)?.statusCode === 503) {
        return res.status(503).json({
          success: false,
          error: "Service Unavailable",
          message:
            err instanceof Error
              ? err.message
              : "Unable to verify New Leads follow-up history right now. Please try again.",
        });
      }
      console.error(
        "[EnquiryController] list error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while listing enquiries.",
      });
    }
  };

  /**
   * HTTP POST handler to record a follow-up for an enquiry.
   */
  createFollowUp = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const parseResult = createFollowUpSchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: messages.join(". "),
        });
      }

      const sanitizedFollowUpInput = {
        ...parseResult.data,
        nextFollowUpDate: parseResult.data.nextFollowUpDate ?? undefined,
        nextFollowUpTime: parseResult.data.nextFollowUpTime ?? undefined,
        dealCompletionDate: parseResult.data.dealCompletionDate ?? undefined,
        dealCompletionTime: parseResult.data.dealCompletionTime ?? undefined,
      };
      const result = await this.service.createFollowUp(
        enquiryId,
        sanitizedFollowUpInput,
        req.user,
      );
      if (!result.success && result.statusCode === 409) {
        return res.status(409).json({
          success: false,
          error: "Conflict",
          message: result.message,
        });
      }

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(201).json({
        success: true,
        message: "Follow-up recorded successfully.",
        data: {
          followUp: result.followUp,
          activity: result.activity,
          enquiry: result.enquiry,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] createFollowUp error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while recording the follow-up.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve dynamic dashboard summary data.
   * Scoped by role: SALES agents receive data for their assigned enquiries,
   * while ADMIN and MANAGER receive organization-wide aggregated metrics.
   */
  getFollowUpSchedule = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const rawBucket =
        typeof req.query.bucket === "string"
          ? req.query.bucket.trim().toUpperCase()
          : undefined;
      const bucket =
        rawBucket === "PENDING" ||
        rawBucket === "TODAY" ||
        rawBucket === "FUTURE"
          ? rawBucket
          : undefined;
      const rawStageCategory =
        typeof req.query.stageCategory === "string"
          ? req.query.stageCategory.trim().toUpperCase()
          : undefined;
      const stageCategory =
        rawStageCategory === "CONNECTED" ||
        rawStageCategory === "DETAILS" ||
        rawStageCategory === "MEETING" ||
        rawStageCategory === "SITE_VISIT"
          ? rawStageCategory
          : undefined;
      const rawStageKey =
        typeof req.query.stageKey === "string"
          ? req.query.stageKey.trim().toUpperCase()
          : undefined;
      const stageKey = mapOutcomeToSevenStageKey(rawStageKey) || undefined;
      const rawOutcomeStageKey =
        typeof req.query.outcomeStageKey === "string"
          ? req.query.outcomeStageKey.trim().toUpperCase()
          : undefined;
      const outcomeStageKey =
        mapOutcomeToTenCategoryKey(rawOutcomeStageKey) || undefined;
      const rawStageMode =
        typeof req.query.stageMode === "string"
          ? req.query.stageMode.trim().toLowerCase()
          : undefined;
      const stageMode =
        rawStageMode === "categories" ? ("categories" as const) : undefined;
      if (
        bucket === "FUTURE" &&
        stageMode === "categories" &&
        req.query.outcomeStageKey !== undefined &&
        (!outcomeStageKey ||
          outcomeStageKey === "DEAL_DONE" ||
          outcomeStageKey === "NO_ANSWER" ||
          outcomeStageKey === "CALL_BACK_REQUESTED")
      ) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid current stage for Future Follow-ups",
        });
      }
      const rawActivityKey =
        typeof req.query.activityKey === "string"
          ? req.query.activityKey
          : undefined;
      const activityKey = normalizeFutureActivityKey(rawActivityKey);
      const countsOnly = req.query.countsOnly === "true";
      const includeQualification = req.query.includeQualification === "true";
      const rawClassificationMode =
        typeof req.query.classificationMode === "string"
          ? req.query.classificationMode.trim().toLowerCase()
          : undefined;
      const classificationMode =
        rawClassificationMode === "manager_activity" ||
        rawClassificationMode === "activity"
          ? "manager_activity"
          : "default";
      const period = normalizeDashboardDatePeriod(req.query.period);
      const result = await this.service.getFollowUpSchedule(req.user, {
        ...(period ? { period } : {}),
        bucket,
        stageCategory,
        stageKey,
        outcomeStageKey,
        stageMode,
        activityKey,
        countsOnly,
        includeQualification,
        classificationMode,
      });
      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: "Schedule Error",
          message: result.message || "Failed to retrieve follow-up schedule",
        });
      }
      return res.status(200).json({
        success: true,
        message: "Follow-up schedule retrieved successfully.",
        data: result.data,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getFollowUpSchedule error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving follow-up schedule.",
      });
    }
  };

  private parsePendingOverdueQuery(rawQuery: Request["query"]) {
    const rawStageKey =
      typeof rawQuery.stageKey === "string"
        ? rawQuery.stageKey.trim().toUpperCase()
        : "";
    const validStageKeys = new Set([
      "CONNECTED",
      "DETAILS_SHARED",
      "MEETING_SCHEDULED",
      "MEETING_DONE",
      "SITE_VISIT_PLANNED",
      "SITE_VISIT_COMPLETED",
      "NEGOTIATION",
    ]);
    const stageKey = validStageKeys.has(rawStageKey)
      ? (rawStageKey as any)
      : undefined;
    const agentId =
      typeof rawQuery.agentId === "string" && rawQuery.agentId.trim()
        ? rawQuery.agentId.trim()
        : undefined;
    const search =
      typeof rawQuery.search === "string" && rawQuery.search.trim()
        ? rawQuery.search.trim()
        : undefined;
    const page = rawQuery.page ? parseInt(rawQuery.page as string, 10) : 1;
    const limit = rawQuery.limit ? parseInt(rawQuery.limit as string, 10) : 20;
    return { stageKey, agentId, search, page, limit };
  }

  /**
   * GET /api/v1/enquiries/follow-ups/manager-pending
   * Returns overdue incomplete follow-ups (oldest missed first) plus 9-stage Sales Agent breakdown.
   */
  getManagerPendingFollowUps = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      if (
        req.user.role !== "MANAGER" &&
        req.user.role !== "TEAM_LEADER" &&
        req.user.role !== "ADMIN"
      ) {
        return res.status(403).json({
          success: false,
          error: "Forbidden",
          message:
            "Access denied: Pending Follow-ups breakdown is restricted to Managers, Team Leaders, and Admins",
        });
      }

      const parsedQuery = this.parsePendingOverdueQuery(req.query);
      const result = await this.service.getManagerPendingFollowUps(
        req.user,
        parsedQuery,
      );

      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: result.statusCode === 403 ? "Forbidden" : "Schedule Error",
          message:
            result.message || "Failed to retrieve manager pending follow-ups",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Manager pending follow-ups retrieved successfully.",
        data: result.data,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getManagerPendingFollowUps error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving manager pending follow-ups.",
      });
    }
  };

  /**
   * GET /api/v1/enquiries/follow-ups/pending-overdue
   * Shared role-scoped endpoint for SALES, MANAGER, and ADMIN using identical classification rules.
   */
  getPendingOverdueFollowUps = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      if (
        req.user.role !== "ADMIN" &&
        req.user.role !== "MANAGER" &&
        req.user.role !== "TEAM_LEADER" &&
        req.user.role !== "SALES"
      ) {
        return res.status(403).json({
          success: false,
          error: "Forbidden",
          message: "Access denied: Unauthorized role for Pending Follow-ups",
        });
      }

      const parsedQuery = this.parsePendingOverdueQuery(req.query);
      const result = await this.service.getPendingOverdueFollowUps(
        req.user,
        parsedQuery,
      );

      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: result.statusCode === 403 ? "Forbidden" : "Schedule Error",
          message: result.message || "Failed to retrieve pending follow-ups",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Pending overdue follow-ups retrieved successfully.",
        data: result.data,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getPendingOverdueFollowUps error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving pending follow-ups.",
      });
    }
  };

  /**
   * GET /api/v1/enquiries/qualification/journey-overview
   * Returns Customer Journey milestone distribution (10%, 20%, 30%, 40%, 60%, 100%)
   * by Hot / Possible classification plus role-scoped paginated active qualified prospects.
   */
  getLeadQualificationOverview = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      if (
        req.user.role !== "ADMIN" &&
        req.user.role !== "MANAGER" &&
        req.user.role !== "TEAM_LEADER" &&
        req.user.role !== "SALES"
      ) {
        return res.status(403).json({
          success: false,
          error: "Forbidden",
          message: "Access denied: Unauthorized role for Lead Qualification",
        });
      }

      const rawCategory =
        typeof req.query.category === "string"
          ? req.query.category.trim().toUpperCase()
          : "";
      const category =
        rawCategory === "HOT" ||
        rawCategory === "WARM" ||
        rawCategory === "COLD" ||
        rawCategory === "COMPLETED"
          ? (rawCategory as "HOT" | "WARM" | "COLD" | "COMPLETED")
          : undefined;
      const rawPriority =
        typeof req.query.priority === "string"
          ? req.query.priority.trim().toUpperCase()
          : "";
      const priority =
        rawPriority === "HOT" || rawPriority === "POSSIBLE"
          ? (rawPriority as "HOT" | "POSSIBLE")
          : undefined;
      const rawPct =
        typeof req.query.journeyProgress === "string"
          ? req.query.journeyProgress.trim()
          : "";
      const parsedPct = rawPct !== "" ? parseInt(rawPct, 10) : NaN;
      const validPcts = new Set([0, 5, 10, 20, 30, 40, 50, 60, 80, 100]);
      const journeyProgress =
        !isNaN(parsedPct) && validPcts.has(parsedPct) ? parsedPct : undefined;
      const rawMatrixPct =
        typeof req.query.matrixProgress === "string"
          ? req.query.matrixProgress.trim()
          : "";
      const parsedMatrixPct =
        rawMatrixPct !== "" ? parseInt(rawMatrixPct, 10) : NaN;
      const validMatrixPcts = new Set([0, 5, 10, 20, 30, 40, 50, 60, 80, 100]);
      const matrixProgress =
        !isNaN(parsedMatrixPct) && validMatrixPcts.has(parsedMatrixPct)
          ? parsedMatrixPct
          : undefined;
      const search =
        typeof req.query.search === "string" && req.query.search.trim()
          ? req.query.search.trim()
          : undefined;
      const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
      const limit = req.query.limit
        ? parseInt(req.query.limit as string, 10)
        : 20;
      const period = normalizeDashboardDatePeriod(req.query.period);
      const newLeadsPeriod = normalizeDashboardDatePeriod(
        req.query.newLeadsPeriod,
      );

      const result = await this.service.getLeadQualificationOverview(req.user, {
        category,
        priority,
        journeyProgress,
        matrixProgress,
        search,
        page,
        limit,
        period,
        newLeadsPeriod,
      });

      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error:
            result.statusCode === 403 ? "Forbidden" : "Qualification Error",
          message:
            result.message || "Failed to retrieve Lead Qualification overview",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Lead Qualification overview retrieved successfully.",
        data: result.data,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getLeadQualificationOverview error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving Lead Qualification overview.",
      });
    }
  };

  countCreatedLeads = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    const agent = req.query.agent;
    const period = normalizeDashboardDatePeriod(req.query.period);
    if (
      typeof agent !== "string" ||
      !Types.ObjectId.isValid(agent) ||
      !period
    ) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid agent or period" });
    }
    try {
      const total = await this.service.countCreatedLeads(agent, period);
      return res.json({ success: true, data: { total } });
    } catch {
      return res
        .status(500)
        .json({ success: false, message: "Unable to count leads" });
    }
  };

  getDashboardSummary = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const period = normalizeDashboardDatePeriod(req.query.period);
      const result = await this.service.getDashboardSummary(
        req.user,
        period ? { period } : undefined,
      );

      if (!result.success) {
        return res.status(result.statusCode || 500).json({
          success: false,
          error: "Dashboard Error",
          message: result.message || "Failed to retrieve dashboard summary",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Dashboard summary retrieved successfully.",
        data: result.data,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getDashboardSummary error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving dashboard summary.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve all recorded follow-ups for an enquiry.
   */
  getFollowUps = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const result = await this.service.getFollowUps(enquiryId, req.user);

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          followUps: result.followUps,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getFollowUps error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while retrieving follow-ups.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve a single enquiry with full details.
   * Scoped by role: SALES agents can only view their assigned enquiries.
   */
  /**
   * HTTP PATCH handler to update the status of a specific follow-up task.
   */
  updateTaskStatus = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId, taskId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      if (!taskId || !Types.ObjectId.isValid(taskId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid task ID: must be a valid MongoDB ObjectId",
        });
      }

      const parseResult = updateTaskStatusSchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: messages.join(". "),
        });
      }

      const result = await this.service.updateTaskStatus(
        enquiryId,
        taskId,
        parseResult.data,
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: result.message || "Task status updated successfully",
        data: {
          task: result.task,
          activity: result.activity,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] updateTaskStatus error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while updating task status.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve finalized property deals.
   * Path: GET /api/v1/enquiries/completed-deals
   */
  listCompletedDeals = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const page = req.query.page
        ? parseInt(req.query.page as string, 10)
        : undefined;
      const limit = req.query.limit
        ? parseInt(req.query.limit as string, 10)
        : undefined;
      const search = req.query.search as string | undefined;

      const result = await this.service.listCompletedDeals(
        { page, limit, search },
        req.user,
      );
      return res.status(200).json({
        ...result,
        message: "Completed deals retrieved successfully.",
        data: result,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] listCompletedDeals error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while listing completed deals.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve duplicate records.
   * Path: GET /api/v1/enquiries/duplicates
   */
  getDuplicates = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const page = req.query.page
        ? parseInt(req.query.page as string, 10)
        : undefined;
      const limit = req.query.limit
        ? parseInt(req.query.limit as string, 10)
        : undefined;
      const search = req.query.search as string | undefined;
      const matchReason = req.query.matchReason as string | undefined;
      const includeBulk =
        req.query.includeBulk !== undefined
          ? req.query.includeBulk === "true"
          : undefined;
      const source = req.query.source as string | undefined;
      const category = (req.query.category || req.query.status) as
        | string
        | undefined;

      const result = await this.service.getDuplicateRecords(
        { page, limit, search, matchReason, includeBulk, source, category },
        req.user,
      );
      return res.status(200).json({
        success: true,
        message: "Duplicate records retrieved successfully.",
        data: result,
        ...result,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getDuplicates error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while fetching duplicate records.",
      });
    }
  };

  /**
   * HTTP POST handler for read-only blur/debounce duplicate pre-check.
   * Path: POST /api/v1/enquiries/duplicates/check
   */
  checkDuplicates = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const parseResult = checkDuplicateSchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: parseResult.error.issues.map((i) => i.message).join(". "),
        });
      }

      const result = await this.service.checkDuplicateBeforeSave(
        parseResult.data,
        req.user,
      );

      if (!result.isDuplicate) {
        return res.status(200).json({
          success: true,
          isDuplicate: false,
          isDncRestricted: result.isDncRestricted,
          message: result.message,
          data: result,
        });
      }

      return res.status(200).json({
        success: true,
        isDuplicate: true,
        responseCode: result.responseCode,
        requiresConfirmation: result.requiresConfirmation,
        isDncRestricted: result.isDncRestricted,
        hasActiveLead: result.hasActiveLead,
        isRedFlag: result.isRedFlag,
        duplicateType: result.duplicateType,
        message: result.message,
        data: result,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] checkDuplicates error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while checking duplicate enquiries.",
      });
    }
  };

  /**
   * HTTP POST handler to explicitly confirm and add an inactive / DNC enquiry attempt to Duplicate Data.
   * Path: POST /api/v1/enquiries/duplicates/confirm
   */
  confirmAddDuplicate = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const parseResult = createEnquirySchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: parseResult.error.issues.map((i) => i.message).join(". "),
        });
      }

      const validatedData = parseResult.data;
      const input: CreateEnquiryInput = {
        ...validatedData,
        email: validatedData.email ? validatedData.email : undefined,
        confirmAddToDuplicateData: true,
      };

      const result = await this.service.confirmAddToDuplicateData(
        input,
        req.user,
      );

      if (result.isDuplicate && result.responseCode === "DUPLICATE_ADDED") {
        return res.status(201).json({
          success: true,
          responseCode: result.responseCode,
          isDuplicate: true,
          isDncRestricted: result.isDncRestricted,
          duplicateType: result.duplicateType,
          message: result.message,
          data: {
            duplicateId: result.duplicateId,
            pendingCount: result.pendingCount,
            responseCode: result.responseCode,
            isDncRestricted: result.isDncRestricted,
            matches: result.matches,
            matchedEnquiries: result.matchedEnquiries,
            ...(result.leadSummary ? { leadSummary: result.leadSummary } : {}),
            ...(result.previousEnquiry
              ? { previousEnquiry: result.previousEnquiry }
              : {}),
          },
        });
      }

      if (result.isDuplicate) {
        return res.status(result.statusCode || 409).json({
          success: false,
          isDuplicate: true,
          responseCode: result.responseCode,
          requiresConfirmation: result.requiresConfirmation,
          isDncRestricted: result.isDncRestricted,
          hasActiveLead: result.hasActiveLead,
          isRedFlag: result.isRedFlag,
          duplicateType: result.duplicateType,
          message: result.message,
          data: result,
        });
      }

      return res.status(201).json({
        success: true,
        message: "Enquiry created successfully.",
        data: { enquiry: result.enquiry },
      });
    } catch (err: unknown) {
      const errorMessage = (err as Error)?.message || "An error occurred";
      if (
        errorMessage.includes("required") ||
        errorMessage.includes("Invalid") ||
        errorMessage.includes("cannot exceed") ||
        errorMessage.includes("not a valid")
      ) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: errorMessage,
        });
      }
      console.error(
        "[EnquiryController] confirmAddDuplicate error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while confirming duplicate enquiry entry.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve quick total duplicate count.
   * Path: GET /api/v1/enquiries/duplicates/count
   */
  getDuplicatesCount = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const includeBulk = req.query.includeBulk === "true";
      const source = req.query.source as string | undefined;
      const category = (req.query.category as string | undefined) || "PENDING";
      const count = await this.service.getDuplicateCount(req.user, {
        includeBulk,
        source,
        category,
      });
      return res.status(200).json({
        success: true,
        count,
        data: {
          totalCount: count,
          count,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getDuplicatesCount error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while counting duplicates.",
      });
    }
  };

  /**
   * HTTP GET handler for direct single duplicate record access with strict backend authorization.
   * Path: GET /api/v1/enquiries/duplicates/:id
   */
  getDuplicateById = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const { id: duplicateId } = req.params;
      if (!duplicateId || !Types.ObjectId.isValid(duplicateId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid duplicateId: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.getDuplicateRecordById(
        duplicateId,
        req.user,
      );

      if (!result.success) {
        return res.status(result.statusCode || 403).json({
          success: false,
          error:
            result.error ||
            (result.statusCode === 404
              ? "Not Found"
              : result.statusCode === 400
                ? "Validation Error"
                : "Forbidden"),
          message:
            result.message ||
            "Access denied: You do not have permission to view this duplicate record.",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Duplicate record retrieved successfully.",
        data: {
          duplicateRecord: result.duplicateRecord,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getDuplicateById error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving the duplicate record.",
      });
    }
  };

  /**
   * HTTP POST handler to reopen a duplicate enquiry record as a new linked lead.
   * Path: POST /api/v1/enquiries/duplicates/reopen
   */
  reopenDuplicate = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const parseResult = reopenDuplicateSchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: messages.join(". "),
        });
      }

      const { duplicateId, assignedToId } = parseResult.data;
      if (!Types.ObjectId.isValid(duplicateId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid duplicateId: must be a valid MongoDB ObjectId",
        });
      }

      if (assignedToId && !Types.ObjectId.isValid(assignedToId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid assignedToId: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.reopenDuplicateAsNewLead(
        { duplicateId, assignedToId },
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.error ||
          (result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : result.statusCode === 409
                ? "Conflict"
                : result.statusCode === 400
                  ? "Validation Error"
                  : "Internal Server Error");

        return res.status(result.statusCode).json({
          success: false,
          error: errorTitle,
          responseCode: result.responseCode,
          message: result.message,
          ...(result.existingLeadId ||
          result.reopenedEnquiryId ||
          result.leadSummary ||
          result.responseCode
            ? {
                data: {
                  ...(result.responseCode
                    ? { responseCode: result.responseCode }
                    : {}),
                  ...(result.existingLeadId
                    ? { existingLeadId: result.existingLeadId }
                    : {}),
                  ...(result.reopenedEnquiryId
                    ? { reopenedEnquiryId: result.reopenedEnquiryId }
                    : {}),
                  ...(result.leadSummary
                    ? { leadSummary: result.leadSummary }
                    : {}),
                  ...(typeof result.hasActiveLead === "boolean"
                    ? { hasActiveLead: result.hasActiveLead }
                    : {}),
                },
              }
            : {}),
        });
      }

      return res.status(result.statusCode || 201).json({
        success: true,
        responseCode: result.responseCode || "DUPLICATE_REOPENED",
        message: result.message,
        data: result.data,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] reopenDuplicate error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while reopening the duplicate enquiry.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve team performance metrics.
   * Path: GET /api/v1/enquiries/team
   */
  getTeam = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const period = normalizeDashboardDatePeriod(req.query.period);
      const result = await this.service.getTeamPerformance(
        req.user,
        period ? { period } : undefined,
      );
      if (!result.success) {
        return res.status(result.statusCode || 400).json({
          success: false,
          error: result.statusCode === 403 ? "Forbidden" : "Bad Request",
          message: result.message,
        });
      }
      return res.status(200).json({
        ...result,
        message: "Team performance retrieved successfully.",
        data: result,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getTeam error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving team performance.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve agent-specific filtered drilldown records
   * for the Manager Dashboard -> Sales Team Workload Snapshot table.
   * GET /api/v1/enquiries/team/:agentId/workload-records
   */
  getTeamMemberWorkloadRecords = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
    try {
      if (!req.user) {
        res
          .status(401)
          .json({ success: false, message: "Authentication required" });
        return;
      }

      const VALID_CATEGORIES = [
        "ACTIVE_LEADS",
        "TODAY_LEADS",
        "FOLLOW_UP_STAGE",
        "MEETING_STAGE",
        "SITE_VISIT_STAGE",
        "PENDING_TASKS",
        "FUTURE_TASKS",
        "COMPLETED_DEALS",
        "REJECTED_LOST",
      ] as const;
      const rawCategory = String(req.query.category || "")
        .trim()
        .toUpperCase();
      if (
        !VALID_CATEGORIES.includes(
          rawCategory as (typeof VALID_CATEGORIES)[number],
        )
      ) {
        res.status(400).json({
          success: false,
          message:
            "Invalid workload category. Expected one of: ACTIVE_LEADS, TODAY_LEADS, FOLLOW_UP_STAGE, MEETING_STAGE, SITE_VISIT_STAGE, PENDING_TASKS, FUTURE_TASKS, COMPLETED_DEALS, REJECTED_LOST",
        });
        return;
      }

      const rawStageKey = req.query.stageKey
        ? String(req.query.stageKey).trim().toUpperCase()
        : undefined;
      const mappedStageKey = rawStageKey
        ? mapOutcomeToTenCategoryKey(rawStageKey)
        : undefined;
      if (rawStageKey && !mappedStageKey) {
        res.status(400).json({
          success: false,
          message: "Invalid stageKey filter value",
        });
        return;
      }

      const pageNum = req.query.page !== undefined ? Number(req.query.page) : 1;
      const limitNum =
        req.query.limit !== undefined ? Number(req.query.limit) : 10;

      const result = await this.service.getTeamMemberWorkloadRecords(
        req.user,
        String(req.params.agentId || ""),
        {
          category: rawCategory as (typeof VALID_CATEGORIES)[number],
          search: req.query.search ? String(req.query.search) : undefined,
          stage: req.query.stage ? String(req.query.stage) : undefined,
          stageKey: mappedStageKey || undefined,
          project: req.query.project ? String(req.query.project) : undefined,
          purpose: req.query.purpose ? String(req.query.purpose) : undefined,
          taskStatus: req.query.taskStatus
            ? String(req.query.taskStatus)
            : undefined,
          outcome: req.query.outcome ? String(req.query.outcome) : undefined,
          closureType: req.query.closureType
            ? String(req.query.closureType)
            : undefined,
          period: normalizeDashboardDatePeriod(req.query.period),
          page: Number.isFinite(pageNum) ? pageNum : 1,
          limit: Number.isFinite(limitNum) ? limitNum : 10,
        },
      );

      res
        .status(result.statusCode || (result.success ? 200 : 400))
        .json(result);
    } catch (err) {
      console.error(
        "[EnquiryController] getTeamMemberWorkloadRecords error:",
        err,
      );
      res.status(500).json({
        success: false,
        message: "Internal server error fetching agent workload records",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve team-wide filtered KPI drilldown records
   * across all active sales agents in the Manager's team.
   * GET /api/v1/enquiries/team/workload-records
   */
  getTeamWorkloadRecords = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
    try {
      if (!req.user) {
        res
          .status(401)
          .json({ success: false, message: "Authentication required" });
        return;
      }

      const VALID_CATEGORIES = [
        "ACTIVE_LEADS",
        "TODAY_LEADS",
        "FOLLOW_UP_STAGE",
        "MEETING_STAGE",
        "SITE_VISIT_STAGE",
        "PENDING_TASKS",
        "FUTURE_TASKS",
        "COMPLETED_DEALS",
        "REJECTED_LOST",
      ] as const;
      const rawCategory = String(req.query.category || "")
        .trim()
        .toUpperCase();
      if (
        !VALID_CATEGORIES.includes(
          rawCategory as (typeof VALID_CATEGORIES)[number],
        )
      ) {
        res.status(400).json({
          success: false,
          message:
            "Invalid workload category. Expected one of: ACTIVE_LEADS, TODAY_LEADS, FOLLOW_UP_STAGE, MEETING_STAGE, SITE_VISIT_STAGE, PENDING_TASKS, FUTURE_TASKS, COMPLETED_DEALS, REJECTED_LOST",
        });
        return;
      }

      const rawStageKey = req.query.stageKey
        ? String(req.query.stageKey).trim().toUpperCase()
        : undefined;
      const mappedStageKey = rawStageKey
        ? mapOutcomeToTenCategoryKey(rawStageKey)
        : undefined;
      if (rawStageKey && !mappedStageKey) {
        res.status(400).json({
          success: false,
          message: "Invalid stageKey filter value",
        });
        return;
      }

      const pageNum = req.query.page !== undefined ? Number(req.query.page) : 1;
      const limitNum =
        req.query.limit !== undefined ? Number(req.query.limit) : 10;

      const result = await this.service.getTeamWorkloadRecords(req.user, {
        category: rawCategory as (typeof VALID_CATEGORIES)[number],
        agentId: req.query.agentId ? String(req.query.agentId) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
        stage: req.query.stage ? String(req.query.stage) : undefined,
        stageKey: mappedStageKey || undefined,
        project: req.query.project ? String(req.query.project) : undefined,
        purpose: req.query.purpose ? String(req.query.purpose) : undefined,
        taskStatus: req.query.taskStatus
          ? String(req.query.taskStatus)
          : undefined,
        outcome: req.query.outcome ? String(req.query.outcome) : undefined,
        closureType: req.query.closureType
          ? String(req.query.closureType)
          : undefined,
        period: normalizeDashboardDatePeriod(req.query.period),
        page: Number.isFinite(pageNum) ? pageNum : 1,
        limit: Number.isFinite(limitNum) ? limitNum : 10,
      });

      res
        .status(result.statusCode || (result.success ? 200 : 400))
        .json(result);
    } catch (err) {
      console.error("[EnquiryController] getTeamWorkloadRecords error:", err);
      res.status(500).json({
        success: false,
        message: "Internal server error fetching team workload records",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve team roster with assignment status.
   * Path: GET /api/v1/enquiries/team/roster
   */
  getTeamRoster = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const result = await this.service.getTeamRoster(req.user);
      if (!result.success) {
        return res.status(result.statusCode || 400).json({
          success: false,
          error: result.statusCode === 403 ? "Forbidden" : "Bad Request",
          message: result.message,
        });
      }
      return res.status(200).json({
        ...result,
        data: {
          agents: result.agents || [],
          ...(Array.isArray(result.teamLeaders)
            ? { teamLeaders: result.teamLeaders }
            : {}),
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getTeamRoster error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while retrieving team roster.",
      });
    }
  };

  /**
   * HTTP POST handler to assign an agent to a team.
   * Path: POST /api/v1/enquiries/team/assign
   */
  assignAgentToTeam = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const { agentId, initialLeadIds, supervisorId } = req.body;
      if (!agentId || !Types.ObjectId.isValid(agentId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Valid agent ID is required",
        });
      }
      if (
        supervisorId !== undefined &&
        supervisorId !== null &&
        supervisorId !== "" &&
        !Types.ObjectId.isValid(supervisorId)
      ) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Valid supervisor ID is required",
        });
      }
      if (initialLeadIds !== undefined && !Array.isArray(initialLeadIds)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "initialLeadIds must be an array of valid lead IDs",
        });
      }
      const result = await this.service.assignAgentToTeam(
        req.user,
        agentId,
        initialLeadIds,
        supervisorId,
      );
      if (!result.success) {
        const errorTitle =
          result.statusCode === 409
            ? "Conflict"
            : result.statusCode === 403
              ? "Forbidden"
              : "Bad Request";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }
      return res.status(200).json(result);
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] assignAgentToTeam error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while assigning agent to team.",
      });
    }
  };

  /**
   * HTTP PATCH handler to activate or deactivate team membership.
   * Path: PATCH /api/v1/enquiries/team/members/:agentId/status
   */
  updateTeamMemberStatus = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const { agentId } = req.params;
      if (!agentId || !Types.ObjectId.isValid(agentId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Valid agent ID is required",
        });
      }
      const isTeamActive =
        req.body.isTeamActive !== undefined
          ? Boolean(req.body.isTeamActive)
          : Boolean(req.body.isActive);
      const result = await this.service.updateTeamMemberStatus(
        req.user,
        agentId,
        isTeamActive,
      );
      if (!result.success) {
        return res.status(result.statusCode || 400).json({
          success: false,
          error: result.statusCode === 403 ? "Forbidden" : "Bad Request",
          message: result.message,
        });
      }
      return res.status(200).json(result);
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] updateTeamMemberStatus error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while updating team member status.",
      });
    }
  };

  /**
   * HTTP POST handler to safely remove a Sales Agent from the team,
   * preserving user/lead history and transferring active leads to a selected teammate or Manager pool.
   * Path: POST /api/v1/enquiries/team/members/:agentId/remove
   */
  removeTeamMember = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const { agentId } = req.params;
      if (!agentId || !Types.ObjectId.isValid(agentId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Valid agent ID is required",
        });
      }

      const reassignToAgentId =
        typeof req.body?.reassignToAgentId === "string"
          ? req.body.reassignToAgentId
          : undefined;
      const reason =
        typeof req.body?.reason === "string" ? req.body.reason : undefined;

      const result = await this.service.removeTeamMember(req.user, agentId, {
        reassignToAgentId,
        reason,
      });

      if (!result.success) {
        return res.status(result.statusCode || 400).json({
          success: false,
          error:
            result.statusCode === 403
              ? "Forbidden"
              : result.statusCode === 404
                ? "Not Found"
                : "Bad Request",
          message: result.message,
        });
      }

      return res.status(200).json(result);
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] removeTeamMember error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while removing team member.",
      });
    }
  };

  /**
   * HTTP POST handler to batch assign multiple enquiries.
   * Path: POST /api/v1/enquiries/bulk-assign
   */
  bulkAssign = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      const { enquiryIds, assignedTo, assignedToId, method } = req.body;
      const targetAgentId = assignedToId || assignedTo;
      const assignMethod: "MANUAL" | "ROUND_ROBIN" =
        method === "ROUND_ROBIN" ? "ROUND_ROBIN" : "MANUAL";

      if (!Array.isArray(enquiryIds) || enquiryIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Enquiry IDs array cannot be empty",
        });
      }
      if (
        assignMethod === "MANUAL" &&
        (!targetAgentId || !Types.ObjectId.isValid(targetAgentId))
      ) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Valid assignedTo user ID is required",
        });
      }
      if (targetAgentId && !Types.ObjectId.isValid(targetAgentId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid assignedTo user ID format",
        });
      }
      const result = await this.service.bulkAssignEnquiries(
        enquiryIds,
        { assignedToId: targetAgentId, method: assignMethod },
        req.user,
      );
      if (!result.success) {
        return res.status(result.statusCode || 400).json({
          success: false,
          error: result.statusCode === 403 ? "Forbidden" : "Bad Request",
          message: result.message,
        });
      }
      return res.status(200).json(result);
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] bulkAssign error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred during bulk assignment.",
      });
    }
  };

  /**
   * HTTP PATCH handler to record lead rejection / lost status.
   * Path: PATCH /api/v1/enquiries/:id/reject
   */
  rejectLead = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }
      const result = await this.service.rejectEnquiry(
        enquiryId,
        req.body,
        req.user,
      );
      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }
      return res.status(200).json(result);
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] rejectLead error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while rejecting the lead.",
      });
    }
  };

  /**
   * REQ-36: HTTP PATCH handler to record Deal Lost status.
   * Path: PATCH /api/v1/enquiries/:id/deal-lost
   */
  markDealLost = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }
      const result = await this.service.markDealLost(
        enquiryId,
        req.body,
        req.user,
      );
      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }
      return res.status(200).json(result);
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] markDealLost error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while marking the deal as lost.",
      });
    }
  };

  /**
   * HTTP PATCH handler to record lead qualification scoring.
   * Path: PATCH /api/v1/enquiries/:id/qualification
   */
  qualifyLead = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }
      const result = await this.service.qualifyLead(
        enquiryId,
        req.body,
        req.user,
      );
      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }
      return res.status(200).json(result);
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] qualifyLead error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while qualifying lead.",
      });
    }
  };

  /**
   * DELETE /api/v1/enquiries/:id
   * Deletes an enquiry. Only ADMIN can delete leads (cannot delete DEAL_DONE leads).
   */
  deleteEnquiry = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required.",
        });
      }

      const { id } = req.params;
      const result = await this.service.deleteEnquiry(id, req.user);

      if (!result.success) {
        const errorType =
          result.statusCode === 403
            ? "Forbidden"
            : result.statusCode === 404
              ? "Not Found"
              : result.statusCode === 400
                ? "Validation Error"
                : "Internal Server Error";

        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorType,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: result.message,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] deleteEnquiry error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while deleting the lead.",
      });
    }
  };

  getById = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.getEnquiryById(enquiryId, req.user);

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          enquiry: result.enquiry,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getById error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while retrieving the enquiry.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve role-scoped Managers, Team Leaders, and Sales Agents
   * from the authoritative employee directory for dashboard hierarchy filtering.
   * Includes active employees even when they currently have zero assigned leads.
   */
  getHierarchyFilterOptions = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const data = await this.service.getHierarchyFilterOptions(req.user);
      return res.status(200).json({
        success: true,
        message: "Hierarchy filter options retrieved successfully.",
        data,
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getHierarchyFilterOptions error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "InternalServerError",
        message: "Unable to load hierarchy filter options.",
      });
    }
  };

  /**
   * HTTP GET handler to retrieve active CRM manager accounts for meeting/site visit selection.
   */
  getManagers = async (_req: Request, res: Response): Promise<Response> => {
    try {
      const result = await this.service.getActiveManagers();
      return res.status(200).json({
        success: true,
        data: {
          managers: result.managers,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getManagers error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving manager accounts.",
      });
    }
  };

  /**
   * HTTP PATCH handler to record a sequential workflow step with persistence.
   */
  saveWorkflowStep = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const step = req.body?.step;
      if (
        !step ||
        !["FOLLOW_UP", "MEETING_PLAN", "SITE_VISIT_PLAN", "DEAL_DONE"].includes(
          step,
        )
      ) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message:
            "Valid workflow step (FOLLOW_UP, MEETING_PLAN, SITE_VISIT_PLAN, DEAL_DONE) is required",
        });
      }

      const result = await this.service.saveWorkflowStep(
        enquiryId,
        req.body,
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: `Workflow step ${step} saved successfully.`,
        data: {
          enquiry: result.enquiry,
          activity: result.activity,
          followUp: result.followUp,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] saveWorkflowStep error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while saving the workflow step.",
      });
    }
  };

  /**
   * REQ-31: HTTP PATCH handler to cancel a scheduled meeting plan.
   * Path: PATCH /api/v1/enquiries/:id/meeting/cancel
   */
  cancelMeetingPlan = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.cancelMeetingPlan(
        enquiryId,
        req.body,
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: "Meeting plan cancelled successfully.",
        data: {
          enquiry: result.enquiry,
          activity: result.activity,
          followUp: result.followUp,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] cancelMeetingPlan error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while cancelling the meeting plan.",
      });
    }
  };

  /**
   * REQ-31: HTTP PATCH handler to cancel a scheduled site visit plan.
   * Path: PATCH /api/v1/enquiries/:id/site-visit/cancel
   */
  cancelSiteVisitPlan = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.cancelSiteVisitPlan(
        enquiryId,
        req.body,
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: "Site visit plan cancelled successfully.",
        data: {
          enquiry: result.enquiry,
          activity: result.activity,
          followUp: result.followUp,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] cancelSiteVisitPlan error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while cancelling the site visit plan.",
      });
    }
  };

  /**
   * REQ-38: HTTP PATCH handler to enable Do Not Contact (DNC) restriction.
   * Path: PATCH /api/v1/enquiries/:id/do-not-contact/enable
   */
  enableDoNotContact = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.enableDoNotContact(
        enquiryId,
        req.body,
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: result.message,
        data: {
          enquiry: result.enquiry,
          dncRecord: result.dncRecord,
          cancelledTasksCount: result.cancelledTasksCount,
          affectedEnquiriesCount: result.affectedEnquiriesCount,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] enableDoNotContact error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while enabling Do Not Contact restriction.",
      });
    }
  };

  /**
   * REQ-38: HTTP PATCH handler to revoke Do Not Contact (DNC) restriction.
   * Path: PATCH /api/v1/enquiries/:id/do-not-contact/revoke
   */
  revokeDoNotContact = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.revokeDoNotContact(
        enquiryId,
        req.body,
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: result.message,
        data: {
          enquiry: result.enquiry,
          dncRecord: result.dncRecord,
          affectedEnquiriesCount: result.affectedEnquiriesCount,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] revokeDoNotContact error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while revoking Do Not Contact restriction.",
      });
    }
  };

  /**
   * REQ-38: HTTP GET handler to fetch Do Not Contact (DNC) status for an enquiry.
   * Path: GET /api/v1/enquiries/:id/do-not-contact
   */
  getDoNotContactStatus = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.getDoNotContactStatus(
        enquiryId,
        req.user,
      );

      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          isDoNotContact: result.isDoNotContact,
          normalizedMobile: result.normalizedMobile,
          details: result.details,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getDoNotContactStatus error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while retrieving Do Not Contact status.",
      });
    }
  };

  /**
   * POST /api/v1/enquiries/:id/quick-activity
   * Records a 1-click call attempt / interaction outcome and triggers hierarchical reporting.
   */
  logQuickActivity = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.logQuickActivity(
        enquiryId,
        req.body || {},
        req.user,
      );
      if (!result.success && result.statusCode === 409) {
        return res.status(409).json({
          success: false,
          error: "Conflict",
          message: result.message,
        });
      }
      if (!result.success) {
        const errorTitle =
          result.statusCode === 404
            ? "Not Found"
            : result.statusCode === 403
              ? "Forbidden"
              : "Validation Error";
        return res.status(result.statusCode || 400).json({
          success: false,
          error: errorTitle,
          message: result.message,
        });
      }

      return res.status(201).json({
        success: true,
        message: "Interaction logged successfully.",
        data: {
          enquiry: result.enquiry,
          activity: result.activity,
          followUp: result.followUp,
          futureFollowUp: result.futureFollowUp ?? null,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] logQuickActivity error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while logging quick interaction.",
      });
    }
  };

  /**
   * GET /api/v1/enquiries/team-activity-report
   * Returns period-scoped employee call & workflow accountability metrics.
   */
  getTeamActivityReport = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const result = await this.service.getTeamActivityReport(
        {
          period: req.query.period as any,
          startDate: req.query.startDate as string | undefined,
          endDate: req.query.endDate as string | undefined,
          employeeId: req.query.employeeId as string | undefined,
          managerId: req.query.managerId as string | undefined,
        },
        req.user,
      );

      if (!result.success) {
        return res.status(result.statusCode || 400).json({
          success: false,
          error: result.statusCode === 403 ? "Forbidden" : "Bad Request",
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          period: result.period,
          rangeStart: result.rangeStart,
          rangeEnd: result.rangeEnd,
          employees: result.employees || [],
          managers: result.managers || [],
          summary: result.summary,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getTeamActivityReport error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while generating the work accountability report.",
      });
    }
  };

  /**
   * GET /api/v1/enquiries/activity-feed
   * Retrieves role-scoped chronological activity stream across employees and leads.
   */
  getActivityFeed = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const result = await this.service.getActivityFeed(
        {
          period: req.query.period as any,
          startDate: req.query.startDate as string | undefined,
          endDate: req.query.endDate as string | undefined,
          employeeId: req.query.employeeId as string | undefined,
          managerId: req.query.managerId as string | undefined,
          outcome: req.query.outcome as string | undefined,
          activityType: req.query.activityType as string | undefined,
          enquiryId: req.query.enquiryId as string | undefined,
          search: req.query.search as string | undefined,
          page: req.query.page ? parseInt(req.query.page as string, 10) : 1,
          limit: req.query.limit ? parseInt(req.query.limit as string, 10) : 30,
        },
        req.user,
      );

      if (!result.success) {
        return res.status(result.statusCode || 400).json({
          success: false,
          error: result.statusCode === 403 ? "Forbidden" : "Bad Request",
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          activities: result.activities || [],
          employees: result.employees || [],
          pagination: result.pagination,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] getActivityFeed error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "An unexpected error occurred while retrieving activity feed.",
      });
    }
  };

  /**
   * POST /api/v1/enquiries/work-report/submit
   * Submits an explicit daily work report upward (Sales -> Manager + Admin, Manager -> Admin).
   */
  submitWorkReport = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      const result = await this.service.submitWorkReport(
        req.body || {},
        req.user,
      );
      if (!result.success) {
        return res.status(result.statusCode || 400).json({
          success: false,
          error: "Validation Error",
          message: result.message,
        });
      }

      return res.status(201).json({
        success: true,
        message: result.message,
        data: {
          activity: result.activity,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] submitWorkReport error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while submitting daily work report.",
      });
    }
  };

  /**
   * GET /api/v1/enquiries/export/all
   * Exports all authorized CRM leads across every status as a styled Excel (.xlsx) workbook.
   * Strictly ignores frontend UI filter/pagination/scope parameters and enforces server-side role scope.
   */
  exportAllLeads = async (req: Request, res: Response): Promise<Response | void> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (req.user.role !== "ADMIN") {
        return res.status(403).json({
          success: false,
          error: "Forbidden",
          message: "Only Administrators are authorized to export leads.",
        });
      }

      const { buffer, filename, exportedCount } =
        await leadExportService.exportAllLeads(req.user);

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("X-Export-Count", String(exportedCount));
      res.setHeader("X-Export-Filename", filename);
      return res.status(200).send(buffer);
    } catch (err: unknown) {
      if (err instanceof LeadExportHttpError) {
        return res.status(err.statusCode).json({
          success: false,
          error: err.code || "Export Error",
          message: err.message,
        });
      }
      console.error(
        "[EnquiryController] exportAllLeads error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "Failed to generate Excel export. Please retry.",
      });
    }
  };

  /**
   * GET/POST /api/v1/enquiries/export/unassigned
   * Protected: ADMIN only. Exports Manual, Automation, All, Filtered, or Selected unassigned CRM leads.
   */
  exportUnassignedLeads = async (req: Request, res: Response): Promise<Response | void> => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }
      if (req.user.role !== "ADMIN") {
        return res.status(403).json({
          success: false,
          error: "Forbidden",
          message: "Only Administrators are authorized to export unassigned leads.",
        });
      }

      const src = req.method === "POST" ? req.body || {} : req.query || {};
      const rawScope = String(src.scope || "ALL").trim().toUpperCase();
      if (!["ALL", "MANUAL", "AUTOMATION", "FILTERED", "SELECTED"].includes(rawScope)) {
        return res.status(400).json({
          success: false,
          error: "INVALID_SCOPE",
          message: "Invalid export scope.",
        });
      }
      const scope = rawScope as UnassignedExportScope;

      let selectedIds: string[] | undefined;
      if (scope === "SELECTED") {
        if (Array.isArray(src.selectedIds)) {
          selectedIds = src.selectedIds.map((v: unknown) => String(v ?? ""));
        } else if (typeof src.selectedIds === "string" && src.selectedIds.trim()) {
          selectedIds = src.selectedIds.split(",").map((s: string) => s.trim()).filter(Boolean);
        } else {
          selectedIds = [];
        }
      }

      const f = (src.filters && typeof src.filters === "object" ? src.filters : src) as Record<string, any>;
      const rawOrigin = String(f.origin || f.leadOrigin || "").trim().toUpperCase();
      const result = await unassignedExportService.exportUnassignedLeads(req.user, {
        scope,
        selectedIds,
        filters: {
          origin: rawOrigin === "MANUAL" || rawOrigin === "AUTOMATION" ? rawOrigin : undefined,
          search: typeof f.search === "string" ? f.search : undefined,
          unassignedReason: typeof f.unassignedReason === "string" ? f.unassignedReason : undefined,
          sortBy: f.sortBy === "updatedAt" ? "updatedAt" : "createdAt",
          sortOrder: f.sortOrder === "asc" ? "asc" : "desc",
          dateField: f.dateField === "updatedAt" ? "updatedAt" : "createdAt",
          startDate: typeof f.startDate === "string" ? f.startDate : undefined,
          endDate: typeof f.endDate === "string" ? f.endDate : undefined,
          automationCategory: typeof f.automationCategory === "string" ? f.automationCategory : undefined,
          automationLocation: typeof f.automationLocation === "string" ? f.automationLocation : undefined,
          automationProvider: typeof f.automationProvider === "string" ? f.automationProvider : undefined,
          automationSearchEngine: typeof f.automationSearchEngine === "string" ? f.automationSearchEngine : undefined,
          automationVerificationStatus:
            typeof f.automationVerificationStatus === "string" ? f.automationVerificationStatus : undefined,
          fetchedDateFrom: typeof f.fetchedDateFrom === "string" ? f.fetchedDateFrom : undefined,
          fetchedDateTo: typeof f.fetchedDateTo === "string" ? f.fetchedDateTo : undefined,
          importedDateFrom: typeof f.importedDateFrom === "string" ? f.importedDateFrom : undefined,
          importedDateTo: typeof f.importedDateTo === "string" ? f.importedDateTo : undefined,
        },
      });

      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.setHeader("Pragma", "no-cache");

      if (result.empty || !result.buffer || !result.filename) {
        return res.status(200).json({
          success: true,
          empty: true,
          exportedCount: 0,
          manualCount: 0,
          automationCount: 0,
          message: "There are no unassigned leads available for export.",
        });
      }

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
      res.setHeader("X-Export-Count", String(result.exportedCount));
      res.setHeader("X-Export-Manual-Count", String(result.manualCount));
      res.setHeader("X-Export-Automation-Count", String(result.automationCount));
      res.setHeader("X-Export-Filename", result.filename);
      return res.status(200).send(result.buffer);
    } catch (err: unknown) {
      if (err instanceof LeadExportHttpError) {
        return res.status(err.statusCode).json({
          success: false,
          error: err.code || "Export Error",
          message: err.message,
        });
      }
      console.error(
        "[EnquiryController] exportUnassignedLeads error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message: "Failed to generate unassigned leads Excel export. Please retry.",
      });
    }
  };

  /**
   * PATCH /api/v1/enquiries/:id/journey-progress/correct
   * Admin-only audited milestone correction endpoint.
   */
  correctJourneyProgress = async (
    req: Request,
    res: Response,
  ): Promise<Response> => {
    try {
      const { id: enquiryId } = req.params;
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Authentication required",
        });
      }

      if (req.user.role !== "ADMIN") {
        return res.status(403).json({
          success: false,
          error: "Forbidden",
          message:
            "Only authorized Administrators may correct Customer Journey milestones.",
        });
      }

      if (!enquiryId || !Types.ObjectId.isValid(enquiryId)) {
        return res.status(400).json({
          success: false,
          error: "Validation Error",
          message: "Invalid enquiry ID: must be a valid MongoDB ObjectId",
        });
      }

      const result = await this.service.correctJourneyProgress(
        enquiryId,
        {
          targetMilestoneKey:
            req.body?.targetMilestoneKey !== undefined
              ? req.body.targetMilestoneKey
              : null,
          reason: typeof req.body?.reason === "string" ? req.body.reason : "",
        },
        req.user,
      );

      if (!result.success) {
        return res.status(result.statusCode || 400).json({
          success: false,
          error:
            result.statusCode === 404
              ? "Not Found"
              : result.statusCode === 403
                ? "Forbidden"
                : "Validation Error",
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message:
          result.message ||
          "Customer Journey milestone corrected successfully.",
        data: {
          enquiry: result.enquiry,
          activity: result.activity,
        },
      });
    } catch (err: unknown) {
      console.error(
        "[EnquiryController] correctJourneyProgress error:",
        sanitizeErrorMessage(err),
      );
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        message:
          "An unexpected error occurred while correcting Customer Journey milestone.",
      });
    }
  };
}

export const enquiryController = new EnquiryController();
