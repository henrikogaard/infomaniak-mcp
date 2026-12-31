import test from "node:test";
import assert from "node:assert/strict";

import {
  computeFreeWindows,
  convertNaiveMs,
  parseClockTime,
  parseWeekdays,
} from "../dist/services/calendar-availability.js";
import { naiveToMs } from "../dist/services/calendar-time.js";
import { CalendarService } from "../dist/services/calendar.js";
import { registerCalendarTools } from "../dist/tools/calendar.js";

// 2026-12-07 is a Monday, 2026-12-05 a Saturday.
const base = {
  timezone: "Europe/Zurich",
  durationMinutes: 60,
  workStartMinutes: 9 * 60,
  workEndMinutes: 17 * 60,
  weekdays: [1, 2, 3, 4, 5],
};

const monday = (events, overrides = {}) =>
  computeFreeWindows({
    ...base,
    events,
    from: "2026-12-07 00:00:00",
    to: "2026-12-08 00:00:00",
    ...overrides,
  });

const times = (windows) => windows.map((window) => `${window.start.slice(11, 16)}-${window.end.slice(11, 16)}`);

test("free windows are working hours minus busy events, dropping gaps shorter than the duration", () => {
  const windows = monday([
    { start: "2026-12-07 10:00:00", end: "2026-12-07 11:00:00" },
    { start: "2026-12-07 13:00:00", end: "2026-12-07 16:30:00" },
  ]);
  assert.deepEqual(times(windows), ["09:00-10:00", "11:00-13:00"]);
  assert.equal(windows[1].minutes, 120);
});

test("overlapping events merge and events crossing the work-day edges are clipped", () => {
  const windows = monday(
    [
      { start: "2026-12-07 08:00:00", end: "2026-12-07 09:30:00" },
      { start: "2026-12-07 12:00:00", end: "2026-12-07 14:00:00" },
      { start: "2026-12-07 13:00:00", end: "2026-12-07 15:00:00" },
      { start: "2026-12-07 16:30:00", end: "2026-12-07 18:00:00" },
    ],
    { durationMinutes: 30 },
  );
  assert.deepEqual(times(windows), ["09:30-12:00", "15:00-16:30"]);
});

test("a calendar with no events offers the whole working day, and weekends are skipped", () => {
  const windows = computeFreeWindows({
    ...base,
    events: [],
    from: "2026-12-04 00:00:00",
    to: "2026-12-08 00:00:00",
  });
  assert.deepEqual(
    windows.map((window) => window.start.slice(0, 10)),
    ["2026-12-04", "2026-12-07"],
  );
  assert.deepEqual(times(windows), ["09:00-17:00", "09:00-17:00"]);
});

test("events marked free do not block time", () => {
  const windows = monday([
    { start: "2026-12-07 10:00:00", end: "2026-12-07 11:00:00", freebusy: "free" },
    { start: "2026-12-07 14:00:00", end: "2026-12-07 16:00:00", freebusy: "busy" },
  ]);
  assert.deepEqual(times(windows), ["09:00-14:00", "16:00-17:00"]);
});

test("all-day events block the whole day, including a single-day event whose end date equals its start", () => {
  assert.deepEqual(monday([{ start: "2026-12-07", end: "2026-12-07", fullday: true }]), []);
  assert.deepEqual(monday([{ start: "2026-12-07 00:00:00", end: "2026-12-08 00:00:00", fullday: true }]), []);
  assert.deepEqual(times(monday([{ start: "2026-12-07", end: "2026-12-07", fullday: true, freebusy: "free" }])), [
    "09:00-17:00",
  ]);
});

test("buffer minutes widen every busy event", () => {
  const windows = monday([{ start: "2026-12-07 12:00:00", end: "2026-12-07 13:00:00" }], { bufferMinutes: 30 });
  assert.deepEqual(times(windows), ["09:00-11:30", "13:30-17:00"]);
});

test("events in another timezone are converted to the user's timezone", () => {
  // New York is on daylight time from 8 March, Zurich only from 29 March: a five hour difference.
  assert.equal(
    convertNaiveMs(naiveToMs("2026-03-10 05:00:00"), "America/New_York", "Europe/Zurich"),
    naiveToMs("2026-03-10 10:00:00"),
  );
  assert.equal(
    convertNaiveMs(naiveToMs("2026-12-07 04:00:00"), "America/New_York", "Europe/Zurich"),
    naiveToMs("2026-12-07 10:00:00"),
  );
  assert.equal(
    convertNaiveMs(naiveToMs("2026-12-07 10:00:00"), "Europe/Zurich", "Europe/Zurich"),
    naiveToMs("2026-12-07 10:00:00"),
  );

  const windows = monday([
    {
      start: "2026-12-07 04:00:00",
      end: "2026-12-07 05:00:00",
      timezone_start: "America/New_York",
      timezone_end: "America/New_York",
    },
  ]);
  assert.deepEqual(times(windows), ["09:00-10:00", "11:00-17:00"]);
});

