import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ErrorCode, QuizletError } from "./errors.js";

export const DEFAULT_STATE = Object.freeze({
  v: 1,
  session: Object.freeze({
    authenticated: false,
    storage: null,
    savedAt: null,
    validatedAt: null,
    userId: null,
    username: null,
  }),
  login: Object.freeze({
    attemptId: null,
    status: "idle",
    startedAt: null,
    finishedAt: null,
    reason: null,
  }),
});

const RENAME_RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES"]);
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 2_000;
const LOCK_RETRY_MS = 50;

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {unknown} raw
 * @param {Record<string, any>} defaults
 * @returns {Record<string, any>}
 */
function mergeSection(raw, defaults) {
  const source = isPlainObject(raw) ? raw : {};
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of Object.keys(defaults)) {
    out[key] = source[key] === undefined ? defaults[key] : source[key];
  }
  return out;
}

/**
 * Merge persisted data with defaults, keeping only known keys (one level deep).
 * Always returns a fresh plain object.
 * @param {unknown} raw
 */
export function normalizeState(raw) {
  const source = isPlainObject(raw) ? raw : {};
  return {
    v: source.v === undefined ? DEFAULT_STATE.v : source.v,
    session: mergeSection(source.session, DEFAULT_STATE.session),
    login: mergeSection(source.login, DEFAULT_STATE.login),
  };
}

/**
 * Read and parse a JSON file. Returns `fallback` when the file is missing, empty JSON `null`, or corrupt.
 * @param {string} filePath
 * @param {any} [fallback]
 */
export async function readJsonFile(filePath, fallback = null) {
  let text;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed === null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

/**
 * Write JSON via a temp file + rename, retrying transient Windows rename locks.
 * @param {string} filePath
 * @param {unknown} value
 */
export async function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(dir, 0o700);
  } catch {
    // Best effort: chmod is a no-op or unsupported on Windows.
  }
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  let handle;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(payload, "utf8");
    await handle.close();
    handle = undefined;
    try {
      await fs.chmod(tempPath, 0o600);
    } catch {
      // Best effort: chmod is a no-op or unsupported on Windows.
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(tempPath, filePath);
        return;
      } catch (error) {
        if (attempt >= 5 || !RENAME_RETRYABLE.has(error?.code)) throw error;
        await delay(50);
      }
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

export class StateStore {
  /** @param {string} filePath */
  constructor(filePath) {
    this.filePath = filePath;
    this.lockPath = `${filePath}.lock`;
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve();
  }

  async get() {
    const raw = await readJsonFile(this.filePath, null);
    return normalizeState(raw);
  }

  /**
   * @param {Record<string, any> | ((current: any) => any)} patchOrUpdater
   */
  update(patchOrUpdater) {
    const run = () => this.#updateExclusive(patchOrUpdater);
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  /** @param {Record<string, any> | ((current: any) => any)} patchOrUpdater */
  async #updateExclusive(patchOrUpdater) {
    const locked = await this.#acquireLock();
    try {
      const current = await this.get();
      let next;
      if (typeof patchOrUpdater === "function") {
        next = await patchOrUpdater(structuredClone(current));
      } else {
        const patch = isPlainObject(patchOrUpdater) ? patchOrUpdater : {};
        next = { ...current, ...patch };
        if (isPlainObject(patch.session)) next.session = { ...current.session, ...patch.session };
        if (isPlainObject(patch.login)) next.login = { ...current.login, ...patch.login };
      }
      const normalized = normalizeState(next);
      await writeJsonAtomic(this.filePath, normalized);
      return normalized;
    } finally {
      if (locked) await fs.unlink(this.lockPath).catch(() => {});
    }
  }

  async #acquireLock() {
    try {
      await fs.mkdir(path.dirname(this.lockPath), { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new QuizletError(`Could not create the state directory: ${error?.message ?? error}`, {
        code: ErrorCode.INTERNAL,
      });
    }
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        const handle = await fs.open(this.lockPath, "wx", 0o600);
        await handle.close();
        return true;
      } catch (error) {
        if (error?.code !== "EEXIST") {
          // Never fall through to an unlocked write when the lock file cannot be created.
          throw new QuizletError(`Could not lock the state file: ${error?.message ?? error}`, {
            code: ErrorCode.INTERNAL,
          });
        }
      }
      try {
        const info = await fs.stat(this.lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await fs.unlink(this.lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return false;
      await delay(LOCK_RETRY_MS);
    }
  }
}
