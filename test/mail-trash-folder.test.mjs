import test from "node:test";
import assert from "node:assert/strict";

import { MailApiService } from "../dist/services/mail-api.js";

/** Deletes message 7 from the Inbox and returns the ID of the folder it was moved to. */
async function trashUsedFor(folders) {
  let movedTo;
  const json = (data) => ({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({ result: "success", data }),
    text: async () => "",
  });
  const mail = new MailApiService({
    token: "secret-token",
    fetch: async (url, options = {}) => {
      if (url.includes("/mailbox?with=")) return json([{ uuid: "mailbox-1", email: "me@example.com", mailbox: "me" }]);
      if (url.includes("/folder?with=")) return json([{ id: "inbox-id", name: "INBOX", role: "INBOX" }, ...folders]);
      if (options.method === "POST") {
        movedTo = JSON.parse(options.body).to;
        return json({});
      }
      throw new Error(`Unexpected request ${url}`);
    },
  });
  await mail.deleteMessage("INBOX", 7);
  return movedTo;
}

test("a deleted message goes to the folder with the Trash role, not to a look-alike listed before it", async () => {
  const folders = [
    { id: "service-id", name: "Trash service", role: null },
    { id: "clients-id", name: "Clients", role: null, children: [{ id: "sub-id", name: "Trash", role: null }] },
    { id: "real-id", name: "Corbeille", role: "TRASH" },
  ];
  assert.equal(await trashUsedFor(folders), "real-id");
});

test("without a Trash role the top-level folder named exactly Trash is used", async () => {
  const folders = [
    { id: "not-id", name: "Not trash", role: null },
    { id: "clients-id", name: "Clients", role: null, children: [{ id: "sub-id", name: "Trash", role: null }] },
    { id: "real-id", name: "Trash", role: null },
  ];
  assert.equal(await trashUsedFor(folders), "real-id");
});

test("nothing is moved when only look-alikes exist", async () => {
  await assert.rejects(() => trashUsedFor([{ id: "service-id", name: "Trash service", role: null }]), /Trash folder/);
});
