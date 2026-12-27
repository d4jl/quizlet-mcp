import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { readJsonFile, writeJsonAtomic } from "../state.js";
import { isQuizletHostname } from "./browser.js";
import { listPageTargets, readDevToolsActivePort, withCdpConnection } from "./cdp.js";

export const LOGIN_VIEW_URI = "ui://quizlet-mcp/login.html";
export const VIEW_META_KEY = "quizlet-mcp/login-view";
export const GRANT_LIFETIME_MS = 30 * 60 * 1000;

const VIEW_TEMPLATE_URL = new URL("../app/login-view.html", import.meta.url);
const SDK_BUNDLE_SPECIFIER = "@modelcontextprotocol/ext-apps/app-with-deps";
const SDK_PLACEHOLDER = "<!--EXT_APPS_SDK-->";
const DEFAULT_GEOMETRY = "1280x720";
const MAX_FRAME_BASE64 = 768 * 1024;
const SCREENSHOT_QUALITY = 60;
const SCREENSHOT_FALLBACK_QUALITY = 40;
const DEVTOOLS_PORT_TIMEOUT_MS = 2000;
const MAX_INPUT_EVENTS = 64;
const MAX_INPUT_TEXT = 4096;

const defaultCdp = { readDevToolsActivePort, listPageTargets, withCdpConnection };

const MODIFIER_BITS = Object.freeze({ Alt: 1, Control: 2, Meta: 4, Shift: 8 });

