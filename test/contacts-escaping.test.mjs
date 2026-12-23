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

/** Updates the stored vCard and returns the lines that were saved. */
async function update(storedVCard, params) {
  const client = makeClient(storedVCard);
  await makeService(client).updateContact(ADA, params);
  return client.calls.updated[0].vCard.data.split("\r\n");
}

test("a line separator inside a created value is not read back as another property", async () => {
  for (const separator of ["\u2028", "\u2029"]) {
    const displayName = `Ada${separator}EMAIL:other@example.net`;
    const organization = `Math${separator}TEL:+41 9 999`;
    const vcard = await create({ displayName, organization });
    const contact = await makeService(makeClient(vcard)).getContact(ADA);
    assert.equal(contact.displayName, displayName);
    assert.equal(contact.organization, organization);
    assert.deepEqual(contact.email, []);
    assert.deepEqual(contact.phone, []);
  }
});

test("a contact written elsewhere is read by its own lines only: CRLF or LF, not U+2028, U+2029 or a lone CR", async () => {
  for (const separator of ["\u2028", "\u2029", "\r"]) {
    for (const lineEnd of ["\r\n", "\n"]) {
      const stored = [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "UID:eve",
        `NOTE:hello${separator}EMAIL:planted@example.net${separator}FN:Planted${separator}TEL:+41 9 999`,
        "FN:Eve",
        "EMAIL;TYPE=INTERNET:eve@example.com",
        "END:VCARD",
      ].join(lineEnd);
      const contact = await makeService(makeClient(stored)).getContact(ADA);
      assert.equal(contact.displayName, "Eve");
      assert.deepEqual(contact.email, ["eve@example.com"]);
      assert.deepEqual(contact.phone, []);
    }
  }
});

test("a folded line is still read as one value", async () => {
  const stored = ["BEGIN:VCARD", "VERSION:3.0", "UID:ada", "FN:Ada Love", " lace", "EMAIL:ada@exam", "\tple.com", "END:VCARD"].join("\r\n");
  const contact = await makeService(makeClient(stored)).getContact(ADA);
  assert.equal(contact.displayName, "Ada Lovelace");
  assert.deepEqual(contact.email, ["ada@example.com"]);
});

test("an update replaces the contact's own FN line, not the same text inside another value", async () => {
  const note = "NOTE:hello\u2028FN:Planted";
  const lines = await update(
    ["BEGIN:VCARD", "VERSION:3.0", "UID:ada", note, "FN:Old Name", "END:VCARD"].join("\r\n"),
    { displayName: "New Name" },
  );
  assert.deepEqual(lines, ["BEGIN:VCARD", "VERSION:3.0", "UID:ada", note, "FN:New Name", "END:VCARD"]);
});

test("a dollar sequence in an updated value is written as it is", async () => {
  const bare = ["BEGIN:VCARD", "VERSION:3.0", "UID:ada", "FN:Old Name", "END:VCARD"].join("\r\n");
  for (const value of ["Price $& Co", "x$'", "x$`", "$1 $$ $<a>"]) {
    // FN and ORG are replaced where they stand.
    assert.deepEqual(await update(simpleVCard, { displayName: value, organization: value }), [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:ada",
      `FN:${value}`,
      `ORG:${value}`,
      "END:VCARD",
    ]);
    // A property the contact did not have is added before END:VCARD.
    assert.deepEqual(await update(bare, { phone: value, organization: value }), [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:ada",
      "FN:Old Name",
      `TEL;TYPE=CELL:${value}`,
      `ORG:${value}`,
      "END:VCARD",
    ]);
  }
});
