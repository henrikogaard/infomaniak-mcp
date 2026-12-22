import test from "node:test";
import assert from "node:assert/strict";

import { MailApiService } from "../dist/services/mail-api.js";

function jsonResponse(body) {
  return { ok: true, status: 200, statusText: "OK", headers: new Headers(), async json() { return body; }, async text() { return JSON.stringify(body); } };
}

/** A Mail API that stores a draft as UID 5 and, like the real one, as UID 6 once it is saved again. */
function fakeApi({ contentDisposition } = {}) {
  const uploads = [];
  const saves = [];
  const fetchImpl = async (url, options = {}) => {
    const method = options.method ?? "GET";
    if (url.endsWith("/mailbox?with=aliases,permissions,accountId,count_users")) {
      return jsonResponse({ result: "success", data: [{ uuid: "mailbox-1", email: "me@example.com", mailbox: "me", is_primary: true, hosting_id: 1 }] });
    }
    if (url.endsWith("/mail/mailbox-1/folder?with=ik-static")) {
      return jsonResponse({ result: "success", data: [{ id: "inbox-id", name: "INBOX", role: "INBOX" }] });
    }
    if (url.endsWith("/mail/mailbox-1/draft") && method === "POST") {
      return jsonResponse({ result: "success", data: { uuid: "draft-1", uid: "5@drafts-id" } });
    }
    if (url.endsWith("/mail/mailbox-1/draft/attachment") && method === "POST") {
      // A real fetch refuses header values outside Latin-1; new Headers() does the same.
      uploads.push(new Headers(options.headers).get("x-ws-attachment-filename"));
      return jsonResponse({ result: "success", data: { uuid: "attachment-1" } });
    }
    if (url.endsWith("/mail/mailbox-1/draft/draft-1") && method === "PUT") {
      saves.push(JSON.parse(options.body));
      return jsonResponse({ result: "success", data: { uid: "6@drafts-id" } });
    }
    if (url.includes("/message/7/attachment/")) {
      return {
        ok: true, status: 200, statusText: "OK",
        headers: { get: (name) => ({ "content-disposition": contentDisposition, "content-type": "text/plain" })[name.toLowerCase()] ?? null },
        async arrayBuffer() { return new TextEncoder().encode("a").buffer; },
      };
    }
    if (url.includes("/message/7")) {
      return jsonResponse({ result: "success", data: { uid: 7, subject: "File", attachments: [{ id: "a1", filename: "listed.txt", content_type: "text/plain", size: 1 }] } });
    }
    throw new Error(`Unexpected URL ${method} ${url}`);
  };
  return { uploads, saves, mail: new MailApiService({ token: "t", fetch: fetchImpl }) };
}

const draft = { to: ["ada@example.com"], subject: "File", text: "x" };
const file = (filename) => ({ filename, base64Content: "YQ==", contentType: "text/plain" });

test("a draft saved with an attachment reports the UID it has after the attachment is added", async () => {
  const { mail, saves } = fakeApi();
  assert.equal((await mail.saveDraft({ ...draft, attachments: [file("a.txt")] })).uid, "6@drafts-id");
  assert.equal(saves.length, 1);
});

test("a draft without attachments is saved once and keeps its UID", async () => {
  const { mail, saves } = fakeApi();
  assert.equal((await mail.saveDraft(draft)).uid, "5@drafts-id");
  assert.equal(saves.length, 0);
});

test("attachment names with accents, other alphabets or a percent sign are uploaded percent-encoded", async () => {
  const { mail, uploads } = fakeApi();
  for (const name of ["résumé.txt", "日本語.txt", "100%41.txt"]) {
    await mail.saveDraft({ ...draft, attachments: [file(name)] });
    assert.equal(uploads.at(-1), encodeURIComponent(name));
  }
});

test("a plain ASCII attachment name is uploaded unchanged", async () => {
  const { mail, uploads } = fakeApi();
  await mail.saveDraft({ ...draft, attachments: [file("report (final) 2026.pdf")] });
  assert.deepEqual(uploads, ["report (final) 2026.pdf"]);
});

test("a downloaded attachment's name is read as UTF-8", async () => {
  const asReceived = Buffer.from("résumé 日本.txt", "utf8").toString("latin1");
  const { mail } = fakeApi({ contentDisposition: `attachment; filename="${asReceived}"` });
  assert.equal((await mail.downloadAttachment("INBOX", 7, 0)).filename, "résumé 日本.txt");
});

test("a downloaded name that is not UTF-8, or is plain ASCII, stays as it came", async () => {
  for (const name of ["caf\u00e9.txt", "100%41 plain.txt"]) {
    const { mail } = fakeApi({ contentDisposition: `attachment; filename="${name}"` });
    assert.equal((await mail.downloadAttachment("INBOX", 7, 0)).filename, name);
  }
});
