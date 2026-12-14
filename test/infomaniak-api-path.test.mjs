import test from "node:test";
import assert from "node:assert/strict";

import { buildInfomaniakApiUrl } from "../dist/services/infomaniak-api.js";

test("buildInfomaniakApiUrl preserves ordinary API paths and queries", () => {
  assert.equal(
    buildInfomaniakApiUrl("/1/calendar/pim/event/event-1"),
    "https://api.infomaniak.com/1/calendar/pim/event/event-1"
  );
  assert.equal(
    buildInfomaniakApiUrl("/3/drive/42/files?limit=5&type=file"),
    "https://api.infomaniak.com/3/drive/42/files?limit=5&type=file"
  );
});

test("buildInfomaniakApiUrl rejects path and origin escapes", () => {
  const rejected = [
    "/1/items/../other",
    "/1/items/%2e%2e/other",
    "/1/items/%252e%252e/other",
    "/1/items/a%2fb",
    "//example.test/1/profile",
    "https://example.test/1/profile",
    "/1/items\\other",
    "/1/profile#fragment",
    "/1//profile",
  ];

  for (const path of rejected) {
    assert.throws(
      () => buildInfomaniakApiUrl(path),
      /safe Infomaniak API path/,
      path
    );
  }
});
