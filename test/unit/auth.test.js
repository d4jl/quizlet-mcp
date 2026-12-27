import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ErrorCode, QuizletError } from "../../src/errors.js";
import {
  FileSessionStore,
  KeyringSessionStore,
  MemorySessionStore,
  createSessionStore,
  isKeyringAvailable,
  splitKeyringPayload,
} from "../../src/auth/session-store.js";
import {
  CdpConnection,
  listPageTargets,
  readDevToolsActivePort,
  safeDevToolsWebSocketUrl,
  withCdpConnection,
} from "../../src/auth/cdp.js";
import {
  CHROME_SIGN_IN_FLAGS,
  DOCKER_CHROME_FLAGS,
  chromeLaunchArgs,
  closeChrome,
  findChromePath,
  isProcessAlive,
  isQuizletHostname,
} from "../../src/auth/browser.js";
import { LoginManager } from "../../src/auth/login-manager.js";

function sampleSession(overrides = {}) {
  return {
    v: 1,
    cookie: "qltj=old.jwt.token; qtkn=old-token",
    userAgent: "OldUA",
    securityToken: "old-token",
    savedAt: "2026-12-27T00:00:00.000Z",
    validatedAt: null,
    userId: 999,
    ...overrides,
  };
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function makeTempDir(t, prefix = "quizlet-auth-test-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function createFakeWebSocket(handler) {
  return class FakeWebSocket extends EventTarget {
    static instances = [];
    constructor(url) {
      super();
      this.url = url;
      this.closed = false;
      this.sent = [];
      FakeWebSocket.instances.push(this);
      queueMicrotask(() => {
        if (!this.closed) this.dispatchEvent(new Event("open"));
      });
    }
    send(raw) {
      const message = JSON.parse(raw);
      this.sent.push(message);
      if (handler) handler(this, message);
    }
    receive(message) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.dispatchEvent(new Event("close"));
    }
  };
}

// ---------------------------------------------------------------------------
// session-store
// ---------------------------------------------------------------------------

test("FileSessionStore writes, reads, clears, and tolerates corrupt files", async (t) => {
  const dir = await makeTempDir(t, "quizlet-session-test-");
  const filePath = path.join(dir, "nested", "session.json");
  const store = new FileSessionStore(filePath);

  assert.equal(store.backend, "file");
  assert.equal(await store.get(), null);

  const session = sampleSession();
  await store.set(session);
  assert.deepEqual(await store.get(), session);
  assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), session);

  // No temp files left behind after the atomic rename.
  const entries = await fs.readdir(path.dirname(filePath));
  assert.deepEqual(
    entries.filter((name) => name.endsWith(".tmp")),
    [],
  );

  // Overwriting an existing session works (rename over existing file).
  const updated = { ...session, securityToken: "new-token", validatedAt: "2026-12-27T01:02:03.000Z" };
  await store.set(updated);
  assert.deepEqual(await store.get(), updated);

  if (process.platform !== "win32") {
    assert.equal((await fs.stat(filePath)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(path.dirname(filePath))).mode & 0o777, 0o700);
  }

  await store.clear();
  assert.equal(await store.get(), null);
  await store.clear(); // idempotent

  await fs.writeFile(filePath, "{not valid json", "utf8");
  assert.equal(await store.get(), null);
  await fs.writeFile(filePath, "[]", "utf8");
  assert.equal(await store.get(), null);
});

test("MemorySessionStore deep-clones sessions and clears", async () => {
  const store = new MemorySessionStore();
  assert.equal(store.backend, "memory");
  assert.equal(await store.get(), null);

  const input = sampleSession();
  await store.set(input);
  input.securityToken = "mutated-input";

  const first = await store.get();
  assert.equal(first.securityToken, "old-token");
  first.cookie = "mutated-output";
  assert.equal((await store.get()).cookie, sampleSession().cookie);

  await store.clear();
  assert.equal(await store.get(), null);

  const seeded = new MemorySessionStore(sampleSession({ securityToken: "seeded" }));
  const read = await seeded.get();
  assert.equal(read.securityToken, "seeded");
  read.userId = 1;
  assert.equal((await seeded.get()).userId, 999);
});

