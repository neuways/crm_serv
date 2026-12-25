import {
  extractScheduleDateKey,
  getBusinessTimezone,
  getZonedDateTimeParts,
  parseTimeToMinutes,
  zonedDateTimeToUtcDate,
} from "./followUpSchedule.js";
import type { FollowUpOutcome } from "../models/enquiry.model.js";

/**
 * Outcomes where the user must explicitly provide a valid FUTURE next follow-up date and time.
 */
export const MANUAL_NEXT_FOLLOWUP_OUTCOMES = new Set<FollowUpOutcome>([
  "CONNECTED",
  "DETAILS_SHARED",
  "CALL_BACK_REQUESTED",
  "MEETING_SCHEDULED",
  "SITE_VISIT_PLANNED",
  "MEETING_DONE",
  "SITE_VISIT_COMPLETED",
  "NEGOTIATION",
  "OTHER",
]);

/**
 * Outcomes where the server automatically records the exact current timestamp (IST)
 * as the actual follow-up activity timestamp without creating a future retry schedule or reminder.
 */
export const AUTO_CURRENT_TIMESTAMP_OUTCOMES = new Set<FollowUpOutcome>([
  "NO_ANSWER",
  "SWITCHED_OFF",
]);

export const AUTO_RETRY_DELAY_MINUTES = 60;

export function computeAutoRetrySchedule(
  baseTime: Date = new Date(),
  delayMinutes: number = AUTO_RETRY_DELAY_MINUTES,
  timeZone: string = getBusinessTimezone(),
): {
  dateKey: string;
  time24: string;
  utcDate: Date;
} {
  const safeBase =
    baseTime instanceof Date && !isNaN(baseTime.getTime())
      ? baseTime
      : new Date();
  const utcDate = new Date(safeBase.getTime() + delayMinutes * 60_000);
  const parts = getZonedDateTimeParts(utcDate, timeZone);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return {
    dateKey: parts.dateKey,
    time24: `${pad2(parts.hour)}:${pad2(parts.minute)}`,
    utcDate,
  };
}

/**
 * Terminal closure outcomes where the server automatically records the exact current timestamp (IST)
 * without creating another follow-up reminder.
 */
export const CLOSURE_CURRENT_TIMESTAMP_OUTCOMES = new Set<FollowUpOutcome>([
  "NOT_INTERESTED",
  "JUNK",
  "DEAL_LOST",
  "BOOKED_OUTER_SIDE",
]);

export const DEAL_DONE_OUTCOME: FollowUpOutcome = "DEAL_DONE";

export const VALIDATION_MESSAGES = {
  MISSING_NEXT_DATETIME:
    "Please select the next follow-up date and time before submitting this update.",
  INVALID_NEXT_DATE:
    "Please enter a valid next follow-up date (YYYY-MM-DD).",
  INVALID_NEXT_TIME:
    "Please enter a valid next follow-up time.",
  PAST_NEXT_DATETIME:
    "Please select a future date and time for the next follow-up.",
  MISSING_DEAL_DATETIME:
    "Please enter the actual date and time when the deal was completed.",
  INVALID_DEAL_DATE:
    "Please enter a valid deal completion date (YYYY-MM-DD).",
  INVALID_DEAL_TIME:
    "Please enter a valid deal completion time.",
  FUTURE_DEAL_DATETIME:
    "Deal completion date and time cannot be in the future.",
} as const;

export type ValidationErrorField =
  | "nextFollowUpDate"
  | "nextFollowUpTime"
  | "meetingDate"
  | "meetingTime"
  | "siteVisitDate"
  | "siteVisitTime"
  | "dealCompletionDate"
  | "dealCompletionTime";

export interface ParsedDateTimeResultOk {
  ok: true;
  dateKey: string;
  time24: string;
  minuteOfDay: number;
  utcDate: Date;
}

export interface ParsedDateTimeResultErr {
  ok: false;
  code:
    | "MISSING_BOTH"
    | "MISSING_DATE"
    | "MISSING_TIME"
    | "INVALID_DATE"
    | "INVALID_TIME";
}

