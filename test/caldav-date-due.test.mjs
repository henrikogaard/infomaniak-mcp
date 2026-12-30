import test from "node:test";
import assert from "node:assert/strict";

import { parseTasksFromICalendar } from "../dist/services/caldav-tasks.js";

function task(dueLine) {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//infomaniak-mcp//tests//EN",
    "BEGIN:VTODO",
    "UID:task-due",
    "SUMMARY:Due date check",
    "STATUS:NEEDS-ACTION",
    dueLine,
    "END:VTODO",
    "END:VCALENDAR",
  ].join("\r\n");
}

const source = {
  url: "https://sync.example.test/caldav/task-due.ics",
  etag: '"abc"',
  calendarUrl: "https://sync.example.test/caldav/personal/",
  calendarName: "Personal",
};

test("a due date without a time is read back as the same calendar day, whatever the computer's timezone", () => {
  const [parsed] = parseTasksFromICalendar(task("DUE;VALUE=DATE:20261220"), source);
  assert.equal(parsed.due, "2026-12-20");
});

test("a due date with a time is still read back as a moment in UTC", () => {
  const [parsed] = parseTasksFromICalendar(task("DUE:20261220T090000Z"), source);
  assert.equal(parsed.due, "2026-12-20T09:00:00.000Z");
});

test("a task with no due date has none", () => {
  const [parsed] = parseTasksFromICalendar(task("PRIORITY:5"), source);
  assert.equal(parsed.due, undefined);
});