test("createSessionStore picks a backend without reading or writing stored sessions", async (t) => {
  const dir = await makeTempDir(t, "quizlet-session-test-");
  const sessionFile = path.join(dir, "session.json");

  const fileStore = await createSessionStore({ sessionFile, storage: "file" });
  assert.ok(fileStore instanceof FileSessionStore);
  assert.equal(fileStore.backend, "file");
  assert.equal(await pathExists(sessionFile), false);

  const keyringAvailable = await isKeyringAvailable();
  const autoStore = await createSessionStore({ sessionFile, storage: "auto" });
  assert.equal(autoStore.backend, keyringAvailable ? "keyring" : "file");
  assert.equal(await pathExists(sessionFile), false);

  if (!keyringAvailable) {
    await assert.rejects(createSessionStore({ sessionFile, storage: "keyring" }), (error) => {
      assert.ok(error instanceof QuizletError);
      assert.equal(error.code, ErrorCode.INTERNAL);
      assert.match(error.message, /OS keyring is not available; set QUIZLET_SESSION_STORAGE=file/);
      return true;
    });
  } else {
    // Store construction is lazy: it must not touch the OS credential store.
    const keyringStore = await createSessionStore({ sessionFile, storage: "keyring" });
    assert.equal(keyringStore.backend, "keyring");
    assert.equal(await pathExists(sessionFile), false);
  }

  assert.equal(new KeyringSessionStore().backend, "keyring");
});

class FakeKeyring {
  constructor({ maxChars = 1280 } = {}) {
    this.maxChars = maxChars;
    this.entries = new Map();
    this.reject = null;
  }

  open(account) {
    const keyring = this;
    return {
      async getPassword() {
        return keyring.entries.has(account) ? keyring.entries.get(account) : null;
      },
      async setPassword(value) {
        if (keyring.reject && keyring.reject(account, value)) throw new Error("simulated keyring write failure");
        if (value.length > keyring.maxChars) {
          throw new Error(
            `Value of 'password encoded as UTF-16' is longer than the platform limit of ${keyring.maxChars * 2} chars`,
          );
        }
        keyring.entries.set(account, value);
      },
      async deletePassword() {
        return keyring.entries.delete(account);
      },
    };
  }
}

test("splitKeyringPayload respects the chunk size and keeps surrogate pairs together", () => {
  const text = `${"a".repeat(9)}${"😀".repeat(3)}${"b".repeat(30)}`;
  const chunks = splitKeyringPayload(text, 10);
  assert.ok(chunks.length >= 5);
  assert.ok(chunks.every((chunk) => chunk.length <= 10));
  assert.equal(chunks.join(""), text);
  assert.ok(chunks.every((chunk) => !/[\uD800-\uDBFF]$/.test(chunk)));
});

test("KeyringSessionStore splits sessions that exceed the platform password limit", async () => {
  const fake = new FakeKeyring();
  const store = new KeyringSessionStore({ openEntry: (account) => fake.open(account) });
  const cookie = Array.from({ length: 60 }, (_, i) => `c${i}=${"x".repeat(120)}`).join("; ");
  const session = sampleSession({ cookie, securityToken: "tok" });
  assert.ok(JSON.stringify(session).length > 5000);

  await store.set(session);
  assert.ok([...fake.entries.values()].every((value) => value.length <= 1280));
  const manifest = JSON.parse(fake.entries.get("session"));
  assert.equal(manifest.v, 2);
  assert.ok(manifest.chunks >= 5);
  assert.deepEqual(await store.get(), session);

  // Replacing a chunked session with a small one returns to the single-entry format and removes chunks.
  const small = sampleSession({ securityToken: "small" });
  await store.set(small);
  assert.deepEqual([...fake.entries.keys()], ["session"]);
  assert.deepEqual(await store.get(), small);

  // A chunked session can replace a small one, and clear removes the manifest and every chunk.
  await store.set(session);
  assert.ok(fake.entries.size > 1);
  await store.clear();
  assert.equal(fake.entries.size, 0);
  assert.equal(await store.get(), null);
});

test("KeyringSessionStore keeps the previous session when a chunk write fails and tolerates legacy entries", async () => {
  const fake = new FakeKeyring();
  const store = new KeyringSessionStore({ openEntry: (account) => fake.open(account) });
  const first = sampleSession({ securityToken: "first" });
  await store.set(first);
  assert.deepEqual(await store.get(), first);

  let chunkWrites = 0;
  fake.reject = (account) => {
    if (!account.startsWith("session:")) return false;
    chunkWrites += 1;
    return chunkWrites === 3;
  };
  const big = sampleSession({ cookie: `qltj=${"y".repeat(7000)}`, securityToken: "big" });
  await assert.rejects(store.set(big), /Failed to save session to OS keyring: simulated keyring write failure/);
  assert.deepEqual(await store.get(), first);
  assert.deepEqual([...fake.entries.keys()], ["session"]);

  // Legacy single-entry sessions written by older versions remain readable.
  fake.reject = null;
  fake.entries.set("session", JSON.stringify(big));
  assert.deepEqual(await store.get(), big);

  // A missing chunk reads as no session instead of returning a partial value.
  await store.set(first);
  await store.set(big);
  const manifest = JSON.parse(fake.entries.get("session"));
  fake.entries.delete(`session:${manifest.generation}:1`);
  assert.equal(await store.get(), null);
});

// ---------------------------------------------------------------------------
// cdp
// ---------------------------------------------------------------------------