const STRICT_DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isRealCalendarDateKey(dateKey: string): boolean {
  const m = STRICT_DATE_KEY_RE.exec(dateKey);
  if (!m) return false;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Normalizes a raw date value into a strict YYYY-MM-DD calendar date key in the business timezone.
 * Rejects null, empty strings, and unparseable/non-existent calendar dates.
 */
export function parseStrictDateKey(
  rawDate: unknown,
  timeZone: string = getBusinessTimezone(),
): string | null {
  if (rawDate === null || rawDate === undefined) return null;
  if (typeof rawDate === "string") {
    const trimmed = rawDate.trim();
    if (!trimmed) return null;
    if (STRICT_DATE_KEY_RE.test(trimmed)) {
      return isRealCalendarDateKey(trimmed) ? trimmed : null;
    }
    const utcMidnightMatch = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?Z$/i.exec(
      trimmed,
    );
    if (utcMidnightMatch) {
      return isRealCalendarDateKey(utcMidnightMatch[1])
        ? utcMidnightMatch[1]
        : null;
    }
    // Reject purely numeric or clearly malformed ISO strings without full date
    const parsed = new Date(trimmed);
    if (isNaN(parsed.getTime())) return null;
    const extracted = extractScheduleDateKey(parsed, timeZone);
    return extracted && isRealCalendarDateKey(extracted) ? extracted : null;
  }
  if (rawDate instanceof Date) {
    if (isNaN(rawDate.getTime())) return null;
    const extracted = extractScheduleDateKey(rawDate, timeZone);
    return extracted && isRealCalendarDateKey(extracted) ? extracted : null;
  }
  return null;
}

/**
 * Strictly parses a calendar date + clock time pair in the CRM business timezone (Asia/Kolkata).
 */
export function parseStrictDateAndTime(
  rawDate: unknown,
  rawTime: unknown,
  timeZone: string = getBusinessTimezone(),
): ParsedDateTimeResultOk | ParsedDateTimeResultErr {
  const hasDateRaw =
    rawDate !== null &&
    rawDate !== undefined &&
    (typeof rawDate !== "string" || rawDate.trim().length > 0);
  const hasTimeRaw =
    rawTime !== null &&
    rawTime !== undefined &&
    (typeof rawTime === "string" && rawTime.trim().length > 0);

  if (!hasDateRaw && !hasTimeRaw) {
    return { ok: false, code: "MISSING_BOTH" };
  }
  if (!hasDateRaw) {
    return { ok: false, code: "MISSING_DATE" };
  }
  if (!hasTimeRaw) {
    return { ok: false, code: "MISSING_TIME" };
  }

  const dateKey = parseStrictDateKey(rawDate, timeZone);
  if (!dateKey) {
    return { ok: false, code: "INVALID_DATE" };
  }

  const parsedTime = parseTimeToMinutes(rawTime as string);
  if (!parsedTime) {
    return { ok: false, code: "INVALID_TIME" };
  }

  const utcDate = zonedDateTimeToUtcDate(
    dateKey,
    parsedTime.normalized24,
    timeZone,
  );
  if (!utcDate || isNaN(utcDate.getTime())) {
    return { ok: false, code: "INVALID_DATE" };
  }

  return {
    ok: true,
    dateKey,
    time24: parsedTime.normalized24,
    minuteOfDay: parsedTime.minuteOfDay,
    utcDate,
  };
}

export type OutcomeScheduleMode =
  | "MANUAL_FUTURE"
  | "AUTO_CURRENT"
  | "CLOSURE_CURRENT"
  | "DEAL_DONE";

export interface OutcomeScheduleValidationOk {
  ok: true;
  mode: OutcomeScheduleMode;
  serverNow: Date;
  nextFollowUpDateKey?: string;
  nextFollowUpTime?: string;
  nextFollowUpUtc?: Date;
  dealCompletionDateKey?: string;
  dealCompletionTime?: string;
  dealCompletionUtc?: Date;
}

export interface OutcomeScheduleValidationErr {
  ok: false;
  statusCode: 400;
  code: string;
  message: string;
  field: ValidationErrorField;
}

export type OutcomeScheduleValidationResult =
  | OutcomeScheduleValidationOk
  | OutcomeScheduleValidationErr;

/**
 * Validates that a scheduled date and time is present, well-formed, and strictly in the future (IST).
 */
export function validateFutureDateTime(params: {
  rawDate: unknown;
  rawTime: unknown;
  dateField: ValidationErrorField;
  timeField: ValidationErrorField;
  now?: Date;
  timeZone?: string;
}):
  | { ok: true; dateKey: string; time24: string; utcDate: Date }
  | OutcomeScheduleValidationErr {
  const timeZone = params.timeZone || getBusinessTimezone();
  const now = params.now instanceof Date && !isNaN(params.now.getTime())
    ? params.now
    : new Date();

  const parsed = parseStrictDateAndTime(params.rawDate, params.rawTime, timeZone);
  if (!parsed.ok) {
    if (parsed.code === "MISSING_TIME") {
      return {
        ok: false,
        statusCode: 400,
        code: "MISSING_TIME",
        message: VALIDATION_MESSAGES.MISSING_NEXT_DATETIME,
        field: params.timeField,
      };
    }
    if (parsed.code === "INVALID_DATE") {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_DATE",
        message: VALIDATION_MESSAGES.INVALID_NEXT_DATE,
        field: params.dateField,
      };
    }
    if (parsed.code === "INVALID_TIME") {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_TIME",
        message: VALIDATION_MESSAGES.INVALID_NEXT_TIME,
        field: params.timeField,
      };
    }
    return {
      ok: false,
      statusCode: 400,
      code: parsed.code,
      message: VALIDATION_MESSAGES.MISSING_NEXT_DATETIME,
      field: params.dateField,
    };
  }

  const nowParts = getZonedDateTimeParts(now, timeZone);
  const isPastOrCurrentMinute =
    parsed.dateKey < nowParts.dateKey ||
    (parsed.dateKey === nowParts.dateKey &&
      parsed.minuteOfDay <= nowParts.minuteOfDay);

  if (isPastOrCurrentMinute) {
    return {
      ok: false,
      statusCode: 400,
      code: "PAST_NEXT_DATETIME",
      message: VALIDATION_MESSAGES.PAST_NEXT_DATETIME,
      field:
        parsed.dateKey < nowParts.dateKey ? params.dateField : params.timeField,
    };
  }

  return {
    ok: true,
    dateKey: parsed.dateKey,
    time24: parsed.time24,
    utcDate: parsed.utcDate,
  };
}