/** @type {Record<string, { code: string, windowsVirtualKeyCode: number }>} */
const NAMED_KEYS = Object.freeze({
  Enter: { code: "Enter", windowsVirtualKeyCode: 13 },
  Tab: { code: "Tab", windowsVirtualKeyCode: 9 },
  Backspace: { code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { code: "Delete", windowsVirtualKeyCode: 46 },
  Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
  ArrowUp: { code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { code: "Home", windowsVirtualKeyCode: 36 },
  End: { code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { code: "PageDown", windowsVirtualKeyCode: 34 },
});

/**
 * @typedef {{ v: 1, attemptId: string, openId: string, grant: string, createdAt: number }} LoginViewRecord
 */

/** @type {string | null} */
let cachedViewerHtml = null;

/**
 * Build the self-contained sign-in view HTML with the ext-apps client bundle inlined.
 * The result is cached for the lifetime of the process.
 * @returns {string}
 */
export function loadViewerHtml() {
  if (cachedViewerHtml !== null) return cachedViewerHtml;
  const template = readFileSync(fileURLToPath(VIEW_TEMPLATE_URL), "utf8");
  if (!template.includes(SDK_PLACEHOLDER)) {
    throw new Error(`Sign-in view template is missing the ${SDK_PLACEHOLDER} placeholder.`);
  }
  const sdkPath = fileURLToPath(import.meta.resolve(SDK_BUNDLE_SPECIFIER));
  const bundle = readFileSync(sdkPath, "utf8");
  if (/<\/script/i.test(bundle) || bundle.includes("<!--")) {
    throw new Error("The embedded ext-apps client bundle contains unsafe HTML sequences.");
  }
  const exportMatch = bundle.match(/\bexport\s*\{([^}]*)\}\s*;?\s*$/);
  if (!exportMatch) throw new Error("The embedded ext-apps client bundle has no trailing export list.");
  const exportList = exportMatch[1];
  const aliased = exportList.match(/(?:^|,)\s*([A-Za-z0-9_$]+)\s+as\s+App\s*(?:,|$)/);
  const direct = /(?:^|,)\s*App\s*(?:,|$)/.test(exportList);
  const appName = aliased ? aliased[1] : direct ? "App" : null;
  if (!appName) throw new Error("The embedded ext-apps client bundle does not export App.");
  const body = bundle.slice(0, exportMatch.index).trimEnd();
  const sdkScript = [
    '<script type="module">',
    body,
    `globalThis.quizletLoginSdk = Object.freeze({ App: ${appName} });`,
    "</script>",
  ].join("\n");
  cachedViewerHtml = template.replace(SDK_PLACEHOLDER, () => sdkScript);
  return cachedViewerHtml;
}

/** @param {unknown} value @returns {value is string} */
function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

/** @param {unknown} value @returns {value is LoginViewRecord} */
function isValidRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = /** @type {Record<string, unknown>} */ (value);
  return (
    record.v === 1 &&
    isNonEmptyString(record.attemptId) &&
    isNonEmptyString(record.openId) &&
    isNonEmptyString(record.grant) &&
    typeof record.createdAt === "number" &&
    Number.isFinite(record.createdAt)
  );
}

/**
 * Constant-time comparison of two strings via their SHA-256 digests.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const digestA = createHash("sha256").update(a).digest();
  const digestB = createHash("sha256").update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

/** @param {unknown} value @returns {number} */
function clampFraction(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/** @param {unknown} geometry @returns {{ width: number, height: number } | null} */
function parseGeometry(geometry) {
  if (typeof geometry !== "string") return null;
  const match = /^(\d{1,5})x(\d{1,5})$/.exec(geometry);
  if (!match) return null;
  const width = Number.parseInt(match[1], 10);
  const height = Number.parseInt(match[2], 10);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

/**
 * True only for a Chrome page target on an https Quizlet host with a DevTools WebSocket.
 * @param {any} target
 */
function isQuizletPageTarget(target) {
  if (!target || target.type !== "page") return false;
  if (!isNonEmptyString(target.id) || !isNonEmptyString(target.webSocketDebuggerUrl)) return false;
  try {
    const parsed = new URL(String(target.url));
    return parsed.protocol === "https:" && isQuizletHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Apply one normalized input event over CDP. Returns true when the event was applied.
 * @param {{ send: (method: string, params?: Record<string, unknown>) => Promise<any> }} conn
 * @param {any} event
 * @param {number} width
 * @param {number} height
 */
async function applyInputEvent(conn, event, width, height) {
  if (!event || typeof event !== "object") return false;
  switch (event.type) {
    case "click": {
      if (!Number.isFinite(event.x) || !Number.isFinite(event.y)) return false;
      const button = event.button === undefined ? "left" : event.button;
      if (button !== "left" && button !== "middle" && button !== "right") return false;
      const x = Math.round(clampFraction(event.x) * width);
      const y = Math.round(clampFraction(event.y) * height);
      await conn.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
      await conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
      return true;
    }
    case "wheel": {
      if (!Number.isFinite(event.x) || !Number.isFinite(event.y) || !Number.isFinite(event.dy)) return false;
      const x = Math.round(clampFraction(event.x) * width);
      const y = Math.round(clampFraction(event.y) * height);
      await conn.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: event.dy });
      return true;
    }
    case "key": {
      if (typeof event.key !== "string" || event.key.length < 1 || event.key.length > 16) return false;
      const rawModifiers = Array.isArray(event.modifiers) ? event.modifiers : [];
      let modifiers = 0;
      for (const name of rawModifiers) {
        const bit =
          typeof name === "string" && Object.prototype.hasOwnProperty.call(MODIFIER_BITS, name)
            ? MODIFIER_BITS[name]
            : undefined;
        if (bit === undefined) return false;
        modifiers |= bit;
      }
      const key = event.key;
      let windowsVirtualKeyCode;
      let code;
      if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, key)) {
        windowsVirtualKeyCode = NAMED_KEYS[key].windowsVirtualKeyCode;
        code = NAMED_KEYS[key].code;
      } else if (key.length === 1) {
        windowsVirtualKeyCode = key.toUpperCase().charCodeAt(0);
        code = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key;
      } else {
        return false;
      }
      const fields = { key, code, windowsVirtualKeyCode, modifiers };
      const commandModifier = MODIFIER_BITS.Alt | MODIFIER_BITS.Control | MODIFIER_BITS.Meta;
      const printable = key.length === 1 && (modifiers & commandModifier) === 0;
      await conn.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...fields });
      if (printable) {
        await conn.send("Input.dispatchKeyEvent", { type: "char", text: key, unmodifiedText: key, ...fields });
      }
      await conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...fields });
      return true;
    }
    case "type":
    case "paste": {
      if (typeof event.text !== "string" || event.text.length < 1 || event.text.length > MAX_INPUT_TEXT) return false;
      await conn.send("Input.insertText", { text: event.text });
      return true;
    }
    default:
      return false;
  }
}

