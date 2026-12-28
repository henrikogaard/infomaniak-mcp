import test from "node:test";
import assert from "node:assert/strict";

import { MailApiService } from "../dist/services/mail-api.js";
import { HybridMailService } from "../dist/services/mail-hybrid.js";

function answer(status, body) {
  return {
    ok: status < 400,
    status,
    statusText: `Status ${status}`,
    headers: { get: (name) => (name.toLowerCase() === "retry-after" ? "0" : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const SENT = () => answer(200, { result: "success", data: { msg_id: "<sent@example.com>" } });
const mail = { to: ["ada@example.com"], subject: "Hello", text: "Hi" };

/** A Mail API whose send requests get these answers in turn, with an SMTP stand-in that counts what it sends. */
function setup(...sendAnswers) {
  const counts = { sends: 0, smtp: 0 };
  const fetchImpl = async (url, options = {}) => {
    if (url.includes("/mailbox?with=")) {
      return answer(200, { result: "success", data: [{ uuid: "mailbox-1", email: "me@example.com", mailbox: "me" }] });
    }
    if (options.method === "POST") return answer(200, { result: "success", data: { uuid: "draft-1", uid: 321 } });
    if (options.method === "PUT" && JSON.parse(options.body).action === "send") {
      const next = sendAnswers[Math.min(counts.sends, sendAnswers.length - 1)];
      counts.sends += 1;
      return next();
    }
    throw new Error(`Unexpected request ${options.method} ${url}`);
  };
  const api = new MailApiService({ token: "secret-token", fetch: fetchImpl });
  const legacy = {
    async sendMessage() {
      counts.smtp += 1;
      return { messageId: "smtp" };
    },
  };
  return { hybrid: new HybridMailService({ api, legacy }), counts };
}

const unclear = {
  "a 500": () => answer(500, {}),
  "a 504": () => answer(504, {}),
  "a 408": () => answer(408, {}),
  "a lost connection": () => {
    throw new TypeError("fetch failed");
  },
  "an unreadable answer": () => ({
    ...SENT(),
    json: async () => {
      throw new SyntaxError("Unexpected end of JSON input");
    },
  }),
};

for (const [name, sendAnswer] of Object.entries(unclear)) {
  test(`a send that gets ${name} goes out once: no retry and no SMTP copy`, async () => {
    const { hybrid, counts } = setup(sendAnswer, SENT);
    await assert.rejects(() => hybrid.sendMessage(mail), /may or may not have been sent.*Check the Sent folder/s);
    assert.deepEqual(counts, { sends: 1, smtp: 0 });
  });
}

test("a rate-limited send was not sent, so SMTP takes over", async () => {
  const { hybrid, counts } = setup(() => answer(429, {}), SENT);
  assert.deepEqual(await hybrid.sendMessage(mail), { messageId: "smtp" });
  assert.deepEqual(counts, { sends: 1, smtp: 1 });
});

test("a send the Mail API refused (4xx) was not sent, so SMTP still takes over", async () => {
  const { hybrid, counts } = setup(() => answer(422, { result: "error" }));
  assert.deepEqual(await hybrid.sendMessage(mail), { messageId: "smtp" });
  assert.deepEqual(counts, { sends: 1, smtp: 1 });
});
