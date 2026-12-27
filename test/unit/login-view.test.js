import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  GRANT_LIFETIME_MS,
  LOGIN_VIEW_URI,
  LoginViewHub,
  VIEW_META_KEY,
  loadViewerHtml,
} from "../../src/auth/login-view.js";
import { StateStore } from "../../src/state.js";

const PAGE_TARGET = {
  id: "PAGE1",
  type: "page",
  url: "https://quizlet.com/latest",
  title: "Quizlet",
  webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/PAGE1",
};

const SIGNING_IN_STATE = {
  v: 1,
  session: { authenticated: false },
  login: { attemptId: "ATTEMPT-1", status: "waiting" },
};

const SIGNING_IN_SNAP = { attemptId: "ATTEMPT-1", status: "waiting", pending: true };

const IDLE_SNAP = { attemptId: null, status: "idle", pending: false };

function hash16(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function createFakeCdp(overrides = {}) {
  const calls = [];
  const sent = [];
  let screenshotCount = 0;
  const cdp = {
    calls,
    sent,
    async readDevToolsActivePort(profileDir, options) {
      calls.push({ name: "readDevToolsActivePort", profileDir, options });
      if (overrides.portError) throw overrides.portError;
      return { port: overrides.port ?? 9333, wsPath: "/devtools/browser/fake" };
    },
    async listPageTargets(port) {
      calls.push({ name: "listPageTargets", port });
      if (overrides.targetsError) throw overrides.targetsError;
      return overrides.targets ?? [PAGE_TARGET];
    },
    async withCdpConnection(wsUrl, callback) {
      calls.push({ name: "withCdpConnection", wsUrl });
      if (overrides.connectError) throw overrides.connectError;
      const conn = {
        async send(method, params = {}) {
          sent.push({ method, params });
          if (method === "Page.captureScreenshot") {
            screenshotCount += 1;
            if (typeof overrides.screenshot === "function") {
              const custom = overrides.screenshot(screenshotCount, params);
              if (custom !== undefined) return custom;
            }
            return overrides.screenshotResult ?? { data: overrides.frameData ?? "FRAME_DATA" };
          }
          if (method === "Runtime.evaluate") {
            if (typeof overrides.evaluate === "function") return overrides.evaluate(params);
            return { result: { value: overrides.geometry ?? "1000x800" } };
          }
          if (typeof overrides.send === "function") return overrides.send(method, params);
          return {};
        },
      };
      return await callback(conn);
    },
  };
  return cdp;
}

function createStateStore(initial) {
  let state = structuredClone(initial);
  return {
    set(next) {
      state = structuredClone(next);
    },
    async get() {
      return structuredClone(state);
    },
  };
}

function createLoginManager(snap) {
  return {
    snapshot: () => (typeof snap === "function" ? snap() : snap),
  };
}

async function setupHub(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quizlet-login-view-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const viewFile = path.join(dir, "login-view.json");
  const profileDir = path.join(dir, "profile");
  const stateStore = options.stateStore ?? createStateStore(options.state ?? SIGNING_IN_STATE);
  const loginManager = options.loginManager ?? createLoginManager("snap" in options ? options.snap : SIGNING_IN_SNAP);
  const cdp = options.cdp ?? createFakeCdp(options.cdpOverrides);
  let clock = options.now ?? 1_000_000;
  const hub = new LoginViewHub({
    stateStore,
    loginManager,
    profileDir,
    viewFile,
    cdp,
    now: () => clock,
  });
  return {
    dir,
    viewFile,
    profileDir,
    stateStore,
    loginManager,
    cdp,
    hub,
    advance(ms) {
      clock += ms;
    },
  };
}

async function openAndAttach(hub, attemptId = "ATTEMPT-1") {
  const opened = await hub.open(attemptId);
  const attached = await hub.attach({ attemptId, openId: opened.openId });
  assert.equal(attached.access, "granted");
  return { openId: opened.openId, grant: attached.grant };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

test("login view constants are stable", () => {
  assert.equal(LOGIN_VIEW_URI, "ui://quizlet-mcp/login.html");
  assert.equal(VIEW_META_KEY, "quizlet-mcp/login-view");
  assert.equal(GRANT_LIFETIME_MS, 30 * 60 * 1000);
});

// ---------------------------------------------------------------------------
// open / attach
// ---------------------------------------------------------------------------

test("open persists a private record and never returns the grant", async (t) => {
  const { hub, viewFile } = await setupHub(t);

  const opened = await hub.open("attempt-1");
  assert.equal(opened.attemptId, "attempt-1");
  assert.match(opened.openId, /^[A-Za-z0-9_-]{16}$/);
  assert.deepEqual(Object.keys(opened).sort(), ["attemptId", "openId"]);

  const record = JSON.parse(await fs.readFile(viewFile, "utf8"));
  assert.equal(record.v, 1);
  assert.equal(record.attemptId, "attempt-1");
  assert.equal(record.openId, opened.openId);
  assert.match(record.grant, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(record.createdAt, 1_000_000);

  if (process.platform !== "win32") {
    const stat = await fs.stat(viewFile);
    assert.equal(stat.mode & 0o777, 0o600);
  }
});

test("attach exchanges matching ids for the grant and rejects mismatches", async (t) => {
  const { hub, viewFile } = await setupHub(t);
  const opened = await hub.open("attempt-1");
  const record = JSON.parse(await fs.readFile(viewFile, "utf8"));

  const granted = await hub.attach({ attemptId: "attempt-1", openId: opened.openId });
  assert.deepEqual(granted, {
    access: "granted",
    grant: record.grant,
    attemptId: "attempt-1",
    openId: opened.openId,
  });

  assert.deepEqual(await hub.attach({ attemptId: "attempt-1", openId: "wrong-open-id-000" }), { access: "none" });
  assert.deepEqual(await hub.attach({ attemptId: "attempt-2", openId: opened.openId }), { access: "none" });
  assert.deepEqual(await hub.attach({ attemptId: "attempt-1", openId: "" }), { access: "none" });
  assert.deepEqual(await hub.attach({ attemptId: "attempt-1" }), { access: "none" });
  assert.deepEqual(await hub.attach(), { access: "none" });
});

test("missing, corrupt, wrong-version, and superseded view records are treated as none", async (t) => {
  const { hub, viewFile } = await setupHub(t);

  assert.deepEqual(await hub.attach({ attemptId: "attempt-1", openId: "x" }), { access: "none" });
  assert.equal((await hub.frame({ grant: "x", attemptId: "attempt-1" })).access, "denied");
  assert.equal(
    (await hub.input({ grant: "x", attemptId: "attempt-1", pageId: "p", geometry: "10x10", events: [] })).input,
    "refused",
  );

  await fs.writeFile(viewFile, "{not json", "utf8");
  assert.deepEqual(await hub.attach({ attemptId: "attempt-1", openId: "x" }), { access: "none" });

  await fs.writeFile(viewFile, JSON.stringify({ v: 2, attemptId: "a", openId: "b", grant: "c", createdAt: 1 }), "utf8");
  assert.deepEqual(await hub.attach({ attemptId: "a", openId: "b" }), { access: "none" });

  const first = await openAndAttach(hub, "attempt-old");
  const second = await openAndAttach(hub, "attempt-new");
  assert.notEqual(first.grant, second.grant);
  assert.deepEqual(await hub.attach({ attemptId: "attempt-old", openId: first.openId }), { access: "none" });
  assert.equal((await hub.frame({ grant: first.grant, attemptId: "attempt-old" })).access, "denied");
  assert.equal((await hub.frame({ grant: second.grant, attemptId: "attempt-new" })).access, "full");

  await hub.clear();
  await assert.rejects(fs.access(viewFile));
  assert.deepEqual(await hub.attach({ attemptId: "attempt-new", openId: second.openId }), { access: "none" });
});

test("open validates attemptId", async (t) => {
  const { hub } = await setupHub(t);
  await assert.rejects(hub.open(""), TypeError);
  await assert.rejects(hub.open("x".repeat(65)), TypeError);
  await assert.rejects(hub.open(undefined), TypeError);
});

// ---------------------------------------------------------------------------
// expiry
// ---------------------------------------------------------------------------

test("grants expire after GRANT_LIFETIME_MS", async (t) => {
  const { hub, advance } = await setupHub(t);
  const { openId, grant } = await openAndAttach(hub);

  advance(GRANT_LIFETIME_MS);
  assert.equal((await hub.attach({ attemptId: "ATTEMPT-1", openId })).access, "granted");

  advance(1);
  assert.deepEqual(await hub.attach({ attemptId: "ATTEMPT-1", openId }), { access: "expired" });
  assert.deepEqual(await hub.frame({ grant, attemptId: "ATTEMPT-1" }), {
    access: "expired",
    state: "expired",
    frame: null,
  });
  assert.deepEqual(
    await hub.input({ grant, attemptId: "ATTEMPT-1", pageId: "PAGE1", geometry: "1000x800", events: [] }),
    {
      access: "expired",
      input: "refused",
      applied: 0,
    },
  );
  assert.deepEqual(await hub.status({ attemptId: "ATTEMPT-1" }), { access: "expired", state: "expired" });
});

// ---------------------------------------------------------------------------
// status helper
// ---------------------------------------------------------------------------

test("status reports none, expired, and live states without exposing the grant", async (t) => {
  let snap = { ...SIGNING_IN_SNAP };
  const { hub, advance, stateStore, viewFile } = await setupHub(t, { loginManager: createLoginManager(() => snap) });
  assert.deepEqual(await hub.status({ attemptId: "ATTEMPT-1" }), { access: "none", state: "none" });

  await openAndAttach(hub);
  assert.deepEqual(await hub.status({ attemptId: "ATTEMPT-1" }), { access: "full", state: "signing_in" });
  assert.deepEqual(await hub.status({ attemptId: "other" }), { access: "none", state: "none" });

  snap = { attemptId: "ATTEMPT-1", status: "authenticated", pending: false };
  stateStore.set({ session: { authenticated: true }, login: { status: "authenticated" } });
  assert.deepEqual(await hub.status({ attemptId: "ATTEMPT-1" }), { access: "full", state: "signed_in" });
  const record = JSON.parse(await fs.readFile(viewFile, "utf8"));
  assert.ok(!JSON.stringify(await hub.status({ attemptId: "ATTEMPT-1" })).includes(record.grant));

  advance(GRANT_LIFETIME_MS + 1);
  assert.deepEqual(await hub.status({ attemptId: "ATTEMPT-1" }), { access: "expired", state: "expired" });
});

// ---------------------------------------------------------------------------
// frame
// ---------------------------------------------------------------------------

test("frame denies bad or missing credentials without touching CDP", async (t) => {
  const { hub, cdp } = await setupHub(t);
  assert.deepEqual(await hub.frame({ grant: "whatever", attemptId: "ATTEMPT-1" }), {
    access: "denied",
    state: "none",
    frame: null,
  });
  assert.equal(cdp.calls.length, 0);

  const { grant } = await openAndAttach(hub);
  assert.deepEqual(await hub.frame({ grant: "wrong-grant", attemptId: "ATTEMPT-1" }), {
    access: "denied",
    state: "none",
    frame: null,
  });
  assert.deepEqual(await hub.frame({ grant, attemptId: "OTHER-ATTEMPT" }), {
    access: "denied",
    state: "none",
    frame: null,
  });
  assert.deepEqual(await hub.frame({ attemptId: "ATTEMPT-1" }), { access: "denied", state: "none", frame: null });
  assert.equal(cdp.calls.length, 0);
});

test("frame captures a Quizlet login page and skips unchanged screenshots", async (t) => {
  const { hub, cdp, profileDir } = await setupHub(t, { cdpOverrides: { geometry: "1000x800" } });
  const { grant } = await openAndAttach(hub);

  const first = await hub.frame({ grant, attemptId: "ATTEMPT-1" });
  const expectedHash = hash16("FRAME_DATA");
  assert.equal(first.access, "full");
  assert.equal(first.state, "signing_in");
  assert.equal(first.hash, expectedHash);
  assert.equal(first.pageId, "PAGE1");
  assert.equal(first.geometry, "1000x800");
  assert.deepEqual(first.frame, {
    base64: "FRAME_DATA",
    hash: expectedHash,
    geometry: "1000x800",
    pageId: "PAGE1",
  });
  assert.ok(!JSON.stringify(first).includes(grant), "frame result must never include the grant");

  assert.deepEqual(
    cdp.calls.map((call) => call.name),
    ["readDevToolsActivePort", "listPageTargets", "withCdpConnection"],
  );
  assert.equal(cdp.calls[0].profileDir, profileDir);
  assert.deepEqual(cdp.calls[0].options, { timeoutMs: 2000 });
  assert.equal(cdp.calls[1].port, 9333);
  assert.equal(cdp.calls[2].wsUrl, PAGE_TARGET.webSocketDebuggerUrl);

  assert.equal(cdp.sent.length, 2);
  assert.equal(cdp.sent[0].method, "Runtime.evaluate");
  assert.equal(cdp.sent[0].params.expression, "`${window.innerWidth}x${window.innerHeight}`");
  assert.equal(cdp.sent[0].params.returnByValue, true);
  assert.deepEqual(cdp.sent[1], {
    method: "Page.captureScreenshot",
    params: { format: "jpeg", quality: 60 },
  });

  const unchanged = await hub.frame({ grant, attemptId: "ATTEMPT-1", after: expectedHash });
  assert.deepEqual(unchanged, {
    access: "full",
    state: "signing_in",
    frame: null,
    unchanged: true,
    hash: expectedHash,
    pageId: "PAGE1",
    geometry: "1000x800",
  });
});

test("frame falls back to lower JPEG quality when the screenshot is too large", async (t) => {
  const huge = "A".repeat(768 * 1024 + 1);
  const qualities = [];
  const { hub } = await setupHub(t, {
    cdpOverrides: {
      screenshot(count, params) {
        qualities.push(params.quality);
        if (params.quality === 60) return { data: huge };
        return { data: "SMALL_FRAME" };
      },
    },
  });
  const { grant } = await openAndAttach(hub);

  const result = await hub.frame({ grant, attemptId: "ATTEMPT-1" });
  assert.deepEqual(qualities, [60, 40]);
  assert.equal(result.frame.base64, "SMALL_FRAME");
  assert.equal(result.hash, hash16("SMALL_FRAME"));

  const stillTooBig = await setupHub(t, {
    cdpOverrides: { screenshotResult: { data: huge } },
  });
  const creds = await openAndAttach(stillTooBig.hub);
  const failed = await stillTooBig.hub.frame({ grant: creds.grant, attemptId: "ATTEMPT-1" });
  assert.deepEqual(failed, { access: "full", state: "signing_in", frame: null, unavailable: true });
});

test("frame ignores non-Quizlet, non-https, and non-page targets", async (t) => {
  const badTargets = [
    { ...PAGE_TARGET, id: "EVIL1", url: "https://evilquizlet.com/login" },
    { ...PAGE_TARGET, id: "EVIL2", url: "https://quizlet.com.evil.test/login" },
    { ...PAGE_TARGET, id: "PLAIN", url: "http://quizlet.com/latest" },
    { ...PAGE_TARGET, id: "WORKER", type: "service_worker", url: "https://quizlet.com/sw.js" },
    { ...PAGE_TARGET, id: "NOWS", webSocketDebuggerUrl: "" },
    { ...PAGE_TARGET, id: "BADURL", url: "not a url" },
  ];
  const { hub, cdp } = await setupHub(t, { cdpOverrides: { targets: badTargets } });
  const { grant } = await openAndAttach(hub);

  const result = await hub.frame({ grant, attemptId: "ATTEMPT-1" });
  assert.deepEqual(result, { access: "full", state: "signing_in", frame: null, unavailable: true });
  assert.ok(!cdp.calls.some((call) => call.name === "withCdpConnection"));

  const goodTarget = {
    ...PAGE_TARGET,
    id: "GOOD",
    url: "https://quizlet.com/login",
    webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/GOOD",
  };
  const mixed = await setupHub(t, { cdpOverrides: { targets: [...badTargets, goodTarget] } });
  const creds = await openAndAttach(mixed.hub);
  const ok = await mixed.hub.frame({ grant: creds.grant, attemptId: "ATTEMPT-1" });
  assert.equal(ok.pageId, "GOOD");
  assert.equal(
    mixed.cdp.calls.find((call) => call.name === "withCdpConnection").wsUrl,
    goodTarget.webSocketDebuggerUrl,
  );
});

test("frame degrades gracefully when Chrome or CDP is unavailable", async (t) => {
  const scenarios = [
    { cdpOverrides: { portError: new Error("DevToolsActivePort did not appear") } },
    { cdpOverrides: { targets: [] } },
    { cdpOverrides: { targetsError: new Error("Failed to list Chrome targets: HTTP 503") } },
    { cdpOverrides: { connectError: new Error("CDP WebSocket connection failed") } },
    { cdpOverrides: { screenshotResult: { data: "" } } },
    { cdpOverrides: { screenshotResult: {} } },
    {
      cdpOverrides: {
        screenshot() {
          throw new Error("CDP Page.captureScreenshot timed out");
        },
      },
    },
  ];
  for (const scenario of scenarios) {
    const { hub } = await setupHub(t, scenario);
    const { grant } = await openAndAttach(hub);
    const result = await hub.frame({ grant, attemptId: "ATTEMPT-1" });
    assert.deepEqual(result, { access: "full", state: "signing_in", frame: null, unavailable: true });
  }
});

test("frame falls back to 1280x720 when geometry evaluation fails or is invalid", async (t) => {
  const invalid = await setupHub(t, { cdpOverrides: { geometry: "0x800" } });
  const a = await openAndAttach(invalid.hub);
  assert.equal((await invalid.hub.frame({ grant: a.grant, attemptId: "ATTEMPT-1" })).geometry, "1280x720");

  const throwing = await setupHub(t, {
    cdpOverrides: {
      evaluate() {
        throw new Error("Execution context was destroyed");
      },
    },
  });
  const b = await openAndAttach(throwing.hub);
  assert.equal((await throwing.hub.frame({ grant: b.grant, attemptId: "ATTEMPT-1" })).geometry, "1280x720");
});

test("frame reports signed_in, failed, timeout, and cancelled states without touching CDP", async (t) => {
  const signedIn = await setupHub(t, {
    state: { session: { authenticated: true }, login: { status: "authenticated" } },
    snap: { attemptId: "ATTEMPT-1", status: "authenticated", pending: false },
  });
  const a = await openAndAttach(signedIn.hub);
  assert.deepEqual(await signedIn.hub.frame({ grant: a.grant, attemptId: "ATTEMPT-1" }), {
    access: "full",
    state: "signed_in",
    frame: null,
  });
  assert.equal(signedIn.cdp.calls.length, 0);

  // Cross-process: this process never ran the login, so its snapshot is idle and state.json wins.
  const crossProcess = await setupHub(t, {
    state: { session: { authenticated: true }, login: { status: "authenticated" } },
    snap: IDLE_SNAP,
  });
  const b = await openAndAttach(crossProcess.hub);
  assert.deepEqual(await crossProcess.hub.frame({ grant: b.grant, attemptId: "ATTEMPT-1" }), {
    access: "full",
    state: "signed_in",
    frame: null,
  });
  assert.equal(crossProcess.cdp.calls.length, 0);

  const failed = await setupHub(t, {
    state: { session: { authenticated: false }, login: { status: "failed", reason: "Google Chrome was not found." } },
    snap: { attemptId: "ATTEMPT-1", status: "failed", pending: false, reason: "Google Chrome was not found." },
  });
  const c = await openAndAttach(failed.hub);
  assert.deepEqual(await failed.hub.frame({ grant: c.grant, attemptId: "ATTEMPT-1" }), {
    access: "full",
    state: "failed",
    frame: null,
    reason: "Google Chrome was not found.",
  });
  assert.equal(failed.cdp.calls.length, 0);

  const timedOut = await setupHub(t, {
    state: {
      session: { authenticated: false },
      login: { status: "timeout", reason: "Timed out waiting for Quizlet sign-in." },
    },
    snap: IDLE_SNAP,
  });
  const d = await openAndAttach(timedOut.hub);
  assert.deepEqual(await timedOut.hub.frame({ grant: d.grant, attemptId: "ATTEMPT-1" }), {
    access: "full",
    state: "timeout",
    frame: null,
    reason: "Timed out waiting for Quizlet sign-in.",
  });
  assert.equal(timedOut.cdp.calls.length, 0);

  const cancelled = await setupHub(t, {
    state: { session: { authenticated: false }, login: { status: "cancelled", reason: "Login cancelled." } },
    snap: IDLE_SNAP,
  });
  const e = await openAndAttach(cancelled.hub);
  assert.deepEqual(await cancelled.hub.frame({ grant: e.grant, attemptId: "ATTEMPT-1" }), {
    access: "full",
    state: "cancelled",
    frame: null,
    reason: "Login cancelled.",
  });
  assert.equal(cancelled.cdp.calls.length, 0);
});

test("two hub instances sharing state, viewFile, and profileDir hand off an open sign-in", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quizlet-login-view-handoff-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "state.json");
  const viewFile = path.join(dir, "login-view.json");
  const profileDir = path.join(dir, "profile");
  const cdp = createFakeCdp();

  // Process A handles the model-side login and open_login; process B serves the view calls.
  // Both read/write the same state.json and login-view.json, but B's LoginManager is fresh (idle).
  const writerState = new StateStore(stateFile);
  const readerState = new StateStore(stateFile);
  await writerState.update({ login: { attemptId: "ATTEMPT-1", status: "waiting" } });
  const writerHub = new LoginViewHub({
    stateStore: writerState,
    loginManager: createLoginManager({ attemptId: "ATTEMPT-1", status: "waiting", pending: true }),
    profileDir,
    viewFile,
    cdp,
  });
  const readerHub = new LoginViewHub({
    stateStore: readerState,
    loginManager: createLoginManager(IDLE_SNAP),
    profileDir,
    viewFile,
    cdp,
  });

  const opened = await writerHub.open("ATTEMPT-1");
  const attached = await readerHub.attach({ attemptId: "ATTEMPT-1", openId: opened.openId });
  assert.equal(attached.access, "granted");

  const first = await readerHub.frame({ grant: attached.grant, attemptId: "ATTEMPT-1" });
  assert.equal(first.access, "full");
  assert.equal(first.state, "signing_in");
  assert.equal(first.frame.base64, "FRAME_DATA");
  assert.equal(first.pageId, "PAGE1");

  const click = [{ type: "click", x: 0.5, y: 0.5 }];
  assert.deepEqual(
    await readerHub.input({
      grant: attached.grant,
      attemptId: "ATTEMPT-1",
      pageId: first.pageId,
      geometry: first.geometry,
      events: click,
    }),
    { access: "full", state: "signing_in", input: "applied", applied: 1 },
  );

  // Process A finishes the login and persists the authenticated state shared on disk.
  await writerState.update({
    session: { authenticated: true },
    login: { attemptId: "ATTEMPT-1", status: "authenticated", reason: null },
  });
  assert.deepEqual(await readerHub.frame({ grant: attached.grant, attemptId: "ATTEMPT-1" }), {
    access: "full",
    state: "signed_in",
    frame: null,
  });
  assert.deepEqual(
    await readerHub.input({
      grant: attached.grant,
      attemptId: "ATTEMPT-1",
      pageId: first.pageId,
      geometry: first.geometry,
      events: click,
    }),
    { access: "full", state: "signed_in", input: "refused", applied: 0 },
  );
});

test("an older authenticated session does not mask a new sign-in attempt in progress", async (t) => {
  const { hub } = await setupHub(t, {
    state: { session: { authenticated: true }, login: { status: "waiting" } },
    snap: SIGNING_IN_SNAP,
  });
  const { grant } = await openAndAttach(hub);
  const result = await hub.frame({ grant, attemptId: "ATTEMPT-1" });
  assert.equal(result.state, "signing_in");
  assert.equal(result.frame.base64, "FRAME_DATA");
});

test("frame treats validating and missing snapshots as signing_in", async (t) => {
  const validating = await setupHub(t, {
    state: { session: { authenticated: false }, login: { status: "validating" } },
    snap: { attemptId: "ATTEMPT-1", status: "validating", pending: false },
  });
  const a = await openAndAttach(validating.hub);
  assert.equal((await validating.hub.frame({ grant: a.grant, attemptId: "ATTEMPT-1" })).state, "signing_in");

  const noSnapshot = await setupHub(t, {
    state: { session: {}, login: {} },
    snap: null,
  });
  const b = await openAndAttach(noSnapshot.hub);
  assert.equal((await noSnapshot.hub.frame({ grant: b.grant, attemptId: "ATTEMPT-1" })).state, "signing_in");
});

// ---------------------------------------------------------------------------
// input
// ---------------------------------------------------------------------------

test("input replays click, wheel, key, type, and paste events over CDP", async (t) => {
  const { hub, cdp } = await setupHub(t);
  const { grant } = await openAndAttach(hub);

  const events = [
    { type: "click", x: 0.5, y: 0.25 },
    { type: "click", x: 2, y: -1, button: "right" },
    { type: "wheel", x: 0.1, y: 0.2, dy: 240 },
    { type: "key", key: "Enter", modifiers: ["Shift"] },
    { type: "key", key: "a", modifiers: ["Control"] },
    { type: "key", key: "b" },
    { type: "key", key: "ArrowLeft" },
    { type: "key", key: "1" },
    { type: "type", text: "hello" },
    { type: "paste", text: "world" },
  ];
  const result = await hub.input({ grant, attemptId: "ATTEMPT-1", pageId: "PAGE1", geometry: "1000x800", events });

  assert.deepEqual(result, { access: "full", state: "signing_in", input: "applied", applied: events.length });
  assert.ok(!JSON.stringify(result).includes(grant));
  assert.ok(
    !cdp.calls.some((call) => call.name === "withCdpConnection" && call.wsUrl !== PAGE_TARGET.webSocketDebuggerUrl),
  );

  assert.deepEqual(cdp.sent, [
    {
      method: "Input.dispatchMouseEvent",
      params: { type: "mousePressed", x: 500, y: 200, button: "left", clickCount: 1 },
    },
    {
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseReleased", x: 500, y: 200, button: "left", clickCount: 1 },
    },
    {
      method: "Input.dispatchMouseEvent",
      params: { type: "mousePressed", x: 1000, y: 0, button: "right", clickCount: 1 },
    },
    {
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseReleased", x: 1000, y: 0, button: "right", clickCount: 1 },
    },
    { method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: 100, y: 160, deltaX: 0, deltaY: 240 } },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8 },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8 },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "rawKeyDown", key: "b", code: "KeyB", windowsVirtualKeyCode: 66, modifiers: 0 },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: {
        type: "char",
        text: "b",
        unmodifiedText: "b",
        key: "b",
        code: "KeyB",
        windowsVirtualKeyCode: 66,
        modifiers: 0,
      },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "keyUp", key: "b", code: "KeyB", windowsVirtualKeyCode: 66, modifiers: 0 },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "rawKeyDown", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, modifiers: 0 },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, modifiers: 0 },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "rawKeyDown", key: "1", code: "1", windowsVirtualKeyCode: 49, modifiers: 0 },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: {
        type: "char",
        text: "1",
        unmodifiedText: "1",
        key: "1",
        code: "1",
        windowsVirtualKeyCode: 49,
        modifiers: 0,
      },
    },
    {
      method: "Input.dispatchKeyEvent",
      params: { type: "keyUp", key: "1", code: "1", windowsVirtualKeyCode: 49, modifiers: 0 },
    },
    { method: "Input.insertText", params: { text: "hello" } },
    { method: "Input.insertText", params: { text: "world" } },
  ]);
});