test("an unknown event timezone falls back to the user's timezone instead of failing", () => {
  const windows = monday([{ start: "2026-12-07 10:00:00", end: "2026-12-07 11:00:00", timezone_start: "Not/AZone" }]);
  assert.deepEqual(times(windows), ["09:00-10:00", "11:00-17:00"]);
});

test("the search window clips the working day and the result count is limited", () => {
  const clipped = monday([], { from: "2026-12-07 13:30:00", to: "2026-12-07 15:00:00" });
  assert.deepEqual(times(clipped), ["13:30-15:00"]);
  const limited = computeFreeWindows({
    ...base,
    events: [],
    from: "2026-12-07 00:00:00",
    to: "2026-12-19 00:00:00",
    limit: 3,
  });
  assert.equal(limited.length, 3);
});

test("clock times and weekday names are validated", () => {
  assert.equal(parseClockTime("09:30"), 570);
  assert.equal(parseClockTime("24:00"), 1440);
  assert.throws(() => parseClockTime("9am"), /HH:mm/);
  assert.throws(() => parseClockTime("24:30"), /HH:mm/);
  assert.deepEqual(parseWeekdays(["Mon", "wednesday"]), [1, 3]);
  assert.deepEqual(parseWeekdays(undefined), [1, 2, 3, 4, 5]);
  assert.throws(() => parseWeekdays(["someday"]), /Unknown weekday/);
});

async function withMockedCalendar(fn) {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const json = (body) => ({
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
  });
  globalThis.fetch = async (url) => {
    const href = String(url);
    requests.push(href);
    if (href.endsWith("/2/profile")) {
      return json({
        result: "success",
        data: { email: "me@example.com", preferences: { timezone: { name: "Europe/Zurich" } } },
      });
    }
    if (href.endsWith("/1/calendar/pim/calendar")) {
      return json({ result: "success", data: { calendars: [{ id: "cal-1", name: "Work" }] } });
    }
    if (href.includes("/1/calendar/pim/event?")) {
      return json({
        result: "success",
        data: [
          {
            id: 1,
            calendar_id: "cal-1",
            title: "Standup",
            start: "2026-12-07 09:30:00",
            end: "2026-12-07 10:00:00",
            fullday: false,
          },
          {
            id: 2,
            calendar_id: "cal-1",
            title: "Lunch",
            start: "2026-12-07 12:00:00",
            end: "2026-12-07 13:00:00",
            freebusy: "free",
          },
        ],
      });
    }
    throw new Error(`Unexpected URL ${href}`);
  };
  try {
    return await fn(new CalendarService({ infomaniakToken: "t" }), requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("CalendarService.findFreeTime combines profile timezone, events and working hours", async () => {
  await withMockedCalendar(async (calendar) => {
    const result = await calendar.findFreeTime({ from: "2026-12-07", to: "2026-12-08", durationMinutes: 45 });
    assert.equal(result.timezone, "Europe/Zurich");
    assert.equal(result.eventsConsidered, 2);
    assert.deepEqual(times(result.windows), ["10:00-17:00"]);
  });
});

test("CalendarService.findFreeTime validates its inputs before calling the API", async () => {
  await withMockedCalendar(async (calendar, requests) => {
    await assert.rejects(
      () => calendar.findFreeTime({ from: "2026-12-08", to: "2026-12-07", durationMinutes: 30 }),
      /after from/,
    );
    await assert.rejects(
      () => calendar.findFreeTime({ from: "2025-01-01", to: "2026-12-07", durationMinutes: 30 }),
      /limited to 366 days/,
    );
    await assert.rejects(
      () => calendar.findFreeTime({ from: "2026-12-07", to: "2026-12-08", durationMinutes: 1 }),
      /duration_minutes/,
    );
    await assert.rejects(
      () =>
        calendar.findFreeTime({
          from: "2026-12-07",
          to: "2026-12-08",
          durationMinutes: 30,
          workStart: "17:00",
          workEnd: "09:00",
        }),
      /after work_start/,
    );
    assert.equal(requests.length, 0);
  });
});

test("calendar_find_free_time is a read-only tool", async () => {
  const registered = new Map();
  const server = {
    registerTool(name, config, callback) {
      registered.set(name, { config, callback });
      return { name };
    },
  };
  await withMockedCalendar(async (calendar) => {
    registerCalendarTools(server, calendar);
    const tool = registered.get("calendar_find_free_time");
    assert.equal(tool.config.annotations.readOnlyHint, true);
    const result = await tool.callback({ from: "2026-12-07", to: "2026-12-08", duration_minutes: 60 });
    assert.equal(result.isError, undefined);
    assert.ok(result.structuredContent.windows.length > 0);
  });
});