/**
 * Validates that a Deal Completion date and time is present, well-formed, and NOT in the future (IST).
 * Past and current minute timestamps are permitted.
 */
export function validateDealCompletionDateTime(params: {
  rawDate: unknown;
  rawTime: unknown;
  now?: Date;
  timeZone?: string;
}):
  | { ok: true; dateKey: string; time24: string; utcDate: Date }
  | OutcomeScheduleValidationErr {
  const timeZone = params.timeZone || getBusinessTimezone();
  const now = params.now instanceof Date && !isNaN(params.now.getTime())
    ? params.now
    : new Date();

  const parsed = parseStrictDateAndTime(params.rawDate, params.rawTime, timeZone);
  if (!parsed.ok) {
    if (parsed.code === "MISSING_TIME") {
      return {
        ok: false,
        statusCode: 400,
        code: "MISSING_DEAL_TIME",
        message: VALIDATION_MESSAGES.MISSING_DEAL_DATETIME,
        field: "dealCompletionTime",
      };
    }
    if (parsed.code === "INVALID_DATE") {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_DEAL_DATE",
        message: VALIDATION_MESSAGES.INVALID_DEAL_DATE,
        field: "dealCompletionDate",
      };
    }
    if (parsed.code === "INVALID_TIME") {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_DEAL_TIME",
        message: VALIDATION_MESSAGES.INVALID_DEAL_TIME,
        field: "dealCompletionTime",
      };
    }
    return {
      ok: false,
      statusCode: 400,
      code: "MISSING_DEAL_DATE",
      message: VALIDATION_MESSAGES.MISSING_DEAL_DATETIME,
      field: "dealCompletionDate",
    };
  }

  const nowParts = getZonedDateTimeParts(now, timeZone);
  const isFuture =
    parsed.dateKey > nowParts.dateKey ||
    (parsed.dateKey === nowParts.dateKey &&
      parsed.minuteOfDay > nowParts.minuteOfDay);

  if (isFuture) {
    return {
      ok: false,
      statusCode: 400,
      code: "FUTURE_DEAL_DATETIME",
      message: VALIDATION_MESSAGES.FUTURE_DEAL_DATETIME,
      field:
        parsed.dateKey > nowParts.dateKey
          ? "dealCompletionDate"
          : "dealCompletionTime",
    };
  }

  return {
    ok: true,
    dateKey: parsed.dateKey,
    time24: parsed.time24,
    utcDate: parsed.utcDate,
  };
}

