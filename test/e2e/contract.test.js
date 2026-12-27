import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { normalizeToolList } from "../../src/tool-contract.js";
import { McpTestClient } from "../helpers/mcp-test-client.js";

const fixturePath = fileURLToPath(new URL("../fixtures/tool-contract/tools.json", import.meta.url));

test("served MCP tool list matches the recorded contract fixture", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-contract-"));
  const client = new McpTestClient({ dataDir });
  t.after(async () => {
    await client.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const expected = JSON.parse(await readFile(fixturePath, "utf8"));
  const { tools } = await client.listTools();
  const actual = normalizeToolList(tools);
  assert.deepEqual(actual, expected);
  assert.ok(actual.length > 30);
  for (const tool of actual) {
    assert.ok(tool.title, `${tool.name} should have a title`);
    assert.ok(tool.description && tool.description.length > 20, `${tool.name} should have a description`);
  }
  const names = new Set(actual.map((tool) => tool.name));
  for (const required of [
    "auth_login",
    "open_login",
    "auth_status",
    "auth_logout",
    "sets_search",
    "set_copy",
    "cards_add",
    "image_upload_and_attach",
    "folder_add_set",
    "schools_search",
    "class_leave",
    "study_start",
    "remote_request",
  ]) {
    assert.ok(names.has(required), `missing tool ${required}`);
  }
  assert.ok(!names.has("auth_reauthenticate"), "password-based reauthenticate should not exist");
  assert.ok(!names.has("star_set"), "set-level stars do not exist");
  const remote = actual.find((tool) => tool.name === "remote_request");
  assert.equal(remote.meta?.["quizlet-mcp/advanced"], true);
  const attach = actual.find((tool) => tool.name === "login_view_attach");
  assert.ok(attach, "login_view_attach should be registered");
  assert.ok(
    Array.isArray(attach.meta?.ui?.visibility) && attach.meta.ui.visibility.includes("app"),
    "login_view_attach should be app-only via meta.ui.visibility",
  );
});