/**
 * Shared-state hub for the in-chat Quizlet sign-in view.
 *
 * The open id + grant are persisted in `<dataDir>/login-view.json` so separate server processes
 * (model-side vs. view-side) share one login attempt. The login Chrome is rediscovered per call
 * through `<profileDir>/DevToolsActivePort`, never held in memory.
 */
export class LoginViewHub {
  /**
   * @param {{
   *   stateStore?: any,
   *   loginManager?: any,
   *   profileDir: string,
   *   viewFile: string,
   *   cdp?: { readDevToolsActivePort: Function, listPageTargets: Function, withCdpConnection: Function },
   *   now?: () => number,
   * }} options
   */
  constructor({ stateStore, loginManager, profileDir, viewFile, cdp = defaultCdp, now = () => Date.now() }) {
    this.stateStore = stateStore;
    this.loginManager = loginManager;
    this.profileDir = profileDir;
    this.viewFile = viewFile;
    this.cdp = cdp ?? defaultCdp;
    this.now = now;
  }

  /**
   * Start a new view session for a login attempt. Supersedes any previous open/grant.
   * @param {string} attemptId
   * @returns {Promise<{ attemptId: string, openId: string }>}
   */
  async open(attemptId) {
    if (!isNonEmptyString(attemptId) || attemptId.length > 64) {
      throw new TypeError("open() requires an attemptId of at most 64 characters.");
    }
    const openId = randomBytes(12).toString("base64url");
    const grant = randomBytes(32).toString("base64url");
    /** @type {LoginViewRecord} */
    const record = { v: 1, attemptId, openId, grant, createdAt: this.now() };
    await writeJsonAtomic(this.viewFile, record);
    return { attemptId, openId };
  }