test("readDevToolsActivePort polls until the file appears", async (t) => {
  const dir = await makeTempDir(t, "quizlet-cdp-test-");
  const timer = setTimeout(() => {
    fs.writeFile(path.join(dir, "DevToolsActivePort"), "9333\n/devtools/browser/abc-123\n").catch(() => {});
  }, 100);
  t.after(() => clearTimeout(timer));

  const result = await readDevToolsActivePort(dir, { timeoutMs: 2000, pollMs: 20 });
  assert.deepEqual(result, { port: 9333, wsPath: "/devtools/browser/abc-123" });
});

test("readDevToolsActivePort rejects on timeout", async (t) => {
  const dir = await makeTempDir(t, "quizlet-cdp-test-");
  await assert.rejects(readDevToolsActivePort(dir, { timeoutMs: 120, pollMs: 20 }), {
    message: "DevToolsActivePort did not appear",
  });
});

test("listPageTargets fetches /json/list and normalizes the response", async () => {
  let calledUrl = null;
  let calledInit = null;
  const fetchImpl = async (url, init) => {
    calledUrl = url;
    calledInit = init;
    return {
      ok: true,
      status: 200,
      json: async () => [
        {
          id: "page-1",
          type: "page",
          url: "https://quizlet.com/latest",
          title: "Quizlet",
          webSocketDebuggerUrl: "ws://127.0.0.1:5555/devtools/page/page-1",
          extraField: "ignored",
        },
      ],
    };
  };

  const targets = await listPageTargets(5555, { fetchImpl, timeoutMs: 1000 });
  assert.equal(calledUrl, "http://127.0.0.1:5555/json/list");
  assert.ok(calledInit.signal instanceof AbortSignal);
  assert.deepEqual(targets, [
    {
      id: "page-1",
      type: "page",
      url: "https://quizlet.com/latest",
      title: "Quizlet",
      webSocketDebuggerUrl: "ws://127.0.0.1:5555/devtools/page/page-1",
    },
  ]);
});

test("listPageTargets rejects on non-ok responses and fetch errors", async () => {
  await assert.rejects(
    listPageTargets(5555, { fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) }),
    /Failed to list Chrome targets: HTTP 503/,
  );
  await assert.rejects(
    listPageTargets(5555, {
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:5555");
      },
    }),
    /Failed to list Chrome targets: connect ECONNREFUSED/,
  );
});

test("CdpConnection resolves send results, delivers events, and ignores unmatched ids", async () => {
  const FakeWebSocket = createFakeWebSocket((ws, message) => {
    ws.receive({
      id: message.id,
      result: { echo: message.method, params: message.params, sessionId: message.sessionId },
    });
  });
  const conn = await CdpConnection.connect("ws://127.0.0.1:5555/devtools/page/1", {
    WebSocketImpl: FakeWebSocket,
    timeoutMs: 500,
  });
  const events = [];
  const unsubscribe = conn.onEvent((message) => events.push(message));

  const result = await conn.send("Runtime.evaluate", { expression: "1 + 1", returnByValue: true });
  assert.deepEqual(result, {
    echo: "Runtime.evaluate",
    params: { expression: "1 + 1", returnByValue: true },
  });

  const ws = FakeWebSocket.instances[0];
  assert.equal(ws.url, "ws://127.0.0.1:5555/devtools/page/1");
  assert.equal(ws.sent[0].id, 1);
  assert.equal(ws.sent[0].method, "Runtime.evaluate");
  assert.equal("sessionId" in ws.sent[0], false);

  const withSession = await conn.send("Runtime.evaluate", {}, "session-abc");
  assert.equal(withSession.sessionId, "session-abc");
  assert.equal(ws.sent[1].id, 2);

  // Unmatched response ids are ignored without breaking the connection.
  ws.receive({ id: 9999, result: { bogus: true } });
  ws.receive({ id: 9999, error: { message: "ignored" } });

  // Protocol events are delivered to listeners; listener errors do not break the socket.
  conn.onEvent(() => {
    throw new Error("listener boom");
  });
  ws.receive({ method: "Page.loadEventFired", params: { timestamp: 123 } });
  assert.equal(events.length, 1);
  assert.equal(events[0].method, "Page.loadEventFired");
  assert.deepEqual(events[0].params, { timestamp: 123 });

  unsubscribe();
  ws.receive({ method: "Page.frameNavigated", params: {} });
  assert.equal(events.length, 1);

  await conn.close();
  assert.equal(ws.closed, true);
  await conn.close(); // already closed: resolves cleanly
  await assert.rejects(conn.send("Runtime.evaluate"), /CDP connection is closed/);
});

