import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { CalendarService } from "../dist/services/calendar.js";
import { registerCalendarTools } from "../dist/tools/calendar.js";

const self = { address: "me@example.test", organizer: true, state: "ACCEPTED", user_id: 4 };
const guest = { address: "guest@example.test", organizer: false, state: "ACCEPTED", optional: true, contactId: 7 };
const change = "CHANGE CALENDAR GUESTS 42 FROM guest@example.test TO guest@example.test,new@example.test";
const cancel = "SEND CALENDAR CANCELLATION 42 TO guest@example.test";
const add = { attendees: ["guest@example.test", "new@example.test"], confirmation: change };
const deletion = { confirmation: "DELETE EVENT 42", notify_attendees: true, notification_confirmation: cancel };

function fixture(t, { strict = true, contacts, put, remove } = {}) {
  const event = {
    id: 42, calendar_id: "cal+2", title: "Planning", start: "2026-12-30 09:00:00", end: "2026-12-30 10:00:00",
    attendees: [self, guest], bookable_resource_id: "room-1",
  };
  const calls = [];
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const { pathname, search } = new URL(url);
    const method = options.method ?? "GET";
    calls.push(`${method} ${pathname}${search}`);
    if (pathname === "/2/profile") {
      return Response.json({ data: { email: "ME@example.test", preferences: { timezone: { name: "UTC" } } } });
    }
    if (pathname === "/1/calendar/pim/contact/all") {
      assert.equal(search, "?with=emails");
      return contacts?.() ?? Response.json({ data: [{ id: "c:44", name: "New", emails: ["NEW@example.test"] }] });
    }
    assert.equal(pathname, "/1/calendar/pim/event/42");
    if (method === "GET") return Response.json({ data: event });
    const body = options.body && JSON.parse(options.body);
    writes.push({ method, body, search, headers: options.headers });
    if (method === "DELETE") return remove?.() ?? new Response(null, { status: 204 });
    assert.equal(method, "PUT");
    if (put) return put(event, body);
    event.attendees = body.attendees;
    return Response.json({ data: { id: 42 } });
  });
  const tools = new Map();
  registerCalendarTools({
    registerTool(name, config, callback) {
      tools.set(name, (args) => callback(z.object(config.inputSchema).parse({ event_id: 42, ...args })));
    },
  }, new CalendarService({ infomaniakToken: "fixture" }), { strictExternalSend: strict });
  return { event, calls, writes, update: tools.get("calendar_update_event"), destroy: tools.get("calendar_delete_event") };
}

test("guest replacement binds confirmation to both lists and the email choice before reading contacts", async (t) => {
  const { update, event, calls, writes } = fixture(t);
  for (const args of [
    { ...add, confirmation: "UPDATE CALENDAR EVENT 42 WITH guest@example.test" },
    { ...add, notify_attendees: true },
    { ...add, attendees: ["different@example.test"] },
    { ...add, confirmation: change.replace("42", "43") },
  ]) {
    const refused = await update(args);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /Confirmation must exactly equal/);
  }
  event.attendees.push({ address: "late@example.test" });
  assert.equal((await update(add)).isError, true);
  assert.equal(writes.length, 0);
  assert.ok(calls.every((call) => !call.includes("/contact/")));
});

test("an organizer can add a saved guest without resetting replies, optional flags or room bookings", async (t) => {
  const { update, event, calls, writes } = fixture(t);
  event.attendees.splice(1, 0, { address: "ME@example.test", organizer: false });
  const result = await update({
    attendees: ["me@example.test", "GUEST@example.test", " new@example.test ", "NEW@example.test"],
    notify_attendees: true, confirmation: change.replace("CHANGE", "CHANGE AND NOTIFY"),
  });
  assert.equal(result.isError, undefined);
  const { body } = writes[0];
  assert.equal(body.notifyAttendees, true);
  assert.equal(body.imip_request, false);
  assert.equal(body.calendar_id, event.calendar_id);
  assert.equal(body.bookable_resource_id, "room-1");
  assert.deepEqual(body.attendees, [self, guest, {
    address: "new@example.test", name: "New", className: "Attendee", contactId: "c:44", organizer: false, state: "NEEDS-ACTION",
  }]);
  assert.deepEqual(result.structuredContent.attendees, body.attendees);
  assert.deepEqual(calls, [
    "GET /2/profile", "GET /1/calendar/pim/event/42", "GET /1/calendar/pim/contact/all?with=emails",
    "PUT /1/calendar/pim/event/42", "GET /1/calendar/pim/event/42",
  ]);
});

