import type { DateOffsetMode, DateOffsetUnit } from "./types";

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const NAIVE_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/;
const ISO_PREFIX_YMD_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2}):(\d{2}))?/;
const ISO_OFFSET_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

export type DateOffsetPolicy = "preserve" | "ignore" | "dayjs";

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function isValidCalendarYmd(year: number, month: number, day: number): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function getTzFormatter(timezone: string): Intl.DateTimeFormat | null {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });
      formatterCache.set(timezone, fmt);
    } catch {
      return null;
    }
  }
  return fmt;
}

/** Return `true` if `timezone` is accepted by `Intl.DateTimeFormat`. */
export function isValidTimezone(timezone: string): boolean {
  return Boolean(timezone) && getTzFormatter(timezone) !== null;
}

/**
 * Parse a timestamp or date value into UTC epoch milliseconds.
 * Handles ISO-8601 strings, Date objects, epoch numbers, and naive SQL strings
 * (`YYYY-MM-DD HH:mm:ss`) interpreted in `storedTimezone` (e.g., `"Asia/Kolkata"`
 * for `qualifier_slot` vs `"UTC"` for `created_at`).
 */
export function parseToEpochMs(
  raw: unknown,
  storedTimezone = "UTC",
  offsetPolicy: DateOffsetPolicy = "preserve",
): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof raw !== "string") return null;

  const text = raw.trim();
  if (!text) return null;

  // Date-only string YYYY-MM-DD -> midnight in storedTimezone
  if (CALENDAR_DATE_RE.test(text)) {
    return naiveWallClockToEpochMs(`${text} 00:00:00`, storedTimezone);
  }

  // Naive wall-clock datetime without offset/Z
  if (NAIVE_DATETIME_RE.test(text)) {
    return naiveWallClockToEpochMs(text, storedTimezone);
  }

  // Reject silent JS Date.parse calendar rollover on ISO-prefixed strings (e.g. 2026-02-31T00:00:00Z).
  const isoPrefix = ISO_PREFIX_YMD_RE.exec(text);
  if (isoPrefix) {
    const year = Number(isoPrefix[1]);
    const month = Number(isoPrefix[2]);
    const day = Number(isoPrefix[3]);
    if (!isValidCalendarYmd(year, month, day)) return null;
    if (isoPrefix[4] !== undefined) {
      const hour = Number(isoPrefix[4]);
      const minute = Number(isoPrefix[5]);
      const second = Number(isoPrefix[6]);
      if (hour > 23 || minute > 59 || second > 59) return null;
    }
  }

  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) return null;
  if (offsetPolicy === "preserve") return parsed;

  const offsetDate = ISO_OFFSET_DATETIME_RE.exec(text);
  if (!offsetDate) return parsed;
  if (offsetPolicy === "ignore") {
    const [, date, time, seconds = ":00"] = offsetDate;
    return naiveWallClockToEpochMs(`${date} ${time}${seconds}`, storedTimezone);
  }
  // Day.js timezone parsing projects the UTC clock of a zoned string into the
  // requested zone. An explicit numeric offset can change the clock first.
  return naiveWallClockToEpochMs(
    new Date(parsed).toISOString().slice(0, -1),
    storedTimezone,
  );
}

function naiveWallClockToEpochMs(
  naive: string,
  timezone: string,
): number | null {
  const m = NAIVE_DATETIME_RE.exec(naive);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    !isValidCalendarYmd(year, month, day)
  ) {
    return null;
  }
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;

  const utcGuessWholeSec = Date.UTC(year, month - 1, day, hour, minute, second);
  if (timezone === "UTC" || timezone === "Etc/UTC") {
    return utcGuessWholeSec + ms;
  }

  // Compute offset at utcGuessWholeSec using Intl.DateTimeFormat (handles IANA rules including IST +05:30).
  const parts = extractParts(utcGuessWholeSec, timezone);
  if (!parts) return null;
  const representedAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const offsetMs = representedAsUtc - utcGuessWholeSec;
  const candidate = utcGuessWholeSec - offsetMs;

  // One refinement step across DST boundaries.
  const verifyParts = extractParts(candidate, timezone);
  if (!verifyParts) return null;
  const verifyAsUtc = Date.UTC(
    verifyParts.year,
    verifyParts.month - 1,
    verifyParts.day,
    verifyParts.hour,
    verifyParts.minute,
    verifyParts.second,
  );
  return candidate - (verifyAsUtc - utcGuessWholeSec) + ms;
}

