import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import { CalendarService } from "../dist/services/calendar.js";
import { registerCalendarTools } from "../dist/tools/calendar.js";

function jsonResponse(body, ok = true, status = 200, statusText = "OK") {
  return {
    ok,
    status,
    statusText,
    headers: { get: () => "application/json" },
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function makeConfig() {
  return {
    infomaniakToken: "calendar-token",
    mailToken: "",
    kdriveId: "",
    aiProductId: "",
    mailUser: "",
    mailPassword: "",
    imapHost: "",
    imapPort: 993,
    smtpHost: "",
    smtpPort: 587,
    davUser: "",
    davPassword: "",
    cardDavUrl: "",
    calDavUrl: "",
    enableExperimentalSwissTransfer: false,
    kchatToken: "",
    kchatTeamName: "",
  };
}

test("CalendarService caches calendar discovery across event listings", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/2/profile")) {
      return jsonResponse({
        result: "success",
        data: { email: "user@example.com", preferences: { timezone: { name: "Europe/Oslo" } } },
      });
    }
    if (String(url).endsWith("/1/calendar/pim/calendar")) {
      return jsonResponse({
        result: "success",
        data: {
          calendars: [
            { id: "cal-1", name: "Work" },
            { id: "cal-2", name: "Personal" },
          ],
        },
      });
    }
    if (String(url).includes("/1/calendar/pim/event?")) {
      return jsonResponse({ result: "success", data: [] });
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  try {
    const calendar = new CalendarService(makeConfig());
    await calendar.listEvents("2026-06-01T00:00:00Z", "2026-06-02T00:00:00Z");
    await calendar.listEvents("2026-06-03T00:00:00Z", "2026-06-04T00:00:00Z");

    assert.equal(calls.filter((url) => url.endsWith("/1/calendar/pim/calendar")).length, 1);
    assert.equal(calls.filter((url) => url.includes("/1/calendar/pim/event?")).length, 4);
    // UTC times are converted with the account's timezone, which is looked up once.
    assert.equal(calls.filter((url) => url.endsWith("/2/profile")).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("room labels use a single directory lookup across calendars and gracefully handle missing permissions", async (t) => {
  const event = { id: 42, title: "Planning", start: "2026-12-29 09:00:00", end: "2026-12-29 10:00:00", location: "Office" };
  let lookups = 0;
  let detail = event;
  t.mock.method(globalThis, "fetch", async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/calendar")) return Response.json({ data: { calendars: [{ id: 1 }, { id: 2 }] } });
    if (pathname.endsWith("/event/42")) return Response.json({ data: detail });
    if (pathname.endsWith("/event")) {
      return Response.json({ data: [{ ...event, bookable_resource_id: "room-" + searchParams.get("calendar_id") }] });
    }
    assert.equal(pathname, "/1/calendar/pim/bookable-resources/all");
    assert.equal(searchParams.get("with[]"), "permission");
    lookups++;
    if (lookups === 3) return Response.json({ message: "private" }, { status: 403 });
    return Response.json({ data: [{ uuid: "room-1", name: "Library", permission: "private" }] });
  });
  const calendar = new CalendarService(makeConfig());
  assert.deepEqual(await calendar.getEvent("42"), event);
  assert.equal(lookups, 0);
  const events = await calendar.listEvents(event.start, event.end);
  assert.deepEqual(events.map((item) => item.bookable_resource_name), ["Library", null]);
  assert.equal(lookups, 1);
  detail = { ...event, bookable_resource_id: "room-1" };
  assert.deepEqual(await calendar.getEvent("42"), { ...detail, bookable_resource_name: "Library" });
  assert.deepEqual(await calendar.getEvent("42"), { ...detail, bookable_resource_name: null });
});

test("CalendarService rejects event IDs that escape the calendar route", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return jsonResponse({ result: "success", data: {} });
  };

  try {
    const calendar = new CalendarService(makeConfig());
    for (const id of ["../other", "part/part", "event?view=1"]) {
      await assert.rejects(() => calendar.getEvent(id), /safe Infomaniak API path/);
      await assert.rejects(() => calendar.deleteEvent(id), /safe Infomaniak API path/);
      await assert.rejects(() => calendar.updateEvent(id, {}), /safe Infomaniak API path/);
    }
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function creationFixture(t, calendars = [{ id: "work" }], post) {
  const profile = { email: "me@example.test", preferences: { timezone: { name: "UTC" } } };
  const posts = [];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === "/2/profile") return Response.json({ data: profile });
    if (path === "/1/calendar/pim/calendar") return Response.json({ data: { calendars } });
    assert.equal(path, "/1/calendar/pim/event");
    assert.equal(options.method, "POST");
    posts.push(JSON.parse(options.body));
    return post?.() ?? Response.json({ data: { id: 42 } });
  });
  let create;
  registerCalendarTools({
    registerTool(name, config, callback) {
      if (name === "calendar_create_event") {
        const input = z.object(config.inputSchema);
        create = (args = {}) => callback(input.parse({ title: "Planning", start: "2026-12-08T09:00", end: "2026-12-08T10:00", ...args }));
      }
    },
  }, new CalendarService(makeConfig()), { strictExternalSend: true });
  return { create, posts, profile, calls };
}

test("creation honors an explicit calendar, then the marked default even when it is not first", async (t) => {
  const { create, posts, calls } = creationFixture(t, [{ id: "shared" }, { id: 0, default: true }]);
  await create({ calendar_id: "personal" });
  assert.deepEqual(calls, ["/2/profile", "/1/calendar/pim/event"]);
  await create({ calendar_id: 23 });
  await create();
  assert.deepEqual(posts.map((body) => body.calendar_id), ["personal", "23", "0"]);
});

test("creation falls back to the first calendar only when none is marked as default", async (t) => {
  const { create, posts } = creationFixture(t, [{ id: "first" }, { id: "second" }]);
  await create();
  assert.equal(posts[0].calendar_id, "first");
});

test("an empty calendar list stops creation before the POST", async (t) => {
  const { create, posts } = creationFixture(t, []);
  const result = await create();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /calendar_id/);
  assert.equal(posts.length, 0);
});

test("a broken default never redirects a meeting to the first shared calendar", async (t) => {
  const { create, posts } = creationFixture(t, [{ id: "shared" }, { default: true }]);
  const result = await create();
  assert.equal(result.isError, true);
  assert.equal(posts.length, 0);
});

test("strict invites require the submitted addresses and include the organizer once", async (t) => {
  const { create, posts, profile, calls } = creationFixture(t);
  profile.email = " Me@example.test ";
  const attendees = ["me@example.test", "guest@example.test", "ME@example.test", "Guest@example.test"];
  const refusal = await create({ attendees, confirmation: "SEND CALENDAR INVITE TO guest@example.test" });
  assert.equal(refusal.isError, true);
  assert.deepEqual(calls, []);
  await create({ attendees, confirmation: `SEND CALENDAR INVITE TO ${attendees.join(",")}` });
  assert.deepEqual(posts[0].attendees.map(({ address, organizer, state }) => [address, organizer, state]), [
    ["Me@example.test", true, "ACCEPTED"],
    ["guest@example.test", false, "NEEDS-ACTION"],
  ]);
  assert.equal(posts[0].notifyAttendees, true);
  await create({ attendees: ["me@example.test"], confirmation: "SEND CALENDAR INVITE TO me@example.test" });
  assert.deepEqual(posts[1].attendees, [posts[0].attendees[0]]);
  assert.equal(posts[1].notifyAttendees, false);
});

test("a missing organizer allows solo events but blocks invites until the profile has a valid email", async (t) => {
  const { create, posts, profile } = creationFixture(t);
  delete profile.email;
  await create();
  assert.deepEqual(posts[0].attendees, []);
  assert.equal(posts[0].notifyAttendees, false);
  const invite = { attendees: ["guest@example.test"], confirmation: "SEND CALENDAR INVITE TO guest@example.test" };
  for (const email of [undefined, "   ", "invalid"]) {
    profile.email = email;
    const result = await create(invite);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /organizer email/);
  }
  assert.equal(posts.length, 1);
  profile.email = "me@example.test";
  await create(invite);
  assert.equal(posts[1].attendees[0].address, profile.email);
  assert.equal(posts[1].notifyAttendees, true);
});

