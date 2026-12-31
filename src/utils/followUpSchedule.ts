export type FollowUpBucket = "PENDING" | "TODAY" | "FUTURE";

export interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dateKey: string;
  minuteOfDay: number;
}

export interface ParsedClockTime {
  hour: number;
  minute: number;
  minuteOfDay: number;
  normalized24: string;
}

const DEFAULT_BUSINESS_TIMEZONE = "Asia/Kolkata";

const pad2 = (n: number): string => String(n).padStart(2, "0");

/**
 * Resolves the CRM configured business timezone cleanly with safe fallback.
 */
export function getBusinessTimezone(): string {
  const configured = (
    process.env.CRM_TIMEZONE ||
    process.env.BUSINESS_TIMEZONE ||
    DEFAULT_BUSINESS_TIMEZONE
  ).trim();
  if (!configured) return DEFAULT_BUSINESS_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: configured }).format(
      new Date(),
    );
    return configured;
  } catch {
    return DEFAULT_BUSINESS_TIMEZONE;
  }
}

/**
 * Breaks a UTC Date instant into calendar/clock components in the target timezone.
 */
export function getZonedDateTimeParts(
  date: Date = new Date(),
  timeZone: string = getBusinessTimezone(),
): ZonedDateTimeParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      map[part.type] = part.value;
    }
  }

  const year = parseInt(map.year || String(date.getUTCFullYear()), 10);
  const month = parseInt(map.month || String(date.getUTCMonth() + 1), 10);
  const day = parseInt(map.day || String(date.getUTCDate()), 10);
  const rawHour = parseInt(map.hour || "0", 10);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = parseInt(map.minute || "0", 10);
  const second = parseInt(map.second || "0", 10);

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
    minuteOfDay: hour * 60 + minute,
  };
}

/**
 * Parses 12-hour ("10:30 AM", "2 PM") or 24-hour ("14:30", "09:15:00") clock strings.
 */
export function parseTimeToMinutes(
  rawTime?: string | null,
): ParsedClockTime | null {
  if (!rawTime || typeof rawTime !== "string") return null;
  const trimmed = rawTime.trim();
  if (!trimmed) return null;

  const amPmMatch = /^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(AM|PM)$/i.exec(
    trimmed,
  );
  if (amPmMatch) {
    let hour = parseInt(amPmMatch[1], 10);
    const minute = amPmMatch[2] ? parseInt(amPmMatch[2], 10) : 0;
    const meridiem = amPmMatch[3].toUpperCase();
    if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return null;
    if (meridiem === "AM") {
      if (hour === 12) hour = 0;
    } else if (meridiem === "PM") {
      if (hour !== 12) hour += 12;
    }
    return {
      hour,
      minute,
      minuteOfDay: hour * 60 + minute,
      normalized24: `${pad2(hour)}:${pad2(minute)}`,
    };
  }

  const twentyFourMatch = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (twentyFourMatch) {
    const hour = parseInt(twentyFourMatch[1], 10);
    const minute = parseInt(twentyFourMatch[2], 10);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return {
      hour,
      minute,
      minuteOfDay: hour * 60 + minute,
      normalized24: `${pad2(hour)}:${pad2(minute)}`,
    };
  }

  return null;
}

/**
 * Extracts a YYYY-MM-DD calendar date key in the CRM's business timezone,
 * preserving UTC-midnight ISO/Date calendar sentinels ("YYYY-MM-DD" -> Date) cleanly.
 */
export function extractScheduleDateKey(
  rawDate: Date | string | undefined | null,
  timeZone: string = getBusinessTimezone(),
): string | null {
  if (!rawDate) return null;

  if (typeof rawDate === "string") {
    const trimmed = rawDate.trim();
    if (!trimmed) return null;

    const dateOnlyMatch = /^(\d{4}-\d{2}-\d{2})$/.exec(trimmed);
    if (dateOnlyMatch) return dateOnlyMatch[1];

    const utcMidnightMatch = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?Z$/i.exec(
      trimmed,
    );
    if (utcMidnightMatch) return utcMidnightMatch[1];

    const parsed = new Date(trimmed);
    if (isNaN(parsed.getTime())) return null;
    return getZonedDateTimeParts(parsed, timeZone).dateKey;
  }

  if (isNaN(rawDate.getTime())) return null;
  if (
    rawDate.getUTCHours() === 0 &&
    rawDate.getUTCMinutes() === 0 &&
    rawDate.getUTCSeconds() === 0 &&
    rawDate.getUTCMilliseconds() === 0
  ) {
    return `${rawDate.getUTCFullYear()}-${pad2(rawDate.getUTCMonth() + 1)}-${pad2(rawDate.getUTCDate())}`;
  }

  return getZonedDateTimeParts(rawDate, timeZone).dateKey;
}

/**
 * Converts a scheduled calendar date + clock time into a UTC Date in the CRM business timezone.
 */
export function zonedDateTimeToUtcDate(
  rawDate: Date | string | undefined | null,
  rawTime?: string | null,
  timeZone: string = getBusinessTimezone(),
): Date | null {
  const dateKey = extractScheduleDateKey(rawDate, timeZone);
  if (!dateKey) return null;

  const [yStr, mStr, dStr] = dateKey.split("-");
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10);
  const day = parseInt(dStr, 10);
  if (isNaN(year) || isNaN(month) || isNaN(day)) return null;

  const parsedTime = parseTimeToMinutes(rawTime);
  const hour = parsedTime ? parsedTime.hour : 23;
  const minute = parsedTime ? parsedTime.minute : 59;

  const targetPseudoUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guessMs = targetPseudoUtcMs;
  for (let i = 0; i < 3; i++) {
    const zoned = getZonedDateTimeParts(new Date(guessMs), timeZone);
    const actualPseudoUtcMs = Date.UTC(
      zoned.year,
      zoned.month - 1,
      zoned.day,
      zoned.hour,
      zoned.minute,
      0,
      0,
    );
    const diff = targetPseudoUtcMs - actualPseudoUtcMs;
    if (diff === 0) break;
    guessMs += diff;
  }

  return new Date(guessMs);
}

/**
 * Default schedule time for system-created initial follow-ups on newly added leads
 * so they remain in Today's Follow-ups during the arrival business day rather than
 * immediately appearing overdue when created after 10:00 AM.
 */
export function getDefaultInitialFollowUpTime(
  now: Date = new Date(),
  timeZone: string = getBusinessTimezone(),
): string {
  const parts = getZonedDateTimeParts(now, timeZone);
  return parts.minuteOfDay < 18 * 60 ? "06:00 PM" : "11:59 PM";
}

/**
 * Dynamically classifies an active (non-completed) follow-up against the current
 * business date AND time (Asia/Kolkata by default).
 *
 * Date + time rule:
 * - Scheduled IST date before current IST date -> PENDING
 * - Scheduled IST date after current IST date -> FUTURE
 * - Scheduled IST date equals current IST date:
 *   - If rawTime parses to an exact clock time (minute precision):
 *     - parsedTime.minuteOfDay < nowParts.minuteOfDay -> PENDING (after scheduled minute expires)
 *     - parsedTime.minuteOfDay >= nowParts.minuteOfDay -> TODAY (remains TODAY throughout its scheduled minute)
 *   - Otherwise (missing, blank, "Anytime", or non-exact window):
 *     - Remains TODAY until end of the IST calendar day.
 */
export function classifyFollowUpBucket(
  rawDate: Date | string | undefined | null,
  rawTime?: string | null,
  now: Date = new Date(),
  timeZone: string = getBusinessTimezone(),
): FollowUpBucket | null {
  const schedDateKey = extractScheduleDateKey(rawDate, timeZone);
  if (!schedDateKey) return null;

  const nowParts = getZonedDateTimeParts(now, timeZone);
  if (schedDateKey < nowParts.dateKey) {
    return "PENDING";
  }
  if (schedDateKey > nowParts.dateKey) {
    return "FUTURE";
  }

  const parsedTime = parseTimeToMinutes(rawTime);
  if (parsedTime !== null && parsedTime.minuteOfDay < nowParts.minuteOfDay) {
    return "PENDING";
  }
  return "TODAY";
}

/**
 * Computes the UTC ISO instant of the earliest upcoming follow-up transition
 * (either the end of the earliest remaining TODAY scheduled minute + 1s buffer,
 * or the next midnight in `timeZone` + 1s buffer, whichever occurs first).
 *
 * Used by frontend dashboards to schedule a single precision refresh timer
 * with zero aggressive polling.
 */
export function computeNextTransitionAtIso(
  todaySchedules: ReadonlyArray<{
    followUpDate?: Date | string | null;
    followUpTime?: string | null;
  }>,
  now: Date = new Date(),
  timeZone: string = getBusinessTimezone(),
): string {
  const nowParts = getZonedDateTimeParts(now, timeZone);
  const nextDateKey = shiftCalendarDateKey(nowParts.dateKey, 1);
  const nextMidnightUtc = zonedDateTimeToUtcDate(nextDateKey, "00:00", timeZone);
  let earliestMs = nextMidnightUtc
    ? nextMidnightUtc.getTime() + 1000
    : now.getTime() + 60 * 60 * 1000;

  for (const item of todaySchedules) {
    const parsedTime = parseTimeToMinutes(item.followUpTime);
    if (!parsedTime) continue;
    const schedUtc = zonedDateTimeToUtcDate(
      item.followUpDate,
      item.followUpTime,
      timeZone,
    );
    if (!schedUtc) continue;
    // Scheduled minute stays TODAY through :59s and becomes PENDING at next minute :00s (+1s buffer).
    const expireMs = schedUtc.getTime() + 61_000;
    if (expireMs > now.getTime() && expireMs < earliestMs) {
      earliestMs = expireMs;
    }
  }

  return new Date(earliestMs).toISOString();
}

export type DashboardDatePeriod = "all" | "today" | "week" | "month";
export type CrmPeriodPreset =
  | DashboardDatePeriod
  | "yesterday"
  | "7d"
  | "last_week"
  | "last_month"
  | "custom"
  | "all";

/**
 * Normalizes any supported CRM reporting period string safely.
 */
export function normalizeReportPeriod(raw?: unknown): CrmPeriodPreset {
  if (typeof raw !== "string") return "all";
  const trimmed = raw.trim().toLowerCase();
  if (
    trimmed === "today" ||
    trimmed === "yesterday" ||
    trimmed === "week" ||
    trimmed === "7d" ||
    trimmed === "last_week" ||
    trimmed === "month" ||
    trimmed === "last_month" ||
    trimmed === "custom" ||
    trimmed === "all"
  ) {
    return trimmed;
  }
  return "all";
}

export interface CrmPeriodBounds {
  period: CrmPeriodPreset;
  timeZone: string;
  todayKey: string;
  startDateKey?: string;
  endDateKey?: string;
  rangeStart?: Date;
  rangeEnd?: Date;
}