test("input refuses bad credentials, expired grants, and non-signing_in states", async (t) => {
  const { hub, cdp } = await setupHub(t);
  const { grant } = await openAndAttach(hub);
  const base = { pageId: "PAGE1", geometry: "1000x800", events: [{ type: "click", x: 0.5, y: 0.5 }] };

  assert.deepEqual(await hub.input({ ...base, grant: "wrong", attemptId: "ATTEMPT-1" }), {
    access: "denied",
    input: "refused",
    applied: 0,
  });
  assert.deepEqual(await hub.input({ ...base, grant, attemptId: "OTHER" }), {
    access: "denied",
    input: "refused",
    applied: 0,
  });
  assert.deepEqual(await hub.input({ ...base, attemptId: "ATTEMPT-1" }), {
    access: "denied",
    input: "refused",
    applied: 0,
  });
  assert.equal(cdp.calls.length, 0);

  const signedIn = await setupHub(t, {
    state: { session: { authenticated: true }, login: { status: "authenticated" } },
    snap: { attemptId: "ATTEMPT-1", status: "authenticated", pending: false },
  });
  const creds = await openAndAttach(signedIn.hub);
  assert.deepEqual(await signedIn.hub.input({ ...base, grant: creds.grant, attemptId: "ATTEMPT-1" }), {
    access: "full",
    state: "signed_in",
    input: "refused",
    applied: 0,
  });
  assert.equal(signedIn.cdp.calls.length, 0);

  const failed = await setupHub(t, {
    state: { session: { authenticated: false }, login: { status: "failed", reason: "boom" } },
    snap: { attemptId: "ATTEMPT-1", status: "failed", pending: false, reason: "boom" },
  });
  const failedCreds = await openAndAttach(failed.hub);
  assert.deepEqual(await failed.hub.input({ ...base, grant: failedCreds.grant, attemptId: "ATTEMPT-1" }), {
    access: "full",
    state: "failed",
    input: "refused",
    applied: 0,
  });
  assert.equal(failed.cdp.calls.length, 0);
});