function extractParts(
  epochMs: number,
  timezone: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} | null {
  if (!Number.isFinite(epochMs)) return null;
  const fmt = getTzFormatter(timezone);
  if (!fmt) return null;
  try {
    const parts = fmt.formatToParts(new Date(epochMs));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== "literal") map[p.type] = Number(p.value);
    }
    const rawHour = map.hour ?? 0;
    return {
      year: map.year ?? 1970,
      month: map.month ?? 1,
      day: map.day ?? 1,
      hour: rawHour === 24 ? 0 : rawHour,
      minute: map.minute ?? 0,
      second: map.second ?? 0,
    };
  } catch {
    return null;
  }
}

/** Add local calendar days, optionally returning the target day's final millisecond. */
export function addCalendarDays(
  epochMs: number,
  days: number,
  timezone: string,
  endOfDay = false,
): string | null {
  const parts = extractParts(epochMs, timezone);
  if (!parts || !Number.isFinite(days)) return null;
  const offset = Math.round(days);
  if (offset === 0 && !endOfDay) return new Date(epochMs).toISOString();
  const day = new Date(0);
  day.setUTCFullYear(parts.year, parts.month - 1, parts.day + offset);
  if (!Number.isFinite(day.getTime())) return null;
  const date = day.toISOString().split("T")[0];
  const pad = (value: number) => String(value).padStart(2, "0");
  const ms = String(((Math.trunc(epochMs) % 1000) + 1000) % 1000).padStart(
    3,
    "0",
  );
  const time = endOfDay
    ? "23:59:59.999"
    : `${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}.${ms}`;
  const result = naiveWallClockToEpochMs(`${date} ${time}`, timezone);
  return result === null ? null : new Date(result).toISOString();
}

