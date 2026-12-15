import test from "node:test";
import assert from "node:assert/strict";

import { ChkService } from "../dist/services/chk.js";
import { registerChkTools } from "../dist/tools/chk.js";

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

async function withFetch(fake, run) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("ChkService.createShortUrl reads the bare 201 answer seen live and sends no alias", async () => {
  const calls = [];
  const created = await withFetch(
    async (url, options = {}) => {
      calls.push({ url: String(url), options });
      return jsonResponse(
        { code: "uJKzoFn", url: "https://www.infomaniak.com", created_at: 1796679302, expiration_date: 1796682900 },
        true,
        201,
      );
    },
    () => new ChkService(makeConfig()).createShortUrl({ url: "https://www.infomaniak.com", expiresAt: "1796682900" }),
  );
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    url: "https://www.infomaniak.com",
    expiration_date: 1796682900,
  });
  assert.equal(created.short_url, "https://chk.me/uJKzoFn");
});

test("ChkService.createShortUrl still reads the documented { result, data } answer", async () => {
  const created = await withFetch(
    async () =>
      jsonResponse({ result: "success", data: { code: "abc123", url: "https://a.example", created_at: 1796679302 } }),
    () => new ChkService(makeConfig()).createShortUrl({ url: "https://a.example" }),
  );
  assert.equal(created.id, "abc123");
  assert.equal(created.short_url, "https://chk.me/abc123");
});

test("ChkService.createShortUrl explains the 404 method_not_found of an account where Chk was never opened", async () => {
  await withFetch(
    async () =>
      jsonResponse({ result: "error", error: { code: "method_not_found", description: "Method not found" } }, false, 404),
    () =>
      assert.rejects(
        new ChkService(makeConfig()).createShortUrl({ url: "https://www.infomaniak.com" }),
        /until Chk has been opened once in the web app/,
      ),
  );
});

test("chk_create_short_url refuses a custom name instead of letting Infomaniak ignore it", async () => {
  const tools = new Map();
  const created = [];
  registerChkTools(
    { registerTool: (name, config, callback) => tools.set(name, { config, callback }) },
    {
      async createShortUrl(params) {
        created.push(params);
        return { id: "x", short_url: "https://chk.me/x", long_url: params.url };
      },
      async listShortUrls() {},
      async deleteShortUrl() {},
    },
  );
  const refused = await tools.get("chk_create_short_url").callback({ url: "https://a.example", custom_alias: "mine" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /custom name/);
  assert.equal(created.length, 0);
  const ok = await tools.get("chk_create_short_url").callback({ url: "https://a.example" });
  assert.notEqual(ok.isError, true);
  assert.deepEqual(created, [{ url: "https://a.example", expiresAt: undefined }]);
});