test("CdpConnection rejects on CDP errors and send timeouts", async () => {
  const FakeWebSocket = createFakeWebSocket((ws, message) => {
    if (message.method === "FailPlease") {
      ws.receive({ id: message.id, error: { code: -32000, message: "boom" } });
    }
    // Other methods never receive a response.
  });
  const conn = await CdpConnection.connect("ws://127.0.0.1:5555/devtools/page/1", {
    WebSocketImpl: FakeWebSocket,
    timeoutMs: 60,
  });

  await assert.rejects(conn.send("FailPlease"), { message: "boom" });
  await assert.rejects(conn.send("NeverReplies"), { message: "CDP NeverReplies timed out" });
  await conn.close();
});

test("CdpConnection.close rejects in-flight requests exactly once", async () => {
  const FakeWebSocket = createFakeWebSocket(() => {});
  const conn = await CdpConnection.connect("ws://127.0.0.1:5555/devtools/page/1", {
    WebSocketImpl: FakeWebSocket,
    timeoutMs: 5000,
  });
  const ws = FakeWebSocket.instances[0];

  const pending = conn.send("Runtime.evaluate");
  const assertion = assert.rejects(pending, /CDP connection closed/);
  await conn.close();
  await assertion;
  await conn.close();
  assert.equal(ws.closed, true);
});

test("CdpConnection.connect rejects when the socket never opens", async () => {
  class NeverOpenWebSocket extends EventTarget {
    constructor() {
      super();
      this.closed = false;
    }
    close() {
      this.closed = true;
    }
  }
  await assert.rejects(
    CdpConnection.connect("ws://127.0.0.1:1/devtools/page/1", { WebSocketImpl: NeverOpenWebSocket, timeoutMs: 40 }),
    /CDP WebSocket connection timed out/,
  );
});

test("withCdpConnection closes the socket and preserves callback errors", async () => {
  const FakeWebSocket = createFakeWebSocket((ws, message) => {
    ws.receive({ id: message.id, result: { ok: true } });
  });

  const value = await withCdpConnection(
    "ws://127.0.0.1:5555/devtools/page/1",
    async (conn) => {
      const result = await conn.send("Browser.getVersion");
      assert.deepEqual(result, { ok: true });
      return "done";
    },
    { WebSocketImpl: FakeWebSocket, timeoutMs: 500 },
  );
  assert.equal(value, "done");
  assert.equal(FakeWebSocket.instances[0].closed, true);

  await assert.rejects(
    withCdpConnection(
      "ws://127.0.0.1:5555/devtools/page/2",
      async () => {
        throw new Error("callback boom");
      },
      { WebSocketImpl: FakeWebSocket, timeoutMs: 500 },
    ),
    { message: "callback boom" },
  );
  assert.equal(FakeWebSocket.instances[1].closed, true);
});

// ---------------------------------------------------------------------------
// browser
// ---------------------------------------------------------------------------

test("isQuizletHostname accepts only quizlet.com and its subdomains", () => {
  for (const host of ["quizlet.com", "www.quizlet.com", "o.quizlet.com", "WWW.Quizlet.COM"]) {
    assert.equal(isQuizletHostname(host), true, host);
  }
  for (const host of [
    "evilquizlet.com",
    "quizlet.com.evil.test",
    "quizlet.com.evil",
    "notquizlet.com",
    "quizlet.com.",
    "",
    "quizlet.com:443",
  ]) {
    assert.equal(isQuizletHostname(host), false, host);
  }
});

test("findChromePath prefers explicitPath, then env vars, then platform candidates", async () => {
  const explicit = "/custom/google-chrome";
  const quizletEnv = "/env/quizlet-chrome";
  const chromeEnv = "/env/chrome";
  const env = { QUIZLET_CHROME_PATH: quizletEnv, CHROME_PATH: chromeEnv };

  const explicitFound = await findChromePath({
    explicitPath: explicit,
    env,
    exists: async (candidate) => candidate === explicit || candidate === quizletEnv || candidate === chromeEnv,
  });
  assert.equal(explicitFound, explicit);

  const quizletEnvFound = await findChromePath({
    env,
    exists: async (candidate) => candidate === quizletEnv || candidate === chromeEnv,
  });
  assert.equal(quizletEnvFound, quizletEnv);

  const chromeEnvFound = await findChromePath({
    env: { CHROME_PATH: chromeEnv },
    exists: async (candidate) => candidate === chromeEnv,
  });
  assert.equal(chromeEnvFound, chromeEnv);

  const platformFound = await findChromePath({ env: {}, exists: async () => true });
  assert.equal(typeof platformFound, "string");
  assert.ok(platformFound.length > 0);
});

test("findChromePath throws browser_unavailable when Chrome cannot be found", async () => {
  await assert.rejects(
    findChromePath({
      env: { QUIZLET_CHROME_PATH: "/missing/quizlet-chrome", CHROME_PATH: "/missing/chrome" },
      exists: async () => false,
    }),
    (error) => {
      assert.ok(error instanceof QuizletError);
      assert.equal(error.code, ErrorCode.BROWSER_UNAVAILABLE);
      assert.equal(error.message, "Google Chrome was not found. Install Chrome or set QUIZLET_CHROME_PATH.");
      return true;
    },
  );
});

