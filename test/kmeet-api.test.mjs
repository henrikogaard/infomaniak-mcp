import test from "node:test";
import assert from "node:assert/strict";

import { KMeetService } from "../dist/services/kmeet.js";

function makeConfig() {
  return {
    infomaniakToken: "meet-token",
    mailToken: "",
    kdriveId: "",
    aiProductId: "",
    mailUser: "",
    mailPassword: "",
    imapHost: "mail.infomaniak.com",
    imapPort: 993,
    smtpHost: "mail.infomaniak.com",
    smtpPort: 587,
    davUser: "",
    davPassword: "",
    cardDavUrl: "https://sync.infomaniak.com",
    calDavUrl: "https://sync.infomaniak.com",
    enableExperimentalSwissTransfer: false,
  };
}

function jsonResponse(body, ok = true, status = 200) {
  return {
    ok,
    status,
    headers: {
      get(name) {
        return name.toLowerCase() === "content-type" ? "application/json" : "";
      },
    },
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

test("KMeetService fetches room settings from the documented endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return jsonResponse({
      result: "success",
      data: {
        lobby_enabled: true,
        password_enabled: true,
      },
    });
  };

  try {
    const kmeet = new KMeetService(makeConfig());
    const settings = await kmeet.getRoomSettings("room-123");

    assert.deepEqual(settings, {
      lobby_enabled: true,
      password_enabled: true,
    });
    assert.equal(calls[0].url, "https://api.infomaniak.com/1/kmeet/rooms/room-123/settings");
    assert.equal(calls[0].options.headers.Authorization, "Bearer meet-token");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function roomFetch(calls, profile) {
  return async (url, options = {}) => {
    calls.push({ url, options });
    if (String(url).endsWith("/2/profile")) {
      if (profile instanceof Error) return jsonResponse({ result: "error", error: { code: "x" } }, false, 500);
      return jsonResponse({ result: "success", data: profile });
    }
    return jsonResponse({ result: "success", data: { id: "r1", code: "abc123", name: "Room" } });
  };
}
const roomParams = { calendarId: 7, title: "Plan", startingAt: "2026-12-21 10:00:00", endingAt: "2026-12-21 10:30:00" };
const sentBody = (calls) => JSON.parse(calls.find((c) => String(c.url).endsWith("/1/kmeet/rooms")).options.body);

test("createScheduledRoom defaults to the account's timezone, not Europe/Zurich, and reads the profile once", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = roomFetch(calls, { preferences: { timezone: { name: "America/Los_Angeles" } } });
  try {
    const kmeet = new KMeetService(makeConfig());
    await kmeet.createScheduledRoom(roomParams);
    await kmeet.createScheduledRoom(roomParams);
    assert.equal(sentBody(calls).timezone, "America/Los_Angeles");
    assert.equal(calls.filter((c) => String(c.url).endsWith("/2/profile")).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("createScheduledRoom uses a timezone given by the caller without reading the profile", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = roomFetch(calls, { preferences: { timezone: { name: "America/Los_Angeles" } } });
  try {
    await new KMeetService(makeConfig()).createScheduledRoom({ ...roomParams, timezone: "Asia/Tokyo" });
    assert.equal(sentBody(calls).timezone, "Asia/Tokyo");
    assert.equal(calls.filter((c) => String(c.url).endsWith("/2/profile")).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("createScheduledRoom refuses instead of guessing when the account timezone cannot be read", async () => {
  const originalFetch = globalThis.fetch;
  for (const profile of [{ preferences: {} }, { preferences: { timezone: { name: "  " } } }, new Error("down")]) {
    const calls = [];
    globalThis.fetch = roomFetch(calls, profile);
    try {
      await assert.rejects(
        new KMeetService(makeConfig()).createScheduledRoom(roomParams),
        /timezone.*no room was scheduled|no room was scheduled.*timezone/s,
      );
      assert.equal(calls.filter((c) => String(c.url).endsWith("/1/kmeet/rooms")).length, 0, "no room request was made");
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});