/**
 * Normalizes a raw query period string to supported DashboardDatePeriod ('all' | 'today' | 'week' | 'month').
 */
export function normalizeDashboardDatePeriod(
  raw?: unknown,
): DashboardDatePeriod | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "all" || trimmed === "all_time") {
    return "all";
  }
  if (trimmed === "today" || trimmed === "week" || trimmed === "month") {
    return trimmed;
  }
  return undefined;
}

/**
 * Shifts a YYYY-MM-DD calendar date key by deltaDays in UTC calendar arithmetic.
 */
export function shiftCalendarDateKey(
  dateKey: string,
  deltaDays: number,
): string {
  const [yStr, mStr, dStr] = dateKey.split("-");
  const dt = new Date(
    Date.UTC(
      parseInt(yStr, 10),
      parseInt(mStr, 10) - 1,
      parseInt(dStr, 10) + deltaDays,
    ),
  );
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/**
 * Converts a YYYY-MM-DD date key (or raw date string) into start/end Date bounds in the CRM timezone.
 */
export function parseCrmDateBoundary(
  rawDate: string | Date | undefined | null,
  endOfDay: boolean,
  timeZone: string = getBusinessTimezone(),
): Date | undefined {
  if (!rawDate) return undefined;
  if (typeof rawDate === "string") {
    const trimmed = rawDate.trim();
    if (!trimmed) return undefined;
    const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(trimmed);
    if (dateOnly) {
      const startMinute = zonedDateTimeToUtcDate(
        dateOnly[1],
        endOfDay ? "23:59" : "00:00",
        timeZone,
      );
      if (!startMinute) return undefined;
      return endOfDay ? new Date(startMinute.getTime() + 59_999) : startMinute;
    }
    const parsed = new Date(trimmed);
    return isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return isNaN(rawDate.getTime()) ? undefined : rawDate;
}

/**
 * Resolves exact CRM business-timezone (Asia/Kolkata) calendar bounds for Today, This Week, This Month, and reporting presets.
 */
export function resolveCrmCalendarPeriodBounds(
  period: CrmPeriodPreset = "today",
  options?: {
    referenceNow?: Date;
    timeZone?: string;
    startDateStr?: string;
    endDateStr?: string;
  },
): CrmPeriodBounds {
  const timeZone = options?.timeZone || getBusinessTimezone();
  const now =
    options?.referenceNow instanceof Date &&
    !isNaN(options.referenceNow.getTime())
      ? options.referenceNow
      : new Date();
  const todayParts = getZonedDateTimeParts(now, timeZone);
  const todayKey = todayParts.dateKey;

  if (period === "all") {
    return { period, timeZone, todayKey };
  }

  let startDateKey = todayKey;
  let endDateKey = todayKey;

  if (period === "yesterday") {
    startDateKey = shiftCalendarDateKey(todayKey, -1);
    endDateKey = startDateKey;
  } else if (period === "week") {
    const utcDay = new Date(
      Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day),
    ).getUTCDay();
    const diffToMonday = (utcDay + 6) % 7;
    startDateKey = shiftCalendarDateKey(todayKey, -diffToMonday);
    endDateKey = shiftCalendarDateKey(startDateKey, 6);
  } else if (period === "7d") {
    startDateKey = shiftCalendarDateKey(todayKey, -6);
    endDateKey = todayKey;
  } else if (period === "last_week") {
    const utcDay = new Date(
      Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day),
    ).getUTCDay();
    const diffToMonday = (utcDay + 6) % 7;
    const currentMondayKey = shiftCalendarDateKey(todayKey, -diffToMonday);
    startDateKey = shiftCalendarDateKey(currentMondayKey, -7);
    endDateKey = shiftCalendarDateKey(currentMondayKey, -1);
  } else if (period === "month") {
    const lastDay = new Date(
      Date.UTC(todayParts.year, todayParts.month, 0),
    ).getUTCDate();
    startDateKey = `${todayParts.year}-${pad2(todayParts.month)}-01`;
    endDateKey = `${todayParts.year}-${pad2(todayParts.month)}-${pad2(lastDay)}`;
  } else if (period === "last_month") {
    const prevMonthYear =
      todayParts.month === 1 ? todayParts.year - 1 : todayParts.year;
    const prevMonth = todayParts.month === 1 ? 12 : todayParts.month - 1;
    const lastDay = new Date(Date.UTC(prevMonthYear, prevMonth, 0)).getUTCDate();
    startDateKey = `${prevMonthYear}-${pad2(prevMonth)}-01`;
    endDateKey = `${prevMonthYear}-${pad2(prevMonth)}-${pad2(lastDay)}`;
  } else if (period === "custom") {
    const parsedStartKey = extractScheduleDateKey(
      options?.startDateStr,
      timeZone,
    );
    const parsedEndKey = extractScheduleDateKey(options?.endDateStr, timeZone);
    startDateKey = parsedStartKey || todayKey;
    endDateKey = parsedEndKey || todayKey;
  }

  const rangeStart = parseCrmDateBoundary(startDateKey, false, timeZone);
  const rangeEnd = parseCrmDateBoundary(endDateKey, true, timeZone);

  return {
    period,
    timeZone,
    todayKey,
    startDateKey,
    endDateKey,
    rangeStart,
    rangeEnd,
  };
}

export type QualificationCategory = "HOT" | "WARM" | "COLD" | "COMPLETED";
export type MatrixGridCategory = "HOT" | "WARM" | "COLD";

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

export interface JourneyProgressInfo {
  key: JourneyMilestoneKey;
  percentage: number;
  label: string;
  category: QualificationCategory;
}

export interface JourneyMilestoneRecordLike {
  key: JourneyMilestoneKey;
  label: string;
  percentage: number;
  completedAt: Date;
  completedBy?: unknown;
  completedByName?: string;
}

export const CUSTOMER_JOURNEY_MILESTONES: ReadonlyArray<JourneyProgressInfo> = [
  { key: "NO_ANSWER", percentage: 0, label: "No Answer", category: "COLD" },
  {
    key: "CALL_BACK_REQUESTED",
    percentage: 5,
    label: "Call Back Requested",
    category: "COLD",
  },
  {
    key: "CONNECTED",
    percentage: 10,
    label: "Connected & Discussed",
    category: "COLD",
  },
  {
    key: "DETAILS_SHARED",
    percentage: 20,
    label: "Details Shared",
    category: "WARM",
  },
  {
    key: "MEETING_SCHEDULED",
    percentage: 30,
    label: "Meeting Planned",
    category: "WARM",
  },
  {
    key: "MEETING_DONE",
    percentage: 40,
    label: "Meeting Done",
    category: "HOT",
  },
  {
    key: "SITE_VISIT_PLANNED",
    percentage: 50,
    label: "Site Visit Planned",
    category: "WARM",
  },
  {
    key: "SITE_VISIT_COMPLETED",
    percentage: 60,
    label: "Site Visit Done",
    category: "HOT",
  },
  { key: "NEGOTIATION", percentage: 80, label: "Negotiation", category: "HOT" },
  {
    key: "DEAL_DONE",
    percentage: 100,
    label: "Deal Done",
    category: "COMPLETED",
  },
];

export const MATRIX_QUALIFICATION_PERCENT_VALUES = [
  0, 5, 10, 20, 30, 40, 50, 60, 80,
] as const;
export const MATRIX_QUALIFICATION_PERCENTAGES = [
  "0%",
  "5%",
  "10%",
  "20%",
  "30%",
  "40%",
  "50%",
  "60%",
  "80%",
] as const;

export const JOURNEY_QUALIFICATION_PERCENTAGES = [
  "10%",
  "20%",
  "30%",
  "40%",
  "50%",
  "60%",
  "80%",
  "100%",
] as const;

export const JOURNEY_QUALIFICATION_PERCENT_VALUES = [
  10, 20, 30, 40, 50, 60, 80, 100,
] as const;

export const JOURNEY_QUALIFICATION_STAGES = [
  {
    percentage: 10,
    percentageLabel: "10%" as const,
    stageLabel: "Connected & Discussed",
  },
  {
    percentage: 20,
    percentageLabel: "20%" as const,
    stageLabel: "Details Shared",
  },
  {
    percentage: 30,
    percentageLabel: "30%" as const,
    stageLabel: "Meeting Planned",
  },
  {
    percentage: 40,
    percentageLabel: "40%" as const,
    stageLabel: "Meeting Done",
  },
  {
    percentage: 50,
    percentageLabel: "50%" as const,
    stageLabel: "Site Visit Planned",
  },
  {
    percentage: 60,
    percentageLabel: "60%" as const,
    stageLabel: "Site Visit Done",
  },
  {
    percentage: 80,
    percentageLabel: "80%" as const,
    stageLabel: "Negotiation",
  },
  {
    percentage: 100,
    percentageLabel: "100%" as const,
    stageLabel: "Deal Done",
  },
] as const;

const JOURNEY_PROGRESS_MAP: Record<string, JourneyProgressInfo> =
  Object.fromEntries(CUSTOMER_JOURNEY_MILESTONES.map((m) => [m.key, m]));

const MILESTONE_ORDER_INDEX: Record<JourneyMilestoneKey, number> = {
  NO_ANSWER: 0,
  CALL_BACK_REQUESTED: 1,
  CONNECTED: 2,
  DETAILS_SHARED: 3,
  MEETING_SCHEDULED: 4,
  MEETING_DONE: 5,
  SITE_VISIT_PLANNED: 6,
  SITE_VISIT_COMPLETED: 7,
  NEGOTIATION: 8,
  DEAL_DONE: 9,
};

export function resolveMatrixCategoryForProgress(
  percentage: number,
  isCompletedDeal: boolean = false,
): QualificationCategory | null {
  if (isCompletedDeal || percentage >= 100) return "COMPLETED";
  if (percentage === 40 || percentage === 60 || percentage === 80) return "HOT";
  if (percentage === 20 || percentage === 30 || percentage === 50)
    return "WARM";
  if (percentage === 0 || percentage === 5 || percentage === 10) return "COLD";
  return null;
}

/**
 * Resolves Customer Journey Progress percentage strictly from approved milestone outcomes.
 * Returns null for non-matrix / switched-off / terminal-loss outcomes without inventing values.
 */
export function resolveJourneyProgressForOutcome(
  outcome?: string | null,
): JourneyProgressInfo | null {
  if (!outcome || typeof outcome !== "string") return null;
  return JOURNEY_PROGRESS_MAP[outcome.trim().toUpperCase()] || null;
}

export type JourneySequenceKey =
  | "CONNECTED"
  | "DETAILS_SHARED"
  | "MEETING_SCHEDULED"
  | "MEETING_DONE"
  | "SITE_VISIT_PLANNED"
  | "SITE_VISIT_COMPLETED"
  | "NEGOTIATION"
  | "DEAL_DONE";

