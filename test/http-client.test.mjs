import test from "node:test";
import assert from "node:assert/strict";

import { readHttpBodyWithLimit, ThrottledHttpClient } from "../dist/services/http-client.js";

function response(status, body = {}, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 429 ? "Too Many Requests" : "OK",
    headers: {
      get(name) {
        return headers[name.toLowerCase()] ?? null;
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

test("ThrottledHttpClient retries transient 429 responses with bounded concurrency", async () => {
  const calls = [];
  let active = 0;
  let maxActive = 0;

  const client = new ThrottledHttpClient({
    fetch: async (url) => {
      calls.push(String(url));
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (calls.length === 1) {
        return response(429, { error: "rate limited" }, { "retry-after": "0" });
      }
      return response(200, { ok: true });
    },
    maxConcurrent: 1,
    retries: 1,
    retryBaseDelayMs: 0,
    timeoutMs: 1000,
  });

  const [first, second] = await Promise.all([
    client.fetch("https://api.example.test/one"),
    client.fetch("https://api.example.test/two"),
  ]);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(calls.length, 3);
  assert.equal(maxActive, 1);
});

test("ThrottledHttpClient does not retry non-idempotent methods by default", async () => {
  const calls = [];
  const client = new ThrottledHttpClient({
    fetch: async () => {
      calls.push("POST");
      return response(500, { error: "upstream" });
    },
    retries: 2,
    retryBaseDelayMs: 0,
    timeoutMs: 1000,
  });

  const result = await client.fetch("https://api.example.test/send", { method: "POST", body: "{}" });
  assert.equal(result.status, 500);
  assert.equal(calls.length, 1);
});

test("ThrottledHttpClient retries POST only when retryNonIdempotent is set", async () => {
  const calls = [];
  const client = new ThrottledHttpClient({
    fetch: async () => {
      calls.push("POST");
      if (calls.length === 1) {
        return response(503, { error: "unavailable" });
      }
      return response(200, { ok: true });
    },
    retries: 1,
    retryBaseDelayMs: 0,
    timeoutMs: 1000,
  });

  const result = await client.fetch("https://api.example.test/send", {
    method: "POST",
    body: "{}",
    retryNonIdempotent: true,
  });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 2);
});

test("readHttpBodyWithLimit enforces the size cap while streaming", async () => {
  const chunk = new Uint8Array(8).fill(1);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(chunk);
      controller.enqueue(chunk);
      controller.close();
    },
  });

  await assert.rejects(
    () => readHttpBodyWithLimit({
      ok: true,
      status: 200,
      statusText: "OK",
      body,
      async json() { return {}; },
      async text() { return ""; },
    }, { maxBytes: 10 }),
    /exceeded maximum size/
  );
});

test("readHttpBodyWithLimit times out a stalled body read", async () => {
  const body = new ReadableStream({
    start() {
      // Never enqueue or close: the reader waits until the timeout aborts.
    },
  });

  await assert.rejects(
    () => readHttpBodyWithLimit({
      ok: true,
      status: 200,
      statusText: "OK",
      body,
      async json() { return {}; },
      async text() { return ""; },
    }, { maxBytes: 1024, timeoutMs: 20 }),
    /timed out/
  );
});
