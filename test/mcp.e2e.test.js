import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("every MCP tool completes against an isolated remote-style session", async (t) => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-test-"));
  const imagePath = path.join(dataDirectory, "diagram.gif");
  await writeFile(imagePath, Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"));
  const client = new McpTestClient(dataDirectory);
  t.after(async () => { await client.close(); await rm(dataDirectory, { recursive: true, force: true }); });

  const initial = await client.call("auth_status", {});
  assert.equal(initial.authenticated, false);
  assert.equal((await client.call("auth_login", {})).authenticated, true);
  assert.equal((await client.call("auth_reauthenticate", { confirm: true })).authenticated, true);
  assert.equal((await client.call("auth_logout", {})).authenticated, false);

  assert.equal((await client.call("account_get", {})).data.mock, true);
  assert.equal((await client.call("sets_list", {})).data.mock, true);
  assert.equal((await client.call("set_get", { setId: 1 })).data.mock, true);
  assert.equal((await client.call("set_create", { title: "Remote Biology", confirm: true })).data.mock, true);
  assert.equal((await client.call("set_create_with_cards", { title: "Remote Biology", cards: [{ term: "Term", definition: "Definition" }], confirm: true })).set.data.mock, true);
  assert.equal((await client.call("set_update", { setId: 1, title: "Remote Cell Biology", confirm: true })).data.mock, true);
  assert.equal((await client.call("set_publish", { setId: 1, confirm: true })).data.mock, true);
  assert.equal((await client.call("card_add", { setId: 1, term: "Remote term", definition: "Remote definition", confirm: true })).data.mock, true);
  const formatted = await client.call("card_add", { setId: 1, termRichText: [{ text: "Bold", bold: true }, { text: " highlighted", underline: true, highlight: "purple" }], definitionRichText: [{ text: "Italic", italic: true, highlight: "yellow" }], confirm: true });
  assert.equal(formatted.data.body.data[0].word, "Bold highlighted");
  assert.deepEqual(formatted.data.body.data[0].wordRichText.content[0].content[1].marks, [{ type: "u" }, { type: "span", attrs: { class: "bgP" } }]);
  assert.deepEqual(formatted.data.body.data[0].definitionRichText.content[0].content[0].marks, [{ type: "i" }, { type: "span", attrs: { class: "bgY" } }]);
  assert.equal((await client.call("cards_list", { setId: 1 }))[0].word, "mock term");
  assert.equal((await client.call("card_update", { setId: 1, termId: 1, definition: "Remote update", confirm: true })).data.mock, true);
  assert.equal((await client.call("image_upload", { path: imagePath, confirm: true })).data.mock, true);
  assert.equal((await client.call("image_upload_and_attach", { setId: 1, termId: 1, path: imagePath, confirm: true })).image.data.mock, true);

  assert.deepEqual(await client.call("classes_list", {}), []);
  assert.equal((await client.call("class_join", { classId: 1, confirm: true })).data.mock, true);
  assert.equal((await client.call("class_create", { title: "Test Class", schoolId: 1, confirm: true })).data.mock, true);
  assert.equal((await client.call("class_delete", { classId: 1, confirm: true })).data.mock, true);

  const session = await client.call("study_start", { setId: 1, mode: "flashcards", shuffle: false });
  assert.equal(session.currentCard.term, "mock term");
  const completed = await client.call("study_answer", { sessionId: session.id, correct: true });
  assert.equal(completed.completedAt !== null, true);
  assert.equal((await client.call("study_status", { sessionId: session.id })).correct, 1);

  assert.equal((await client.call("remote_request", { path: "/latest", method: "GET" })).data.mock, true);

  assert.equal((await client.call("card_delete", { setId: 1, termId: 1, confirm: true })).data.mock, true);
  assert.equal((await client.call("set_delete", { setId: 1, confirm: true })).data.mock, true);
});

class McpTestClient {
  constructor(dataDirectory) {
    this.id = 0;
    this.pending = new Map();
    this.child = spawn(process.execPath, [path.resolve("src/index.js")], { cwd: process.cwd(), env: { ...process.env, QUIZLET_DATA_DIR: dataDirectory, QUIZLET_BROWSER_MODE: "mock", QUIZLET_KEYCHAIN_MODE: "mock" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let buffer = "";
    this.child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines.filter(Boolean)) this.receive(JSON.parse(line));
    });
    this.child.stderr.on("data", (chunk) => { this.stderr = `${this.stderr || ""}${chunk}`; });
    this.ready = this.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } }).then(() => this.notify("notifications/initialized", {}));
  }

  receive(message) {
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
  }

  request(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.send({ jsonrpc: "2.0", id, method, params }); });
  }

  notify(method, params) { this.send({ jsonrpc: "2.0", method, params }); }
  send(message) { this.child.stdin.write(`${JSON.stringify(message)}\n`); }
  async call(name, arguments_) {
    await this.ready;
    const result = await this.request("tools/call", { name, arguments: arguments_ });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  }
  async close() { this.child.kill(); }
}
