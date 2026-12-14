import test from "node:test";
import assert from "node:assert/strict";

import { assertDavCollectionUrl, assertHttpsUrlWithoutCredentials, resolveDavObjectUrl } from "../dist/dav-url.js";

const server = "https://sync.example.test";
const collection = "https://sync.example.test/addressbooks/contacts/";

test("assertHttpsUrlWithoutCredentials accepts https URLs without credentials", () => {
  const parsed = assertHttpsUrlWithoutCredentials("https://sync.example.test/dav", "CARDDAV_URL");
  assert.equal(parsed.origin, "https://sync.example.test");
});

test("assertHttpsUrlWithoutCredentials rejects non-https URLs and embedded credentials", () => {
  assert.throws(() => assertHttpsUrlWithoutCredentials("http://sync.example.test", "CARDDAV_URL"), /https/);
  assert.throws(
    () => assertHttpsUrlWithoutCredentials("https://user:pass@sync.example.test", "CALDAV_URL"),
    /credentials/
  );
  assert.throws(() => assertHttpsUrlWithoutCredentials("not a url", "CARDDAV_URL"), /valid https URL/);
});

test("resolveDavObjectUrl resolves relative paths against the collection", () => {
  const resolved = resolveDavObjectUrl("ada.vcf", collection, server, "Contact URL");
  assert.equal(resolved, "https://sync.example.test/addressbooks/contacts/ada.vcf");
});

test("resolveDavObjectUrl rejects a different origin even when the path matches", () => {
  assert.throws(
    () => resolveDavObjectUrl(
      "https://evil.example.test/addressbooks/contacts/ada.vcf",
      collection,
      server,
      "Contact URL"
    ),
    /same origin/
  );
});

test("resolveDavObjectUrl rejects objects outside the collection", () => {
  assert.throws(
    () => resolveDavObjectUrl(
      "https://sync.example.test/addressbooks/other/ada.vcf",
      collection,
      server,
      "Contact URL"
    ),
    /inside the DAV collection/
  );
});

test("DAV accepts normal escapes and rejects ambiguous collection names", () => {
  assert.equal(resolveDavObjectUrl("a%20b.vcf", collection, server), collection + "a%20b.vcf");
  assert.throws(() => assertDavCollectionUrl(collection + "a%2Fb/", server), /safe path/);
});

test("resolveDavObjectUrl rejects encoded collection traversal", () => {
  for (const objectUrl of [
    "%2F..%2Fother%2Fada.vcf",
    "%252e%252e/other/ada.vcf",
    "%255c..%255cother%255cada.vcf",
  ]) {
    assert.throws(
      () => resolveDavObjectUrl(objectUrl, collection, server, "Contact URL"),
      /safe path|inside the DAV collection/,
      objectUrl
    );
  }
});
