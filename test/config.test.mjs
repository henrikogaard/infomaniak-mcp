import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../dist/config.js";

const TRACKED_KEYS = [
  "INFOMANIAK_ENV_FILE",
  "CARDDAV_URL",
  "CALDAV_URL",
  "STRICT_CONFIRM_EXTERNAL_SEND",
  "INFOMANIAK_STRICT_CONFIRM_EXTERNAL_SEND",
  "INFOMANIAK_READONLY",
  "INFOMANIAK_READ_ONLY",
];

function snapshotEnv() {
  return Object.fromEntries(TRACKED_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("loadConfig defaults strict external-send confirmation to on", () => {
  const snapshot = snapshotEnv();
  delete process.env.INFOMANIAK_ENV_FILE;
  delete process.env.STRICT_CONFIRM_EXTERNAL_SEND;
  delete process.env.INFOMANIAK_STRICT_CONFIRM_EXTERNAL_SEND;
  delete process.env.CARDDAV_URL;
  delete process.env.CALDAV_URL;
  try {
    const config = loadConfig();
    assert.equal(config.strictExternalSend, true);
    assert.equal(config.cardDavUrl, "https://sync.infomaniak.com");
    assert.equal(config.calDavUrl, "https://sync.infomaniak.com");
  } finally {
    restoreEnv(snapshot);
  }
});

test("loadConfig allows an explicit opt-out of strict external-send confirmation", () => {
  const snapshot = snapshotEnv();
  process.env.STRICT_CONFIRM_EXTERNAL_SEND = "0";
  try {
    assert.equal(loadConfig().strictExternalSend, false);
  } finally {
    restoreEnv(snapshot);
  }
});

test("loadConfig rejects non-https DAV URLs and URLs with credentials", () => {
  const snapshot = snapshotEnv();
  try {
    process.env.CARDDAV_URL = "http://sync.example.test";
    assert.throws(() => loadConfig(), /CARDDAV_URL/);
    process.env.CARDDAV_URL = "https://user:pass@sync.example.test";
    assert.throws(() => loadConfig(), /CARDDAV_URL/);
    delete process.env.CARDDAV_URL;
    process.env.CALDAV_URL = "http://sync.example.test";
    assert.throws(() => loadConfig(), /CALDAV_URL/);
  } finally {
    restoreEnv(snapshot);
  }
});

test("loadConfig only reads an explicitly configured env file", async () => {
  const snapshot = snapshotEnv();
  const dir = await mkdtemp(join(tmpdir(), "infomaniak-env-"));
  const envPath = join(dir, "custom.env");
  await writeFile(envPath, "STRICT_CONFIRM_EXTERNAL_SEND=0\nCARDDAV_URL=https://dav.example.test\n");
  delete process.env.STRICT_CONFIRM_EXTERNAL_SEND;
  delete process.env.CARDDAV_URL;
  process.env.INFOMANIAK_ENV_FILE = envPath;
  try {
    const config = loadConfig();
    assert.equal(config.strictExternalSend, false);
    assert.equal(config.cardDavUrl, "https://dav.example.test");
  } finally {
    restoreEnv(snapshot);
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig does not auto-load a working-directory env file", async () => {
  const snapshot = snapshotEnv();
  delete process.env.INFOMANIAK_ENV_FILE;
  delete process.env.STRICT_CONFIRM_EXTERNAL_SEND;
  delete process.env.CARDDAV_URL;
  const cwdEnv = join(process.cwd(), ".env");
  try {
    const config = loadConfig();
    assert.equal(config.strictExternalSend, true);
    assert.equal(config.cardDavUrl, "https://sync.infomaniak.com");
    assert.notEqual(cwdEnv, process.env.INFOMANIAK_ENV_FILE);
  } finally {
    restoreEnv(snapshot);
  }
});