export const LEAD_JOURNEY_SEQUENCE: ReadonlyArray<{
  key: JourneySequenceKey;
  label: string;
}> = [
  { key: "CONNECTED", label: "Connected & Discussed" },
  { key: "DETAILS_SHARED", label: "Details Shared" },
  { key: "MEETING_SCHEDULED", label: "Meeting Planned" },
  { key: "MEETING_DONE", label: "Meeting Done" },
  { key: "SITE_VISIT_PLANNED", label: "Site Visit Planned" },
  { key: "SITE_VISIT_COMPLETED", label: "Site Visit Done" },
  { key: "NEGOTIATION", label: "Negotiation" },
  { key: "DEAL_DONE", label: "Deal Done" },
];

export const LEAD_JOURNEY_SEQUENCE_INDEX: Record<JourneySequenceKey, number> = {
  CONNECTED: 0,
  DETAILS_SHARED: 1,
  MEETING_SCHEDULED: 2,
  MEETING_DONE: 3,
  SITE_VISIT_PLANNED: 4,
  SITE_VISIT_COMPLETED: 5,
  NEGOTIATION: 6,
  DEAL_DONE: 7,
};

function hasCompletedNegotiationRecord(enquiry: any): boolean {
  const neg = enquiry?.negotiation;
  if (!neg) return false;
  return Boolean(
    neg.updatedAt ||
    neg.quotedPrice !== undefined ||
    neg.customerOfferedPrice !== undefined ||
    neg.finalNegotiatedAmount !== undefined ||
    (typeof neg.paymentTerms === "string" &&
      neg.paymentTerms.trim().length > 0) ||
    (typeof neg.remarks === "string" && neg.remarks.trim().length > 0),
  );
}

/**
 * Derives the highest completed index (0..7) across the 8-step sequential lead journey
 * strictly from saved enquiry milestone/commercial/dealDone history.
 */
export function getHighestCompletedJourneySequenceIndex(enquiry: any): {
  highestCompletedIndex: number;
  isDealDoneConfirmed: boolean;
} {
  const milestones = Array.isArray(enquiry?.journeyMilestones)
    ? enquiry.journeyMilestones
    : [];
  const isDealDoneConfirmed = Boolean(
    enquiry?.dealDone?.isConfirmed === true ||
    String(enquiry?.currentStage || "")
      .trim()
      .toUpperCase() === "DEAL_DONE" ||
    Number(enquiry?.journeyProgress) >= 100 ||
    milestones.some((m: any) => m?.key === "DEAL_DONE"),
  );

  let highestCompletedIndex = -1;
  for (const m of milestones) {
    const key =
      typeof m?.key === "string"
        ? (m.key.trim().toUpperCase() as JourneySequenceKey)
        : null;
    if (key && key in LEAD_JOURNEY_SEQUENCE_INDEX) {
      highestCompletedIndex = Math.max(
        highestCompletedIndex,
        LEAD_JOURNEY_SEQUENCE_INDEX[key],
      );
    }
  }

  if (
    milestones.length === 0 &&
    typeof enquiry?.journeyProgress === "number" &&
    enquiry.journeyProgress > 0
  ) {
    const legacy = resolveLegacyJourneyMilestone(
      enquiry.journeyProgress,
      enquiry.journeyProgressStage,
    );
    if (legacy && legacy.key in LEAD_JOURNEY_SEQUENCE_INDEX) {
      highestCompletedIndex = Math.max(
        highestCompletedIndex,
        LEAD_JOURNEY_SEQUENCE_INDEX[legacy.key as JourneySequenceKey],
      );
    }
  }

  if (hasCompletedNegotiationRecord(enquiry)) {
    highestCompletedIndex = Math.max(
      highestCompletedIndex,
      LEAD_JOURNEY_SEQUENCE_INDEX.NEGOTIATION,
    );
  }

  if (isDealDoneConfirmed) {
    highestCompletedIndex = LEAD_JOURNEY_SEQUENCE_INDEX.DEAL_DONE;
  }

  return { highestCompletedIndex, isDealDoneConfirmed };
}

/**
 * Backend stage-wise lock validator:
 * - Prevents reopening or re-submitting any completed or earlier passed journey milestone.
 * - Prevents duplicate Deal Done or further milestone updates once Deal Done is finalized at 100%.
 * - Permits forward eligible milestones and non-milestone follow-up outcomes (NO_ANSWER, SWITCHED_OFF, CALL_BACK_REQUESTED, etc.).
 */
export function validateForwardJourneySequenceTransition(
  enquiry: any,
  incomingOutcome: string | null | undefined,
): { allowed: true } | { allowed: false; statusCode: 409; message: string } {
  const normalized = String(incomingOutcome || "")
    .trim()
    .toUpperCase();
  if (!normalized || !(normalized in LEAD_JOURNEY_SEQUENCE_INDEX)) {
    return { allowed: true };
  }

  const incomingKey = normalized as JourneySequenceKey;
  const incomingIdx = LEAD_JOURNEY_SEQUENCE_INDEX[incomingKey];
  const { highestCompletedIndex, isDealDoneConfirmed } =
    getHighestCompletedJourneySequenceIndex(enquiry);

  if (isDealDoneConfirmed) {
    return {
      allowed: false,
      statusCode: 409,
      message:
        "Deal Done has already been completed at 100% for this lead. Completed journey milestones cannot be modified or duplicated.",
    };
  }

  if (highestCompletedIndex >= 0 && incomingIdx <= highestCompletedIndex) {
    const stageLabel =
      LEAD_JOURNEY_SEQUENCE[incomingIdx]?.label ||
      incomingOutcome ||
      "Selected stage";
    return {
      allowed: false,
      statusCode: 409,
      message: `The "${stageLabel}" milestone is already completed and locked. Please proceed to the next eligible milestone.`,
    };
  }

  return { allowed: true };
}

/**
 * Resolves the canonical milestone definition matching a legacy scalar progress/stage snapshot.
 */
export function resolveLegacyJourneyMilestone(
  progress?: number | null,
  stageLabel?: string | null,
): JourneyProgressInfo | null {
  if (stageLabel && typeof stageLabel === "string") {
    const trimmedLower = stageLabel.trim().toLowerCase();
    const byLabel = CUSTOMER_JOURNEY_MILESTONES.find(
      (m) =>
        m.label.toLowerCase() === trimmedLower ||
        m.key.toLowerCase() === trimmedLower,
    );
    if (byLabel) return byLabel;
    if (trimmedLower === "no answer / busy")
      return JOURNEY_PROGRESS_MAP.NO_ANSWER;
    if (trimmedLower === "meeting agreed")
      return JOURNEY_PROGRESS_MAP.MEETING_SCHEDULED;
    if (trimmedLower === "site visit completed")
      return JOURNEY_PROGRESS_MAP.SITE_VISIT_COMPLETED;
    if (trimmedLower === "connected") return JOURNEY_PROGRESS_MAP.CONNECTED;
  }
  if (typeof progress === "number" && progress > 0) {
    return (
      CUSTOMER_JOURNEY_MILESTONES.find((m) => m.percentage === progress) || null
    );
  }
  return null;
}

function normalizeMilestoneRecordPercentage<
  T extends { key: JourneyMilestoneKey; percentage: number; label?: string },
>(record: T): T {
  const canonical = resolveJourneyProgressForOutcome(record.key);
  if (!canonical) return record;
  return {
    ...record,
    label: canonical.label,
    percentage: canonical.percentage,
  };
}

export function sortJourneyMilestones<T extends { key: JourneyMilestoneKey }>(
  records: T[],
): T[] {
  return [...records].sort(
    (a, b) =>
      (MILESTONE_ORDER_INDEX[a.key] ?? 99) -
      (MILESTONE_ORDER_INDEX[b.key] ?? 99),
  );
}

/**
 * Reconstructs completed journey milestones for legacy documents that only have activity history
 * or scalar journeyProgress fields persisted prior to journeyMilestones tracking.
 */
export function computeHydratedLegacyMilestones(
  enquiry: {
    journeyMilestones?: JourneyMilestoneRecordLike[];
    journeyProgress?: number | null;
    journeyProgressStage?: string | null;
    journeyProgressUpdatedAt?: Date | string | null;
    lastFollowUpAt?: Date | string | null;
    updatedAt?: Date | string | null;
    createdAt?: Date | string | null;
    assignedTo?: unknown;
    assignedToName?: string | null;
    meetingPlan?: {
      isCompleted?: boolean;
      completedAt?: Date | string;
      meetingDate?: string;
      updatedAt?: Date | string;
    } | null;
    siteVisitPlan?: {
      isCompleted?: boolean;
      completedAt?: Date | string;
      siteVisitDate?: string;
      updatedAt?: Date | string;
    } | null;
    dealDone?: { isConfirmed?: boolean; confirmedAt?: Date | string } | null;
  },
  activities: Array<{
    outcome?: string;
    type?: string;
    performedBy?: unknown;
    performedByName?: string;
    createdByName?: string;
    createdAt?: Date | string;
    metadata?: Record<string, unknown>;
  }> = [],
): JourneyMilestoneRecordLike[] {
  const existing = Array.isArray(enquiry?.journeyMilestones)
    ? enquiry.journeyMilestones
    : [];
  if (existing.length > 0) {
    return sortJourneyMilestones(
      existing.map((m) => normalizeMilestoneRecordPercentage(m)),
    );
  }

  const byKey = new Map<JourneyMilestoneKey, JourneyMilestoneRecordLike>();
  const chronologicalActs = [
    ...(Array.isArray(activities) ? activities : []),
  ].sort((a, b) => {
    const tA = a?.createdAt ? new Date(a.createdAt).getTime() : 0;
    const tB = b?.createdAt ? new Date(b.createdAt).getTime() : 0;
    return tA - tB;
  });

  let highestPctSeen = -1;
  const recordIfForward = (
    info: JourneyProgressInfo | null,
    completedAtRaw: unknown,
    completedBy?: unknown,
    completedByName?: string,
  ) => {
    if (!info) return;
    if (byKey.has(info.key)) return;
    if (info.percentage < highestPctSeen) return;
    highestPctSeen = Math.max(highestPctSeen, info.percentage);
    const ts = completedAtRaw ? new Date(completedAtRaw as any) : new Date();
    byKey.set(info.key, {
      key: info.key,
      label: info.label,
      percentage: info.percentage,
      completedAt: isNaN(ts.getTime()) ? new Date() : ts,
      completedBy: completedBy ?? null,
      completedByName: completedByName || undefined,
    });
  };

  for (const act of chronologicalActs) {
    let outcomeCode =
      act?.outcome || (act?.metadata?.outcome as string | undefined);
    if (!outcomeCode && act?.type === "MEETING_PLANNED")
      outcomeCode = "MEETING_SCHEDULED";
    if (!outcomeCode && act?.type === "MEETING_COMPLETED")
      outcomeCode = "MEETING_DONE";
    if (!outcomeCode && act?.type === "SITE_VISIT_PLANNED")
      outcomeCode = "SITE_VISIT_PLANNED";
    if (!outcomeCode && act?.type === "SITE_VISIT_COMPLETED")
      outcomeCode = "SITE_VISIT_COMPLETED";
    if (!outcomeCode && act?.type === "DEAL_COMPLETED")
      outcomeCode = "DEAL_DONE";
    const info = resolveJourneyProgressForOutcome(outcomeCode);
    recordIfForward(
      info,
      act?.createdAt,
      act?.performedBy,
      act?.performedByName || act?.createdByName,
    );
  }

  const fallbackDate =
    enquiry?.journeyProgressUpdatedAt ||
    enquiry?.lastFollowUpAt ||
    enquiry?.updatedAt ||
    enquiry?.createdAt ||
    new Date();
  const fallbackActor =
    enquiry?.assignedTo &&
    typeof enquiry.assignedTo === "object" &&
    "name" in (enquiry.assignedTo as any)
      ? (enquiry.assignedTo as any).name
      : enquiry?.assignedToName || undefined;
  const fallbackActorId =
    enquiry?.assignedTo &&
    typeof enquiry.assignedTo === "object" &&
    "_id" in (enquiry.assignedTo as any)
      ? (enquiry.assignedTo as any)._id
      : enquiry?.assignedTo || null;

  const scalarPct =
    typeof enquiry?.journeyProgress === "number"
      ? enquiry.journeyProgress
      : null;
  if (
    (scalarPct !== null && scalarPct > 0) ||
    (scalarPct === 0 && enquiry?.journeyProgressStage) ||
    enquiry?.dealDone?.isConfirmed
  ) {
    const scalarInfo = enquiry?.dealDone?.isConfirmed
      ? resolveJourneyProgressForOutcome("DEAL_DONE")
      : resolveLegacyJourneyMilestone(scalarPct, enquiry?.journeyProgressStage);
    if (
      scalarInfo &&
      !byKey.has(scalarInfo.key) &&
      scalarInfo.percentage >= highestPctSeen
    ) {
      recordIfForward(
        scalarInfo,
        enquiry?.dealDone?.confirmedAt || fallbackDate,
        fallbackActorId,
        fallbackActor,
      );
    }
  }

  return sortJourneyMilestones(Array.from(byKey.values()));
}

