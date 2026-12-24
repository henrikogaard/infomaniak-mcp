import test from "node:test";
import assert from "node:assert/strict";

import { CalendarService } from "../dist/services/calendar.js";
import { convertWallClock, hasExplicitOffset, offsetToWallClock } from "../dist/services/calendar-time.js";

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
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

test("hasExplicitOffset recognises Z and numeric offsets and leaves wall-clock values alone", () => {
  for (const value of [
    "2026-12-20T15:00:00Z",
    "2026-12-20T15:00:00z",
    "2026-12-20T15:00Z",
    "2026-12-20T15:00:00+02:00",
    "2026-12-20T15:00:00-1000",
    "2026-12-20 15:00:00 +02",
    "2026-12-20T15:00:00.000Z",
  ]) {
    assert.equal(hasExplicitOffset(value), true, value);
  }
  for (const value of ["2026-12-20T15:00:00", "2026-12-20 15:00", "2026-12-20", "tomorrow", ""]) {
    assert.equal(hasExplicitOffset(value), false, value);
  }
});

test("offsetToWallClock keeps the moment and shows it in the account's timezone", () => {
  const zone = "Europe/Oslo";
  assert.equal(offsetToWallClock("2026-12-20T15:00:00Z", zone), "2026-12-20 16:00:00");
  assert.equal(offsetToWallClock("2026-12-20T15:00:00-05:00", zone), "2026-12-20 21:00:00");
  assert.equal(offsetToWallClock("2026-12-20T15:00:00+0200", zone), "2026-12-20 14:00:00");
  assert.equal(offsetToWallClock("2026-12-20T15:00+02", zone), "2026-12-20 14:00:00");
  // Daylight saving is applied: July in Oslo is UTC+2.
  assert.equal(offsetToWallClock("2026-07-01T12:00:00Z", zone), "2026-07-01 14:00:00");
  // The date can change, and midnight stays 00, not 24.
  assert.equal(offsetToWallClock("2026-12-20T23:30:00Z", zone), "2026-12-21 00:30:00");
});

test("offsetToWallClock refuses impossible dates and unknown timezones instead of guessing", () => {
  assert.throws(() => offsetToWallClock("2026-13-45T15:00:00Z", "Europe/Oslo"), /not a valid date-time/);
  assert.throws(() => offsetToWallClock("2026-12-20T15:00:00", "Europe/Oslo"), /Not a date-time with an offset/);
  assert.throws(() => offsetToWallClock("2026-12-20T15:00:00Z", "Mars/Olympus"), /account timezone/);
});

