import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const manifest = JSON.parse(readFileSync(path.join(root, "mcpb", "manifest.json"), "utf8"));

test("MCP bundle manifest stays in sync with package.json", () => {
  assert.equal(manifest.manifest_version, "0.3");
  assert.equal(manifest.name, "quizlet-mcp");
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.license, pkg.license);
  assert.equal(manifest.repository.url, "https://github.com/d4jl/quizlet-mcp");
  assert.equal(manifest.compatibility.runtimes.node, ">=22.0.0");
  assert.equal(pkg.engines.node, ">=22");
});

test("MCP bundle manifest launches the bundled stdio server", () => {
  assert.equal(manifest.server.type, "node");
  assert.equal(manifest.server.entry_point, "bin/quizlet-mcp.js");
  assert.equal(manifest.server.mcp_config.command, "node");
  assert.deepEqual(manifest.server.mcp_config.args, ["${__dirname}/bin/quizlet-mcp.js"]);
  assert.equal(manifest.tools_generated, true);
  for (const platform of ["darwin", "win32", "linux"]) {
    assert.ok(manifest.compatibility.platforms.includes(platform));
  }
  assert.ok(existsSync(path.join(root, manifest.server.entry_point)));
});
