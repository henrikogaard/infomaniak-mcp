import test from "node:test";
import assert from "node:assert/strict";

import { CalendarService } from "../dist/services/calendar.js";
import { registerCalendarTools } from "../dist/tools/calendar.js";

// A title-only calendar_update_event used to remove every attendee, the organizer included,
// because the update rebuilds the whole event and the event list does not return attendees. The single-event
// endpoint does. The shape below is what that endpoint returned for an event with one invited address.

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

const event = {
  id: 42,
  title: "Planning",
  start: "2026-12-20 15:00:00",
  end: "2026-12-20 16:00:00",
  attendees: RECORDED_ATTENDEES,
};
const silent = "UPDATE CALENDAR EVENT 42 WITH guest@example.test";
const notify = "SEND CALENDAR UPDATE 42 TO guest@example.test";

// Exercise the registered handler, including the real HTTP client and its retry policy.
function fixture(t, { strictExternalSend = true, get, put } = {}) {
  const puts = [];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url).pathname;
    const method = options.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (path === "/2/profile") {
      return Response.json({
        result: "success",
        data: { email: "me@example.test", preferences: { timezone: { name: "Europe/Zurich" } } },
      });
    }
    assert.equal(path, "/1/calendar/pim/event/42");
    if (method === "GET") return get?.() ?? Response.json({ result: "success", data: event });
    assert.equal(method, "PUT");
    puts.push(JSON.parse(options.body));
    return put?.() ?? Response.json({ result: "success", data: { id: 42 } });
  });

  let read, update;
  registerCalendarTools({
    registerTool(name, config, callback) {
      if (name === "calendar_get_event") {
        assert.equal(config.annotations.readOnlyHint, true);
        assert.equal(config.annotations.destructiveHint, false);
        assert.ok(config.outputSchema);
        read = (id = "42") => callback({ event_id: config.inputSchema.event_id.parse(id) });
      }
      if (name === "calendar_update_event") {
        assert.ok(config.inputSchema.notify_attendees);
        assert.ok(config.inputSchema.confirmation);
        update = (args = {}) => callback({ event_id: "42", title: "Planning v2", ...args });
      }
    },
  }, new CalendarService({ infomaniakToken: "fixture" }), { strictExternalSend });
  return { read, update, puts, calls };
}

test("calendar_get_event reads one event without profile or calendar discovery and marks external content", async (t) => {
  const detail = { ...event, attachments: [{ id: "file-1" }], location: "Room 1", private: true };
  const { read, calls } = fixture(t, { get: () => Response.json({ data: detail }) });
  const result = await read(42);
  assert.deepEqual(calls, ["GET /1/calendar/pim/event/42"]);
  assert.deepEqual(result.structuredContent, detail);
  assert.deepEqual(JSON.parse(result.content[0].text), detail);
  const meta = result._meta["infomaniak/untrustedContent"];
  assert.equal(meta.source, "calendar");
  assert.ok(meta.fields.includes("attendees") && meta.fields.includes("attachments"));
});

test("calendar_get_event distinguishes absent guest information from an empty list", async (t) => {
  let attendees;
  const { read } = fixture(t, { get: () => Response.json({ data: { ...event, attendees } }) });
  assert.equal("attendees" in (await read()).structuredContent, false);
  attendees = [];
  assert.deepEqual((await read()).structuredContent.attendees, []);
});

test("calendar_get_event rejects unrelated, invalid and failed reads without returning private data", async (t) => {
  let response;
  const { read } = fixture(t, { get: () => response });
  for (response of [
    Response.json({ data: { ...event, id: 43 } }),
    Response.json({ data: { ...event, end: null } }),
    Response.json({ result: "error", data: event }),
    Response.json({ message: "private details" }, { status: 403 }),
  ]) {
    const result = await read();
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private details|Planning|guest@example.test/);
    assert.match(result.content[0].text, response.ok ? /incomplete or invalid/ : /HTTP 403/);
  }
});

