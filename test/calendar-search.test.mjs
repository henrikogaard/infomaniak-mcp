import test from "node:test";
import assert from "node:assert/strict";

import { CalendarService } from "../dist/services/calendar.js";
import { registerCalendarTools } from "../dist/tools/calendar.js";
import { createToolFilter, createToolFilteredServer } from "../dist/tool-filter.js";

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
  return { infomaniakToken: "calendar-token" };
}

const EVENTS = [
  {
    id: 1,
    calendar_id: "cal-1",
    title: "Budget review",
    start: "2026-02-10 09:00:00",
    end: "2026-02-10 10:00:00",
    description: "Q1 numbers",
    location: "Room 4",
  },
  {
    id: 2,
    calendar_id: "cal-1",
    title: "Lunch",
    start: "2026-03-05 12:00:00",
    end: "2026-03-05 13:00:00",
    description: "",
    location: "Cafe",
  },
  {
    id: 3,
    calendar_id: "cal-2",
    title: "Planning",
    start: "2026-05-20 14:00:00",
    end: "2026-05-20 15:00:00",
    description: "Budget for H2",
  },
];

async function withMockedCalendar(fn) {
  const originalFetch = globalThis.fetch;
  const eventRequests = [];
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.endsWith("/1/calendar/pim/calendar")) {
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
    if (href.includes("/1/calendar/pim/event?")) {
      const params = new URL(href).searchParams;
      eventRequests.push({ calendar: params.get("calendar_id"), from: params.get("from"), to: params.get("to") });
      const inWindow = EVENTS.filter(
        (event) =>
          event.calendar_id === params.get("calendar_id") &&
          event.start >= params.get("from") &&
          event.start < params.get("to"),
      );
      return jsonResponse({ result: "success", data: inWindow });
    }
    throw new Error(`Unexpected URL ${href}`);
  };
  try {
    return await fn(new CalendarService(makeConfig()), eventRequests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("searchEvents matches title, description and location across calendars and windows", async () => {
  await withMockedCalendar(async (calendar, requests) => {
    const budget = await calendar.searchEvents({ query: "budget", from: "2026-01-01", to: "2026-07-01" });
    assert.deepEqual(
      budget.events.map((event) => event.id),
      [1, 3],
    );
    assert.equal(budget.scannedCount, 3);
    assert.equal(budget.truncated, false);
    // 181 days = three 60-day windows plus one day, for each of two calendars
    assert.equal(requests.length, 8);
    // The API answers 422 for a range over 3 calendar months. 60 days is below the shortest such span.
    for (const request of requests) {
      const span =
        (Date.parse(request.to.replace(" ", "T") + "Z") - Date.parse(request.from.replace(" ", "T") + "Z")) /
        86_400_000;
      assert.ok(span <= 60, `window of ${span} days`);
    }

    const place = await calendar.searchEvents({ query: "cafe", from: "2026-01-01", to: "2026-07-01" });
    assert.deepEqual(
      place.events.map((event) => event.id),
      [2],
    );
  });
});

test("searchEvents needs every word to match and ignores case", async () => {
  await withMockedCalendar(async (calendar) => {
    const both = await calendar.searchEvents({ query: "BUDGET room", from: "2026-01-01", to: "2026-07-01" });
    assert.deepEqual(
      both.events.map((event) => event.id),
      [1],
    );
    const none = await calendar.searchEvents({ query: "budget cafe", from: "2026-01-01", to: "2026-07-01" });
    assert.deepEqual(none.events, []);
  });
});

test("searchEvents can be limited to one calendar and caps the result count", async () => {
  await withMockedCalendar(async (calendar, requests) => {
    const result = await calendar.searchEvents({
      query: "e",
      from: "2026-01-01",
      to: "2026-07-01",
      calendarId: "cal-1",
      limit: 1,
    });
    assert.equal(result.events.length, 1);
    assert.equal(result.truncated, true);
    assert.ok(requests.every((request) => request.calendar === "cal-1"));
  });
});

test("searchEvents rejects empty queries, reversed windows and windows over two years", async () => {
  await withMockedCalendar(async (calendar, requests) => {
    await assert.rejects(() => calendar.searchEvents({ query: "  " }), /must not be empty/);
    await assert.rejects(
      () => calendar.searchEvents({ query: "x", from: "2026-07-01", to: "2026-01-01" }),
      /after from/,
    );
    await assert.rejects(
      () => calendar.searchEvents({ query: "x", from: "2020-01-01", to: "2026-01-01" }),
      /limited to 730 days/,
    );
    await assert.rejects(() => calendar.searchEvents({ query: "x", from: "soon", to: "later" }), /ISO 8601/);
    assert.equal(requests.length, 0);
  });
});

test("calendar_search_events is a read-only tool and stays available in read-only mode", async () => {
  const registered = new Map();
  const base = {
    registerTool(name, config, callback) {
      registered.set(name, { config, callback });
      return { name, enable() {}, disable() {}, remove() {}, update() {} };
    },
  };
  const filtered = createToolFilteredServer(
    base,
    createToolFilter({ services: "", tools: "", disabledTools: "", readOnly: true }),
  );
  await withMockedCalendar(async (calendar) => {
    registerCalendarTools(filtered, calendar);
    const tool = registered.get("calendar_search_events");
    assert.ok(tool);
    assert.equal(tool.config.annotations.readOnlyHint, true);
    const result = await tool.callback({ query: "budget", from: "2026-01-01", to: "2026-07-01" });
    assert.equal(result.structuredContent.events.length, 2);
    assert.ok(result._meta["infomaniak/untrustedContent"]);
  });
});
