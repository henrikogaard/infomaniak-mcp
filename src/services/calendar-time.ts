// A date-time that carries its own offset: "2026-12-20T15:00:00Z", "...+02:00", "...-1000", "...+02".
const EXPLICIT_OFFSET_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}(?::?\d{2})?)$/i;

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
