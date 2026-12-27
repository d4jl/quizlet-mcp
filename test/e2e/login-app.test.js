import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LOGIN_VIEW_URI, LoginViewHub, VIEW_META_KEY } from "../../src/auth/login-view.js";
import { FileSessionStore } from "../../src/auth/session-store.js";
import { MockLoginManager, MockQuizletClient } from "../../src/mock.js";
import { createServer } from "../../src/server.js";
import { StateStore } from "../../src/state.js";
import { StudyStore } from "../../src/study.js";

const UI_MIME = "text/html;profile=mcp-app";
const UI_EXTENSION = "io.modelcontextprotocol/ui";
const VIEW_TOOLS = ["login_view_attach", "login_view_frame", "login_view_input"];

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-login-app-"));
  const profileDir = path.join(dir, "profile");
  const stateStore = new StateStore(path.join(dir, "state.json"));
  const studyStore = new StudyStore(path.join(dir, "study-sessions.json"));
  const sessionStore = new FileSessionStore(path.join(dir, "session.json"));
  const loginManager = new MockLoginManager({ stateStore, sessionStore, profileDir });
  const client = new MockQuizletClient();
  const loginViewHub = new LoginViewHub({
    stateStore,
    loginManager,
    profileDir,
    viewFile: path.join(dir, "login-view.json"),
  });
  const runtime = {
    stateStore,
    studyStore,
    sessionStore,
    client,
    loginManager,
    loginViewHub,
    profileDir,
    // auth_logout must not reach the real OS keyring from an in-process mock runtime.
    mock: true,
    defaultWaitSeconds: 20,
    maxWaitSeconds: 60,
  };
  const server = createServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const clientOptions = options.capabilities ? { capabilities: options.capabilities } : undefined;
  const mcpClient = new Client({ name: options.clientName ?? "login-app-test", version: "0.0.0" }, clientOptions);
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  t.after(async () => {
    await mcpClient.close().catch(() => {});
    await server.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return { mcpClient, runtime, dir };
}

function parseText(result) {
  const block = result.content.find((entry) => entry.type === "text");
  assert.ok(block, "expected a text content block");
  return JSON.parse(block.text);
}

test("plain clients see open_login and app-only view tools, read the view resource, and fall back to auth_login", async (t) => {
  const { mcpClient, runtime } = await setup(t);

  const { tools } = await mcpClient.listTools();
  const names = tools.map((tool) => tool.name);
  for (const required of ["open_login", ...VIEW_TOOLS]) {
    assert.ok(names.includes(required), `missing tool ${required}`);
  }

  const openTool = tools.find((tool) => tool.name === "open_login");
  assert.equal(openTool.title, "Sign in to Quizlet");
  assert.ok(openTool.description.length > 20);
  assert.deepEqual(openTool.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.equal(openTool._meta?.ui?.resourceUri, LOGIN_VIEW_URI);
  assert.equal(openTool._meta?.["ui/resourceUri"], LOGIN_VIEW_URI);
  assert.deepEqual(openTool._meta?.tags, ["auth"]);

  for (const name of VIEW_TOOLS) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, `missing tool ${name}`);
    assert.ok(tool.title, `${name} should have a title`);
    assert.ok(tool.description.length > 20, `${name} should have a description`);
    assert.ok(Array.isArray(tool._meta?.ui?.visibility), `${name} should declare ui.visibility`);
    assert.ok(tool._meta.ui.visibility.includes("app"), `${name} should be app-visible`);
    assert.ok(!tool._meta.ui.visibility.includes("model"), `${name} should not be model-visible`);
  }

  const fallback = await mcpClient.callTool({ name: "open_login", arguments: {} });
  assert.equal(fallback.isError, undefined);
  assert.equal(fallback.structuredContent.view, "not_supported");
  assert.equal(fallback.structuredContent.status, "authenticated");
  assert.equal(typeof fallback.structuredContent.attemptId, "string");
  assert.deepEqual(Object.keys(fallback.structuredContent).sort(), ["attemptId", "status", "view"]);
  assert.ok(fallback.content[0].text.includes("auth_login"));
  assert.ok(fallback.content[0].text.includes("Status: authenticated."));
  // The mock login manager authenticates immediately, proving the fallback ran the normal login.
  assert.equal((await runtime.stateStore.get()).session.authenticated, true);

  const resource = await mcpClient.readResource({ uri: LOGIN_VIEW_URI });
  assert.equal(resource.contents.length, 1);
  const content = resource.contents[0];
  assert.equal(content.uri, LOGIN_VIEW_URI);
  assert.equal(content.mimeType, UI_MIME);
  assert.equal(content._meta?.ui?.prefersBorder, true);
  assert.ok(content.text.includes("globalThis.quizletLoginSdk"));
  assert.ok(!content.text.includes("<!--EXT_APPS_SDK-->"));
  for (const needle of ["login_view_attach", "login_view_frame", "login_view_input"]) {
    assert.ok(content.text.includes(needle));
  }
});