test("sign-in Chrome flags keep navigator.webdriver false for Cloudflare challenges", () => {
  assert.ok(CHROME_SIGN_IN_FLAGS.includes("--remote-debugging-port=0"));
  assert.ok(CHROME_SIGN_IN_FLAGS.includes("--disable-blink-features=AutomationControlled"));
  assert.ok(!CHROME_SIGN_IN_FLAGS.includes("--enable-automation"));
  assert.ok(!CHROME_SIGN_IN_FLAGS.some((flag) => flag.startsWith("--headless")));
});

test("chromeLaunchArgs adds container flags only when QUIZLET_DOCKER is set", () => {
  const hostArgs = chromeLaunchArgs({ profileDir: "/data/profile", url: "https://quizlet.com/latest", env: {} });
  assert.ok(hostArgs.includes("--user-data-dir=/data/profile"));
  assert.equal(hostArgs.at(-1), "https://quizlet.com/latest");
  for (const flag of DOCKER_CHROME_FLAGS) assert.ok(!hostArgs.includes(flag));

  const dockerArgs = chromeLaunchArgs({
    profileDir: "/data/profile",
    url: "https://quizlet.com/latest",
    env: { QUIZLET_DOCKER: "1" },
  });
  for (const flag of DOCKER_CHROME_FLAGS) assert.ok(dockerArgs.includes(flag));
  assert.ok(dockerArgs.includes("--disable-blink-features=AutomationControlled"));
  assert.equal(dockerArgs.at(-1), "https://quizlet.com/latest");
});

test("isProcessAlive reports the current process and rejects invalid pids; closeChrome never throws", async () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(0), false);
  assert.deepEqual(await closeChrome({}), { closed: false });
});

// ---------------------------------------------------------------------------
// login-manager
// ---------------------------------------------------------------------------

const FAKE_JWT = (() => {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: 12345 })).toString("base64url");
  return `${header}.${payload}.sig`;
})();

function fakeQuizletCookieJar() {
  return [
    { name: "qltj", value: FAKE_JWT, domain: ".quizlet.com", path: "/", secure: true, httpOnly: true },
    { name: "qtkn", value: "tok", domain: ".quizlet.com", path: "/", secure: true },
    { name: "x", value: "y", domain: "evilquizlet.com", path: "/" },
    { name: "other", value: "z", domain: "quizlet.com.evil.test", path: "/" },
    { name: "empty", value: "", domain: ".quizlet.com", path: "/" },
  ];
}

function createLoginFakeWebSocket({ cookies = fakeQuizletCookieJar(), userAgent = "FakeUA" } = {}) {
  return class FakeLoginWebSocket extends EventTarget {
    static instances = [];
    constructor(url) {
      super();
      this.url = url;
      this.closed = false;
      this.sent = [];
      FakeLoginWebSocket.instances.push(this);
      queueMicrotask(() => {
        if (!this.closed) this.dispatchEvent(new Event("open"));
      });
    }
    send(raw) {
      const message = JSON.parse(raw);
      this.sent.push(message);
      let result = {};
      if (message.method === "Network.getAllCookies") {
        result = { cookies };
      } else if (message.method === "Runtime.evaluate") {
        result = { result: { value: userAgent } };
      }
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id: message.id, result }) }));
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.dispatchEvent(new Event("close"));
    }
  };
}

class FakeStateStore {
  constructor(initial) {
    this.state = structuredClone(initial);
    this.updates = [];
  }
  async get() {
    return structuredClone(this.state);
  }
  async update(patch) {
    this.updates.push(structuredClone(patch));
    this.state = { ...this.state, ...structuredClone(patch) };
    return this.get();
  }
}

function fakeAccountState({ authenticated = false, savedAt = null, validatedAt = null, userId = null } = {}) {
  return {
    v: 1,
    session: {
      authenticated,
      storage: authenticated ? "file" : null,
      savedAt,
      validatedAt,
      userId,
      username: null,
    },
    login: { attemptId: null, status: "idle", startedAt: null, finishedAt: null, reason: null },
  };
}

