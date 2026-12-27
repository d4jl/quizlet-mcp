import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Poll `<profileDir>/DevToolsActivePort` for the Chrome DevTools port and browser WebSocket path.
 * @param {string} profileDir
 * @param {{ timeoutMs?: number, pollMs?: number }} [options]
 * @returns {Promise<{ port: number, wsPath: string }>}
 */
export async function readDevToolsActivePort(profileDir, { timeoutMs = 15000, pollMs = 200 } = {}) {
  const filePath = path.join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  const interval = Math.max(1, Number(pollMs) || 200);

  for (;;) {
    const parsed = await tryReadDevToolsActivePort(filePath);
    if (parsed) return parsed;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error("DevToolsActivePort did not appear");
    }
    await delay(Math.min(interval, remaining));
  }
}

/**
 * @param {string} filePath
 * @returns {Promise<{ port: number, wsPath: string } | null>}
 */
async function tryReadDevToolsActivePort(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/);
  const portLine = (lines[0] ?? "").trim();
  const wsPath = (lines[1] ?? "").trim();
  if (!/^\d+$/.test(portLine)) return null;
  const port = Number.parseInt(portLine, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (!wsPath || !wsPath.startsWith("/")) return null;
  return { port, wsPath };
}

/**
 * List Chrome DevTools targets via the local HTTP endpoint.
 * @param {number} port
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<Array<{ id: string, type: string, url: string, title: string, webSocketDebuggerUrl: string }>>}
 */
export async function listPageTargets(port, { timeoutMs = 5000, fetchImpl = globalThis.fetch } = {}) {
  const url = `http://127.0.0.1:${port}/json/list`;
  if (typeof fetchImpl !== "function") {
    throw new Error("Failed to list Chrome targets: fetch is not available");
  }
  let response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new Error(`Failed to list Chrome targets: ${errorMessage(error)}`, { cause: error });
  }
  if (!response || !response.ok) {
    throw new Error(`Failed to list Chrome targets: HTTP ${response?.status ?? "error"}`);
  }
  let data;
  try {
    data = await response.json();
  } catch (error) {
    throw new Error(`Failed to list Chrome targets: invalid JSON (${errorMessage(error)})`, { cause: error });
  }
  if (!Array.isArray(data)) {
    throw new Error("Failed to list Chrome targets: unexpected response");
  }
  return data.map((target) => ({
    id: target?.id,
    type: target?.type,
    url: target?.url,
    title: target?.title,
    webSocketDebuggerUrl: safeDevToolsWebSocketUrl(target?.webSocketDebuggerUrl, port),
  }));
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Only accept a DevTools WebSocket URL that targets the same loopback port and looks like a CDP endpoint.
 * This prevents a stale/tampered /json/list response from pointing frame/input traffic at another host or port.
 * @param {unknown} value
 * @param {number} expectedPort
 * @returns {string | undefined}
 */
export function safeDevToolsWebSocketUrl(value, expectedPort) {
  if (typeof value !== "string" || value === "") return undefined;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "ws:") return undefined;
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return undefined;
  const urlPort = parsed.port ? Number(parsed.port) : 80;
  const port = Number(expectedPort);
  if (Number.isInteger(port) && port > 0 && urlPort !== port) return undefined;
  if (!parsed.pathname.startsWith("/devtools/")) return undefined;
  return value;
}

/**
 * @param {any} ws
 * @param {string} type
 * @param {(event: any) => void} handler
 */
function addWsListener(ws, type, handler) {
  if (typeof ws.addEventListener === "function") {
    ws.addEventListener(type, handler);
  } else if (typeof ws.on === "function") {
    ws.on(type, handler);
  }
}

/**
 * @param {any} ws
 * @param {string} type
 * @param {(event: any) => void} handler
 */
function removeWsListener(ws, type, handler) {
  if (typeof ws.removeEventListener === "function") {
    ws.removeEventListener(type, handler);
  } else if (typeof ws.off === "function") {
    ws.off(type, handler);
  }
}

/**
 * @param {unknown} data
 * @returns {string | null}
 */
function messageText(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return null;
}

/**
 * Minimal Chrome DevTools Protocol client over a WebSocket (EventTarget based, Node >= 22).
 */