/**
 * Resolves effective forward-only Customer Journey Progress (percentage, stage label, and highest valid milestones)
 * for any active/deal-done enquiry without ever decreasing saved milestone history.
 */
export function resolveLeadJourneySnapshot(
  enquiry: {
    status?: string;
    currentStage?: string;
    lastFollowUpOutcome?: string | null;
    journeyMilestones?: JourneyMilestoneRecordLike[];
    journeyProgress?: number | null;
    journeyProgressStage?: string | null;
    journeyProgressUpdatedAt?: Date | string | null;
    lastFollowUpAt?: Date | string | null;
    updatedAt?: Date | string | null;
    createdAt?: Date | string | null;
    assignedTo?: unknown;
    assignedToName?: string | null;
    negotiation?: {
      quotedPrice?: number;
      customerOfferedPrice?: number;
      finalNegotiatedAmount?: number;
      paymentTerms?: string;
      remarks?: string;
      updatedAt?: Date | string;
    } | null;
    meetingPlan?: {
      isCompleted?: boolean;
      isCancelled?: boolean;
      status?: string;
      completedAt?: Date | string;
      meetingDate?: string;
      updatedAt?: Date | string;
    } | null;
    siteVisitPlan?: {
      isCompleted?: boolean;
      isCancelled?: boolean;
      status?: string;
      completedAt?: Date | string;
      siteVisitDate?: string;
      updatedAt?: Date | string;
    } | null;
    dealDone?: { isConfirmed?: boolean; confirmedAt?: Date | string } | null;
  },
  activities: Array<{
    outcome?: string;
    type?: string;
    performedBy?: unknown;
    performedByName?: string;
    createdByName?: string;
    createdAt?: Date | string;
    metadata?: Record<string, unknown>;
  }> = [],
): {
  journeyProgress: number;
  journeyProgressStage?: string;
  journeyMilestones: JourneyMilestoneRecordLike[];
  hasValidQualification: boolean;
  highestMilestoneKey?: JourneyMilestoneKey;
} {
  const hasPersistedMilestones =
    Array.isArray(enquiry?.journeyMilestones) &&
    enquiry.journeyMilestones.length > 0;
  const milestones = computeHydratedLegacyMilestones(enquiry, activities);

  const fallbackTsRaw =
    enquiry?.journeyProgressUpdatedAt ||
    enquiry?.lastFollowUpAt ||
    enquiry?.updatedAt ||
    enquiry?.createdAt ||
    new Date();
  const fallbackTs = new Date(fallbackTsRaw as any);
  const safeTs = isNaN(fallbackTs.getTime()) ? new Date() : fallbackTs;
  const byKey = new Map<JourneyMilestoneKey, JourneyMilestoneRecordLike>(
    milestones.map((m) => [m.key, m]),
  );

  const addIfValid = (
    info: JourneyProgressInfo | null,
    completedAt?: unknown,
  ) => {
    if (!info || byKey.has(info.key)) return;
    const dt = completedAt ? new Date(completedAt as any) : safeTs;
    byKey.set(info.key, {
      key: info.key,
      label: info.label,
      percentage: info.percentage,
      completedAt: isNaN(dt.getTime()) ? safeTs : dt,
    });
  };

  let latestCorrectionMs = 0;
  for (const act of Array.isArray(activities) ? activities : []) {
    if (act?.type === "JOURNEY_MILESTONE_CORRECTED" && act?.createdAt) {
      const ts = new Date(act.createdAt).getTime();
      if (!isNaN(ts)) latestCorrectionMs = Math.max(latestCorrectionMs, ts);
    }
  }

  // For legacy enquiries lacking persisted journeyMilestones[], inspect non-cancelled
  // milestone subdocuments / lastFollowUpOutcome / Stage 4 DEAL_DONE monotonically.
  if (!hasPersistedMilestones) {
    if (enquiry?.lastFollowUpOutcome) {
      addIfValid(
        resolveJourneyProgressForOutcome(enquiry.lastFollowUpOutcome),
        enquiry.lastFollowUpAt,
      );
    }

    const mp = enquiry?.meetingPlan;
    if (mp && !mp.isCancelled && mp.status !== "CANCELLED") {
      if (mp.isCompleted || mp.status === "COMPLETED") {
        addIfValid(
          resolveJourneyProgressForOutcome("MEETING_DONE"),
          mp.completedAt || mp.updatedAt,
        );
      } else if (mp.meetingDate) {
        addIfValid(
          resolveJourneyProgressForOutcome("MEETING_SCHEDULED"),
          mp.updatedAt,
        );
      }
    }

    const sp = enquiry?.siteVisitPlan;
    if (sp && !sp.isCancelled && sp.status !== "CANCELLED") {
      if (sp.isCompleted || sp.status === "COMPLETED") {
        addIfValid(
          resolveJourneyProgressForOutcome("SITE_VISIT_COMPLETED"),
          sp.completedAt || sp.updatedAt,
        );
      } else if (sp.siteVisitDate) {
        addIfValid(
          resolveJourneyProgressForOutcome("SITE_VISIT_PLANNED"),
          sp.updatedAt,
        );
      }
    }

    if (hasCompletedNegotiationRecord(enquiry)) {
      addIfValid(
        resolveJourneyProgressForOutcome("NEGOTIATION"),
        enquiry?.negotiation?.updatedAt,
      );
    }

    if (
      enquiry?.dealDone?.isConfirmed ||
      String(enquiry?.currentStage || "")
        .trim()
        .toUpperCase() === "DEAL_DONE" ||
      String(enquiry?.currentStage || "")
        .trim()
        .toUpperCase() === "04. DEAL DONE"
    ) {
      addIfValid(
        resolveJourneyProgressForOutcome("DEAL_DONE"),
        enquiry?.dealDone?.confirmedAt,
      );
    }
  } else {
    // Reconcile pre-fix persisted milestone records where NEGOTIATION was saved without an 80% milestone
    const negUpdatedMs = enquiry?.negotiation?.updatedAt
      ? new Date(enquiry.negotiation.updatedAt).getTime()
      : enquiry?.lastFollowUpAt
        ? new Date(enquiry.lastFollowUpAt).getTime()
        : 0;
    if (
      (hasCompletedNegotiationRecord(enquiry) ||
        String(enquiry?.lastFollowUpOutcome || "")
          .trim()
          .toUpperCase() === "NEGOTIATION") &&
      !byKey.has("DEAL_DONE") &&
      (latestCorrectionMs === 0 || negUpdatedMs >= latestCorrectionMs)
    ) {
      addIfValid(
        resolveJourneyProgressForOutcome("NEGOTIATION"),
        enquiry?.negotiation?.updatedAt || enquiry?.lastFollowUpAt,
      );
    }
    if (
      (enquiry?.dealDone?.isConfirmed ||
        String(enquiry?.currentStage || "")
          .trim()
          .toUpperCase() === "DEAL_DONE") &&
      !byKey.has("DEAL_DONE") &&
      latestCorrectionMs === 0
    ) {
      addIfValid(
        resolveJourneyProgressForOutcome("DEAL_DONE"),
        enquiry?.dealDone?.confirmedAt,
      );
    }
  }

  const resolvedMilestones = sortJourneyMilestones(Array.from(byKey.values()));

  let maxFromMilestones = -1;
  for (const m of resolvedMilestones) {
    const pct =
      resolveJourneyProgressForOutcome(m.key)?.percentage ??
      Number(m.percentage);
    if (Number.isFinite(pct) && pct > maxFromMilestones) {
      maxFromMilestones = pct;
    }
  }

  const scalarPct =
    typeof enquiry?.journeyProgress === "number"
      ? enquiry.journeyProgress
      : null;
  const legacyFromScalar =
    scalarPct !== null
      ? resolveLegacyJourneyMilestone(scalarPct, enquiry?.journeyProgressStage)
      : null;

  const hasValidQualification =
    resolvedMilestones.length > 0 ||
    (scalarPct !== null && scalarPct > 0) ||
    Boolean(legacyFromScalar) ||
    Boolean(enquiry?.dealDone?.isConfirmed) ||
    String(enquiry?.currentStage || "")
      .trim()
      .toUpperCase() === "DEAL_DONE";

  if (!hasValidQualification) {
    return {
      journeyProgress: 0,
      journeyProgressStage: undefined,
      journeyMilestones: [],
      hasValidQualification: false,
      highestMilestoneKey: undefined,
    };
  }

  const effectivePct = Math.max(
    scalarPct !== null ? scalarPct : 0,
    maxFromMilestones >= 0 ? maxFromMilestones : 0,
    legacyFromScalar ? legacyFromScalar.percentage : 0,
  );

  let effectiveStage: string | undefined =
    enquiry?.journeyProgressStage || undefined;
  let highestMilestoneKey: JourneyMilestoneKey | undefined = undefined;

  const highestMilestones = resolvedMilestones.filter(
    (m) =>
      (resolveJourneyProgressForOutcome(m.key)?.percentage ??
        Number(m.percentage)) === effectivePct,
  );
  if (highestMilestones.length > 0) {
    const scalarMatch = effectiveStage
      ? highestMilestones.find(
          (m) => m.label.toLowerCase() === effectiveStage!.trim().toLowerCase(),
        )
      : undefined;
    const chosen =
      scalarMatch || highestMilestones[highestMilestones.length - 1];
    effectiveStage = chosen.label;
    highestMilestoneKey = chosen.key;
  } else if (legacyFromScalar && legacyFromScalar.percentage === effectivePct) {
    effectiveStage = legacyFromScalar.label;
    highestMilestoneKey = legacyFromScalar.key;
  } else if (effectivePct === 0) {
    effectiveStage = "No Answer";
    highestMilestoneKey = "NO_ANSWER";
  } else if (!effectiveStage) {
    const fallbackMilestone = resolveLegacyJourneyMilestone(
      effectivePct,
      undefined,
    );
    effectiveStage = fallbackMilestone?.label;
    highestMilestoneKey = fallbackMilestone?.key;
  }

  return {
    journeyProgress: effectivePct,
    journeyProgressStage: effectiveStage,
    journeyMilestones: resolvedMilestones,
    hasValidQualification: true,
    highestMilestoneKey,
  };
}

