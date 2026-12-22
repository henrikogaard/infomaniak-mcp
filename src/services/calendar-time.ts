// A date-time that carries its own offset: "2026-12-20T15:00:00Z", "...+02:00", "...-1000", "...+02".
const EXPLICIT_OFFSET_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}(?::?\d{2})?)$/i;

/** Throws for a day the month does not have. Date would turn 2026-02-30 into March 2 without a word. */
function assertDayExists(value: string): void {
  const date = value.trim().slice(0, 10);
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`"${value}" is not a valid date-time.`);
  }
}

/** True when the value is a date-time that names its own UTC offset (a trailing Z or +hh:mm). */
export function hasExplicitOffset(value: string): boolean {
  return EXPLICIT_OFFSET_PATTERN.test(value.trim());
}

/**
 * Convert a date-time with an offset to "YYYY-MM-DD HH:mm:ss" wall-clock time in `timezone`,
 * keeping the same moment. The Calendar API takes wall-clock times in the account's timezone,
 * so "2026-12-20T15:00:00Z" for an account in Europe/Oslo becomes "2026-12-20 16:00:00".
 */
export function offsetToWallClock(value: string, timezone: string): string {
  const match = value.trim().match(EXPLICIT_OFFSET_PATTERN);
  if (!match) {
    throw new Error(`Not a date-time with an offset: ${value}`);
  }
  assertDayExists(value);
  const [, date, time, seconds, rawOffset] = match;
  let offset = rawOffset.toUpperCase();
  if (offset !== "Z") {
    const digits = offset.slice(1).replace(":", "");
    offset = `${offset[0]}${digits.slice(0, 2)}:${digits.slice(2) || "00"}`;
  }
  const instant = new Date(`${date}T${time}:${seconds ?? "00"}${offset}`);
  if (Number.isNaN(instant.getTime())) {
    throw new Error(`"${value}" is not a valid date-time.`);
  }
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(instant);
  } catch (error) {
    throw new Error(`Cannot convert to the account timezone "${timezone}".`, { cause: error });
  }
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "00";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
}

/** UTC offset of `timezone` at an instant, in milliseconds. */
function timezoneOffsetMs(timezone: string, instantMs: number): number {
  const wallClock = offsetToWallClock(new Date(instantMs).toISOString(), timezone);
  return Date.parse(`${wallClock.replace(" ", "T")}Z`) - instantMs;
}

/**
 * Convert "YYYY-MM-DD HH:mm:ss" wall-clock time in one timezone to the wall-clock time of the
 * same moment in another: "2026-12-21 09:00:00" in America/Los_Angeles is "2026-12-21 17:00:00" in UTC.
 */
export function convertWallClock(value: string, fromTimezone: string, toTimezone: string): string {
  if (fromTimezone === toTimezone) return value;
  assertDayExists(value);
  const wallMs = Date.parse(`${value.replace(" ", "T")}Z`);
  if (Number.isNaN(wallMs)) {
    throw new Error(`"${value}" is not a valid date-time.`);
  }
  // The offset depends on the moment being looked for, so the first estimate is corrected once.
  const estimate = wallMs - timezoneOffsetMs(fromTimezone, wallMs);
  const instant = wallMs - timezoneOffsetMs(fromTimezone, estimate);
  return offsetToWallClock(new Date(instant).toISOString(), toTimezone);
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

// Helpers for the Calendar API's "wall clock" timestamps ("YYYY-MM-DD HH:mm:ss" with no
// offset). Values are treated as plain wall-clock numbers on a UTC timeline, which is
// only used for ordering and arithmetic, never shown as UTC.

const NAIVE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/;

/** Wall-clock timestamp to milliseconds on a naive timeline. Returns undefined if unparseable. */
export function naiveToMs(value: string): number | undefined {
  const match = value.trim().match(NAIVE_PATTERN);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second] = match;
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour ?? 0),
    Number(minute ?? 0),
    Number(second ?? 0),
  );
}

export function msToNaive(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return (
    `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  );
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Splits [fromMs, toMs] into consecutive windows of at most windowMs. */
export function splitWindows(fromMs: number, toMs: number, windowMs: number): Array<{ from: number; to: number }> {
  const windows: Array<{ from: number; to: number }> = [];
  for (let start = fromMs; start < toMs; start += windowMs) {
    windows.push({ from: start, to: Math.min(start + windowMs, toMs) });
  }
  return windows;
}
