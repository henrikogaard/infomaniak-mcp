import type { Config } from "../config.js";
import { apiPathSegment, InfomaniakAPI } from "./infomaniak-api.js";
import { convertWallClock, hasExplicitOffset, isValidTimezone, offsetToWallClock } from "./calendar-time.js";

interface ApiResponse {
  data?: unknown;
}

interface Calendar {
  id: string;
  name: string;
  color?: string;
  [key: string]: unknown;
}

interface CalendarEvent {
  id: string;
  calendar_id?: string | number;
  uid?: string;
  type?: string;
  title: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
  fullday?: boolean;
  timezone_start?: string;
  timezone_end?: string;
  freebusy?: string;
  attendees?: Attendee[];
  rrule?: string | null;
  /** Reminders as the API returns them: {minutesBefore, action: "DISPLAY" | "EMAIL", uuid, ...}. */
  alarms?: Alarm[] | null;
  [key: string]: unknown;
}

interface Attendee {
  address: string;
  name?: string;
  state?: string;
  organizer?: boolean;
  className?: string;
  optional?: boolean;
}

interface Alarm {
  minutesBefore?: number;
  action?: string;
  uuid?: string;
  [key: string]: unknown;
}

/** A reminder as the create and update calls take it. It is not the shape the API returns (see Alarm). */
interface WriteAlarm {
  uuid: string;
  type: string;
  number: number;
  unit: "minute";
}

export class CalendarService {
  private api: InfomaniakAPI;
  private timezone: string | null = null;
  private userEmail: string | null = null;
  private calendarCache: { calendars: Calendar[]; expiresAt: number } | null = null;
  private readonly calendarCacheMs = 60_000;

  constructor(config: Config) {
    this.api = new InfomaniakAPI(config);
  }