/** Format an epoch ms instant as `YYYY-MM-DD` in `timezone`. */
export function toCalendarDateString(
  epochMs: number,
  timezone = "UTC",
): string {
  const parts = extractParts(epochMs, timezone);
  if (!parts) return "";
  const y = String(parts.year).padStart(4, "0");
  const m = String(parts.month).padStart(2, "0");
  const d = String(parts.day).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Find an occurrence of a weekday in the given local calendar. */
export function nextWeekday(
  epochMs: number,
  timezone: string,
  weekday: number,
  occurrence = 1,
  inclusive = false,
  endOfDay = false,
): string | null {
  if (
    !Number.isInteger(weekday) ||
    weekday < 0 ||
    weekday > 6 ||
    !Number.isSafeInteger(occurrence) ||
    occurrence < 1
  )
    return null;
  const calendarDay = toCalendarDateString(epochMs, timezone);
  const dayNumber = calendarDateToDayNumber(calendarDay);
  if (dayNumber === null) return null;
  // 1970-01-01 (day zero) was a Thursday.
  const currentWeekday = (((dayNumber + 4) % 7) + 7) % 7;
  const distance = (weekday - currentWeekday + 7) % 7;
  const first = distance === 0 && !inclusive ? 7 : distance;
  return addCalendarDays(
    epochMs,
    first + 7 * (occurrence - 1),
    timezone,
    endOfDay,
  );
}

/** Return the first or last millisecond of a local calendar week or month. */
export function dateBoundary(
  epochMs: number,
  timezone: string,
  unit: "week" | "month",
  boundary: "start" | "end",
  weekStartsOn = 1,
): string | null {
  const parts = extractParts(epochMs, timezone);
  if (!parts) return null;
  const day = new Date(0);
  const isEnd = boundary === "end";

  if (unit === "week") {
    if (!Number.isInteger(weekStartsOn) || weekStartsOn < 0 || weekStartsOn > 6)
      return null;
    day.setUTCFullYear(parts.year, parts.month - 1, parts.day);
    const daysSinceStart = (day.getUTCDay() - weekStartsOn + 7) % 7;
    day.setUTCDate(parts.day - daysSinceStart + (isEnd ? 6 : 0));
  } else {
    day.setUTCFullYear(
      parts.year,
      isEnd ? parts.month : parts.month - 1,
      isEnd ? 0 : 1,
    );
  }
  if (!Number.isFinite(day.getTime())) return null;
  const date = day.toISOString().split("T")[0];
  const time = isEnd ? "23:59:59.999" : "00:00:00.000";
  const result = naiveWallClockToEpochMs(`${date} ${time}`, timezone);
  return result === null ? null : new Date(result).toISOString();
}

/** Convert `YYYY-MM-DD` to integer day number (days since 1970-01-01) for exact calendar arithmetic. */
export function calendarDateToDayNumber(dateStr: string): number | null {
  const m = CALENDAR_DATE_RE.exec(dateStr.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidCalendarYmd(year, month, day)) return null;
  const utc = Date.UTC(year, month - 1, day);
  return Math.floor(utc / MS_PER_DAY);
}

/**
 * Compute signed offset `now - anchor` in the requested unit.
 * - Positive means `now` is AFTER `anchor`.
 * - Negative means `now` is BEFORE `anchor` (countdown).
 * - Zero (`calendarDays`) means `now` and `anchor` fall on the same calendar date in `timezone`.
 */
export function computeDateOffset(
  nowMs: number,
  anchorMs: number,
  unit: DateOffsetUnit,
  timezone = "UTC",
): number {
  if (!isValidTimezone(timezone)) return Number.NaN;
  if (unit === "hours") {
    return (nowMs - anchorMs) / MS_PER_HOUR;
  }
  if (unit === "days") {
    return (nowMs - anchorMs) / MS_PER_DAY;
  }
  const nowDay = calendarDateToDayNumber(toCalendarDateString(nowMs, timezone));
  const anchorDay = calendarDateToDayNumber(
    toCalendarDateString(anchorMs, timezone),
  );
  if (nowDay === null || anchorDay === null) return Number.NaN;
  return nowDay - anchorDay;
}

/**
 * Evaluate `relativeOffset` predicate: checks whether `now - anchor` falls
 * within `[min, max]` (inclusive, null bound = open-ended).
 */
export function matchesRelativeOffset(params: {
  nowMs: number;
  anchorRaw: unknown;
  storedTimezone?: string;
  offsetPolicy?: DateOffsetPolicy;
  evalTimezone: string;
  min: number | null;
  max: number | null;
  unit: DateOffsetUnit;
  mode?: DateOffsetMode;
}): { matched: boolean; offset: number | null } {
  const anchorMs = parseToEpochMs(
    params.anchorRaw,
    params.storedTimezone ?? "UTC",
    params.offsetPolicy,
  );
  if (anchorMs === null) return { matched: false, offset: null };

  const offset = computeDateOffset(
    params.nowMs,
    anchorMs,
    params.unit,
    params.evalTimezone,
  );
  if (Number.isNaN(offset)) return { matched: false, offset: null };

  if (params.mode === "elapsed" && offset < 0) {
    return { matched: false, offset };
  }
  if (params.min !== null && offset < params.min) {
    return { matched: false, offset };
  }
  if (params.max !== null && offset > params.max) {
    return { matched: false, offset };
  }
  return { matched: true, offset };
}
