import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ErrorCode, QuizletError } from "../errors.js";

/**
 * @typedef {object} Session
 * @property {1} v
 * @property {string} cookie
 * @property {string} userAgent
 * @property {string} securityToken
 * @property {string} savedAt ISO timestamp
 * @property {string | null} validatedAt ISO timestamp
 * @property {number | null} userId
 */

/**
 * @typedef {object} SessionStore
 * @property {string} backend
 * @property {() => Promise<Session | null>} get
 * @property {(session: Session) => Promise<void>} set
 * @property {() => Promise<void>} clear
 */

const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY"]);
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200];

/** @param {unknown} value */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {unknown} error */
function isNotFoundError(error) {
  if (!error) return true;
  const code = /** @type {{ code?: unknown }} */ (error).code;
  const message = errorMessage(error);
  const text = `${typeof code === "string" ? code : ""} ${message}`;
  return /not[\s_-]*found|no\s+(such|matching)\s+(entry|credential|password|item)|no\s+entry|no\s+credential|notfound|nosuch/i.test(
    text,
  );
}

/**
 * File-backed session store. File mode 0600, parent dir 0700 (POSIX); atomic temp-file + rename writes.
 * @implements {SessionStore}
 */
export class FileSessionStore {
  backend = "file";

  /** @param {string} filePath */
  constructor(filePath) {
    this.filePath = filePath;
  }