  /**
   * Exchange the one-time open id for the polling grant. The grant is never returned by open().
   * @param {{ attemptId?: string, openId?: string }} credentials
   * @returns {Promise<{ access: "none" } | { access: "expired" } | { access: "granted", grant: string, attemptId: string, openId: string }>}
   */
  async attach({ attemptId, openId } = {}) {
    const record = await this.#readRecord();
    if (!record) return { access: "none" };
    const attemptOk = safeEqual(record.attemptId, attemptId);
    const openOk = safeEqual(record.openId, openId);
    if (!attemptOk || !openOk) return { access: "none" };
    if (this.#expired(record)) return { access: "expired" };
    return { access: "granted", grant: record.grant, attemptId: record.attemptId, openId: record.openId };
  }

  /**
   * Non-secret summary of the current view access and sign-in state.
   * @param {{ attemptId?: string }} [options]
   * @returns {Promise<{ access: "none" | "expired" | "full", state: string }>}
   */
  async status({ attemptId } = {}) {
    const record = await this.#readRecord();
    if (!record || !safeEqual(record.attemptId, attemptId)) return { access: "none", state: "none" };
    if (this.#expired(record)) return { access: "expired", state: "expired" };
    const derived = this.#deriveState(await this.#readState(), this.#snapshot(), record);
    return { access: "full", state: derived.state };
  }

  /**
   * Fetch the current sign-in screenshot and state. Never returns the grant.
   * @param {{ grant?: string, attemptId?: string, after?: string }} params
   */
  async frame({ grant, attemptId, after = "" } = {}) {
    const record = await this.#readRecord();
    if (!record) return { access: "denied", state: "none", frame: null };
    const grantOk = safeEqual(record.grant, grant);
    const attemptOk = safeEqual(record.attemptId, attemptId);
    if (!grantOk || !attemptOk) return { access: "denied", state: "none", frame: null };
    if (this.#expired(record)) return { access: "expired", state: "expired", frame: null };

    const derived = this.#deriveState(await this.#readState(), this.#snapshot(), record);
    if (derived.state !== "signing_in") {
      return {
        access: "full",
        state: derived.state,
        frame: null,
        ...(derived.reason ? { reason: derived.reason } : {}),
      };
    }

    const target = await this.#findPageTarget((entry) => isQuizletPageTarget(entry));
    if (!target) return { access: "full", state: "signing_in", frame: null, unavailable: true };

    let capture;
    try {
      capture = await this.cdp.withCdpConnection(target.webSocketDebuggerUrl, async (conn) => {
        let geometry = DEFAULT_GEOMETRY;
        try {
          const evaluated = await conn.send("Runtime.evaluate", {
            expression: "`${window.innerWidth}x${window.innerHeight}`",
            returnByValue: true,
          });
          const value = evaluated?.result?.value;
          if (typeof value === "string" && parseGeometry(value)) geometry = value;
        } catch {
          // Fall back to the default geometry when the page cannot be evaluated.
        }

        const first = await conn.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: SCREENSHOT_QUALITY,
        });
        let base64 = typeof first?.data === "string" ? first.data : "";
        if (base64.length > MAX_FRAME_BASE64) {
          const retry = await conn.send("Page.captureScreenshot", {
            format: "jpeg",
            quality: SCREENSHOT_FALLBACK_QUALITY,
          });
          base64 = typeof retry?.data === "string" ? retry.data : "";
        }
        if (!base64 || base64.length > MAX_FRAME_BASE64) return null;
        const hash = createHash("sha256").update(base64).digest("hex").slice(0, 16);
        return { base64, hash, geometry };
      });
    } catch {
      return { access: "full", state: "signing_in", frame: null, unavailable: true };
    }

    if (!capture) return { access: "full", state: "signing_in", frame: null, unavailable: true };

    if (typeof after === "string" && after && after === capture.hash) {
      return {
        access: "full",
        state: "signing_in",
        frame: null,
        unchanged: true,
        hash: capture.hash,
        pageId: target.id,
        geometry: capture.geometry,
      };
    }

    return {
      access: "full",
      state: "signing_in",
      hash: capture.hash,
      pageId: target.id,
      geometry: capture.geometry,
      frame: {
        base64: capture.base64,
        hash: capture.hash,
        geometry: capture.geometry,
        pageId: target.id,
      },
    };
  }

  /**
   * Replay normalized input events onto the current sign-in page.
   * @param {{ grant?: string, attemptId?: string, pageId?: string, geometry?: string, events?: any[] }} params
   */
  async input({ grant, attemptId, pageId, geometry, events } = {}) {
    const record = await this.#readRecord();
    if (!record) return { access: "denied", input: "refused", applied: 0 };
    const grantOk = safeEqual(record.grant, grant);
    const attemptOk = safeEqual(record.attemptId, attemptId);
    if (!grantOk || !attemptOk) return { access: "denied", input: "refused", applied: 0 };
    if (this.#expired(record)) return { access: "expired", input: "refused", applied: 0 };

    const derived = this.#deriveState(await this.#readState(), this.#snapshot(), record);
    if (derived.state !== "signing_in") {
      return { access: "full", state: derived.state, input: "refused", applied: 0 };
    }

    const dims = parseGeometry(geometry);
    if (!dims) return { access: "full", state: "signing_in", input: "refused", applied: 0 };
    if (typeof pageId !== "string" || !pageId) {
      return { access: "full", state: "signing_in", input: "refused", applied: 0 };
    }
    if (!Array.isArray(events) || events.length === 0 || events.length > MAX_INPUT_EVENTS) {
      return { access: "full", state: "signing_in", input: "refused", applied: 0 };
    }
    let textTotal = 0;
    for (const event of events) {
      if (event && (event.type === "type" || event.type === "paste") && typeof event.text === "string") {
        textTotal += event.text.length;
      }
    }
    if (textTotal > MAX_INPUT_TEXT) {
      return { access: "full", state: "signing_in", input: "refused", applied: 0 };
    }

    const target = await this.#findPageTarget((entry) => entry.id === pageId && isQuizletPageTarget(entry));
    if (!target) return { access: "full", state: "signing_in", input: "refused", applied: 0 };

    try {
      const applied = await this.cdp.withCdpConnection(target.webSocketDebuggerUrl, async (conn) => {
        let count = 0;
        for (const event of events) {
          if (await applyInputEvent(conn, event, dims.width, dims.height)) count += 1;
        }
        return count;
      });
      return { access: "full", state: "signing_in", input: "applied", applied };
    } catch {
      return { access: "full", state: "signing_in", input: "refused", applied: 0 };
    }
  }

  /** Remove the persisted view record (best-effort, never throws). */
  async clear() {
    await fs.rm(this.viewFile, { force: true }).catch(() => {});
  }

  /** @returns {Promise<LoginViewRecord | null>} */
  async #readRecord() {
    let value;
    try {
      value = await readJsonFile(this.viewFile, null);
    } catch {
      return null;
    }
    return isValidRecord(value) ? value : null;
  }

  /** @param {LoginViewRecord} record */
  #expired(record) {
    return this.now() - record.createdAt > GRANT_LIFETIME_MS;
  }

