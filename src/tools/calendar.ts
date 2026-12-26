import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { calendarEventSchema, calendarIdSchema, type CalendarService } from "../services/calendar.js";
import { textResult, jsonResult, withUntrustedContent } from "../tool-handler.js";
import { arrayOutputSchema, destructiveTool, mutatingTool, objectOutputSchema, readOnlyTool, registerStructuredTool, requireConfirmation, requireExternalConfirmationForRecipients, textOutputSchema, type ToolRegistrationOptions } from "./register.js";

const calendarEventArrayOutputSchema = {
  data: z.array(z.object({
    id: calendarEventSchema.shape.id,
    title: z.string(),
  }).passthrough()),
};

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
      return withUntrustedContent(jsonResult(events), "calendar", ["title", "description", "location", "attendees"]);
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
      return withUntrustedContent(jsonResult(event), "calendar", ["title", "description", "location", "attendees", "attachments", "meet_room_url"]);
    },
    calendarEventSchema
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
      attendees: z.array(z.string().trim().pipe(z.email())).optional().describe("Guest email addresses. The organizer is included automatically when inviting guests."),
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
    "Update an event and keep its attendees. Infomaniak may email guests. By default request no email. With strict external sends, review and confirm the event and current recipients before either kind of guest update.",
    {
      event_id: z.string().describe("Event ID to update"),
      title: z.string().optional().describe("New title"),
      start: z.string().optional().describe("New start date/time (ISO 8601)"),
      end: z.string().optional().describe("New end date/time (ISO 8601)"),
      description: z.string().optional().describe("New description"),
      rrule: z.string().optional().describe("New iCalendar recurrence rule, e.g. FREQ=WEEKLY;BYDAY=MO. Omit to preserve the current rule."),
      clear_recurrence: z.boolean().optional().describe("Set true to remove the existing recurrence rule."),
      reminder_minutes: z.array(z.number().int().min(0)).optional().describe("Replace reminder offsets in minutes before the event, e.g. [15]. Omit to preserve current reminders."),
      clear_reminders: z.boolean().optional().describe("Set true to remove reminders from the event."),
      notify_attendees: z.boolean().optional().describe("Request an update email to attendees. Defaults to false. A silent edit may leave guests' calendars out of date."),
      confirmation: z.string().optional().describe("With other attendees, use UPDATE CALENDAR EVENT <event_id> WITH <comma-separated addresses> or, for notify_attendees=true, SEND CALENDAR UPDATE <event_id> TO <comma-separated addresses>. Review the exact phrase returned on refusal."),
    },
    mutatingTool,
    async ({ event_id, title, start, end, description, rrule, clear_recurrence, reminder_minutes, clear_reminders, notify_attendees, confirmation }) => {
      const event = await calendar.updateEvent(event_id, {
        title,
        start,
        end,
        description,
        recurrenceRule: rrule,
        clearRecurrence: clear_recurrence,
        reminderMinutes: reminder_minutes,
        clearReminders: clear_reminders,
        notifyAttendees: notify_attendees,
      }, (recipients) => {
        const prefix = notify_attendees
          ? `SEND CALENDAR UPDATE ${event_id} TO`
          : `UPDATE CALENDAR EVENT ${event_id} WITH`;
        requireExternalConfirmationForRecipients(options, confirmation, recipients, prefix);
      });
      return withUntrustedContent(jsonResult(event), "calendar", ["title", "description", "location", "attendees"]);
    },
    objectOutputSchema
  );

  registerStructuredTool(
    server,
    "calendar_delete_event",
    "Delete a calendar event. Requires exact confirmation: DELETE EVENT <event_id>.",
    {
      event_id: z.string().describe("Event ID to delete"),
      confirmation: z.string().describe("Exact confirmation phrase, e.g. DELETE EVENT 123"),
    },
    destructiveTool,
    async ({ event_id, confirmation }) => {
      requireConfirmation(confirmation, `DELETE EVENT ${event_id}`);
      await calendar.deleteEvent(event_id);
      return textResult(`Deleted event ${event_id}`);
    },
    textOutputSchema
  );
}
