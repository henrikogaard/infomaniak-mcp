import test from "node:test";
import assert from "node:assert/strict";

import { CalendarService } from "../dist/services/calendar.js";
import { hasExplicitOffset, offsetToWallClock } from "../dist/services/calendar-time.js";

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