  async #readState() {
    try {
      const state = await this.stateStore?.get?.();
      return state && typeof state === "object" ? state : {};
    } catch {
      return {};
    }
  }

  #snapshot() {
    try {
      const snap = this.loginManager?.snapshot?.();
      return snap && typeof snap === "object" ? snap : null;
    } catch {
      return null;
    }
  }

  /**
   * Merge the live LoginManager snapshot (this process) with the persisted state (any process).
   * A fresh process has an idle snapshot; in that case the persisted login status is authoritative.
   * @param {any} state
   * @param {any} snap
   * @returns {{ state: string, reason: string | null }}
   */
  #deriveState(state, snap, record = null) {
    const session = state?.session ?? {};
    const login = state?.login ?? {};
    const persistedStatus = typeof login.status === "string" ? login.status : null;
    const persistedReason = typeof login.reason === "string" && login.reason ? login.reason : null;
    const snapStatus = typeof snap?.status === "string" ? snap.status : null;
    const snapUsable = Boolean(snap && snapStatus && snapStatus !== "idle");
    const terminal = ["failed", "timeout", "cancelled"];

    // A view opened for an earlier sign-in attempt must not drive or observe a different attempt.
    const recordAttempt = typeof record?.attemptId === "string" && record.attemptId ? record.attemptId : null;
    const persistedAttempt = typeof login.attemptId === "string" && login.attemptId ? login.attemptId : null;
    const snapAttempt = typeof snap?.attemptId === "string" && snap.attemptId ? snap.attemptId : null;
    if (
      recordAttempt &&
      ((persistedAttempt && persistedAttempt !== recordAttempt) ||
        (snapUsable && snapAttempt && snapAttempt !== recordAttempt))
    ) {
      return { state: "cancelled", reason: "This sign-in view is no longer active." };
    }

    if (session.authenticated) {
      const liveAuthed = snapUsable && snapStatus === "authenticated";
      const persistedAuthed = !snapUsable && persistedStatus === "authenticated";
      if (liveAuthed || persistedAuthed) return { state: "signed_in", reason: null };
    }
    if (snap?.pending) return { state: "signing_in", reason: null };
    if (snapUsable && terminal.includes(snapStatus)) {
      const snapReason = typeof snap.reason === "string" && snap.reason ? snap.reason : null;
      return { state: snapStatus, reason: snapReason ?? persistedReason };
    }
    if (persistedStatus === "starting" || persistedStatus === "waiting" || persistedStatus === "validating") {
      return { state: "signing_in", reason: null };
    }
    if (persistedStatus && terminal.includes(persistedStatus)) {
      return { state: persistedStatus, reason: persistedReason };
    }
    return { state: "signing_in", reason: null };
  }

  /**
   * Locate the first matching page target, tolerating a missing port file / closed Chrome.
   * @param {(target: any) => boolean} predicate
   */
  async #findPageTarget(predicate) {
    let targets;
    try {
      const active = await this.cdp.readDevToolsActivePort(this.profileDir, {
        timeoutMs: DEVTOOLS_PORT_TIMEOUT_MS,
      });
      if (!active || !active.port) return null;
      targets = await this.cdp.listPageTargets(active.port);
    } catch {
      return null;
    }
    if (!Array.isArray(targets)) return null;
    return targets.find((entry) => entry && predicate(entry)) ?? null;
  }
}