  /**
   * The account's timezone and address, from the Infomaniak profile. Without a timezone the call is refused rather
   * than guessed: a wrong default (this used to be Europe/Zurich) silently moves events and free windows by hours.
   * Same rule as kmeet_schedule_room.
   */
  private async getUserProfile(): Promise<{ timezone: string; email: string }> {
    if (this.timezone !== null && this.userEmail !== null) {
      return { timezone: this.timezone, email: this.userEmail };
    }
    const howToContinue =
      "Set a timezone in your Infomaniak account profile and try again. Times without an offset (e.g. 2026-12-08T09:00) need no timezone when listing or searching events.";
    let profile: Record<string, unknown>;
    try {
      const res = (await this.api.get("/2/profile")) as ApiResponse;
      profile = (res.data ?? {}) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `Could not read your account's timezone (${error instanceof Error ? error.message : String(error)}), so the calendar request was stopped and nothing was changed. ${howToContinue}`,
        { cause: error },
      );
    }
    const preferences = profile.preferences as Record<string, unknown> | undefined;
    const timezonePreference = preferences?.timezone as Record<string, unknown> | undefined;
    const name = timezonePreference?.name;
    if (typeof name !== "string" || name.trim() === "") {
      throw new Error(
        `Your Infomaniak account profile has no timezone set, so the calendar request was stopped and nothing was changed. ${howToContinue}`,
      );
    }
    this.timezone = name.trim();
    this.userEmail = typeof profile.email === "string" ? profile.email : "";
    return { timezone: this.timezone, email: this.userEmail };
  }

  /**
   * The Calendar API takes wall-clock times in the account's timezone. A time that names its
   * own offset ("...Z", "...+02:00") is converted to that wall clock first, so the event lands
   * at the moment the caller meant instead of the offset being dropped.
   */
  private async wallClock(value: string): Promise<string> {
    if (!hasExplicitOffset(value)) return value;
    const { timezone } = await this.getUserProfile();
    return offsetToWallClock(value, timezone);
  }

  async listCalendars(): Promise<Calendar[]> {
    if (this.calendarCache && this.calendarCache.expiresAt > Date.now()) {
      return this.calendarCache.calendars;
    }

    const res = (await this.api.get(
      "/1/calendar/pim/calendar"
    )) as ApiResponse;
    const data = (res.data ?? {}) as { calendars?: Calendar[] };
    const calendars = data.calendars ?? [];
    this.calendarCache = { calendars, expiresAt: Date.now() + this.calendarCacheMs };
    return calendars;
  }

  async listEvents(from: string, to: string, calendarId?: string): Promise<CalendarEvent[]> {
    const calendars = calendarId
      ? [{ id: calendarId }]
      : await this.listCalendars();
    const fromLocal = await this.wallClock(from);
    const toLocal = await this.wallClock(to);

    const eventGroups = await Promise.all(calendars.map(async (cal) => {
      const res = (await this.api.get("/1/calendar/pim/event", {
        calendar_id: String(cal.id),
        from: formatDateForApi(fromLocal),
        to: formatDateForApi(toLocal),
      })) as ApiResponse;
      return (res.data ?? []) as CalendarEvent[];
    }));

    return eventGroups.flat();
  }

  async createEvent(params: {
    title: string;
    start: string;
    end: string;
    description?: string;
    calendarId?: string;
    attendees?: string[];
    fullDay?: boolean;
    recurrenceRule?: string;
    reminderMinutes?: number[];
  }): Promise<CalendarEvent> {
    const { timezone, email } = await this.getUserProfile();
    const calendars = await this.listCalendars();
    const calendarId = params.calendarId ?? String(calendars[0]?.id);

    const attendeeList: Attendee[] = [
      { address: email, className: "Organizer", name: email, organizer: true, state: "ACCEPTED" },
    ];
    if (params.attendees) {
      for (const addr of params.attendees) {
        attendeeList.push({
          address: addr,
          className: "Attendee",
          name: addr,
          organizer: false,
          state: "NEEDS-ACTION",
        });
      }
    }

    // A full-day event is a date, not a moment, so its date is kept as given, as in updateEvent.
    const fullDay = params.fullDay ?? false;
    const newTime = async (value: string) => formatDateForApi(fullDay ? value : await this.wallClock(value));

    const body = {
      title: params.title,
      start: await newTime(params.start),
      end: await newTime(params.end),
      description: params.description ?? "",
      freebusy: "busy",
      type: "event",
      calendar_id: calendarId,
      fullday: fullDay,
      timezone_start: timezone,
      timezone_end: timezone,
      attendees: attendeeList,
    };
    addRecurrenceAndReminders(body, {
      recurrenceRule: params.recurrenceRule,
      reminderMinutes: params.reminderMinutes,
    });

    const res = (await this.api.post("/1/calendar/pim/event", body)) as ApiResponse;
    return res.data as CalendarEvent;
  }

  async deleteEvent(eventId: string): Promise<void> {
    await this.api.delete(`/1/calendar/pim/event/${apiPathSegment(eventId)}`);
  }

  async updateEvent(eventId: string, params: {
    title?: string;
    start?: string;
    end?: string;
    description?: string;
    recurrenceRule?: string;
    clearRecurrence?: boolean;
    reminderMinutes?: number[];
    clearReminders?: boolean;
  }): Promise<CalendarEvent> {
    const path = `/1/calendar/pim/event/${apiPathSegment(eventId)}`;
    const { timezone } = await this.getUserProfile();
    const current = await this.findEventById(eventId);
    // The event list does not return attendees, and a PUT without them removes every attendee, the
    // organizer included. Read them from the single-event endpoint and send them back unchanged.
    // This does cause Infomaniak to send an "Event updated" email to each attendee, but that
    // matches standard calendar behaviour: attendees should know when the event changes.
    const attendees = await this.readAttendees(eventId);

    // The event keeps its own timezones, so new times are written in those, not in the account's.
    const startZone = normalizeString(current.timezone_start, timezone, timezone);
    const endZone = normalizeString(current.timezone_end, timezone, timezone);
    const newTime = (value: string, eventZone: string) =>
      current.fullday ? formatDateForApi(value) : timeInEventZone(value, timezone, eventZone);

    const body: Record<string, unknown> = {
      title: normalizeString(params.title ?? current.title, current.title, "Untitled"),
      start: params.start ? newTime(params.start, startZone) : formatDateForApi(current.start),
      end: params.end ? newTime(params.end, endZone) : formatDateForApi(current.end),
      description: normalizeString(params.description ?? current.description, "", ""),
      type: normalizeString(current.type, "event", "event"),
      fullday: current.fullday ?? false,
      timezone_start: startZone,
      timezone_end: endZone,
    };

    const freebusy = normalizeOptionalString(current.freebusy);
    if (freebusy !== undefined) body.freebusy = freebusy;
    if (attendees.length > 0) body.attendees = attendees;
    addRecurrenceAndReminders(body, {
      recurrenceRule: params.recurrenceRule,
      clearRecurrence: params.clearRecurrence,
      fallbackRecurrenceRule: current.rrule,
      reminderMinutes: params.reminderMinutes,
      clearReminders: params.clearReminders,
      fallbackAlarms: current.alarms,
    });

    const res = (await this.api.put(path, body)) as ApiResponse;
    return res.data as CalendarEvent;
  }

  /** The event's attendees in the shape the create and update calls take. Throws rather than lose one. */
  private async readAttendees(eventId: string): Promise<Attendee[]> {
    const stopped = `Could not read the attendees of event ${eventId}, so it was not updated (an update without them would remove them).`;
    let event: { attendees?: unknown } | undefined;
    try {
      const res = (await this.api.get(`/1/calendar/pim/event/${apiPathSegment(eventId)}`)) as ApiResponse;
      event = res.data as typeof event;
    } catch (error) {
      throw new Error(stopped, { cause: error });
    }
    if (!event) throw new Error(stopped);
    if (event.attendees == null) return [];
    if (!Array.isArray(event.attendees)) throw new Error(stopped);
    return event.attendees.map((entry: unknown): Attendee => {
      const raw = entry as Record<string, unknown> | null;
      if (typeof raw?.address !== "string" || raw.address === "") throw new Error(stopped);
      const organizer = raw.organizer === true;
      return {
        address: raw.address,
        className: organizer ? "Organizer" : "Attendee",
        name: typeof raw.name === "string" && raw.name !== "" ? raw.name : raw.address,
        organizer,
        state: typeof raw.state === "string" ? raw.state : "NEEDS-ACTION",
        optional: raw.optional === true,
      };
    });
  }

  private async findEventById(eventId: string): Promise<CalendarEvent> {
    const calendars = await this.listCalendars();
    const now = new Date();

    for (let step = 0; step <= 24; step += 1) {
      const candidateStarts = step === 0
        ? [addMonths(now, -1)]
        : [addMonths(now, -1 - step * 3), addMonths(now, -1 + step * 3)];

      for (const windowStart of candidateStarts) {
        const windowEnd = addMonths(windowStart, 3);
        for (const calendar of calendars) {
          const res = (await this.api.get("/1/calendar/pim/event", {
            calendar_id: String(calendar.id),
            from: formatDateForApi(windowStart.toISOString()),
            to: formatDateForApi(windowEnd.toISOString()),
          })) as ApiResponse;
          const events = (res.data ?? []) as CalendarEvent[];
          const event = events.find((entry) => String(entry.id) === eventId);
          if (event) {
            return event;
          }
        }
      }
    }

    throw new Error(`Event ${eventId} not found`);
  }
}