function createLoginHarness(overrides = {}) {
  const stateStore = overrides.stateStore ?? new FakeStateStore(overrides.state ?? fakeAccountState());
  const sessionStore = overrides.sessionStore ?? new MemorySessionStore(overrides.initialSession ?? null);
  const browser = overrides.browser ?? {
    findArgs: null,
    launchArgs: [],
    closeCalls: [],
    async findChromePath(args) {
      this.findArgs = args;
      return "C:\\fake\\chrome.exe";
    },
    async launchChrome(args) {
      this.launchArgs.push(args);
      return { pid: 111, port: 5555, wsPath: "/devtools/browser/x" };
    },
    async closeChrome(args) {
      this.closeCalls.push(args);
      return { closed: true };
    },
  };
  const client = overrides.client ?? {
    calls: [],
    async validateSession(session) {
      this.calls.push(structuredClone(session));
      return true;
    },
  };
  const fetchCalls = [];
  const fetchImpl =
    overrides.fetchImpl ??
    (async (url) => {
      fetchCalls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            id: "sw",
            type: "service_worker",
            url: "https://quizlet.com/sw.js",
            title: "Service Worker",
            webSocketDebuggerUrl: "ws://127.0.0.1:5555/devtools/page/sw",
          },
          {
            id: "page-1",
            type: "page",
            url: "https://quizlet.com/latest",
            title: "Quizlet",
            webSocketDebuggerUrl: "ws://127.0.0.1:5555/devtools/page/1",
          },
        ],
      };
    });
  const WebSocketImpl = overrides.WebSocketImpl ?? createLoginFakeWebSocket(overrides.wsOptions);
  const logs = [];
  const logger = {
    info: (message) => logs.push(message),
    warn: (message) => logs.push(message),
    error: (message) => logs.push(message),
    debug: (message) => logs.push(message),
  };
  const manager = new LoginManager({
    sessionStore,
    stateStore,
    client,
    profileDir: path.join(os.tmpdir(), "quizlet-mcp-profile-fake"),
    chromePath: "C:\\explicit\\chrome.exe",
    timeoutSeconds: 5,
    waitSeconds: 5,
    logger,
    fetchImpl,
    WebSocketImpl,
    browser,
  });
  return { manager, stateStore, sessionStore, browser, client, fetchCalls, WebSocketImpl, logs };
}

test("LoginManager captures Quizlet cookies, validates, saves the session, and closes Chrome", async () => {
  const harness = createLoginHarness();
  const initial = harness.manager.snapshot();
  assert.equal(initial.status, "idle");
  assert.equal(initial.pending, false);
  assert.equal(initial.attemptId, null);

  const result = await harness.manager.login({ waitSeconds: 5 });
  assert.equal(result.status, "authenticated");
  assert.equal(result.pending, false);
  assert.ok(result.attemptId);
  assert.ok(result.startedAt);
  assert.ok(result.finishedAt);
  assert.equal(result.reason, null);
  assert.equal(harness.manager.isActive(), false);
  assert.equal(harness.manager.active, false);

  const saved = await harness.sessionStore.get();
  assert.ok(saved);
  assert.equal(saved.v, 1);
  assert.equal(saved.cookie, `qltj=${FAKE_JWT}; qtkn=tok`);
  assert.doesNotMatch(saved.cookie, /evil/);
  assert.doesNotMatch(saved.cookie, /empty=/);
  assert.equal(saved.securityToken, "tok");
  assert.equal(saved.userId, 12345);
  assert.equal(saved.userAgent, "FakeUA");
  assert.ok(saved.savedAt);
  assert.ok(saved.validatedAt);
  assert.equal(harness.client.calls.length, 1);
  assert.equal(harness.client.calls[0].validatedAt, null);

  const state = await harness.stateStore.get();
  assert.equal(state.session.authenticated, true);
  assert.equal(state.session.storage, "memory");
  assert.equal(state.session.savedAt, saved.savedAt);
  assert.equal(state.session.validatedAt, saved.validatedAt);
  assert.equal(state.session.userId, 12345);
  assert.equal(state.session.username, null);
  assert.equal(state.login.attemptId, result.attemptId);
  assert.equal(state.login.status, "authenticated");
  assert.equal(state.login.startedAt, result.startedAt);
  assert.equal(state.login.finishedAt, result.finishedAt);
  assert.equal(state.login.reason, null);
  assert.equal(JSON.stringify(state).includes(FAKE_JWT), false);
  assert.equal(JSON.stringify(state).includes("qtkn"), false);

  assert.deepEqual(harness.browser.findArgs, { explicitPath: "C:\\explicit\\chrome.exe" });
  assert.equal(harness.browser.launchArgs.length, 1);
  assert.deepEqual(harness.browser.launchArgs[0], {
    chromePath: "C:\\fake\\chrome.exe",
    profileDir: path.join(os.tmpdir(), "quizlet-mcp-profile-fake"),
    url: "https://quizlet.com/latest",
  });
  assert.equal(harness.browser.closeCalls.length, 1);
  assert.deepEqual(harness.browser.closeCalls[0], { pid: 111, port: 5555, wsPath: "/devtools/browser/x" });

  // Only the quizlet.com page target was used, and the expected CDP methods were sent.
  assert.ok(harness.WebSocketImpl.instances.length >= 1);
  for (const ws of harness.WebSocketImpl.instances) {
    assert.equal(ws.url, "ws://127.0.0.1:5555/devtools/page/1");
  }
  const sentMethods = harness.WebSocketImpl.instances[0].sent.map((message) => message.method);
  assert.deepEqual(sentMethods, ["Network.getAllCookies", "Runtime.evaluate"]);
  assert.equal(harness.WebSocketImpl.instances[0].sent[1].params.expression, "navigator.userAgent");

  // Lifecycle logs never contain cookie material.
  const logText = harness.logs.join("\n");
  assert.equal(logText.includes(FAKE_JWT), false);
  assert.equal(logText.includes("qltj"), false);
  assert.equal(logText.includes("qtkn"), false);
});

