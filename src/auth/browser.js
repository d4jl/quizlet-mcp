import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ErrorCode, QuizletError } from "../errors.js";
import { CdpConnection, readDevToolsActivePort } from "./cdp.js";

const DEVTOOLS_PORT_TIMEOUT_MS = 20_000;

/**
 * True only for quizlet.com and its subdomains (never for lookalike hosts).
 * @param {string} hostname
 */
export function isQuizletHostname(hostname) {
  const host = String(hostname ?? "").toLowerCase();
  return host === "quizlet.com" || host.endsWith(".quizlet.com");
}

/** @param {NodeJS.ProcessEnv} env @param {string} name */
function getEnv(env, name) {
  if (!env) return undefined;
  if (env[name] !== undefined) return env[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined) return value;
  }
  return undefined;
}

/** @param {unknown} value */
function normalizeCandidate(value) {
  if (typeof value !== "string") return null;
  let trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      trimmed = trimmed.slice(1, -1).trim();
    }
  }
  return trimmed || null;
}

/** @param {string} candidate */
async function defaultExists(candidate) {
  try {
    await fs.access(candidate, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function platformCandidates(env) {
  if (process.platform === "win32") {
    const candidates = [];
    const programFiles = getEnv(env, "ProgramFiles") || "C:\\Program Files";
    const programFilesX86 = getEnv(env, "ProgramFiles(x86)") || "C:\\Program Files (x86)";
    const localAppData = getEnv(env, "LOCALAPPDATA") || path.win32.join(os.homedir(), "AppData", "Local");
    candidates.push(path.win32.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"));
    candidates.push(path.win32.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"));
    candidates.push(path.win32.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"));
    return candidates;
  }

  if (process.platform === "darwin") {
    const home = os.homedir();
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.posix.join(home, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      path.posix.join(home, "Applications", "Chromium.app", "Contents", "MacOS", "Chromium"),
    ];
  }

  const candidates = [];
  const pathDirs = String(getEnv(env, "PATH") || "")
    .split(path.delimiter)
    .filter(Boolean);
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
  for (const dir of pathDirs) {
    for (const name of names) {
      candidates.push(path.posix.join(dir, name));
    }
  }
  candidates.push("/snap/bin/chromium");
  return candidates;
}

/**
 * Locate a Chrome/Chromium executable:
 * explicitPath → QUIZLET_CHROME_PATH → CHROME_PATH → OS candidates → chrome-launcher.
 * @param {{ explicitPath?: string, env?: NodeJS.ProcessEnv, exists?: (candidate: string) => Promise<boolean> | boolean }} [options]
 * @returns {Promise<string>}
 */
export async function findChromePath({ explicitPath, env = process.env, exists = defaultExists } = {}) {
  const check = async (candidate) => {
    try {
      return Boolean(await exists(candidate));
    } catch {
      return false;
    }
  };

  const seen = new Set();
  const ordered = [
    explicitPath,
    getEnv(env, "QUIZLET_CHROME_PATH"),
    getEnv(env, "CHROME_PATH"),
    ...platformCandidates(env || {}),
  ];
  for (const raw of ordered) {
    const candidate = normalizeCandidate(raw);
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (await check(candidate)) return candidate;
  }

  try {
    const { Launcher } = await import("chrome-launcher");
    const installations = typeof Launcher?.getInstallations === "function" ? Launcher.getInstallations() : [];
    const candidate = normalizeCandidate(Array.isArray(installations) ? installations[0] : null);
    if (candidate && !seen.has(candidate) && (await check(candidate))) return candidate;
  } catch {
    // chrome-launcher discovery is best-effort.
  }

  throw new QuizletError("Google Chrome was not found. Install Chrome or set QUIZLET_CHROME_PATH.", {
    code: ErrorCode.BROWSER_UNAVAILABLE,
  });
}

/** @param {number} pid */
export function isProcessAlive(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return false;
  try {
    process.kill(numericPid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Flags for the dedicated sign-in window. Recent Chrome versions (155+) treat an ephemeral
 * `--remote-debugging-port=0` as automation and expose `navigator.webdriver === true`, which makes
 * Cloudflare's challenge loop forever and blocks sign-in. Disabling the AutomationControlled Blink
 * feature keeps `navigator.webdriver` false for the human signing in; the captcha itself is still
 * shown and solved normally when Quizlet challenges the session.
 */
export const CHROME_SIGN_IN_FLAGS = Object.freeze([
  "--remote-debugging-port=0",
  "--disable-blink-features=AutomationControlled",
  "--no-first-run",
  "--no-default-browser-check",
  "--new-window",
]);

/**
 * Extra flags for the container image (QUIZLET_DOCKER=1). Docker's default seccomp profile blocks
 * Chromium's namespace sandbox and /dev/shm is usually too small for Quizlet's sign-in page. The
 * container itself isolates Chromium, and the server still runs as the unprivileged node user.
 */
export const DOCKER_CHROME_FLAGS = Object.freeze(["--no-sandbox", "--disable-dev-shm-usage"]);

/**
 * Build the Chrome command line for the dedicated sign-in window.
 * @param {{ profileDir: string, url: string, env?: NodeJS.ProcessEnv }} options
 * @returns {string[]}
 */
export function chromeLaunchArgs({ profileDir, url, env = process.env }) {
  const docker = ["1", "true", "yes"].includes(String(getEnv(env, "QUIZLET_DOCKER") || "").toLowerCase());
  return [`--user-data-dir=${profileDir}`, ...CHROME_SIGN_IN_FLAGS, ...(docker ? DOCKER_CHROME_FLAGS : []), url];
}

/**
 * Launch a headed Chrome with a dedicated profile and an ephemeral DevTools port.
 * @param {{ chromePath: string, profileDir: string, url: string, env?: NodeJS.ProcessEnv }} options
 * @returns {Promise<{ pid: number | undefined, port: number, wsPath: string }>}
 */
export async function launchChrome({ chromePath, profileDir, url, env = process.env }) {
  try {
    await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
    try {
      await fs.chmod(profileDir, 0o700);
    } catch {
      // Windows may ignore chmod; best-effort only.
    }
  } catch (error) {
    throw new QuizletError(`Could not create the Chrome profile directory: ${error?.message || error}`, {
      code: ErrorCode.BROWSER_UNAVAILABLE,
      cause: error,
    });
  }

  // Avoid reading a stale port file from an earlier run.
  try {
    await fs.rm(path.join(profileDir, "DevToolsActivePort"), { force: true });
  } catch {
    // ignore
  }

  let child;
  try {
    child = spawn(chromePath, chromeLaunchArgs({ profileDir, url, env }), {
      detached: true,
      stdio: "ignore",
      env,
      windowsHide: false,
    });
  } catch (error) {
    throw new QuizletError(`Chrome could not be started: ${error?.message || error}`, {
      code: ErrorCode.BROWSER_UNAVAILABLE,
      cause: error,
    });
  }

  /** @type {Error | null} */
  let spawnError = null;
  const errorSignal = new Promise((resolve) => {
    child.once("error", (error) => {
      spawnError = error;
      resolve(undefined);
    });
  });
  child.unref();

  const portPromise = readDevToolsActivePort(profileDir, { timeoutMs: DEVTOOLS_PORT_TIMEOUT_MS });
  portPromise.catch(() => {
    // Handled via the race below; prevents an unhandled rejection if spawn fails first.
  });

  /** @type {{ type: "port", value: { port: number, wsPath: string } } | { type: "timeout", error: unknown } | { type: "error" }} */
  const outcome = await Promise.race([
    portPromise.then(
      (value) => ({ type: /** @type {const} */ ("port"), value }),
      (error) => ({ type: /** @type {const} */ ("timeout"), error }),
    ),
    errorSignal.then(() => ({ type: /** @type {const} */ ("error") })),
  ]);

  if (outcome.type === "port") {
    return { pid: child.pid, port: outcome.value.port, wsPath: outcome.value.wsPath };
  }
  if (outcome.type === "error") {
    const message = spawnError?.message || "spawn failed";
    throw new QuizletError(`Chrome could not be started: ${message}`, {
      code: ErrorCode.BROWSER_UNAVAILABLE,
      cause: spawnError,
    });
  }

  if (child.pid) {
    try {
      await closeChrome({ pid: child.pid });
    } catch {
      // best-effort
    }
  }
  throw new QuizletError("Chrome started but its DevTools port did not appear.", {
    code: ErrorCode.BROWSER_UNAVAILABLE,
  });
}

/**
 * Best-effort Chrome shutdown: CDP Browser.close, then process kill fallback. Never throws.
 * @param {{ pid?: number, port?: number, wsPath?: string, WebSocketImpl?: typeof WebSocket, timeoutMs?: number }} [options]
 * @returns {Promise<{ closed: boolean }>}
 */
export async function closeChrome({ pid, port, wsPath, WebSocketImpl, timeoutMs = 3000 } = {}) {
  let closed = false;
  try {
    if (port && wsPath) {
      let conn = null;
      try {
        conn = await CdpConnection.connect(`ws://127.0.0.1:${port}${wsPath}`, {
          timeoutMs: Math.min(Math.max(500, Number(timeoutMs) || 3000), 2000),
          WebSocketImpl,
        });
        try {
          await conn.send("Browser.close");
          closed = true;
        } finally {
          await conn.close();
        }
        await delay(300);
      } catch {
        // Fall back to killing the process below.
      }
    }

    // A graceful Browser.close was accepted; don't risk killing an unrelated process if the PID was reused.
    if (closed) return { closed: true };

    if (pid && isProcessAlive(pid)) {
      try {
        if (process.platform === "win32") {
          spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        } else {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // ignore
          }
          await delay(500);
          if (isProcessAlive(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // ignore
            }
            await delay(100);
          }
        }
      } catch {
        // best-effort only
      }
      if (!isProcessAlive(pid)) {
        closed = true;
      } else {
        await delay(200);
        if (!isProcessAlive(pid)) closed = true;
      }
    } else if (pid && !closed) {
      // Process is already gone.
      closed = true;
    }
  } catch {
    // Never throw from shutdown.
  }
  return { closed };
}