export class CdpConnection {
  #wsUrl;
  #timeoutMs;
  #WebSocketImpl;
  #ws = null;
  #nextId = 1;
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void, timer: ReturnType<typeof setTimeout>, method: string }>} */
  #pending = new Map();
  /** @type {Set<(message: any) => void>} */
  #listeners = new Set();
  #closed = false;

  /**
   * @param {string} wsUrl
   * @param {{ timeoutMs?: number, WebSocketImpl?: typeof WebSocket }} [options]
   */
  constructor(wsUrl, { timeoutMs = 10000, WebSocketImpl = globalThis.WebSocket } = {}) {
    this.#wsUrl = wsUrl;
    this.#timeoutMs = timeoutMs;
    this.#WebSocketImpl = WebSocketImpl;
  }

  /**
   * @param {string} wsUrl
   * @param {{ timeoutMs?: number, WebSocketImpl?: typeof WebSocket }} [options]
   * @returns {Promise<CdpConnection>}
   */
  static async connect(wsUrl, options = {}) {
    const conn = new CdpConnection(wsUrl, options);
    await conn.#open();
    return conn;
  }

  async #open() {
    const WebSocketImpl = this.#WebSocketImpl;
    if (typeof WebSocketImpl !== "function") {
      throw new Error("WebSocket is not available in this Node.js runtime");
    }
    let ws;
    try {
      ws = new WebSocketImpl(this.#wsUrl);
    } catch (error) {
      throw new Error(`Failed to open CDP WebSocket: ${errorMessage(error)}`, { cause: error });
    }
    this.#ws = ws;

    await new Promise((resolve, reject) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        removeWsListener(ws, "open", onOpen);
        removeWsListener(ws, "error", onError);
        removeWsListener(ws, "close", onEarlyClose);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          if (typeof ws.close === "function") ws.close();
        } catch {
          // ignore
        }
        reject(error);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(undefined);
      };
      const onError = () => fail(new Error("CDP WebSocket connection failed"));
      const onEarlyClose = () => fail(new Error("CDP WebSocket closed before opening"));
      timer = setTimeout(
        () => fail(new Error(`CDP WebSocket connection timed out after ${this.#timeoutMs}ms`)),
        this.#timeoutMs,
      );
      addWsListener(ws, "open", onOpen);
      addWsListener(ws, "error", onError);
      addWsListener(ws, "close", onEarlyClose);
    });

    if (this.#closed) return;

    addWsListener(ws, "message", (event) => {
      const text = messageText(event?.data);
      if (text === null) return;
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;

      if (message.id !== undefined && message.id !== null) {
        const entry = this.#pending.get(message.id);
        if (!entry) return;
        this.#pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) {
          const text =
            typeof message.error.message === "string" && message.error.message
              ? message.error.message
              : `CDP ${entry.method} failed`;
          entry.reject(new Error(text));
        } else {
          entry.resolve(message.result);
        }
        return;
      }

      if (typeof message.method === "string") {
        for (const handler of Array.from(this.#listeners)) {
          try {
            handler(message);
          } catch {
            // Event listener failures must not break the CDP connection.
          }
        }
      }
    });
    addWsListener(ws, "close", () => this.#handleDisconnect(new Error("CDP connection closed")));
    addWsListener(ws, "error", () => this.#handleDisconnect(new Error("CDP connection error")));
  }

  /** @param {string} method @param {Record<string, unknown>} [params] @param {string} [sessionId] */
  async send(method, params = {}, sessionId) {
    const ws = this.#ws;
    if (this.#closed || !ws) {
      throw new Error("CDP connection is closed");
    }
    const id = this.#nextId;
    this.#nextId += 1;
    /** @type {{ id: number, method: string, params: Record<string, unknown>, sessionId?: string }} */
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.has(id)) return;
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, this.#timeoutMs);
      this.#pending.set(id, { resolve, reject, timer, method });
      try {
        ws.send(JSON.stringify(payload));
      } catch (error) {
        const entry = this.#pending.get(id);
        if (entry) {
          this.#pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(new Error(`Failed to send CDP ${method}: ${errorMessage(error)}`));
        }
      }
    });
  }

  /**
   * Register an event listener; receives parsed CDP event messages (`{ method, params, sessionId? }`).
   * @param {(message: any) => void} handler
   * @returns {() => void} unsubscribe
   */
  onEvent(handler) {
    if (typeof handler !== "function") throw new TypeError("Event handler must be a function");
    this.#listeners.add(handler);
    return () => {
      this.#listeners.delete(handler);
    };
  }

  async close() {
    const ws = this.#ws;
    this.#closed = true;
    this.#rejectPending(new Error("CDP connection closed"));
    if (ws) {
      try {
        if (typeof ws.close === "function") ws.close();
      } catch {
        // Already closed / closing: nothing more to do.
      }
    }
  }

  /** @param {Error} error */
  #handleDisconnect(error) {
    this.#closed = true;
    this.#rejectPending(error);
  }

  /** @param {Error} error */
  #rejectPending(error) {
    if (this.#pending.size === 0) return;
    const entries = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}

/**
 * Connect, run `callback(conn)`, and always close the connection (preserving callback errors).
 * @template T
 * @param {string} wsUrl
 * @param {(conn: CdpConnection) => Promise<T> | T} callback
 * @param {{ timeoutMs?: number, WebSocketImpl?: typeof WebSocket }} [options]
 * @returns {Promise<T>}
 */
export async function withCdpConnection(wsUrl, callback, options) {
  const conn = await CdpConnection.connect(wsUrl, options);
  try {
    return await callback(conn);
  } finally {
    try {
      await conn.close();
    } catch {
      // Preserve the callback's result or error.
    }
  }
}
