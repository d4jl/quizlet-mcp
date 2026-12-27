import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageJsonPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");

/** @returns {{ name: string, version: string }} */
export function getPackageInfo() {
  try {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
    return { name: String(pkg.name || "@d4jl/quizlet-mcp"), version: String(pkg.version || "0.0.0") };
  } catch {
    return { name: "@d4jl/quizlet-mcp", version: "0.0.0" };
  }
}

/** @returns {string} */
export function getPackageVersion() {
  return getPackageInfo().version;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ homedir?: () => string }} [options]
 */
export function loadConfig(env = process.env, options = {}) {
  const homedir = options.homedir || os.homedir;
  const dataDir = path.resolve(env.QUIZLET_DATA_DIR || path.join(homedir(), ".quizlet-mcp"));
  const toInt = (value, fallback) => {
    const n = Number.parseInt(String(value ?? ""), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const storageSetting = String(env.QUIZLET_SESSION_STORAGE || "auto").toLowerCase();
  const storage = ["auto", "keyring", "file"].includes(storageSetting) ? storageSetting : "auto";
  const mock = ["1", "true", "yes"].includes(String(env.QUIZLET_MOCK || "").toLowerCase());
  const docker = ["1", "true", "yes"].includes(String(env.QUIZLET_DOCKER || "").toLowerCase());

  return {
    dataDir,
    profileDir: path.join(dataDir, "profile"),
    sessionFile: path.join(dataDir, "session.json"),
    stateFile: path.join(dataDir, "state.json"),
    studySessionsFile: path.join(dataDir, "study-sessions.json"),
    loginViewFile: path.join(dataDir, "login-view.json"),
    chromePath: env.QUIZLET_CHROME_PATH || env.CHROME_PATH || undefined,
    timeoutMs: toInt(env.QUIZLET_HTTP_TIMEOUT_MS, 20_000),
    loginTimeoutSeconds: toInt(env.QUIZLET_LOGIN_TIMEOUT_SECONDS, 300),
    defaultWaitSeconds: 20,
    maxWaitSeconds: 60,
    storage,
    mock,
    docker,
  };
}