  /** @returns {Promise<Session | null>} */
  async get() {
    let raw;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
      throw error;
    }
    // Repair overly permissive permissions on a pre-existing file (POSIX; no-op/best-effort on Windows).
    try {
      if (process.platform !== "win32") {
        const info = await fs.stat(this.filePath);
        if ((info.mode & 0o077) !== 0) await fs.chmod(this.filePath, 0o600);
      }
    } catch {
      /* best effort */
    }
    try {
      const parsed = JSON.parse(raw);
      return /** @type {Session | null} */ (isPlainObject(parsed) ? parsed : null);
    } catch {
      return null;
    }
  }

  /** @param {Session} session */
  async set(session) {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await fs.chmod(dir, 0o700);
    } catch {
      // Windows may ignore chmod; best-effort only.
    }

    const payload = `${JSON.stringify(session, null, 2)}\n`;
    const tmpPath = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`);

    /** @type {import("node:fs/promises").FileHandle | null} */
    let handle = null;
    try {
      handle = await fs.open(tmpPath, "wx", 0o600);
      await handle.writeFile(payload, "utf8");
      try {
        await handle.sync();
      } catch {
        // Durability best-effort.
      }
      await handle.close();
      handle = null;
      try {
        await fs.chmod(tmpPath, 0o600);
      } catch {
        // Windows may ignore chmod; best-effort only.
      }
      await renameWithRetry(tmpPath, this.filePath);
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
      try {
        await fs.rm(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw error;
    }
  }

  async clear() {
    try {
      await fs.rm(this.filePath, { force: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
  }
}

/**
 * @param {string} from
 * @param {string} to
 */
async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const retryable = error && RENAME_RETRY_CODES.has(error.code) && attempt < RENAME_RETRY_DELAYS_MS.length;
      if (!retryable) throw error;
      await delay(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

const KEYRING_LINUX_OPTIONS = Object.freeze({ linux: Object.freeze({ store: "secret-service" }) });
// Windows Credential Manager rejects passwords longer than 1280 UTF-16 code units (2560 bytes).
// A full Quizlet cookie header can exceed that, so larger sessions are split across several entries.
const KEYRING_CHUNK_CHARS = 1000;
const KEYRING_MANIFEST_VERSION = 2;

/**
 * Split a string into pieces of at most `maxChars` UTF-16 code units without cutting surrogate pairs.
 * @param {string} value
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function splitKeyringPayload(value, maxChars = KEYRING_CHUNK_CHARS) {
  if (!Number.isInteger(maxChars) || maxChars < 2) throw new RangeError("maxChars must be an integer of at least 2");
  /** @type {string[]} */
  const chunks = [];
  let start = 0;
  while (start < value.length) {
    let end = Math.min(value.length, start + maxChars);
    if (end < value.length) {
      const code = value.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    chunks.push(value.slice(start, end));
    start = end;
  }
  return chunks;
}

/**
 * @param {unknown} value
 * @returns {{ generation: string, chunks: number } | null}
 */
function parseKeyringManifest(value) {
  if (!isPlainObject(value)) return null;
  const record = /** @type {Record<string, unknown>} */ (value);
  if (record.v !== KEYRING_MANIFEST_VERSION) return null;
  if (typeof record.generation !== "string" || !/^[0-9a-f][0-9a-f-]{7,63}$/i.test(record.generation)) return null;
  if (!Number.isInteger(record.chunks) || Number(record.chunks) < 1 || Number(record.chunks) > 1024) return null;
  return { generation: record.generation, chunks: Number(record.chunks) };
}

/**
 * OS keyring-backed session store (`@napi-rs/keyring`, lazy-loaded).
 * Sessions that fit in one password are stored as a single `session` entry (the original format).
 * Larger sessions are split into 1000-character chunks at `session:<generation>:<index>` entries with
 * a small `{ v: 2, generation, chunks }` manifest in `session`, so Windows' 1280-character limit is respected.
 * @implements {SessionStore}
 */
export class KeyringSessionStore {
  backend = "keyring";

  /**
   * @param {{ service?: string, account?: string, openEntry?: (account: string) => Promise<any> | any }} [options]
   */
  constructor({ service = "quizlet-mcp", account = "session", openEntry } = {}) {
    this.service = service;
    this.account = account;
    this.openEntry = typeof openEntry === "function" ? openEntry : null;
  }

  /** @param {string} account */
  async #entryFor(account) {
    if (this.openEntry) {
      try {
        return await this.openEntry(account);
      } catch (error) {
        throw new QuizletError(`Failed to open OS keyring entry: ${errorMessage(error)}`, {
          code: ErrorCode.INTERNAL,
          cause: error,
        });
      }
    }
    let mod;
    try {
      mod = await import("@napi-rs/keyring");
    } catch (error) {
      throw new QuizletError("OS keyring is not available; set QUIZLET_SESSION_STORAGE=file", {
        code: ErrorCode.INTERNAL,
        cause: error,
      });
    }
    const AsyncEntry = mod?.AsyncEntry ?? mod?.default?.AsyncEntry;
    if (typeof AsyncEntry !== "function") {
      throw new QuizletError("OS keyring is not available; set QUIZLET_SESSION_STORAGE=file", {
        code: ErrorCode.INTERNAL,
      });
    }
    try {
      return new AsyncEntry(this.service, account, KEYRING_LINUX_OPTIONS);
    } catch (error) {
      throw new QuizletError(`Failed to open OS keyring entry: ${errorMessage(error)}`, {
        code: ErrorCode.INTERNAL,
        cause: error,
      });
    }
  }

  /** @param {string} generation @param {number} index */
  #chunkAccount(generation, index) {
    return `${this.account}:${generation}:${index}`;
  }

  /** @returns {Promise<{ generation: string, chunks: number } | null>} */
  async #currentManifest() {
    try {
      const entry = await this.#entryFor(this.account);
      const raw = await entry.getPassword();
      if (typeof raw !== "string" || raw === "") return null;
      return parseKeyringManifest(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  /** @param {{ generation: string, chunks: number }} manifest @param {boolean} [strict] */
  async #deleteChunks(manifest, strict = false) {
    let firstError = null;
    for (let index = 0; index < manifest.chunks; index += 1) {
      try {
        const entry = await this.#entryFor(this.#chunkAccount(manifest.generation, index));
        const remove = entry.deletePassword ?? entry.deleteCredential;
        if (typeof remove === "function") {
          const removed = await remove.call(entry);
          void removed;
        }
      } catch (error) {
        if (isNotFoundError(error)) continue;
        if (strict && !firstError) firstError = error;
      }
    }
    if (firstError) throw firstError;
  }

  /** @returns {Promise<Session | null>} */
  async get() {
    const entry = await this.#entryFor(this.account);
    let raw;
    try {
      raw = await entry.getPassword();
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw new QuizletError(`Failed to read session from OS keyring: ${errorMessage(error)}`, {
        code: ErrorCode.INTERNAL,
        cause: error,
      });
    }
    if (raw === null || raw === undefined || raw === "") return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const manifest = parseKeyringManifest(parsed);
    if (!manifest) {
      return /** @type {Session | null} */ (isPlainObject(parsed) ? parsed : null);
    }
    /** @type {string[]} */
    const parts = [];
    for (let index = 0; index < manifest.chunks; index += 1) {
      const chunkEntry = await this.#entryFor(this.#chunkAccount(manifest.generation, index));
      let part;
      try {
        part = await chunkEntry.getPassword();
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw new QuizletError(`Failed to read session from OS keyring: ${errorMessage(error)}`, {
          code: ErrorCode.INTERNAL,
          cause: error,
        });
      }
      if (typeof part !== "string") return null;
      parts.push(part);
    }
    try {
      const joined = JSON.parse(parts.join(""));
      return /** @type {Session | null} */ (isPlainObject(joined) ? joined : null);
    } catch {
      return null;
    }
  }

  /** @param {Session} session */
  async set(session) {
    const serialized = JSON.stringify(session);
    const previous = await this.#currentManifest();
    if (serialized.length <= KEYRING_CHUNK_CHARS) {
      try {
        const entry = await this.#entryFor(this.account);
        await entry.setPassword(serialized);
      } catch (error) {
        throw new QuizletError(`Failed to save session to OS keyring: ${errorMessage(error)}`, {
          code: ErrorCode.INTERNAL,
          cause: error,
        });
      }
      if (previous) await this.#deleteChunks(previous).catch(() => {});
      return;
    }

    const parts = splitKeyringPayload(serialized);
    const manifest = { v: KEYRING_MANIFEST_VERSION, generation: randomUUID(), chunks: parts.length };
    let written = 0;
    try {
      for (const part of parts) {
        const chunkEntry = await this.#entryFor(this.#chunkAccount(manifest.generation, written));
        await chunkEntry.setPassword(part);
        written += 1;
      }
      const entry = await this.#entryFor(this.account);
      await entry.setPassword(JSON.stringify(manifest));
    } catch (error) {
      // Remove any chunks written for the failed save; the previous manifest and chunks stay untouched.
      if (written > 0) {
        await this.#deleteChunks({ generation: manifest.generation, chunks: written }).catch(() => {});
      }
      throw new QuizletError(`Failed to save session to OS keyring: ${errorMessage(error)}`, {
        code: ErrorCode.INTERNAL,
        cause: error,
      });
    }
    if (previous) await this.#deleteChunks(previous).catch(() => {});
  }

  async clear() {
    const previous = await this.#currentManifest();
    const entry = await this.#entryFor(this.account);
    try {
      const remove = entry.deletePassword ?? entry.deleteCredential;
      if (typeof remove === "function") {
        const removed = await remove.call(entry);
        // `false` simply means there was no stored credential.
        void removed;
      }
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw new QuizletError(`Failed to clear session from OS keyring: ${errorMessage(error)}`, {
          code: ErrorCode.INTERNAL,
          cause: error,
        });
      }
    }
    if (previous) {
      try {
        await this.#deleteChunks(previous, true);
      } catch (error) {
        throw new QuizletError(`Failed to clear session from OS keyring: ${errorMessage(error)}`, {
          code: ErrorCode.INTERNAL,
          cause: error,
        });
      }
    }
    if (!this.openEntry) await this.#sweepOrphanChunks();
  }

  /** Best-effort removal of chunk entries left behind without a manifest (for example by an older logout). */
  async #sweepOrphanChunks() {
    try {
      const mod = await import("@napi-rs/keyring");
      const find = mod?.findCredentialsAsync ?? mod?.default?.findCredentialsAsync;
      const AsyncEntry = mod?.AsyncEntry ?? mod?.default?.AsyncEntry;
      if (typeof find !== "function" || typeof AsyncEntry !== "function") return;
      const credentials = await find(this.service);
      const chunkPattern = new RegExp(`^${this.account.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:[^:]+:\\d+$`);
      for (const credential of Array.isArray(credentials) ? credentials : []) {
        const account = credential?.account;
        if (typeof account !== "string" || !chunkPattern.test(account)) continue;
        try {
          const entry = new AsyncEntry(this.service, account, KEYRING_LINUX_OPTIONS);
          const remove = entry.deletePassword ?? entry.deleteCredential;
          if (typeof remove === "function") await remove.call(entry);
        } catch {
          // Best effort; logout reports errors for the manifest and its own chunks above.
        }
      }
    } catch {
      // Best effort only.
    }
  }
}

/** Whether the optional keyring module can be imported. Never touches the OS credential store. */
export async function isKeyringAvailable() {
  try {
    const mod = await import("@napi-rs/keyring");
    return typeof mod?.AsyncEntry === "function" || typeof mod?.Entry === "function";
  } catch {
    return false;
  }
}

/**
 * In-memory session store (tests / ephemeral use).
 * @implements {SessionStore}
 */
export class MemorySessionStore {
  backend = "memory";

  /** @type {Session | null} */
  #session = null;

  /** @param {Session | null} [initial] */
  constructor(initial = null) {
    this.#session = initial ? structuredClone(initial) : null;
  }

  /** @returns {Promise<Session | null>} */
  async get() {
    return this.#session ? structuredClone(this.#session) : null;
  }

  /** @param {Session | null} session */
  async set(session) {
    this.#session = session ? structuredClone(session) : null;
  }

  async clear() {
    this.#session = null;
  }
}

/**
 * Pick a session backend without reading or writing any stored session.
 * @param {{ sessionFile: string, storage?: "auto" | "keyring" | "file" | string, logger?: Console }} options
 * @returns {Promise<SessionStore>}
 */
export async function createSessionStore(options = /** @type {any} */ ({})) {
  const { sessionFile, storage = "auto" } = options || {};
  const mode = String(storage || "auto").toLowerCase();

  if (mode === "file") {
    return new FileSessionStore(sessionFile);
  }
  if (mode === "keyring") {
    if (!(await isKeyringAvailable())) {
      throw new QuizletError("OS keyring is not available; set QUIZLET_SESSION_STORAGE=file", {
        code: ErrorCode.INTERNAL,
      });
    }
    return new KeyringSessionStore();
  }
  if (await isKeyringAvailable()) {
    return new KeyringSessionStore();
  }
  return new FileSessionStore(sessionFile);
}
