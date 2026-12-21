// The calendar no longer falls back to Europe/Zurich when the Infomaniak profile has no timezone: it refuses,
// the same rule as kmeet_schedule_room.
import test from "node:test";
import assert from "node:assert/strict";

import { CalendarService } from "../dist/services/calendar.js";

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
    kchatToken: "",
    kchatTeamName: "",
  };
}

/** A fake Infomaniak that answers the profile with `profile` (or a status) and records every call. */
async function withFakeApi(profileAnswer, run) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body });
    if (String(url).endsWith("/2/profile")) {
      if (typeof profileAnswer === "number") {
        return jsonResponse({ result: "error", error: { code: "forbidden" } }, false, profileAnswer, "Forbidden");
      }
      return jsonResponse({ result: "success", data: profileAnswer });
    }
    if (String(url).endsWith("/1/calendar/pim/calendar")) {
      return jsonResponse({ result: "success", data: { calendars: [{ id: "cal-1", name: "Work" }] } });
    }
    if (String(url).includes("/1/calendar/pim/event?")) {
      return jsonResponse({ result: "success", data: [] });
    }
    if (String(url).endsWith("/1/calendar/pim/event") && init?.method === "POST") {
      return jsonResponse({ result: "success", data: { id: "evt-new" } });
    }
    throw new Error(`Unexpected call ${init?.method ?? "GET"} ${url}`);
  };
  try {
    await run(new CalendarService(makeConfig()), calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const NO_TIMEZONE =
  /Your Infomaniak account profile has no timezone set, so the calendar request was stopped and nothing was changed/;

test("creating an event is refused, with nothing sent, when the profile has no timezone", async () => {
  await withFakeApi({ email: "me@example.test", preferences: {} }, async (calendar, calls) => {
    await assert.rejects(
      calendar.createEvent({ title: "Planning", start: "2026-12-08T09:00:00", end: "2026-12-08T10:00:00" }),
      NO_TIMEZONE,
    );
    assert.deepEqual(
      calls.map((c) => c.url.replace(/^https:\/\/[^/]+/, "")),
      ["/2/profile"],
      "only the profile was read; no calendar was listed and no event was posted",
    );
  });
});

test("a blank timezone name is refused like a missing one", async () => {
  await withFakeApi({ email: "me@example.test", preferences: { timezone: { name: "   " } } }, async (calendar, calls) => {
    await assert.rejects(
      calendar.createEvent({ title: "Planning", start: "2026-12-08T09:00:00", end: "2026-12-08T10:00:00" }),
      NO_TIMEZONE,
    );
    assert.equal(calls.filter((c) => c.method === "POST").length, 0);
  });
});

test("a profile without preferences at all is refused, not defaulted to Europe/Zurich", async () => {
  await withFakeApi({ email: "me@example.test" }, async (calendar) => {
    await assert.rejects(
      calendar.updateEvent("evt-1", { start: "2026-12-08T09:00:00Z" }),
      (error) => NO_TIMEZONE.test(error.message) && !/Zurich/.test(error.message),
    );
  });
});

test("a profile that cannot be read says so and changes nothing", async () => {
  await withFakeApi(403, async (calendar, calls) => {
    await assert.rejects(
      calendar.createEvent({ title: "Planning", start: "2026-12-08T09:00:00", end: "2026-12-08T10:00:00" }),
      /Could not read your account's timezone \(.+\), so the calendar request was stopped and nothing was changed/,
    );
    assert.ok(
      calls.every((c) => c.method === "GET"),
      "no write was attempted",
    );
  });
});

test("listing with wall-clock times still works without a timezone (no profile needed)", async () => {
  await withFakeApi({ email: "me@example.test", preferences: {} }, async (calendar, calls) => {
    const events = await calendar.listEvents("2026-12-08T00:00:00", "2026-12-09T00:00:00");
    assert.deepEqual(events, []);
    assert.ok(!calls.some((c) => c.url.endsWith("/2/profile")), "the profile was not read");
  });
});

test("a set timezone is used (trimmed) and the profile is read once, even when it has no email", async () => {
  await withFakeApi({ preferences: { timezone: { name: " America/Los_Angeles " } } }, async (calendar, calls) => {
    await calendar.createEvent({ title: "One", start: "2026-12-08T09:00:00", end: "2026-12-08T10:00:00" });
    await calendar.createEvent({ title: "Two", start: "2026-12-09T09:00:00", end: "2026-12-09T10:00:00" });
    assert.equal(calls.filter((c) => c.url.endsWith("/2/profile")).length, 1);
    const posted = calls.filter((c) => c.method === "POST").map((c) => JSON.parse(c.body));
    assert.equal(posted.length, 2);
    assert.equal(posted[0].timezone_start, "America/Los_Angeles");
    assert.equal(posted[1].timezone_end, "America/Los_Angeles");
  });
});