test("CalendarService converts times with an offset to the account's wall clock and leaves wall-clock times unchanged", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    calls.push({ url: href, options });
    if (href.endsWith("/2/profile")) {
      return jsonResponse({
        result: "success",
        data: { email: "user@example.com", preferences: { timezone: { name: "Europe/Oslo" } } },
      });
    }
    if (href.endsWith("/1/calendar/pim/calendar")) {
      return jsonResponse({ result: "success", data: { calendars: [{ id: "cal-1", name: "Work" }] } });
    }
    if (href.endsWith("/1/calendar/pim/event") && options.method === "POST") {
      return jsonResponse({ result: "success", data: { id: "event-1", title: "Call" } });
    }
    if (href.includes("/1/calendar/pim/event?")) {
      return jsonResponse({
        result: "success",
        data: [{
          id: "event-1",
          title: "Call",
          start: "2026-12-20 16:00:00",
          end: "2026-12-20 16:30:00",
          description: "",
          type: "event",
          fullday: false,
          timezone_start: "Europe/Oslo",
          timezone_end: "Europe/Oslo",
        }],
      });
    }
    if (href.endsWith("/1/calendar/pim/event/event-1") && (options.method ?? "GET") === "GET") {
      return jsonResponse({ result: "success", data: { id: "event-1", attendees: [] } });
    }
    if (href.endsWith("/1/calendar/pim/event/event-1") && options.method === "PUT") {
      return jsonResponse({ result: "success", data: { id: "event-1", title: "Call" } });
    }
    throw new Error(`Unexpected request ${options.method ?? "GET"} ${url}`);
  };

  try {
    const calendar = new CalendarService(makeConfig());
    await calendar.createEvent({ title: "Call", start: "2026-12-20T15:00:00Z", end: "2026-12-20T15:30:00Z" });
    const createBody = JSON.parse(calls.find((call) => call.options.method === "POST").options.body);
    assert.equal(createBody.start, "2026-12-20 16:00:00");
    assert.equal(createBody.end, "2026-12-20 16:30:00");

    await calendar.createEvent({ title: "Local", start: "2026-12-20T09:00:00", end: "2026-12-20T09:30:00" });
    const localBody = JSON.parse(calls.filter((call) => call.options.method === "POST")[1].options.body);
    assert.equal(localBody.start, "2026-12-20 09:00:00");

    calls.length = 0;
    await calendar.listEvents("2026-12-20T00:00:00Z", "2026-12-21T00:00:00+01:00", "cal-1");
    const listUrl = new URL(calls.find((call) => call.url.includes("/1/calendar/pim/event?")).url);
    assert.equal(listUrl.searchParams.get("from"), "2026-12-20 01:00:00");
    assert.equal(listUrl.searchParams.get("to"), "2026-12-21 00:00:00");

    await calendar.updateEvent("event-1", { start: "2026-12-20T17:00:00+02:00" });
    const updateBody = JSON.parse(calls.find((call) => call.options.method === "PUT").options.body);
    assert.equal(updateBody.start, "2026-12-20 16:00:00");
    assert.equal(updateBody.end, "2026-12-20 16:30:00");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("convertWallClock keeps the moment, across a date change and daylight saving", () => {
  const zone = "America/Los_Angeles";
  assert.equal(convertWallClock("2026-12-21 09:00:00", zone, "UTC"), "2026-12-21 17:00:00");
  assert.equal(convertWallClock("2026-07-06 09:00:00", zone, "UTC"), "2026-07-06 16:00:00");
  assert.equal(convertWallClock("2026-12-21 17:00:00", zone, "Europe/Oslo"), "2026-12-22 02:00:00");
  // The day the clocks change in Los Angeles: UTC-8 until 02:00, UTC-7 from 03:00.
  assert.equal(convertWallClock("2026-03-08 01:30:00", zone, "UTC"), "2026-03-08 09:30:00");
  assert.equal(convertWallClock("2026-03-08 03:30:00", zone, "UTC"), "2026-03-08 10:30:00");
  assert.equal(convertWallClock("2026-12-21 09:00:00", zone, zone), "2026-12-21 09:00:00");
  assert.throws(() => convertWallClock("tomorrow", zone, "UTC"), /not a valid date-time/);
});

const utcEvent = {
  id: "event-1",
  title: "Office hours",
  description: "",
  type: "event",
  fullday: false,
  start: "2026-12-21 16:00:00",
  end: "2026-12-21 16:30:00",
  timezone_start: "UTC",
  timezone_end: "UTC",
};

/** Updates `event` for an account in Los Angeles and returns the bodies that were saved. */
async function updateEvent(event, changes) {
  const originalFetch = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    const method = options.method ?? "GET";
    if (href.endsWith("/2/profile")) {
      return jsonResponse({
        result: "success",
        data: { email: "user@example.com", preferences: { timezone: { name: "America/Los_Angeles" } } },
      });
    }
    if (href.endsWith("/1/calendar/pim/calendar")) {
      return jsonResponse({ result: "success", data: { calendars: [{ id: "cal-1", name: "Work" }] } });
    }
    if (href.includes("/1/calendar/pim/event?")) {
      return jsonResponse({ result: "success", data: [event] });
    }
    if (href.endsWith("/1/calendar/pim/event/event-1") && method === "GET") {
      return jsonResponse({ result: "success", data: { ...event, attendees: [] } });
    }
    if (href.endsWith("/1/calendar/pim/event/event-1") && method === "PUT") {
      writes.push(JSON.parse(options.body));
      return jsonResponse({ result: "success", data: { id: "event-1" } });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  };
  let error;
  try {
    await new CalendarService(makeConfig()).updateEvent("event-1", changes);
  } catch (caught) {
    error = caught;
  } finally {
    globalThis.fetch = originalFetch;
  }
  return { writes, error };
}

for (const [name, start, end] of [
  ["Z", "2026-12-21T17:00:00Z", "2026-12-21T17:30:00Z"],
  ["an offset", "2026-12-21T09:00:00-08:00", "2026-12-21T09:30:00-08:00"],
  ["no offset (account time)", "2026-12-21T09:00:00", "2026-12-21T09:30:00"],
]) {
  test(`moving an event stored in UTC keeps the moment of a time with ${name}`, async () => {
    const { writes } = await updateEvent(utcEvent, { start, end });
    assert.equal(writes[0].start, "2026-12-21 17:00:00");
    assert.equal(writes[0].end, "2026-12-21 17:30:00");
    assert.equal(writes[0].timezone_start, "UTC");
    assert.equal(writes[0].timezone_end, "UTC");
  });
}

test("start and end each use their own timezone, and a time that is not given stays as stored", async () => {
  const flight = { ...utcEvent, timezone_start: "America/New_York", timezone_end: "Europe/Oslo" };
  const both = await updateEvent(flight, { start: "2026-12-21T09:00:00", end: "2026-12-22T01:00:00Z" });
  assert.equal(both.writes[0].start, "2026-12-21 12:00:00");
  assert.equal(both.writes[0].end, "2026-12-22 02:00:00");
  const endOnly = await updateEvent(utcEvent, { end: "2026-12-21T09:00:00" });
  assert.equal(endOnly.writes[0].start, "2026-12-21 16:00:00");
  assert.equal(endOnly.writes[0].end, "2026-12-21 17:00:00");
});

test("a full-day event moves by date, whatever its timezone", async () => {
  const { writes } = await updateEvent({ ...utcEvent, fullday: true }, { start: "2026-12-24", end: "2026-12-25T00:00:00Z" });
  assert.equal(writes[0].start, "2026-12-24 00:00:00");
  assert.equal(writes[0].end, "2026-12-25 00:00:00");
});

test("an event in an unreadable timezone is not moved, but can still be renamed", async () => {
  const odd = { ...utcEvent, timezone_start: "Custom Zone", timezone_end: "Custom Zone" };
  const moved = await updateEvent(odd, { start: "2026-12-21T09:00:00" });
  assert.match(moved.error?.message ?? "", /timezone this server cannot read \("Custom Zone"\)/);
  assert.equal(moved.writes.length, 0);
  const renamed = await updateEvent(odd, { title: "Renamed" });
  assert.equal(renamed.writes[0].title, "Renamed");
  assert.equal(renamed.writes[0].start, "2026-12-21 16:00:00");
});

async function createEvent(timezone, params) {
  const originalFetch = globalThis.fetch;
  const posts = [];
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.endsWith("/2/profile")) {
      return jsonResponse({
        result: "success",
        data: { email: "me@example.test", preferences: { timezone: { name: timezone } } },
      });
    }
    if (href.endsWith("/1/calendar/pim/calendar")) {
      return jsonResponse({ result: "success", data: { calendars: [{ id: "cal-1", name: "Work" }] } });
    }
    if (options.method === "POST") {
      posts.push(JSON.parse(options.body));
      return jsonResponse({ result: "success", data: { id: "event-1" } });
    }
    throw new Error(`Unexpected request ${options.method} ${href}`);
  };
  try {
    await new CalendarService(makeConfig()).createEvent({ title: "Holiday", ...params });
  } catch (error) {
    return { posts, error };
  } finally {
    globalThis.fetch = originalFetch;
  }
  return { posts };
}