test("MCP Apps clients get the in-chat sign-in handshake: open_login, attach, frame, input, supersede, logout", async (t) => {
  const { mcpClient } = await setup(t, {
    clientName: "app-test",
    capabilities: { extensions: { [UI_EXTENSION]: { mimeTypes: [UI_MIME] } } },
  });

  const opened = await mcpClient.callTool({ name: "open_login", arguments: {} });
  assert.equal(opened.isError, undefined);
  assert.deepEqual(Object.keys(opened.structuredContent).sort(), ["attemptId", "openId", "view"]);
  assert.equal(opened.structuredContent.view, "shown");
  const { attemptId, openId } = opened.structuredContent;
  assert.equal(typeof attemptId, "string");
  assert.ok(attemptId.length > 0);
  assert.match(openId, /^[A-Za-z0-9_-]{16}$/);
  assert.ok(opened.content[0].text.includes("shown in the chat"));
  const openedJson = JSON.stringify(opened);
  assert.ok(!openedJson.includes('"grant"'), "open_login must not return a grant");
  assert.ok(!opened.content[0].text.includes(openId), "the open id belongs in structuredContent only");

  // Wrong ids do not get a grant.
  const deniedAttach = await mcpClient.callTool({
    name: "login_view_attach",
    arguments: { attemptId, openId: "wrong-open-id-000" },
  });
  assert.equal(deniedAttach.isError, undefined);
  assert.deepEqual(parseText(deniedAttach), { access: "none" });
  assert.equal(deniedAttach._meta?.[VIEW_META_KEY], undefined);

  // Matching ids return the grant only in _meta.
  const attached = await mcpClient.callTool({ name: "login_view_attach", arguments: { attemptId, openId } });
  assert.equal(attached.isError, undefined);
  assert.deepEqual(parseText(attached), { access: "granted" });
  const grant = attached._meta?.[VIEW_META_KEY]?.grant;
  assert.equal(typeof grant, "string");
  assert.ok(grant.length >= 32);
  assert.equal(attached._meta[VIEW_META_KEY].attemptId, attemptId);
  assert.equal(attached._meta[VIEW_META_KEY].openId, openId);
  assert.ok(!attached.content[0].text.includes(grant), "the grant must not appear in text content");

  // MockLoginManager already authenticated, so the view reports signed_in with no screenshot.
  const frame = await mcpClient.callTool({ name: "login_view_frame", arguments: { grant, attemptId } });
  assert.equal(frame.isError, undefined);
  assert.deepEqual(parseText(frame), { access: "full", state: "signed_in" });
  assert.equal(frame.content.length, 1);
  assert.ok(!frame.content.some((block) => block.type === "image"));
  assert.ok(!JSON.stringify(frame).includes(grant), "frame must not echo the grant");

  // Bogus grant is refused.
  const bogus = await mcpClient.callTool({
    name: "login_view_input",
    arguments: {
      grant: "bogus-grant",
      attemptId,
      pageId: "PAGE1",
      geometry: "1000x800",
      events: [{ type: "click", x: 0.5, y: 0.5 }],
    },
  });
  assert.equal(bogus.isError, undefined);
  assert.deepEqual(parseText(bogus), { access: "denied", input: "refused", applied: 0 });

  // A real grant is still refused once the sign-in has finished.
  const finished = await mcpClient.callTool({
    name: "login_view_input",
    arguments: {
      grant,
      attemptId,
      pageId: "PAGE1",
      geometry: "1000x800",
      events: [{ type: "click", x: 0.5, y: 0.5 }],
    },
  });
  assert.equal(finished.isError, undefined);
  assert.deepEqual(parseText(finished), { access: "full", input: "refused", applied: 0 });

  // Batched text over 4096 characters is rejected with the project error contract.
  const tooMuchText = await mcpClient.callTool({
    name: "login_view_input",
    arguments: {
      grant,
      attemptId,
      pageId: "PAGE1",
      geometry: "1000x800",
      events: [
        { type: "type", text: "a".repeat(4000) },
        { type: "paste", text: "b".repeat(100) },
      ],
    },
  });
  assert.equal(tooMuchText.isError, true);
  assert.equal(tooMuchText._meta?.["quizlet-mcp/error"]?.code, "invalid_argument");
  assert.ok(tooMuchText.content[0].text.includes("4096"));

  // Schema validation rejects unknown event types and bad geometry.
  const badEvent = await mcpClient.callTool({
    name: "login_view_input",
    arguments: { grant, attemptId, pageId: "PAGE1", geometry: "1000x800", events: [{ type: "teleport" }] },
  });
  assert.equal(badEvent.isError, true);
  assert.ok(badEvent.content[0].text.includes("Input validation error"));

  const badGeometry = await mcpClient.callTool({
    name: "login_view_input",
    arguments: {
      grant,
      attemptId,
      pageId: "PAGE1",
      geometry: "wide x tall",
      events: [{ type: "click", x: 0.5, y: 0.5 }],
    },
  });
  assert.equal(badGeometry.isError, true);

  // A second open_login supersedes the previous view; the old grant stops working.
  const reopened = await mcpClient.callTool({ name: "open_login", arguments: {} });
  assert.equal(reopened.structuredContent.view, "shown");
  const second = reopened.structuredContent;
  assert.notEqual(second.openId, openId);
  const oldFrame = await mcpClient.callTool({ name: "login_view_frame", arguments: { grant, attemptId } });
  assert.equal(oldFrame.isError, undefined);
  assert.deepEqual(parseText(oldFrame), { access: "denied", state: "none" });

  // Logging out invalidates the open sign-in view too.
  const loggedOut = await mcpClient.callTool({ name: "auth_logout", arguments: { confirm: true } });
  assert.equal(loggedOut.isError, undefined);
  const afterLogout = await mcpClient.callTool({
    name: "login_view_attach",
    arguments: { attemptId: second.attemptId, openId: second.openId },
  });
  assert.equal(afterLogout.isError, undefined);
  assert.deepEqual(parseText(afterLogout), { access: "none" });
  assert.equal(afterLogout._meta?.[VIEW_META_KEY], undefined);
});

test("Docker runtimes explain how to sign in when the in-chat view is unavailable", async (t) => {
  const { mcpClient, runtime } = await setup(t);
  runtime.docker = true;
  runtime.mock = false;

  const open = await mcpClient.callTool({ name: "open_login", arguments: {} });
  assert.equal(open.isError, true);
  assert.equal(open._meta?.["quizlet-mcp/error"]?.code, "browser_unavailable");
  assert.match(open.content[0].text, /not visible inside the Docker container/);
  assert.match(open.content[0].text, /open_login/);

  const login = await mcpClient.callTool({ name: "auth_login", arguments: {} });
  assert.equal(login.isError, true);
  assert.equal(login._meta?.["quizlet-mcp/error"]?.code, "browser_unavailable");
  assert.match(login.content[0].text, /QUIZLET_SESSION_STORAGE=file/);
});
