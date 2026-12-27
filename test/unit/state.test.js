import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_STATE, StateStore, normalizeState, readJsonFile, writeJsonAtomic } from "../../src/state.js";

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quizlet-state-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function tempStateFile(t) {
  return path.join(await tempDir(t), "state.json");
}

test("DEFAULT_STATE exposes the frozen v1 shape", () => {
  assert.equal(DEFAULT_STATE.v, 1);
  assert.equal(Object.isFrozen(DEFAULT_STATE), true);
  assert.equal(Object.isFrozen(DEFAULT_STATE.session), true);
  assert.equal(Object.isFrozen(DEFAULT_STATE.login), true);
  assert.deepEqual(DEFAULT_STATE.session, {
    authenticated: false,
    storage: null,
    savedAt: null,
    validatedAt: null,
    userId: null,
    username: null,
  });
  assert.deepEqual(DEFAULT_STATE.login, {
    attemptId: null,
    status: "idle",
    startedAt: null,
    finishedAt: null,
    reason: null,
  });
});

test("normalizeState merges known keys one level deep and returns fresh objects", () => {
  const empty = normalizeState(null);
  assert.deepEqual(empty, {
    v: 1,
    session: { ...DEFAULT_STATE.session },
    login: { ...DEFAULT_STATE.login },
  });
  assert.notEqual(empty, DEFAULT_STATE);
  assert.notEqual(empty.session, DEFAULT_STATE.session);
  assert.notEqual(empty.login, DEFAULT_STATE.login);

  const normalized = normalizeState({
    v: 1,
    extra: "dropped",
    session: { authenticated: true, username: "ada", unknownSessionKey: 1 },
    login: { status: "pending", attemptId: "attempt-1", bogus: true },
  });
  assert.equal("extra" in normalized, false);
  assert.deepEqual(normalized.session, {
    authenticated: true,
    storage: null,
    savedAt: null,
    validatedAt: null,
    userId: null,
    username: "ada",
  });
  assert.deepEqual(normalized.login, {
    attemptId: "attempt-1",
    status: "pending",
    startedAt: null,
    finishedAt: null,
    reason: null,
  });
  assert.equal("unknownSessionKey" in normalized.session, false);
  assert.equal("bogus" in normalized.login, false);

  // Fresh objects: mutating one result never leaks into later results or DEFAULT_STATE.
  normalized.session.authenticated = false;
  const again = normalizeState(null);
  assert.equal(again.session.authenticated, false);
  assert.equal(DEFAULT_STATE.session.username, null);

  // Non-object inputs fall back to defaults.
  assert.deepEqual(normalizeState("nope"), normalizeState(undefined));
  assert.deepEqual(normalizeState([1, 2, 3]), normalizeState(null));
  assert.deepEqual(normalizeState({ session: "bad", login: 42 }), normalizeState(null));
});

test("readJsonFile returns valid JSON and falls back for missing, null or corrupt files", async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, "data.json");

  assert.equal(await readJsonFile(file), null);
  assert.deepEqual(await readJsonFile(file, { fallback: true }), { fallback: true });

  await writeFile(file, JSON.stringify({ ok: 1 }), "utf8");
  assert.deepEqual(await readJsonFile(file), { ok: 1 });

  await writeFile(file, "{not json", "utf8");
  assert.equal(await readJsonFile(file), null);
  assert.deepEqual(await readJsonFile(file, "fallback"), "fallback");

  await writeFile(file, "null", "utf8");
  assert.deepEqual(await readJsonFile(file, "fallback"), "fallback");
});

test("StateStore.get returns defaults for a missing or corrupt file", async (t) => {
  const file = await tempStateFile(t);
  const store = new StateStore(file);

  const missing = await store.get();
  assert.deepEqual(missing, normalizeState(null));
  assert.notEqual(missing.session, DEFAULT_STATE.session);

  await writeFile(file, "corrupt {{{", "utf8");
  assert.deepEqual(await store.get(), normalizeState(null));
});