test("LoginManager timeout keeps the existing saved session untouched (fractional timeoutSeconds)", async () => {
  const existing = sampleSession({ validatedAt: "2026-12-27T01:00:00.000Z" });
  const initial = fakeAccountState({
    authenticated: true,
    savedAt: existing.savedAt,
    validatedAt: existing.validatedAt,
    userId: existing.userId,
  });
  let validateCalls = 0;
  const harness = createLoginHarness({
    state: initial,
    initialSession: existing,
    client: {
      async validateSession() {
        validateCalls += 1;
        return false;
      },
    },
  });

  const startedMs = Date.now();
  const result = await harness.manager.login({ timeoutSeconds: 0.4, waitSeconds: 5 });
  const elapsedMs = Date.now() - startedMs;

  assert.equal(result.status, "timeout");
  assert.equal(result.reason, "Timed out waiting for Quizlet sign-in.");
  assert.equal(result.pending, false);
  assert.ok(result.finishedAt);
  assert.ok(elapsedMs < 3000, `fractional timeoutSeconds should not be truncated (took ${elapsedMs}ms)`);
  assert.ok(validateCalls >= 1);
  assert.equal(harness.manager.isActive(), false);

  assert.deepEqual(await harness.sessionStore.get(), existing);
  const after = await harness.stateStore.get();
  assert.deepEqual(after.session, initial.session);
  assert.equal(after.login.status, "timeout");
  assert.equal(after.login.reason, "Timed out waiting for Quizlet sign-in.");
  assert.equal(after.login.attemptId, result.attemptId);
  assert.equal(harness.browser.closeCalls.length, 1);
});