test("input refuses stale page ids, bad geometry, and oversized batches", async (t) => {
  const { hub, cdp } = await setupHub(t);
  const { grant } = await openAndAttach(hub);
  const click = [{ type: "click", x: 0.5, y: 0.5 }];
  const refused = { access: "full", state: "signing_in", input: "refused", applied: 0 };

  assert.deepEqual(
    await hub.input({ grant, attemptId: "ATTEMPT-1", pageId: "STALE", geometry: "1000x800", events: click }),
    refused,
  );
  for (const geometry of ["", "abc", "1000", "0x800", "1000x0", "1000x800x1", "100000x800", undefined]) {
    assert.deepEqual(
      await hub.input({ grant, attemptId: "ATTEMPT-1", pageId: "PAGE1", geometry, events: click }),
      refused,
    );
  }
  assert.deepEqual(
    await hub.input({ grant, attemptId: "ATTEMPT-1", pageId: "", geometry: "1000x800", events: click }),
    refused,
  );
  assert.deepEqual(
    await hub.input({ grant, attemptId: "ATTEMPT-1", pageId: "PAGE1", geometry: "1000x800", events: [] }),
    refused,
  );
  const tooMany = Array.from({ length: 65 }, () => ({ type: "wheel", x: 0.5, y: 0.5, dy: 10 }));
  assert.deepEqual(
    await hub.input({ grant, attemptId: "ATTEMPT-1", pageId: "PAGE1", geometry: "1000x800", events: tooMany }),
    refused,
  );
  const tooMuchText = [
    { type: "type", text: "a".repeat(3000) },
    { type: "paste", text: "b".repeat(2000) },
  ];
  assert.deepEqual(
    await hub.input({ grant, attemptId: "ATTEMPT-1", pageId: "PAGE1", geometry: "1000x800", events: tooMuchText }),
    refused,
  );
  assert.ok(!cdp.calls.some((call) => call.name === "withCdpConnection"));

  const evil = await setupHub(t, {
    cdpOverrides: { targets: [{ ...PAGE_TARGET, url: "https://evilquizlet.com/phish" }] },
  });
  const evilCreds = await openAndAttach(evil.hub);
  assert.deepEqual(
    await evil.hub.input({
      grant: evilCreds.grant,
      attemptId: "ATTEMPT-1",
      pageId: "PAGE1",
      geometry: "1000x800",
      events: click,
    }),
    refused,
  );
  assert.ok(!evil.cdp.calls.some((call) => call.name === "withCdpConnection"));
});