/**
 * Pure strictly forward-only Customer Journey Progress state transition engine:
 * - Never decreases progress percentage.
 * - Never duplicates or overwrites already-completed milestone timestamps/agents.
 * - Rejects earlier lower milestones once a higher milestone is achieved.
 * - Leaves progress untouched on non-matrix outcomes (SWITCHED_OFF, OTHER, terminal closures).
 */
export function computeNextForwardJourneyState(
  currentState: {
    journeyProgress?: number | null;
    journeyProgressStage?: string | null;
    journeyProgressUpdatedAt?: Date | null;
    journeyMilestones?: JourneyMilestoneRecordLike[];
    lastFollowUpAt?: Date | null;
    updatedAt?: Date | null;
    createdAt?: Date | null;
    assignedTo?: unknown;
  },
  incomingOutcome: string | null | undefined,
  actor: { id?: unknown; name?: string },
  now: Date = new Date(),
): {
  changed: boolean;
  journeyProgress: number;
  journeyProgressStage: string | undefined;
  journeyProgressUpdatedAt: Date | undefined;
  journeyMilestones: JourneyMilestoneRecordLike[];
  addedMilestone: JourneyMilestoneRecordLike | null;
} {
  const existingMilestonesRaw = Array.isArray(currentState.journeyMilestones)
    ? currentState.journeyMilestones.map((m) =>
        normalizeMilestoneRecordPercentage(m),
      )
    : [];
  const existingPct =
    typeof currentState.journeyProgress === "number"
      ? currentState.journeyProgress
      : 0;
  let milestones = [...existingMilestonesRaw];
  let seeded = false;

  // Preserve pre-existing scalar legacy milestone cleanly if array was empty
  if (
    milestones.length === 0 &&
    (existingPct > 0 ||
      (existingPct === 0 && currentState.journeyProgressStage))
  ) {
    const legacy = resolveLegacyJourneyMilestone(
      existingPct,
      currentState.journeyProgressStage,
    );
    if (legacy) {
      milestones.push({
        key: legacy.key,
        label: legacy.label,
        percentage: legacy.percentage,
        completedAt:
          currentState.journeyProgressUpdatedAt ||
          currentState.lastFollowUpAt ||
          currentState.updatedAt ||
          currentState.createdAt ||
          now,
        completedBy: (currentState.assignedTo as any) ?? null,
        completedByName: undefined,
      });
      seeded = true;
    }
  }

  const maxFromArray = milestones.reduce(
    (max, m) =>
      Math.max(
        max,
        resolveJourneyProgressForOutcome(m.key)?.percentage ??
          (Number(m.percentage) || 0),
      ),
    0,
  );
  const currentMaxPct = Math.max(existingPct, maxFromArray);

  const incoming = resolveJourneyProgressForOutcome(incomingOutcome);
  if (!incoming) {
    return {
      changed: seeded,
      journeyProgress: currentMaxPct,
      journeyProgressStage: currentState.journeyProgressStage || undefined,
      journeyProgressUpdatedAt:
        currentState.journeyProgressUpdatedAt || undefined,
      journeyMilestones: sortJourneyMilestones(milestones),
      addedMilestone: null,
    };
  }

  // Prevent duplicate milestone completion
  const alreadyCompleted = milestones.some((m) => m.key === incoming.key);
  if (alreadyCompleted) {
    return {
      changed: seeded,
      journeyProgress: currentMaxPct,
      journeyProgressStage: currentState.journeyProgressStage || undefined,
      journeyProgressUpdatedAt:
        currentState.journeyProgressUpdatedAt || undefined,
      journeyMilestones: sortJourneyMilestones(milestones),
      addedMilestone: null,
    };
  }

  // Enforce strict forward-only invariant: reject earlier lower milestones once a higher milestone is completed
  if (incoming.percentage < currentMaxPct) {
    return {
      changed: seeded,
      journeyProgress: currentMaxPct,
      journeyProgressStage: currentState.journeyProgressStage || undefined,
      journeyProgressUpdatedAt:
        currentState.journeyProgressUpdatedAt || undefined,
      journeyMilestones: sortJourneyMilestones(milestones),
      addedMilestone: null,
    };
  }

  const newRecord: JourneyMilestoneRecordLike = {
    key: incoming.key,
    label: incoming.label,
    percentage: incoming.percentage,
    completedAt: now,
    completedBy: (actor.id as any) ?? null,
    completedByName: actor.name || undefined,
  };

  milestones.push(newRecord);
  const nextPct = Math.max(currentMaxPct, incoming.percentage);

  return {
    changed: true,
    journeyProgress: nextPct,
    journeyProgressStage: incoming.label,
    journeyProgressUpdatedAt: now,
    journeyMilestones: sortJourneyMilestones(milestones),
    addedMilestone: newRecord,
  };
}

/**
 * Computes audited Admin milestone correction target state without inventing timestamps for retained steps.
 */
export function computeAdminCorrectedJourneyState(
  existingMilestones: JourneyMilestoneRecordLike[],
  targetMilestoneKey: JourneyMilestoneKey | null,
  actor: { id?: unknown; name?: string },
  now: Date = new Date(),
): {
  journeyProgress: number;
  journeyProgressStage: string | undefined;
  journeyProgressUpdatedAt: Date;
  journeyMilestones: JourneyMilestoneRecordLike[];
} {
  if (!targetMilestoneKey) {
    return {
      journeyProgress: 0,
      journeyProgressStage: undefined,
      journeyProgressUpdatedAt: now,
      journeyMilestones: [],
    };
  }

  const targetInfo = resolveJourneyProgressForOutcome(targetMilestoneKey);
  if (!targetInfo) {
    throw new Error(`Invalid target milestone key: ${targetMilestoneKey}`);
  }

  const targetIndex = MILESTONE_ORDER_INDEX[targetMilestoneKey];
  const retained = existingMilestones.filter((m) => {
    const idx = MILESTONE_ORDER_INDEX[m.key];
    return (
      typeof idx === "number" &&
      idx <= targetIndex &&
      m.percentage <= targetInfo.percentage
    );
  });

  if (!retained.some((m) => m.key === targetMilestoneKey)) {
    retained.push({
      key: targetInfo.key,
      label: targetInfo.label,
      percentage: targetInfo.percentage,
      completedAt: now,
      completedBy: (actor.id as any) ?? null,
      completedByName: actor.name || undefined,
    });
  }

  return {
    journeyProgress: targetInfo.percentage,
    journeyProgressStage: targetInfo.label,
    journeyProgressUpdatedAt: now,
    journeyMilestones: sortJourneyMilestones(retained),
  };
}

export type ManagerPendingSixStageKey =
  | "CONNECTED"
  | "DETAILS_SHARED"
  | "MEETING_SCHEDULED"
  | "MEETING_DONE"
  | "SITE_VISIT_PLANNED"
  | "SITE_VISIT_COMPLETED";

export interface ManagerPendingStageDef {
  stageKey: ManagerPendingSixStageKey;
  stageLabel: string;
  shortLabel: string;
  stageCategory: "CONNECTED" | "DETAILS" | "MEETING" | "SITE_VISIT";
}

export const MANAGER_PENDING_STAGE_DEFINITIONS: ReadonlyArray<ManagerPendingStageDef> =
  [
    {
      stageKey: "CONNECTED",
      stageLabel: "Connected & Discussed",
      shortLabel: "Connected",
      stageCategory: "CONNECTED",
    },
    {
      stageKey: "DETAILS_SHARED",
      stageLabel: "Details Shared",
      shortLabel: "Details Shared",
      stageCategory: "DETAILS",
    },
    {
      stageKey: "MEETING_SCHEDULED",
      stageLabel: "Meeting Planned",
      shortLabel: "Meeting Planned",
      stageCategory: "MEETING",
    },
    {
      stageKey: "MEETING_DONE",
      stageLabel: "Meeting Done",
      shortLabel: "Meeting Done",
      stageCategory: "MEETING",
    },
    {
      stageKey: "SITE_VISIT_PLANNED",
      stageLabel: "Site Visit Planned",
      shortLabel: "Site Visit Planned",
      stageCategory: "SITE_VISIT",
    },
    {
      stageKey: "SITE_VISIT_COMPLETED",
      stageLabel: "Site Visit Done",
      shortLabel: "Site Visit Done",
      stageCategory: "SITE_VISIT",
    },
  ];

export type FollowUpSevenStageKey = ManagerPendingSixStageKey | "DEAL_DONE";

export type FollowUpSevenStageCountField =
  | "connected"
  | "detailsShared"
  | "meetingPlanned"
  | "meetingDone"
  | "siteVisitPlanned"
  | "siteVisitDone"
  | "dealDone";