/**
 * Validates outcome-specific date and time rules identically across all roles and endpoints.
 */
export function validateOutcomeSchedulePolicy(params: {
  outcome: FollowUpOutcome;
  nextFollowUpDate?: unknown;
  nextFollowUpTime?: unknown;
  dealCompletionDate?: unknown;
  dealCompletionTime?: unknown;
  dateFieldOverride?: ValidationErrorField;
  timeFieldOverride?: ValidationErrorField;
  now?: Date;
  timeZone?: string;
}): OutcomeScheduleValidationResult {
  const timeZone = params.timeZone || getBusinessTimezone();
  const serverNow =
    params.now instanceof Date && !isNaN(params.now.getTime())
      ? params.now
      : new Date();

  if (AUTO_CURRENT_TIMESTAMP_OUTCOMES.has(params.outcome)) {
    const autoRetry = computeAutoRetrySchedule(
      serverNow,
      AUTO_RETRY_DELAY_MINUTES,
    );
    return {
      ok: true,
      mode: "AUTO_CURRENT",
      serverNow,
      nextFollowUpDateKey: autoRetry.dateKey,
      nextFollowUpTime: autoRetry.time24,
      nextFollowUpUtc: autoRetry.utcDate,
    };
  }

  if (CLOSURE_CURRENT_TIMESTAMP_OUTCOMES.has(params.outcome)) {
    return {
      ok: true,
      mode: "CLOSURE_CURRENT",
      serverNow,
    };
  }

  if (params.outcome === DEAL_DONE_OUTCOME) {
    const dealCheck = validateDealCompletionDateTime({
      rawDate: params.dealCompletionDate,
      rawTime: params.dealCompletionTime,
      now: serverNow,
      timeZone,
    });
    if (!dealCheck.ok) {
      return dealCheck;
    }
    return {
      ok: true,
      mode: "DEAL_DONE",
      serverNow,
      dealCompletionDateKey: dealCheck.dateKey,
      dealCompletionTime: dealCheck.time24,
      dealCompletionUtc: dealCheck.utcDate,
    };
  }

  // All remaining outcomes (the 9 manual outcomes) require a valid FUTURE date and time
  const nextCheck = validateFutureDateTime({
    rawDate: params.nextFollowUpDate,
    rawTime: params.nextFollowUpTime,
    dateField: params.dateFieldOverride || "nextFollowUpDate",
    timeField: params.timeFieldOverride || "nextFollowUpTime",
    now: serverNow,
    timeZone,
  });
  if (!nextCheck.ok) {
    return nextCheck;
  }

  return {
    ok: true,
    mode: "MANUAL_FUTURE",
    serverNow,
    nextFollowUpDateKey: nextCheck.dateKey,
    nextFollowUpTime: nextCheck.time24,
    nextFollowUpUtc: nextCheck.utcDate,
  };
}
