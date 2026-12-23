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

async function create(params) {
  const client = makeClient(simpleVCard);
  await makeService(client).createContact({ addressBookUrl: BOOK, ...params });
  return client.calls.created[0].vCardString;
}

test("a name with line breaks stays inside its own FN and N lines", async () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    const vcard = await create({ displayName: `Ada${newline}EMAIL:other@example.net` });
    const lines = vcard.split(/\r\n|\r|\n/);
    assert.equal(lines.filter((line) => /^EMAIL/i.test(line)).length, 0, lines.join(" | "));
    assert.ok(lines.includes("FN:Ada\\nEMAIL:other@example.net"));
    assert.equal(lines.length, 6);
  }
});

test("separators in a first and last name do not shift the parts of N", async () => {
  const vcard = await create({ displayName: "Ada Lovelace", firstName: "Ada;X", lastName: "Love,lace" });
  assert.ok(vcard.split("\r\n").includes("N:Love\\,lace;Ada\\;X;;;"), vcard);
});

test("a lone carriage return in email, phone or organization does not start a new line", async () => {
  const vcard = await create({
    displayName: "Ada Lovelace",
    email: "ada@example.com\rNOTE:x",
    phone: "+41\rNOTE:x",
    organization: "Math\rNOTE:x",
  });
  assert.equal(/\r(?!\n)/.test(vcard), false);
  assert.equal(vcard.split("\r\n").filter((line) => /^NOTE/.test(line)).length, 0);
});

test("a plain name is written as before", async () => {
  const lines = (await create({ displayName: "Ada Lovelace" })).split("\r\n");
  assert.ok(lines.includes("FN:Ada Lovelace"));
  assert.ok(lines.includes("N:Lovelace;Ada;;;"));
});

test("a created name is read back as it was given", async () => {
  const displayName = "Lovelace, Ada; \\ Countess";
  const contact = await makeService(makeClient(await create({ displayName }))).getContact(ADA);
  assert.equal(contact.displayName, displayName);
});

test("a contact is read with its vCard escapes removed: commas, semicolons, backslashes and line breaks", async () => {
  const stored = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "UID:ada",
    "FN:Lovelace\\, Ada \\\\ Countess",
    "ORG:Changed\\, Org\\; Ltd",
    "EMAIL;TYPE=INTERNET:ada@example.com",
    "TEL;TYPE=CELL:+41 1 111",
    "END:VCARD",
  ].join("\r\n");
  const service = makeService(makeClient(stored));
  const contact = await service.getContact(ADA);
  assert.equal(contact.displayName, "Lovelace, Ada \\ Countess");
  assert.equal(contact.organization, "Changed, Org; Ltd");
  assert.deepEqual(contact.email, ["ada@example.com"]);
});
