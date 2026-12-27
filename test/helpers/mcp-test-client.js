import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const binPath = fileURLToPath(new URL("../../bin/quizlet-mcp.js", import.meta.url));

/** Minimal stdio MCP client for e2e tests (newline-delimited JSON-RPC). */
export class McpTestClient {
  /**
   * @param {{ dataDir: string, env?: Record<string, string> }} options
   */
  constructor({ dataDir, env = {} }) {
    this.id = 0;
    this.pending = new Map();
    this.stderr = "";
    this.child = spawn(process.execPath, [binPath], {
      env: { ...process.env, QUIZLET_DATA_DIR: dataDir, QUIZLET_MOCK: "1", ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let buffer = "";
    this.child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines.filter(Boolean)) {
        try {
          this.receive(JSON.parse(line));
        } catch {
          /* ignore non-JSON noise */
        }
      }
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    this.ready = this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "quizlet-mcp-test", version: "1.0.0" },
    }).then(() => this.notify("notifications/initialized", {}));
  }

  receive(message) {
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  }

  request(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async listTools() {
    await this.ready;
    return this.request("tools/list", {});
  }

  /** Raw tools/call result (check isError/_meta yourself). */
  async callRaw(name, args = {}) {
    await this.ready;
    return this.request("tools/call", { name, arguments: args });
  }

  /** Call a tool and parse the first text block as JSON, asserting success. */
  async call(name, args = {}) {
    const result = await this.callRaw(name, args);
    assert.equal(result.isError, undefined, `${name} failed: ${JSON.stringify(result)}`);
    return JSON.parse(result.content[0].text);
  }

  async close() {
    if (this.child.exitCode !== null) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill();
        resolve();
      }, 3000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.stdin.end();
      this.child.kill();
    });
  }
}
