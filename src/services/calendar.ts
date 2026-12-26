import { z } from "zod";
import type { Config } from "../config.js";
import { apiPathSegment, InfomaniakAPI, InfomaniakAPIError } from "./infomaniak-api.js";
import { convertWallClock, hasExplicitOffset, isValidTimezone, offsetToWallClock } from "./calendar-time.js";

interface ApiResponse {
  result?: string;
  data?: unknown;
}

interface Calendar {
  id: string | number;
  name: string;
  default?: boolean;
  color?: string;
  [key: string]: unknown;
}

// Only the individual event contains the guest list. Keep the provider's complete
// attendee records (including contact IDs) when writing them back unchanged.
const attendeeSchema = z.looseObject({
  address: z.email(),
  name: z.string().nullish(),
  state: z.string().optional(),
  organizer: z.boolean().optional(),
  optional: z.boolean().optional(),
});

const alarmSchema = z.object({
  minutesBefore: z.number(),
  action: z.string().min(1),
  uuid: z.string().nullish(),
});

export const calendarIdSchema = z.union([z.string().trim().min(1), z.int()]);

export const calendarEventSchema = z.looseObject({
  id: z.union([z.string().min(1), z.int()]),
  title: z.string(),
  start: z.string().min(1),
  end: z.string().min(1),
  description: z.string().nullish(),
  location: z.string().nullish(),
  private: z.boolean().optional(),
  type: z.string().nullish(),
  fullday: z.boolean().nullish(),
  timezone_start: z.string().nullish(),
  timezone_end: z.string().nullish(),
  freebusy: z.string().nullish(),
  attendees: z.array(attendeeSchema).optional(),
  rrule: z.string().nullish(),
  // Other alarm formats may still be explicitly cleared or replaced.
  alarms: z.array(z.unknown()).nullish(),
});
// A successful POST can return just the new ID. Keep any other fields it includes.
const createdEventSchema = calendarEventSchema.pick({ id: true });