/**
 * Format a date string for the Infomaniak Calendar API.
 * Accepts ISO 8601 or "YYYY-MM-DD HH:mm" format.
 * Returns "YYYY-MM-DD HH:mm" format.
 *
 * Uses regex parsing to avoid timezone conversion issues
 * (Date constructor would convert to local timezone).
 */
function formatDateForApi(dateStr: string): string {
  // If already in "YYYY-MM-DD HH:mm:ss" format, pass through
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dateStr)) {
    return dateStr;
  }

  // Accept "YYYY-MM-DD HH:mm" and add seconds
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(dateStr)) {
    return `${dateStr}:00`;
  }

  // Try ISO 8601 regex: "2025-01-15T09:00:00", "2025-01-15T09:00:00Z", "2025-01-15T09:00:00+02:00"
  const isoMatch = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]} ${isoMatch[4]}:${isoMatch[5]}:${isoMatch[6] ?? "00"}`;
  }

  // Date-only: "2025-01-15" → midnight
  const dateOnlyMatch = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    return `${dateOnlyMatch[1]}-${dateOnlyMatch[2]}-${dateOnlyMatch[3]} 00:00:00`;
  }

  // Last resort: pass through and let the API handle it
  return dateStr;
}

/**
 * A new time for an existing event, as wall-clock time in the event's own timezone. A value with Z
 * or an offset names its moment; a value without one is wall-clock time in the account's timezone.
 */
function timeInEventZone(value: string, accountZone: string, eventZone: string): string {
  if (!isValidTimezone(eventZone)) {
    throw new Error(
      `The event is stored in a timezone this server cannot read ("${eventZone}"), so nothing was changed.`,
    );
  }
  if (hasExplicitOffset(value)) return offsetToWallClock(value, eventZone);
  return convertWallClock(formatDateForApi(value), accountZone, eventZone);
}

function addMonths(date: Date, months: number): Date {
  const copy = new Date(date);
  copy.setMonth(copy.getMonth() + months);
  return copy;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (value == null) {
    return undefined;
  }
  return String(value);
}

function normalizeString(value: unknown, fallback: string, defaultValue: string): string {
  const normalized = normalizeOptionalString(value);
  if (normalized !== undefined) {
    return normalized;
  }
  if (fallback.length > 0) {
    return fallback;
  }
  return defaultValue;
}

function addRecurrenceAndReminders(
  body: Record<string, unknown>,
  options: {
    recurrenceRule?: string;
    clearRecurrence?: boolean;
    fallbackRecurrenceRule?: string | null;
    reminderMinutes?: number[];
    clearReminders?: boolean;
    fallbackAlarms?: Alarm[] | null;
  }
): void {
  if (options.clearRecurrence) {
    body.rrule = null;
  } else if (options.recurrenceRule !== undefined) {
    body.rrule = normalizeRecurrenceRule(options.recurrenceRule);
  } else if (typeof options.fallbackRecurrenceRule === "string" && options.fallbackRecurrenceRule.length > 0) {
    body.rrule = options.fallbackRecurrenceRule;
  }

  // A PUT without alarms removes them, so an update that does not touch reminders sends the current ones back.
  if (options.clearReminders) {
    body.alarms = [];
  } else if (options.reminderMinutes !== undefined) {
    body.alarms = normalizeReminderMinutes(options.reminderMinutes);
  } else if (options.fallbackAlarms != null) {
    body.alarms = options.fallbackAlarms.map(toWriteAlarm);
  }
}

function normalizeRecurrenceRule(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("Recurrence rule must not be empty.");
  }
  return trimmed.toUpperCase().startsWith("RRULE:")
    ? trimmed.slice("RRULE:".length)
    : trimmed;
}

function normalizeReminderMinutes(values: number[]): WriteAlarm[] {
  return [
    ...new Set(
      values.map((value) => {
        if (!Number.isFinite(value) || value < 0) {
          throw new Error("Reminder minutes must be zero or a positive number.");
        }
        return Math.floor(value);
      }),
    ),
  ]
    .sort((left, right) => left - right)
    .map((minutes) => ({ uuid: "", type: "DISPLAY", number: minutes, unit: "minute" as const }));
}

/**
 * Turns a reminder read from the API ({minutesBefore, action}) into the shape a PUT takes ({type, number, unit}).
 * A reminder that is not "so many minutes before" (a fixed date, for instance) is not understood, so the update
 * stops rather than drop or garble it.
 */
function toWriteAlarm(alarm: Alarm): WriteAlarm {
  if (typeof alarm.minutesBefore !== "number" || typeof alarm.action !== "string" || alarm.action === "") {
    throw new Error(
      "This event has a reminder the connector cannot carry over (it is not a plain 'minutes before' reminder), so it was not updated. Pass reminder_minutes to replace the reminders or clear_reminders=true to remove them.",
    );
  }
  return {
    uuid: typeof alarm.uuid === "string" ? alarm.uuid : "",
    type: alarm.action,
    number: alarm.minutesBefore,
    unit: "minute",
  };
}