export interface FollowUpSevenStageDef {
  stageKey: FollowUpSevenStageKey;
  label: string;
  field: FollowUpSevenStageCountField;
  stageCategory: "CONNECTED" | "DETAILS" | "MEETING" | "SITE_VISIT";
}

export const FOLLOW_UP_SEVEN_STAGE_DEFINITIONS: ReadonlyArray<FollowUpSevenStageDef> =
  [
    {
      stageKey: "CONNECTED",
      label: "Connected",
      field: "connected",
      stageCategory: "CONNECTED",
    },
    {
      stageKey: "DETAILS_SHARED",
      label: "Details Shared",
      field: "detailsShared",
      stageCategory: "DETAILS",
    },
    {
      stageKey: "MEETING_SCHEDULED",
      label: "Meeting Planned",
      field: "meetingPlanned",
      stageCategory: "MEETING",
    },
    {
      stageKey: "MEETING_DONE",
      label: "Meeting Done",
      field: "meetingDone",
      stageCategory: "MEETING",
    },
    {
      stageKey: "SITE_VISIT_PLANNED",
      label: "Site Visit Planned",
      field: "siteVisitPlanned",
      stageCategory: "SITE_VISIT",
    },
    {
      stageKey: "SITE_VISIT_COMPLETED",
      label: "Site Visit Done",
      field: "siteVisitDone",
      stageCategory: "SITE_VISIT",
    },
    {
      stageKey: "DEAL_DONE",
      label: "Deal Done",
      field: "dealDone",
      stageCategory: "SITE_VISIT",
    },
  ];

const FOLLOW_UP_SEVEN_STAGE_SET = new Set<string>(
  FOLLOW_UP_SEVEN_STAGE_DEFINITIONS.map((d) => d.stageKey),
);

/**
 * Maps an interaction outcome (or activity type fallback) to one of the 7 canonical follow-up stages.
 */
export function mapOutcomeToSevenStageKey(
  outcome?: string | null,
): FollowUpSevenStageKey | null {
  if (!outcome || typeof outcome !== "string") return null;
  const upper = outcome.trim().toUpperCase();
  if (FOLLOW_UP_SEVEN_STAGE_SET.has(upper)) {
    return upper as FollowUpSevenStageKey;
  }
  return null;
}

/**
 * Classifies a scheduled follow-up entry into one of the 7 exact follow-up stages
 * (Connected, Details Shared, Meeting Planned, Meeting Done, Site Visit Planned, Site Visit Done, Deal Done).
 */
