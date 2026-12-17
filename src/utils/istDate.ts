import {
  getZonedDateTimeParts,
  shiftCalendarDateKey,
  zonedDateTimeToUtcDate,
} from './followUpSchedule.js';

export const IST_TIMEZONE = 'Asia/Kolkata';

const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates that a string is a real YYYY-MM-DD calendar date.
 */
export function isValidIstDateKey(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!DATE_KEY_REGEX.test(trimmed)) return false;
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = parseInt(yStr, 10);
  const m = parseInt(mStr, 10);
  const d = parseInt(dStr, 10);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Returns the canonical YYYY-MM-DD business date key in Asia/Kolkata.
 */
export function getIstDateKey(date: Date = new Date()): string {
  return getZonedDateTimeParts(date, IST_TIMEZONE).dateKey;
}

/**
 * Returns exact UTC [startUtc, endExclusiveUtc) boundaries for a single IST date key.
 * startUtc = 00:00:00.000 IST of dateKey (inclusive)
 * endExclusiveUtc = 00:00:00.000 IST of next day (exclusive)
 */
export function getIstDayBounds(dateKey: string): {
  dateKey: string;
  startUtc: Date;
  endExclusiveUtc: Date;
} {
  if (!isValidIstDateKey(dateKey)) {
    throw new Error(`Invalid IST date key: ${String(dateKey)}`);
  }
  const nextDateKey = shiftCalendarDateKey(dateKey, 1);
  const startUtc = zonedDateTimeToUtcDate(dateKey, '00:00', IST_TIMEZONE);
  const endExclusiveUtc = zonedDateTimeToUtcDate(nextDateKey, '00:00', IST_TIMEZONE);
  if (!startUtc || !endExclusiveUtc) {
    throw new Error(`Unable to resolve IST day boundaries for ${dateKey}`);
  }
  return { dateKey, startUtc, endExclusiveUtc };
}

/**
 * Returns exact UTC [startUtc, endExclusiveUtc) boundaries for an inclusive IST date range.
 */
export function getIstRangeBounds(
  startDateKey: string,
  endDateKey: string,
): {
  startDateKey: string;
  endDateKey: string;
  startUtc: Date;
  endExclusiveUtc: Date;
} {
  if (!isValidIstDateKey(startDateKey) || !isValidIstDateKey(endDateKey)) {
    throw new Error(`Invalid IST date range: ${startDateKey} to ${endDateKey}`);
  }
  if (startDateKey > endDateKey) {
    throw new Error('Start date cannot be later than end date');
  }
  const startUtc = getIstDayBounds(startDateKey).startUtc;
  const endExclusiveUtc = getIstDayBounds(endDateKey).endExclusiveUtc;
  return { startDateKey, endDateKey, startUtc, endExclusiveUtc };
}

/**
 * Enumerates YYYY-MM-DD IST date keys from startDateKey through endDateKey inclusive.
 */
export function enumerateIstDateKeys(
  startDateKey: string,
  endDateKey: string,
  maxDays = 93,
): string[] {
  if (!isValidIstDateKey(startDateKey) || !isValidIstDateKey(endDateKey)) {
    return [];
  }
  if (startDateKey > endDateKey) return [];
  const keys: string[] = [];
  let cursor = startDateKey;
  while (cursor <= endDateKey && keys.length < maxDays) {
    keys.push(cursor);
    cursor = shiftCalendarDateKey(cursor, 1);
  }
  return keys;
}

/**
 * Resolves standard date preset bounds capped at todayIstKey (never future dates).
 */
export function resolveReportFilterDateRange(params: {
  preset?: string;
  startDate?: string;
  endDate?: string;
  referenceNow?: Date;
}): {
  preset: string;
  todayKey: string;
  startDateKey: string;
  endDateKey: string;
  startUtc: Date;
  endExclusiveUtc: Date;
} {
  const now = params.referenceNow ?? new Date();
  const todayParts = getZonedDateTimeParts(now, IST_TIMEZONE);
  const todayKey = todayParts.dateKey;
  const rawPreset = (params.preset || 'today').trim().toLowerCase();

  let startDateKey = todayKey;
  let endDateKey = todayKey;

  if (rawPreset === 'yesterday') {
    const y = shiftCalendarDateKey(todayKey, -1);
    startDateKey = y;
    endDateKey = y;
  } else if (rawPreset === 'week' || rawPreset === 'this_week') {
    const utcDay = new Date(
      Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day),
    ).getUTCDay();
    const diffToMonday = (utcDay + 6) % 7;
    startDateKey = shiftCalendarDateKey(todayKey, -diffToMonday);
    endDateKey = todayKey;
  } else if (rawPreset === 'last_week') {
    const utcDay = new Date(
      Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day),
    ).getUTCDay();
    const diffToMonday = (utcDay + 6) % 7;
    const currentMonday = shiftCalendarDateKey(todayKey, -diffToMonday);
    startDateKey = shiftCalendarDateKey(currentMonday, -7);
    endDateKey = shiftCalendarDateKey(currentMonday, -1);
  } else if (rawPreset === 'month' || rawPreset === 'this_month') {
    startDateKey = `${todayParts.year}-${String(todayParts.month).padStart(2, '0')}-01`;
    endDateKey = todayKey;
  } else if (rawPreset === 'last_month') {
    const prevYear = todayParts.month === 1 ? todayParts.year - 1 : todayParts.year;
    const prevMonth = todayParts.month === 1 ? 12 : todayParts.month - 1;
    const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
    startDateKey = `${prevYear}-${String(prevMonth).padStart(2, '0')}-01`;
    endDateKey = `${prevYear}-${String(prevMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  } else if (rawPreset === 'custom') {
    const s = isValidIstDateKey(params.startDate) ? params.startDate.trim() : todayKey;
    const e = isValidIstDateKey(params.endDate) ? params.endDate.trim() : s;
    startDateKey = s <= e ? s : e;
    endDateKey = e >= s ? e : s;
    if (endDateKey > todayKey) endDateKey = todayKey;
    if (startDateKey > endDateKey) startDateKey = endDateKey;
  }

  const { startUtc, endExclusiveUtc } = getIstRangeBounds(startDateKey, endDateKey);
  return {
    preset: rawPreset,
    todayKey,
    startDateKey,
    endDateKey,
    startUtc,
    endExclusiveUtc,
  };
}

/**
 * Formats an IST date key like "16 December 2026".
 */
export function formatIstLongDate(dateKey: string): string {
  if (!isValidIstDateKey(dateKey)) return dateKey;
  const noonUtc = zonedDateTimeToUtcDate(dateKey, '12:00', IST_TIMEZONE);
  if (!noonUtc) return dateKey;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TIMEZONE,
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(noonUtc);
}

/**
 * Formats a Date into IST readable timestamp e.g. "16 Dec 2026, 06:05 PM".
 */
export function formatIstDateTime(value?: Date | string | null): string {
  if (!value) return '--';
  const dt = value instanceof Date ? value : new Date(value);
  if (isNaN(dt.getTime())) return '--';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(dt);
}