test("a title-only edit uses one detail read and preserves the entire attendee list and event metadata", async (t) => {
  const detail = {
    ...event,
    attendees: [
      RECORDED_ATTENDEES[0],
      { ...RECORDED_ATTENDEES[1], state: "ACCEPTED", optional: true, contactId: 7 },
    ],
    location: "Room 1",
    private: true,
    color: "blue",
    meet_room_url: "https://meet.example.test/room",
    bookable_resource_id: "room-1",
    attachments: [{ id: "file-1" }],
    rrule: "FREQ=WEEKLY;COUNT=3",
  };
  const { update, puts, calls } = fixture(t, { get: () => Response.json({ data: detail }) });
  const result = await update({ confirmation: silent });
  assert.equal(result.isError, undefined);
  assert.equal(result._meta["infomaniak/untrustedContent"].source, "calendar");
  assert.deepEqual(calls, ["GET /2/profile", "GET /1/calendar/pim/event/42", "PUT /1/calendar/pim/event/42"]);
  assert.equal(puts[0].title, "Planning v2");
  for (const key of ["attendees", "location", "private", "start", "end", "rrule", "color", "meet_room_url", "bookable_resource_id", "attachments"]) {
    assert.deepEqual(puts[0][key], detail[key], key);
  }
  assert.equal(puts[0].notifyAttendees, false);
  assert.equal(puts[0].imip_request, false);
});

test("guest updates require exact confirmation for the event, notification choice and current recipients", async (t) => {
  let detail = event;
  const { update, puts } = fixture(t, { get: () => Response.json({ data: detail }) });
  for (const args of [
    {}, { confirmation: notify }, { confirmation: silent + " " },
    { notify_attendees: true }, { notify_attendees: true, confirmation: silent },
    { notify_attendees: true, confirmation: notify.replace("42", "41") },
  ]) {
    const refusal = await update(args);
    assert.equal(refusal.isError, true);
    assert.ok(refusal.content[0].text.endsWith(args.notify_attendees ? notify : silent));
  }
  // A different organizer is still a potential recipient. Never trust the organizer flag alone.
  detail = { ...event, attendees: [...event.attendees, { address: "other@example.test", organizer: true }] };
  const stale = await update({ notify_attendees: true, confirmation: notify });
  assert.equal(stale.isError, true);
  assert.equal(puts.length, 0);
  const confirmed = await update({ notify_attendees: true, confirmation: notify + ",other@example.test" });
  assert.equal(confirmed.isError, undefined);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].notifyAttendees, true);
  assert.equal(puts[0].imip_request, false);
  assert.deepEqual(puts[0].attendees, detail.attendees);
});

test("opting out of strict confirmation still defaults to no email", async (t) => {
  const { update, puts } = fixture(t, { strictExternalSend: false });
  await update();
  await update({ notify_attendees: true });
  assert.deepEqual(puts.map((body) => body.notifyAttendees), [false, true]);
});

test("empty and self-only events need no confirmation and never request email", async (t) => {
  let attendees = [];
  const { update, puts } = fixture(t, {
    get: () => Response.json({ data: { ...event, location: "", private: false, attendees } }),
  });
  await update();
  attendees = [RECORDED_ATTENDEES[0]];
  await update({ notify_attendees: true });
  assert.deepEqual(puts.map((body) => body.attendees), [[], attendees]);
  for (const body of puts) {
    assert.equal(body.notifyAttendees, false);
    assert.equal(body.private, false);
    assert.equal("location" in body, false);
  }
});

test("missing, malformed or unrelated detail data stops the update even with confirmation disabled", async (t) => {
  let data;
  const { update, puts } = fixture(t, { strictExternalSend: false, get: () => Response.json({ data }) });
  for (const invalid of [
    null, { ...event, id: 41 }, { ...event, start: undefined },
    ...[undefined, null, {}, [null], [{ name: "No address" }], [{ address: " " }],
      [{ address: "a@example.test,b@example.test" }], [{ address: "a@example.test", optional: "false" }],
    ].map((attendees) => ({ ...event, attendees })),
  ]) {
    data = invalid;
    const result = await update();
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /incomplete or invalid/);
  }
  assert.equal(puts.length, 0);
});

test("a failed detail read reports status without provider data and never writes", async (t) => {
  const { update, puts } = fixture(t, { get: () => Response.json({ message: "private" }, { status: 403 }) });
  const result = await update({ confirmation: silent });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 403/);
  assert.doesNotMatch(result.content[0].text, /private/);
  assert.equal(puts.length, 0);
});

test("a failed guest PUT is not retried, even on a transient error", async (t) => {
  const { update, puts } = fixture(t, { put: () => Response.json({ message: "private" }, { status: 503 }) });
  const result = await update({ notify_attendees: true, confirmation: notify });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 503/);
  assert.doesNotMatch(result.content[0].text, /private/);
  assert.equal(puts.length, 1);
});
