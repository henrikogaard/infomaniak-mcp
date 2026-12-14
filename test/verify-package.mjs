import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Install outside the checkout so repository overrides and dev dependencies
// cannot mask problems in the package that npm users actually get.
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const dir = mkdtempSync(join(tmpdir(), "infomaniak-consumer-"));
const filename = execFileSync("npm", ["pack", "--silent", "--pack-destination", dir], {
  encoding: "utf8",
}).trim();
writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true }));
const options = { cwd: dir, stdio: "inherit" };
execFileSync("npm", ["install", "--omit=dev", "--no-audit", join(dir, filename)], options);
execFileSync("npm", ["audit", "--omit=dev"], options);

const client = new Client({ name: "package-check", version: pkg.version });
const transport = new StdioClientTransport({
  command: join(dir, "node_modules", ".bin", "mcp-server-infomaniak"),
  cwd: dir,
  env: {
    HOME: dir,
    PATH: process.env.PATH,
    INFOMANIAK_READONLY: "1",
  },
});
try {
  await client.connect(transport);
  assert.equal(client.getServerVersion()?.version, pkg.version);
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "infomaniak_help"));
  const result = await client.callTool({ name: "infomaniak_help", arguments: {} });
  assert.ok(!result.isError);
  console.log(`Verified ${pkg.name}@${pkg.version} over stdio (${tools.length} tools)`);
} finally {
  await client.close();
}