test("StateStore.update shallow-merges session and login and preserves other keys", async (t) => {
  const file = await tempStateFile(t);
  const store = new StateStore(file);

  const first = await store.update({ session: { authenticated: true, username: "ada" } });
  assert.equal(first.session.authenticated, true);
  assert.equal(first.session.username, "ada");
  assert.equal(first.session.storage, null);
  assert.equal(first.login.status, "idle");

  const second = await store.update({ login: { status: "pending", attemptId: "attempt-1" } });
  assert.equal(second.session.authenticated, true);
  assert.equal(second.session.username, "ada");
  assert.equal(second.login.status, "pending");
  assert.equal(second.login.attemptId, "attempt-1");
  assert.equal(second.login.startedAt, null);

  const third = await store.update({ session: { username: "grace" }, ignored: true });
  assert.equal(third.session.authenticated, true);
  assert.equal(third.session.username, "grace");
  assert.equal(third.login.attemptId, "attempt-1");
  assert.equal("ignored" in third, false);

  const onDisk = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(onDisk, third);
  const entries = await readdir(path.dirname(file));
  assert.deepEqual(entries, ["state.json"]);
});

test("StateStore.update accepts a function updater and recovers after a throwing updater", async (t) => {
  const file = await tempStateFile(t);
  const store = new StateStore(file);
  await store.update({ session: { authenticated: true, userId: 7 } });

  const updated = await store.update((current) => ({
    ...current,
    login: { ...current.login, status: "ready", reason: "validated" },
  }));
  assert.equal(updated.session.authenticated, true);
  assert.equal(updated.session.userId, 7);
  assert.equal(updated.login.status, "ready");
  assert.equal(updated.login.reason, "validated");

  await assert.rejects(
    store.update((current) => {
      current.session.username = "should-not-persist";
      throw new Error("updater failed");
    }),
    /updater failed/,
  );
  const afterFailure = await store.get();
  assert.equal(afterFailure.session.username, null);
  assert.equal(afterFailure.login.status, "ready");

  const recovered = await store.update((current) => ({ ...current, session: { ...current.session, username: "ok" } }));
  assert.equal(recovered.session.username, "ok");
});

test("StateStore.update serializes concurrent increments without lost updates", async (t) => {
  const file = await tempStateFile(t);
  await writeJsonAtomic(file, normalizeState(null));
  const firstStore = new StateStore(file);
  const secondStore = new StateStore(file);

  // Two store instances share the same file so both the in-process queue and the lock file are exercised.
  const increments = Array.from({ length: 20 }, (_, index) =>
    (index % 2 === 0 ? firstStore : secondStore).update((current) => ({
      ...current,
      session: { ...current.session, userId: Number(current.session.userId || 0) + 1 },
    })),
  );
  await Promise.all(increments);

  const final = await new StateStore(file).get();
  assert.equal(final.session.userId, 20);
  const entries = await readdir(path.dirname(file));
  assert.deepEqual(entries, ["state.json"]);
});

test("StateStore.update clears stale locks and proceeds when a lock is held", async (t) => {
  const file = await tempStateFile(t);
  const store = new StateStore(file);
  const lockPath = `${file}.lock`;

  await writeFile(lockPath, "", "utf8");
  const old = new Date(Date.now() - 30_000);
  await utimes(lockPath, old, old);
  const updated = await store.update({ session: { authenticated: true } });
  assert.equal(updated.session.authenticated, true);
  assert.deepEqual(await readdir(path.dirname(file)), ["state.json"]);

  // A fresh lock held by a "crashed" process: update still succeeds best-effort after the timeout.
  await writeFile(lockPath, "", "utf8");
  const before = Date.now();
  const unlocked = await store.update({ session: { authenticated: false } });
  assert.equal(unlocked.session.authenticated, false);
  assert.ok(Date.now() - before >= 1_500);
  // The lock we never acquired must be left untouched.
  assert.deepEqual((await readdir(path.dirname(file))).sort(), ["state.json", "state.json.lock"]);
});

test("writeJsonAtomic writes formatted JSON with a trailing newline and leaves no temp files", async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, "nested", "out.json");
  const value = { v: 1, session: { authenticated: true }, items: [1, 2, 3] };

  await writeJsonAtomic(file, value);
  const text = await readFile(file, "utf8");
  assert.equal(text, `${JSON.stringify(value, null, 2)}\n`);
  assert.deepEqual(JSON.parse(text), value);
  assert.deepEqual(await readdir(path.dirname(file)), ["out.json"]);

  // Overwriting an existing file replaces it cleanly.
  await writeJsonAtomic(file, { replaced: true });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { replaced: true });
  assert.deepEqual(await readdir(path.dirname(file)), ["out.json"]);

  if (process.platform !== "win32") {
    const fileInfo = await stat(file);
    assert.equal(fileInfo.mode & 0o777, 0o600);
    const dirInfo = await stat(path.dirname(file));
    assert.equal(dirInfo.mode & 0o777, 0o700);
  }
});
