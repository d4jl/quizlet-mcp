#!/usr/bin/env node
// Smoke-test a built MCP bundle directory: start the bundled server the way a host does
// (node <bundle>/bin/quizlet-mcp.js with no arguments), then verify initialize, the tool
// list against the tool-contract fixture, and the in-chat sign-in view resource.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDir = resolve(process.argv[2] ?? join(root, "dist", "mcpb", "quizlet-mcp"));
const entry = join(bundleDir, "bin", "quizlet-mcp.js");
const pkg = JSON.parse(readFileSync(join(bundleDir, "package.json"), "utf8"));
const contract = JSON.parse(readFileSync(join(root, "test", "fixtures", "tool-contract", "tools.json"), "utf8"));
const expectedTools = contract.map((/** @type {{ name: string }} */ tool) => tool.name).sort();
const LOGIN_VIEW_URI = "ui://quizlet-mcp/login.html";
const TIMEOUT_MS = 30000;

const child = spawn(process.execPath, [entry], {
  cwd: os.tmpdir(),
  stdio: ["pipe", "pipe", "pipe"],
});

let buffer = "";
let stderr = "";
let finished = false;
/** @type {{ serverInfo?: { name?: string, version?: string }, protocolVersion?: string } | null} */
let initResult = null;
/** @type {{ name: string }[] | null} */
let listedTools = null;
let viewBytes = 0;

const timer = setTimeout(() => {
  fail(new Error(`Timed out after ${TIMEOUT_MS}ms waiting for the bundled server.`));
}, TIMEOUT_MS);

/** @param {object} message */
function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

/** @param {Error} error */
function fail(error) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  child.kill();
  const detail = stderr.trim();
  process.stderr.write(`MCP bundle check failed: ${error.message}\n${detail ? `${detail}\n` : ""}`);
  process.exitCode = 1;
}

function finish() {
  if (finished) return;
  try {
    if (!initResult) throw new Error("missing initialize result");
    const info = initResult.serverInfo ?? {};
    if (info.name !== "quizlet-mcp") throw new Error(`unexpected server name ${info.name}`);
    if (info.version !== pkg.version) {
      throw new Error(`server version ${info.version} does not match bundle version ${pkg.version}`);
    }
    const actual = (listedTools ?? []).map((tool) => tool.name).sort();
    if (JSON.stringify(actual) !== JSON.stringify(expectedTools)) {
      throw new Error(`tools/list mismatch: got ${actual.length} tools, expected ${expectedTools.length}`);
    }
    if (viewBytes < 20000) throw new Error(`sign-in view resource is unexpectedly small (${viewBytes} bytes)`);
    finished = true;
    clearTimeout(timer);
    child.kill();
    process.stdout.write(
      `${JSON.stringify({
        bundle: bundleDir,
        server: info,
        protocol: initResult.protocolVersion,
        tools: actual.length,
        loginViewBytes: viewBytes,
      })}\n`,
    );
    process.exitCode = 0;
  } catch (error) {
    fail(error instanceof Error ? error : new Error(String(error)));
  }
}

/** @param {any} message */
function handle(message) {
  if (message.id === 1) {
    initResult = message.result ?? null;
    if (message.error || !initResult) {
      return fail(new Error(`initialize failed: ${JSON.stringify(message.error)}`));
    }
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    send({ jsonrpc: "2.0", id: 3, method: "resources/list", params: {} });
    return;
  }
  if (message.id === 2) {
    if (message.error) return fail(new Error(`tools/list failed: ${JSON.stringify(message.error)}`));
    listedTools = message.result?.tools ?? [];
    return;
  }
  if (message.id === 3) {
    if (message.error) return fail(new Error(`resources/list failed: ${JSON.stringify(message.error)}`));
    const resources = message.result?.resources ?? [];
    if (!resources.some((/** @type {{ uri?: string }} */ resource) => resource.uri === LOGIN_VIEW_URI)) {
      return fail(new Error(`resources/list is missing ${LOGIN_VIEW_URI}`));
    }
    send({ jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: LOGIN_VIEW_URI } });
    return;
  }
  if (message.id === 4) {
    if (message.error) return fail(new Error(`resources/read failed: ${JSON.stringify(message.error)}`));
    const text = message.result?.contents?.[0]?.text ?? "";
    viewBytes = text.length;
    if (!text.includes("quizletLoginSdk")) {
      return fail(new Error("sign-in view HTML does not contain the inlined ext-apps client"));
    }
    finish();
  }
}

child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    handle(message);
  }
});
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});
child.on("error", (error) => fail(error));
child.on("exit", (code) => {
  if (!finished) fail(new Error(`bundled server exited early with code ${code}`));
});

send({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcpb-check", version: "1.0.0" },
  },
});