test("a new full-day event keeps its date, whatever the account's timezone or the offset", async () => {
  for (const timezone of ["Europe/Oslo", "America/Los_Angeles", "Pacific/Auckland"]) {
    for (const suffix of ["", "T00:00:00", "T00:00:00Z", "T00:00:00+01:00", "T00:00:00-08:00"]) {
      const { posts, error } = await createEvent(timezone, {
        start: `2026-12-24${suffix}`,
        end: `2026-12-25${suffix}`,
        fullDay: true,
      });
      assert.equal(error, undefined);
      assert.equal(posts[0].fullday, true);
      assert.equal(posts[0].start, "2026-12-24 00:00:00", `${timezone} ${suffix}`);
      assert.equal(posts[0].end, "2026-12-25 00:00:00", `${timezone} ${suffix}`);
    }
  }
});

test("a timed event given with Z is still converted", async () => {
  const { posts } = await createEvent("Europe/Oslo", { start: "2026-12-24T00:00:00Z", end: "2026-12-24T01:00:00Z" });
  assert.equal(posts[0].fullday, false);
  assert.equal(posts[0].start, "2026-12-24 01:00:00");
  assert.equal(posts[0].end, "2026-12-24 02:00:00");
});

test("a day the month does not have is refused, not moved into the next month", async () => {
  for (const day of ["2026-02-30", "2026-02-29", "2026-04-31"]) {
    assert.throws(() => offsetToWallClock(`${day}T10:00:00Z`, "Europe/Oslo"), /not a valid date-time/, day);
    assert.throws(() => convertWallClock(`${day} 10:00:00`, "Europe/Oslo", "UTC"), /not a valid date-time/, day);
  }
  assert.equal(offsetToWallClock("2028-02-29T10:00:00Z", "Europe/Oslo"), "2028-02-29 11:00:00");

  const { posts, error } = await createEvent("Europe/Oslo", {
    start: "2026-02-30T10:00:00Z",
    end: "2026-02-30T11:00:00Z",
  });
  assert.match(error.message, /"2026-02-30T10:00:00Z" is not a valid date-time/);
  assert.deepEqual(posts, []);
});
