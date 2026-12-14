import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { selfMailRecipient } from "../scripts/runtime.mjs";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const source = readFileSync(resolve(repoRoot, "scripts/smoke-readonly.mjs"), "utf8");

test("read-only smoke validates MCP metadata and prompts without mutating data", () => {
  assert.doesNotMatch(source, /mail_send|SMOKE_SEND_SELF|SMOKE_SELF_EMAIL/);
  assert.match(source, /INFOMANIAK_READONLY: "1"/);
  assert.match(source, /tool_metadata/);
  assert.match(source, /readOnlyHint/);
  assert.match(source, /outputSchema/);
  assert.match(source, /prompts\/list/);
  assert.match(source, /resources\/templates\/list/);
  assert.match(source, /infomaniak_temp_file/);
  assert.match(source, /infomaniak_help/);
  assert.match(source, /contacts_query/);
  assert.match(source, /summarize_unread_mail/);
});

test("self-mail needs explicit opt-in and a single configured mailbox", () => {
  const env = { MAIL_USER: "me@example.invalid" };
  assert.equal(selfMailRecipient(env, "0"), undefined);
  assert.equal(selfMailRecipient(env, "1"), env.MAIL_USER);
  assert.throws(() => selfMailRecipient({}, "1"), /MAIL_USER/);
  assert.throws(() => selfMailRecipient({ MAIL_USER: "a@b,c@d" }, "1"), /MAIL_USER/);
});

test("live self-mail cleanup stops after moving the message out of Sent", () => {
  const script = readFileSync(resolve(repoRoot, "scripts/live-smoke.mjs"), "utf8");
  assert.match(script, /callTool\(client, "mail_move"/);
  assert.doesNotMatch(script, /callTool\(client, "mail_delete"/);
  assert.match(script, /confirmation: "CREATE SWISS TRANSFER"/);
});

test("only write smoke tests can send confirmed self-mail", () => {
  for (const name of ["live-smoke", "smoke-owned-write"]) {
    const script = readFileSync(resolve(repoRoot, `scripts/${name}.mjs`), "utf8");
    assert.match(script, /confirmation: .SEND MAIL TO /);
    assert.doesNotMatch(script, /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i);
  }
});