export function resolveFollowUpSevenStage(params: {
  taskPurpose?: string | null;
  latestRelevantOutcome?: string | null;
  lastFollowUpOutcome?: string | null;
  canonicalLeadStage?: string | null;
  isDealDone?: boolean;
  meetingCompleted?: boolean;
  siteVisitCompleted?: boolean;
}): FollowUpSevenStageDef {
  const purpose = (params.taskPurpose || "").trim().toUpperCase();
  const stageUpper = (params.canonicalLeadStage || "").trim().toUpperCase();
  const latestKey = mapOutcomeToSevenStageKey(params.latestRelevantOutcome);
  const lastKey = mapOutcomeToSevenStageKey(params.lastFollowUpOutcome);

  let resolvedKey: FollowUpSevenStageKey | null = null;

  if (
    params.isDealDone ||
    latestKey === "DEAL_DONE" ||
    lastKey === "DEAL_DONE" ||
    stageUpper === "DEAL_DONE" ||
    stageUpper === "04. DEAL DONE"
  ) {
    resolvedKey = "DEAL_DONE";
  } else if (purpose === "SITE_VISIT") {
    resolvedKey = "SITE_VISIT_PLANNED";
  } else if (purpose === "MEETING") {
    resolvedKey = "MEETING_SCHEDULED";
  } else if (latestKey) {
    resolvedKey = latestKey;
  } else if (lastKey) {
    resolvedKey = lastKey;
  } else if (purpose === "EMAIL") {
    resolvedKey = "DETAILS_SHARED";
  } else if (params.siteVisitCompleted) {
    resolvedKey = "SITE_VISIT_COMPLETED";
  } else if (stageUpper === "SITE_VISIT_PLAN") {
    resolvedKey = "SITE_VISIT_PLANNED";
  } else if (params.meetingCompleted) {
    resolvedKey = "MEETING_DONE";
  } else if (stageUpper === "MEETING_PLAN") {
    resolvedKey = "MEETING_SCHEDULED";
  } else {
    resolvedKey = "CONNECTED";
  }

  return (
    FOLLOW_UP_SEVEN_STAGE_DEFINITIONS.find((d) => d.stageKey === resolvedKey) ||
    FOLLOW_UP_SEVEN_STAGE_DEFINITIONS[0]
  );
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

export type FollowUpOutcomeCategoryField =
  | "noAnswer"
  | "callBackRequested"
  | "connected"
  | "detailsShared"
  | "meetingPlanned"
  | "meetingDone"
  | "siteVisitPlanned"
  | "siteVisitDone"
  | "negotiation"
  | "dealDone";

export interface FollowUpOutcomeCategoryDef {
  stageKey: FollowUpTenCategoryKey;
  label: string;
  field: FollowUpOutcomeCategoryField;
  stageCategory: "CONNECTED" | "DETAILS" | "MEETING" | "SITE_VISIT";
}

export const FOLLOW_UP_TEN_CATEGORY_DEFINITIONS: ReadonlyArray<FollowUpOutcomeCategoryDef> =
  [
    {
      stageKey: "NO_ANSWER",
      label: "No Answer",
      field: "noAnswer",
      stageCategory: "CONNECTED",
    },
    {
      stageKey: "CALL_BACK_REQUESTED",
      label: "Call Back Requested",
      field: "callBackRequested",
      stageCategory: "CONNECTED",
    },
    {
      stageKey: "CONNECTED",
      label: "Connected & Discussed",
      field: "connected",
      stageCategory: "CONNECTED",
    },
    {
      stageKey: "DETAILS_SHARED",
      label: "Details Shared",
      field: "detailsShared",
      stageCategory: "DETAILS",
    },
    {
      stageKey: "MEETING_SCHEDULED",
      label: "Meeting Planned",
      field: "meetingPlanned",
      stageCategory: "MEETING",
    },
    {
      stageKey: "MEETING_DONE",
      label: "Meeting Done",
      field: "meetingDone",
      stageCategory: "MEETING",
    },
    {
      stageKey: "SITE_VISIT_PLANNED",
      label: "Site Visit Planned",
      field: "siteVisitPlanned",
      stageCategory: "SITE_VISIT",
    },
    {
      stageKey: "SITE_VISIT_COMPLETED",
      label: "Site Visit Done",
      field: "siteVisitDone",
      stageCategory: "SITE_VISIT",
    },
    {
      stageKey: "NEGOTIATION",
      label: "Negotiation",
      field: "negotiation",
      stageCategory: "SITE_VISIT",
    },
    {
      stageKey: "DEAL_DONE",
      label: "Deal Done",
      field: "dealDone",
      stageCategory: "SITE_VISIT",
    },
  ];

export const FOLLOW_UP_NINE_CATEGORY_DEFINITIONS: ReadonlyArray<
  FollowUpOutcomeCategoryDef & { stageKey: FollowUpNineCategoryKey }
> = FOLLOW_UP_TEN_CATEGORY_DEFINITIONS.slice(0, 9) as ReadonlyArray<
  FollowUpOutcomeCategoryDef & { stageKey: FollowUpNineCategoryKey }
>;

const FOLLOW_UP_TEN_CATEGORY_SET = new Set<string>(
  FOLLOW_UP_TEN_CATEGORY_DEFINITIONS.map((d) => d.stageKey),
);

const FOLLOW_UP_NINE_CATEGORY_SET = new Set<string>(
  FOLLOW_UP_NINE_CATEGORY_DEFINITIONS.map((d) => d.stageKey),
);

export function mapOutcomeToTenCategoryKey(
  outcome?: string | null,
): FollowUpTenCategoryKey | null {
  if (!outcome || typeof outcome !== "string") return null;
  const upper = outcome.trim().toUpperCase();
  if (FOLLOW_UP_TEN_CATEGORY_SET.has(upper)) {
    return upper as FollowUpTenCategoryKey;
  }
  return null;
}

export function mapOutcomeToNineCategoryKey(
  outcome?: string | null,
): FollowUpNineCategoryKey | null {
  if (!outcome || typeof outcome !== "string") return null;
  const upper = outcome.trim().toUpperCase();
  if (FOLLOW_UP_NINE_CATEGORY_SET.has(upper)) {
    return upper as FollowUpNineCategoryKey;
  }
  return null;
}

/**
 * Classifies a scheduled Pending or Future follow-up entry into one of the exact 9 non-deal
 * stage-wise categories (No Answer through Negotiation). Never classifies into Deal Done.
 */
export function resolveScheduleOutcomeCategory(params: {
  taskPurpose?: string | null;
  taskOutcome?: string | null;
  latestInteractionOutcome?: string | null;
  lastFollowUpOutcome?: string | null;
  canonicalLeadStage?: string | null;
  meetingCompleted?: boolean;
  siteVisitCompleted?: boolean;
  isInitialTask?: boolean;
}): FollowUpOutcomeCategoryDef & { stageKey: FollowUpNineCategoryKey } {
  const purpose = (params.taskPurpose || "").trim().toUpperCase();
  const stageUpper = (params.canonicalLeadStage || "").trim().toUpperCase();
  const latestKey = mapOutcomeToNineCategoryKey(
    params.latestInteractionOutcome,
  );
  const lastKey = mapOutcomeToNineCategoryKey(params.lastFollowUpOutcome);
  const rawTaskKey = mapOutcomeToNineCategoryKey(params.taskOutcome);
  // Ignore schema-default CONNECTED outcome on untouched initial tasks
  const taskKey =
    params.isInitialTask && rawTaskKey === "CONNECTED" && !latestKey && !lastKey
      ? null
      : rawTaskKey;

  let resolvedKey: FollowUpNineCategoryKey | null = null;

  if (purpose === "SITE_VISIT") {
    resolvedKey = "SITE_VISIT_PLANNED";
  } else if (purpose === "MEETING") {
    resolvedKey = "MEETING_SCHEDULED";
  } else if (
    taskKey === "CALL_BACK_REQUESTED" &&
    (latestKey === "NO_ANSWER" || lastKey === "NO_ANSWER")
  ) {
    // Preserve No Answer classification when next retry task stores default CALL_BACK_REQUESTED fallback
    resolvedKey = "NO_ANSWER";
  } else if (latestKey) {
    resolvedKey = latestKey;
  } else if (lastKey) {
    resolvedKey = lastKey;
  } else if (taskKey) {
    resolvedKey = taskKey;
  } else if (purpose === "EMAIL") {
    resolvedKey = "DETAILS_SHARED";
  } else if (params.siteVisitCompleted) {
    resolvedKey = "SITE_VISIT_COMPLETED";
  } else if (stageUpper === "SITE_VISIT_PLAN") {
    resolvedKey = "SITE_VISIT_PLANNED";
  } else if (params.meetingCompleted) {
    resolvedKey = "MEETING_DONE";
  } else if (stageUpper === "MEETING_PLAN") {
    resolvedKey = "MEETING_SCHEDULED";
  } else {
    resolvedKey = "CONNECTED";
  }

  return (
    FOLLOW_UP_NINE_CATEGORY_DEFINITIONS.find(
      (d) => d.stageKey === resolvedKey,
    ) || FOLLOW_UP_NINE_CATEGORY_DEFINITIONS[2]
  );
}

const MANAGER_PENDING_SIX_STAGE_SET = new Set<string>(
  MANAGER_PENDING_STAGE_DEFINITIONS.map((d) => d.stageKey),
);

/**
 * Classifies an overdue enquiry + scheduled task into one of the 6 exact Manager Pending
 * follow-up stages using latest relevant interaction outcome + active scheduled task purpose.
 */
export function resolveManagerPendingSixStage(params: {
  taskPurpose?: string | null;
  latestRelevantOutcome?: string | null;
  lastFollowUpOutcome?: string | null;
  canonicalLeadStage?: string | null;
}): ManagerPendingStageDef {
  const purpose = (params.taskPurpose || "").trim().toUpperCase();
  let resolvedKey: ManagerPendingSixStageKey | null = null;

  if (purpose === "SITE_VISIT") {
    resolvedKey = "SITE_VISIT_PLANNED";
  } else if (purpose === "MEETING") {
    resolvedKey = "MEETING_SCHEDULED";
  }

  if (!resolvedKey && params.latestRelevantOutcome) {
    const upper = params.latestRelevantOutcome.trim().toUpperCase();
    if (MANAGER_PENDING_SIX_STAGE_SET.has(upper)) {
      resolvedKey = upper as ManagerPendingSixStageKey;
    }
  }

  if (!resolvedKey && params.lastFollowUpOutcome) {
    const upper = params.lastFollowUpOutcome.trim().toUpperCase();
    if (MANAGER_PENDING_SIX_STAGE_SET.has(upper)) {
      resolvedKey = upper as ManagerPendingSixStageKey;
    }
  }

  if (!resolvedKey) {
    const stageUpper = (params.canonicalLeadStage || "").trim().toUpperCase();
    if (stageUpper === "SITE_VISIT_PLAN") resolvedKey = "SITE_VISIT_PLANNED";
    else if (stageUpper === "MEETING_PLAN") resolvedKey = "MEETING_SCHEDULED";
    else resolvedKey = "CONNECTED";
  }

  return (
    MANAGER_PENDING_STAGE_DEFINITIONS.find((d) => d.stageKey === resolvedKey) ||
    MANAGER_PENDING_STAGE_DEFINITIONS[0]
  );
}

import {
  LeadStageTaskState,
  resolveCurrentOperationalStage,
} from "./currentStageResolver.js";

// Dedicated nine-stage classification for overdue pending follow-ups.
export type ManagerPendingNineStageKey = FollowUpNineCategoryKey;

export interface ManagerPendingNineStageDef extends Omit<
  ManagerPendingStageDef,
  "stageKey"
> {
  stageKey: ManagerPendingNineStageKey;
}

/**
 * Authoritative 7 active Current Stages for Pending, Today's, and Future Follow-up breakdowns.
 * Excludes untouched New Leads, interaction outcomes (No Answer, Switched Off, Call Back),
 * generic Follow-up, Deal Done, DNC, and all closed/rejected categories.
 */
export type FollowUpActiveCurrentStageKey =
  | "CONNECTED"
  | "DETAILS_SHARED"
  | "MEETING_SCHEDULED"
  | "MEETING_DONE"
  | "SITE_VISIT_PLANNED"
  | "SITE_VISIT_COMPLETED"
  | "NEGOTIATION";

export type FollowUpActiveCurrentStageField =
  | "connected"
  | "detailsShared"
  | "meetingPlanned"
  | "meetingDone"
  | "siteVisitPlanned"
  | "siteVisitDone"
  | "negotiation";

export interface FollowUpActiveCurrentStageDef {
  stageKey: FollowUpActiveCurrentStageKey;
  stageCode:
    | "CONNECTED"
    | "DETAILS_SHARED"
    | "MEETING_PLAN"
    | "MEETING_DONE"
    | "SITE_VISIT_PLAN"
    | "SITE_VISIT_COMPLETED"
    | "NEGOTIATION";
  stageLabel: string;
  shortLabel: string;
  field: FollowUpActiveCurrentStageField;
  stageCategory: "CONNECTED" | "DETAILS" | "MEETING" | "SITE_VISIT";
}

export const FOLLOW_UP_ACTIVE_CURRENT_STAGE_DEFINITIONS: ReadonlyArray<FollowUpActiveCurrentStageDef> =
  [
    {
      stageKey: "CONNECTED",
      stageCode: "CONNECTED",
      stageLabel: "Connected & Discussed",
      shortLabel: "Connected & Discussed",
      field: "connected",
      stageCategory: "CONNECTED",
    },
    {
      stageKey: "DETAILS_SHARED",
      stageCode: "DETAILS_SHARED",
      stageLabel: "Details Shared",
      shortLabel: "Details Shared",
      field: "detailsShared",
      stageCategory: "DETAILS",
    },
    {
      stageKey: "MEETING_SCHEDULED",
      stageCode: "MEETING_PLAN",
      stageLabel: "Meeting Planned",
      shortLabel: "Meeting Planned",
      field: "meetingPlanned",
      stageCategory: "MEETING",
    },
    {
      stageKey: "MEETING_DONE",
      stageCode: "MEETING_DONE",
      stageLabel: "Meeting Done",
      shortLabel: "Meeting Done",
      field: "meetingDone",
      stageCategory: "MEETING",
    },
    {
      stageKey: "SITE_VISIT_PLANNED",
      stageCode: "SITE_VISIT_PLAN",
      stageLabel: "Site Visit Planned",
      shortLabel: "Site Visit Planned",
      field: "siteVisitPlanned",
      stageCategory: "SITE_VISIT",
    },
    {
      stageKey: "SITE_VISIT_COMPLETED",
      stageCode: "SITE_VISIT_COMPLETED",
      stageLabel: "Site Visit Done",
      shortLabel: "Site Visit Done",
      field: "siteVisitDone",
      stageCategory: "SITE_VISIT",
    },
    {
      stageKey: "NEGOTIATION",
      stageCode: "NEGOTIATION",
      stageLabel: "Negotiation",
      shortLabel: "Negotiation",
      field: "negotiation",
      stageCategory: "SITE_VISIT",
    },
  ];

const ACTIVE_CURRENT_STAGE_BY_CODE = new Map<string, FollowUpActiveCurrentStageDef>(
  FOLLOW_UP_ACTIVE_CURRENT_STAGE_DEFINITIONS.map((d) => [d.stageCode, d]),
);

const ACTIVE_CURRENT_STAGE_BY_KEY = new Map<string, FollowUpActiveCurrentStageDef>(
  FOLLOW_UP_ACTIVE_CURRENT_STAGE_DEFINITIONS.map((d) => [d.stageKey, d]),
);

export function mapKeyToActiveCurrentStageKey(
  raw?: string | null,
): FollowUpActiveCurrentStageKey | null {
  if (!raw || typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (ACTIVE_CURRENT_STAGE_BY_KEY.has(upper)) {
    return upper as FollowUpActiveCurrentStageKey;
  }
  const byCode = ACTIVE_CURRENT_STAGE_BY_CODE.get(upper);
  return byCode ? byCode.stageKey : null;
}

/**
 * Single authoritative Current Stage resolver adapter for Pending, Today's, and Future Follow-ups.
 * Delegates strictly to `resolveCurrentOperationalStage()` — zero duplicate classification logic.
 * Returns null for untouched New Leads, Deal Done, DNC, and closed/rejected enquiries.
 */
export function resolveActiveFollowUpCurrentStage(
  lead: any,
  options?: {
    isUntouchedNewLead?: boolean;
    taskState?: LeadStageTaskState;
  },
): FollowUpActiveCurrentStageDef | null {
  const resolved = resolveCurrentOperationalStage(lead, options);
  if (resolved.parentCategory !== "PIPELINE" || resolved.isRejected) {
    return null;
  }
  if (resolved.stageCode === "NEW_LEAD") {
    return null;
  }
  return ACTIVE_CURRENT_STAGE_BY_CODE.get(resolved.stageCode) || null;
}

export const MANAGER_PENDING_NINE_STAGE_DEFINITIONS: ReadonlyArray<ManagerPendingNineStageDef> =
  [
    {
      stageKey: "NO_ANSWER",
      stageLabel: "No Answer",
      shortLabel: "No Answer",
      stageCategory: "CONNECTED",
    },
    {
      stageKey: "CALL_BACK_REQUESTED",
      stageLabel: "Call Back Requested",
      shortLabel: "Call Back",
      stageCategory: "CONNECTED",
    },

    ...MANAGER_PENDING_STAGE_DEFINITIONS,

    {
      stageKey: "NEGOTIATION",
      stageLabel: "Negotiation",
      shortLabel: "Negotiation",
      stageCategory: "SITE_VISIT",
    },
  ];
export function resolveManagerPendingNineStage(params: {
  taskPurpose?: string | null;
  latestRelevantOutcome?: string | null;
  lastFollowUpOutcome?: string | null;
  canonicalLeadStage?: string | null;
}): ManagerPendingNineStageDef {
  const purpose = (params.taskPurpose || "").trim().toUpperCase();

  const resolvedKey: ManagerPendingNineStageKey =
    purpose === "SITE_VISIT"
      ? "SITE_VISIT_PLANNED"
      : purpose === "MEETING"
        ? "MEETING_SCHEDULED"
        : mapOutcomeToNineCategoryKey(params.latestRelevantOutcome) ||
          mapOutcomeToNineCategoryKey(params.lastFollowUpOutcome) ||
          resolveManagerPendingSixStage(params).stageKey;

  return (
    MANAGER_PENDING_NINE_STAGE_DEFINITIONS.find(
      (def) => def.stageKey === resolvedKey,
    ) || MANAGER_PENDING_NINE_STAGE_DEFINITIONS[2]
  );
}
export function formatOverdueDurationLabel(overdueMs: number): string {
  const safeMs = Math.max(0, overdueMs);
  const totalMinutes = Math.floor(safeMs / 60000);
  if (totalMinutes < 60) {
    return `${Math.max(1, totalMinutes)}m overdue`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0
      ? `${totalHours}h ${remMinutes}m overdue`
      : `${totalHours}h overdue`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h overdue` : `${days}d overdue`;
}

export function formatOverdueSinceLabel(
  scheduledDate: Date,
  rawTimeStr: string,
  timeZone: string = getBusinessTimezone(),
): string {
  const parts = getZonedDateTimeParts(scheduledDate, timeZone);
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const monthLabel = months[Math.max(0, Math.min(11, parts.month - 1))] || "";
  const timePart = (rawTimeStr || "").trim() || "10:00 AM";
  return `${parts.day} ${monthLabel} ${parts.year}, ${timePart}`;
}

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

export const FUTURE_STAGE_NEXT_ACTIVITY_MAP: Record<
  FollowUpSevenStageKey,
  FutureFollowUpActivityKey | null
> = {
  CONNECTED: "DETAILS_SHARED",
  DETAILS_SHARED: "MEETING_SCHEDULED",
  MEETING_SCHEDULED: "MEETING_DONE",
  MEETING_DONE: "SITE_VISIT_PLANNED",
  SITE_VISIT_PLANNED: "SITE_VISIT_COMPLETED",
  SITE_VISIT_COMPLETED: "DEAL_DONE",
  DEAL_DONE: null,
};

export const FUTURE_STAGE_APPLICABLE_ACTIVITIES: Record<
  FollowUpSevenStageKey,
  ReadonlyArray<FutureFollowUpActivityKey>
> = {
  CONNECTED: ["DETAILS_SHARED"],
  DETAILS_SHARED: ["MEETING_SCHEDULED"],
  MEETING_SCHEDULED: ["MEETING_DONE"],
  MEETING_DONE: ["SITE_VISIT_PLANNED"],
  SITE_VISIT_PLANNED: ["SITE_VISIT_COMPLETED"],
  SITE_VISIT_COMPLETED: ["DEAL_DONE"],
  DEAL_DONE: [],
};

export const FUTURE_ACTIVITY_LABELS: Record<FutureFollowUpActivityKey, string> =
  {
    DETAILS_SHARED: "Details Shared",
    MEETING_SCHEDULED: "Meeting Planned",
    MEETING_DONE: "Meeting Done",
    SITE_VISIT_PLANNED: "Site Visit Planned",
    SITE_VISIT_COMPLETED: "Site Visit Done",
    DEAL_DONE: "Deal Done",
  };

export function normalizeFutureActivityKey(
  raw?: string | null,
): FutureFollowUpActivityKey | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const upper = raw.trim().toUpperCase();
  if (upper === "DETAILS_SHARED" || upper === "DETAIL_SHARED")
    return "DETAILS_SHARED";
  if (
    upper === "MEETING_SCHEDULED" ||
    upper === "MEETING_PLANNED" ||
    upper === "MEETING"
  ) {
    return "MEETING_SCHEDULED";
  }
  if (upper === "MEETING_DONE") return "MEETING_DONE";
  if (
    upper === "SITE_VISIT_PLANNED" ||
    upper === "SITE_PLANNED" ||
    upper === "SITE_VISIT"
  ) {
    return "SITE_VISIT_PLANNED";
  }
  if (upper === "SITE_VISIT_COMPLETED" || upper === "SITE_VISIT_DONE")
    return "SITE_VISIT_COMPLETED";
  if (upper === "DEAL_DONE") return "DEAL_DONE";
  return undefined;
}

function isPlanDocCancelled(plan: any): boolean {
  return Boolean(
    plan && (plan.isCancelled === true || plan.status === "CANCELLED"),
  );
}

function isPlanDocCompleted(plan: any): boolean {
  return Boolean(
    plan &&
    !isPlanDocCancelled(plan) &&
    (plan.isCompleted === true || plan.status === "COMPLETED"),
  );
}

function isPlanDocScheduled(
  plan: any,
  dateField: "meetingDate" | "siteVisitDate",
): boolean {
  return Boolean(
    plan &&
    !isPlanDocCancelled(plan) &&
    !isPlanDocCompleted(plan) &&
    plan[dateField],
  );
}

/**
 * Resolves a lead's actual current CRM journey stage strictly from enquiry state & interaction
 * history (never conflating a future callback/task purpose with the lead's current stage).
 */
export function resolveCurrentLeadStageForFutureMatrix(params: {
  enquiry: any;
  canonicalLeadStage?: string | null;
  latestRelevantOutcome?: string | null;
  taskOutcome?: string | null;
  isDealDone?: boolean;
  isInitialTask?: boolean;
}): FollowUpSevenStageKey | null {
  const enq = params.enquiry;
  const stageUpper = String(
    params.canonicalLeadStage || enq?.currentStage || "",
  )
    .trim()
    .toUpperCase();
  const lastOutcome = String(enq?.lastFollowUpOutcome || "")
    .trim()
    .toUpperCase();
  const latestRel = String(params.latestRelevantOutcome || "")
    .trim()
    .toUpperCase();
  const taskOutcome = String(params.taskOutcome || "")
    .trim()
    .toUpperCase();
  const jpStage = String(enq?.journeyProgressStage || "")
    .trim()
    .toLowerCase();
  const jpPct = Number(enq?.journeyProgress) || 0;

  const milestoneKeys = new Set<string>(
    Array.isArray(enq?.journeyMilestones)
      ? enq.journeyMilestones
          .map((m: any) =>
            typeof m?.key === "string" ? m.key.trim().toUpperCase() : "",
          )
          .filter(Boolean)
      : [],
  );

  if (
    params.isDealDone ||
    Boolean(enq?.dealDone?.isConfirmed) ||
    stageUpper === "DEAL_DONE" ||
    stageUpper === "04. DEAL DONE" ||
    lastOutcome === "DEAL_DONE" ||
    latestRel === "DEAL_DONE" ||
    milestoneKeys.has("DEAL_DONE")
  ) {
    return "DEAL_DONE";
  }

  if (
    isPlanDocCompleted(enq?.siteVisitPlan) ||
    lastOutcome === "SITE_VISIT_COMPLETED" ||
    latestRel === "SITE_VISIT_COMPLETED" ||
    milestoneKeys.has("SITE_VISIT_COMPLETED") ||
    jpStage === "site visit done" ||
    jpStage === "site visit completed"
  ) {
    return "SITE_VISIT_COMPLETED";
  }

  if (
    isPlanDocScheduled(enq?.siteVisitPlan, "siteVisitDate") ||
    lastOutcome === "SITE_VISIT_PLANNED" ||
    latestRel === "SITE_VISIT_PLANNED" ||
    stageUpper === "SITE_VISIT_PLAN" ||
    stageUpper === "03. SITE VISIT PLAN" ||
    milestoneKeys.has("SITE_VISIT_PLANNED") ||
    jpStage === "site visit planned"
  ) {
    return "SITE_VISIT_PLANNED";
  }

  if (
    isPlanDocCompleted(enq?.meetingPlan) ||
    lastOutcome === "MEETING_DONE" ||
    latestRel === "MEETING_DONE" ||
    milestoneKeys.has("MEETING_DONE") ||
    jpStage === "meeting done"
  ) {
    return "MEETING_DONE";
  }

  if (
    isPlanDocScheduled(enq?.meetingPlan, "meetingDate") ||
    lastOutcome === "MEETING_SCHEDULED" ||
    latestRel === "MEETING_SCHEDULED" ||
    stageUpper === "MEETING_PLAN" ||
    stageUpper === "02. MEETING PLAN" ||
    milestoneKeys.has("MEETING_SCHEDULED") ||
    jpStage === "meeting planned"
  ) {
    return "MEETING_SCHEDULED";
  }

  if (
    lastOutcome === "DETAILS_SHARED" ||
    latestRel === "DETAILS_SHARED" ||
    milestoneKeys.has("DETAILS_SHARED") ||
    jpStage === "details shared" ||
    jpStage === "detail shared"
  ) {
    return "DETAILS_SHARED";
  }

  if (
    lastOutcome === "CONNECTED" ||
    latestRel === "CONNECTED" ||
    milestoneKeys.has("CONNECTED") ||
    jpStage === "connected & discussed" ||
    jpStage === "connected" ||
    jpPct >= 10 ||
    (!params.isInitialTask && taskOutcome === "CONNECTED")
  ) {
    return "CONNECTED";
  }

  return null;
}

/**
 * Maps an active future follow-up entry to (Current Stage, Expected Next Activity)
 * per the CRM journey progression:
 *   Connected -> Details Shared
 *   Details Shared -> Meeting Planned
 *   Meeting Planned -> Meeting Done
 *   Meeting Done -> Site Visit Planned
 *   Site Visit Planned -> Site Visit Done
 *   Site Visit Done -> Deal Done
 *   Deal Done -> No further follow-up (returns null)
 */
export function resolveFutureStageProgression(params: {
  enquiry: any;
  canonicalLeadStage?: string | null;
  latestRelevantOutcome?: string | null;
  taskOutcome?: string | null;
  isDealDone?: boolean;
  isInitialTask?: boolean;
}): {
  currentStageKey: FollowUpSevenStageKey;
  currentStageLabel: string;
  nextActivityKey: FutureFollowUpActivityKey;
  nextActivityLabel: string;
} | null {
  const currentStageKey = resolveCurrentLeadStageForFutureMatrix(params);
  if (!currentStageKey) return null;

  const nextActivityKey = FUTURE_STAGE_NEXT_ACTIVITY_MAP[currentStageKey];
  if (!nextActivityKey) return null;

  const def = FOLLOW_UP_SEVEN_STAGE_DEFINITIONS.find(
    (d) => d.stageKey === currentStageKey,
  );
  return {
    currentStageKey,
    currentStageLabel: def?.label || currentStageKey,
    nextActivityKey,
    nextActivityLabel: FUTURE_ACTIVITY_LABELS[nextActivityKey],
  };
}

export function createEmptyFutureStageMatrix(): FutureFollowUpMatrixRow[] {
  return FOLLOW_UP_SEVEN_STAGE_DEFINITIONS.map((def) => {
    const applicable = FUTURE_STAGE_APPLICABLE_ACTIVITIES[def.stageKey];
    return {
      stageKey: def.stageKey,
      stageLabel: def.label,
      detailsShared: applicable.includes("DETAILS_SHARED") ? 0 : "N/A",
      meetingPlanned: applicable.includes("MEETING_SCHEDULED") ? 0 : "N/A",
      meetingDone: applicable.includes("MEETING_DONE") ? 0 : "N/A",
      siteVisitPlanned: applicable.includes("SITE_VISIT_PLANNED") ? 0 : "N/A",
      siteVisitDone: applicable.includes("SITE_VISIT_COMPLETED") ? 0 : "N/A",
      dealDone: applicable.includes("DEAL_DONE") ? 0 : "N/A",
      total: 0,
    };
  });
}
