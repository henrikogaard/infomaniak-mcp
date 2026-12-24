import test from "node:test";
import assert from "node:assert/strict";

import { MailService } from "../dist/services/mail.js";

const config = {
  imapHost: "imap.example.test",
  imapPort: 993,
  smtpHost: "smtp.example.test",
  smtpPort: 587,
  mailUser: "user@example.test",
  mailPassword: "not-a-real-password",
};

function fakeClient(folders, { moveResult = { uidMap: new Map([[7, 70]]) } } = {}) {
  const calls = [];
  return {
    calls,
    async connect() {},
    async logout() {},
    async list() {
      return folders;
    },
    async mailboxOpen(path) {
      calls.push(["open", path]);
    },
    async messageMove(range, destination, options) {
      calls.push(["move", range, destination, options]);
      return moveResult;
    },
    async messageDelete() {
      calls.push(["PURGE"]);
      return true;
    },
  };
}

function serviceWith(client) {
  const service = new MailService(config);
  service.createImapClient = () => client;
  return service;
}

const standardFolders = [
  { path: "INBOX", name: "INBOX", specialUse: "\\Inbox" },
  { path: "Corbeille", name: "Corbeille", specialUse: "\\Trash" },
];

test("IMAP mail delete moves the message to the Trash folder and never purges", async () => {
  const client = fakeClient(standardFolders);
  await serviceWith(client).deleteMessage("INBOX", 7);
  assert.deepEqual(client.calls, [
    ["open", "INBOX"],
    ["move", "7", "Corbeille", { uid: true }],
  ]);
});

test("IMAP mail delete finds a Trash folder by name when the server gives no special use", async () => {
  const client = fakeClient([
    { path: "INBOX", name: "INBOX" },
    { path: "Trash", name: "Trash" },
  ]);
  await serviceWith(client).deleteMessage("INBOX", 7);
  assert.deepEqual(client.calls.at(-1), ["move", "7", "Trash", { uid: true }]);
});

test("IMAP mail delete prefers the server's Trash over another folder with that name", async () => {
  const client = fakeClient([
    { path: "Archive/Trash", name: "Trash" },
    { path: "Corbeille", name: "Corbeille", specialUse: "\\Trash" },
  ]);
  await serviceWith(client).deleteMessage("INBOX", 7);
  assert.deepEqual(client.calls.at(-1), ["move", "7", "Corbeille", { uid: true }]);
});

test("IMAP mail delete refuses when there is no Trash folder, a message already in Trash, or a missing message", async () => {
  const noTrash = fakeClient([{ path: "INBOX", name: "INBOX" }]);
  await assert.rejects(() => serviceWith(noTrash).deleteMessage("INBOX", 7), /No Trash folder/);
  assert.ok(!noTrash.calls.some((c) => c[0] === "PURGE" || c[0] === "move"));

  const inTrash = fakeClient(standardFolders);
  await assert.rejects(() => serviceWith(inTrash).deleteMessage("Corbeille", 7), /already in Trash/);
  assert.ok(!inTrash.calls.some((c) => c[0] === "PURGE" || c[0] === "move"));

  const missing = fakeClient(standardFolders, { moveResult: false });
  await assert.rejects(() => serviceWith(missing).deleteMessage("INBOX", 999), /not found/);
  assert.ok(!missing.calls.some((c) => c[0] === "PURGE"));
});