type CalendarEvent = z.infer<typeof calendarEventSchema>;
type Attendee = z.infer<typeof attendeeSchema>;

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
  private async getUserProfile(requireEmail = false): Promise<{ timezone: string; email: string }> {
    // A cached timezone is enough for solo events. Recheck a missing email before inviting guests.
    if (this.timezone !== null && this.userEmail !== null && (!requireEmail || this.userEmail)) {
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
        `Could not read your account's timezone (${apiFailureReason(error)}), so the calendar request was stopped and nothing was changed. ${howToContinue}`,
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
    this.userEmail = z.string().trim().pipe(z.email()).safeParse(profile.email).data ?? "";
    if (requireEmail && !this.userEmail) {
      throw new Error("Inviting guests requires a valid organizer email in your Infomaniak profile. No event was created.");
    }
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

    let res: ApiResponse;
    try {
      res = (await this.api.get("/1/calendar/pim/calendar")) as ApiResponse;
    } catch (error) {
      throw new Error(`Could not list calendars (${apiFailureReason(error)}).`, { cause: error });
    }
    const calendars = (res?.data as { calendars?: Calendar[] } | undefined)?.calendars;
    if (res?.result === "error" || !Array.isArray(calendars)) {
      throw new Error("The provider did not return a calendar list.");
    }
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

  async getEvent(eventId: string): Promise<CalendarEvent> {
    return this.readEvent(`/1/calendar/pim/event/${apiPathSegment(eventId)}`, eventId);
  }

  private async defaultCalendarId(): Promise<string> {
    const calendars = await this.listCalendars();
    const selected = calendars.find((calendar) => calendar?.default === true) ?? calendars[0];
    const id = calendarIdSchema.safeParse(selected?.id);
    if (!id.success) {
      throw new Error("No usable default calendar was found. Specify calendar_id. No event was created.");
    }
    return String(id.data);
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
  }): Promise<z.infer<typeof createdEventSchema>> {
    const attendees = params.attendees ?? [];
    const { timezone, email } = await this.getUserProfile(attendees.length > 0);
    const calendarId = params.calendarId ?? await this.defaultCalendarId();

    const attendeeList: Attendee[] = [];
    if (attendees.length > 0) {
      attendeeList.push({ address: email, className: "Organizer", name: email, organizer: true, state: "ACCEPTED" });
      const included = new Set([email.toLowerCase()]);
      for (const attendee of attendees) {
        const address = attendee.trim();
        const key = address.toLowerCase();
        if (included.has(key)) continue;
        included.add(key);
        attendeeList.push({ address, className: "Attendee", name: address, organizer: false, state: "NEEDS-ACTION" });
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
      notifyAttendees: attendeeList.length > 1,
    };
    addRecurrenceAndReminders(body, {
      recurrenceRule: params.recurrenceRule,
      reminderMinutes: params.reminderMinutes,
    });

    let res: ApiResponse;
    try {
      res = (await this.api.post("/1/calendar/pim/event", body)) as ApiResponse;
    } catch (error) {
      throw new Error(`Calendar creation failed (${apiFailureReason(error)}). Check the calendar before retrying.`, { cause: error });
    }
    const created = createdEventSchema.safeParse(res?.data);
    if (res?.result === "error" || !created.success) {
      throw new Error("Calendar creation was not confirmed. Check the calendar before retrying.");
    }
    return created.data;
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
    notifyAttendees?: boolean;
  }, confirmRecipients: (addresses: string[]) => void | Promise<void>): Promise<CalendarEvent> {
    const path = `/1/calendar/pim/event/${apiPathSegment(eventId)}`;
    const { timezone, email } = await this.getUserProfile();
    // Use one snapshot for confirmation and the PUT. A list result may be a
    // particular occurrence of a series and does not include the attendees.
    const current = await this.readEvent(path, eventId);
    if (!current.attendees) {
      throw new Error("The event details or attendee list are incomplete or invalid. Nothing was changed.");
    }
    const recipients = current.attendees
      .map(({ address }) => address)
      .filter((address) => address.toLowerCase() !== email.trim().toLowerCase());
    if (recipients.length > 0) await confirmRecipients(recipients);

    // The event keeps its own timezones, so new times are written in those, not in the account's.
    const startZone = current.timezone_start ?? timezone;
    const endZone = current.timezone_end ?? timezone;
    const newTime = (value: string, eventZone: string) =>
      current.fullday ? formatDateForApi(value) : timeInEventZone(value, timezone, eventZone);

    const body: Record<string, unknown> = {
      title: params.title ?? current.title,
      start: params.start ? newTime(params.start, startZone) : formatDateForApi(current.start),
      end: params.end ? newTime(params.end, endZone) : formatDateForApi(current.end),
      description: params.description ?? current.description ?? "",
      type: current.type ?? "event",
      fullday: current.fullday ?? false,
      timezone_start: startZone,
      timezone_end: endZone,
      freebusy: current.freebusy ?? undefined,
      location: current.location || undefined,
      private: current.private,
      attendees: current.attendees,
      // Infomaniak's Calendar MCP explicitly sends both flags on PUT.
      notifyAttendees: recipients.length > 0 && params.notifyAttendees === true,
      imip_request: false,
    };
    for (const field of ["color", "attachments", "meet_room_url", "bookable_resource_id"]) {
      if (current[field] != null) body[field] = current[field];
    }
    addRecurrenceAndReminders(body, {
      recurrenceRule: params.recurrenceRule,
      clearRecurrence: params.clearRecurrence,
      fallbackRecurrenceRule: current.rrule,
      reminderMinutes: params.reminderMinutes,
      clearReminders: params.clearReminders,
      fallbackAlarms: current.alarms,
    });

    let res: ApiResponse;
    try {
      // Retrying after an ambiguous failure can send a second round of emails.
      res = (await this.api.put(path, body, { disableRetry: recipients.length > 0 })) as ApiResponse;
    } catch (error) {
      throw new Error(`Calendar update failed (${apiFailureReason(error)}). Check the event before retrying.`, { cause: error });
    }
    if (res?.result === "error" || !res?.data) {
      throw new Error("Calendar update was not confirmed. Check the event before retrying.");
    }
    return res.data as CalendarEvent;
  }

  private async readEvent(path: string, eventId: string) {
    let res: ApiResponse;
    try {
      res = (await this.api.get(path)) as ApiResponse;
    } catch (error) {
      throw new Error(`Could not read the event (${apiFailureReason(error)}). Nothing was changed.`, { cause: error });
    }
    const event = calendarEventSchema.safeParse(res?.data);
    if (res?.result === "error" || !event.success || String(event.data.id) !== eventId) {
      throw new Error("The event details or attendee list are incomplete or invalid. Nothing was changed.");
    }
    return event.data;
  }
}

// API errors may include the entire provider response. Keep it out of the tool and audit log.
function apiFailureReason(error: unknown): string {
  return error instanceof InfomaniakAPIError ? `HTTP ${error.status}` : "request failed";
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

function addRecurrenceAndReminders(
  body: Record<string, unknown>,
  options: {
    recurrenceRule?: string;
    clearRecurrence?: boolean;
    fallbackRecurrenceRule?: string | null;
    reminderMinutes?: number[];
    clearReminders?: boolean;
    fallbackAlarms?: unknown[] | null;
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
function toWriteAlarm(value: unknown): WriteAlarm {
  const alarm = alarmSchema.safeParse(value);
  if (!alarm.success) {
    throw new Error(
      "This event has a reminder the connector cannot carry over (it is not a plain 'minutes before' reminder), so it was not updated. Pass reminder_minutes to replace the reminders or clear_reminders=true to remove them.",
    );
  }
  return {
    uuid: alarm.data.uuid ?? "",
    type: alarm.data.action,
    number: alarm.data.minutesBefore,
    unit: "minute",
  };
}
