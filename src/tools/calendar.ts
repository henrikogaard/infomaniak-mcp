import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { calendarEventSchema, calendarIdSchema, type CalendarService } from "../services/calendar.js";
import { textResult, jsonResult, withUntrustedContent } from "../tool-handler.js";
import { arrayOutputSchema, destructiveTool, mutatingTool, objectOutputSchema, readOnlyTool, registerStructuredTool, requireConfirmation, requireExternalConfirmationForRecipients, textOutputSchema, type ToolRegistrationOptions } from "./register.js";

const calendarEventArrayOutputSchema = {
  data: z.array(z.object({
    id: calendarEventSchema.shape.id,
    title: z.string(),
    bookable_resource_name: z.string().nullish(),
  }).passthrough()),
};
const guestList = z.array(z.string().trim().pipe(z.email()));

export function registerCalendarTools(server: McpServer, calendar: CalendarService, options: ToolRegistrationOptions = {}) {
  registerStructuredTool(
    server,
    "calendar_list_calendars",
    "List all available calendars",
    {},
    readOnlyTool,
    async () => {
      const calendars = await calendar.listCalendars();
      return jsonResult(calendars);
    },
    arrayOutputSchema
  );

  registerStructuredTool(
    server,
    "calendar_list_events",
    "List calendar events in an ISO 8601 date range. Use calendar_get_event with an event ID for guest details.",
    {
      from: z.string().describe("Start date/time (ISO 8601, e.g. 2025-01-15T09:00:00)"),
      to: z.string().describe("End date/time (ISO 8601, e.g. 2025-01-15T18:00:00)"),
      calendar_id: z.string().optional().describe("Calendar ID (omit for all calendars)"),
    },
    readOnlyTool,
    async ({ from, to, calendar_id }) => {
      const events = await calendar.listEvents(from, to, calendar_id);
      return withUntrustedContent(jsonResult(events), "calendar", ["title", "description", "location", "attendees", "bookable_resource_name"]);
    },
    calendarEventArrayOutputSchema
  );

  registerStructuredTool(
    server,
    "calendar_get_event",
    "Read one event by ID, including attendees and their responses when available. An omitted attendee list means guest information is unavailable.",
    {
      event_id: calendarIdSchema.describe("Event ID from calendar_list_events"),
    },
    readOnlyTool,
    async ({ event_id }) => {
      const event = await calendar.getEvent(String(event_id));
      return withUntrustedContent(jsonResult(event), "calendar", ["title", "description", "location", "attendees", "attachments", "meet_room_url", "bookable_resource_name"]);
    },
    calendarEventSchema
  );

  registerStructuredTool(
    server,
    "calendar_search_events",
    "Search calendar events by text (title, description, location; all words must match). The Calendar API has no text search, so this scans a date window: default 30 days back to 180 days ahead, at most 730 days. Use from/to to search elsewhere.",
    {
      query: z.string().describe("Words to look for, e.g. 'budget review'"),
      from: z.string().optional().describe("Start of the window (ISO 8601). Default: 30 days ago."),
      to: z.string().optional().describe("End of the window (ISO 8601). Default: 180 days from now."),
      calendar_id: z.string().optional().describe("Calendar ID (omit for all calendars)"),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum events to return (default 50)"),
    },
    readOnlyTool,
    async ({ query, from, to, calendar_id, limit }) => {
      const result = await calendar.searchEvents({ query, from, to, calendarId: calendar_id, limit });
      return withUntrustedContent(jsonResult(result), "calendar", ["events"]);
    },
    objectOutputSchema,
  );

  registerStructuredTool(
    server,
    "calendar_find_free_time",
    "Find free windows in the user's own calendars: working hours minus every event that blocks time (events marked free are ignored; an event the user declined still counts as busy). Times are wall-clock in the user's profile timezone. It does not look at other people's calendars. Window limited to 366 days.",
    {
      from: z.string().describe("Start of the search window (ISO 8601 date or date-time)"),
      to: z.string().describe("End of the search window (ISO 8601 date or date-time)"),
      duration_minutes: z.number().int().min(5).max(1440).describe("Minimum length of a free window, in minutes"),
      work_start: z.string().optional().describe("Start of the working day, HH:mm (default 09:00)"),
      work_end: z.string().optional().describe("End of the working day, HH:mm (default 17:00)"),
      weekdays: z
        .array(z.string())
        .optional()
        .describe("Days to consider: mon, tue, wed, thu, fri, sat, sun (default mon-fri)"),
      buffer_minutes: z
        .number()
        .int()
        .min(0)
        .max(240)
        .optional()
        .describe("Gap to keep before and after every busy event (default 0)"),
      calendar_id: z.string().optional().describe("Calendar ID (omit for all calendars)"),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum windows to return (default 20)"),
    },
    readOnlyTool,
    async ({ from, to, duration_minutes, work_start, work_end, weekdays, buffer_minutes, calendar_id, limit }) => {
      const result = await calendar.findFreeTime({
        from,
        to,
        durationMinutes: duration_minutes,
        workStart: work_start,
        workEnd: work_end,
        weekdays,
        bufferMinutes: buffer_minutes,
        calendarId: calendar_id,
        limit,
      });
      return jsonResult(result);
    },
    objectOutputSchema,
  );

  registerStructuredTool(
    server,
    "calendar_create_event",
    "Create a new calendar event. When attendees are present, invitations are sent and STRICT_CONFIRM_EXTERNAL_SEND requires exact confirmation: SEND CALENDAR INVITE TO <comma-separated attendees>.",
    {
      title: z.string().describe("Event title"),
      start: z.string().describe("Start date/time (ISO 8601)"),
      end: z.string().describe("End date/time (ISO 8601)"),
      description: z.string().optional().describe("Event description"),
      calendar_id: calendarIdSchema.optional().describe("Calendar ID (uses default if omitted)"),
      attendees: guestList.optional().describe("Guest email addresses. The organizer is included automatically when inviting guests."),
      full_day: z.boolean().optional().describe("Is this a full-day event?"),
      rrule: z.string().optional().describe("Optional iCalendar recurrence rule, e.g. FREQ=WEEKLY;BYDAY=MO,WE,FR or RRULE:FREQ=DAILY;COUNT=5"),
      reminder_minutes: z.array(z.number().int().min(0)).optional().describe("Optional reminder offsets in minutes before the event, e.g. [10, 60]"),
      confirmation: z.string().optional().describe("Required when attendees are present and STRICT_CONFIRM_EXTERNAL_SEND is enabled. Exact phrase: SEND CALENDAR INVITE TO <comma-separated attendees>"),
    },
    mutatingTool,
    async ({ title, start, end, description, calendar_id, attendees, full_day, rrule, reminder_minutes, confirmation }) => {
      requireExternalConfirmationForRecipients(options, confirmation, attendees, "SEND CALENDAR INVITE TO");
      const event = await calendar.createEvent({
        title, start, end, description,
        calendarId: calendar_id === undefined ? undefined : String(calendar_id),
        attendees,
        fullDay: full_day,
        recurrenceRule: rrule,
        reminderMinutes: reminder_minutes,
      });
      return withUntrustedContent(jsonResult(event), "calendar", ["title", "description", "attendees"]);
    },
    objectOutputSchema
  );

  registerStructuredTool(
    server,
    "calendar_update_event",
    "Edit an event. Omit attendees to keep all guests. Review calendar_get_event before replacing guests. Email requests are opt-in. Review the exact confirmation returned before retrying.",
    {
      event_id: calendarEventSchema.shape.id.describe("Event ID to update"),
      attendees: guestList.optional().describe("Complete replacement guest list. New guests must be saved contacts. Use [] to remove all guests. The organizer is kept automatically."),
      title: z.string().optional().describe("New title"),
      start: z.string().optional().describe("New start date/time (ISO 8601)"),
      end: z.string().optional().describe("New end date/time (ISO 8601)"),
      description: z.string().optional().describe("New description"),
      rrule: z.string().optional().describe("New iCalendar recurrence rule, e.g. FREQ=WEEKLY;BYDAY=MO. Omit to preserve the current rule."),
      clear_recurrence: z.boolean().optional().describe("Set true to remove the existing recurrence rule."),
      reminder_minutes: z.array(z.number().int().min(0)).optional().describe("Replace reminder offsets in minutes before the event, e.g. [15]. Omit to preserve current reminders."),
      clear_reminders: z.boolean().optional().describe("Set true to remove reminders from the event."),
      notify_attendees: z.boolean().optional().describe("Request an update email to attendees. Defaults to false. A silent edit may leave guests' calendars out of date."),
      confirmation: z.string().optional().describe("Confirm the exact event and recipients. For guest changes, review the previous and proposed addresses and email choice in the returned phrase."),
    },
    mutatingTool,
    async ({ event_id, title, start, end, description, attendees, rrule, clear_recurrence, reminder_minutes, clear_reminders, notify_attendees, confirmation }) => {
      const event = await calendar.updateEvent(String(event_id), {
        title,
        start,
        end,
        description,
        attendees,
        recurrenceRule: rrule,
        clearRecurrence: clear_recurrence,
        reminderMinutes: reminder_minutes,
        clearReminders: clear_reminders,
        notifyAttendees: notify_attendees,
      }, (recipients, replacement) => {
        if (replacement) {
          const before = recipients.join(",") || "none";
          const after = replacement.join(",") || "none";
          const action = notify_attendees ? "CHANGE AND NOTIFY" : "CHANGE";
          requireConfirmation(confirmation, `${action} CALENDAR GUESTS ${event_id} FROM ${before} TO ${after}`);
          return;
        }
        const prefix = notify_attendees
          ? `SEND CALENDAR UPDATE ${event_id} TO`
          : `UPDATE CALENDAR EVENT ${event_id} WITH`;
        requireExternalConfirmationForRecipients(options, confirmation, recipients, prefix);
      });
      return withUntrustedContent(jsonResult(event), "calendar", ["title", "description", "location", "attendees", "attachments", "meet_room_url", "bookable_resource_name"]);
    },
    objectOutputSchema
  );

  registerStructuredTool(
    server,
    "calendar_delete_event",
    "Delete an event with exact confirmation. To request cancellation emails, set notify_attendees and separately confirm the current guests in strict mode.",
    {
      event_id: calendarEventSchema.shape.id.describe("Event ID to delete"),
      confirmation: z.string().describe("Exact confirmation phrase, e.g. DELETE EVENT 123"),
      notify_attendees: z.boolean().optional().describe("Request cancellation emails as the organizer. Defaults to false."),
      notification_confirmation: z.string().optional().describe("When requesting emails in strict mode, use SEND CALENDAR CANCELLATION <event_id> TO <comma-separated addresses>."),
    },
    destructiveTool,
    async ({ event_id, confirmation, notify_attendees, notification_confirmation }) => {
      requireConfirmation(confirmation, `DELETE EVENT ${event_id}`);
      await calendar.deleteEvent(String(event_id), notify_attendees ? (recipients) => {
        requireExternalConfirmationForRecipients(options, notification_confirmation, recipients, `SEND CALENDAR CANCELLATION ${event_id} TO`);
      } : undefined);
      return textResult(`Deleted event ${event_id}`);
    },
    textOutputSchema
  );
}
