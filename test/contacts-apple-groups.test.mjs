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

const simpleVCard = ["BEGIN:VCARD", "VERSION:3.0", "UID:ada", "FN:Ada Lovelace", "ORG:Math", "END:VCARD"].join("\r\n");

const appleVCard = [
  "BEGIN:VCARD",
  "VERSION:3.0",
  "UID:ada",
  "FN:Ada Lovelace",
  "item1.EMAIL;type=INTERNET;type=pref:ada@old.example",
  "item1.X-ABLabel:_$!<Home>!$_",
  "item2.TEL:+41 1 111",
  "item2.X-ABLabel:Mobile",
  "ORG:Math",
  "END:VCARD",
].join("\r\n");

test("a contact written by Apple Contacts (grouped item1.EMAIL lines) is read with its email and phone", async () => {
  const service = makeService(makeClient(appleVCard));
  const contact = await service.getContact(ADA);
  assert.deepEqual(contact.email, ["ada@old.example"]);
  assert.deepEqual(contact.phone, ["+41 1 111"]);
});

test("updating the email of an Apple-style contact replaces item1.EMAIL and its label, and leaves the phone alone", async () => {
  const client = makeClient(appleVCard);
  const service = makeService(client);
  await service.updateContact(ADA, { email: "ada@new.example" });
  const lines = client.calls.updated[0].vCard.data.split("\r\n");
  assert.equal(lines.filter((line) => /EMAIL/i.test(line)).length, 1, lines.join(" | "));
  assert.ok(lines.includes("EMAIL;TYPE=INTERNET:ada@new.example"));
  assert.equal(
    lines.some((line) => line.startsWith("item1.")),
    false,
    lines.join(" | "),
  );
  assert.ok(lines.includes("item2.TEL:+41 1 111"));
  assert.ok(lines.includes("item2.X-ABLabel:Mobile"));
});

test("updating the email keeps other properties, and the label, of a group they share", async () => {
  const shared = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "UID:ada",
    "FN:Ada Lovelace",
    "work.EMAIL:ada@old.example",
    "work.TEL:+41 1 111",
    "work.X-ABLabel:Office",
    "END:VCARD",
  ].join("\r\n");
  const client = makeClient(shared);
  await makeService(client).updateContact(ADA, { email: "ada@new.example" });
  const lines = client.calls.updated[0].vCard.data.split("\r\n");
  assert.equal(lines.includes("work.EMAIL:ada@old.example"), false);
  assert.ok(lines.includes("work.TEL:+41 1 111"));
  assert.ok(lines.includes("work.X-ABLabel:Office"));
});

test("updating a grouped organization replaces it in place and keeps its group", async () => {
  const client = makeClient(simpleVCard.replace("ORG:Math", "item1.ORG:Math"));
  await makeService(client).updateContact(ADA, { organization: "Engines" });
  const lines = client.calls.updated[0].vCard.data.split("\r\n");
  assert.deepEqual(lines.filter((line) => /ORG/.test(line)), ["item1.ORG:Engines"]);
});
