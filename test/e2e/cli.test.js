import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const cliPath = fileURLToPath(new URL("../../bin/quizlet.js", import.meta.url));

function runCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, QUIZLET_MOCK: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI help, version, auth flow and raw command in mock mode", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-cli-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const env = { QUIZLET_DATA_DIR: dataDir };

  const help = await runCli(["--help"], env);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage:/);

  const version = await runCli(["--version"], env);
  assert.equal(version.code, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);

  const before = await runCli(["status"], env);
  assert.equal(before.code, 0);
  assert.equal(JSON.parse(before.stdout).authenticated, false);

  const login = await runCli(["login"], env);
  assert.equal(login.code, 0, login.stderr);
  assert.equal(JSON.parse(login.stdout).status, "authenticated");

  const after = await runCli(["status"], env);
  assert.equal(JSON.parse(after.stdout).authenticated, true);

  const raw = await runCli(["raw", "--path", "/latest"], env);
  assert.equal(raw.code, 0, raw.stderr);
  assert.equal(JSON.parse(raw.stdout).mock, true);

  const rawNoConfirm = await runCli(["raw", "--path", "/webapi/x", "--method", "POST"], env);
  assert.equal(rawNoConfirm.code, 1);
  assert.match(rawNoConfirm.stderr, /confirm/i);

  const rawBadPath = await runCli(["raw", "--path", "//evil.example/x"], env);
  assert.equal(rawBadPath.code, 1);

  const rawEncodedOverride = await runCli(["raw", "--path", "/webapi/x?%5Fmethod=DELETE"], env);
  assert.equal(rawEncodedOverride.code, 1);
  assert.match(rawEncodedOverride.stderr, /confirm/i);

  const rawGetBody = await runCli(["raw", "--path", "/x", "--body", '{"a":1}'], env);
  assert.equal(rawGetBody.code, 1);

  const rawPost = await runCli(
    ["raw", "--path", "/webapi/x", "--method", "POST", "--body", '{"data":[]}', "--confirm", "true"],
    env,
  );
  assert.equal(rawPost.code, 0, rawPost.stderr);
  assert.equal(JSON.parse(rawPost.stdout).method, "POST");

  const logout = await runCli(["logout"], env);
  assert.equal(logout.code, 0);
  assert.equal(JSON.parse(logout.stdout).loggedOut, true);
  assert.equal(JSON.parse((await runCli(["status"], env)).stdout).authenticated, false);

  const unknown = await runCli(["frobnicate"], env);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown command/);

  const badOption = await runCli(["status", "--nope", "1"], env);
  assert.equal(badOption.code, 1);
  assert.match(badOption.stderr, /Unknown option/);
});

test("CLI login explains the container sign-in options when QUIZLET_DOCKER=1", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-cli-docker-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const login = await runCli(["login"], {
    QUIZLET_DATA_DIR: dataDir,
    QUIZLET_DOCKER: "1",
    QUIZLET_MOCK: "",
    QUIZLET_SESSION_STORAGE: "file",
  });
  assert.equal(login.code, 1);
  assert.match(login.stderr, /not visible inside the Docker container/);
  assert.match(login.stderr, /open_login/);
  assert.match(login.stderr, /QUIZLET_SESSION_STORAGE=file/);
});
