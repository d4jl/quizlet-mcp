import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, QuizletError } from "../../src/errors.js";
import { createServer } from "../../src/server.js";
import { MemorySessionStore } from "../../src/auth/session-store.js";
import { StateStore } from "../../src/state.js";
import { StudyStore } from "../../src/study.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function connectWithRuntime(t, runtime) {
  const server = createServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "quizlet-mcp-test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  });
  return client;
}

async function baseRuntime(t, clientOverrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-errors-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionStore = new MemorySessionStore({ v: 1, cookie: "qltj=x; qtkn=x", userAgent: "ua", securityToken: "x" });
  return {
    mock: true,
    sessionStore,
    stateStore: new StateStore(path.join(dir, "state.json")),
    studyStore: new StudyStore(path.join(dir, "study.json")),
    loginManager: {
      snapshot: () => ({ status: "idle", pending: false }),
      login: async () => ({ status: "authenticated", pending: false }),
      cancel: async () => ({}),
    },
    client: { listSets: async () => [], ...clientOverrides },
  };
}

test("QuizletError becomes isError with machine-readable _meta code", async (t) => {
  const runtime = await baseRuntime(t, {
    listSets: async () => {
      throw new QuizletError("No saved Quizlet session. Call auth_login to sign in.", {
        code: ErrorCode.AUTH_REQUIRED,
      });
    },
  });
  const client = await connectWithRuntime(t, runtime);
  const result = await client.callTool({ name: "sets_list", arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "No saved Quizlet session. Call auth_login to sign in.");
  assert.deepEqual(result._meta["quizlet-mcp/error"], { v: 1, code: "auth_required" });
});

test("rate limit carries retry_after; unknown errors are masked as internal", async (t) => {
  const runtime = await baseRuntime(t, {
    searchSets: async () => {
      throw new QuizletError("Quizlet rate-limited the request. Wait 60 seconds before retrying.", {
        code: ErrorCode.RATE_LIMITED,
        retryAfter: 60,
      });
    },
    getAccount: async () => {
      throw new TypeError("secret stack detail /cookies qltj=supersecret");
    },
  });
  const client = await connectWithRuntime(t, runtime);

  const limited = await client.callTool({ name: "sets_search", arguments: { query: "biology" } });
  assert.equal(limited.isError, true);
  assert.deepEqual(limited._meta["quizlet-mcp/error"], { v: 1, code: "rate_limited", retry_after: 60 });

  const masked = await client.callTool({ name: "account_get", arguments: {} });
  assert.equal(masked.isError, true);
  assert.equal(masked._meta["quizlet-mcp/error"].code, "internal");
  assert.ok(!String(masked.content[0].text).includes("supersecret"), "error text must not leak details");
});

test("auth_status works without calling the client and reads local stores", async (t) => {
  const runtime = await baseRuntime(t);
  await runtime.stateStore.update({
    session: {
      authenticated: true,
      storage: "memory",
      savedAt: "2026-01-01T00:00:00.000Z",
      validatedAt: "2026-01-01T00:00:00.000Z",
      userId: 42,
      username: "alice",
    },
  });
  const client = await connectWithRuntime(t, runtime);
  const result = await client.callTool({ name: "auth_status", arguments: {} });
  assert.equal(result.isError, undefined);
  const status = JSON.parse(result.content[0].text);
  assert.equal(status.authenticated, true);
  assert.equal(status.storage, "memory");
  assert.equal(status.userId, 42);
  assert.equal(status.login.status, "idle");
});
