import { getAuthStatus } from "./auth/status.js";
import { getPackageVersion, loadConfig } from "./config.js";
import { ErrorCode, QuizletError } from "./errors.js";
import { createRuntime } from "./runtime.js";
import { DOCKER_LOGIN_UNAVAILABLE_MESSAGE, LOGIN_MESSAGES, logoutLocal } from "./tools/auth.js";
import { remoteRequestNeedsConfirm } from "./tools/remote.js";

export const USAGE = `quizlet — unofficial Quizlet CLI (part of @d4jl/quizlet-mcp)

Usage:
  quizlet login [--timeout-seconds <N>]     Open Chrome to sign in manually and save the session
  quizlet status                           Show local session state (no network, no browser)
  quizlet logout                           Clear the saved session, profile and login state
  quizlet raw --path <path> [options]      Advanced: same-origin Quizlet API request
      --method <GET|POST|PUT|PATCH|DELETE>  (default GET)
      --body '<json>'                       JSON body (not allowed for GET)
      --confirm true                        Required for non-GET or _method overrides
  quizlet --version | --help

Environment:
  QUIZLET_DATA_DIR                 Data directory (default ~/.quizlet-mcp)
  QUIZLET_SESSION_STORAGE         auto | keyring | file (default auto)
  QUIZLET_CHROME_PATH             Chrome/Chromium executable path
  QUIZLET_HTTP_TIMEOUT_MS         Per-request timeout in ms (default 20000)
  QUIZLET_LOGIN_TIMEOUT_SECONDS   How long login waits for sign-in (default 300)
  QUIZLET_MOCK=1                  In-memory mock mode (no network, no browser)

Unofficial project. Not affiliated with Quizlet, Inc.`;

const COMMAND_OPTIONS = {
  login: new Set(["timeoutSeconds"]),
  status: new Set(),
  logout: new Set(),
  raw: new Set(["path", "method", "body", "confirm"]),
};

function camelCase(value) {
  return value.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

/**
 * @param {string[]} argv
 * @returns {Record<string, string>}
 */
export function parseCliOptions(argv) {
  /** @type {Record<string, string>} */
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--") || token === "--") {
      throw new QuizletError(`Unexpected argument: ${token}`, { code: ErrorCode.INVALID_ARGUMENT });
    }
    const eq = token.indexOf("=");
    if (eq > 0) {
      options[camelCase(token.slice(2, eq))] = token.slice(eq + 1);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new QuizletError(`Option ${token} requires a value.`, { code: ErrorCode.INVALID_ARGUMENT });
    }
    options[camelCase(token.slice(2))] = value;
    index += 1;
  }
  return options;
}

function rejectUnknownOptions(command, options) {
  const allowed = COMMAND_OPTIONS[command];
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) {
      throw new QuizletError(
        `Unknown option for '${command}': --${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`,
        {
          code: ErrorCode.INVALID_ARGUMENT,
        },
      );
    }
  }
}

function parsePositiveNumber(value, optionName) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new QuizletError(`--${optionName} must be a positive number.`, { code: ErrorCode.INVALID_ARGUMENT });
  }
  return number;
}

/**
 * @param {string[]} argv
 * @param {{ stdout?: { write: (text: string) => unknown }, stderr?: { write: (text: string) => unknown }, env?: NodeJS.ProcessEnv }} [io]
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = io.env || process.env;
  try {
    if (argv.length === 0 || argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (argv[0] === "version" || argv.includes("--version") || argv.includes("-v")) {
      stdout.write(`${getPackageVersion()}\n`);
      return 0;
    }
    const [command, ...rest] = argv;
    if (!COMMAND_OPTIONS[command]) {
      throw new QuizletError(`Unknown command: ${command}\n\n${USAGE}`, { code: ErrorCode.INVALID_ARGUMENT });
    }
    const options = parseCliOptions(rest);
    rejectUnknownOptions(command, options);

    const config = loadConfig(env);
    let runtime;
    try {
      runtime = await createRuntime(config);
    } catch (error) {
      // `status` and `logout` must still work when an explicitly requested keyring backend is unavailable.
      if ((command === "logout" || command === "status") && config.storage === "keyring") {
        runtime = await createRuntime({ ...config, storage: "file" });
      } else {
        throw error;
      }
    }

    if (command === "login") {
      if (config.docker && !config.mock) {
        throw new QuizletError(DOCKER_LOGIN_UNAVAILABLE_MESSAGE, { code: ErrorCode.BROWSER_UNAVAILABLE });
      }
      const timeoutSeconds = options.timeoutSeconds
        ? parsePositiveNumber(options.timeoutSeconds, "timeout-seconds")
        : config.loginTimeoutSeconds;
      const snapshot = await runtime.loginManager.login({ timeoutSeconds, waitSeconds: timeoutSeconds });
      stdout.write(
        `${JSON.stringify({ ...snapshot, message: LOGIN_MESSAGES[snapshot.status] || snapshot.reason || "" }, null, 2)}\n`,
      );
      return snapshot.status === "authenticated" ? 0 : 1;
    }

    if (command === "status") {
      stdout.write(`${JSON.stringify(await getAuthStatus(runtime), null, 2)}\n`);
      return 0;
    }

    if (command === "logout") {
      stdout.write(`${JSON.stringify(await logoutLocal(runtime), null, 2)}\n`);
      return 0;
    }

    if (command === "raw") {
      if (!options.path) throw new QuizletError("--path is required for raw.", { code: ErrorCode.INVALID_ARGUMENT });
      if (!/^\/(?!\/)/.test(options.path)) {
        throw new QuizletError("--path must be a single same-origin path starting with '/'.", {
          code: ErrorCode.INVALID_ARGUMENT,
        });
      }
      const method = String(options.method || "GET").toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
        throw new QuizletError("--method must be GET, POST, PUT, PATCH or DELETE.", {
          code: ErrorCode.INVALID_ARGUMENT,
        });
      }
      let body;
      if (options.body !== undefined) {
        try {
          body = JSON.parse(options.body);
        } catch {
          throw new QuizletError("--body must be valid JSON.", { code: ErrorCode.INVALID_ARGUMENT });
        }
      }
      if (body !== undefined && method === "GET") {
        throw new QuizletError("GET requests cannot include a body.", { code: ErrorCode.INVALID_ARGUMENT });
      }
      if (remoteRequestNeedsConfirm({ method, path: options.path }) && options.confirm !== "true") {
        throw new QuizletError("Remote mutations require --confirm true.", { code: ErrorCode.INVALID_ARGUMENT });
      }
      const result = await runtime.client.request(options.path, { method, ...(body !== undefined ? { body } : {}) });
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }

    return 0;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
