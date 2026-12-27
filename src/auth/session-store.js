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

/**
 * OS keyring-backed session store (`@napi-rs/keyring`, lazy-loaded).
 * @implements {SessionStore}
 */
export class KeyringSessionStore {
  backend = "keyring";

  /** @param {{ service?: string, account?: string }} [options] */
  constructor({ service = "quizlet-mcp", account = "session" } = {}) {
    this.service = service;
    this.account = account;
  }

  async #entry() {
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
      return new AsyncEntry(this.service, this.account, KEYRING_LINUX_OPTIONS);
    } catch (error) {
      throw new QuizletError(`Failed to open OS keyring entry: ${errorMessage(error)}`, {
        code: ErrorCode.INTERNAL,
        cause: error,
      });
    }
  }

  /** @returns {Promise<Session | null>} */
  async get() {
    const entry = await this.#entry();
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
    try {
      const parsed = JSON.parse(raw);
      return /** @type {Session | null} */ (isPlainObject(parsed) ? parsed : null);
    } catch {
      return null;
    }
  }

  /** @param {Session} session */
  async set(session) {
    const entry = await this.#entry();
    try {
      await entry.setPassword(JSON.stringify(session));
    } catch (error) {
      throw new QuizletError(`Failed to save session to OS keyring: ${errorMessage(error)}`, {
        code: ErrorCode.INTERNAL,
        cause: error,
      });
    }
  }

  async clear() {
    const entry = await this.#entry();
    try {
      const remove = entry.deletePassword ?? entry.deleteCredential;
      if (typeof remove === "function") {
        const removed = await remove.call(entry);
        // `false` simply means there was no stored credential.
        void removed;
      }
    } catch (error) {
      if (isNotFoundError(error)) return;
      throw new QuizletError(`Failed to clear session from OS keyring: ${errorMessage(error)}`, {
        code: ErrorCode.INTERNAL,
        cause: error,
      });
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
