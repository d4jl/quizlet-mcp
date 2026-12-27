import { randomUUID } from "node:crypto";
import { ErrorCode, QuizletError } from "../errors.js";
import { buildCookieHeader, cookieValue, userIdFromQtj } from "../quizlet/cookies.js";
import { closeChrome, findChromePath, isQuizletHostname, launchChrome } from "./browser.js";
import { listPageTargets, withCdpConnection } from "./cdp.js";

const LOGIN_URL = "https://quizlet.com/latest";
const POLL_INTERVAL_MS = 750;
const VALIDATION_RETRY_MS = 2000;
const CAPTURE_TIMEOUT_MS = 5000;
const TIMEOUT_REASON = "Timed out waiting for Quizlet sign-in.";
const CANCELLED_REASON = "Login cancelled.";

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {unknown} error */
function safeReason(error) {
  const message = errorMessage(error).slice(0, 1000);
  return message || "Quizlet login failed.";
}

/** @param {unknown} value @param {number} fallback */
function resolvePositiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** @param {unknown} value @param {number} fallback */
function resolveNonNegativeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** @param {unknown} rawUrl */
function isQuizletPageUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    return parsed.protocol === "https:" && isQuizletHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/** @param {unknown} domain */
function isQuizletCookieDomain(domain) {
  const normalized = String(domain ?? "")
    .toLowerCase()
    .replace(/^\.+/, "");
  return normalized === "quizlet.com" || normalized.endsWith(".quizlet.com");
}

/**
 * Keep only non-empty cookies scoped to quizlet.com / *.quizlet.com (rejects lookalike domains).
 * @param {unknown} cookies
 * @returns {Array<{ name: string, value: string }>}
 */
function filterQuizletCookies(cookies) {
  /** @type {Array<{ name: string, value: string }>} */
  const filtered = [];
  if (!Array.isArray(cookies)) return filtered;
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string") continue;
    if (!cookie.name || !cookie.value) continue;
    if (!isQuizletCookieDomain(cookie.domain)) continue;
    filtered.push({ name: cookie.name, value: cookie.value });
  }
  return filtered;
}

/**
 * Single-flight, passwordless Quizlet login in a dedicated Chrome profile.
 * Polls a quizlet.com page target over CDP for the session cookies, validates them, and only then
 * replaces the saved session. Failures/timeouts/cancellation leave the existing session untouched.
 */
export class LoginManager {
  #sessionStore;
  #stateStore;
  #client;
  #profileDir;
  #chromePath;
  #defaultTimeoutSeconds;
  #defaultWaitSeconds;
  #logger;
  #fetchImpl;
  #WebSocketImpl;
  #browser;
  #snapshot = { attemptId: null, status: "idle", startedAt: null, finishedAt: null, reason: null };
  #active = false;
  #attempt = null;
  /** @type {Set<{ attemptId: string, resolve: (snapshot: any) => void, timer: ReturnType<typeof setTimeout> }>} */
  #waiters = new Set();