test("input defensively skips unknown events and counts only applied ones", async (t) => {
  const { hub, cdp } = await setupHub(t);
  const { grant } = await openAndAttach(hub);
  const events = [
    { type: "bogus" },
    null,
    { type: "click", x: "nope", y: 0.5 },
    { type: "click", x: 0.5, y: 0.5, button: "back" },
    { type: "wheel", x: 0.5, y: 0.5, dy: Number.NaN },
    { type: "key", key: "NotARealKey" },
    { type: "key", key: "" },
    { type: "key", key: "x".repeat(17) },
    { type: "key", key: "a", modifiers: ["Super"] },
    { type: "type", text: "" },
    { type: "paste", text: 123 },
    { type: "type", text: "ok" },
  ];
  const result = await hub.input({ grant, attemptId: "ATTEMPT-1", pageId: "PAGE1", geometry: "1000x800", events });
  assert.deepEqual(result, { access: "full", state: "signing_in", input: "applied", applied: 1 });
  assert.deepEqual(cdp.sent, [{ method: "Input.insertText", params: { text: "ok" } }]);
});

test("input reports refused when CDP fails", async (t) => {
  const { hub } = await setupHub(t, {
    cdpOverrides: {
      send(method) {
        if (method === "Input.dispatchMouseEvent") throw new Error("CDP Input.dispatchMouseEvent timed out");
        return undefined;
      },
    },
  });
  const { grant } = await openAndAttach(hub);
  const result = await hub.input({
    grant,
    attemptId: "ATTEMPT-1",
    pageId: "PAGE1",
    geometry: "1000x800",
    events: [{ type: "click", x: 0.5, y: 0.5 }],
  });
  assert.deepEqual(result, { access: "full", state: "signing_in", input: "refused", applied: 0 });

  const noChrome = await setupHub(t, { cdpOverrides: { portError: new Error("no port") } });
  const creds = await openAndAttach(noChrome.hub);
  assert.deepEqual(
    await noChrome.hub.input({
      grant: creds.grant,
      attemptId: "ATTEMPT-1",
      pageId: "PAGE1",
      geometry: "1000x800",
      events: [{ type: "click", x: 0.5, y: 0.5 }],
    }),
    { access: "full", state: "signing_in", input: "refused", applied: 0 },
  );
});