test("adding the first guest includes the organizer, matches numeric contact IDs and defaults to no email", async (t) => {
  const { event, update, writes } = fixture(t, {
    contacts: () => Response.json({ data: [{ id: 9, emails: ["guest@example.test"] }] }),
  });
  event.attendees = [];
  const result = await update({
    attendees: ["guest@example.test"],
    confirmation: "CHANGE CALENDAR GUESTS 42 FROM none TO guest@example.test",
  });
  assert.equal(result.isError, undefined);
  assert.equal(writes[0].body.notifyAttendees, false);
  assert.equal(writes[0].body.attendees[0].organizer, true);
  assert.equal(writes[0].body.attendees[1].contactId, 9);
});

test("conflicting responses for a duplicate guest are never collapsed into one record", async (t) => {
  const { event, update, writes } = fixture(t);
  event.attendees.push({ ...guest, state: "DECLINED" });
  const result = await update(add);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Multiple guest records/);
  assert.equal(writes.length, 0);
});

test("clearing all guests still requires review with strict sends off and keeps the organizer", async (t) => {
  const { update, writes, calls } = fixture(t, { strict: false });
  const expected = "CHANGE CALENDAR GUESTS 42 FROM guest@example.test TO none";
  assert.ok((await update({ attendees: [] })).content[0].text.endsWith(expected));
  assert.equal(writes.length, 0);
  const result = await update({ attendees: [], confirmation: expected });
  assert.deepEqual(result.structuredContent.attendees, [self]);
  assert.equal(writes[0].body.notifyAttendees, false);
  assert.ok(calls.every((call) => !call.includes("/contact/")));
});

test("unknown, conflicting and inaccessible contacts cannot cause a partial guest update", async (t) => {
  const contact = { id: 12, emails: ["new@example.test"] };
  const responses = [
    Response.json({ data: [] }),
    Response.json({ data: [contact, { ...contact, id: 13 }] }),
    Response.json({ message: "private details" }, { status: 403 }),
  ];
  const { update, writes } = fixture(t, { contacts: () => responses.shift() });
  for (const reason of [/contacts/, /ambiguous/, /HTTP 403/]) {
    const result = await update(add);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
    assert.doesNotMatch(JSON.stringify(result), /private details/);
  }
  assert.equal(writes.length, 0);
});

test("a successful PUT that silently ignores guest changes is reported without a retry", async (t) => {
  const { update, writes } = fixture(t, { put: () => Response.json({ data: { id: 42 } }) });
  const result = await update(add);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /submitted.*could not be verified/);
  assert.equal(writes.length, 1);
});

test("guest edits and cancellation emails stop when ownership cannot be verified", async (t) => {
  const { update, destroy, writes, event } = fixture(t);
  event.attendees = [{ ...self, address: "other@example.test" }, guest];
  assert.match((await update(add)).content[0].text, /organizer/);
  assert.match((await destroy(deletion)).content[0].text, /organizer/);
  event.attendees = [self, guest];
  delete event.calendar_id;
  assert.equal((await destroy(deletion)).isError, true);
  assert.equal(writes.length, 0);
});

test("plain deletion retains its exact phrase and sends no notification body or extra reads", async (t) => {
  const { destroy, calls, writes } = fixture(t);
  const result = await destroy({ confirmation: "DELETE EVENT 42" });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, ["DELETE /1/calendar/pim/event/42"]);
  assert.equal(writes[0].body, undefined);
});

test("cancellation emails require the delete phrase and current recipients and use the event's own calendar", async (t) => {
  const { destroy, event, calls, writes } = fixture(t);
  assert.equal((await destroy({ ...deletion, confirmation: cancel })).isError, true);
  assert.deepEqual(calls, []);
  assert.ok((await destroy({ ...deletion, notification_confirmation: undefined })).content[0].text.endsWith(cancel));
  event.attendees.push({ address: "late@example.test" });
  assert.equal((await destroy(deletion)).isError, true);
  assert.equal(writes.length, 0);
  const result = await destroy({ ...deletion, notification_confirmation: cancel + ",late@example.test" });
  assert.equal(result.isError, undefined);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].search, "?calendar_id=cal%2B2");
  assert.equal(writes[0].headers["Content-Type"], "application/json");
  assert.deepEqual(writes[0].body, { notifyAttendees: true, imip_request: true });
});

test("a failed cancellation is never retried and keeps the provider response private", async (t) => {
  const { destroy, writes } = fixture(t, { remove: () => Response.json({ message: "private details" }, { status: 503 }) });
  const result = await destroy(deletion);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 503/);
  assert.doesNotMatch(JSON.stringify(result), /private details/);
  assert.equal(writes.length, 1);
});
