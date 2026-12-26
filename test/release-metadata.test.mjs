import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("release metadata and the MCP server agree on the package version", () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
  const packageLock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const indexSource = readFileSync("src/index.ts", "utf8");

  assert.equal(packageJson.version, "2.1.0");
  assert.equal(packageLock.version, packageJson.version);
  assert.equal(packageLock.packages[""].version, packageJson.version);
  assert.equal(packageJson.engines.node, ">=22.9.0");
  assert.equal(packageLock.packages[""].engines.node, packageJson.engines.node);
  assert.equal(packageJson.scripts.prepack, "npm run build");
  assert.equal(packageJson.scripts.prepublishOnly, "npm run verify:release");
  assert.equal(packageJson.dependencies["@modelcontextprotocol/sdk"], "1.32.2");
  assert.equal(packageLock.packages[""].dependencies["@modelcontextprotocol/sdk"], "1.32.2");
  assert.match(indexSource, /version:\s*pkg\.version/);
});