test("failed invites report a safe error without retrying the POST or returning provider details", async (t) => {
  const responses = [
    Response.json({ message: "private details" }, { status: 503 }),
    Response.json({ result: "error", data: { id: 42, message: "private details" } }),
    Response.json({ data: {} }),
  ];
  const { create, posts } = creationFixture(t, undefined, () => responses.shift());
  for (const reason of [/HTTP 503/, /not confirmed/, /not confirmed/]) {
    const result = await create({ attendees: ["guest@example.test"], confirmation: "SEND CALENDAR INVITE TO guest@example.test" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
    assert.doesNotMatch(JSON.stringify(result), /private details/);
  }
  assert.equal(posts.length, 3);
});

test("CalendarService sends recurrence rules and reminder offsets when creating and updating events", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let storedAlarms = [{ minutesBefore: 30, action: "EMAIL", uuid: "alarm-1" }];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith("/2/profile")) {
      return jsonResponse({
        result: "success",
        data: {
          email: "user@example.com",
          preferences: { timezone: { name: "Europe/Oslo" } },
        },
      });
    }
    if (String(url).endsWith("/1/calendar/pim/calendar")) {
      return jsonResponse({
        result: "success",
        data: { calendars: [{ id: "cal-1", name: "Work" }] },
      });
    }
    if (String(url).endsWith("/1/calendar/pim/event") && options.method === "POST") {
      return jsonResponse({ result: "success", data: { id: "event-1", title: "Standup" } });
    }
    if (String(url).endsWith("/1/calendar/pim/event/event-1") && (options.method ?? "GET") === "GET") {
      return jsonResponse({
        result: "success",
        data: {
          id: "event-1",
          attendees: [],
          title: "Standup",
          start: "2026-06-10 09:00:00",
          end: "2026-06-10 09:15:00",
          description: "",
          type: "event",
          fullday: false,
          timezone_start: "Europe/Oslo",
          timezone_end: "Europe/Oslo",
          alarms: storedAlarms,
        },
      });
    }
    if (String(url).endsWith("/1/calendar/pim/event/event-1") && options.method === "PUT") {
      return jsonResponse({ result: "success", data: { id: "event-1", title: "Updated standup" } });
    }
    throw new Error(`Unexpected request ${options.method ?? "GET"} ${url}`);
  };

  try {
    const calendar = new CalendarService(makeConfig());
    await calendar.createEvent({
      title: "Standup",
      start: "2026-06-10T09:00:00",
      end: "2026-06-10T09:15:00",
      recurrenceRule: "FREQ=WEEKLY;BYDAY=MO,WE,FR",
      reminderMinutes: [10, 60],
    });
    await calendar.updateEvent("event-1", {
      title: "Updated standup",
      recurrenceRule: "FREQ=DAILY;COUNT=5",
      reminderMinutes: [15],
    });

    const createBody = JSON.parse(calls.find((call) => call.options.method === "POST" && call.url.endsWith("/1/calendar/pim/event")).options.body);
    assert.equal(createBody.rrule, "FREQ=WEEKLY;BYDAY=MO,WE,FR");
    // Infomaniak calls reminders "alarms" (minutesBefore + action); the old reminders/minutes_before were ignored.
    assert.deepEqual(createBody.alarms, [
      { uuid: "", type: "DISPLAY", number: 10, unit: "minute" },
      { uuid: "", type: "DISPLAY", number: 60, unit: "minute" },
    ]);
    assert.equal(createBody.reminders, undefined);

    const updateBody = JSON.parse(calls.find((call) => call.options.method === "PUT").options.body);
    assert.equal(updateBody.rrule, "FREQ=DAILY;COUNT=5");
    assert.deepEqual(updateBody.alarms, [{ uuid: "", type: "DISPLAY", number: 15, unit: "minute" }]);

    // An update that does not mention reminders sends the current ones back, because a PUT without them removes them.
    await calendar.updateEvent("event-1", { title: "Renamed only" });
    // clear_reminders removes them.
    await calendar.updateEvent("event-1", { clearReminders: true });
    const puts = calls.filter((call) => call.options.method === "PUT").map((call) => JSON.parse(call.options.body));
    assert.equal(puts.length, 3);
    assert.deepEqual(puts[1].alarms, [{ uuid: "alarm-1", type: "EMAIL", number: 30, unit: "minute" }]);
    assert.deepEqual(puts[2].alarms, []);

    // An event whose alarms come back as null has no reminders to carry over, and can still be renamed.
    storedAlarms = null;
    await calendar.updateEvent("event-1", { title: "Renamed again" });
    const lastPut = JSON.parse(calls.findLast((call) => call.options.method === "PUT").options.body);
    assert.equal(lastPut.title, "Renamed again");
    assert.equal(lastPut.alarms, undefined);

    // A fixed-time alarm cannot be replayed as an offset, but it can be removed or replaced.
    storedAlarms = [{ minutesBefore: null, action: "DISPLAY" }];
    await assert.rejects(() => calendar.updateEvent("event-1", { title: "Renamed" }), /cannot carry over/);
    await calendar.updateEvent("event-1", { clearReminders: true });
    await calendar.updateEvent("event-1", { reminderMinutes: [5] });
    const allPuts = calls.filter((call) => call.options.method === "PUT");
    assert.equal(allPuts.length, 6);
    assert.deepEqual(JSON.parse(allPuts.at(-2).options.body).alarms, []);
    assert.deepEqual(JSON.parse(allPuts.at(-1).options.body).alarms, [{ uuid: "", type: "DISPLAY", number: 5, unit: "minute" }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
