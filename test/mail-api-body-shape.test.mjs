import test from "node:test";
import assert from "node:assert/strict";

import { MailApiService } from "../dist/services/mail-api.js";

// The Mail API can return body = { value, type, subBody } with no html field.
// The string body + html field shape is covered in mail-api.test.mjs.
function jsonResponse(body) {
  return { ok: true, status: 200, statusText: "OK", async json() { return body; }, async text() { return JSON.stringify(body); } };
}

function liveShapedApi({ bodyType = "text/html", value = '<html><body><div style="x">Hello <b>Ada</b> &amp; Grace</div></body></html>' } = {}) {
  const fetchImpl = async (url, options = {}) => {
    if (url.endsWith("/mailbox?with=aliases,permissions,accountId,count_users")) {
      return jsonResponse({ result: "success", data: [{ uuid: "mailbox-1", email: "me@example.com", mailbox: "me", is_primary: true, hosting_id: 1 }] });
    }
    if (url.endsWith("/mail/mailbox-1/folder?with=ik-static")) {
      return jsonResponse({ result: "success", data: [{ id: "inbox-id", name: "INBOX", role: "INBOX" }] });
    }
    if (url.includes("/mail/mailbox-1/folder/inbox-id/message/5")) {
      return jsonResponse({
        result: "success",
        data: {
          uid: 5,
          subject: "Live shape",
          from: [{ name: "Ada", email: "ada@example.com" }],
          to: [{ name: "Ada", email: "ada@example.com" }],
          cc: [],
          bcc: [],
          body: { value, type: bodyType, subBody: null },
          attachments: [],
          headers: "Subject: Live shape\r\n",
        },
      });
    }
    throw new Error(`Unexpected URL ${options.method ?? "GET"} ${url}`);
  };
  return { mail: new MailApiService({ token: "t", fetch: fetchImpl }) };
}

test("readMessage returns both text and html from an HTML object body", async () => {
  const { mail } = liveShapedApi();
  const message = await mail.readMessage("INBOX", 5);
  assert.equal(message.text, "Hello Ada & Grace");
  assert.match(message.html, /<b>Ada<\/b>/);
});

test("readMessage returns text from a plain-text object body and no html", async () => {
  const { mail } = liveShapedApi({ bodyType: "text/plain", value: "Just text" });
  const message = await mail.readMessage("INBOX", 5, undefined, { bodyFormat: "text" });
  assert.equal(message.text, "Just text");
  assert.equal(message.html, "");
});