test("LoginManager failure (validateSession throws blocked_or_captcha) leaves the existing session untouched", async () => {
  const existing = sampleSession({ validatedAt: "2026-12-27T02:00:00.000Z" });
  const initial = fakeAccountState({
    authenticated: true,
    savedAt: existing.savedAt,
    validatedAt: existing.validatedAt,
    userId: existing.userId,
  });
  const harness = createLoginHarness({
    state: initial,
    initialSession: existing,
    client: {
      async validateSession() {
        throw new QuizletError("Quizlet returned 403 — blocked or captcha.", {
          code: ErrorCode.BLOCKED_OR_CAPTCHA,
          status: 403,
        });
      },
    },
  });

  const result = await harness.manager.login({ timeoutSeconds: 5, waitSeconds: 5 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /blocked or captcha/i);
  assert.equal(result.pending, false);
  assert.ok(result.finishedAt);
  assert.equal(harness.manager.isActive(), false);

  assert.deepEqual(await harness.sessionStore.get(), existing);
  const after = await harness.stateStore.get();
  assert.deepEqual(after.session, initial.session);
  assert.equal(after.login.status, "failed");
  assert.equal(after.login.reason, result.reason);
  assert.equal(harness.browser.closeCalls.length, 1);
  assert.equal(JSON.stringify(after).includes(FAKE_JWT), false);
  assert.equal(harness.logs.join("\n").includes(FAKE_JWT), false);
});

test("LoginManager cancel settles as cancelled, closes Chrome, and keeps the existing session", async () => {
  const existing = sampleSession({ validatedAt: "2026-12-27T03:00:00.000Z" });
  const initial = fakeAccountState({
    authenticated: true,
    savedAt: existing.savedAt,
    validatedAt: existing.validatedAt,
    userId: existing.userId,
  });
  const harness = createLoginHarness({
    state: initial,
    initialSession: existing,
    client: {
      async validateSession() {
        return false;
      },
    },
  });

  const started = await harness.manager.start({ timeoutSeconds: 60 });
  assert.ok(started.attemptId);
  assert.equal(started.pending, true);
  assert.ok(["starting", "waiting", "validating"].includes(started.status));

  for (let i = 0; i < 100 && harness.browser.launchArgs.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(harness.browser.launchArgs.length, 1);
  assert.equal(harness.manager.isActive(), true);

  const cancelled = await harness.manager.cancel();
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.pending, false);
  assert.equal(cancelled.attemptId, started.attemptId);
  assert.ok(cancelled.finishedAt);
  assert.equal(harness.manager.isActive(), false);
  assert.equal(harness.manager.active, false);
  assert.equal(harness.browser.closeCalls.length, 1);

  assert.deepEqual(await harness.sessionStore.get(), existing);
  const after = await harness.stateStore.get();
  assert.deepEqual(after.session, initial.session);
  assert.equal(after.login.status, "cancelled");
  assert.equal(after.login.attemptId, started.attemptId);

  // Repeated cancel / dispose on an idle manager is safe.
  const again = await harness.manager.cancel();
  assert.equal(again.status, "cancelled");
  const disposed = await harness.manager.dispose();
  assert.equal(disposed.status, "cancelled");
  assert.equal(harness.browser.closeCalls.length, 1);
});

test("LoginManager is single-flight and waitForCompletion resolves when the attempt settles", async () => {
  let releaseLaunch;
  const launchGate = new Promise((resolve) => {
    releaseLaunch = resolve;
  });
  const browser = {
    closeCalls: [],
    async findChromePath() {
      return "chrome";
    },
    async launchChrome() {
      await launchGate;
      return { pid: 111, port: 5555, wsPath: "/devtools/browser/x" };
    },
    async closeChrome(args) {
      this.closeCalls.push(args);
      return { closed: true };
    },
  };
  const harness = createLoginHarness({ browser });

  const first = await harness.manager.start({ timeoutSeconds: 10 });
  const second = await harness.manager.start({ timeoutSeconds: 10 });
  assert.equal(second.attemptId, first.attemptId);
  assert.equal(second.pending, true);
  assert.equal(harness.manager.isActive(), true);

  // A wait that expires before completion returns the still-pending snapshot.
  const partial = await harness.manager.waitForCompletion(30);
  assert.equal(partial.attemptId, first.attemptId);
  assert.equal(partial.pending, true);

  const waiting = harness.manager.waitForCompletion(2000);
  const joiningLogin = harness.manager.login({ waitSeconds: 2 });
  releaseLaunch();

  const [settled, joined] = await Promise.all([waiting, joiningLogin]);
  assert.equal(settled.status, "authenticated");
  assert.equal(settled.pending, false);
  assert.equal(joined.status, "authenticated");
  assert.equal(joined.attemptId, first.attemptId);
  assert.equal(harness.browser.closeCalls.length, 1);

  // waitForCompletion on an idle manager resolves immediately with the current snapshot.
  const idle = await harness.manager.waitForCompletion(5000);
  assert.equal(idle.status, "authenticated");
});

test("LoginManager ignores non-Quizlet, non-HTTPS, and non-page targets", async () => {
  const WebSocketImpl = createLoginFakeWebSocket();
  const harness = createLoginHarness({
    WebSocketImpl,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        {
          id: "evil",
          type: "page",
          url: "https://evilquizlet.com/latest",
          title: "Evil",
          webSocketDebuggerUrl: "ws://127.0.0.1:5555/devtools/page/evil",
        },
        {
          id: "insecure",
          type: "page",
          url: "http://quizlet.com/latest",
          title: "Insecure",
          webSocketDebuggerUrl: "ws://127.0.0.1:5555/devtools/page/insecure",
        },
        {
          id: "blank",
          type: "page",
          url: "about:blank",
          title: "",
          webSocketDebuggerUrl: "ws://127.0.0.1:5555/devtools/page/blank",
        },
        {
          id: "bg",
          type: "background_page",
          url: "https://quizlet.com/latest",
          title: "Background",
          webSocketDebuggerUrl: "ws://127.0.0.1:5555/devtools/page/bg",
        },
      ],
    }),
  });

  const result = await harness.manager.login({ timeoutSeconds: 0.25, waitSeconds: 5 });
  assert.equal(result.status, "timeout");
  assert.equal(WebSocketImpl.instances.length, 0);
  assert.equal(await harness.sessionStore.get(), null);
  assert.equal(harness.client.calls?.length ?? 0, 0);
  assert.equal(harness.browser.closeCalls.length, 1);
});

test("safeDevToolsWebSocketUrl only accepts loopback ws URLs on the expected port", () => {
  assert.equal(
    safeDevToolsWebSocketUrl("ws://127.0.0.1:5555/devtools/page/1", 5555),
    "ws://127.0.0.1:5555/devtools/page/1",
  );
  assert.equal(
    safeDevToolsWebSocketUrl("ws://localhost:5555/devtools/browser/x", 5555),
    "ws://localhost:5555/devtools/browser/x",
  );
  assert.equal(safeDevToolsWebSocketUrl("ws://127.0.0.1:5556/devtools/page/1", 5555), undefined);
  assert.equal(safeDevToolsWebSocketUrl("ws://evil.example:5555/devtools/page/1", 5555), undefined);
  assert.equal(safeDevToolsWebSocketUrl("wss://127.0.0.1:5555/devtools/page/1", 5555), undefined);
  assert.equal(safeDevToolsWebSocketUrl("ws://127.0.0.1:5555/other", 5555), undefined);
  assert.equal(safeDevToolsWebSocketUrl("not a url", 5555), undefined);
  assert.equal(safeDevToolsWebSocketUrl(undefined, 5555), undefined);
});
