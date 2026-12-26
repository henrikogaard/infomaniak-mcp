import test from "node:test";
import assert from "node:assert/strict";

import { CalendarService } from "../dist/services/calendar.js";

// A title-only calendar_update_event used to remove every attendee, the organizer included,
// because the update rebuilds the whole event and the event list does not return attendees. The single-event
// endpoint does. The shape below is what that endpoint returned for an event with one invited address.

function jsonResponse(body, status = 200) {
  return {
    ok: status < 400,
    status,
    statusText: status < 400 ? "OK" : "Error",
    headers: { get: () => "application/json" },
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

const RECORDED_ATTENDEES = [
  {
    address: "me@example.test",
    organizer: true,
    state: "ACCEPTED",
    name: "me@example.test",
    optional: false,
    user_id: 1,
  },
  {
    address: "guest@example.test",
    organizer: false,
    state: "NEEDS-ACTION",
    name: "Guest Name",
    optional: false,
    user_id: null,
  },
];

async function withCalendar({ singleEvent }, fn) {
  const originalFetch = globalThis.fetch;
  const puts = [];
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    const method = options.method ?? "GET";
    if (href.endsWith("/2/profile")) {
      return jsonResponse({
        result: "success",
        data: { email: "me@example.test", preferences: { timezone: { name: "Europe/Zurich" } } },
      });
    }
    if (href.endsWith("/1/calendar/pim/calendar")) {
      return jsonResponse({ result: "success", data: { calendars: [{ id: "cal-1", name: "Work" }] } });
    }
    if (href.includes("/1/calendar/pim/event?")) {
      return jsonResponse({
        result: "success",
        data: [
          {
            id: "event-1",
            title: "Planning",
            start: "2026-12-20 15:00:00",
            end: "2026-12-20 16:00:00",
            type: "event",
            fullday: false,
          },
        ],
      });
    }
    if (href.endsWith("/1/calendar/pim/event/event-1") && method === "GET") return singleEvent();
    if (href.endsWith("/1/calendar/pim/event/event-1") && method === "PUT") {
      puts.push(JSON.parse(options.body));
      return jsonResponse({ result: "success", data: { id: "event-1" } });
    }
    throw new Error(`Unexpected request ${method} ${href}`);
  };
  try {
    return await fn(new CalendarService({ infomaniakToken: "t" }), puts);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("a title-only update sends the current attendees back, organizer included", async () => {
  await withCalendar(
    { singleEvent: () => jsonResponse({ result: "success", data: { id: "event-1", attendees: RECORDED_ATTENDEES } }) },
    async (calendar, puts) => {
      await calendar.updateEvent("event-1", { title: "Planning v2" });
      assert.equal(puts.length, 1);
      assert.deepEqual(puts[0].attendees, [
        {
          address: "me@example.test",
          className: "Organizer",
          name: "me@example.test",
          organizer: true,
          state: "ACCEPTED",
          optional: false,
        },
        {
          address: "guest@example.test",
          className: "Attendee",
          name: "Guest Name",
          organizer: false,
          state: "NEEDS-ACTION",
          optional: false,
        },
      ]);
    },
  );
});

test("an event without attendees is updated without an attendees key", async () => {
  await withCalendar(
    { singleEvent: () => jsonResponse({ result: "success", data: { id: "event-1", attendees: [] } }) },
    async (calendar, puts) => {
      await calendar.updateEvent("event-1", { title: "Planning v2" });
      assert.equal("attendees" in puts[0], false);
    },
  );
});

test("if the attendees cannot be read the event is not updated, instead of silently removing them", async () => {
  await withCalendar(
    { singleEvent: () => jsonResponse({ result: "error", error: { code: "unexpected_error" } }, 500) },
    async (calendar, puts) => {
      await assert.rejects(
        () => calendar.updateEvent("event-1", { title: "Planning v2" }),
        /attendees of event event-1/,
      );
      assert.equal(puts.length, 0);
    },
  );
});

test("an attendee entry without an address stops the update, instead of dropping that person", async () => {
  await withCalendar(
    { singleEvent: () => jsonResponse({ result: "success", data: { id: "event-1", attendees: [{ name: "No address" }] } }) },
    async (calendar, puts) => {
      await assert.rejects(() => calendar.updateEvent("event-1", { title: "Planning v2" }), /attendees of event event-1/);
      assert.equal(puts.length, 0);
    },
  );
});
