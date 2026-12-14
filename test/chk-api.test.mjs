import test from "node:test";
import assert from "node:assert/strict";

import { ChkService } from "../dist/services/chk.js";

function makeConfig() {
  return {
    infomaniakToken: "chk-token",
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
    cardDavUrl: "https://sync.example.test",
    calDavUrl: "https://sync.example.test",
    enableExperimentalSwissTransfer: false,
  };
}

function jsonResponse(body, ok = true, status = 200) {
  return {
    ok,
    status,
    statusText: ok ? "OK" : "Error",
    headers: {
      get(name) {
        return name.toLowerCase() === "content-type" ? "application/json" : "";
      },
    },
    async json() {
      return body;
    },
    async text() {
      return typeof body === "string" ? body : JSON.stringify(body);
    },
  };
}

test("ChkService expires a short URL only when DELETE is missing", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? "GET" });
    if (options.method === "DELETE") {
      return jsonResponse({ error: "not found" }, false, 404);
    }
    return jsonResponse({ result: "success", data: {} });
  };

  try {
    const chk = new ChkService(makeConfig());
    await chk.deleteShortUrl("abc123");
    assert.equal(calls[0].method, "DELETE");
    assert.equal(calls[1].method, "PUT");
    assert.match(calls[1].url, /\/1\/url-shortener\/abc123$/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ChkService does not fall back to expire on unrelated DELETE failures", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? "GET" });
    return jsonResponse({ error: "unauthorized" }, false, 401);
  };

  try {
    const chk = new ChkService(makeConfig());
    await assert.rejects(() => chk.deleteShortUrl("abc123"), /401/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "DELETE");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
