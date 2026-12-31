import { convertWallClock, DAY_MS, isValidTimezone, msToNaive, naiveToMs } from "./calendar-time.js";

export interface AvailabilityEvent {
  id?: string | number;
  title?: string;
  start: string;
  end: string;
  fullday?: boolean | null;
  freebusy?: string | null;
  timezone_start?: string | null;
  timezone_end?: string | null;
}

export interface FreeWindow {
  start: string;
  end: string;
  minutes: number;
}

export interface FreeTimeOptions {
  events: AvailabilityEvent[];
  /** The user's timezone; all input and output wall-clock times are in it. */
  timezone: string;
  from: string;
  to: string;
  durationMinutes: number;
  /** Working hours in minutes after midnight. */
  workStartMinutes: number;
  workEndMinutes: number;
  /** 0 = Sunday ... 6 = Saturday */
  weekdays: number[];
  bufferMinutes?: number;
  limit?: number;
}

const MINUTE_MS = 60_000;

/** `convertWallClock` for wall-clock times on the naive timeline. */
export function convertNaiveMs(wallMs: number, fromTimezone: string, toTimezone: string): number {
  if (fromTimezone === toTimezone) return wallMs;
  return naiveToMs(convertWallClock(msToNaive(wallMs), fromTimezone, toTimezone)) ?? wallMs;
}

/** Busy intervals (naive wall-clock ms in the user's timezone) for the events that really block time. */
export function busyIntervals(
  events: AvailabilityEvent[],
  timezone: string,
): Array<[number, number]> {
  const intervals: Array<[number, number]> = [];
  for (const event of events) {
    if (event.freebusy?.toLowerCase() === "free") continue;
    let start = naiveToMs(event.start);
    let end = naiveToMs(event.end);
    if (start === undefined || end === undefined) continue;
    if (event.fullday) {
      // All-day events are dates: block whole days, including a single-day event whose end date equals its start.
      start = Math.floor(start / DAY_MS) * DAY_MS;
      end = Math.max(Math.ceil(end / DAY_MS) * DAY_MS, start + DAY_MS);
    } else {
      const startZone = event.timezone_start && isValidTimezone(event.timezone_start) ? event.timezone_start : timezone;
      const endZone = event.timezone_end && isValidTimezone(event.timezone_end) ? event.timezone_end : startZone;
      start = convertNaiveMs(start, startZone, timezone);
      end = convertNaiveMs(end, endZone, timezone);
    }
    if (end > start) intervals.push([start, end]);
  }
  return intervals.sort((left, right) => left[0] - right[0]);
}

export function computeFreeWindows(options: FreeTimeOptions): FreeWindow[] {
  const fromMs = naiveToMs(options.from);
  const toMs = naiveToMs(options.to);
  if (fromMs === undefined || toMs === undefined || toMs <= fromMs) {
    throw new Error("from and to must be valid ISO 8601 values with to after from.");
  }
  const durationMs = options.durationMinutes * MINUTE_MS;
  const bufferMs = (options.bufferMinutes ?? 0) * MINUTE_MS;
  const limit = options.limit ?? 20;

  const busy = busyIntervals(options.events, options.timezone).map(
    ([start, end]): [number, number] => [start - bufferMs, end + bufferMs],
  );

  const windows: FreeWindow[] = [];
  for (let day = Math.floor(fromMs / DAY_MS) * DAY_MS; day < toMs && windows.length < limit; day += DAY_MS) {
    if (!options.weekdays.includes(new Date(day).getUTCDay())) continue;
    const workStart = Math.max(day + options.workStartMinutes * MINUTE_MS, fromMs);
    const workEnd = Math.min(day + options.workEndMinutes * MINUTE_MS, toMs);
    if (workEnd - workStart < durationMs) continue;

    let cursor = workStart;
    for (const [busyStart, busyEnd] of busy) {
      if (busyEnd <= cursor) continue;
      if (busyStart >= workEnd) break;
      if (busyStart - cursor >= durationMs) {
        windows.push(toWindow(cursor, busyStart));
      }
      cursor = Math.max(cursor, busyEnd);
      if (cursor >= workEnd) break;
    }
    if (workEnd - cursor >= durationMs) {
      windows.push(toWindow(cursor, workEnd));
    }
  }
  return windows.slice(0, limit);
}

function toWindow(startMs: number, endMs: number): FreeWindow {
  return { start: msToNaive(startMs), end: msToNaive(endMs), minutes: Math.round((endMs - startMs) / MINUTE_MS) };
}

export function parseClockTime(value: string): number {
  const match = value.trim().match(/^(\d{1,2}):(\d{2})$/);
  const minutes = match ? Number(match[1]) * 60 + Number(match[2]) : Number.NaN;
  if (!match || Number(match[2]) > 59 || minutes > 24 * 60) {
    throw new Error(`Invalid time "${value}"; use HH:mm, e.g. 09:00.`);
  }
  return minutes;
}

const WEEKDAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

export function parseWeekdays(values: string[] | undefined): number[] {
  if (!values || values.length === 0) return [1, 2, 3, 4, 5];
  return [
    ...new Set(
      values.map((value) => {
        const index = WEEKDAY_INDEX[value.trim().toLowerCase().slice(0, 3)];
        if (index === undefined)
          throw new Error(`Unknown weekday "${value}"; use mon, tue, wed, thu, fri, sat or sun.`);
        return index;
      }),
    ),
  ];
}
