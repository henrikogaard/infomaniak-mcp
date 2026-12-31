import { z } from "zod";
import type { Config } from "../config.js";
import { apiPathSegment, InfomaniakAPI, InfomaniakAPIError } from "./infomaniak-api.js";
import {
  convertWallClock,
  DAY_MS,
  hasExplicitOffset,
  isValidTimezone,
  msToNaive,
  naiveToMs,
  offsetToWallClock,
  splitWindows,
} from "./calendar-time.js";
import { computeFreeWindows, parseClockTime, parseWeekdays, type FreeWindow } from "./calendar-availability.js";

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
  bookable_resource_name: z.string().nullish(),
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
      throw new Error("A valid organizer email is required in your Infomaniak profile. Nothing was changed.");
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

    return this.withRoomNames(eventGroups.flat());
  }

  async getEvent(eventId: string): Promise<CalendarEvent> {
    const event = await this.readEvent(`/1/calendar/pim/event/${apiPathSegment(eventId)}`, eventId);
    const [detail] = await this.withRoomNames([event]);
    return detail;
  }

  // Room permissions can differ from calendar permissions. A failed directory
  // lookup must not hide an event or send a display label back on a PUT.
  private async withRoomNames(events: CalendarEvent[]): Promise<CalendarEvent[]> {
    if (!events.some((event) => event.bookable_resource_id)) return events;
    const names = new Map<string, string>();
    try {
      const res = await this.api.get("/1/calendar/pim/bookable-resources/all", { "with[]": "permission" }) as ApiResponse;
      if (res?.result !== "error" && Array.isArray(res?.data)) {
        for (const room of res.data) {
          if (typeof room?.uuid === "string" && typeof room.name === "string") names.set(room.uuid, room.name);
        }
      }
    } catch {
      // Names are optional. The booking ID and location are still available.
    }
    return events.map((event) => event.bookable_resource_id
      ? { ...event, bookable_resource_name: names.get(String(event.bookable_resource_id)) ?? null }
      : event);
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

  /**
   * Text search over events in a date window. The Calendar API has no text search, so this
   * lists the window (60 days per request) and matches title, description and location
   * locally (the event list does not return attendees). All words in the query must appear.
   */
  async searchEvents(params: {
    query: string;
    from?: string;
    to?: string;
    calendarId?: string;
    limit?: number;
  }): Promise<{ from: string; to: string; scannedCount: number; truncated: boolean; events: CalendarEvent[] }> {
    const terms = params.query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) {
      throw new Error("Search query must not be empty.");
    }
    const nowMs = Date.now();
    const fromMs = params.from
      ? naiveToMs(await this.wallClock(params.from))
      : naiveToMs(new Date(nowMs - 30 * DAY_MS).toISOString());
    const toMs = params.to
      ? naiveToMs(await this.wallClock(params.to))
      : naiveToMs(new Date(nowMs + 180 * DAY_MS).toISOString());
    if (fromMs === undefined || toMs === undefined) {
      throw new Error("from and to must be ISO 8601 dates or date-times.");
    }
    if (toMs <= fromMs) {
      throw new Error("to must be after from.");
    }
    if (toMs - fromMs > MAX_SEARCH_SPAN_DAYS * DAY_MS) {
      throw new Error(`Search window is limited to ${MAX_SEARCH_SPAN_DAYS} days; narrow from/to.`);
    }
    const limit = Math.max(1, Math.min(params.limit ?? 50, 200));

    const scanned = await this.listEventsInRange(fromMs, toMs, params.calendarId);
    const scannedCount = scanned.length;
    const matches = scanned.filter((event) => eventMatchesTerms(event, terms));
    matches.sort((left, right) => String(left.start).localeCompare(String(right.start)));
    return {
      from: msToNaive(fromMs),
      to: msToNaive(toMs),
      scannedCount,
      truncated: matches.length > limit,
      events: matches.slice(0, limit),
    };
  }

  // Lists a long range as consecutive 60-day windows and drops duplicates that straddle a boundary.
  private async listEventsInRange(fromMs: number, toMs: number, calendarId?: string): Promise<CalendarEvent[]> {
    const seen = new Set<string>();
    const events: CalendarEvent[] = [];
    for (const window of splitWindows(fromMs, toMs, SEARCH_WINDOW_DAYS * DAY_MS)) {
      for (const event of await this.listEvents(msToNaive(window.from), msToNaive(window.to), calendarId)) {
        const key = `${event.calendar_id ?? ""}:${event.id}:${event.start}`;
        if (seen.has(key)) continue;
        seen.add(key);
        events.push(event);
      }
    }
    return events;
  }

  /**
   * Free windows in the user's own calendars: working hours minus every event that blocks time.
   * Only the user's own calendars are read. The event list does not return attendees, so an event the user
   * declined still counts as busy unless it is marked free.
   */
  async findFreeTime(params: {
    from: string;
    to: string;
    durationMinutes: number;
    workStart?: string;
    workEnd?: string;
    weekdays?: string[];
    bufferMinutes?: number;
    calendarId?: string;
    limit?: number;
  }): Promise<{ timezone: string; from: string; to: string; eventsConsidered: number; windows: FreeWindow[] }> {
    const fromMs = naiveToMs(await this.wallClock(params.from));
    const toMs = naiveToMs(await this.wallClock(params.to));
    if (fromMs === undefined || toMs === undefined) {
      throw new Error("from and to must be ISO 8601 dates or date-times.");
    }
    if (toMs <= fromMs) {
      throw new Error("to must be after from.");
    }
    if (toMs - fromMs > MAX_FREE_TIME_SPAN_DAYS * DAY_MS) {
      throw new Error(`Free-time search is limited to ${MAX_FREE_TIME_SPAN_DAYS} days; narrow from/to.`);
    }
    if (!Number.isFinite(params.durationMinutes) || params.durationMinutes < 5 || params.durationMinutes > 24 * 60) {
      throw new Error("duration_minutes must be between 5 and 1440.");
    }
    const workStartMinutes = parseClockTime(params.workStart ?? "09:00");
    const workEndMinutes = parseClockTime(params.workEnd ?? "17:00");
    if (workEndMinutes <= workStartMinutes) {
      throw new Error("work_end must be after work_start.");
    }
    const weekdays = parseWeekdays(params.weekdays);

    const { timezone } = await this.getUserProfile();
    // Pad the range by a day each side so events that start earlier or end later still count.
    const events = await this.listEventsInRange(fromMs - DAY_MS, toMs + DAY_MS, params.calendarId);
    const windows = computeFreeWindows({
      events,
      timezone,
      from: msToNaive(fromMs),
      to: msToNaive(toMs),
      durationMinutes: params.durationMinutes,
      workStartMinutes,
      workEndMinutes,
      weekdays,
      bufferMinutes: params.bufferMinutes,
      limit: Math.max(1, Math.min(params.limit ?? 20, 100)),
    });
    return { timezone, from: msToNaive(fromMs), to: msToNaive(toMs), eventsConsidered: events.length, windows };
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
      attendeeList.push(newOrganizer(email), ...uniqueGuests(attendees, email).map(newGuest));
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

  async deleteEvent(eventId: string, confirmCancellation?: (recipients: string[]) => void | Promise<void>): Promise<void> {
    let path = `/1/calendar/pim/event/${apiPathSegment(eventId)}`;
    if (confirmCancellation) {
      const current = await this.readEvent(path, eventId);
      const calendarId = calendarIdSchema.safeParse(current.calendar_id);
      if (!calendarId.success || !current.attendees?.length) {
        throw new Error("Cannot confirm the calendar and guests for a cancellation. Nothing was deleted.");
      }
      const { email } = await this.getUserProfile(true);
      requireOrganizer(current.attendees, email);
      const recipients = guestAddresses(current.attendees, email);
      if (!recipients.length) throw new Error("There are no guests to notify. Nothing was deleted.");
      await confirmCancellation(recipients);
      path += "?" + new URLSearchParams({ calendar_id: String(calendarId.data) });
    }

    let res: ApiResponse;
    try {
      res = await this.api.request(path, {
        method: "DELETE",
        disableRetry: true,
        ...(confirmCancellation && {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ notifyAttendees: true, imip_request: true }),
        }),
      }) as ApiResponse;
    } catch (error) {
      throw new Error(`Calendar deletion failed (${apiFailureReason(error)}). Check the event before retrying.`, { cause: error });
    }
    if (res?.result === "error") throw new Error("Calendar deletion was not confirmed. Check the event before retrying.");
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
    attendees?: string[];
    notifyAttendees?: boolean;
  }, confirmRecipients: (addresses: string[], replacement?: string[]) => void | Promise<void>): Promise<CalendarEvent> {
    const path = `/1/calendar/pim/event/${apiPathSegment(eventId)}`;
    const { timezone, email } = await this.getUserProfile(params.attendees !== undefined);
    // Use one snapshot for confirmation and the PUT. A list result may be a
    // particular occurrence of a series and does not include the attendees.
    const current = await this.readEvent(path, eventId);
    if (!current.attendees) {
      throw new Error("The event details or attendee list are incomplete or invalid. Nothing was changed.");
    }
    const recipients = guestAddresses(current.attendees, email);
    let replacement: string[] | undefined;
    if (params.attendees !== undefined) {
      const requested = uniqueGuests(params.attendees, email);
      if (!sameGuests(recipients, requested)) {
        if (current.attendees.length) requireOrganizer(current.attendees, email);
        const previous = new Map(recipients.map((address) => [address.toLowerCase(), address]));
        if (previous.size !== recipients.length) {
          throw new Error("Multiple guest records share an address. Resolve them in Calendar before changing guests.");
        }
        // The confirmation must match the actual spelling of retained addresses.
        replacement = requested.map((address) => previous.get(address.toLowerCase()) ?? address);
      }
    }
    const affectsGuests = recipients.length > 0 || replacement !== undefined;
    if (affectsGuests) await confirmRecipients(recipients, replacement);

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
      notifyAttendees: affectsGuests && params.notifyAttendees === true,
      imip_request: false,
    };
    for (const field of ["calendar_id", "color", "attachments", "meet_room_url", "bookable_resource_id"]) {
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
    if (replacement) {
      body.attendees = await this.replaceGuests(current.attendees, replacement, email);
    }

    let res: ApiResponse;
    try {
      // Retrying after an ambiguous failure can send a second round of emails.
      res = (await this.api.put(path, body, { disableRetry: affectsGuests })) as ApiResponse;
    } catch (error) {
      throw new Error(`Calendar update failed (${apiFailureReason(error)}). Check the event before retrying.`, { cause: error });
    }
    if (res?.result === "error" || !res?.data) {
      throw new Error("Calendar update was not confirmed. Check the event before retrying.");
    }
    if (replacement) {
      // An accepted PUT can silently ignore changes to the guest list.
      try {
        const saved = await this.readEvent(path, eventId);
        if (saved.attendees && sameGuests(guestAddresses(saved.attendees, email), replacement)) {
          requireOrganizer(saved.attendees, email);
          return saved;
        }
      } catch {
        // A read error here must not suggest that the write never happened.
      }
      throw new Error("The update was submitted, but the saved guests could not be verified. Check the event before retrying.");
    }
    return res.data as CalendarEvent;
  }

  private async replaceGuests(current: Attendee[], guests: string[], email: string): Promise<Attendee[]> {
    const existing = new Map(current.map((attendee) => [attendee.address.toLowerCase(), attendee]));
    const additions = guests.filter((address) => !existing.has(address.toLowerCase()));
    const organizer = current.find((attendee) => attendee.organizer) ?? newOrganizer(email);
    // Infomaniak needs an address-book contactId for new guests on PUT.
    // Only consult contacts after confirmation and only when adding guests.
    if (additions.length) {
      let res: ApiResponse;
      try {
        res = await this.api.get("/1/calendar/pim/contact/all", { with: "emails" }) as ApiResponse;
      } catch (error) {
        throw new Error(`Could not resolve guest contacts (${apiFailureReason(error)}). Nothing was changed.`, { cause: error });
      }
      if (res?.result === "error" || !Array.isArray(res?.data)) {
        throw new Error("Guest contacts are unavailable. Nothing was changed.");
      }
      const wanted = new Map(additions.map((address) => [address.toLowerCase(), address]));
      for (const contact of res.data) {
        if (!Array.isArray(contact?.emails)) continue;
        for (const entry of contact.emails) {
          if (typeof entry !== "string") continue;
          const key = entry.trim().toLowerCase();
          const address = wanted.get(key);
          if (!address) continue;
          const id = calendarIdSchema.safeParse(contact.id);
          if (!id.success || (existing.has(key) && existing.get(key)?.contactId !== id.data)) {
            throw new Error("A new guest has an invalid or ambiguous contact ID. Nothing was changed.");
          }
          existing.set(key, {
            ...newGuest(address), contactId: id.data,
            name: typeof contact.name === "string" ? contact.name : address,
          });
        }
      }
    }
    return [organizer, ...guests.map((address) => {
      const record = existing.get(address.toLowerCase());
      if (!record) throw new Error("Save each new guest in your Infomaniak contacts before adding them. Nothing was changed.");
      return record;
    })];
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

function newOrganizer(email: string): Attendee {
  return { address: email, className: "Organizer", name: email, organizer: true, state: "ACCEPTED" };
}

function newGuest(address: string): Attendee {
  return { address, className: "Attendee", name: address, organizer: false, state: "NEEDS-ACTION" };
}

function guestAddresses(attendees: Attendee[], email: string): string[] {
  return attendees.map(({ address }) => address).filter((address) => address.toLowerCase() !== email.toLowerCase());
}

function requireOrganizer(attendees: Attendee[], email: string): void {
  const organizers = attendees.filter((attendee) => attendee.organizer);
  if (organizers.length !== 1 || organizers[0].address.toLowerCase() !== email.toLowerCase()) {
    throw new Error("Only the verified event organizer can change guests or send cancellations.");
  }
}

function uniqueGuests(addresses: string[], email: string): string[] {
  const included = new Set([email.toLowerCase()]);
  return addresses.map((address) => address.trim()).filter((address) => {
    const key = address.toLowerCase();
    if (included.has(key)) return false;
    included.add(key);
    return true;
  });
}

function sameGuests(left: string[], right: string[]): boolean {
  const addresses = new Set(left.map((address) => address.toLowerCase()));
  return left.length === right.length && right.every((address) => addresses.has(address.toLowerCase()));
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

const SEARCH_WINDOW_DAYS = 60;
const MAX_SEARCH_SPAN_DAYS = 730;
// Listing is done in 60-day windows (SEARCH_WINDOW_DAYS), so a longer free-time span only costs more requests.
const MAX_FREE_TIME_SPAN_DAYS = 366;

function eventMatchesTerms(event: CalendarEvent, terms: string[]): boolean {
  const haystack = [event.title, event.description, event.location].filter(Boolean).join("\n").toLowerCase();
  return terms.every((term) => haystack.includes(term));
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