// ---------------------------------------------------------------------------
// loadViewerHtml
// ---------------------------------------------------------------------------

test("loadViewerHtml inlines the ext-apps bundle and keeps the view script", () => {
  const html = loadViewerHtml();
  assert.equal(typeof html, "string");
  assert.ok(html.length > 300_000, "expected the inlined client bundle");
  assert.ok(!html.includes("<!--EXT_APPS_SDK-->"), "placeholder must be replaced");
  assert.ok(html.includes("globalThis.quizletLoginSdk"));
  assert.ok(html.includes('<script type="module">'));

  const sdkSource = readFileSync(
    fileURLToPath(import.meta.resolve("@modelcontextprotocol/ext-apps/app-with-deps")),
    "utf8",
  );
  const alias = sdkSource.match(/export\s*\{[^}]*?([A-Za-z0-9_$]+)\s+as\s+App\s*\}\s*;?\s*$/);
  assert.ok(alias, "ext-apps bundle should export App under an alias");
  assert.ok(html.includes(`globalThis.quizletLoginSdk = Object.freeze({ App: ${alias[1]} });`));
  assert.ok(!html.includes("as App};"), "the trailing export statement must be stripped");

  const sdkPos = html.indexOf("globalThis.quizletLoginSdk = Object.freeze");
  const viewPos = html.indexOf("const sdk = globalThis.quizletLoginSdk");
  assert.ok(sdkPos > 0 && viewPos > sdkPos, "SDK script must come before the view script");

  for (const needle of ["login_view_attach", "login_view_frame", "login_view_input", "quizlet-mcp/login-view"]) {
    assert.ok(html.includes(needle), `view HTML should reference ${needle}`);
  }
  const statusPos = html.indexOf('id="status"');
  const screenPos = html.indexOf('id="screen"');
  const hintPos = html.indexOf('id="hint"');
  assert.ok(statusPos > 0 && statusPos < screenPos && screenPos < hintPos, "DOM order: status, screen, hint");

  assert.equal(loadViewerHtml(), html, "result should be cached");
});

test("frame and input refuse a view opened for a different login attempt", async (t) => {
  const { hub } = await setupHub(t, {
    state: { session: { authenticated: false }, login: { attemptId: "OTHER-ATTEMPT", status: "waiting" } },
    snap: { attemptId: "OTHER-ATTEMPT", status: "waiting", pending: true },
  });
  const { grant } = await openAndAttach(hub, "ATTEMPT-1");
  const frame = await hub.frame({ grant, attemptId: "ATTEMPT-1" });
  assert.equal(frame.state, "cancelled");
  assert.equal(frame.frame, null);
  assert.match(frame.reason, /no longer active/i);
  const input = await hub.input({
    grant,
    attemptId: "ATTEMPT-1",
    pageId: "p",
    geometry: "100x100",
    events: [{ type: "key", key: "Enter" }],
  });
  assert.equal(input.input, "refused");
  assert.equal(input.applied, 0);
});