  /**
   * @param {{
   *   sessionStore?: any,
   *   stateStore?: any,
   *   client?: any,
   *   profileDir?: string,
   *   chromePath?: string,
   *   timeoutSeconds?: number,
   *   waitSeconds?: number,
   *   logger?: any,
   *   fetchImpl?: typeof fetch,
   *   WebSocketImpl?: typeof WebSocket,
   *   browser?: { findChromePath?: Function, launchChrome?: Function, closeChrome?: Function },
   * }} [options]
   */
  constructor({
    sessionStore,
    stateStore,
    client,
    profileDir,
    chromePath,
    timeoutSeconds = 300,
    waitSeconds = 20,
    logger = console,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    browser,
  } = {}) {
    this.#sessionStore = sessionStore;
    this.#stateStore = stateStore;
    this.#client = client;
    this.#profileDir = profileDir;
    this.#chromePath = chromePath;
    this.#defaultTimeoutSeconds = resolvePositiveNumber(timeoutSeconds, 300);
    this.#defaultWaitSeconds = resolveNonNegativeNumber(waitSeconds, 20);
    this.#logger = logger;
    this.#fetchImpl = fetchImpl;
    this.#WebSocketImpl = WebSocketImpl;
    // Bind injected methods to the injected browser object so fakes can keep state on `this`.
    this.#browser = {
      findChromePath: browser?.findChromePath ? browser.findChromePath.bind(browser) : findChromePath,
      launchChrome: browser?.launchChrome ? browser.launchChrome.bind(browser) : launchChrome,
      closeChrome: browser?.closeChrome ? browser.closeChrome.bind(browser) : closeChrome,
    };
  }

  /** @returns {boolean} */
  get active() {
    return this.#active;
  }

  isActive() {
    return this.#active;
  }

  /** @returns {{ attemptId: string | null, status: string, startedAt: string | null, finishedAt: string | null, reason: string | null, pending: boolean }} */
  snapshot() {
    const current = this.#snapshot;
    return {
      attemptId: current.attemptId,
      status: current.status,
      startedAt: current.startedAt,
      finishedAt: current.finishedAt,
      reason: current.reason,
      pending: current.status === "starting" || current.status === "waiting" || current.status === "validating",
    };
  }

  /**
   * Begin (or join) a login attempt. Returns immediately; the browser/poll loop runs in the background.
   * @param {{ timeoutSeconds?: number }} [options]
   */
  async start({ timeoutSeconds } = {}) {
    if (this.#active && this.#attempt) return this.snapshot();

    const timeout = resolvePositiveNumber(timeoutSeconds, this.#defaultTimeoutSeconds);
    const startedAt = new Date().toISOString();
    const attempt = {
      attemptId: randomUUID(),
      startedAt,
      deadline: Date.now() + timeout * 1000,
      timeoutSeconds: timeout,
      cancelled: false,
      settled: false,
      /** @type {{ pid?: number, port: number, wsPath?: string, closeRequested?: boolean } | null} */
      chrome: null,
      /** @type {string | null} */
      lastValidationCookie: null,
      lastValidationAt: 0,
      /** @type {(() => void) | null} */
      wake: null,
    };
    this.#attempt = attempt;
    this.#active = true;
    this.#snapshot = { attemptId: attempt.attemptId, status: "starting", startedAt, finishedAt: null, reason: null };

    await this.#persistLogin({
      attemptId: attempt.attemptId,
      status: "starting",
      startedAt,
      finishedAt: null,
      reason: null,
    });

    if (!this.#isAborted(attempt)) {
      this.#run(attempt).catch((error) => {
        const reason = safeReason(error);
        this.#finishAttempt(attempt, { status: "failed", reason }).catch(() => {});
      });
    }
    return this.snapshot();
  }

  /**
   * Wait until the current attempt settles or `ms` elapses. Never throws.
   * @param {number} [ms]
   */
  async waitForCompletion(ms) {
    const attempt = this.#attempt;
    if (!attempt || !this.#active) return this.snapshot();
    const waitMsRaw = Number(ms);
    const waitMs = Number.isFinite(waitMsRaw) ? Math.max(0, waitMsRaw) : this.#defaultWaitSeconds * 1000;
    if (waitMs <= 0) return this.snapshot();

    return await new Promise((resolve) => {
      /** @type {{ attemptId: string, resolve: (snapshot: any) => void, timer: ReturnType<typeof setTimeout> | null }} */
      const waiter = { attemptId: attempt.attemptId, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        resolve(this.snapshot());
      }, waitMs);
      this.#waiters.add(waiter);
    });
  }

  /**
   * Start (or join) a login and wait up to `waitSeconds` for it to settle.
   * @param {{ timeoutSeconds?: number, waitSeconds?: number }} [options]
   */
  async login({ timeoutSeconds, waitSeconds } = {}) {
    await this.start({ timeoutSeconds });
    if (!this.#active) return this.snapshot();
    const waitSecondsResolved = resolveNonNegativeNumber(waitSeconds, this.#defaultWaitSeconds);
    return await this.waitForCompletion(waitSecondsResolved * 1000);
  }

  /** Cancel the active attempt (safe to call repeatedly). */
  async cancel() {
    const attempt = this.#attempt;
    if (!attempt || !this.#active || attempt.settled) return this.snapshot();
    attempt.cancelled = true;
    this.#log("Quizlet sign-in cancelled.");
    return await this.#finishAttempt(attempt, { status: "cancelled", reason: CANCELLED_REASON });
  }

  async dispose() {
    return await this.cancel();
  }

  /** @param {any} attempt */
  #isAborted(attempt) {
    return attempt.cancelled || attempt.settled;
  }

  /** @param {string} message @param {"info" | "warn"} [level] */
  #log(message, level = "info") {
    const logger = this.#logger;
    if (!logger) return;
    try {
      if (logger === console) {
        // MCP stdio uses stdout for JSON-RPC; keep default-console lifecycle logs on stderr.
        console.error(message);
        return;
      }
      const fn =
        typeof logger[level] === "function"
          ? logger[level]
          : typeof logger.error === "function"
            ? logger.error
            : typeof logger.info === "function"
              ? logger.info
              : null;
      if (fn) fn.call(logger, message);
    } catch {
      // Logging must never break login.
    }
  }

  /** @param {any} attempt @param {string} status @param {string | null} [finishedAt] @param {string | null} [reason] */
  #loginState(attempt, status, finishedAt = null, reason = null) {
    return {
      attemptId: attempt.attemptId,
      status,
      startedAt: attempt.startedAt,
      finishedAt,
      reason,
    };
  }

  /** @param {any} login */
  async #persistLogin(login) {
    try {
      await this.#stateStore?.update?.({ login: { ...login } });
    } catch (error) {
      this.#log(`Could not persist login state: ${errorMessage(error)}`, "warn");
    }
  }

  /** @param {any} attempt @param {string} status */
  #setStatus(attempt, status) {
    if (attempt.settled || this.#attempt !== attempt) return;
    this.#snapshot = {
      attemptId: attempt.attemptId,
      status,
      startedAt: attempt.startedAt,
      finishedAt: null,
      reason: null,
    };
  }

  /** @param {any} attempt @param {number} ms */
  #sleep(attempt, ms) {
    return new Promise((resolve) => {
      if (attempt.cancelled || attempt.settled) {
        resolve(undefined);
        return;
      }
      const timer = setTimeout(
        () => {
          attempt.wake = null;
          resolve(undefined);
        },
        Math.max(0, ms),
      );
      attempt.wake = () => {
        clearTimeout(timer);
        attempt.wake = null;
        resolve(undefined);
      };
    });
  }

  /** @param {any} attempt */
  async #closeAttemptChrome(attempt) {
    const chrome = attempt?.chrome;
    if (!chrome || chrome.closeRequested) return;
    chrome.closeRequested = true;
    try {
      await this.#browser.closeChrome({ pid: chrome.pid, port: chrome.port, wsPath: chrome.wsPath });
    } catch {
      // best-effort only
    }
  }

  /** @param {string} attemptId @param {any} snapshot */
  #resolveWaiters(attemptId, snapshot) {
    for (const waiter of Array.from(this.#waiters)) {
      if (waiter.attemptId !== attemptId) continue;
      this.#waiters.delete(waiter);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve({ ...snapshot });
    }
  }

  /**
   * @param {any} attempt
   * @param {{ status: string, reason?: string | null, finishedAt?: string, persistLogin?: boolean }} outcome
   */
  async #finishAttempt(attempt, { status, reason = null, finishedAt = new Date().toISOString(), persistLogin = true }) {
    if (attempt.settled) return this.snapshot();
    attempt.settled = true;
    if (this.#attempt === attempt) {
      this.#attempt = null;
      this.#active = false;
    }
    const terminalSnapshot = {
      attemptId: attempt.attemptId,
      status,
      startedAt: attempt.startedAt,
      finishedAt,
      reason,
    };
    this.#snapshot = { ...terminalSnapshot };
    const waiterSnapshot = { ...terminalSnapshot, pending: false };
    if (attempt.wake) attempt.wake();

    try {
      if (persistLogin) {
        await this.#persistLogin(this.#loginState(attempt, status, finishedAt, reason));
      }
      await this.#closeAttemptChrome(attempt);
    } finally {
      this.#resolveWaiters(attempt.attemptId, waiterSnapshot);
    }
    return { ...waiterSnapshot };
  }

  /** @param {any} attempt */
  async #run(attempt) {
    try {
      if (this.#isAborted(attempt)) return;
      this.#log("Starting Quizlet sign-in.");
      const chromePath = await this.#browser.findChromePath({ explicitPath: this.#chromePath });
      if (this.#isAborted(attempt)) return;
      if (!chromePath) {
        throw new QuizletError("Google Chrome was not found. Install Chrome or set QUIZLET_CHROME_PATH.", {
          code: ErrorCode.BROWSER_UNAVAILABLE,
        });
      }

      this.#log("Launching Chrome for Quizlet sign-in.");
      const launched = await this.#browser.launchChrome({
        chromePath,
        profileDir: this.#profileDir,
        url: LOGIN_URL,
      });
      if (!launched || !launched.port) {
        throw new QuizletError("Chrome started but its DevTools port did not appear.", {
          code: ErrorCode.BROWSER_UNAVAILABLE,
        });
      }
      attempt.chrome = { pid: launched.pid, port: launched.port, wsPath: launched.wsPath };
      if (this.#isAborted(attempt)) {
        await this.#closeAttemptChrome(attempt);
        return;
      }

      this.#setStatus(attempt, "waiting");
      await this.#persistLogin(this.#loginState(attempt, "waiting"));
      if (this.#isAborted(attempt)) return;
      this.#log("Chrome is open; waiting for Quizlet sign-in.");

      while (!this.#isAborted(attempt)) {
        if (Date.now() >= attempt.deadline) {
          this.#log(`Quizlet sign-in timed out after ${attempt.timeoutSeconds}s.`);
          await this.#finishAttempt(attempt, { status: "timeout", reason: TIMEOUT_REASON });
          return;
        }

        // Errors thrown here come from validateSession / sessionStore and are fatal for the attempt.
        // Per-iteration CDP/target errors are caught inside #pollOnce.
        const done = await this.#pollOnce(attempt);
        if (done) return;
        if (this.#isAborted(attempt)) return;

        const remaining = attempt.deadline - Date.now();
        if (remaining <= 0) {
          this.#log(`Quizlet sign-in timed out after ${attempt.timeoutSeconds}s.`);
          await this.#finishAttempt(attempt, { status: "timeout", reason: TIMEOUT_REASON });
          return;
        }
        await this.#sleep(attempt, Math.min(POLL_INTERVAL_MS, remaining));
      }
    } catch (error) {
      if (this.#isAborted(attempt)) {
        await this.#closeAttemptChrome(attempt);
        return;
      }
      const reason = safeReason(error);
      this.#log(`Quizlet sign-in failed: ${reason}`, "warn");
      await this.#finishAttempt(attempt, { status: "failed", reason });
    }
  }

  /**
   * One poll tick. Returns true once the attempt has settled (authenticated).
   * @param {any} attempt
   */
  async #pollOnce(attempt) {
    const chrome = attempt.chrome;
    if (!chrome) return false;

    let targets;
    try {
      targets = await listPageTargets(chrome.port, { fetchImpl: this.#fetchImpl });
    } catch {
      return false;
    }
    if (this.#isAborted(attempt)) return false;

    const target = (Array.isArray(targets) ? targets : []).find(
      (entry) =>
        entry &&
        entry.type === "page" &&
        typeof entry.webSocketDebuggerUrl === "string" &&
        entry.webSocketDebuggerUrl.length > 0 &&
        isQuizletPageUrl(entry.url),
    );
    if (!target) return false;

    let captured;
    try {
      captured = await this.#captureFromTarget(target.webSocketDebuggerUrl);
    } catch {
      // Target closed or navigated mid-capture; try again on the next tick.
      return false;
    }
    if (!captured || this.#isAborted(attempt)) return false;

    // Throttle re-validation: only when cookies changed or ~2s passed since the last attempt.
    const now = Date.now();
    if (captured.cookie === attempt.lastValidationCookie && now - attempt.lastValidationAt < VALIDATION_RETRY_MS) {
      return false;
    }
    attempt.lastValidationCookie = captured.cookie;
    attempt.lastValidationAt = now;

    this.#setStatus(attempt, "validating");
    await this.#persistLogin(this.#loginState(attempt, "validating"));
    if (this.#isAborted(attempt)) return false;

    const session = {
      v: 1,
      cookie: captured.cookie,
      userAgent: captured.userAgent,
      securityToken: captured.securityToken,
      savedAt: new Date().toISOString(),
      validatedAt: null,
      userId: userIdFromQtj(captured.cookie),
    };

    const ok = await this.#client.validateSession(session);
    if (this.#isAborted(attempt)) return false;

    if (!ok) {
      attempt.lastValidationAt = Date.now();
      this.#setStatus(attempt, "waiting");
      await this.#persistLogin(this.#loginState(attempt, "waiting"));
      return false;
    }

    session.validatedAt = new Date().toISOString();
    await this.#sessionStore.set(session);
    if (this.#isAborted(attempt)) return false;

    const finishedAt = new Date().toISOString();
    try {
      await this.#stateStore?.update?.({
        session: {
          authenticated: true,
          storage: this.#sessionStore.backend ?? "unknown",
          savedAt: session.savedAt,
          validatedAt: session.validatedAt,
          userId: session.userId,
          username: null,
        },
        login: {
          attemptId: attempt.attemptId,
          status: "authenticated",
          startedAt: attempt.startedAt,
          finishedAt,
          reason: null,
        },
      });
    } catch (error) {
      this.#log(`Could not persist authenticated state: ${errorMessage(error)}`, "warn");
    }

    this.#log("Quizlet sign-in complete; session validated and saved.");
    await this.#finishAttempt(attempt, {
      status: "authenticated",
      reason: null,
      finishedAt,
      persistLogin: false,
    });
    return true;
  }

  /** @param {string} wsUrl */
  async #captureFromTarget(wsUrl) {
    return await withCdpConnection(
      wsUrl,
      async (conn) => {
        const cookieResult = await conn.send("Network.getAllCookies");
        const quizletCookies = filterQuizletCookies(cookieResult?.cookies);
        const cookieHeader = buildCookieHeader(quizletCookies);
        const securityToken = cookieValue(cookieHeader, "qtkn");
        if (!cookieValue(cookieHeader, "qltj") || !securityToken) return null;

        const uaResult = await conn.send("Runtime.evaluate", {
          expression: "navigator.userAgent",
          returnByValue: true,
        });
        const uaValue = uaResult?.result?.value;
        const userAgent = typeof uaValue === "string" && uaValue ? uaValue : null;
        return { cookie: cookieHeader, securityToken, userAgent };
      },
      { WebSocketImpl: this.#WebSocketImpl, timeoutMs: CAPTURE_TIMEOUT_MS },
    );
  }
}
