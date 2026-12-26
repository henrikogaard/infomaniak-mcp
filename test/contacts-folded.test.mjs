import test from "node:test";
import assert from "node:assert/strict";

import { ContactsService } from "../dist/services/contacts.js";

function makeConfig() {
  return {
    infomaniakToken: "",
    mailToken: "",
    kdriveId: "",
    aiProductId: "",
    mailUser: "",
    mailPassword: "",
    imapHost: "",
    imapPort: 993,
    smtpHost: "",
    smtpPort: 587,
    davUser: "DAVUSER",
    davPassword: "secret",
    cardDavUrl: "https://sync.example.test",
    calDavUrl: "https://sync.example.test",
    kchatToken: "",
    kchatTeamName: "",
    enabledServices: "",
    enabledTools: "",
    disabledTools: "",
    strictExternalSend: false,
    readOnly: false,
    davCacheTtlMs: 60000,
  };
}

const BOOK = "https://sync.example.test/addressbooks/work/";
const ADA = `${BOOK}ada.vcf`;

/** A fake DAV client that records every write and serves one stored vCard. */
function makeClient(storedVCard, { returnedUrl = ADA } = {}) {
  const calls = { fetchVCards: [], updated: [], deleted: [], created: [] };
  const client = {
    calls,
    async login() {},
    async fetchAddressBooks() {
      return [{ url: BOOK, displayName: "Work" }];
    },
    async fetchVCards(args) {
      calls.fetchVCards.push(args);
      return [{ url: returnedUrl, etag: "etag-1", data: storedVCard }];
    },
    async createVCard(args) {
      calls.created.push(args);
    },
    async updateVCard(args) {
      calls.updated.push(args);
    },
    async deleteVCard(args) {
      calls.deleted.push(args);
    },
  };
  return client;
}

function makeService(client) {
  return new ContactsService(makeConfig(), {
    cacheTtlMs: 60000,
    now: () => 1000,
    createClient() {
      return client;
    },
  });
}

test("updating a folded property replaces the whole of it, not only its first line", async () => {
  const folded = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "UID:ada",
    "FN:Ada Love",
    " lace",
    "EMAIL;TYPE=INTERNET:ada@exam",
    "\tple.com",
    "NOTE:kept",
    "  as it was",
    "END:VCARD",
  ].join("\r\n");
  const client = makeClient(folded);
  await makeService(client).updateContact(ADA, { displayName: "Ada King", email: "ada@new.example" });
  assert.deepEqual(client.calls.updated[0].vCard.data.split("\r\n"), [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "UID:ada",
    "FN:Ada King",
    "NOTE:kept",
    "  as it was",
    "EMAIL;TYPE=INTERNET:ada@new.example",
    "END:VCARD",
  ]);
});
